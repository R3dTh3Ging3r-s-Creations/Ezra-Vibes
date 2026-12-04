import {sha256} from '@noble/hashes/sha2.js';

const SLICE_BYTES=1024*1024;
const MAX_UPLOAD_BYTES=2*1024*1024*1024;
type HashOptions={
 signal?:AbortSignal;
 onProgress?:(progress:{hashedBytes:number;totalBytes:number})=>void;
};

/** Incremental SHA-256 for the selected local file; never reads it all at once. */
export async function hashResumableUpload(file:Blob,{signal,onProgress}:HashOptions={}):Promise<string>{
 const totalBytes=file.size;
 if(!Number.isSafeInteger(totalBytes)||totalBytes<1||totalBytes>MAX_UPLOAD_BYTES)throw Error('Invalid upload size');
 signal?.throwIfAborted();
 const hash=sha256.create();
 try{
  for(let offset=0;offset<totalBytes;offset+=SLICE_BYTES){
   const end=Math.min(totalBytes,offset+SLICE_BYTES);
   const data=await file.slice(offset,end).arrayBuffer();
   signal?.throwIfAborted();
   if(data.byteLength!==end-offset)throw Error('Selected file changed while hashing');
   hash.update(new Uint8Array(data));
   onProgress?.({hashedBytes:end,totalBytes});
   signal?.throwIfAborted();
  }
  return Array.from(hash.digest(),value=>value.toString(16).padStart(2,'0')).join('');
 }finally{hash.destroy();}
}
