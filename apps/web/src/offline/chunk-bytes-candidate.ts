/** Inactive candidate. The caller must supply already authenticated scope and
 * the signed chunk descriptor. IndexedDB continues to own access and readiness. */
export type ChunkScope={profile:string;device:string;selection:string;part:string;index:number};
type Expected={size:number;sha256:string};
export type ChunkPointer={size:number;backend:'opfs-v1';scope:string;name:string};
type Stored=Blob|ChunkPointer;
type Root=()=>Promise<FileSystemDirectoryHandle>;
const id=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest=/^[0-9a-f]{64}$/;
const unavailable=(error:unknown)=>error instanceof DOMException&&
 ['NotSupportedError','SecurityError','QuotaExceededError'].includes(error.name);
const missing=(error:unknown)=>error instanceof DOMException&&error.name==='NotFoundError';

export function scopeKey(scope:ChunkScope):string {
 if(![scope.profile,scope.device,scope.selection,scope.part].every(v=>id.test(v))||
    !Number.isSafeInteger(scope.index)||scope.index<0)throw Error('Invalid offline chunk scope');
 return [scope.profile,scope.device,scope.selection,scope.part,scope.index].join('_');
}
export function chunkPointer(scope:ChunkScope,value:unknown):ChunkPointer|null {
 if(!value||typeof value!=='object'||Object.keys(value).sort().join(',')!=='backend,name,scope,size')return null;
 const record=value as ChunkPointer,key=scopeKey(scope);
 return record.backend==='opfs-v1'&&record.scope===key&&typeof record.name==='string'&&
  record.name.startsWith(key+'_')&&id.test(record.name.slice(key.length+1))&&
  Number.isSafeInteger(record.size)&&record.size>0&&record.size<=4*1024*1024?record:null;
}
async function verified(blob:Blob,expected:Expected,signal?:AbortSignal):Promise<Blob|null>{
 signal?.throwIfAborted();
 if(!Number.isSafeInteger(expected.size)||expected.size<1||expected.size>4*1024*1024||
    !digest.test(expected.sha256)||blob.size!==expected.size)return null;
 const snapshot=await blob.arrayBuffer();
 const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',snapshot));
 signal?.throwIfAborted();
 if(Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('')!==expected.sha256)return null;
 return new Blob([snapshot],{type:blob.type});
}
const defaultRoot:Root=()=>{
 if(!navigator.storage?.getDirectory)return Promise.reject(new DOMException('OPFS unavailable','NotSupportedError'));
 return navigator.storage.getDirectory();
};

export class ChunkBytesCandidate {
 constructor(private readonly root:Root=defaultRoot){}
 private async directory(create:boolean){
  return (await this.root()).getDirectoryHandle('ezra-offline-chunk-bytes-v1',{create});
 }
 /** Write before the caller publishes a pointer in its authoritative IDB transaction.
  * The returned Blob is the unchanged legacy storage shape. */
 async prepare(scope:ChunkScope,blob:Blob,expected:Expected,signal?:AbortSignal):Promise<Stored>{
  const key=scopeKey(scope),value=await verified(blob,expected,signal);
  if(!value)throw Error('Offline chunk integrity check failed');
  const name=key+'_'+crypto.randomUUID();
  let directory:FileSystemDirectoryHandle|undefined;
  let stream:FileSystemWritableFileStream|undefined;
  try{
   directory=await this.directory(true);
   signal?.throwIfAborted();
   const file=await directory.getFileHandle(name,{create:true});
   stream=await file.createWritable();
   await stream.write(value);
   signal?.throwIfAborted();
   await stream.close();stream=undefined;
   if(!await verified(await file.getFile(),expected,signal))throw Error('Offline chunk persistence check failed');
   return {backend:'opfs-v1',scope:key,name,size:value.size};
  }catch(error){
   if(stream)await stream.abort().catch(()=>{});
   if(directory)await directory.removeEntry(name).catch(()=>{});
   signal?.throwIfAborted();
   if(unavailable(error))return value;
   throw error;
  }
 }

 /** Absent or corrupt OPFS references never produce playable bytes. A legacy
  * Blob needs no OPFS permission and is still checked against the signed hash. */
 async read(scope:ChunkScope,record:Stored,expected:Expected,signal?:AbortSignal):Promise<Blob|null>{
  if(record instanceof Blob){scopeKey(scope);return verified(record,expected,signal);}
  const name=chunkPointer(scope,record)?.name;
  if(!name||record.size!==expected.size)return null;
  try{
   const file=await(await this.directory(false)).getFileHandle(name);
   return await verified(await file.getFile(),expected,signal);
  }catch(error){
   if(missing(error)||unavailable(error))return null;
   throw error;
  }
 }
 /** Discard only an unreferenced pointer, after IDB has confirmed that it is
  * safe to remove. Never remove an entry based only on a caller-supplied path. */
 async discard(scope:ChunkScope,record:Stored):Promise<void>{
  if(record instanceof Blob)return;
  const name=chunkPointer(scope,record)?.name;
  if(!name)throw Error('Invalid offline chunk pointer');
  try{await(await this.directory(false)).removeEntry(name);}
  catch(error){if(!missing(error))throw error;}
 }
}
