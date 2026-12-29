// Catalog enhancements for hosted listeners. Only public-to-the-household
// selections can be shared between requests. Never cache a listener's choices.
const playable = `m.kind='track' AND m.availability='ready'
  AND CASE WHEN jsonb_typeof(m.metadata->'duration')='number'
    THEN (m.metadata->>'duration')::numeric>=1 ELSE true END`;
const present = `EXISTS (SELECT 1 FROM source_files f WHERE f.media_item_id=m.id
  AND f.present AND f.root_id=ANY($1::text[]) AND f.content_hash=m.content_sha256)`;
const cover = `m.metadata->'artwork'->0->>'reference' ~ '^embedded-sha256:[0-9a-f]{64}$'`;
const track = `m.id,m.effective_music_title AS title,m.artist_id AS "artistId",m.album_id AS "albumId",
  a.name AS artist,b.title AS album,m.availability,m.content_sha256 AS hash,
  CASE WHEN jsonb_typeof(m.metadata->'duration')='number' THEN (m.metadata->>'duration')::float END AS "durationSeconds",
  CASE WHEN ${cover} THEN m.metadata->'artwork'->0->>'reference' END AS "artworkReference"`;
const credits = 'LEFT JOIN artists a ON a.id=m.artist_id LEFT JOIN albums b ON b.id=m.album_id';

export function displayCredit({hash,...row},hints) {
  return {...row,artist:row.artist || hints.artists?.[hash] || null,
    title:row.title==='Untitled audio' ? hints.titles?.[hash] || row.title : row.title};
}

const named=`m.artist_id IS NOT NULL AND m.effective_music_title<>'Untitled audio'
  AND m.effective_music_title NOT LIKE '% / %'
  AND lower(m.metadata->>'artist') NOT IN ('va','various artists','various','unknown artist')`;

// Multiple discs and bulk imports can share an ingest timestamp. Rotate ties
// daily, picking one representative track per artist.
const recentSql=`WITH featured AS (
  SELECT DISTINCT ON (m.artist_id) m.id,m.created_at
  FROM media_items m WHERE ${playable} AND ${named} AND ${present}
  ORDER BY m.artist_id,m.created_at DESC,(${cover}) DESC NULLS LAST,m.id
), chosen AS (
  SELECT * FROM featured ORDER BY created_at DESC,md5(id::text||current_date::text) LIMIT 6
) SELECT ${track} FROM chosen c JOIN media_items m ON m.id=c.id ${credits}
  ORDER BY c.created_at DESC,md5(c.id::text||current_date::text)`;

// History is opt-in on this screen as well as gated by the current history
// generation. A skipped track is excluded even when it contributed no votes.
const recommendationsSql=`WITH heard AS MATERIALIZED (
  SELECT e.media_item_id AS id,m.artist_id,m.effective_music_title AS title,
    sum(CASE WHEN NOT e.music_skipped AND (e.music_completed OR e.listened_ms>=10000)
      THEN CASE WHEN e.music_completed THEN 2 ELSE 1 END ELSE 0 END) AS points,
    max(e.created_at) AS last_play
  FROM listening_events e JOIN listening_settings s ON s.owner_profile_id=e.owner_profile_id
    AND s.enabled AND s.generation=e.generation
  JOIN media_items m ON m.id=e.media_item_id
  WHERE e.owner_profile_id=$2 AND e.kind='music' AND e.created_at>now()-interval '90 days'
  GROUP BY e.media_item_id,m.artist_id,m.effective_music_title
), favorites AS (
  SELECT artist_id,sum(points) AS weight,max(last_play) AS latest FROM heard
  WHERE points>0 AND artist_id IS NOT NULL GROUP BY artist_id ORDER BY weight DESC,latest DESC LIMIT 12
), raw_styles AS (
  SELECT tag,sum(h.points) AS weight FROM heard h JOIN media_items m ON m.id=h.id
  CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(m.metadata->'genres')='array'
    THEN m.metadata->'genres' ELSE '[]'::jsonb END) tag
  WHERE h.points>0 AND char_length(tag) BETWEEN 2 AND 80 AND lower(tag) NOT IN ('other','unknown','music','none')
  GROUP BY tag ORDER BY weight DESC,tag LIMIT 4
), styles AS (
  SELECT tag FROM raw_styles UNION SELECT DISTINCT btrim(part) AS tag FROM raw_styles
  CROSS JOIN LATERAL regexp_split_to_table(tag,'[,;/]') part
  WHERE length(btrim(part)) BETWEEN 3 AND 48 AND lower(btrim(part)) NOT IN ('other','unknown','music','none')
), candidates AS (
  SELECT m.id,f.weight,f.latest,
    row_number() OVER (PARTITION BY m.artist_id ORDER BY md5(m.id::text||current_date::text)) AS slot
  FROM media_items m LEFT JOIN favorites f ON f.artist_id=m.artist_id
  WHERE ${playable} AND ${named}
    AND (f.artist_id IS NOT NULL OR m.metadata->'genres' ?| ARRAY(SELECT tag FROM styles))
    AND NOT (m.id=ANY($3::uuid[]))
    AND NOT EXISTS(SELECT 1 FROM heard h WHERE h.id=m.id)
    AND NOT EXISTS(SELECT 1 FROM heard h WHERE h.artist_id=m.artist_id AND lower(h.title)=lower(m.effective_music_title))
    AND ${present}
), chosen AS (
  SELECT * FROM candidates WHERE slot<=2 ORDER BY slot,weight DESC NULLS LAST,latest DESC,id LIMIT 6
) SELECT ${track},(c.weight IS NOT NULL) AS familiar FROM chosen c JOIN media_items m ON m.id=c.id ${credits}
  ORDER BY c.slot,c.weight DESC NULLS LAST,c.latest DESC,c.id`;

export function stationMenu(date) {
  const weekday=date.getUTCDay();
  const friday=['Friday Throwbacks','pop',1980];
  const sunday=['Sunday Slowdown','new age',0];
  const menu=[['Backroads','country',1990],['After Midnight','rnb',2000],
    ['Amplified','rock',1970],['Club Classics','dance',0],['Unplugged','folk',0]];
  menu.unshift(...(weekday===0 ? [sunday,friday] : [friday,sunday]));
  if (date.getUTCMonth()===11 && date.getUTCDate()<=25) menu.unshift(['Christmas Classics','christmas',0]);
  return menu.map(([name,genre,decade])=>({name,genre,decade}));
}

export function createDiscovery({database,musicRoots,bookRoots,bookHasPlayableChapter,stationFilters,readCatalogRevisions,identification,baseHints}) {
  const hints=identification?.hints??baseHints;
  const display=row=>displayCredit(row,hints);
  let cache;
  async function picks() {
    const available=[];
    for (const pick of stationMenu(new Date())) {
      const {total}=await stationFilters.preview({genres:[pick.genre],decades:pick.decade?[pick.decade]:[]});
      if (total>=10) available.push({...pick,total});
      if (available.length===4) break;
    }
    return available;
  }
  async function shared() {
    const {music}=await readCatalogRevisions();
    const key=[music,new Date().toISOString().slice(0,10)].join('/');
    if (cache?.key!==key || Date.now()>=cache.expires) {
      const value=Promise.all([database.query(recentSql,[musicRoots]),picks().catch(()=>[])])
        .then(([recent,picks])=>({recent:recent.rows,picks}));
      cache={key,value,expires:Date.now()+120000};
      value.catch(()=>{if(cache?.value===value)cache=undefined;});
    }
    return cache.value;
  }
  async function home(profile,personalize) {
    const {recent,picks}=await shared();
    const suggestions=personalize ? (await database.query(recommendationsSql,[musicRoots,profile,recent.map(t=>t.id)])).rows : [];
    identification?.refresh();
    return {recent:recent.map(display),picks,suggestions:suggestions.map(display)};
  }
  async function decorate(path,payload,query) {
    if (path==='/api/audiobooks/bookshelf/v1/home' && payload?.suggestions) {
      const {rows}=await database.query(`SELECT b.id,b.effective_title AS title,b.effective_author AS author,
        (SELECT count(*)::int FROM audiobook_chapters ch WHERE ch.book_id=b.id) AS "chapterCount"
        FROM audiobooks b WHERE ${bookHasPlayableChapter('b.id','$1')}
        AND NOT (b.id=ANY($2::uuid[]))
        ORDER BY b.created_at DESC,md5(b.id::text||current_date::text) LIMIT 6`,
        [bookRoots,[...payload.resume,...payload.suggestions.items].map(t=>t.id)]);
      return {...payload,recent:rows};
    }
    if (!payload?.items?.length && !query?.search) return payload;
    if (path==='/api/music/artists' && payload.items?.length) {
      const {rows}=await database.query(`SELECT DISTINCT ON (m.artist_id) m.artist_id AS artist,m.id,m.album_id
        FROM media_items m WHERE m.artist_id=ANY($2::uuid[]) AND ${playable}
        AND m.album_id IS NOT NULL AND ${cover} AND ${present}
        ORDER BY m.artist_id,m.created_at DESC,m.id`,[musicRoots,payload.items.map(a=>a.id)]);
      const art=new Map(rows.map(row=>[row.artist,{artTrackId:row.id,artAlbumId:row.album_id}]));
      return {...payload,items:payload.items.map(a=>art.has(a.id)?{...a,...art.get(a.id)}:a)};
    }
    if (path!=='/api/music/tracks' || !identification) return payload;
    identification.refresh();
    const missing=payload.items.filter(t=>!t.artist || t.title==='Untitled audio').map(t=>t.id);
    const hashes=missing.length ? (await database.query(`SELECT id,content_sha256 AS hash FROM media_items
      WHERE id=ANY($1::uuid[]) AND ${playable}`,[missing])).rows : [];
    const byId=new Map(hashes.map(t=>[t.id,t.hash]));
    const items=payload.items.map(t=>byId.has(t.id)?display({...t,hash:byId.get(t.id)}):t);
    // Preserve ordinary cursors. Only fill spare slots on a single-page search
    // with accepted credits that could not match the original catalog text.
    const room=Math.min(12,Number(query.limit||50)-items.length);
    if (room>0 && query.search && !query.cursor && !payload.nextCursor && !query.artistId && !query.albumId) {
      const search=query.search.toLowerCase().trim();
      const candidates=[...new Set([...Object.keys(hints.titles??{}),...Object.keys(hints.artists??{})])]
        .filter(hash=>[hints.titles?.[hash],hints.artists?.[hash]].join(' ').toLowerCase().includes(search));
      if (candidates.length) {
        const {rows}=await database.query(`SELECT ${track} FROM media_items m ${credits}
          WHERE ${playable} AND m.content_sha256=ANY($2::text[]) AND ${present}
          AND NOT (m.id=ANY($3::uuid[])) ORDER BY m.id LIMIT 48`,[musicRoots,candidates,items.map(t=>t.id)]);
        items.push(...rows.map(display).filter(t=>[t.title,t.artist].join(' ').toLowerCase().includes(search)).slice(0,room));
      }
    }
    return {...payload,items};
  }
  return {home,decorate};
}
