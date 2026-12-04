import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import {segmentsForBookSource} from './book-catalog.js';
import {sealedChildSelectionDigest} from './oversized-review-confirmation.js';
import {boundedOversizedReviewMemberLimit} from './oversized-review-limits.js';
import {OversizedInventoryNotEligible,type OversizedInventoryKey} from '../library/oversized-review-scan-inventory.js';

type Transaction=Pick<PoolClient,'query'>;
export type ConfirmedContinuation={bookId:string;childId:string;requestId:string};
type Mapping={kind:string;rate:number|null;start:string;end:string|null;title:string;shared:boolean};
type ReceiptRow={rootId:string;jobId:string;epoch:string;reviewId:string;revision:string;childId:string;digest:string;
 requiredBookId:string|null;requestId:string;bookId:string;actorId:string;selectionCount:number;selectionDigest:string;
 sourceId:string;mediaId:string;ordinal:number;path:string;title:string;hash:string;metadata:Record<string,unknown>|null;
 valid:boolean;mappings:Mapping[]};

/** Previous schemas can still publish wholly unassigned folders. A new
 * continuation requires the separately reviewed schema and actor packet. */
export async function continuationRelationAvailable(client:Transaction):Promise<boolean>{
 return (await client.query<{available:boolean}>("SELECT to_regclass('audiobook_seal.continuation') IS NOT NULL AS available")).rows[0]?.available===true;
}

/** Called under the scanner's reconciliation fence, after complete inventory
 * extraction and before any seal writes, or during closure after its complete
 * current-inventory proof. Staging may already have been pruned at closure.
 * Replay original selection digests against current sources and independently verify accepted chapter ownership.
 * Links always name original human commands, including after repeated rescans. */
export async function validateConfirmedContinuation(client:Transaction,key:OversizedInventoryKey):Promise<ReadonlyMap<string,ConfirmedContinuation>>{
 const continued=new Map<string,ConfirmedContinuation>();
 if(!await continuationRelationAvailable(client))return continued;
 const review=(await client.query<{folder:string;bookId:string}>(`SELECT substr(r.group_keys->>0,8) AS folder,a.book_id AS "bookId"
  FROM audiobook_group_reviews r JOIN audiobook_group_aliases a ON a.root_id=r.root_id AND a.group_key=encode(sha256(convert_to(r.group_keys->>0,'UTF8')),'hex')
  WHERE r.id=$2 AND r.root_id=$1 AND r.resolved_at IS NULL AND r.reason='large_folder' AND r.media_item_id IS NULL
   AND CASE WHEN jsonb_typeof(r.group_keys)='array' THEN jsonb_array_length(r.group_keys)=1 ELSE false END
   AND left(r.group_keys->>0,7)='folder:' AND octet_length(r.group_keys::text)<=4096`,
 [key.rootId,key.reviewId])).rows[0];
 if(!review)throw new OversizedInventoryNotEligible('Oversized continuation target changed');
 const receipts=new Map<string,ReceiptRow[]>();
 let cursor:Pick<ReceiptRow,'childId'|'requestId'|'ordinal'>|undefined,seen=0;
 for(;;){
  const rows:ReceiptRow[]=(await client.query<ReceiptRow>(`SELECT c.root_id AS "rootId",c.job_id AS "jobId",c.epoch::text AS epoch,
  c.review_id AS "reviewId",c.revision,c.child_id AS "childId",c.digest,c.required_book_id AS "requiredBookId",
  receipt.request_id AS "requestId",receipt.target_book_id AS "bookId",receipt.actor_id AS "actorId",
  receipt.selection_count AS "selectionCount",receipt.selection_digest AS "selectionDigest",
  cs.source_id AS "sourceId",old.media_id AS "mediaId",cs.ordinal,s.relative_path AS path,left(m.title,1024) AS title,
  s.content_hash AS hash,CASE WHEN octet_length(m.metadata::text)<=1024 THEN m.metadata END AS metadata,
  COALESCE(s.root_id=$1 AND s.media_item_id=old.media_id AND s.content_hash=old.content_hash
   AND s.present AND m.kind='audiobook' AND m.availability='ready' AND m.content_sha256=old.content_hash
   AND length(s.relative_path)<=4000 AND left(s.relative_path,length($5)+1)=$5||'/'
   AND strpos(substr(s.relative_path,length($5)+2),'/')=0
   AND receipt.target_book_id=$6
   AND EXISTS(SELECT 1 FROM audiobook_review_assignments a JOIN audiobook_review_scope_sources saved
     ON (saved.review_id,saved.source_id,saved.media_item_id)=(a.review_id,a.source_id,a.media_item_id)
    WHERE a.review_id=$2 AND a.source_id=cs.source_id AND a.media_item_id=old.media_id
     AND a.book_id=receipt.target_book_id AND a.actor_profile_id=receipt.actor_id)
   AND NOT EXISTS(SELECT 1 FROM audiobook_review_assignments other WHERE (other.source_id=cs.source_id OR other.media_item_id=old.media_id)
    AND (other.review_id<>$2 OR other.source_id<>cs.source_id OR other.media_item_id<>old.media_id
     OR other.book_id<>receipt.target_book_id OR other.actor_profile_id<>receipt.actor_id))
   AND NOT EXISTS(SELECT 1 FROM source_files peer WHERE peer.media_item_id=old.media_id AND peer.id<>cs.source_id)
   AND NOT EXISTS(SELECT 1 FROM audiobook_upload_catalog_sources uploaded WHERE uploaded.media_item_id=old.media_id),false) AS valid,
  mapping.rows AS mappings
 FROM audiobook_seal.child c JOIN audiobook_seal.confirmation receipt USING(child_id)
 JOIN audiobook_seal.confirmed_source cs USING(child_id,request_id)
 JOIN audiobook_seal.member old ON (old.root_id,old.job_id,old.epoch,old.review_id,old.source_id)=
  (c.root_id,c.job_id,c.epoch,c.review_id,cs.source_id)
 LEFT JOIN source_files s ON s.id=cs.source_id LEFT JOIN media_items m ON m.id=s.media_item_id
 CROSS JOIN LATERAL (SELECT COALESCE(json_agg(row_to_json(records)),'[]') AS rows FROM (
  SELECT mapping.segment_kind AS kind,mapping.sample_rate AS rate,mapping.start_sample_offset::text AS start,
   mapping.end_sample_offset::text AS "end",chapter.title,
   EXISTS(SELECT 1 FROM audiobook_chapter_sources other WHERE other.chapter_id=mapping.chapter_id
    AND (other.media_item_id<>mapping.media_item_id OR other.start_sample_offset<>mapping.start_sample_offset)) AS shared
  FROM audiobook_chapter_sources mapping JOIN audiobook_chapters chapter ON (chapter.book_id,chapter.id)=(mapping.book_id,mapping.chapter_id)
  WHERE mapping.media_item_id=old.media_id AND mapping.book_id=receipt.target_book_id
  ORDER BY mapping.start_sample_offset LIMIT 2
 ) records) mapping
 WHERE c.root_id=$1 AND c.review_id=$2 AND (c.job_id,c.epoch)<>($3::uuid,$4::bigint)
  AND NOT EXISTS(SELECT 1 FROM audiobook_chapter_sources elsewhere WHERE elsewhere.media_item_id=old.media_id AND elsewhere.book_id<>receipt.target_book_id)
  AND ($7::uuid IS NULL OR (c.child_id,receipt.request_id,cs.ordinal)>($7::uuid,$8::uuid,$9::int))
 ORDER BY c.child_id,receipt.request_id,cs.ordinal LIMIT 256`,
 [key.rootId,key.reviewId,key.jobId,key.epoch,review.folder,review.bookId,cursor?.childId??null,cursor?.requestId??null,cursor?.ordinal??null])).rows;
  if(!rows.length)break;
  seen+=rows.length;
  if(seen>boundedOversizedReviewMemberLimit)throw new OversizedInventoryNotEligible('Oversized continuation exceeds inventory bound');
  for(const row of rows){
  if(!row.valid||!row.metadata||continued.has(row.sourceId)||row.mappings.length!==1||row.requiredBookId!==null&&row.requiredBookId!==row.bookId)
   throw new OversizedInventoryNotEligible('Oversized continuation ownership changed');
  const segments=segmentsForBookSource({rootId:key.rootId,relativePath:row.path,mediaItemId:row.mediaId,title:row.title,metadata:row.metadata});
  const mapping=row.mappings[0],segment=segments?.[0];
  if(!segment||segments?.length!==1||!mapping||mapping.shared||mapping.kind!==segment.kind||mapping.rate!==segment.sampleRate||
   mapping.start!==String(segment.start)||mapping.end!==(segment.end===null?null:String(segment.end))||mapping.title!==segment.title)
   throw new OversizedInventoryNotEligible('Oversized continuation chapter geometry changed');
  continued.set(row.sourceId,{bookId:row.bookId,childId:row.childId,requestId:row.requestId});
  const receiptKey=row.childId+':'+row.requestId;
  const receipt=receipts.get(receiptKey)??[];receipt.push(row);receipts.set(receiptKey,receipt);
  }
  cursor=rows.at(-1);
  if(rows.length<256)break;
 }
 for(const receipt of receipts.values()){
  const first=receipt[0];
  if(!first||receipt.length!==first.selectionCount||receipt.some((row,index)=>row.ordinal!==index+1))
   throw new OversizedInventoryNotEligible('Oversized continuation command is incomplete');
  const evidence=receipt.map(row=>({sourceId:row.sourceId,mediaId:row.mediaId,
   geometryDigest:createHash('sha256').update(JSON.stringify(['oversized-book-geometry-v1',row.path,row.hash,
    row.mappings.map(mapping=>[mapping.kind,mapping.rate,Number(mapping.start),mapping.end===null?null:Number(mapping.end),mapping.title])])).digest('hex')}));
  if(sealedChildSelectionDigest(first,first.bookId,evidence)!==first.selectionDigest)
   throw new OversizedInventoryNotEligible('Oversized continuation command geometry changed');
 }
 return continued;
}
