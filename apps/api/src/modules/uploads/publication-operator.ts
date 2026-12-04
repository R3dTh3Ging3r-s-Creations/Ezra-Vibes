import type {Pool} from 'pg';
import {ScanAdmissionGate,scanMaintenanceTokenFromEnvironment} from '../library/scan-maintenance.js';
import {PublicationRequests} from './publication-requests.js';
import {PublicationRequestWorker,type AttestedPublicationCapability} from './publication-request-worker.js';
import {createDatabasePool} from '../../db/pool.js';
import {audiobookPublicationOperatorEnabled,openResumableRuntime,resumableRuntimeEnabled} from './resumable-runtime.js';

type PublicationSelection={kind:'track'|'audiobook';reviewId:string};
type PublicationReceipt=
 | {kind:'track';reviewId:string;mediaId:string;state:'published_cleanup_pending'|'published'}
 | {kind:'audiobook';reviewId:string;bookId:string;partCount:number;state:'catalog_committed'};

const reviewIdPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function selectPublication(kind:PublicationSelection['kind'],args:readonly string[]):PublicationSelection{
 const [reviewId]=args;
 if(args.length!==1||!reviewId||!reviewIdPattern.test(reviewId)){
  throw Error(kind==='track'?'Expected one approved upload review ID':'Expected one approved audiobook group ID');
 }
 return {kind,reviewId};
}

/**
 * Trusted one-shot operator only. Do not call from the API process. Protected runtime
 * configuration, not the request, selects the publication root and namespace.
 */
export async function publishSelectedUpload(selection:unknown,environment=process.env):Promise<PublicationReceipt>{
 new ScanAdmissionGate(scanMaintenanceTokenFromEnvironment(environment)).admit(()=>undefined);
 if(!selection||typeof selection!=='object'||Array.isArray(selection))throw Error('Invalid publication selection');
 const {kind,reviewId}=selection as Record<string,unknown>;
 if(Object.keys(selection).length!==2||!Object.hasOwn(selection,'kind')||!Object.hasOwn(selection,'reviewId')||
  (kind!=='track'&&kind!=='audiobook')||typeof reviewId!=='string')throw Error('Invalid publication selection');
 selectPublication(kind,[reviewId]);

 const enabled=kind==='track'?
  resumableRuntimeEnabled(environment)&&environment.MEDIA_RESUMABLE_UPLOAD_PUBLICATION_ENABLED==='true':
  audiobookPublicationOperatorEnabled(environment);
 if(!enabled)throw Error(kind==='track'?'Resumable upload publication is disabled':'Audiobook publication is disabled');

 const database=createDatabasePool(environment.DATABASE_URL);
 try{
  if(kind==='track'){
   const runtime=await openResumableRuntime(database,environment);
   if(!runtime.publishApprovedResumableUpload)throw Error('Resumable upload publication is unavailable');
   const result=await runtime.publishApprovedResumableUpload(reviewId);
   if(result.reviewId!==reviewId)throw Error('Resumable upload publication was not confirmed');
   return {kind,reviewId,mediaId:result.mediaId,state:result.state};
  }
  const runtime=await openResumableRuntime(database,environment,'audiobook-publication');
  if(!runtime.publishApprovedAudiobookGroup)throw Error('Audiobook publication is unavailable');
  const result=await runtime.publishApprovedAudiobookGroup(reviewId);
  if(result.state!=='catalog_committed'||result.groupId!==reviewId)throw Error('Audiobook publication was not committed');
  return {kind,reviewId,bookId:result.bookId,partCount:result.partCount,state:result.state};
 }finally{await database.end();}
}


/** Not installed by the API bootstrap or the legacy manual CLI. The isolated
 * operator uses its own configured process environment and the same DB as the
 * request store; guards run against the transaction the publisher actually uses. */
function configuredPublicationRequestOperator(database:Pool,environment:NodeJS.ProcessEnv):AttestedPublicationCapability{
 return {async execute({kind,reviewId},guard){
  selectPublication(kind,[reviewId]);
  if(kind==='track'){
   if(!resumableRuntimeEnabled(environment)||environment.MEDIA_RESUMABLE_UPLOAD_PUBLICATION_ENABLED!=='true')
    throw Error('Resumable upload publication is disabled');
   const runtime=await openResumableRuntime(database,environment);
   if(!runtime.publishApprovedResumableUpload)throw Error('Resumable upload publication is unavailable');
   await runtime.publishApprovedResumableUpload(reviewId,guard);
  }else{
   if(!audiobookPublicationOperatorEnabled(environment))throw Error('Audiobook publication is disabled');
   const runtime=await openResumableRuntime(database,environment,'audiobook-publication');
   if(!runtime.publishApprovedAudiobookGroup)throw Error('Audiobook publication is unavailable');
   await runtime.publishApprovedAudiobookGroup(reviewId,guard);
  }
 }};
}


/** Explicit construction for isolated qualification, never the web/bootstrap path. */
export function createConfiguredPublicationRequestWorker(database:Pool,environment:NodeJS.ProcessEnv){
 const maintenance=new ScanAdmissionGate(scanMaintenanceTokenFromEnvironment(environment));
 const worker=new PublicationRequestWorker(new PublicationRequests(database),configuredPublicationRequestOperator(database,environment));
 return {executeExplicitly:async(requestId:string)=>maintenance.admit(()=>worker.executeExplicitly(requestId))};
}
