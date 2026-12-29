import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {Worker} from 'node:worker_threads';
import {transaction,fileEvidence,fileCredit,compareResults} from './identify-evidence.mjs';

const genreModule='/opt/ezra-vibes/audio/apps/api/dist/modules/music/station-genres.js';
const ready=`FROM media_items m JOIN source_files s ON s.media_item_id=m.id
  WHERE s.root_id='music' AND s.present AND s.content_hash=m.content_sha256
  AND m.kind='track' AND m.availability='ready'
  AND CASE WHEN jsonb_typeof(m.metadata->'duration')='number'
    THEN (m.metadata->>'duration')::numeric>=1 ELSE true END`;
const catalog=`SELECT DISTINCT ON (m.id) m.id,m.content_sha256 AS hash,s.relative_path AS path,
    left(m.metadata->>'artist',256) AS artist,left(m.metadata->>'album',256) AS album,
    left(m.effective_music_title,256) AS title,
    CASE WHEN octet_length((m.metadata->'genres')::text)<=1024 THEN m.metadata->'genres' END AS genre,
    CASE WHEN (m.metadata->>'year') ~ '^(18|19|20)[0-9]{2}$' THEN (m.metadata->>'year')::int END AS year,
    CASE WHEN jsonb_typeof(m.metadata->'duration')='number' THEN m.metadata->'duration' END AS duration
    ${ready} ORDER BY m.id,s.relative_path LIMIT 100001`;
const states=['review','unmatched','error','skipped','approved','automatic'];
const pageSize=12;
const fail=(statusCode,message)=>Object.assign(new Error(message),{statusCode});
const stale=()=>fail(409,'This song changed. Refresh the list before making another decision.');
const token=job=>createHash('sha256').update(job.media_id+':'+job.hash+':'+job.version).digest('hex');
const fields='hash,path,media_id,version,title,artist,album,year,duration,state,reason,candidates,decision';
const waiting="state IN ('queued','running','fingerprint') OR (state='review' AND reason IS NULL)";

export function summary(db) {
  const ctrl=db.prepare('SELECT *,unixepoch() AS now FROM control').get();
  const fp=db.prepare('SELECT heartbeat FROM offline_worker').get();
  const counts=Object.fromEntries([...states,'pending','tagged','total'].map(k=>[k,0]));
  for (const row of db.prepare(`SELECT CASE WHEN ${waiting} THEN 'pending' ELSE state END AS bucket,
      count(*) AS n,sum(json_array_length(decision,'$.genres')>0) AS tagged
      FROM jobs WHERE active=1 GROUP BY 1`).all()) {
    counts.total+=row.n;
    counts[row.bucket]=row.n;
    counts.tagged+=row.tagged||0;
  }
  const genre=db.prepare(`SELECT heartbeat,blocked_until,
    (SELECT count(*) FROM jobs j LEFT JOIN genre_cache c ON c.id=json_extract(j.decision,'$.id')
      WHERE j.active=1 AND j.state='automatic' AND json_array_length(j.decision,'$.genres')=0
      AND (c.genres IS NULL OR c.genres!='[]')) pending FROM genre_worker`).get();
  return {counts,localOnly:process.env.VIBES_LOOKUP!=='true',genresPending:genre.pending,genresWaiting:genre.blocked_until>ctrl.now || ctrl.now-genre.heartbeat>=120,
    paused:Boolean(ctrl.paused),online:ctrl.now-ctrl.heartbeat<90 && ctrl.now-fp.heartbeat<120,
    reason:ctrl.reason,wait:Math.max(0,ctrl.blocked_until-ctrl.now)};
}

const registered=new WeakSet();
export function page(db, params, advice) {
  const state=params.get('state')||'review', search=(params.get('q')||'').trim();
  const index=Number(params.get('page')||0);
  if (!states.includes(state) || !Number.isSafeInteger(index) || index<0 || index>100000 || search.length>100)
    throw fail(400,'Choose a valid view.');
  const args=[state];
  let where='active=1 AND state=? AND NOT ('+waiting+')';
  if (search) {
    if (!registered.has(db)) {
      db.function('credit_text',{deterministic:true},path=>{
        const hint=fileCredit(path);
        return hint ? hint.artist+' '+hint.title : '';
      });
      registered.add(db);
    }
    where+=` AND instr(lower(credit_text(path)||' '||title||' '||ifnull(artist,'')||' '||ifnull(album,'')||' '||
      ifnull((SELECT group_concat(json_extract(value,'$.artist')||' '||json_extract(value,'$.title'),' ') FROM json_each(candidates)),'')||
      ' '||ifnull(json_extract(decision,'$.artist'),'')||' '||ifnull(json_extract(decision,'$.title'),'')),lower(?))>0`;
    args.push(search);
  }
  if (params.get('untagged')==='1') where+=" AND coalesce(json_array_length(decision,'$.genres'),0)=0";
  if (params.get('comparisons')==='1') {
    where+=' AND hash IN (SELECT value FROM json_each(?))';
    args.push(JSON.stringify([...(advice?.keys()??[])]));
  }
  const total=db.prepare('SELECT count(*) AS total FROM jobs WHERE '+where).get(...args).total;
  const current=Math.max(0,Math.min(index,Math.ceil(total/pageSize)-1));
  const rows=db.prepare(`SELECT ${fields} FROM jobs WHERE ${where} ORDER BY updated,rowid LIMIT ? OFFSET ?`)
    .all(...args,pageSize,current*pageSize);
  return {total,page:current,size:pageSize,items:rows.map(row=>({
    id:row.media_id,token:token(row),title:row.title,artist:row.artist,album:row.album,year:row.year,
    duration:row.duration,state:row.state,reason:row.reason,
    ...compareResults(row,JSON.parse(row.candidates),advice?.get(row.hash)),decision:JSON.parse(row.decision),
  }))};
}

function decision(input,row,genreKeys) {
  const candidates=JSON.parse(row.candidates);
  let selected=input.recording ? candidates.find(c=>c.id===input.recording) : null;
  let source=selected?'acoustid':null;
  if (input.recording==='file') {
    selected=fileEvidence(row,candidates);
    source='file';
  } else if (input.recording==='manual') {
    const credit=raw=>{
      if (typeof raw!=='string' || !raw.trim() || raw.length>240 || /[\p{C}<>\\]|https?:/iu.test(raw))
        throw fail(400,'Enter both a title and artist using up to 240 characters each.');
      return raw.trim();
    };
    selected={artist:credit(input.artist),title:credit(input.title)};
    source='manual';
  }
  if (input.recording && !selected) throw stale();
  if (!Array.isArray(input.genres) || input.genres.length>12 || input.genres.some(t=>typeof t!=='string' ||
      !t.trim() || /[\p{C},;/]/u.test(t) || Buffer.byteLength(t)>64 || !genreKeys(t).size))
    throw fail(400,'Use up to twelve genre names, separated by commas.');
  const genres=[...new Set(input.genres.map(t=>t.trim().toLowerCase()))];
  if (!selected && !genres.length) throw fail(400,'Choose a recording or enter at least one genre.');
  return {id:selected?.id??null,artist:selected?.artist??null,title:selected?.title??null,source,genres};
}

export function decide(db,input,actor,genreKeys) {
  return transaction(db,()=>{
    const row=db.prepare('SELECT '+fields+' FROM jobs WHERE media_id=? AND active=1').get(input.id);
    if (!row || token(row)!==input.token || !states.includes(row.state) || (row.state==='review' && !row.reason)) throw stale();
    const resolved=['approved','automatic','skipped'].includes(row.state);
    const retry=input.action==='retry';
    let state,reason=null,choice=null;
    if (input.action==='approve' && row.state!=='skipped') {
      state='approved';
      choice=JSON.stringify(decision(input,row,genreKeys));
    } else if (input.action==='skip' && !resolved) state='skipped';
    else if (retry && !resolved) state='fingerprint';
    else if (input.action==='reopen' && resolved) {state='review';reason='manual';}
    else throw fail(400,'Choose an available action.');
    db.prepare(`UPDATE jobs SET state=?,reason=?,decision=?,attempts=0,due=0,lease=NULL,
        candidates=CASE WHEN ? THEN '[]' ELSE candidates END,version=version+1,updated=unixepoch()
        WHERE hash=?`).run(state,reason,choice,Number(retry),row.hash);
    db.prepare('INSERT INTO history(hash,version,action,decision,actor) VALUES(?,?,?,?,?)')
      .run(row.hash,row.version+1,input.action,choice,actor);
    if (choice || row.decision) db.exec('UPDATE control SET revision=revision+1');
  });
}

export function overlays(db,base) {
  const hints={...base};
  let version, supplement={}, generation=0;
  return {hints,setSupplement(next){supplement=next;generation++;version=undefined;},refresh(){
    const {revision}=db.prepare('SELECT revision FROM control').get();
    if (revision!==version) {
      hints.artists={...base.artists};
      hints.titles={...base.titles};
      hints.reviewed={...supplement,...base.reviewed};
      for (const row of db.prepare(`SELECT hash,decision FROM jobs WHERE active=1 AND state IN ('approved','automatic')`).all()) {
        const {artist,title,genres}=JSON.parse(row.decision);
        if (artist) hints.artists[row.hash]=artist;
        if (title) hints.titles[row.hash]=title;
        if (genres.length) hints.reviewed[row.hash]=genres;
        else if (supplement[row.hash] && !base.reviewed?.[row.hash]) delete hints.reviewed[row.hash];
      }
      version=revision;
    }
    return version+':'+generation;
  }};
}

async function body(req) {
  if (req.headers['content-type']?.split(';')[0]!=='application/json') throw fail(415,'Expected JSON.');
  const chunks=[];
  let bytes=0;
  for await (const chunk of req) {
    bytes+=chunk.length;
    if (bytes>4096) throw fail(413,'The review is too long.');
    chunks.push(chunk);
  }
  try {
    const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data && typeof data==='object' && !Array.isArray(data)) return data;
  } catch { /* never report input */ }
  throw fail(400,'Invalid review.');
}

export function reviewSection({db,database,accounts,genreKeys,health,advice}) {
  const pattern=/^\/api\/admin\/identification$/;
  async function handle(req,res,user) {
    const params=new URL(req.url,'http://localhost').searchParams;
    let result;
    if (req.method==='POST') {
      if (req.headers['x-expected-profile-id']!==user.profile_id) throw fail(403,'Refresh your session.');
      const input=await body(req);
      const control=['pause','resume'].includes(input.action);
      if (!control) {
        if (typeof input.id!=='string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.id)) throw fail(400,'Choose a song.');
        const row=db.prepare('SELECT hash FROM jobs WHERE media_id=? AND active=1').get(input.id);
        if (!row || !(await database.query(`SELECT 1 ${ready} AND m.id=$1 AND m.content_sha256=$2 LIMIT 1`,
            [input.id,row.hash])).rowCount) throw stale();
      }
      if ((await accounts.required(req,true)).profile_id!==user.profile_id) throw fail(403,'Session changed.');
      if (control) {
        const pause=Number(input.action==='pause');
        db.prepare('UPDATE control SET paused=?,reason=CASE WHEN ?=0 AND blocked_until<=unixepoch() THEN NULL ELSE reason END').run(pause,pause);
      } else decide(db,input,user.profile_id,genreKeys);
      result={saved:true};
    } else {
      result={...summary(db),catalogReady:health(),...(params.has('status') ? {} : page(db,params,advice?.()))};
    }
    res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'private, no-store'});
    res.end(JSON.stringify(result));
  }
  return {id:'identification',routes:['GET','POST'].map(method=>({method,pattern,handle,operation:'metadata.decide'}))};
}

export async function createIdentification({path,database,base,accounts,readCatalogRevisions,related={}}) {
  const {genreKeys}=await import(genreModule);
  const db=new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=1000');
  db.exec(readFileSync(new URL('../audio-match/queue/schema.sql',import.meta.url),'utf8'));
  const overlay=overlays(db,base);
  overlay.refresh();
  summary(db);
  let advice,worker,revision,busy=false,available=false,closing=false;
  function start() {
    const instance=new Worker(new URL('./identify-worker.mjs',import.meta.url),{workerData:{path,base,genreModule,related,lookup:process.env.VIBES_LOOKUP==='true'}});
    instance.on('message',message=>{
      busy=false;
      available=!message.failed;
      revision=message.revision;
      if (available) {
        advice=message.advice;
        overlay.setSupplement(message.supplement);
      }
      if (!available) console.error('Identification catalog sync will retry.');
    });
    instance.on('error',()=>console.error('Identification processor stopped.'));
    instance.on('exit',()=>{worker=null;revision=undefined;busy=false;available=false;});
    return instance;
  }
  async function sync() {
    if (busy || closing) return;
    busy=true;
    try {
      const {music}=await readCatalogRevisions();
      if (worker && revision===music && available) {busy=false;return;}
      const {rows}=await database.query(catalog);
      if (rows.length>100000) throw Error('Station inference capacity exceeded');
      if (closing) return;
      worker??=start();
      worker.postMessage({rows,revision:music});
    } catch {
      available=false;
      busy=false;
      console.error('Identification enrollment will retry.');
    }
  }
  const timer=setInterval(sync,60000);
  void sync();
  return {...overlay,section:reviewSection({db,database,accounts,genreKeys,health:()=>available,advice:()=>advice}),
    async close(){closing=true;clearInterval(timer);await worker?.terminate();db.close();}};
}
