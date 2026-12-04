import {createHash,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import type {PoolClient,QueryResultRow} from 'pg';
import {audiobookGroupAliasKey,reviewScopeFingerprintPage} from '../audiobooks/review-snapshot.js';
import {extractOversizedDirectFolderInventory,OversizedInventoryNotEligible} from './oversized-review-scan-inventory.js';
import type {OversizedReviewSealPublisher} from './oversized-review-seal-finalization.js';

import {boundedOversizedReviewMemberLimit} from '../audiobooks/oversized-review-limits.js';
import {validateConfirmedContinuation,type ConfirmedContinuation} from '../audiobooks/oversized-review-continuation.js';

const maxMembers=boundedOversizedReviewMemberLimit,dbMaximumMs=1500;
const digest=/^[a-f0-9]{64}$/;
const writePage=256;

// Only the reader's structural fields are permitted here. Unknown tags,
// chapters (even empty or truncated markers), provenance and edits abstain.
export const technicalWholeFileMetadataPredicate = `CASE WHEN jsonb_typeof(m.metadata)='object' THEN
 (m.metadata='{}'::jsonb OR (
  octet_length(m.metadata::text)<=1024
  AND m.metadata - ARRAY['container','codec','duration','sampleRate']::text[]='{}'::jsonb
  AND jsonb_typeof(m.metadata->'container')='string'
  AND m.metadata->>'container' ~ '^(MPEG|ADTS|FLAC|WAVE|Ogg|M4A|isom|mp4|QuickTime)[ -~]{0,96}$'
  AND jsonb_typeof(m.metadata->'codec')='string'
  AND m.metadata->>'codec' ~ '^[!-~][ -~]{0,127}$'
  AND NOT (m.metadata->>'codec' ~* 'WMA|WMV|Theora|Speex|MPEG-1 Layer 2')
  AND (NOT (m.metadata ? 'duration') OR CASE WHEN jsonb_typeof(m.metadata->'duration')='number' THEN
   (m.metadata->>'duration')::numeric BETWEEN 0 AND 31536000 ELSE false END)
  AND (NOT (m.metadata ? 'sampleRate') OR CASE WHEN jsonb_typeof(m.metadata->'sampleRate')='number'
    AND m.metadata->>'sampleRate' ~ '^[0-9]{1,6}$' THEN
   (m.metadata->>'sampleRate')::int BETWEEN 1 AND 768000 ELSE false END)
 )) ELSE false END`;
type Member={sourceId:string;mediaId:string;contentHash:string;evidenceHash:string};
const hashMembers=(rows:readonly Member[])=>createHash('sha256').update(JSON.stringify(rows)).digest('hex');

/**
 * Inactive scanner adapter. Only exact direct folders with one existing
 * alias and technical-only whole files may be sealed. Previously accepted
 * members require independently verified original confirmation evidence.
 * No request can choose a root, review, members, or a target. The durable
 * finalizer owns the locks, transaction, lease, and failure rollback.
 */
export function boundedOversizedReviewPublisher(approvedRoots:ReadonlySet<string>,budgetMs=5000):OversizedReviewSealPublisher{
 const roots=new Set(approvedRoots);
 if(!Number.isSafeInteger(budgetMs)||budgetMs<100||budgetMs>5000)throw Error('Invalid oversized writer budget');
 return {async publishFromReconciledInventory(tx,lease){
  if(!roots.has(lease.rootId))return;
  const end=performance.now()+budgetMs;
  const settings=(await tx.query<{prior:string;ms:number}>(`SELECT current_setting('statement_timeout') AS prior,setting::int AS ms
   FROM pg_settings WHERE name='statement_timeout'`)).rows[0]!;
  function remaining(){
   const left=Math.floor(end-performance.now());
   if(left<1)throw Error('Oversized writer time budget reached');
   return Math.min(left,settings.ms||dbMaximumMs,dbMaximumMs);
  }
  async function query<Row extends QueryResultRow>(text:string,values:unknown[]=[]){
   await tx.query("SELECT set_config('statement_timeout',$1,true)",[String(remaining())]);
   remaining();
   return tx.query<Row>(text,values);
  }
  const bounded={query} as Pick<PoolClient,'query'>;
  async function write(){
   const current=(await query<{id:string;key:string}>(`SELECT id,group_keys->>0 AS key
    FROM audiobook_group_reviews r WHERE root_id=$1 AND reason='large_folder' AND media_item_id IS NULL
     AND resolved_at IS NULL AND CASE WHEN jsonb_typeof(group_keys)='array' THEN jsonb_array_length(group_keys)=1 ELSE false END
     AND left(group_keys->>0,7)='folder:' AND octet_length(group_keys::text)<=4096
    LIMIT 2`,[lease.rootId])).rows;
   if(current.length!==1)return;
   const review=current[0]!;
   const target=(await query<{bookId:string}>(`SELECT a.book_id AS "bookId" FROM audiobook_group_aliases a JOIN audiobooks b ON b.id=a.book_id
    WHERE a.root_id=$1 AND a.group_key=$2`,[lease.rootId,audiobookGroupAliasKey(review.key)])).rows[0];
   if(!target)return;
   const members:Member[]=[];
   const fingerprint=createHash('sha256');
   let inherited:ReadonlyMap<string,ConfirmedContinuation>=new Map();
   try{
    const count=await extractOversizedDirectFolderInventory(bounded,{...lease,reviewId:review.id},async rows=>{
     const ids=rows.map(row=>row.sourceId);
     const observed=(await query(`SELECT s.id FROM source_files s JOIN media_items m ON m.id=s.media_item_id
      WHERE s.id=ANY($1::uuid[]) AND s.relative_path ~* '[.](wav|mp3|m4a|aac|flac|ogg|oga|opus)$'
      AND (${technicalWholeFileMetadataPredicate})
      AND NOT EXISTS(SELECT 1 FROM audiobook_upload_catalog_sources uc WHERE uc.media_item_id=m.id)`,[ids])).rowCount;
     if(observed!==ids.length)throw new OversizedInventoryNotEligible('Oversized writer cannot prove technical whole-file geometry');
     if(members.length+rows.length>maxMembers||rows.some(row=>!digest.test(row.contentHash)))throw Error('Oversized writer inventory bound changed');
     const hashes=await reviewScopeFingerprintPage(bounded,lease.rootId,review.id,ids);
     fingerprint.update(hashes,'ascii');
     members.push(...rows.map((row,i)=>({...row,evidenceHash:hashes.slice(i*64,(i+1)*64)})));
    },maxMembers);
    if(count!==members.length)throw Error('Oversized writer count changed');
    inherited=await validateConfirmedContinuation(bounded,{...lease,reviewId:review.id});
    const ids=new Set(members.map(member=>member.sourceId));
    if([...inherited].some(([id,origin])=>!ids.has(id)||origin.bookId!==target.bookId))
     throw new OversizedInventoryNotEligible('Oversized continuation leaves the complete inventory');
    for(let offset=0;offset<members.length;offset+=writePage){
     const fresh=members.slice(offset,offset+writePage).filter(member=>!inherited.has(member.sourceId)).map(member=>member.sourceId);
     if(!fresh.length)continue;
     const eligible=(await query(`SELECT s.id FROM source_files s WHERE s.id=ANY($1::uuid[])
      AND NOT EXISTS(SELECT 1 FROM audiobook_chapter_sources c WHERE c.media_item_id=s.media_item_id)
      AND NOT EXISTS(SELECT 1 FROM audiobook_review_assignments a WHERE a.source_id=s.id OR a.media_item_id=s.media_item_id)`,[fresh])).rowCount;
     if(eligible!==fresh.length)throw new OversizedInventoryNotEligible('Oversized writer cannot prove source ownership');
    }
   }catch(error){
    if(error instanceof OversizedInventoryNotEligible)return; // No writes have begun.
    throw error;
   }
   const revision=fingerprint.digest('hex'),bind=[lease.rootId,lease.jobId,lease.epoch,review.id,revision];
   for(let offset=0;offset<members.length;offset+=writePage){
    const slice=members.slice(offset,offset+writePage);
    await query(`INSERT INTO audiobook_seal.member SELECT $1,$2,$3,$4,$5,* FROM unnest($6::uuid[],$7::uuid[],$8::text[],$9::text[])`,
     [...bind,slice.map(x=>x.sourceId),slice.map(x=>x.mediaId),slice.map(x=>x.contentHash),slice.map(x=>x.evidenceHash)]);
   }
   const origins=[...inherited];
   for(let offset=0;offset<origins.length;offset+=writePage){
    const slice=origins.slice(offset,offset+writePage);
    await query(`INSERT INTO audiobook_seal.continuation(root_id,job_id,epoch,review_id,source_id,original_child_id,original_request_id)
     SELECT $1,$2,$3,$4,* FROM unnest($5::uuid[],$6::uuid[],$7::uuid[])`,
    [...bind.slice(0,4),slice.map(([id])=>id),slice.map(([,origin])=>origin.childId),slice.map(([,origin])=>origin.requestId)]);
   }
   await query('INSERT INTO audiobook_seal.manifest VALUES($1,$2,$3,$6,$7,$4,$5,$8,$9)',
    [...bind,lease.actorId,lease.workerId,members.length,hashMembers(members)]);
   for(let offset=0;offset<members.length;offset+=1000){
    const slice=members.slice(offset,offset+1000),id=randomUUID();
    for(let index=0;index<slice.length;index+=writePage)
     await query('INSERT INTO audiobook_seal.child_member SELECT $6,$1,$2,$3,$4,$5,unnest($7::uuid[])',
      [...bind,id,slice.slice(index,index+writePage).map(x=>x.sourceId)]);
    await query('INSERT INTO audiobook_seal.child VALUES($6,$1,$2,$3,$4,$5,$7,$8,$9)',
     [...bind,id,slice.length,hashMembers(slice),offset===0?target.bookId:null]);
   }
   await query('INSERT INTO audiobook_seal.root_head VALUES($1,$2,$3)',bind.slice(0,3));
   // Make the insert-specific deferred constraints run under the same budget
   // without affecting existing scanner constraints or leaving mode changed.
   const names=['member_exact_manifest_fk','exact_count',
    'child_member_exact_child_fk','exact_child_count'];
   const existing=(await query<{conname:string}>(`SELECT conname FROM pg_constraint WHERE connamespace='audiobook_seal'::regnamespace
    AND condeferrable AND conrelid IN ('audiobook_seal.member'::regclass,'audiobook_seal.manifest'::regclass,
                                      'audiobook_seal.child_member'::regclass,'audiobook_seal.child'::regclass)`)).rows;
   if(existing.length!==names.length||existing.some(row=>!names.includes(row.conname)))throw Error('Oversized writer draft constraint identity changed');
   const qualified=names.map(name=>'audiobook_seal.'+name).join(',');
   await query('SET CONSTRAINTS '+qualified+' IMMEDIATE');
   await query('SET CONSTRAINTS '+qualified+' DEFERRED');
  }
  await write();remaining();
  await tx.query("SELECT set_config('statement_timeout',$1,true)",[settings.prior]);
 }};
}
