import type { FileHandle } from 'node:fs/promises';
import { Worker, type WorkerOptions } from 'node:worker_threads';
import type { JsonValue } from './media-types.js';

export class UnsupportedMedia extends Error {}
/** Explicit parser report of malformed media, not a worker/runtime failure. */
export class InvalidMedia extends Error {}
/** A known configured parser resource ceiling was exceeded; integrity is unknown. */
export class MetadataLimit extends Error {}
export class MetadataReadError extends Error { constructor(cause: unknown) { super('Media metadata parse failed', { cause }); } }
export class MetadataTimeout extends Error { constructor() { super('Media processing time limit reached'); } }
export interface ReadMetadataResult { title: string; metadata: JsonValue }
export type MetadataReadOptions={signal?:AbortSignal;audiobookCredits?:true};
export type MetadataReader = (file: FileHandle, size: number, timeoutMs: number, options?: MetadataReadOptions) => Promise<ReadMetadataResult>;

/** The API owns the timer and awaits worker termination before returning.
 * A busy parser cannot block that timer. The worker receives an existing
 * read-only fd, never a source path or authority to select another file.
 */
export async function readMetadata(file: FileHandle, size: number, timeoutMs: number, { signal,audiobookCredits, workerUrl = new URL(audiobookCredits===true?'./audiobook-credits-metadata-worker.mjs':'./metadata-worker.mjs', import.meta.url), createWorker = (url, options) => new Worker(url, options) }: { workerUrl?: URL; createWorker?: (url: URL, options: WorkerOptions) => Worker } & MetadataReadOptions = {}): Promise<ReadMetadataResult> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new MetadataTimeout();
  signal?.throwIfAborted();
  const worker = createWorker(workerUrl, { workerData: { fd: file.fd, size,...(audiobookCredits===true?{audiobookCredits:true}:{}) }, resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 }, execArgv: [], stdout: true, stderr: true });
  worker.stdout?.resume(); worker.stderr?.resume();
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (error?: Error, result?: ReadMetadataResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',onAbort);
      void worker.terminate().then(() => error ? reject(error) : resolve(result!), cause => reject(new MetadataReadError(cause)));
    };
    const timer = setTimeout(() => finish(new MetadataTimeout()), timeoutMs);
    const onAbort = () => finish(signal?.reason instanceof Error ? signal.reason : new DOMException('Scan aborted','AbortError'));
    signal?.addEventListener('abort',onAbort,{once:true});
    if(signal?.aborted)onAbort();
    worker.once('message', (message: { result?: ReadMetadataResult; error?: string }) => {
      if (message.error === 'unsupported') finish(new UnsupportedMedia('Unsupported audio container or codec'));
      else if (message.error === 'metadata_limit') finish(new MetadataLimit('Metadata exceeds a processing limit'));
      else if (message.error === 'invalid_audio') finish(new InvalidMedia('Invalid audio metadata'));
      else if (message.result) finish(undefined, message.result);
      else finish(new MetadataReadError('Worker parse failure'));
    });
    worker.once('error', error => finish(new MetadataReadError(error)));
    worker.once('exit', () => { if (!finished) finish(new MetadataReadError('Parser worker exited')); });
  });
}

/** Inactive scan-only optimization. A caller owns this capability for one scan
 * and must close it. Each generation processes at most 16 sequential files. */
export function createBoundedMetadataReader({
 workerUrl=new URL('./metadata-reuse-worker.mjs',import.meta.url),
 audiobookCreditsWorkerUrl=new URL('./metadata-profiles/recording-ids-v1/audiobook-credits-metadata-reuse-worker.mjs',import.meta.url),
 createWorker=(url:URL,options:WorkerOptions)=>new Worker(url,options),
}: {workerUrl?:URL;audiobookCreditsWorkerUrl?:URL;createWorker?:(url:URL,options:WorkerOptions)=>Worker}={}){
 let current:Worker|undefined,currentCredits=false,used=0,serial=0,busy=false,closed=false;
 let retirement:Promise<number>|undefined;
 function retire(worker:Worker){
  if(current===worker)current=undefined;
  if(retirement)return retirement;
  retirement=worker.terminate().finally(()=>{retirement=undefined;});
  return retirement;
 }
 function create(credits:boolean){
  const worker=createWorker(credits?audiobookCreditsWorkerUrl:workerUrl,{workerData:{reuse:true},resourceLimits:{maxOldGenerationSizeMb:128,
   maxYoungGenerationSizeMb:16,stackSizeMb:4},execArgv:[],stdout:true,stderr:true});
  worker.stdout?.resume();worker.stderr?.resume();
  // Keep errors outside active request windows contained, even before close.
  worker.on('error',()=>{if(current===worker)current=undefined;});
  worker.on('exit',()=>{if(current===worker)current=undefined;});
  used=0;current=worker;currentCredits=credits;return worker;
 }
 const read:MetadataReader=async(file,size,timeoutMs,{signal,audiobookCredits}={})=>{
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<=0)throw new MetadataTimeout();
  signal?.throwIfAborted();
  if(closed||busy)throw new MetadataReadError(new Error('No exclusive metadata worker slot'));
  busy=true;
  try{
   const credits=audiobookCredits===true;
   if(current&&currentCredits!==credits)await retire(current);
   const worker=current??create(credits),requestId=++serial;
   used++;
   return await new Promise<ReadMetadataResult>((resolve,reject)=>{
    let done=false;
    function finish(error?:Error,result?:ReadMetadataResult){
     if(done)return;done=true;
     clearTimeout(timer);signal?.removeEventListener('abort',abort);
     worker.off('message',message);worker.off('error',fail);worker.off('exit',exit);
     const settle=()=>error?reject(error):resolve(result!);
     if(error||used>=16||closed)void retire(worker).then(settle,cause=>reject(new MetadataReadError(cause)));
     else settle();
    }
    const timer=setTimeout(()=>finish(new MetadataTimeout()),timeoutMs);
    const abort=()=>finish(signal?.reason instanceof Error?signal.reason:new DOMException('Scan aborted','AbortError'));
    function fail(cause:Error){finish(new MetadataReadError(cause));}
    function exit(){fail(new Error('Parser worker exited'));}
    function message(reply:{requestId?:number;error?:string;result?:ReadMetadataResult}){
     if(!reply||reply.requestId!==requestId)return fail(new Error('Parser worker replied out of order'));
     if(reply.error==='unsupported')finish(new UnsupportedMedia('Unsupported audio container or codec'));
     else if(reply.error==='metadata_limit')finish(new MetadataLimit('Metadata exceeds a processing limit'));
     else if(reply.error==='invalid_audio')finish(new InvalidMedia('Invalid audio metadata'));
     else if(reply.result)finish(undefined,reply.result);
     else fail(new Error('Worker parse failure'));
    }
    worker.on('message',message);worker.on('error',fail);worker.on('exit',exit);
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted){abort();return;}
    try{worker.postMessage({requestId,fd:file.fd,size,...(audiobookCredits===true?{audiobookCredits:true}:{})});}catch(error){fail(error instanceof Error?error:new Error('Worker send failed'));}
   });
  }finally{busy=false;}
 };
 return {read,async close(){closed=true;if(current)await retire(current);else if(retirement)await retirement;}};
}
