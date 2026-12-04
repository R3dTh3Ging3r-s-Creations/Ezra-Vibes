import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {constants} from 'node:fs';
import {chmod,lstat,mkdir,open,readdir,realpath,rmdir,unlink,type FileHandle} from 'node:fs/promises';
import type {Stats} from 'node:fs';
import {request as httpRequest,type ClientRequest,type IncomingMessage,type RequestOptions} from 'node:http';
import {isAbsolute,join,resolve} from 'node:path';
import {Readable,Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {verifiedSnapshotIdentity,type VerifiedSnapshot} from './verified-snapshot.js';

type Requester=(options:RequestOptions,callback:(response:IncomingMessage)=>void)=>ClientRequest;
type Options={directory:string;socketPath:string;secret:Buffer;maxInputBytes:number;maxOutputBytes:number;timeoutMs:number;requester?:Requester};
export type VerifiedConvertedOutput={handle:FileHandle;size:number;hash:string;release:()=>Promise<void>};
const hex=/^[a-f0-9]{64}$/;
const same=(a:Stats,b:Stats)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;

/** Unwired, experimental client. Its private directory is dedicated to one
 * cooperating process; trusted code alone may inject a test requester. */
export class VerifiedConversionClient {
 private busy=false;private closed=false;private job?:Promise<VerifiedConvertedOutput>;private probe?:Promise<void>;private lease?:()=>Promise<void>;private controller?:AbortController;private closePromise?:Promise<void>;
 private readonly secret:Buffer;private readonly options:Omit<Options,'secret'>;private readonly lock:string;
 private constructor(options:Options,lock:string){this.secret=Buffer.from(options.secret);const {secret:_,...rest}=options;this.options=Object.freeze(rest);this.lock=lock;}
 static async open(options:Options):Promise<VerifiedConversionClient>{
  if(!isAbsolute(options.directory)||!isAbsolute(options.socketPath)||!Buffer.isBuffer(options.secret)||options.secret.length!==32||![options.maxInputBytes,options.maxOutputBytes,options.timeoutMs].every(n=>Number.isSafeInteger(n)&&n>0)||options.maxInputBytes>1024**4||options.maxOutputBytes>1024**4||options.timeoutMs>30*60_000)throw new Error('Invalid verified conversion client');
  const base=resolve(options.directory),lock=join(base,'.ezra-verified-output-lock');let acquired=false;
  try{
   const stat=await lstat(base);if(!stat.isDirectory()||stat.isSymbolicLink()||await realpath(base)!==base||process.platform==='linux'&&((stat.mode&0o077)!==0||stat.uid!==process.getuid?.()))throw new Error('Invalid output directory');
   await mkdir(lock,{mode:0o700});acquired=true;const entries=await readdir(base);if(entries.length!==1||entries[0]!=='.ezra-verified-output-lock')throw new Error('Output directory is not empty');
   return new VerifiedConversionClient({...options,directory:base},lock);
  }catch{if(acquired)await rmdir(lock).catch(()=>{});throw new Error('Verified conversion unavailable');}
 }
 convert(snapshot:VerifiedSnapshot,signal?:AbortSignal):Promise<VerifiedConvertedOutput>{
  const identity=verifiedSnapshotIdentity(snapshot);
  if(this.closed||this.busy||signal?.aborted||!identity||identity.size>this.options.maxInputBytes)return Promise.reject(new Error('Verified conversion unavailable'));
  this.busy=true;this.controller=new AbortController();const job=this.build(snapshot,identity,signal,this.controller);this.job=job;void job.then(()=>{this.job=undefined;},()=>{this.job=undefined;});return job;
 }
 private mac(message:string){return createHmac('sha256',this.secret).update(message).digest('hex');}
 private async challenge(signal:AbortSignal):Promise<string>{
  const nonce=randomBytes(32).toString('hex');
  return this.exchange({'content-length':'0','x-ezra-client-nonce':nonce,'x-ezra-challenge-signature':this.mac(`ezra-verified-conversion:v2:challenge\n${nonce}`)},'/v2/challenge',signal,async response=>{
   if(response.statusCode!==200)throw new Error('Challenge failed');const chunks:Buffer[]=[];let bytes=0;
   for await(const chunk of response){const part=Buffer.from(chunk);bytes+=part.length;if(bytes>1024)throw new Error('Challenge too large');chunks.push(part);}
   const value=JSON.parse(Buffer.concat(chunks).toString('utf8')) as {challenge?:unknown},signature=response.headers['x-ezra-challenge-signature'];
   if(typeof value.challenge!=='string'||!hex.test(value.challenge)||typeof signature!=='string'||!hex.test(signature))throw new Error('Invalid challenge');
   const expected=Buffer.from(this.mac(`ezra-verified-conversion:v2:challenge-response\n${nonce}\n${value.challenge}`),'hex');
   if(!timingSafeEqual(expected,Buffer.from(signature,'hex')))throw new Error('Invalid challenge proof');return value.challenge;
  });
 }
 verifyWorker():Promise<void>{
  if(this.closed||this.busy)return Promise.reject(new Error('Verified conversion unavailable'));this.busy=true;const controller=new AbortController();this.controller=controller;const timer=setTimeout(()=>controller.abort(),this.options.timeoutMs);
  const probe=(async()=>{try{await this.challenge(controller.signal);if(this.closed||controller.signal.aborted)throw new Error('Cancelled');}catch{throw new Error('Verified conversion unavailable');}finally{clearTimeout(timer);this.busy=false;}})();
  this.probe=probe;void probe.then(()=>{this.probe=undefined;},()=>{this.probe=undefined;});return probe;
 }
 private async exchange<T>(headers:Record<string,string>,path:string,signal:AbortSignal,consume:(response:IncomingMessage)=>Promise<T>,source?:Readable):Promise<T>{
  return new Promise<T>((resolveResult,reject)=>{
   let settled=false;const finish=(error?:Error,value?:T)=>{if(settled)return;settled=true;error?reject(error):resolveResult(value as T);};
   let sourceDone:Promise<void>=Promise.resolve();
   const requester=this.options.requester??httpRequest;
   const req=requester({socketPath:this.options.socketPath,method:'POST',path,headers,signal},response=>{
    void consume(response).then(async value=>{await sourceDone;finish(undefined,value);}).catch(()=>{response.destroy();req.destroy();finish(new Error('Verified conversion unavailable'));});
   });
   req.once('error',()=>finish(new Error('Verified conversion unavailable')));
   if(source){sourceDone=pipeline(source,req,{signal});void sourceDone.catch(()=>{req.destroy();finish(new Error('Verified conversion unavailable'));});}else req.end();
  });
 }
 private async build(snapshot:VerifiedSnapshot,identity:{hash:string;size:number},signal:AbortSignal|undefined,controller:AbortController):Promise<VerifiedConvertedOutput>{
  const abort=()=>controller.abort(),timer=setTimeout(abort,this.options.timeoutMs);signal?.addEventListener('abort',abort,{once:true});
  let writer:FileHandle|undefined,reader:FileHandle|undefined,created=false,transferred=false,cleanupFailed=false;
  const path=join(this.options.directory,`.verified-output-${randomBytes(16).toString('hex')}.tmp`);
  try{
   if(signal?.aborted||this.closed)throw new Error('Cancelled');
   const challenge=await this.challenge(controller.signal);
   if(controller.signal.aborted||!verifiedSnapshotIdentity(snapshot))throw new Error('Cancelled');
   writer=await open(path,constants.O_CREAT|constants.O_EXCL|constants.O_RDWR|(constants.O_NOFOLLOW??0),0o600);created=true;
   const size=String(identity.size),headers={'content-length':size,'content-type':'application/octet-stream','x-ezra-challenge':challenge,'x-ezra-source-sha256':identity.hash,'x-ezra-source-bytes':size,'x-ezra-signature':this.mac(`ezra-verified-conversion:v2\n${challenge}\n${identity.hash}\n${size}`)};
   const source=snapshot.handle.createReadStream({start:0,end:identity.size-1,autoClose:false});
   const verifiedOutput=await this.exchange(headers,'/v2/convert',controller.signal,async response=>{
    const rawSize=response.headers['content-length'],outputHash=response.headers['x-ezra-output-sha256'],signature=response.headers['x-ezra-output-signature'];
    if(response.statusCode!==200||typeof rawSize!=='string'||!/^[1-9][0-9]*$/.test(rawSize)||!Number.isSafeInteger(Number(rawSize))||Number(rawSize)>this.options.maxOutputBytes||typeof outputHash!=='string'||!hex.test(outputHash)||typeof signature!=='string'||!hex.test(signature))throw new Error('Invalid output response');
    const expected=Buffer.from(this.mac(`ezra-verified-conversion:v2:output\n${challenge}\n${identity.hash}\n${size}\n${rawSize}\n${outputHash}`),'hex');
    if(!timingSafeEqual(expected,Buffer.from(signature,'hex')))throw new Error('Invalid output proof');
    const digest=createHash('sha256');let bytes=0;
    const output=new Writable({write:(chunk:Buffer,_encoding,callback)=>{const copy=Buffer.from(chunk);void(async()=>{if(bytes+copy.length>Number(rawSize))throw new Error('Output too large');let offset=0;while(offset<copy.length){const result=await writer!.write(copy,offset,copy.length-offset,null);if(!result.bytesWritten)throw new Error('Output write failed');offset+=result.bytesWritten;}digest.update(copy);bytes+=copy.length;})().then(()=>callback(),callback);}});
    await pipeline(response,output,{signal:controller.signal});if(bytes!==Number(rawSize)||digest.digest('hex')!==outputHash)throw new Error('Output did not match proof');return {size:bytes,hash:outputHash};
   },source);
   if(controller.signal.aborted||this.closed||!verifiedSnapshotIdentity(snapshot))throw new Error('Cancelled');
   await writer.sync();await chmod(path,0o400);reader=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
   const written=await writer.stat(),stat=await reader.stat();if(!stat.isFile()||stat.size!==verifiedOutput.size||!same(written,stat))throw new Error('Invalid output');
   const digest=createHash('sha256'),buffer=Buffer.alloc(128*1024);let offset=0;
   while(offset<verifiedOutput.size){if(controller.signal.aborted||this.closed||!verifiedSnapshotIdentity(snapshot))throw new Error('Cancelled');const read=await reader.read(buffer,0,Math.min(buffer.length,verifiedOutput.size-offset),offset);if(!read.bytesRead)throw new Error('Invalid output');digest.update(buffer.subarray(0,read.bytesRead));offset+=read.bytesRead;}
   if(digest.digest('hex')!==verifiedOutput.hash||!same(stat,await reader.stat())||controller.signal.aborted||this.closed||!verifiedSnapshotIdentity(snapshot))throw new Error('Invalid output');
   await writer.close();writer=undefined;if(controller.signal.aborted||this.closed||!verifiedSnapshotIdentity(snapshot))throw new Error('Cancelled');
   const held=reader;reader=undefined;transferred=true;let releasePromise:Promise<void>|undefined,handleClosed=false,removed=false;
   const release=()=>releasePromise??=(async()=>{if(!handleClosed){await held.close();handleClosed=true;}if(!removed){await unlink(path);removed=true;}const entries=await readdir(this.options.directory);if(entries.length!==1||entries[0]!=='.ezra-verified-output-lock')throw new Error('Output directory is not empty');this.lease=undefined;this.busy=false;})().catch(error=>{releasePromise=undefined;this.closed=true;throw error;});
   this.lease=release;return {handle:held,size:verifiedOutput.size,hash:verifiedOutput.hash,release};
  }catch{throw new Error('Verified conversion unavailable');}
  finally{
   clearTimeout(timer);signal?.removeEventListener('abort',abort);
   if(!transferred){controller.abort();await writer?.close().catch(()=>{});await reader?.close().catch(()=>{});if(created)await unlink(path).catch(()=>{cleanupFailed=true;});if(!cleanupFailed)await readdir(this.options.directory).then(entries=>{if(entries.length!==1||entries[0]!=='.ezra-verified-output-lock')cleanupFailed=true;},()=>{cleanupFailed=true;});if(cleanupFailed)this.closed=true;else this.busy=false;}
  }
 }
 close():Promise<void>{
  if(this.closePromise)return this.closePromise;this.closed=true;this.controller?.abort();
  this.closePromise=(async()=>{try{if(this.job)await this.job.catch(()=>{});if(this.probe)await this.probe.catch(()=>{});if(this.lease)await this.lease();const entries=await readdir(this.options.directory);if(entries.length!==1||entries[0]!=='.ezra-verified-output-lock')throw new Error('Output directory is not empty');await rmdir(this.lock);}finally{this.secret.fill(0);}})().catch(()=>{this.closePromise=undefined;throw new Error('Verified conversion unavailable');});return this.closePromise;
 }
}
