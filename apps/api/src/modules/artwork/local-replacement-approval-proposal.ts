import {createHash,randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import type {CandidateIntake} from './candidate-intake.js';
import type {CandidateTargetResolver} from './candidate-target.js';
import {ArtworkQueueError} from './review-queue.js';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const event='artwork.candidate.local_preview_approved';
type ApprovalRow={candidate_id:string;reviewed_revision:number;storage_key:string;item_kind:'track'|'audiobook';item_id:string;receipt_id:string;epoch:string;provider:string;attribution:string;source_reference:string;source_sha256:string;png_sha256:string;width:number;height:number;target_fingerprint:string;byte_length:number};
const guardedBindings=`
  FROM artwork_replacement_fulfillments f
  JOIN artwork_review_candidates c ON c.id=f.candidate_id AND c.item_kind=f.item_kind AND c.item_id=f.item_id
   AND c.source_type='generated' AND c.source_reference='replacement:'||f.receipt_id::text
   AND c.checksum=f.source_sha256 AND c.width=f.width AND c.height=f.height
  JOIN admin_audit_events i ON i.id=f.receipt_id AND i.action='artwork.candidate.replacement_requested'
   AND i.target_type='artwork_candidate' AND i.details->>'itemId'=f.item_id::text AND i.details->>'kind'=f.item_kind
  JOIN artwork_target_epochs e ON e.kind=f.item_kind AND e.item_id=f.item_id AND e.epoch::text=i.details->>'targetEpoch'
  JOIN artwork_candidate_artifacts p ON p.candidate_id=c.id AND p.source_checksum=f.source_sha256
   AND p.width=f.width AND p.height=f.height AND p.state='ready'
`;
const boundFields=`c.id AS candidate_id,p.candidate_revision AS reviewed_revision,p.storage_key,f.item_kind,f.item_id,f.receipt_id,e.epoch::text,c.provider,c.attribution,
 c.source_reference,f.source_sha256,p.checksum AS png_sha256,p.width,p.height,p.target_fingerprint,p.byte_length`;

/** Optional Admin review only. Does not publish, enable a delivery route,
 * edit source files, or register any startup capability. */
export function createLocalReplacementApproval(db:Pool,deps:{
 resolveCurrent:CandidateTargetResolver['resolveCurrent'];
 intake:Pick<CandidateIntake,'readReady'>;
}){
 return async(actor:string,id:string,revision:number)=>{
  if(!uuid.test(actor)||!uuid.test(id)||!Number.isSafeInteger(revision)||revision<1||revision>=2147483647)
   throw new ArtworkQueueError('invalid');
  if(!(await db.query("SELECT 1 FROM profiles WHERE id=$1 AND role='admin'",[actor])).rowCount)
   throw new ArtworkQueueError('forbidden');
  const scope=await deps.resolveCurrent(id.toLowerCase(),revision);
  if(!scope||scope.identity.candidateId!==id.toLowerCase()||scope.identity.revision!==revision)
   throw new ArtworkQueueError('conflict');
  const image=await deps.intake.readReady(scope.identity);
  if(!image||image.width!==scope.width||image.height!==scope.height||image.mime!=='image/png'||
    image.byteLength!==image.bytes.length||createHash('sha256').update(image.bytes).digest('hex')!==image.checksum)
   throw new ArtworkQueueError('conflict');

  const client=await db.connect();let broken:Error|undefined;
  const onError=(error:Error)=>{broken??=error;};client.on('error',onError);
  try{
   await client.query("BEGIN; SET LOCAL lock_timeout='750ms'; SET LOCAL statement_timeout='5s'");
   await client.query("SELECT pg_advisory_xact_lock(hashtext('library-reconciliation'))");
   if(!(await client.query("SELECT 1 FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor])).rowCount)
    throw new ArtworkQueueError('forbidden');
   const row=(await client.query<ApprovalRow>(`SELECT ${boundFields} ${guardedBindings}
    WHERE c.id=$1 AND c.revision=$2 AND c.status='pending' AND p.candidate_revision=c.revision AND f.queued_at IS NOT NULL
    FOR UPDATE OF c FOR SHARE OF e,p`,[id,revision])).rows[0];
   if(!row||row.target_fingerprint!==scope.identity.targetFingerprint||row.source_sha256!==scope.identity.sourceChecksum||
      row.png_sha256!==image.checksum||row.width!==image.width||row.height!==image.height||row.byte_length!==image.byteLength)
    throw new ArtworkQueueError('conflict');
   const approvalId=randomUUID();
   await client.query("UPDATE artwork_review_candidates SET status='approved',revision=revision+1,decided_by=$2,decided_at=clock_timestamp() WHERE id=$1",[id,actor]);
   await client.query(`INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details)
    VALUES($1,$2,$3,'artwork_candidate',$4,$5)`,[approvalId,actor,event,id,{
    kind:row.item_kind,itemId:row.item_id,receiptId:row.receipt_id,targetEpoch:row.epoch,
    reviewedRevision:revision,approvedRevision:revision+1,provider:row.provider,attribution:row.attribution,
    sourceReference:row.source_reference,sourceChecksum:row.source_sha256,pngChecksum:row.png_sha256,
    targetFingerprint:row.target_fingerprint,width:row.width,height:row.height,byteLength:row.byte_length,
   }]);
   if(broken)throw broken;
   await client.query('COMMIT');
   return {status:'approved' as const,approvalId};
  }catch(error){
   await client.query('ROLLBACK').catch(()=>{broken??=new Error('Artwork approval connection unavailable');});
   throw error;
  }finally{client.release(broken);client.off('error',onError);}
 };
}

/** Catalog authorization prerequisite for a separately approved publisher.
 * Positive state is not permission to serve the private staged PNG. */
const exactApproval=`a.action='${event}' AND a.target_type='artwork_candidate'
   AND a.target_id=c.id AND a.actor_profile_id=c.decided_by
   AND f.queued_at IS NOT NULL AND c.status='approved'
   AND a.details->>'kind'=f.item_kind AND a.details->>'itemId'=f.item_id::text
   AND a.details->>'receiptId'=f.receipt_id::text AND a.details->>'targetEpoch'=e.epoch::text
   AND a.details->>'targetFingerprint'=p.target_fingerprint AND a.details->>'sourceChecksum'=f.source_sha256
   AND a.details->>'pngChecksum'=p.checksum AND a.details->>'byteLength'=p.byte_length::text
   AND a.details->>'width'=p.width::text AND a.details->>'height'=p.height::text
   AND a.details->>'reviewedRevision'=p.candidate_revision::text
   AND a.details->>'approvedRevision'=c.revision::text AND p.candidate_revision=c.revision-1`;

export async function readLocalArtworkApprovalBinding(db:Pick<Pool,'query'>,approvalId:string,kind:'track'|'audiobook',itemId:string){
 if(!uuid.test(approvalId)||!uuid.test(itemId)||!['track','audiobook'].includes(kind))return null;
 const {rows:[row]}=await db.query<ApprovalRow>(`SELECT ${boundFields} ${guardedBindings}
  JOIN admin_audit_events a ON a.id=$1
  WHERE f.item_kind=$2 AND f.item_id=$3 AND ${exactApproval}`,[approvalId,kind,itemId]);
 return row??null;
}
export async function lookupLocalArtworkApproval(db:Pick<Pool,'query'>,approvalId:string,kind:'track'|'audiobook',itemId:string){
 const row=await readLocalArtworkApprovalBinding(db,approvalId,kind,itemId);
 return row?{kind:row.item_kind,itemId:row.item_id,epoch:row.epoch,checksum:row.png_sha256,width:row.width,height:row.height}:null;
}

/** Page-local availability hint, not authority to read bytes. No filesystem
 * or provider work is permitted on the catalog browse path. */
export async function listManagedLocalTrackCoverHints(db:Pick<Pool,'query'>,trackIds:readonly string[]){
 if(!trackIds.length)return new Map<string,string>();
 if(trackIds.length>100||trackIds.some(id=>typeof id!=='string'||!uuid.test(id)))throw new ArtworkQueueError('invalid');
 const {rows}=await db.query<{track_id:string;revision:string}>(`SELECT s.track_id,s.revision::text
  ${guardedBindings}
  JOIN artwork_managed_track_selections s ON s.track_id=f.item_id
  JOIN admin_audit_events a ON a.id=s.approval_id
  WHERE f.item_kind='track' AND s.track_id=ANY($1::uuid[]) AND ${exactApproval}`,[trackIds]);
 return new Map(rows.map(row=>[row.track_id,'managed-local:'+row.revision]));
}
