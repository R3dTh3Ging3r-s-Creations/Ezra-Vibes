import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export type SuggestionKind='music'|'audiobook'|'podcast';
export interface SuggestionInput {kind:SuggestionKind;category:string;title:string;source:string;externalUrl:string|null;rationale:string;tags?:string[]}
export interface DiscoveryRequestInput {id:string;kind:SuggestionKind;title:string;category:string;notes:string}
type DiscoveryRequest = DiscoveryRequestInput & {createdAt:Date};
const requestColumns='id,kind,title,category,notes,created_at AS "createdAt"';
interface Row extends SuggestionInput {id:string;archived:boolean;revision:string;tags:string[]}
export class SuggestionError extends Error {constructor(readonly code:'INVALID'|'UNAVAILABLE'|'CONFLICT'|'PROFILE_CHANGED'|'CURSOR_STALE'|'LIMIT'|'REQUEST_LIMIT'){super(code);}}
const toItem=<T extends Row>(row:T)=>({...row,revision:Number(row.revision),availability:'not_owned' as const});

export class SuggestionRepository {
 constructor(private readonly database:Pool){}
 private async tx<T>(operation:(client:PoolClient)=>Promise<T>):Promise<T>{
  const client=await this.database.connect();let failed:Error|undefined;const onError=(error:Error)=>{failed??=error;};client.on('error',onError);
  try{await client.query('BEGIN');const result=await operation(client);if(failed)throw failed;await client.query('COMMIT');return result;}
  catch(error){await client.query('ROLLBACK').catch(()=>{failed??=new Error('Database unavailable');});throw error;}
  finally{client.release(failed);client.off('error',onError);}
 }
 private async admin(client:PoolClient,actor:string){
  const result=await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor]);
  if(!result.rowCount)throw new SuggestionError('UNAVAILABLE');
 }
 private async audit(client:PoolClient,actor:string,id:string,action:string){
  await client.query("INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id) VALUES($1,$2,$3,'suggestion',$4)",[randomUUID(),actor,action,id]);
 }
 private async lockCapacity(client:PoolClient){await client.query('SELECT pg_advisory_xact_lock(1769170285, 2)');}
 private async requireCapacity(client:PoolClient){
  const full=await client.query('SELECT 1 FROM suggestions WHERE NOT archived OFFSET 999 LIMIT 1');
  if(full.rowCount)throw new SuggestionError('LIMIT');
 }
 async submitRequest(owner:string,input:DiscoveryRequestInput):Promise<DiscoveryRequest>{
  return this.tx(async client=>{
   // Separate lock from the curated catalog: admissions across members share
   // an exact total cap, and retries take no additional capacity.
   await client.query('SELECT pg_advisory_xact_lock(1769170285, 42)');
   const previous=await client.query<DiscoveryRequest>(`SELECT ${requestColumns}
    FROM member_discovery_requests WHERE requester_profile_id=$1 AND id=$2`,[owner,input.id]);
   const stored=previous.rows[0];
   if(stored){
    if(stored.kind!==input.kind||stored.title!==input.title||stored.category!==input.category||stored.notes!==input.notes)throw new SuggestionError('CONFLICT');
    return stored;
   }
   const full=await client.query(`SELECT
    EXISTS(SELECT 1 FROM member_discovery_requests WHERE requester_profile_id=$1 OFFSET 24 LIMIT 1)
    OR EXISTS(SELECT 1 FROM member_discovery_requests OFFSET 999 LIMIT 1) AS full`,[owner]);
   if(full.rows[0]?.full)throw new SuggestionError('REQUEST_LIMIT');
   const result=await client.query<DiscoveryRequest>(`INSERT INTO member_discovery_requests(requester_profile_id,id,kind,title,category,notes)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING ${requestColumns}`,[owner,input.id,input.kind,input.title,input.category,input.notes]);
   return result.rows[0]!;
  });
 }
 async listRequests(owner:string){
  // One bounded page contains every possible request for this member.
  const {rows}=await this.database.query<DiscoveryRequest>(`SELECT ${requestColumns} FROM member_discovery_requests
   WHERE requester_profile_id=$1 ORDER BY created_at DESC,id DESC LIMIT 25`,[owner]);
  return {items:rows};
 }
 async withdrawRequest(owner:string,id:string){
  await this.database.query('DELETE FROM member_discovery_requests WHERE requester_profile_id=$1 AND id=$2',[owner,id]);
 }
 async listAdminRequests(actor:string,after?:{id:string;profile:string}){
  return this.tx(async client=>{
   await this.admin(client,actor);
   const {rows}=await client.query<DiscoveryRequest&{requesterProfileId:string}>(`SELECT ${requestColumns},requester_profile_id AS "requesterProfileId"
    FROM member_discovery_requests WHERE $1::uuid IS NULL OR (id,requester_profile_id)>($1,$2)
    ORDER BY id,requester_profile_id LIMIT 26`,[after?.id??null,after?.profile??null]);
   const items=rows.slice(0,25),last=items.at(-1);
   return {items,nextCursor:rows.length>25&&last?`${last.id}.${last.requesterProfileId}`:null};
  });
 }
 async create(actor:string,input:SuggestionInput){
  return this.tx(async client=>{
   await this.admin(client,actor);await this.lockCapacity(client);await this.requireCapacity(client);const id=randomUUID();
   const result=await client.query<Row>(`INSERT INTO suggestions(id,kind,category,title,source,external_url,rationale,tags)
    VALUES($1,$2,$3,$4,$5,$6,$7,COALESCE($8::text[],ARRAY[]::text[])) RETURNING id,kind,category,title,source,external_url AS "externalUrl",rationale,tags,archived,revision`,[id,input.kind,input.category,input.title,input.source,input.externalUrl,input.rationale,input.tags??null]);
   await this.audit(client,actor,id,'suggestion.created');return toItem(result.rows[0]!);
  });
 }
 async update(actor:string,id:string,input:SuggestionInput,revision:number){
  return this.tx(async client=>{
   await this.admin(client,actor);
   const result=await client.query<Row>(`UPDATE suggestions SET kind=$3,category=$4,title=$5,source=$6,external_url=$7,rationale=$8,tags=COALESCE($9::text[],tags),revision=revision+1
    WHERE id=$1 AND revision=$2 AND revision<9007199254740991 RETURNING id,kind,category,title,source,external_url AS "externalUrl",rationale,tags,archived,revision`,[id,revision,input.kind,input.category,input.title,input.source,input.externalUrl,input.rationale,input.tags??null]);
   if(!result.rowCount)throw new SuggestionError('CONFLICT');
   await this.audit(client,actor,id,'suggestion.updated');return toItem(result.rows[0]!);
  });
 }
 async archive(actor:string,id:string,archived:boolean,revision:number){
  return this.tx(async client=>{
   await this.admin(client,actor);await this.lockCapacity(client);
   const previous=await client.query<{archived:boolean;revision:string}>('SELECT archived,revision FROM suggestions WHERE id=$1 FOR UPDATE',[id]);
   if(!previous.rowCount||Number(previous.rows[0]!.revision)!==revision)throw new SuggestionError('CONFLICT');
   if(previous.rows[0]!.archived&&!archived)await this.requireCapacity(client);
   const result=await client.query<Row>(`UPDATE suggestions SET archived=$3,revision=revision+1 WHERE id=$1 AND revision=$2 AND revision<9007199254740991
    RETURNING id,kind,category,title,source,external_url AS "externalUrl",rationale,tags,archived,revision`,[id,revision,archived]);
   if(!result.rowCount)throw new SuggestionError('CONFLICT');
   await this.audit(client,actor,id,archived?'suggestion.archived':'suggestion.restored');return toItem(result.rows[0]!);
  });
 }
 async adminList(after?:string,search?:string){
  const rows=(await this.database.query<Row>(`SELECT id,kind,category,title,source,external_url AS "externalUrl",rationale,tags,archived,revision FROM suggestions
    WHERE ($1::uuid IS NULL OR id>$1)
      AND ($2::text IS NULL OR strpos(lower(title),lower($2))>0 OR strpos(lower(category),lower($2))>0)
    ORDER BY id LIMIT 26`,[after??null,search??null])).rows;
  const items=rows.slice(0,25).map(toItem);return {items,nextCursor:rows.length>25?items.at(-1)!.id:null};
 }
 async list(owner:string,kind?:SuggestionKind,category?:string,after?:{score:number;id:string},ranking:'personalized'|'without-history'='personalized'){
  // Existing imports may predate the cap. Fail explicitly before ranking a
  // catalog beyond the qualified bound instead of silently timing out.
  if((await this.database.query('SELECT 1 FROM suggestions WHERE NOT archived OFFSET 1000 LIMIT 1')).rowCount)throw new SuggestionError('LIMIT');
  type MemberRow=Row&{interested:boolean;score:number;listeningMatch:boolean};
  const rankingSignals=ranking==='without-history'
   ?'genres AS MATERIALIZED (SELECT NULL::text AS kind,NULL::text AS genre WHERE false)'
   :`recent_media AS MATERIALIZED (
    SELECT e.media_item_id,MAX(e.created_at) AS last_play FROM listening_events e
    JOIN listening_settings ls ON ls.owner_profile_id=e.owner_profile_id AND ls.enabled
    WHERE e.owner_profile_id=$1 AND e.kind='music' AND e.created_at>clock_timestamp()-interval '90 days'
    GROUP BY e.media_item_id ORDER BY last_play DESC,e.media_item_id LIMIT 200
   ), music_genres AS MATERIALIZED (
    SELECT DISTINCT lower(btrim(g.value #>> '{}')) AS genre
    FROM recent_media r JOIN media_items m ON m.id=r.media_item_id AND m.kind='track'
    JOIN LATERAL (
      SELECT snap.metadata FROM source_files f JOIN source_metadata_snapshots snap ON snap.source_file_id=f.id
      WHERE f.media_item_id=m.id AND f.present AND f.content_hash=m.content_sha256 AND snap.kind='track' AND NOT snap.metadata_truncated AND snap.content_hash=f.content_hash
      ORDER BY f.id LIMIT 1
    ) verified ON true
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(verified.metadata->'genres')='array'
      THEN CASE WHEN jsonb_array_length(verified.metadata->'genres')<=32 THEN verified.metadata->'genres' ELSE '[]'::jsonb END
      ELSE '[]'::jsonb END) AS g(value)
    WHERE jsonb_typeof(g.value)='string' AND length(g.value #>> '{}') BETWEEN 1 AND 80
   ), recent_books AS MATERIALIZED (
    SELECT e.book_id,MAX(e.created_at) AS last_play FROM listening_events e
    JOIN listening_settings ls ON ls.owner_profile_id=e.owner_profile_id AND ls.enabled
    WHERE e.owner_profile_id=$1 AND e.kind='audiobook' AND e.created_at>clock_timestamp()-interval '90 days'
    GROUP BY e.book_id ORDER BY last_play DESC,e.book_id LIMIT 200
   ), book_chapter_refs AS MATERIALIZED (
    SELECT r.book_id,refs.chapter_order,refs.chapter_id,refs.media_item_id,refs.start_sample_offset
    FROM recent_books r CROSS JOIN LATERAL (
      SELECT c.sort_order AS chapter_order,c.id AS chapter_id,s.media_item_id,s.start_sample_offset
      FROM (SELECT id,sort_order FROM audiobook_chapters WHERE book_id=r.book_id ORDER BY sort_order,id LIMIT 8) c
      CROSS JOIN LATERAL (
        SELECT media_item_id,start_sample_offset FROM audiobook_chapter_sources
        WHERE chapter_id=c.id AND book_id=r.book_id ORDER BY media_item_id,start_sample_offset LIMIT 8
      ) s
      ORDER BY c.sort_order,c.id,s.media_item_id,s.start_sample_offset LIMIT 8
    ) refs
   ), usable_book_snapshots AS MATERIALIZED (
    SELECT DISTINCT ON (r.book_id) r.book_id,verified.genres
    FROM book_chapter_refs r JOIN media_items m ON m.id=r.media_item_id AND m.kind='audiobook'
    JOIN LATERAL (
      SELECT a.genres FROM (
        SELECT f.id FROM source_files f
        WHERE f.media_item_id=m.id AND f.present AND f.content_hash=m.content_sha256
        ORDER BY f.id LIMIT 8
      ) f
      JOIN source_metadata_snapshots snap ON snap.source_file_id=f.id
        AND snap.kind='audiobook' AND NOT snap.metadata_truncated AND snap.content_hash=m.content_sha256
      CROSS JOIN LATERAL (
        SELECT CASE WHEN jsonb_typeof(snap.metadata->'genres')='array'
          THEN CASE WHEN jsonb_array_length(snap.metadata->'genres')<=32 THEN snap.metadata->'genres' ELSE '[]'::jsonb END
          ELSE '[]'::jsonb END AS genres
      ) a
      WHERE EXISTS (SELECT FROM jsonb_array_elements(a.genres) g(value)
        WHERE jsonb_typeof(g.value)='string' AND length(g.value #>> '{}')<=80 AND btrim(g.value #>> '{}')<>'')
      ORDER BY f.id LIMIT 1
    ) verified ON true
    ORDER BY r.book_id,r.chapter_order,r.chapter_id,r.media_item_id,r.start_sample_offset
   ), book_genres AS MATERIALIZED (
    SELECT DISTINCT lower(btrim(g.value #>> '{}')) AS genre
    FROM usable_book_snapshots b CROSS JOIN LATERAL jsonb_array_elements(b.genres) g(value)
    WHERE jsonb_typeof(g.value)='string' AND length(g.value #>> '{}')<=80 AND btrim(g.value #>> '{}')<>''
   ), genres AS MATERIALIZED (
    SELECT 'music'::text AS kind,genre FROM music_genres UNION ALL SELECT 'audiobook'::text,genre FROM book_genres
   )`;
  const rows=(await this.database.query<MemberRow>(`WITH ${rankingSignals}, candidates AS MATERIALIZED (
    SELECT s.id,s.kind,s.category,s.title,s.source,s.external_url AS "externalUrl",s.rationale,s.tags,s.archived,s.revision,
      (i.owner_profile_id IS NOT NULL) AS interested
    FROM suggestions s LEFT JOIN suggestion_interest i ON i.suggestion_id=s.id AND i.owner_profile_id=$1
    WHERE NOT s.archived AND ($2::text IS NULL OR s.kind=$2) AND ($3::text IS NULL OR lower(s.category)=lower($3))
   ), matched_terms AS MATERIALIZED (
    SELECT c.id,g.genre,bool_or(t.is_tag) AS is_tag
    FROM candidates c CROSS JOIN LATERAL (
      SELECT lower(btrim(c.category)) AS term,false AS is_tag
      UNION ALL SELECT lower(btrim(tag)),true FROM unnest(c.tags) tag
    ) t JOIN genres g ON g.genre=t.term AND g.kind=c.kind
    GROUP BY c.id,g.genre
   ), match_counts AS (
    SELECT id,count(*)::int AS overlaps,count(*) FILTER(WHERE is_tag)::int AS matched_tags
    FROM matched_terms GROUP BY id
   ), scored AS (
    SELECT c.*,COALESCE(m.overlaps,0)>0 AS "listeningMatch",
      ((CASE WHEN $3::text IS NOT NULL AND lower(c.category)=lower($3) THEN 5 ELSE 0 END)
       + LEAST(5,COALESCE(m.matched_tags,0)) + 2*LEAST(2,COALESCE(m.overlaps,0))
       + CASE WHEN c.interested THEN 2 ELSE 0 END)::int AS score
    FROM candidates c LEFT JOIN match_counts m ON m.id=c.id
   ) SELECT * FROM scored WHERE ($4::int IS NULL OR score<$4 OR (score=$4 AND id>$5::uuid))
     ORDER BY score DESC,id LIMIT 26`,[owner,kind??null,category??null,after?.score??null,after?.id??null])).rows;
  const items=rows.slice(0,25).map(row=>toItem(row));
  const last=items.at(-1);
  return {items,nextCursor:rows.length>25&&last?Buffer.from(JSON.stringify({score:last.score,id:last.id,...(ranking==='without-history'?{ranking}:{})})).toString('base64url'):null};
 }
 async setInterest(owner:string,id:string,interested:boolean){
  return this.tx(async client=>{
   const item=await client.query('SELECT id FROM suggestions WHERE id=$1 AND NOT archived FOR SHARE',[id]);if(!item.rowCount)throw new SuggestionError('UNAVAILABLE');
   if(interested)await client.query('INSERT INTO suggestion_interest(suggestion_id,owner_profile_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[id,owner]);
   else await client.query('DELETE FROM suggestion_interest WHERE suggestion_id=$1 AND owner_profile_id=$2',[id,owner]);
   return {interested};
  });
 }
 async interests(id:string,after?:string){
  const item=await this.database.query('SELECT id FROM suggestions WHERE id=$1',[id]);if(!item.rowCount)throw new SuggestionError('UNAVAILABLE');
  const rows=(await this.database.query<{profileId:string}>('SELECT owner_profile_id AS "profileId" FROM suggestion_interest WHERE suggestion_id=$1 AND ($2::uuid IS NULL OR owner_profile_id>$2) ORDER BY owner_profile_id LIMIT 26',[id,after??null])).rows;
  const items=rows.slice(0,25);return {items,nextCursor:rows.length>25?items.at(-1)!.profileId:null};
 }
}
