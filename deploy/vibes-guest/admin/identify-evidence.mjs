// Catalog work runs off the request thread. A lookup identifies a recording, not
// its genre. Genre votes always start with the library's own tagged recordings.
const key = value => (value || '').normalize('NFKD').toLowerCase()
  .replace(/\p{M}/gu,'').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const placeholder = /^(?:unknown(?: artist)?|various(?: artists)?|untitled(?: audio)?|track ?\d+|intro|outro|interlude|va|artist|album|soundtrack|n a|none)$/;
const known = value => placeholder.test(key(value)) ? '' : key(value);
const pair = (artist,title) => known(artist)+'\0'+known(title);

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function evidence(rows, base, {fileGenres,inferGenreTags}) {
  const artists = new Map(), songs = new Map();
  for (const row of rows) {
    if (!known(row.artist) || !known(row.title)) continue;
    const genres = [...fileGenres(row.genre)];
    if (!genres.length) continue;
    artists.set(row.artist, {id:'artist:'+row.artist,artist:row.artist,album:null,title:'',hash:null,genre:null,duration:null});
    const id = pair(row.artist,row.title);
    if (!songs.has(id)) songs.set(id,[]);
    songs.get(id).push({duration:row.duration,genres});
  }
  // Ask the exact station inference rules for each artist without giving
  // any of these empty probe rows a chance to cast a vote.
  const additions = inferGenreTags([...rows,...artists.values()],base);
  const votes = new Map();
  for (const probe of artists.values()) {
    const styles = additions.get(probe.id)?.find(a=>a.reason==='artist')?.genres;
    if (styles) votes.set(key(probe.artist), styles);
  }
  const missing = rows.filter(row => row.hash && row.path && !fileGenres(row.genre).size && !additions.has(row.id));
  function suggest(candidate, duration) {
    const matches = songs.get(pair(candidate.artist,candidate.title)) || [];
    const copies = matches.filter(m=>duration>=30 && m.duration && Math.abs(m.duration-duration)<=3);
    const genres = [...new Set(copies.flatMap(m=>m.genres))].slice(0,12);
    return genres.length ? {genres,basis:'song'} :
      votes.has(key(candidate.artist)) ? {genres:votes.get(key(candidate.artist)),basis:'artist'} :
      {genres:[],basis:null};
  }
  return {missing,suggest};
}

export function enroll(db, rows, base, revision) {
  const save = db.prepare(`INSERT INTO jobs(hash,media_id,path,title,artist,album,year,duration,state)
    VALUES (?,?,?,?,?,?,?,?,'fingerprint') ON CONFLICT(hash) DO UPDATE SET
    media_id=excluded.media_id,path=excluded.path,title=excluded.title,artist=excluded.artist,
    album=excluded.album,year=excluded.year,duration=excluded.duration,active=1,
    version=version+1 WHERE active=0 OR media_id!=excluded.media_id OR path!=excluded.path
    OR title!=excluded.title OR artist IS NOT excluded.artist OR album IS NOT excluded.album
    OR year IS NOT excluded.year OR duration IS NOT excluded.duration`);
  const remove = db.prepare('UPDATE jobs SET active=0,version=version+1 WHERE hash=?');
  const seen = new Set();
  transaction(db,()=>{
    let changed=false;
    for (const row of rows) {
      if (seen.has(row.hash)) continue;
      seen.add(row.hash);
      const title = row.title==='Untitled audio' ? base.titles?.[row.hash] || row.title : row.title;
      const artist = row.artist || base.artists?.[row.hash] || null;
      if (save.run(row.hash,row.id,row.path,title,artist,row.album,row.year,row.duration).changes) changed=true;
    }
    for (const {hash} of db.prepare('SELECT hash FROM jobs WHERE active=1').all()) {
      if (!seen.has(hash)) {remove.run(hash); changed=true;}
    }
    db.prepare('UPDATE control SET catalog=?,revision=revision+?').run(revision,Number(changed));
  });
}

// A name on disk is a lead for the owner. Never return a path or treat it
// as independent evidence for changing a library tag.
export function fileCredit(path) {
  const name=path.split('/').at(-1).replace(/\.(mp3|flac|m4a|wav|wma|aac|ogg|opus|alac|mp4|aiff)$/i,'')
    .replace(/^(?:\d{1,3}[.)_-]|\d{1,2}\s+[-–—])\s+(?=\S)/u,'');
  const split=name.match(/^(.+?)\s+[-–—]\s+(.+)$/u);
  if (!split || /[\\<>\p{C}]|https?:/iu.test(name)) return null;
  const artist=split[1].trim(), title=split[2].trim();
  if (!known(artist) || !known(title) || artist.length>240 || title.length>240) return null;
  return {artist,title};
}

export function fileEvidence(row, candidates) {
  const credit=fileCredit(row.path);
  if (!credit || pair(credit.artist,credit.title)===pair(row.artist,row.title)) return null;
  const matches=candidates.find(c=>pair(c.artist,c.title)===pair(credit.artist,credit.title));
  return {...credit,conflict:Boolean(candidates.length && !matches),matches:matches?.id??null};
}

function agrees(job, hit) {
  const artist = known(hit.artist), title = known(hit.title);
  if (!artist || !title || title.length<3 || artist.length<2) return false;
  const fileName=fileCredit(job.path);
  // A specific conflicting filename can identify a different performance
  // even when the embedded tags and the provider agree on the base title.
  if (fileName && pair(fileName.artist,fileName.title)!==pair(hit.artist,hit.title)) return false;
  const namedArtist = known(job.artist), namedTitle = known(job.title);
  if (namedArtist && namedArtist!==artist || namedTitle && namedTitle!==title) return false;
  // Basenames can corroborate an otherwise blank tag. Keep the raw path private.
  const file = key(job.path.split('/').at(-1).replace(/\.[^.]+$/,''));
  return Boolean((namedArtist && namedTitle) || file===artist+' '+title ||
    (namedArtist && (file===title || file==='unknown artist '+title)));
}

export function assess(job, suggest) {
  const combined = new Map();
  const duration = job.seconds || job.duration;
  const delta = hit => hit.duration && duration ? Math.abs(hit.duration-duration) : Infinity;
  const results = JSON.parse(job.candidates);
  for (const hit of results) {
    const id = pair(hit.artist, hit.title);
    const old = combined.get(id);
    if (!old || hit.score>old.score || (hit.score===old.score && delta(hit)<delta(old))) combined.set(id,hit);
  }
  const candidates = [...combined.values()].sort((a,b)=>b.score-a.score || delta(a)-delta(b))
    .map(hit=>({...hit,...suggest(hit,duration)}));
  const [best,...others] = candidates;
  let reason = null;
  if (!best || best.score<.95) reason='weak';
  else if (others.some(hit=>hit.score>=best.score-.05) || results.length>=32 || results.some(hit=>hit.truncated)) reason='ambiguous';
  else if (delta(best)>3 || !duration || duration<30) reason='duration';
  else if (!agrees(job,best)) reason='metadata';
  const decision = reason ? null : {id:best.id,title:best.title,artist:best.artist,genres:best.genres};
  return {reason,decision,candidates};
}

export function classify(db,suggest) {
  const pending = db.prepare(`SELECT hash,version,path,title,artist,duration,seconds,candidates,
      EXISTS(SELECT 1 FROM history h WHERE h.hash=jobs.hash AND actor!='system') AS touched
    FROM jobs WHERE active=1 AND state='review' AND reason IS NULL LIMIT 128`).all();
  if (!pending.length) return;
  const results = pending.map(job=>({job,...assess(job,suggest)}));
  const update = db.prepare(`UPDATE jobs SET state=?,reason=?,candidates=?,decision=?,version=version+1,updated=unixepoch()
    WHERE hash=? AND version=? AND active=1 AND state='review'`);
  const record = db.prepare("INSERT INTO history(hash,version,action,decision,actor) VALUES(?,?,'automatic',?,'system')");
  transaction(db,()=>{
    if (db.prepare('SELECT paused FROM control').get().paused) return;
    let accepted = false;
    for (const {job,reason,candidates,decision} of results) {
      const automatic = decision && !job.touched;
      const data = automatic ? JSON.stringify(decision) : null;
      const result = update.run(automatic?'automatic':'review',job.touched?'manual':reason,
        JSON.stringify(candidates),data,job.hash,job.version);
      if (automatic && result.changes) {
        record.run(job.hash,job.version+1,data);
        accepted = true;
      }
    }
    if (accepted) db.exec('UPDATE control SET revision=revision+1');
  });
}

// Compare versions locally. A mix suffix may locate a related recording, but it
// must survive the owner's choice and cannot be removed to validate an ID.
const recordingTitle = title => known(title?.replace(/\s*[[(][^()[\]]*\b(?:remix|mix|edit|version|remaster(?:ed)?|live|acoustic)\b[^()[\]]*[)\]]\s*$/iu,''));
const lead = artist => known(artist?.split(/,\s+|\s+(?:feat\.?|ft\.?|featuring|with|&|x)\s+/iu)[0]);
const work = row => lead(row.artist)+'\0'+recordingTitle(row.title);

// Match whole, normalized subgenre names only. Add station memberships
// downstream of classification, so derived tags never become new votes.
const styles=new Map();
function include(style,listed) {
  for (const tag of listed.split('|')) {
    if (!styles.has(tag)) styles.set(tag,[]);
    styles.get(tag).push(style);
  }
}
include('dance','dance pop|eurodance|disco|italo disco|eurodisco|jazz house|tech house|euro house|edm|house|trance|techno');
include('electronic','eurodance|big beat|jazz house|tech house|euro house|electro pop|electropop|electronic protopunk');
include('pop','sophisti pop|chamber pop|europop|power pop|electro pop|electropop|ambient pop');
include('rock','shoegaze|post punk|rock post punk|post hardcore|proto punk|new wave|psychobilly');
include('alternative','shoegaze|post punk|rock post punk|post hardcore');
include('metal','progressive progressive metal|rockabilly metal');
include('jazz','gypsy jazz|nu jazz|soul jazz');
include('soul','soul funk|psychedelic soul|soul jazz');
include('hip hop','latin rap|rap rnb|rapcore');
include('latin','latin rap|bossa nova|samba|latijnse muziek');
include('folk','neofolk');
include('punk','proto punk|girl punk|punk blues');
include('blues','punk blues|garage blues');
include('rnb','rap rnb');

export function comparisons(rows,missing,related,fileGenres,suggest) {
  const byHash=new Map(),works=new Map(),advice=new Map(),supplement={};
  for (const row of rows) {
    const tags=fileGenres(row.genre);
    if (row.hash && tags.size) {
      const extra=new Set([...tags].flatMap(tag=>styles.get(tag)??[]).filter(tag=>!tags.has(tag)));
      if (extra.size) supplement[row.hash]=[...extra];
    }
    if (!known(row.artist) || !known(row.title)) continue;
    byHash.set(row.hash,row);
    if (!tags.size || lead(row.artist).length<3 || recordingTitle(row.title).length<3) continue;
    const id=work(row);
    if (!works.has(id)) works.set(id,[]);
    if (works.get(id).length<24) works.get(id).push(row);
  }
  for (const row of missing) {
    const file=fileCredit(row.path);
    const target=known(row.title) && known(row.artist) ? row : file;
    const local=(related[row.hash]??[]).map(hash=>byHash.get(hash)).filter(Boolean);
    const versions=((target && works.get(work(target))) || []).filter(peer=>
      known(peer.artist)===known(target.artist) || known(peer.artist)===lead(target.artist));
    const exact=peer=>target && pair(peer.artist,peer.title)===pair(target.artist,target.title);
    const sample=local.find(exact) || local[0] || versions.find(exact) || versions[0];
    const notes={};
    if (sample) {
      const tags=[...fileGenres(sample.genre)].slice(0,6);
      const audio=local.includes(sample);
      const same=Boolean(exact(sample));
      notes.reference={id:sample.id,artist:sample.artist,title:sample.title,duration:sample.duration,
        audio,same,genres:tags};
      // Only fill a genre when independently tagged artist and full version
      // agree with the overlapping audio. File hints and shared hooks never vote.
      if (audio && same && target===row && tags.length && row.duration && sample.duration &&
          Math.abs(row.duration-sample.duration)<=10 && local.every(exact)) supplement[row.hash]=tags;
    }
    if (target) {
      const proposal=suggest(target,row.duration);
      if (proposal.genres.length) notes.proposal=proposal;
      else if (notes.reference?.genres.length && work(sample)===work(target))
        notes.proposal={basis:'version',genres:notes.reference.genres};
      else if (lead(target.artist).length>=4 && lead(target.artist)!==known(target.artist)) {
        const artist=suggest({artist:lead(target.artist),title:''},row.duration);
        if (artist.basis==='artist') notes.proposal={basis:'lead',genres:artist.genres};
      }
    }
    if (Object.keys(notes).length) advice.set(row.hash,notes);
  }
  return {advice,supplement};
}

export function compareResults(row,candidates,notes) {
  const file=fileEvidence(row,candidates);
  const credit=file || (known(row.artist) && known(row.title) ? row : null);
  const ranked=candidates.map(hit=>{
    const matches=peer=>peer && pair(peer.artist,peer.title)===pair(hit.artist,hit.title);
    const conflict=credit && !matches(credit);
    const verdict=conflict ? (work(credit)===work(hit) ? 'version' : 'conflict') :
      matches(notes?.reference) && notes.reference.audio ? 'audio' : matches(credit) ? 'credit' : null;
    return {...hit,verdict};
  });
  const order={audio:0,credit:1,version:3,conflict:4};
  ranked.sort((a,b)=>(order[a.verdict]??2)-(order[b.verdict]??2));
  return {file,candidates:ranked,...notes};
}
