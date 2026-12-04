import {request} from 'node:http';
import {createHash} from 'node:crypto';
import {Readable,Transform,type Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {verifiedSnapshotIdentity,type VerifiedSnapshot} from '../media/verified-snapshot.js';
import type {EmbeddedPart} from './embedded-book-catalog.js';

export const chapterWorkerMaxBytes=512*1024*1024;
export type RenderOfflineChapter=(snapshot:VerifiedSnapshot,part:EmbeddedPart,output:Writable,signal:AbortSignal)=>Promise<void>;
const digest=/^[a-f0-9]{64}$/;
export function offlineSnapshotBytes(snapshot:VerifiedSnapshot,signal:AbortSignal){
 return Readable.from((async function*(){
  for(let offset=0;offset<snapshot.size;){
   signal.throwIfAborted();
   const bytes=Buffer.alloc(Math.min(128*1024,snapshot.size-offset));
   const result=await snapshot.handle.read(bytes,0,bytes.length,offset);
   if(!result.bytesRead)throw Error('Incomplete chapter source');
   offset+=result.bytesRead;yield bytes.subarray(0,result.bytesRead);
  }
 })());
}

/** Trusted filesystem-protected Unix socket only; no URL or path from catalog metadata. */
export const unixChapterWorker=(socketPath:string):RenderOfflineChapter=>async(snapshot,part,output,signal)=>{
 const identity=verifiedSnapshotIdentity(snapshot);
 if(!identity||identity.hash!==part.sourceHash||identity.size<1||identity.size>chapterWorkerMaxBytes)throw Error('Invalid chapter source');
 const started=AbortSignal.any([signal,AbortSignal.timeout(125000)]);
 const headers:Record<string,string>={
  'content-length':String(identity.size),'content-type':'application/octet-stream',
  'x-ezra-source-sha256':identity.hash,'x-ezra-sample-rate':String(part.rate),'x-ezra-start-sample':String(part.start),
 };
 if(part.end!==null)headers['x-ezra-end-sample']=String(part.end);
 const req=request({socketPath,path:'/v1/chapter',method:'POST',headers,signal:started});
 try{
  const result=new Promise<void>((resolve,reject)=>{
   req.once('error',reject);
   req.once('response',response=>{
    const length=response.headers['content-length'],hash=response.headers['x-ezra-output-sha256'],size=Number(length);
    if(response.statusCode!==200||typeof length!=='string'||!/^[1-9][0-9]{0,9}$/.test(length)||size>chapterWorkerMaxBytes||typeof hash!=='string'||!digest.test(hash)){response.destroy();reject(Error('Chapter preparation unavailable'));return;}
    let seen=0;const sha=createHash('sha256');
    const count=new Transform({transform(chunk:Buffer,_,next){seen+=chunk.length;if(seen>size){next(Error('Chapter exceeds declared size'));return;}sha.update(chunk);next(null,chunk);}});
    void pipeline(response,count,output,{signal:started}).then(()=>{
     if(seen!==size||sha.digest('hex')!==hash)reject(Error('Chapter bytes did not match'));else resolve();
    },reject);
   });
  });
  const input=offlineSnapshotBytes(snapshot,started);
  await Promise.all([pipeline(input,req,{signal:started}),result]);
  started.throwIfAborted();
 }finally{req.destroy();}
};

export const groupedSourceMaxBytes=2*1024**3;
export type RenderOfflineChapterGroup=(
 snapshot:VerifiedSnapshot,parts:readonly EmbeddedPart[],
 write:(part:EmbeddedPart,bytes:Readable)=>Promise<void>,signal:AbortSignal
)=>Promise<void>;

/** Decode one source in the sidecar; validate and stream each framed output. */
export const unixChapterGroupWorker=(socketPath:string):RenderOfflineChapterGroup=>async(snapshot,parts,write,signal)=>{
 const identity=verifiedSnapshotIdentity(snapshot),first=parts[0];
 if(!identity||!first||parts.length>256||identity.size>groupedSourceMaxBytes||
  parts.some(p=>p.sourceHash!==identity.hash||p.rate!==first.rate))throw Error('Invalid chapter source');
 const active=AbortSignal.any([signal,AbortSignal.timeout(42*60_000)]);
 const plan=Buffer.from(JSON.stringify(parts.map(p=>({id:p.chapterId,start:p.start,end:p.end})))).toString('base64url');
 const req=request({socketPath,path:'/v1/chapters',method:'POST',signal:active,headers:{
  'content-type':'application/octet-stream','content-length':String(identity.size),
  'x-ezra-source-sha256':identity.hash,'x-ezra-sample-rate':String(first.rate),'x-ezra-chapter-plan':plan,
 }});
 try{
  const result=new Promise<void>((resolve,reject)=>{
   req.once('error',reject);
   req.once('response',response=>{
    if(response.statusCode!==200||response.headers['content-type']!=='application/octet-stream'){response.destroy();reject(Error('Chapter preparation unavailable'));return;}
    const iterator=response[Symbol.asyncIterator]();
    let pending=Buffer.alloc(0),total=0;
    const take=async (max:number):Promise<Buffer|null>=>{
     while(!pending.length){active.throwIfAborted();const next=await iterator.next();if(next.done)return null;pending=Buffer.from(next.value);}
     const slice=pending.subarray(0,max);pending=pending.subarray(slice.length);return slice;
    };
    const exact=async(size:number)=>{
     const bytes=Buffer.alloc(size);
     for(let offset=0;offset<size;){const next=await take(size-offset);if(!next)throw Error('Incomplete prepared chapter');next.copy(bytes,offset);offset+=next.length;}
     return bytes;
    };
    void(async()=>{
     for(const part of parts){
      const length=(await exact(4)).readUInt32BE();
      if(length<1||length>512)throw Error('Invalid chapter response');
      const value=JSON.parse((await exact(length)).toString('utf8'));
      if(Object.keys(value).sort().join(',')!=='id,sha256,size'||value.id!==part.chapterId||
       !Number.isSafeInteger(value.size)||value.size<1||value.size>chapterWorkerMaxBytes||
       typeof value.sha256!=='string'||!digest.test(value.sha256))throw Error('Invalid chapter response');
      total+=value.size;if(total>groupedSourceMaxBytes)throw Error('Chapter group exceeds limit');
      const sha=createHash('sha256');let remaining=value.size as number;
      await write(part,Readable.from((async function*(){
       while(remaining){
        const chunk=await take(remaining);if(!chunk)throw Error('Incomplete prepared chapter');
        sha.update(chunk);remaining-=chunk.length;yield chunk;
       }
      })()));
      if(remaining||sha.digest('hex')!==value.sha256)throw Error('Chapter bytes did not match');
     }
     if(await take(1))throw Error('Unexpected chapter data');
    })().then(resolve,error=>{response.destroy();reject(error);});
   });
  });
  await Promise.all([pipeline(offlineSnapshotBytes(snapshot,active),req,{signal:active}),result]);
  active.throwIfAborted();
 }finally{req.destroy();}
};
