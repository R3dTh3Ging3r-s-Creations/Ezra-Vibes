import type {Pool} from 'pg';

export type DiscoveredCompilation = {
  kind: 'compilation'; title: string; year: string; artworkReference: string;
  editions: [{ label: 'Compilation'; parts: { id: string; disc: number }[] }];
};

// Compare complete, currently playable album fragments, not a page of results.
// A single shared root, exact cover and year, and distinct slots are required.
const query = `
WITH ready AS MATERIALIZED (
 SELECT m.id,m.album_id,m.artist_id,b.title,
   m.metadata->'artwork'->0->>'reference' AS art, m.metadata->>'year' AS year,
   CASE WHEN (m.metadata->>'discNumber') ~ '^[1-9][0-9]{0,2}$'
      AND jsonb_typeof(m.metadata->'discNumber')='number' THEN (m.metadata->>'discNumber')::int END AS disc,
   CASE WHEN (m.metadata->>'trackNumber') ~ '^[1-9][0-9]{0,2}$'
      AND jsonb_typeof(m.metadata->'trackNumber')='number' THEN (m.metadata->>'trackNumber')::int END AS slot
 FROM media_items m JOIN albums b ON b.id=m.album_id
 WHERE m.kind='track' AND m.availability='ready'
 LIMIT 100001
),
fragments AS MATERIALIZED (
 SELECT album_id, min(title) AS title,min(art) AS art,min(year) AS year,min(disc) AS disc,
   min(slot) AS first_slot,count(*) AS tracks,count(DISTINCT slot) AS positions
 FROM ready GROUP BY album_id
 HAVING length(min(title)) BETWEEN 1 AND 180 AND min(title)=trim(min(title)) AND min(title) !~ '[[:cntrl:]]'
 AND count(DISTINCT art)=1 AND count(DISTINCT year)=1 AND count(DISTINCT disc)=1
 AND bool_and(artist_id IS NOT NULL AND art IS NOT NULL AND year IS NOT NULL AND disc IS NOT NULL AND slot IS NOT NULL)
 AND min(art) ~ '^embedded-sha256:[0-9a-f]{64}$' AND min(year) ~ '^[0-9]{4}$'
 AND count(*)=count(DISTINCT slot)
),
candidate AS MATERIALIZED (
 SELECT title,art,year, array_agg(album_id ORDER BY disc,first_slot,album_id) AS ids,
        jsonb_agg(jsonb_build_object('id',album_id,'disc',disc) ORDER BY disc,first_slot,album_id) AS parts
 FROM fragments GROUP BY title,art,year HAVING count(*) BETWEEN 3 AND 128 AND sum(tracks)<=400
),
proof AS (
 SELECT c.*, verified.slots, verified.tracks, verified.artists, verified.good, verified.root, verified.roots
 FROM candidate c
 CROSS JOIN LATERAL (
  SELECT count(*) AS tracks,count(DISTINCT (r.disc,r.slot)) AS slots,count(DISTINCT r.artist_id) AS artists,
    bool_and(s.root_count=1) AS good, min(s.root) AS root,count(DISTINCT s.root) AS roots
  FROM ready r CROSS JOIN LATERAL (
    SELECT count(DISTINCT sf.root_id) AS root_count,min(sf.root_id) AS root
    FROM source_files sf WHERE sf.media_item_id=r.id AND sf.present
  ) s WHERE r.album_id=ANY(c.ids)
 ) verified
)
SELECT title,art,year,parts
FROM proof
WHERE (SELECT count(*) FROM ready)<=100000
  AND good AND roots=1 AND root=ANY($1::text[]) AND slots=tracks AND artists>=3
ORDER BY title,year,art LIMIT 1001`;

export async function discoverCatalogCompilations(db: Pick<Pool,'connect'>, musicRootIds: readonly string[]):Promise<DiscoveredCompilation[]> {
  if (!musicRootIds.length) return [];
  const conn=await db.connect();
  try {
    await conn.query('BEGIN READ ONLY');
    await conn.query("SET LOCAL statement_timeout='3s'");
    const {rows}=await conn.query<{title:string;art:string;year:string;parts:DiscoveredCompilation['editions'][0]['parts']}>(query,[musicRootIds]);
    await conn.query('COMMIT');
    if(rows.length>1000)return [];
    return rows.map(row=>({kind:'compilation',title:row.title,year:row.year,artworkReference:row.art,editions:[{label:'Compilation',parts:row.parts}]}));
  } catch(error) {
    try { await conn.query('ROLLBACK'); } catch { /* Pool will dispose on connection error. */ }
    throw error;
  } finally { conn.release(); }
}

// A process-wide reader, shared across members. When discovery is unavailable,
// retain the explicit release mappings and use the ordinary catalog for the rest.
export function cacheCatalogCompilations(read:()=>Promise<DiscoveredCompilation[]>, clock=Date.now) {
  let data:DiscoveredCompilation[]=[];
  let next=0;
  let pending:Promise<DiscoveredCompilation[]>|undefined;
  return async ()=>{
    if(pending)return pending;
    if(clock()<next)return data;
    pending=Promise.resolve().then(read).then(result=>{
      data=result;next=clock()+120_000;return data;
    },()=>{
      data=[];next=clock()+30_000;return data;
    }).finally(()=>{pending=undefined;});
    return pending;
  };
}
