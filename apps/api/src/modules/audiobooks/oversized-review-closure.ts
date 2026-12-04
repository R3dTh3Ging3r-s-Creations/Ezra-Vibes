import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import {inOversizedReviewTransaction} from './oversized-review-transaction.js';
import {segmentsForBookSource} from './book-catalog.js';
import type {SealedChildAuthority} from './oversized-review-confirmation.js';
import {audiobookGroupAliasKey,reviewScopeFingerprintPage} from './review-snapshot.js';
import {continuationRelationAvailable,validateConfirmedContinuation} from './oversized-review-continuation.js';

const lightPageSize=256;
const densePageSize=32; // Independent ceiling for larger metadata or embedded geometry.
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export interface OversizedCloseRevision {jobId:string;epoch:string;revision:string}
type Mapping={kind:string;rate:number|null;start:string;end:string|null;title:string};
type Member={sourceId:string;mediaId:string;path:string;title:string;metadata:Record<string,unknown>;valid:boolean;mappings:Mapping[]};

/** Inactive existing-book closure. Uses one reconciliation-fenced snapshot;
 * proper Members context is supplied by the future authenticated registrar. */
export async function closeOversizedExistingBookParent(database:Pool,
 authority:Pick<SealedChildAuthority,'authorizeAdmin'>,actorId:string,reviewId:string,expected?:OversizedCloseRevision){
 if(!uuid.test(actorId)||!uuid.test(reviewId))throw new Error('Invalid oversized closure');
 return inOversizedReviewTransaction(database,'mutate',async client=>{
  // Keep the request pool's server and driver statement budgets intact.
  const parent=(await client.query<{root:string;job:string;epoch:string;revision:string;count:number;keys:unknown}>(`
   SELECT m.root_id AS root,m.job_id AS job,m.epoch::text AS epoch,m.revision,m.member_count AS count,r.group_keys AS keys
   FROM audiobook_group_reviews r JOIN audiobook_seal.root_head h ON h.root_id=r.root_id
   JOIN audiobook_seal.manifest m ON (m.root_id,m.job_id,m.epoch,m.review_id)=(h.root_id,h.job_id,h.epoch,r.id)
   WHERE r.id=$1 AND r.reason='large_folder' AND r.media_item_id IS NULL AND r.resolved_at IS NULL
    AND octet_length(r.group_keys::text)<=4096 FOR UPDATE OF r`,[reviewId])).rows[0];
  if(!parent)throw new Error('Stale oversized parent');
  await authority.authorizeAdmin(client,actorId,parent.root);
  if(expected&&(parent.job!==expected.jobId||parent.epoch!==expected.epoch||parent.revision!==expected.revision))
   throw new Error('Stale oversized parent');
  const key=Array.isArray(parent.keys)&&parent.keys.length===1?parent.keys[0]:null;
  const folder=typeof key==='string'&&key.startsWith('folder:')?key.slice(7):null;
  if(folder===null||folder.length>3999||folder.split('/').some(part=>!part||part==='.'||part==='..'||/[:\\\u0000]/.test(part)))
   throw new Error('Invalid oversized parent scope');
  const scope=[parent.root,parent.job,parent.epoch,reviewId];
  const targets=(await client.query<{id:string}>(`SELECT required_book_id AS id FROM audiobook_seal.child
   WHERE (root_id,job_id,epoch,review_id)=($1,$2,$3,$4) AND required_book_id IS NOT NULL LIMIT 2`,scope)).rows;
  if(targets.length!==1||!(await client.query(`SELECT b.id FROM audiobooks b JOIN audiobook_group_aliases a ON a.book_id=b.id
   WHERE b.id=$1 AND a.root_id=$2 AND a.group_key=$3 FOR UPDATE OF a,b`,
  [targets[0]!.id,parent.root,audiobookGroupAliasKey('folder:'+folder)])).rowCount)throw new Error('Oversized target changed');
  const target=targets[0]!.id;
  // With every sealed member matched below, any extra current row in the
  // entire legacy scope, including nested/absent rows, changes the count.
  const current=(await client.query<{count:number}>(`SELECT count(*)::int AS count FROM (
   SELECT id FROM source_files WHERE root_id=$1 AND left(relative_path,length($2)+1)=$2||'/' LIMIT $3
  ) bounded`,[parent.root,folder,parent.count+1])).rows[0]!.count;
  if(current!==parent.count)throw new Error('Oversized current inventory changed');
  const started=Date.now();
  // Unindexed per-member foreign-owner scans otherwise revisit other reviews
  // once for every page member. Probe each foreign decision once against both
  // immutable membership indexes in this same snapshot.
  const foreign=(await client.query<{found:boolean}>(`SELECT EXISTS (
   SELECT 1 FROM audiobook_review_assignments other WHERE other.review_id<>$4 AND (
    EXISTS(SELECT 1 FROM audiobook_seal.member sm
      WHERE (sm.root_id,sm.job_id,sm.epoch,sm.review_id,sm.source_id)=($1,$2,$3,$4,other.source_id))
    OR EXISTS(SELECT 1 FROM audiobook_seal.member sm
      WHERE (sm.root_id,sm.job_id,sm.epoch,sm.review_id,sm.media_id)=($1,$2,$3,$4,other.media_item_id))
   )) AS found`,scope)).rows[0];
  if(foreign?.found!==false)throw new Error('Oversized current ownership changed');
  const continuationAvailable=await continuationRelationAvailable(client);
  if(continuationAvailable){
   const links=(await client.query<{sourceId:string;childId:string;requestId:string}>(`SELECT source_id AS "sourceId",
    original_child_id AS "childId",original_request_id AS "requestId" FROM audiobook_seal.continuation
    WHERE (root_id,job_id,epoch,review_id)=($1,$2,$3,$4) LIMIT $5`,[...scope,parent.count+1])).rows;
   if(links.length){
    const validated=await validateConfirmedContinuation(client,{rootId:parent.root,jobId:parent.job,epoch:Number(parent.epoch),reviewId});
    if(validated.size!==links.length||links.some(link=>{
     const original=validated.get(link.sourceId);
     return original?.childId!==link.childId||original?.requestId!==link.requestId||original?.bookId!==target;
    }))throw new Error('Oversized inherited confirmation changed');
   }
  }
  const inheritedReceipt=continuationAvailable?`UNION ALL
   SELECT original.actor_id,original.target_book_id FROM audiobook_seal.continuation inherited
   JOIN audiobook_seal.confirmed_source original_source ON
    (original_source.child_id,original_source.request_id,original_source.source_id)=
    (inherited.original_child_id,inherited.original_request_id,inherited.source_id)
   JOIN audiobook_seal.confirmation original ON (original.child_id,original.request_id)=
    (original_source.child_id,original_source.request_id)
   WHERE (inherited.root_id,inherited.job_id,inherited.epoch,inherited.review_id,inherited.source_id)=
    (cm.root_id,cm.job_id,cm.epoch,cm.review_id,cm.source_id)`:'';
  let seen=0,cursor:string|null=null;
  let fingerprintIds:string[]=[];
  const hash=createHash('sha256');
  for(;;){
   if(Date.now()-started>15_000)throw new Error('Oversized closure page budget hit');
   const members:Member[]=(await client.query<Member>(`WITH candidates AS MATERIALIZED (
     SELECT source_id,media_id,content_hash FROM audiobook_seal.member
     WHERE (root_id,job_id,epoch,review_id)=($1,$2,$3,$4) AND source_id>COALESCE($7::uuid,'00000000-0000-0000-0000-000000000000'::uuid)
     ORDER BY source_id LIMIT $8
    ), page AS MATERIALIZED (
     SELECT source_id,media_id,content_hash FROM candidates
     ORDER BY source_id LIMIT (CASE WHEN EXISTS(
      SELECT 1 FROM candidates candidate JOIN media_items lightweight ON lightweight.id=candidate.media_id
       WHERE octet_length(lightweight.metadata::text)>4096 OR EXISTS(
        SELECT 1 FROM audiobook_chapter_sources cs
        WHERE cs.book_id=$6 AND cs.media_item_id=candidate.media_id LIMIT 1 OFFSET 1)
     ) THEN $9 ELSE $8 END)
    )
    SELECT p.source_id AS "sourceId",p.media_id AS "mediaId",left(s.relative_path,4000) AS path,left(m.title,1024) AS title,
      CASE WHEN octet_length(m.metadata::text)<=262144 THEN m.metadata END AS metadata,
      COALESCE(s.present AND m.kind='audiobook' AND m.availability='ready' AND s.content_hash=p.content_hash
       AND m.content_sha256=p.content_hash AND s.root_id=$1 AND s.media_item_id=p.media_id
       AND length(s.relative_path)<=4000 AND left(s.relative_path,length($5)+1)=$5||'/'
       AND strpos(substr(s.relative_path,length($5)+2),'/')=0 AND NULLIF(btrim(m.metadata->>'workId'),'') IS NULL
       AND EXISTS(SELECT 1 FROM audiobook_seal.child_member cm
        JOIN LATERAL (
         SELECT fresh.actor_id,fresh.target_book_id FROM audiobook_seal.confirmed_source cs
         JOIN audiobook_seal.confirmation fresh ON fresh.child_id=cs.child_id AND fresh.request_id=cs.request_id
         WHERE cs.child_id=cm.child_id AND cs.source_id=cm.source_id
         ${inheritedReceipt}
        ) receipt ON true
        JOIN audiobook_review_assignments assignment ON assignment.review_id=cm.review_id AND assignment.source_id=cm.source_id
         AND assignment.media_item_id=p.media_id AND assignment.actor_profile_id=receipt.actor_id AND assignment.book_id=receipt.target_book_id
        JOIN audiobook_review_scope_sources saved ON (saved.review_id,saved.source_id,saved.media_item_id)
          =(assignment.review_id,assignment.source_id,assignment.media_item_id)
        WHERE (cm.root_id,cm.job_id,cm.epoch,cm.review_id,cm.source_id)=($1,$2,$3,$4,p.source_id) AND receipt.target_book_id=$6)
       AND NOT EXISTS(SELECT 1 FROM source_files peer WHERE peer.media_item_id=p.media_id AND peer.id<>p.source_id)
       AND NOT EXISTS(SELECT 1 FROM audiobook_chapter_sources elsewhere WHERE elsewhere.media_item_id=p.media_id AND elsewhere.book_id<>$6),false) AS valid,
       mapping.rows AS mappings
    FROM page p LEFT JOIN source_files s ON s.id=p.source_id LEFT JOIN media_items m ON m.id=p.media_id
    CROSS JOIN LATERAL (SELECT COALESCE(json_agg(json_build_object('kind',records.kind,'rate',records.rate,
     'start',records.start_offset::text,'end',records.end_offset::text,'title',records.title) ORDER BY records.start_offset),'[]') AS rows FROM (
     SELECT cs.segment_kind AS kind,cs.sample_rate AS rate,cs.start_sample_offset AS start_offset,cs.end_sample_offset AS end_offset,c.title
     FROM audiobook_chapter_sources cs JOIN audiobook_chapters c ON (c.book_id,c.id)=(cs.book_id,cs.chapter_id)
     WHERE cs.book_id=$6 AND cs.media_item_id=p.media_id
      AND NOT EXISTS(SELECT 1 FROM audiobook_chapter_sources other WHERE other.chapter_id=cs.chapter_id AND
       (other.media_item_id<>cs.media_item_id OR other.start_sample_offset<>cs.start_sample_offset))
     ORDER BY cs.start_sample_offset LIMIT 1001
    ) records) mapping ORDER BY p.source_id`,[...scope,folder,target,cursor,lightPageSize,densePageSize])).rows;
   if(!members.length)break;
   seen+=members.length;
   if(seen>parent.count)throw new Error('Oversized seal count changed');
   for(const member of members){
    if(!member.valid||!member.metadata||!member.path||!member.mappings.length||member.mappings.length>1000)
     throw new Error('Oversized parent is incomplete or current ownership changed');
    const segments=segmentsForBookSource({rootId:parent.root,relativePath:member.path,mediaItemId:member.mediaId,title:member.title,metadata:member.metadata});
    if(!segments||segments.length!==member.mappings.length||segments.some((segment,index)=>{
     const m=member.mappings[index]!;
     return m.kind!==segment.kind||m.rate!==segment.sampleRate||m.start!==String(segment.start)||
      m.end!==(segment.end===null?null:String(segment.end))||m.title!==segment.title;
    }))throw new Error('Oversized current chapter geometry changed');
   }
   fingerprintIds.push(...members.map(member=>member.sourceId));
   if(fingerprintIds.length>=256){
    hash.update(await reviewScopeFingerprintPage(client,parent.root,reviewId,fingerprintIds.slice(0,256)),'ascii');
    fingerprintIds=fingerprintIds.slice(256);
   }
   cursor=members.at(-1)!.sourceId;
  }
  if(seen!==parent.count)throw new Error('Oversized seal count changed');
  // Deliberately use the exact fingerprint already used by BookRepository
  // when deciding whether an identical rescan should reopen a prior review.
  if(fingerprintIds.length)hash.update(await reviewScopeFingerprintPage(client,parent.root,reviewId,fingerprintIds),'ascii');
  const fingerprint=hash.digest('hex');
  if(Date.now()-started>15_000)throw new Error('Oversized closure fingerprint budget hit');
  await client.query('INSERT INTO audiobook_review_resolutions(review_id,scope_hash) VALUES($1,$2)',[reviewId,fingerprint]);
  await client.query('UPDATE audiobook_group_reviews SET resolved_at=CURRENT_TIMESTAMP WHERE id=$1',[reviewId]);
  await client.query(`INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details)
   VALUES(gen_random_uuid(),$1,'audiobook.review.resolve','audiobook_review',$2,$3)`,
  [actorId,reviewId,JSON.stringify({bookId:target,memberCount:seen})]);
  return {memberCount:seen,bookId:target};
 });
}
