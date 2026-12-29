// A private, disposable derivative of the audiobook catalog. The existing
// member-only route owns authentication, cache headers and response policy.
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open, lstat} from 'node:fs/promises';

const MiB = 1024 * 1024;
const maxImage = 8 * MiB;
const excluded = name => /^(?:\.?uploads?|\.?quarantine)$/i.test(name);
const sidecar = /^(cover|folder|front)\.(jpe?g|png|webp)$/i;
const validPath = path => path.length <= 4096 && !/[\\:\0]/.test(path) &&
  path.split('/').every(p => p && p !== '.' && p !== '..' && !excluded(p));
const pictures = [
  Buffer.from([255,216,255]), Buffer.from([137,80,78,71,13,10,26,10]), Buffer.from('RIFF'),
];
const raster = b => pictures.some((sig,i) => b.subarray(0,sig.length).equals(sig) &&
  (i !== 2 || b.toString('latin1',8,12) === 'WEBP'));

async function read(handle, start, length) {
  const bytes = Buffer.alloc(length);
  for (let offset = 0; offset < length;) {
    const {bytesRead} = await handle.read(bytes, offset, length-offset, start+offset);
    if (!bytesRead) throw Error('Short artwork read');
    offset += bytesRead;
  }
  return bytes;
}

// Seek over mdat and large chapter/seek tables instead of expanding the byte
// window for a long M4B. Only follow the standard iTunes cover atom path.
async function mp4Picture(handle, size, length, matches) {
  const path = ['moov','udta','meta','ilst','covr','data'];
  let boxes = 0, picturesRead = 0;
  async function visit(start, end, depth) {
    for (let offset=start; offset+8<=end && ++boxes<=192;) {
      const header = await read(handle,offset,8);
      let span = header.readUInt32BE(), body = offset+8;
      if (span===1) {
        if (body+8>end) return;
        span = Number((await read(handle,body,8)).readBigUInt64BE());
        body+=8;
      } else if (!span) span=end-offset;
      if (!Number.isSafeInteger(span) || span>end-offset || span<body-offset) return;
      offset+=span;
      const type = header.toString('latin1',4,8);
      if (type!==path[depth]) continue;
      if (type==='meta') body+=4; // version + flags
      if (type==='data') {
        if (offset-body!==8+length || picturesRead>=3) continue;
        const bytes = await read(handle,body+8,length);
        if (matches(bytes)) return bytes;
        if (++picturesRead>=3) return;
      } else {
        const result=await visit(body,offset,depth+1);
        if (result) return result;
      }
    }
  }
  return visit(0,size,0);
}

// ID3 pictures are usually at the start, MP4 covr atoms may be at the end.
// Match only the scanner's exact image length AND digest. This is an image
// lookup, independent of the whole-file verification used for playback.
export async function pinnedPicture(handle, size, length, reference) {
  const digest = /^embedded-sha256:([0-9a-f]{64})$/.exec(reference)?.[1];
  if (!digest || !Number.isSafeInteger(length) || length < 12 || length > maxImage || length > size) return null;
  let budget = 32 * MiB;
  const matches = bytes => {
    if ((budget -= length) < 0) return false;
    return raster(bytes) && createHash('sha256').update(bytes).digest('hex') === digest;
  };
  if ((await read(handle,4,4)).toString('latin1')==='ftyp') {
    const picture = await mp4Picture(handle,size,length,matches);
    if (picture) return picture;
  }
  const window = Math.min(size, length + 256 * 1024);
  for (const start of new Set([0, size-window])) {
    const bytes = await read(handle, start, window);
    for (const signature of pictures) {
      let offset = 0;
      while ((offset = bytes.indexOf(signature, offset)) >= 0 && offset+length <= window) {
        if (budget<length) return null;
        const picture = bytes.subarray(offset,offset+length);
        if (matches(picture)) return picture;
        offset++;
      }
    }
  }
  return null;
}

const inventorySql = `
WITH owners AS (
  SELECT media_item_id, min(book_id::text)::uuid AS book
  FROM audiobook_chapter_sources GROUP BY media_item_id HAVING count(DISTINCT book_id)=1
)
SELECT f.id, f.relative_path AS path, f.content_hash AS hash, o.book,
  m.metadata#>>'{artwork,0,reference}' AS reference, m.metadata#>>'{artwork,0,bytes}' AS bytes,
  (m.kind='audiobook' AND m.availability='ready' AND m.content_sha256=f.content_hash
    AND EXISTS (SELECT 1 FROM audiobook_group_aliases a WHERE a.book_id=o.book AND a.root_id=f.root_id)
    AND NOT EXISTS (SELECT 1 FROM source_files x WHERE x.present AND x.media_item_id=f.media_item_id
      AND x.root_id=ANY($2::text[]) AND x.id<>f.id)) AS eligible
FROM source_files f LEFT JOIN media_items m ON m.id=f.media_item_id
LEFT JOIN owners o ON o.media_item_id=f.media_item_id
WHERE f.present AND f.root_id=$1 LIMIT 100001`;

// Include even ungrouped files when excluding shared directories. A cover in
// a parent folder can belong to a multi-disc book, never to a whole series.
export function coverPlan(rows) {
  const folders = new Map(), files = new Map();
  for (const row of rows) {
    const owner = row.eligible && row.book && validPath(row.path) ? row : null;
    if (owner && row.reference) files.set(row.path, row);
    for (let i=row.path.indexOf('/'); i>0; i=row.path.indexOf('/',i+1)) {
      const key = row.path.slice(0,i+1);
      if (!folders.has(key)) folders.set(key,owner);
      else if (!owner || folders.get(key)?.book !== owner.book) folders.set(key,null);
    }
  }
  return path => {
    if (!validPath(path)) return;
    const slash = path.lastIndexOf('/')+1;
    const match = sidecar.exec(path.slice(slash));
    if (!match) {
      const row = files.get(path);
      if (row) return {row, rank:0, prefix:null};
    } else {
      const prefix = path.slice(0,slash), row = folders.get(prefix);
      if (row) return {row, prefix, rank: 1+['front','folder','cover'].indexOf(match[1].toLowerCase())};
    }
  };
}

// walk() holds a verified native-union directory descriptor while yielding
// each entry. Never reopen a catalog path or follow a link at the leaf.
async function thumbnail(entry, candidate, sharp) {
  const handle = await open(entry.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({bigint:true}), size = Number(before.size);
    if (!before.isFile() || Number(before.dev)!==entry.device || !Number.isSafeInteger(size) || size<12) return;
    const {row, prefix} = candidate;
    const bytes = prefix ? (size<=maxImage && await read(handle,0,size)) :
      await pinnedPicture(handle,size,Number(row.bytes),row.reference);
    if (!bytes || !raster(bytes)) return;
    for (const after of [await handle.stat({bigint:true}), await lstat(entry.path,{bigint:true})]) {
      if (!after.isFile() || ['dev','ino','size','mtimeNs','ctimeNs'].some(k => before[k]!==after[k])) return;
    }
    // Strip tags and never return original file bytes. Keep the full jacket
    // inside the frame, including tall print covers and square audio editions.
    return await sharp(bytes,{limitInputPixels:16*1024*1024,failOn:'error'}).rotate()
      .resize(600,600,{fit:'inside',withoutEnlargement:true}).flatten({background:'#122027'})
      .jpeg({quality:84}).toBuffer();
  } finally { await handle.close(); }
}

const bindingSql = `
SELECT 1 FROM source_files f JOIN media_items m ON m.id=f.media_item_id
WHERE f.id=$1 AND f.root_id=$2 AND f.present AND f.relative_path=$3
  AND f.content_hash=$4 AND m.content_sha256=$4 AND m.kind='audiobook' AND m.availability='ready'
  AND EXISTS (SELECT 1 FROM audiobook_group_aliases a WHERE a.root_id=f.root_id AND a.book_id=$5)
  AND EXISTS (SELECT 1 FROM audiobook_chapter_sources c WHERE c.media_item_id=m.id AND c.book_id=$5)
  AND NOT EXISTS (SELECT 1 FROM audiobook_chapter_sources c WHERE c.media_item_id=m.id AND c.book_id<>$5)
  AND NOT EXISTS (SELECT 1 FROM source_files x WHERE x.present AND x.media_item_id=m.id
    AND x.root_id=ANY($6::text[]) AND x.id<>f.id)
  AND CASE WHEN $7::text IS NULL THEN m.metadata#>>'{artwork,0,reference}'=$8
    ELSE starts_with(f.relative_path,$7) AND NOT EXISTS (
      SELECT 1 FROM source_files x WHERE x.root_id=$2 AND x.present AND starts_with(x.relative_path,$7)
        AND (NOT EXISTS (SELECT 1 FROM audiobook_chapter_sources c WHERE c.media_item_id=x.media_item_id AND c.book_id=$5)
          OR EXISTS (SELECT 1 FROM audiobook_chapter_sources c WHERE c.media_item_id=x.media_item_id AND c.book_id<>$5))
    ) END`;

export async function buildJackets({database, roots, union, sharp}) {
  const covers = new Map(), attempts = new Map();
  let total = 0, count = 0;
  for (const root of roots) {
    const {rows} = await database.query(inventorySql,[root.id,roots.map(r=>r.id)]);
    if (rows.length > 100000) throw Error('Book inventory too large');
    const plan = coverPlan(rows);
    const source = await union.open(root);
    try {
      for await (const entry of source.walk(()=>{
        if (++count > 150000) throw Error('Book directory limit');
      },32,excluded)) {
        const candidate = plan(entry.parts.join('/'));
        if (!candidate) continue;
        const id = candidate.row.book, prior = covers.get(id);
        if (prior && prior.rank >= candidate.rank) continue;
        const key = id+'-'+candidate.rank, n = attempts.get(key) || 0;
        if (n>=3) continue;
        attempts.set(key,n+1);
        const bytes = await thumbnail(entry,candidate,sharp).catch(()=>null);
        if (!bytes || bytes.length > MiB || total+bytes.length > 96*MiB) continue;
        total += bytes.length - (prior?.bytes.length || 0);
        covers.set(id,{...candidate, root:root.id, bytes});
      }
      await source.validateInventory();
    } finally { await source.close(); }
  }
  return covers;
}

export function bookCovers({database,roots,union,sharp,legacy,readCatalogRevisions}) {
  const books = roots.filter(r => r.kind==='audiobook' && r.purpose==='library');
  if (!books.length) return legacy;
  const ids = books.map(r=>r.id);
  let cache, revision, nextCheck=0, expires=0, running;
  function refresh() {
    if (running || Date.now()<nextCheck) return;
    nextCheck=Date.now()+60000;
    running=(async()=>{
      const token=(await readCatalogRevisions()).audiobooks;
      if (cache && revision===token && Date.now()<expires) return;
      const next=await buildJackets({database,roots:books,union,sharp});
      if ((await readCatalogRevisions()).audiobooks!==token) return;
      cache=next;
      revision=token;
      expires=Date.now()+6*60*60*1000;
      console.info('Audiobook covers ready',cache.size);
    })().catch(()=>console.warn('Audiobook cover refresh unavailable')).finally(()=>{running=undefined;});
  }
  refresh();
  return {available:id=>cache ? (cache.has(id) ? 'local' : 'missing') : 'checking',async get(bookId) {
    refresh();
    if (!cache) return legacy.get(bookId);
    const cover = cache.get(bookId.toLowerCase());
    if (!cover) return null;
    const {row,root,prefix,bytes} = cover;
    const match = await database.query(bindingSql,[row.id,root,row.path,row.hash,bookId,ids,prefix,row.reference]);
    return match.rows.length ? {bytes,mime:'image/jpeg'} : null;
  }};
}
