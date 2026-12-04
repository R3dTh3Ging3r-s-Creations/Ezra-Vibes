import {execFile,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import type {Pool} from 'pg';
import {requireActiveProviderSource,withProviderSourceOperation,type ProviderSourceLease} from './provider-source.js';
const execute=promisify(execFile);
const unavailable=()=>new Error('Fingerprint unavailable');
/** A trusted startup supplies a reviewed, immutable local image ID. There are no
 * media mounts, credentials, caller arguments, shell, or network in the worker.
 * The shared snapshot reservation remains owned by the source callback. */
export function createFingerprintRunner(options:{db:Pool;image:string}){
 if(!/^sha256:[a-f0-9]{64}$/.test(options.image))throw unavailable();
 return {async fingerprintSource(lease:ProviderSourceLease,signal:AbortSignal):Promise<{fingerprint:string;durationSeconds:number}>{
  try{requireActiveProviderSource(lease,options.db);}catch{throw unavailable();}
  if(signal.aborted||lease.snapshot.size>32*1024*1024)throw unavailable();
  try{return await withProviderSourceOperation(lease,options.db,signal,async operation=>{
  const name='ezra-fingerprint-'+randomUUID(),control=new AbortController(),active=AbortSignal.any([operation.signal,control.signal]);
  const timer=setTimeout(()=>control.abort(),15000);
  const worker=spawn('/usr/bin/docker',['run','--rm','--interactive','--pull=never','--name',name,'--network','none',
   '--read-only','--cpus','1','--memory','256m','--memory-swap','256m','--pids-limit','64','--cap-drop','ALL',
   '--security-opt','no-new-privileges','--user','10001:10001','--ulimit','cpu=15:15','--log-driver','none',
   '--tmpfs','/work:rw,noexec,nosuid,nodev,size=33554432,uid=10001,gid=10001,mode=700',
   options.image,String(lease.snapshot.size),lease.binding.contentHash],{env:{PATH:'/usr/bin:/bin'},stdio:['pipe','pipe','ignore']});
  // The CLI is not the container. Abort always removes the named container too.
  const chunks:Buffer[]=[];let bytes=0;
  worker.stdout.on('data',(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>64*1024)control.abort();else chunks.push(chunk);});
  worker.stdin.on('error',()=>control.abort());
  let abort=()=>{};
  const aborted=new Promise<never>((_,reject)=>{abort=()=>{worker.stdin.destroy();worker.kill('SIGKILL');reject(unavailable());};active.addEventListener('abort',abort,{once:true});if(active.aborted)abort();});
  const closed=new Promise<void>((resolve,reject)=>{worker.once('error',()=>reject(unavailable()));worker.once('close',code=>code===0?resolve():reject(unavailable()));});
  const pumping=(async()=>{
   const buffer=Buffer.alloc(64*1024);
   try{
    for(let offset=0;offset<lease.snapshot.size;){
     if(active.aborted)throw unavailable();requireActiveProviderSource(lease,options.db);
     const {bytesRead}=await lease.snapshot.handle.read(buffer,0,Math.min(buffer.length,lease.snapshot.size-offset),offset);
     if(!bytesRead)throw unavailable();offset+=bytesRead;
     await new Promise<void>((resolve,reject)=>{worker.stdin.write(buffer.subarray(0,bytesRead),error=>error?reject(unavailable()):resolve());});
    }
    worker.stdin.end();
   }finally{buffer.fill(0);}
  })();
  // Attach immediately so a failed stream cannot become an unhandled rejection.
  void pumping.catch(()=>control.abort());
  try{
   await Promise.race([Promise.all([pumping,closed]),aborted]);
   if(active.aborted)throw unavailable();requireActiveProviderSource(lease,options.db);
   const value:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
   if(!value||typeof value!=='object'||!('fingerprint' in value)||!('durationSeconds' in value)||Object.keys(value).sort().join(',')!=='durationSeconds,fingerprint'||
    typeof value.fingerprint!=='string'||!value.fingerprint||value.fingerprint.length>64*1024||!/^[A-Za-z0-9_-]+$/.test(value.fingerprint)||
    typeof value.durationSeconds!=='number'||!Number.isFinite(value.durationSeconds)||value.durationSeconds<=0||value.durationSeconds>86400)throw unavailable();
   return {fingerprint:value.fingerprint,durationSeconds:value.durationSeconds};
  }catch{throw unavailable();}
  finally{
   clearTimeout(timer);active.removeEventListener('abort',abort);worker.stdin.destroy();worker.kill('SIGKILL');
   await pumping.catch(()=>{});
   // --rm removes successful containers. For aborts, daemon-side force removal
   // kills every descendant and drops the private tmpfs before this call returns.
   try{await execute('/usr/bin/docker',['rm','--force',name],{timeout:2000,maxBuffer:4096,env:{PATH:'/usr/bin:/bin'}});}
   catch(error){
    // Only a confirmed missing container is a successful cleanup. A timeout or
    // unavailable daemon must remain an error, never silent cleanup evidence.
    if(!error||typeof error!=='object'||!('stderr' in error)||typeof error.stderr!=='string'||!error.stderr.includes('No such container'))throw unavailable();
   }
   operation.cleanupComplete();
  }
  });}catch{throw unavailable();}
 }};
}
