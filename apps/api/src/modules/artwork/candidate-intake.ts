import {createHash} from 'node:crypto';
import type {CandidateArtifact,CandidateArtifactIdentity,CandidateArtifactRepository} from './candidate-artifacts.js';
import type {CandidateImageClaim,CandidateImageValidator,PreparedCandidateImage} from './candidate-image.js';
import type {CandidateObjectStore} from './candidate-object-store.js';
import {ArtworkQueueError} from './review-queue.js';

type TargetReader=(candidateId:string,revision:number)=>Promise<string|null>;
type Receipt={checksum:string;byteLength:number;width:number;height:number;mime:'image/png'};
export type ReadyCandidateImage=Receipt&{bytes:Buffer};
type Dependencies={
 artifacts:Pick<CandidateArtifactRepository,'reserve'|'markReadyAfterVerification'|'findReady'>;
 images:Pick<CandidateImageValidator,'prepare'>;
 objects:Pick<CandidateObjectStore,'put'|'read'>;
 // Trusted, current catalog resolution of candidate association, canonical
 // source identity and source epoch. Never derived from client input alone.
 currentTargetFingerprint:TargetReader;
};
function receipt(a:CandidateArtifact):Receipt{
 return {checksum:a.checksum,byteLength:a.byteLength,width:a.width,height:a.height,mime:'image/png'};
}
function sameObject(a:CandidateArtifact,b:CandidateArtifact){
 return a.storageKey===b.storageKey&&a.checksum===b.checksum&&
  a.byteLength===b.byteLength&&a.width===b.width&&a.height===b.height;
}

// Single-use in-process proof: browser JSON/bytes cannot fabricate it, and
// the decoder's normalized Buffer is not shared with the eventual caller.
export type DecodedCandidate={readonly stamp:symbol};
const decodedCandidates=new WeakMap<DecodedCandidate,{sourceChecksum:string;image:PreparedCandidateImage}>();
export async function decodeCandidateForIntake(
 images:Pick<CandidateImageValidator,'prepare'>,input:Uint8Array,claim:CandidateImageClaim,
):Promise<DecodedCandidate|null>{
 const expected={...claim};
 const normalized=await images.prepare(input,{...expected});
 if(!normalized||normalized.width!==expected.width||normalized.height!==expected.height||normalized.mime!=='image/png'||
    createHash('sha256').update(normalized.bytes).digest('hex')!==normalized.checksum)return null;
 const proof=Object.freeze({stamp:Symbol()});
 decodedCandidates.set(proof,{sourceChecksum:expected.checksum,image:{...normalized,bytes:Buffer.from(normalized.bytes)}});
 return proof;
}

/** Internal orchestration only. Caller must enforce admin authorization, a
 * profile/revision fence, and a verified single-writer private storage root. */
export class CandidateIntake {
 constructor(private readonly deps:Dependencies){}
 private async isCurrent(identity:CandidateArtifactIdentity){
  return (await this.deps.currentTargetFingerprint(identity.candidateId,identity.revision))===identity.targetFingerprint;
 }
 async prepare(identity:CandidateArtifactIdentity,input:Uint8Array,dimensions:Pick<CandidateImageClaim,'width'|'height'>):Promise<Receipt>{
  const key={...identity};
  if(!await this.isCurrent(key))throw new ArtworkQueueError('conflict');
  const normalized=await this.deps.images.prepare(input,{checksum:key.sourceChecksum,width:dimensions.width,height:dimensions.height});
  if(!normalized)throw new ArtworkQueueError('unavailable');
  return this.storeNormalized(key,normalized);
 }
 async prepareDecoded(identity:CandidateArtifactIdentity,proof:DecodedCandidate):Promise<Receipt>{
  const decoded=decodedCandidates.get(proof);
  decodedCandidates.delete(proof);
  if(!decoded||decoded.sourceChecksum!==identity.sourceChecksum)throw new ArtworkQueueError('conflict');
  return this.storeNormalized({...identity},decoded.image);
 }
 private async storeNormalized(key:CandidateArtifactIdentity,normalized:PreparedCandidateImage):Promise<Receipt>{
  if(!await this.isCurrent(key))throw new ArtworkQueueError('conflict');
  const artifact=await this.deps.artifacts.reserve(key,{
   checksum:normalized.checksum,byteLength:normalized.bytes.length,width:normalized.width,height:normalized.height,
  });
  if(!await this.isCurrent(key))throw new ArtworkQueueError('conflict');
  // No blind cleanup on failure: creation or ready commit may have succeeded
  // before interruption. An exact retry audits the same private object.
  if(artifact.state==='reserved')await this.deps.objects.put(artifact,normalized.bytes);
  await this.deps.objects.read(artifact);
  if(!await this.isCurrent(key))throw new ArtworkQueueError('conflict');
  const ready=await this.deps.artifacts.markReadyAfterVerification(key,artifact);
  if(!await this.isCurrent(key))throw new ArtworkQueueError('conflict');
  const latest=await this.deps.artifacts.findReady(key);
  if(!latest||!sameObject(ready,latest))throw new ArtworkQueueError('conflict');
  return receipt(latest);
 }
 async readReady(identity:CandidateArtifactIdentity):Promise<ReadyCandidateImage|null>{
  const key={...identity};
  if(!await this.isCurrent(key))return null;
  const artifact=await this.deps.artifacts.findReady(key);
  if(!artifact)return null;
  const bytes=await this.deps.objects.read(artifact);
  const latest=await this.deps.artifacts.findReady(key);
  if(!latest||!sameObject(artifact,latest)||!await this.isCurrent(key))return null;
  return {...receipt(artifact),bytes};
 }
}
