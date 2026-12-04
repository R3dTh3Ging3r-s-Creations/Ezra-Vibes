import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {isAbsolute} from 'node:path';
import {Worker} from 'node:worker_threads';
import {catalogFileStamp} from './audiobook-match-catalog-file.js';
import type {AudiobookMatchEvidence,AudiobookMatchSubject} from './audiobook-match-decision.js';

/** Verify an operator-supplied release pin once, outside request handling.
 * Enable only with a separately provisioned read-only catalog mount. */
export async function pinnedAudiobookCatalog(path:string,expectedSha256:string){
 if(!isAbsolute(path)||!/^[a-f0-9]{64}$/.test(expectedSha256))throw Error('Catalog pin is invalid');
 const stamp=catalogFileStamp(path);
 const sha=createHash('sha256');
 for await(const bytes of createReadStream(path))sha.update(bytes);
 if(sha.digest('hex')!==expectedSha256||catalogFileStamp(path)!==stamp)throw Error('Catalog failed verification');
 let busy=false;
 return async(subject:AudiobookMatchSubject):Promise<AudiobookMatchEvidence>=>{
  if(busy)throw Error('Catalog lookup is busy');
  busy=true;
  try{
   const worker=new Worker(new URL('./audiobook-match-catalog-worker.js',import.meta.url),{workerData:{path,stamp,subject}});
   let timeout:NodeJS.Timeout|undefined;
   try{
    return await new Promise<AudiobookMatchEvidence>((resolve,reject)=>{
     timeout=setTimeout(()=>reject(Error('Catalog lookup timed out')),2500);
     worker.once('message',resolve);
     worker.once('error',()=>reject(Error('Catalog lookup failed')));
     worker.once('exit',()=>reject(Error('Catalog lookup ended')));
    });
   }finally{
    if(timeout)clearTimeout(timeout);
    await worker.terminate();
   }
  }finally{busy=false;}
 };
}
