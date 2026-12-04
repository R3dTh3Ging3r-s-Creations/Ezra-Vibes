import type {PendingReviewPreparer} from './pending-review-preparer.js';
import type {ResumableAssembler} from './resumable-assembler.js';
import {ResumableUploadError,type ResumableSessionStore} from './resumable-session-store.js';

type ReviewReceipt={reviewId:string;state:'pending'};
export type ResumableFinalizer=(sessionId:string,ownerId:string)=>Promise<ReviewReceipt|null>;

export function createResumableFinalizer({store,assembler,preparer}:{
 store:Pick<ResumableSessionStore,'getMemberProgress'|'reserveAssembly'>;
 assembler:Pick<ResumableAssembler,'assemble'>;
 preparer:Pick<PendingReviewPreparer,'prepare'>;
}):ResumableFinalizer{
 return async(sessionId,ownerId)=>{
  const progress=await store.getMemberProgress(sessionId,ownerId);
  if(!progress)return null;
  if(progress.status==='pending_review')return preparer.prepare(sessionId,ownerId);
  if(progress.status!=='receiving'||progress.receivedBytes!==progress.sizeBytes||progress.receivedChunks!==progress.chunkCount)
   throw new ResumableUploadError('conflict');
  try{
   await store.reserveAssembly(sessionId,ownerId);
   await assembler.assemble(sessionId,ownerId);
  }catch(error){
   // Another process may have advanced the reserved session while we awaited
   // its lock. Only the actual pending receipt can acknowledge a replay.
   if(!(error instanceof ResumableUploadError)||error.code!=='unavailable'
    ||(await store.getMemberProgress(sessionId,ownerId))?.status!=='pending_review')throw error;
  }
  return preparer.prepare(sessionId,ownerId);
 };
}
