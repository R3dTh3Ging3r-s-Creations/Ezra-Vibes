import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import type {CandidateTargetResolver} from './candidate-target.js';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const hash=/^[a-f0-9]{64}$/;
type Bound={receipt_id:string;item_kind:'track'|'audiobook';item_id:string;source_sha256:string;width:number;height:number;epoch:string};

const key=(row:Bound)=>JSON.stringify([row.receipt_id,row.item_kind,row.item_id,row.source_sha256,row.width,row.height,row.epoch]);
export const replacementPreviewFingerprint=(row:Bound,catalogFingerprint:string)=>createHash('sha256')
 .update(JSON.stringify(['ezra-artwork-replacement-preview-v1',key(row),catalogFingerprint])).digest('hex');

const replacementBindings=`
   FROM artwork_replacement_fulfillments f
   JOIN artwork_review_candidates c ON c.id=f.candidate_id AND c.status='pending'
    AND c.item_kind=f.item_kind AND c.item_id=f.item_id AND c.source_type='generated'
    AND c.source_reference='replacement:'||f.receipt_id::text AND c.checksum=f.source_sha256
    AND c.width=f.width AND c.height=f.height
   JOIN admin_audit_events a ON a.id=f.receipt_id AND a.action='artwork.candidate.replacement_requested'
    AND a.target_type='artwork_candidate' AND a.details->>'itemId'=f.item_id::text
    AND a.details->>'kind'=f.item_kind
   JOIN artwork_target_epochs e ON e.kind=f.item_kind AND e.item_id=f.item_id
    AND e.epoch::text=a.details->>'targetEpoch'
`;

/** Explicit replacement-only composition. The caller must use the private
 * signed Admin preview route and the same resolver for CandidateIntake.
 * No startup caller or registration of the draft marker schema. */
export function createLocalReplacementPreviewResolver(
 db:Pick<Pool,'query'>, current:CandidateTargetResolver['resolveCurrent'],
):CandidateTargetResolver['resolveCurrent']{
 const capture=async(id:string,revision:number)=>{
  const {rows:[row]}=await db.query<Bound>(`
   SELECT f.receipt_id, f.item_kind, f.item_id, f.source_sha256, f.width, f.height, e.epoch::text
   ${replacementBindings}
   WHERE f.candidate_id=$1 AND c.revision=$2 AND f.queued_at IS NOT NULL`,[id,revision]);
  return row;
 };
 return async(candidateId,revision)=>{
  if(typeof candidateId!=='string'||!uuid.test(candidateId)||!Number.isSafeInteger(revision)||revision<1||revision>2147483647)return null;
  const id=candidateId.toLowerCase();
  const bound=await capture(id,revision);
  if(!bound)return null;
  const verified=await current(id,revision);
  if(!verified||verified.identity.candidateId!==id||verified.identity.revision!==revision||
     verified.identity.sourceChecksum!==bound.source_sha256||!hash.test(verified.identity.targetFingerprint)||
     verified.width!==bound.width||verified.height!==bound.height)return null;
  const latest=await capture(id,revision);
  if(!latest||key(bound)!==key(latest))return null;
  const targetFingerprint=replacementPreviewFingerprint(bound,verified.identity.targetFingerprint);
  return {...verified,identity:{...verified.identity,targetFingerprint}};
 };
}

/** Cheap page-scoped hint only. GET still revalidates the physical source,
 * exact resolver fingerprint and private object before returning any bytes. */
export async function preparedReplacementPreviewRevisions(
 db:Pick<Pool,'query'>, candidates:readonly {id:string;revision:number}[],
):Promise<ReadonlySet<string>>{
 if(!candidates.length)return new Set();
 if(candidates.length>100||candidates.some(c=>!uuid.test(c.id)||!Number.isSafeInteger(c.revision)||c.revision<1||c.revision>2147483647))
  throw new Error('Invalid artwork preview page');
 const {rows}=await db.query<{id:string;revision:number}>(`
   SELECT c.id,c.revision
   ${replacementBindings}
   JOIN unnest($1::uuid[],$2::int[]) AS page(id,revision) ON page.id=c.id AND page.revision=c.revision
   JOIN artwork_candidate_artifacts k ON k.candidate_id=c.id AND k.candidate_revision=c.revision
    AND k.source_checksum=f.source_sha256 AND k.width=f.width AND k.height=f.height AND k.state='ready'
   WHERE f.queued_at IS NOT NULL`,[candidates.map(c=>c.id),candidates.map(c=>c.revision)]);
 return new Set(rows.map(row=>row.id+':'+row.revision));
}
