// Hosted owner decisions live alongside the scanner state, in their own file.
// They are bound to the book and its exact present set of audio sources.
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {chmodSync} from 'node:fs';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest=value=>createHash('sha256').update(value).digest('hex');
const fail=(statusCode,message)=>Object.assign(Error(message),{statusCode});
const changed=()=>fail(409,'This book changed. Refresh before saving.');
const invalid=()=>fail(400,'Check the title, credits and series number.');
const fields={title:512,author:320,series:160,position:10,narrator:320,edition:160};

export function cleanCredits(input) {
  const out={};
  for (const [key,max] of Object.entries(fields)) {
    const raw=input?.[key]??'';
    if (typeof raw!=='string'||raw.length>max||/[\x00-\x1F\x7F]/.test(raw)) throw invalid();
    out[key]=raw.trim()||null;
  }
  if (!out.title || (out.position && (!out.series || !/^\d{1,4}(?:\.\d{1,3})?$/.test(out.position)))) throw invalid();
  return out;
}

export async function coverJPEG(sharp,input,upload=false) {
  if (!Buffer.isBuffer(input)||input.length>2097152 ||
      !(input.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ||
        (!upload && input[0]===255 && input[1]===216 && input[2]===255))) throw fail(400,'Choose a valid cover image.');
  try {
    const image=sharp(input,{limitInputPixels:16000000,failOn:'error'});
    const {width,height,pages}=await image.metadata();
    if (width<80 || height<80 || (pages??1)!==1) throw Error();
    return await image.rotate().resize(600,600,{fit:'inside',withoutEnlargement:true})
      .flatten({background:'#122027'}).jpeg({quality:88}).toBuffer();
  } catch { throw fail(400,'Choose a still cover at least 80 pixels on each side.'); }
}

export async function readBooks(database,roots,ids=null,evidence=false) {
  const {rows}=await database.query(`
    WITH files AS (
      SELECT DISTINCT c.book_id,m.id AS media,f.id,f.content_hash AS hash,f.relative_path AS path
      FROM audiobook_chapter_sources c
      JOIN media_items m ON c.media_item_id=m.id AND m.kind='audiobook' AND m.availability='ready'
      JOIN source_files f ON f.media_item_id=m.id AND f.present AND f.content_hash=m.content_sha256
        AND f.root_id=ANY($1::text[])
      WHERE ($2::uuid[] IS NULL OR c.book_id=ANY($2::uuid[]))
    ) SELECT b.id,b.effective_title AS title,b.effective_author AS author,b.series,
      encode(sha256(convert_to(string_agg(f.hash,',' ORDER BY f.media,f.id),'UTF8')),'hex') AS stamp
      ${evidence?`,split_part(min(f.path),'/',1) AS folder,
        regexp_replace(min(f.path),'^.*/','') AS filename,
        (SELECT count(*)::int FROM audiobook_chapters ac WHERE ac.book_id=b.id) AS chapters,
        ARRAY(SELECT left(ac.effective_title,140) FROM audiobook_chapters ac
          WHERE ac.book_id=b.id ORDER BY ac.sort_order LIMIT 3) AS samples`:''}
    FROM files f JOIN audiobooks b ON b.id=f.book_id GROUP BY b.id`,[roots,ids]);
  return rows;
}

export function openReviews(path) {
  const db=new DatabaseSync(path);
  if(path!==':memory:') chmodSync(path,0o600);
  db.exec(`PRAGMA busy_timeout=1000;
    CREATE TABLE IF NOT EXISTS jackets(hash TEXT PRIMARY KEY,bytes BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS decisions(
      version INTEGER PRIMARY KEY,book TEXT NOT NULL,stamp TEXT NOT NULL,credits TEXT,
      cover TEXT,source TEXT,actor TEXT NOT NULL,reason TEXT,created INTEGER DEFAULT(unixepoch()));
    CREATE INDEX IF NOT EXISTS book_decisions ON decisions(book,version DESC);`);
  const one=db.prepare('SELECT * FROM decisions WHERE book=? ORDER BY version DESC LIMIT 1');
  const all=db.prepare('SELECT * FROM decisions WHERE version IN (SELECT max(version) FROM decisions GROUP BY book)');
  const remember=db.prepare('INSERT OR IGNORE INTO jackets(hash,bytes) VALUES (?,?)');
  const picture=db.prepare('SELECT bytes FROM jackets WHERE hash=?');
  const insert=db.prepare('INSERT INTO decisions(book,stamp,credits,cover,source,actor,reason) VALUES(?,?,?,?,?,?,?)');
  const version=db.prepare('SELECT coalesce(max(version),0) AS n FROM decisions');
  function current(book) {
    const row=one.get(book.id);
    return row?.stamp===book.stamp ? row : undefined;
  }
  function token(book) {
    return digest(JSON.stringify([book.id,book.stamp,book.title,book.author,book.series,one.get(book.id)?.version]));
  }
  function write(book,expected,action,actor,{credits,image,source,reason}={}) {
    if (expected!==token(book)) throw changed();
    const prior=current(book);
    let metadata=prior?.credits??null,cover=prior?.cover??null,origin=prior?.source??null;
    if (action==='import' && one.get(book.id)) throw changed();
    if (action==='save'||(action==='import' && credits)) metadata=JSON.stringify(cleanCredits(credits));
    else if (action==='reset') metadata=null;
    else if (!['upload','original','hide','import','undo'].includes(action)) throw invalid();
    if (action==='upload' || (action==='import' && image)) {
      if (!Buffer.isBuffer(image) || !image.length) throw invalid();
      cover=digest(image);remember.run(cover,image);origin=source||'Owner upload';
    } else if (action==='original'||action==='hide') {
      cover=action==='hide'?'hidden':null;origin=null;
    } else if (action==='undo') {
      if (!prior) throw changed();
      const old=db.prepare('SELECT * FROM decisions WHERE book=? AND stamp=? AND version<? ORDER BY version DESC LIMIT 1')
        .get(book.id,book.stamp,prior.version);
      metadata=old?.credits??null;cover=old?.cover??null;origin=old?.source??null;
    }
    insert.run(book.id,book.stamp,metadata,cover,origin,actor,reason??null);
  }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {const result=fn();db.exec('COMMIT');return result;}
    catch (error) {db.exec('ROLLBACK');throw error;}
  }
  return {current,token,write,transaction,latest:()=>all.all(),version:()=>version.get().n,
    get:id=>one.get(id),image:hash=>picture.get(hash)?.bytes,close:()=>db.close()};
}

export async function reviewedIndex(store,db,roots,ids=null) {
  const rows=ids ? ids.map(id=>store.get(id)).filter(Boolean) : store.latest();
  const byId=new Map(rows.filter(r=>r.credits).map(r=>[r.book,r]));
  if (!byId.size) return [];
  const books=await readBooks(db,roots,ids);
  return books.flatMap(b=>{
    const row=byId.get(b.id);
    return row?.stamp===b.stamp ? [{id:b.id,...JSON.parse(row.credits)}] : [];
  });
}

export function reviewedArtwork(store,database,roots,local) {
  return {async get(id) {
    const row=store.get(id.toLowerCase());
    if (!row?.cover) return local.get(id);
    const [book]=await readBooks(database,roots,[id]);
    if (!book || book.stamp!==row.stamp) return local.get(id);
    if (row.cover==='hidden') return null;
    const data=store.image(row.cover);
    return data ? {bytes:Buffer.from(data),mime:'image/jpeg'} : null;
  }};
}

export function reviewPage(books,store,local,params) {
  const q=(params.get('q')||'').trim().toLowerCase();
  const filter=params.get('filter')||'all';
  const size=12;
  const normalized=text=>text?.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')||'';
  const titles=new Map();
  const items=books.map(book=>{
    const edit=store.current(book);
    const credits=edit?.credits ? JSON.parse(edit.credits) : cleanCredits({title:book.title,author:book.author,series:book.series});
    const key=normalized(credits.title)+'/'+normalized(credits.author);
    titles.set(key,(titles.get(key)||0)+1);
    const cover=edit?.cover==='hidden' ? 'hidden' : edit?.cover ? 'custom' :
      local.available?.(book.id)??'checking';
    return {id:book.id,token:store.token(book),credits,cover,source:edit?.source,
      original:{title:book.title,author:book.author},folder:book.folder,filename:book.filename,
      samples:book.samples,chapters:book.chapters,edited:!!(edit?.credits||edit?.cover),hasHistory:!!edit,
      stale:!edit&&!!store.get(book.id),reason:edit?.reason,key};
  });
  const filters={all:()=>true,missing:b=>['missing','hidden'].includes(b.cover),
    author:b=>!b.credits.author||/^(?:unknown|various|DC$|Marvel$|graphic ?audio|read by|narrated by)/i.test(b.credits.author),
    repeated:b=>titles.get(b.key)>1,series:b=>!!b.credits.series,
    changed:b=>b.edited,stale:b=>b.stale};
  if (!Object.hasOwn(filters,filter) || q.length>200) throw invalid();
  const counts=Object.fromEntries(Object.entries(filters).map(([k,test])=>[k,items.filter(test).length]));
  const filtered=items.filter(b=>filters[filter](b)&&(!q||[...Object.values(b.credits),b.folder,b.original.title,b.original.author]
    .some(t=>t?.toLowerCase().includes(q))));
  filtered.sort((a,b)=> (filter==='series' ? a.credits.series.localeCompare(b.credits.series) ||
    (Number(a.credits.position??9999)-Number(b.credits.position??9999)) : 0) ||
    a.credits.title.localeCompare(b.credits.title)||a.id.localeCompare(b.id));
  const page=Math.min(Math.max(0,Math.floor(Number(params.get('page'))||0)),Math.max(0,Math.ceil(filtered.length/size)-1));
  return {page,size,total:filtered.length,counts,items:filtered.slice(page*size,(page+1)*size).map(({key,...b})=>b)};
}

async function body(req,limit) {
  const chunks=[];let size=0;
  for await (const chunk of req) {
    if ((size+=chunk.length)>limit) throw fail(413,'File too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
export function reviewSection({store,database,roots,accounts,local,sharp}) {
  const pattern=/^\/api\/admin\/book-review$/;
  async function handle(req,res,user) {
    if (req.headers['x-expected-profile-id']!==user.profile_id) throw fail(403,'Refresh your session.');
    const params=new URL(req.url,'http://localhost').searchParams;
    let result;
    if (req.method==='GET') result=reviewPage(await readBooks(database,roots,null,true),store,local,params);
    else {
      const upload=req.method==='PUT';
      let input;
      if (upload) {
        if (req.headers['content-type']!=='image/png') throw invalid();
        input={id:params.get('id'),token:params.get('token'),action:'upload'};
      } else {
        if (req.headers['content-type']?.split(';')[0]!=='application/json') throw invalid();
        try {input=JSON.parse((await body(req,8192)).toString());} catch {throw invalid();}
        if (!['save','original','reset','hide','undo'].includes(input?.action)) throw invalid();
      }
      if (!uuid.test(input?.id)||typeof input?.id!=='string') throw invalid();
      const image=upload ? await coverJPEG(sharp,await body(req,2097152),true) : undefined;
      const [book]=await readBooks(database,roots,[input.id]);
      if(!book) throw changed();
      if ((await accounts.required(req,true)).profile_id!==user.profile_id) throw fail(403,'Session changed.');
      store.transaction(()=>store.write(book,input.token,input.action,user.profile_id,{image,credits:input.credits}));
      result={saved:true};
    }
    res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'private, no-store'});
    res.end(JSON.stringify(result));
  }
  return {id:'book-review',routes:['GET','POST','PUT'].map(method=>({method,pattern,handle,operation:'metadata.decide'}))};
}
