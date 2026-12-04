const endpoint='/api/uploads/resumable';
const maxChunk=4*1024*1024;
const maxFile=2*1024*1024*1024;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const sha256=/^[0-9a-f]{64}$/;
const submitted=['pending_review','approved_unpublished','published_cleanup_pending'] as const;
type Submitted=typeof submitted[number];
type Kind='track'|'audiobook';

export type UploadCheckpoint = Readonly<{
 profileId:string;requestId:string;sessionId:string|null;kind:Kind;name:string;size:number;contentHash:string;
}>;
type UploadOptions={
 enabled?:boolean;
 profileId:string;kind:Kind;file:File;contentHash:string;backupConfirmed:boolean;checkpoint?:UploadCheckpoint;
 saveCheckpoint:(checkpoint:UploadCheckpoint)=>void|Promise<void>;
 onProgress?:(progress:{committedBytes:number;totalBytes:number})=>void;
 signal?:AbortSignal;fetch?:typeof globalThis.fetch;
 /** Optional elapsed bound for one chunk and its response, not upload progress. */
 chunkAckDeadlineMs?:number;
 bookPart?:Readonly<{groupId:string;ordinal:number}>;
};

function object(value:unknown):Record<string,unknown>{
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid upload response');
 return value as Record<string,unknown>;
}

/** Adapter only; does not enable a feature, install an upload page or store private data. */
export async function uploadResumableFile(options:UploadOptions):Promise<{id:string;status:Submitted}>{
 const {enabled,profileId,kind,file,contentHash,backupConfirmed,checkpoint,saveCheckpoint,onProgress,signal,chunkAckDeadlineMs}=options;
 if(enabled!==true)throw Error('Resumable uploads are disabled');
 if(chunkAckDeadlineMs!==undefined&&(!Number.isSafeInteger(chunkAckDeadlineMs)||chunkAckDeadlineMs<1||chunkAckDeadlineMs>900_000))
  throw Error('Invalid chunk acknowledgment deadline');
 if(!uuid.test(profileId)||!['track','audiobook'].includes(kind)||!Number.isSafeInteger(file.size)
  ||file.size<1||file.size>maxFile||!file.name||file.name.length>255||!sha256.test(contentHash)||backupConfirmed!==true)
  throw Error('Invalid upload selection');
 if(checkpoint&&(checkpoint.profileId!==profileId||checkpoint.kind!==kind||checkpoint.name!==file.name
   ||checkpoint.size!==file.size||checkpoint.contentHash!==contentHash
   ||!uuid.test(checkpoint.requestId)||(checkpoint.sessionId!==null&&!uuid.test(checkpoint.sessionId))))
  throw Error('Upload checkpoint does not match the current profile or file');

 signal?.throwIfAborted();
 const requestId=checkpoint?.requestId??crypto.randomUUID();
 let sessionId=checkpoint?.sessionId??null;
 const persist=(id:string|null)=>saveCheckpoint({profileId,kind,name:file.name,size:file.size,contentHash,requestId,sessionId:id});
 const part=options.bookPart;
 if(part&&(kind!=='audiobook'||!uuid.test(part.groupId)||!Number.isInteger(part.ordinal)||part.ordinal<1||part.ordinal>8))throw Error('Invalid audiobook chapter');
 const fetcher=options.fetch??globalThis.fetch.bind(globalThis);
 async function request(path:string,method:string,statuses:readonly number[],payload?:{body:BodyInit;type:string},deadline?:number){
  signal?.throwIfAborted();
  const headers:Record<string,string>={'x-expected-profile-id':profileId};
  if(payload)headers['Content-Type']=payload.type;
  const guard=deadline===undefined?undefined:new AbortController();
  const expiresAt=deadline===undefined?undefined:performance.now()+deadline;
  const cancel=()=>guard?.abort(signal?.reason);
  const expire=()=>guard?.abort(new DOMException('Upload chunk acknowledgment timed out','TimeoutError'));
  const checkDeadline=()=>{
   if(expiresAt!==undefined&&performance.now()>=expiresAt)expire();
   guard?.signal.throwIfAborted();
  };
  if(guard)signal?.addEventListener('abort',cancel,{once:true});
  const timer=deadline===undefined?undefined:setTimeout(expire,deadline);
  let response:Response|undefined;
  try{
   signal?.throwIfAborted();
   response=await fetcher(path,{method,headers,body:payload?.body,signal:guard?.signal??signal,mode:'same-origin',
    credentials:'same-origin',redirect:'error',cache:'no-store',referrerPolicy:'no-referrer'});
   checkDeadline();
   if(!statuses.includes(response.status))throw Error(`Upload request failed (${response.status})`);
   const data=object(await response.json());
   checkDeadline();
   return {code:response.status,data};
  }catch(error){
   if(guard){
    // A rejected response may still be streaming. Do not leave it alive
    // after disposing the request deadline. The original failure wins.
    guard.abort(error);
    if(response?.body&&!response.bodyUsed)void response.body.cancel().catch(()=>{});
   }
   throw error;
  }finally{
   if(timer!==undefined)clearTimeout(timer);
   if(guard)signal?.removeEventListener('abort',cancel);
  }
 }
 if(!sessionId){
  // Persist the idempotency key before issuing a request that can commit even
  // when its response is interrupted, then persist the assigned session.
  await persist(null);
  const {data}=await request(part?`${endpoint}/audiobook-groups/${part.groupId}/parts/${part.ordinal}`:endpoint,'POST',[201],{type:'application/json',
   body:JSON.stringify({...(part?{}:{kind}),filename:file.name,sizeBytes:file.size,contentHash,backupConfirmed:true,requestId})});
  if(typeof data.id!=='string'||!uuid.test(data.id))throw Error('Invalid upload reservation');
  sessionId=data.id;await persist(sessionId);
 }
 const path=`${endpoint}/${sessionId}`;
 const {data:progress}=await request(path,'GET',[200]);
 if(progress.id!==sessionId||progress.kind!==kind||progress.sizeBytes!==file.size)throw Error('Upload reservation does not match the current file');
 const completed=submitted.find(state=>state===progress.status);
 if(completed)return {id:sessionId,status:completed};
 if(progress.status!=='receiving')throw Error('Upload reservation is not receiving chunks');
 const {chunkSize,chunkCount,receivedChunkIndexes}=progress;
 if(typeof chunkSize!=='number'||!Number.isInteger(chunkSize)||chunkSize<1||chunkSize>maxChunk
  ||typeof chunkCount!=='number'||!Number.isInteger(chunkCount)||chunkCount<1||chunkCount>10_000
  ||chunkCount!==Math.ceil(file.size/chunkSize)||!Array.isArray(receivedChunkIndexes)||receivedChunkIndexes.length>chunkCount)
  throw Error('Invalid upload chunk plan');

 const committed=new Set<number>();let committedBytes=0;
 for(const index of receivedChunkIndexes){
  if(!Number.isInteger(index)||index<0||index>=chunkCount||committed.has(index))throw Error('Invalid upload receipt');
  committed.add(index);committedBytes+=Math.min(chunkSize,file.size-index*chunkSize);
 }
 if(progress.receivedBytes!==committedBytes||progress.receivedChunks!==committed.size)throw Error('Upload receipts do not match progress');
 onProgress?.({committedBytes,totalBytes:file.size});
 for(let index=0;index<chunkCount;index++){
  if(committed.has(index))continue;
  const bytes=file.slice(index*chunkSize,Math.min(file.size,(index+1)*chunkSize));
  const receipt=await request(`${path}/chunks/${index}`,'PUT',[200,201],{type:'application/octet-stream',body:bytes},chunkAckDeadlineMs);
  if(receipt.data.duplicate!==(receipt.code===200))throw Error('Invalid upload chunk receipt');
  committedBytes+=bytes.size;onProgress?.({committedBytes,totalBytes:file.size});
 }
 const {data:receipt}=await request(`${path}/finalize`,'POST',[202],{type:'application/json',body:'{}'});
 if(receipt.reviewId!==sessionId||receipt.state!=='pending')throw Error('Invalid upload review receipt');
 return {id:sessionId,status:'pending_review'};
}
