import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import type {CandidateObjectStore} from './candidate-object-store.js';
import type {CandidateTargetResolver} from './candidate-target.js';
import {listManagedLocalTrackCoverHints,readLocalArtworkApprovalBinding} from './local-replacement-approval-proposal.js';
import {replacementPreviewFingerprint} from './local-replacement-preview-resolver.js';

type Binding=NonNullable<Awaited<ReturnType<typeof readLocalArtworkApprovalBinding>>>;
const exact=(b:Binding)=>JSON.stringify([b.candidate_id,b.reviewed_revision,b.receipt_id,b.epoch,b.item_kind,b.item_id,b.source_sha256,b.png_sha256,b.width,b.height,b.byte_length,b.target_fingerprint,b.storage_key]);

/** Optional fallback after embedded music artwork. The caller supplies one
 * explicit scoped selection, never a browser-supplied approval or object key.
 * This factory does not publish or select an approval by itself. */
export function createManagedLocalTrackArtwork(db:Pick<Pool,'query'>,deps:{
 selectedApproval(trackId:string):Promise<{approvalId:string;revision:string}|null>;
 verifyOrigin:CandidateTargetResolver['resolveApprovedOrigin'];
 objects:Pick<CandidateObjectStore,'read'>;
}){
 return {coverHints:(trackIds:readonly string[])=>listManagedLocalTrackCoverHints(db,trackIds),async get(trackId:string){
  const id=trackId.toLowerCase(),selection=await deps.selectedApproval(id);
  if(!selection)return null;
  const {approvalId,revision}=selection;
  const initial=await readLocalArtworkApprovalBinding(db,approvalId,'track',id);
  if(!initial)return null;
  const matches=async()=>{
   const selected=await deps.selectedApproval(id);
   if(selected?.approvalId!==approvalId||selected.revision!==revision)return false;
   const row=await readLocalArtworkApprovalBinding(db,approvalId,'track',id);
   return !!row&&exact(initial)===exact(row);
  };
  const origin=async()=>{
   const verified=await deps.verifyOrigin(initial.candidate_id,initial.reviewed_revision);
   return !!verified&&verified.identity.candidateId===initial.candidate_id&&verified.identity.revision===initial.reviewed_revision&&
    verified.identity.sourceChecksum===initial.source_sha256&&verified.width===initial.width&&verified.height===initial.height&&
    replacementPreviewFingerprint(initial,verified.identity.targetFingerprint)===initial.target_fingerprint;
  };
  if(!await origin())return null;
  const bytes=await deps.objects.read({storageKey:initial.storage_key,checksum:initial.png_sha256,
   byteLength:initial.byte_length,width:initial.width,height:initial.height});
  if(bytes.length!==initial.byte_length||createHash('sha256').update(bytes).digest('hex')!==initial.png_sha256||
     !await origin()||!await matches())return null;
  return {bytes,mime:'image/png' as const};
 }};
}
