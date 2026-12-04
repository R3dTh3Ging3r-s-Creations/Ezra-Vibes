import {createHash,randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {segmentsForBookSource,type BookSource} from './book-catalog.js';
import {appendReviewChapters,AudiobookReviewDecisionError} from './review-service.js';
import {audiobookGroupAliasKey} from './review-snapshot.js';
import type {SealedChildAuthority} from './oversized-review-confirmation.js';

type Child=Parameters<SealedChildAuthority['revalidateCurrentSelection']>[1];
type Command=Parameters<SealedChildAuthority['revalidateCurrentSelection']>[2];
type CurrentRow={sourceId:string;mediaId:string;path:string;title:string;metadata:Record<string,unknown>;hash:string};
const sha=/^[a-f0-9]{64}$/;
const validPath=(value:string)=>value.length>0&&value.length<=4000&&
 !value.split('/').some(part=>!part||part==='.'||part==='..'||/[:\\\u0000]/.test(part));

/** Inactive, existing book only. Grant verification must be bound by the
 * trusted request adapter to the current Members identity and app session. */
export function oversizedExistingBookAuthority(config:{
 roots:ReadonlySet<string>;
 requireCurrentMembersGrant:(actorId:string)=>Promise<void>;
}):SealedChildAuthority{
 async function current(client:PoolClient,child:Child,input:Command){
  if(input.sourceIds.length<1||input.sourceIds.length>25||!config.roots.has(child.rootId))throw new AudiobookReviewDecisionError('REVIEW_UNAVAILABLE');
  const review=(await client.query<{keys:unknown}>(`SELECT group_keys AS keys FROM audiobook_group_reviews
   WHERE id=$1 AND root_id=$2 AND reason='large_folder' AND media_item_id IS NULL AND resolved_at IS NULL
    AND octet_length(group_keys::text)<=4096 FOR UPDATE`,[child.reviewId,child.rootId])).rows[0];
  const key=Array.isArray(review?.keys)&&review.keys.length===1?review.keys[0]:null;
  if(typeof key!=='string'||!key.startsWith('folder:')||!validPath(key.slice(7)))throw new AudiobookReviewDecisionError('REVIEW_UNSUPPORTED');
  const binding=await client.query<{bookId:string}>(`SELECT required_book_id AS "bookId" FROM audiobook_seal.child
   WHERE (root_id,job_id,epoch,review_id) = ($1,$2,$3,$4) AND required_book_id IS NOT NULL LIMIT 2`,
  [child.rootId,child.jobId,child.epoch,child.reviewId]);
  if(binding.rows.length!==1||binding.rows[0]!.bookId!==input.targetBookId)throw new AudiobookReviewDecisionError('BOOK_UNAVAILABLE');
  const owner=await client.query(`SELECT b.id FROM audiobook_group_aliases a JOIN audiobooks b ON b.id=a.book_id
   WHERE a.root_id=$1 AND a.group_key=$2 AND b.id=$3 FOR UPDATE OF a,b`,
  [child.rootId,audiobookGroupAliasKey(key),input.targetBookId]);
  if(owner.rowCount!==1)throw new AudiobookReviewDecisionError('BOOK_UNAVAILABLE');
  const rows=(await client.query<CurrentRow>(`
   SELECT s.id AS "sourceId",m.id AS "mediaId",s.relative_path AS path,left(m.title,1024) AS title,
    m.metadata,s.content_hash AS hash
   FROM unnest($6::uuid[]) WITH ORDINALITY AS selected(source_id,ordinal)
   JOIN audiobook_seal.member seal ON seal.root_id=$1 AND seal.job_id=$2 AND seal.epoch=$3 AND seal.review_id=$4 AND seal.source_id=selected.source_id
   JOIN source_files s ON s.id=selected.source_id AND s.root_id=seal.root_id AND s.media_item_id=seal.media_id
   JOIN media_items m ON m.id=s.media_item_id
   WHERE s.present AND m.kind='audiobook' AND m.availability='ready' AND s.content_hash=seal.content_hash AND m.content_sha256=seal.content_hash
    AND length(s.relative_path)<=4000 AND left(s.relative_path,length($5)+1)=$5||'/'
    AND strpos(substr(s.relative_path,length($5)+2),'/')=0 AND NULLIF(btrim(m.metadata->>'workId'),'') IS NULL
    AND jsonb_typeof(m.metadata)='object' AND octet_length(m.metadata::text)<=262144
    AND NOT EXISTS(SELECT 1 FROM source_files alias WHERE alias.media_item_id=m.id AND alias.id<>s.id)
    AND NOT EXISTS(SELECT 1 FROM audiobook_chapter_sources mapping WHERE mapping.media_item_id=m.id)
    AND NOT EXISTS(SELECT 1 FROM audiobook_review_assignments assignment WHERE assignment.source_id=s.id OR assignment.media_item_id=m.id)
   ORDER BY selected.ordinal FOR UPDATE OF s,m`,[child.rootId,child.jobId,child.epoch,child.reviewId,key.slice(7),input.sourceIds])).rows;
  if(rows.length!==input.sourceIds.length)throw new AudiobookReviewDecisionError('SOURCE_UNAVAILABLE');
  let chapterCount=0;
  return rows.map(row=>{
   if(!validPath(row.path)||!/\.(?:mp3|m4a|aac|flac|wav|ogg|oga|opus|m4b)$/i.test(row.path)||!sha.test(row.hash))throw new AudiobookReviewDecisionError('SOURCE_UNAVAILABLE');
   const source:BookSource={rootId:child.rootId,relativePath:row.path,mediaItemId:row.mediaId,title:row.title,metadata:row.metadata};
   const segments=segmentsForBookSource(source);
   if(!segments||!segments.length)throw new AudiobookReviewDecisionError('SOURCE_UNAVAILABLE');
   chapterCount+=segments.length;
   if(chapterCount>1000)throw new AudiobookReviewDecisionError('REVIEW_PARTIAL');
   const geometryDigest=createHash('sha256').update(JSON.stringify(['oversized-book-geometry-v1',row.path,row.hash,
    segments.map(segment=>[segment.kind,segment.sampleRate,segment.start,segment.end,segment.title])])).digest('hex');
   return {source,evidence:{sourceId:row.sourceId,mediaId:row.mediaId,geometryDigest}};
  });
 }
 return {
  async authorizeAdmin(client,actorId,rootId){
   if(!config.roots.has(rootId)||!(await client.query("SELECT id FROM profiles WHERE id=$1 AND role='admin' FOR UPDATE",[actorId])).rowCount)
    throw new AudiobookReviewDecisionError('REVIEW_UNAVAILABLE');
   await config.requireCurrentMembersGrant(actorId);
  },
  async revalidateCurrentSelection(client,child,input){return (await current(client,child,input)).map(row=>row.evidence);},
  async applyExactSelection(client,child,input,actorId,evidence){
   const validated=await current(client,child,input);
   if(validated.some(({evidence:row},index)=>row.geometryDigest!==evidence[index]?.geometryDigest||row.sourceId!==evidence[index]?.sourceId||row.mediaId!==evidence[index]?.mediaId))
    throw new AudiobookReviewDecisionError('STALE_REVIEW');
   const identities=validated.map(({evidence:row})=>({sourceId:row.sourceId,mediaItemId:row.mediaId}));
   await appendReviewChapters(client,input.targetBookId,validated.map(row=>row.source),identities,input.sourceIds,true);
   await client.query(`INSERT INTO audiobook_review_scope_sources(review_id,source_id,media_item_id)
    SELECT $1,* FROM unnest($2::uuid[],$3::uuid[]) ON CONFLICT DO NOTHING`,
   [child.reviewId,input.sourceIds,identities.map(row=>row.mediaItemId)]);
   await client.query(`INSERT INTO audiobook_review_assignments(review_id,source_id,media_item_id,book_id,actor_profile_id)
    SELECT $1,source_id,media_id,$4,$5 FROM unnest($2::uuid[],$3::uuid[]) AS selected(source_id,media_id)`,
   [child.reviewId,input.sourceIds,identities.map(row=>row.mediaItemId),input.targetBookId,actorId]);
   await client.query(`INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details)
    VALUES($1,$2,'audiobook.review.assign','audiobook_review',$3,$4)`,
   [randomUUID(),actorId,child.reviewId,JSON.stringify({bookId:input.targetBookId,sourceIds:input.sourceIds,childId:child.childId,complete:false})]);
  }
 };
}
