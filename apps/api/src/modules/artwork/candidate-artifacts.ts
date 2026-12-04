import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {ArtworkQueueError} from './review-queue.js';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const hash=/^[a-f0-9]{64}$/;
const maxObjectBytes=2*1024*1024,maxStoreBytes=256*1024*1024;
const positive=(value:number,max:number)=>Number.isSafeInteger(value)&&value>=1&&value<=max;
export type CandidateArtifactIdentity={candidateId:string;revision:number;sourceChecksum:string;targetFingerprint:string};
export type NormalizedCandidateObject={checksum:string;byteLength:number;width:number;height:number};
export type CandidateArtifact=CandidateArtifactIdentity&NormalizedCandidateObject&{storageKey:string;state:'reserved'|'ready'};
type Row={
 candidate_id:string;candidate_revision:number;source_checksum:string;target_fingerprint:string;storage_key:string;
 checksum:string;byte_length:number;width:number;height:number;state:'reserved'|'ready';
};
const view=(row:Row):CandidateArtifact=>({
 candidateId:row.candidate_id,revision:row.candidate_revision,sourceChecksum:row.source_checksum,
 targetFingerprint:row.target_fingerprint,storageKey:row.storage_key,checksum:row.checksum,byteLength:row.byte_length,
 width:row.width,height:row.height,state:row.state,
});
function validateIdentity(key:CandidateArtifactIdentity){
 if(!key||typeof key.candidateId!=='string'||!uuid.test(key.candidateId)||!positive(key.revision,2147483647)||
  typeof key.sourceChecksum!=='string'||!hash.test(key.sourceChecksum)||
  typeof key.targetFingerprint!=='string'||!hash.test(key.targetFingerprint))throw new ArtworkQueueError('invalid');
}
function validateObject(image:NormalizedCandidateObject){
 if(!image||typeof image.checksum!=='string'||!hash.test(image.checksum)||!positive(image.byteLength,maxObjectBytes)||
  !positive(image.width,2048)||!positive(image.height,2048))throw new ArtworkQueueError('invalid');
}
const binding=(row:Row,key:CandidateArtifactIdentity)=>row.candidate_revision===key.revision&&
 row.source_checksum===key.sourceChecksum&&row.target_fingerprint===key.targetFingerprint;
const content=(row:Row,image:NormalizedCandidateObject)=>row.checksum===image.checksum&&
 row.byte_length===image.byteLength&&row.width===image.width&&row.height===image.height;

/** Internal metadata boundary only. Entry points still need admin authorization,
 * a current trusted catalog fingerprint, and mount-attested storage I/O. */
export class CandidateArtifactRepository {
 private readonly maxBytes:number;
 constructor(private readonly db:Pool,options:{maxBytes?:number}={}){
  this.maxBytes=options.maxBytes??maxStoreBytes;
  if(!positive(this.maxBytes,maxStoreBytes))throw new ArtworkQueueError('invalid');
 }
 private async tx<T>(run:(client:PoolClient)=>Promise<T>):Promise<T>{
  const client=await this.db.connect();let broken:Error|undefined;
  const onError=(error:Error)=>{broken??=error;};client.on('error',onError);
  try{await client.query('BEGIN');const result=await run(client);if(broken)throw broken;await client.query('COMMIT');return result;}
  catch(error){await client.query('ROLLBACK').catch(()=>{broken??=new Error('Database unavailable');});throw error;}
  finally{client.release(broken);client.off('error',onError);}
 }
 private async lockPending(client:PoolClient,key:CandidateArtifactIdentity){
  const result=await client.query("SELECT 1 FROM artwork_review_candidates WHERE id=$1 AND revision=$2 AND checksum=$3 AND status='pending' FOR UPDATE",
   [key.candidateId,key.revision,key.sourceChecksum]);
  if(!result.rowCount)throw new ArtworkQueueError('conflict');
 }
 async reserve(key:CandidateArtifactIdentity,image:NormalizedCandidateObject):Promise<CandidateArtifact>{
  validateIdentity(key);validateObject(image);
  return this.tx(async client=>{
   await this.lockPending(client,key);
   const existing=(await client.query<Row>('SELECT * FROM artwork_candidate_artifacts WHERE candidate_id=$1 FOR UPDATE',[key.candidateId])).rows[0];
   if(existing){
    if(!binding(existing,key)||!content(existing,image))throw new ArtworkQueueError('conflict');
    return view(existing);
   }
   // One transaction-wide budget. All official reservation writers take
   // this same lock before adding bytes, including unresolved writes.
   await client.query("SELECT pg_advisory_xact_lock(hashtext('artwork-artifact-bytes'))");
   const {rows:[budget]}=await client.query<{used:string}>('SELECT COALESCE(SUM(byte_length),0)::text AS used FROM artwork_candidate_artifacts');
   if(Number(budget!.used)+image.byteLength>this.maxBytes)throw new ArtworkQueueError('capacity');
   const {rows:[row]}=await client.query<Row>(`INSERT INTO artwork_candidate_artifacts
      (candidate_id,candidate_revision,source_checksum,target_fingerprint,storage_key,checksum,byte_length,width,height)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [key.candidateId,key.revision,key.sourceChecksum,key.targetFingerprint,randomUUID(),image.checksum,image.byteLength,image.width,image.height]);
   return view(row!);
  });
 }
 // Only the trusted storage service may call this after re-reading the
 // immutable normalized object through its attested storage descriptor.
 async markReadyAfterVerification(key:CandidateArtifactIdentity,object:NormalizedCandidateObject&{storageKey:string}):Promise<CandidateArtifact>{
  validateIdentity(key);validateObject(object);
  if(typeof object.storageKey!=='string'||!uuid.test(object.storageKey))throw new ArtworkQueueError('invalid');
  return this.tx(async client=>{
   await this.lockPending(client,key);
   const {rows:[row]}=await client.query<Row>('SELECT * FROM artwork_candidate_artifacts WHERE candidate_id=$1 FOR UPDATE',[key.candidateId]);
   if(!row||!binding(row,key)||!content(row,object)||row.storage_key!==object.storageKey)throw new ArtworkQueueError('conflict');
   if(row.state==='ready')return view(row);
   const {rows:[ready]}=await client.query<Row>("UPDATE artwork_candidate_artifacts SET state='ready',verified_at=clock_timestamp() WHERE candidate_id=$1 RETURNING *",[key.candidateId]);
   return view(ready!);
  });
 }
 async findReady(key:CandidateArtifactIdentity):Promise<CandidateArtifact|null>{
  validateIdentity(key);
  const {rows:[row]}=await this.db.query<Row>(`SELECT a.* FROM artwork_candidate_artifacts a
    JOIN artwork_review_candidates c ON c.id=a.candidate_id AND c.revision=a.candidate_revision AND c.checksum=a.source_checksum
    WHERE a.candidate_id=$1 AND a.candidate_revision=$2 AND a.source_checksum=$3 AND a.target_fingerprint=$4
    AND a.state='ready' AND c.status='pending'`,[key.candidateId,key.revision,key.sourceChecksum,key.targetFingerprint]);
  return row?view(row):null;
 }
}
