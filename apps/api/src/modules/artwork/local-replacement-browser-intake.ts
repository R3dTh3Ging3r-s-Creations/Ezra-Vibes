import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import type {CandidateImageValidator} from './candidate-image.js';
import {decodeCandidateForIntake,type CandidateIntake} from './candidate-intake.js';
import type {CandidateTargetResolver} from './candidate-target.js';
import {queueLocalReplacementProposal} from './local-replacement-fulfillment-proposal.js';
import {ArtworkQueueError} from './review-queue.js';

const signature=Buffer.from([137,80,78,71,13,10,26,10]);
const ihdr=Buffer.from('IHDR');
export const localReplacementMaxBytes=2*1024*1024;
type Request={actor:string;candidateId:string;revision:number;receiptId:string;bytes:Buffer};

/** Optional, local-only bridge. Decode before spending the receipt, then use
 * the very same exact resolver and intake as the signed private preview. */
export function createLocalReplacementBrowserIntake(db:Pool,deps:{
 images:Pick<CandidateImageValidator,'prepare'>;
 intake:Pick<CandidateIntake,'prepareDecoded'>;
 resolveCurrent:CandidateTargetResolver['resolveCurrent'];
}){
 return async(input:Request)=>{
  const bytes=input.bytes;
  if(!Buffer.isBuffer(bytes)||bytes.length<24||bytes.length>localReplacementMaxBytes||
     !bytes.subarray(0,8).equals(signature)||bytes.readUInt32BE(8)!==13||!bytes.subarray(12,16).equals(ihdr))
   throw new ArtworkQueueError('invalid');
  const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20),checksum=createHash('sha256').update(bytes).digest('hex');
  if(width<1||width>2048||height<1||height>2048)throw new ArtworkQueueError('invalid');
  const decoded=await decodeCandidateForIntake(deps.images,bytes,{checksum,width,height});
  if(!decoded)throw new ArtworkQueueError('invalid');
  const queued=await queueLocalReplacementProposal(db,input.actor,input.receiptId,bytes,width,height,{id:input.candidateId,revision:input.revision});
  if(queued.status==='retired')throw new ArtworkQueueError('conflict');
  const scope=await deps.resolveCurrent(queued.candidateId,1);
  if(!scope||scope.identity.candidateId!==queued.candidateId||scope.identity.revision!==1||scope.identity.sourceChecksum!==checksum||scope.width!==width||scope.height!==height)
   throw new ArtworkQueueError('conflict');
  await deps.intake.prepareDecoded(scope.identity,decoded);
  if((await deps.resolveCurrent(queued.candidateId,1))?.identity.targetFingerprint!==scope.identity.targetFingerprint)
   throw new ArtworkQueueError('conflict');
  return {status:'prepared' as const};
 };
}
