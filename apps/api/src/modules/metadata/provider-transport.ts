import {lookup} from 'node:dns/promises';
import {request as httpsRequest} from 'node:https';
import type {Readable} from 'node:stream';
import ipaddr from 'ipaddr.js';
import {providerRequestDigest,ProviderAdmissionError,type ProviderAdmission} from './provider-admission.js';
import type {ProviderConfiguration} from './provider-config.js';
import {musicBrainzSearchRequest,musicBrainzEntityRequest,acoustIdIdentifyRequest,decodeProviderJson} from './provider-adapters.js';

export type ProviderRequest={kind:'musicbrainz-search';query:{title:string;artist:string}}|
 {kind:'musicbrainz-recording'|'musicbrainz-release';id:string}|
 {kind:'acoustid-identify';fingerprint:string;durationSeconds:number};
export type ProviderWireRequest={hostname:'musicbrainz.org'|'api.acoustid.org';port:443;address:string;family:4|6;
 method:'GET'|'POST';path:string;headers:Record<string,string>;body?:Buffer;signal:AbortSignal};
type Response={status:number;headers:Record<string,string|undefined>;body:Readable};
type Resolver=(host:string)=>Promise<{address:string;family:number}[]>;
type Connector=(input:ProviderWireRequest)=>Promise<Response>;
export class ProviderTransportError extends Error{
 constructor(readonly outcome:'retryable'|'credentials'|'unavailable',readonly retryAfterMs?:number,readonly requiresExplicitRetry=false){super('Provider request unavailable');}
}
const unavailable=()=>new ProviderTransportError('unavailable');
/** No agent, proxy environment, redirects, or caller-selected connection options. TLS
 * retains the reviewed hostname for SNI/certificate checks and uses one pinned IP. */
const connect:Connector=input=>new Promise((resolve,reject)=>{
 const req=httpsRequest({hostname:input.hostname,port:443,path:input.path,method:input.method,
  headers:input.headers,agent:false,rejectUnauthorized:true,servername:input.hostname,signal:input.signal,
  lookup:(_hostname,options,callback)=>{
   if(options.all)callback(null,[{address:input.address,family:input.family}]);
   else callback(null,input.address,input.family);
  }},response=>{
   const headers:Response['headers']={};for(const key of ['content-type','content-length','content-encoding','retry-after']){
    const value=response.headers[key];headers[key]=typeof value==='string'?value:undefined;
   }
   resolve({status:response.statusCode??0,headers,body:response});
  });
 req.once('error',()=>reject(new ProviderTransportError('retryable')));
 req.end(input.body);
});
function exact(value:object,keys:string[]){return Object.keys(value).sort().join(',')===keys.sort().join(',');}
function validateRequest(request:ProviderRequest){
 if(!request||typeof request!=='object')throw unavailable();
 if(request.kind==='musicbrainz-search'){
  if(!exact(request,['kind','query'])||!request.query||typeof request.query!=='object'||!exact(request.query,['title','artist']))throw unavailable();
 }else if(request.kind==='musicbrainz-recording'||request.kind==='musicbrainz-release'){
  if(!exact(request,['kind','id'])||typeof request.id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request.id))throw unavailable();
 }else if(request.kind==='acoustid-identify'){
  if(!exact(request,['kind','fingerprint','durationSeconds']))throw unavailable();
 }else throw unavailable();
}
function publicAddress(address:string){
 try{const parsed=ipaddr.parse(address);return parsed.range()==='unicast'&&!(parsed.kind()==='ipv6'&&address.toLowerCase().startsWith('::ffff:'));}catch{return false;}
}
function retryAfter(value:string|undefined):{ms?:number;explicit?:boolean}{
 if(value===undefined)return {};
 const seconds=/^\d+$/.test(value)?Number(value):undefined;
 const ms=seconds===undefined?Date.parse(value)-Date.now():seconds*1000;
 if(!Number.isFinite(ms)||ms<0||ms>3600000)return {explicit:true};
 return {ms:Math.ceil(ms)};
}
async function untilAbort<T>(promise:Promise<T>,signal:AbortSignal):Promise<T>{
 if(signal.aborted)throw unavailable();let abort=()=>{};
 try{return await Promise.race([promise,new Promise<never>((_,reject)=>{abort=()=>reject(unavailable());signal.addEventListener('abort',abort,{once:true});})]);}
 finally{signal.removeEventListener('abort',abort);}
}
/** Capability only: construction performs no resolution or egress. Callers supply
 * typed data and cancellation, never URLs, headers, key references or audio. */
export function createProviderTransport(options:{credentials:Pick<ProviderConfiguration,'withCredentialLease'>;
 admission:Pick<ProviderAdmission,'acquire'>;scopes:{musicbrainz:string;acoustid?:string};digestKey:Buffer;resolve?:Resolver;connect?:Connector}){
 const resolve=options.resolve??(async host=>lookup(host,{all:true,verbatim:true})),open=options.connect??connect;
 async function attempt(input:{request:ProviderRequest;signal:AbortSignal}):Promise<Buffer>{
  validateRequest(input.request);
  if(input.signal.aborted)throw unavailable();
  const provider=input.request.kind==='acoustid-identify'?'acoustid':'musicbrainz';
  // Credential callback intentionally sanitizes exceptions. Preserve the bounded
  // outcome privately so broker classification survives that sanitization.
  let failure:ProviderTransportError|undefined;
  const scopeKey=options.scopes[provider];if(!scopeKey||!/^[a-f0-9]{64}$/.test(scopeKey))throw unavailable();
  const canonical=input.request.kind==='musicbrainz-search'?JSON.stringify(['musicbrainz-search',input.request.query.title,input.request.query.artist]):input.request.kind==='acoustid-identify'?JSON.stringify(['acoustid-identify',input.request.fingerprint,input.request.durationSeconds]):JSON.stringify([input.request.kind,input.request.id.toLowerCase()]);
  const requestDigest=providerRequestDigest(options.digestKey,canonical);
  try{return await options.credentials.withCredentialLease({provider,signal:input.signal},async lease=>{
   const admission=await options.admission.acquire({provider,scopeKey,requestDigest},lease.signal);
   const deadline=AbortSignal.timeout(10000),signal=AbortSignal.any([input.signal,deadline]);
   let response:Response|undefined,body:Buffer|undefined;
   try{
    if(signal.aborted||lease.signal.aborted)throw unavailable();
    const active=AbortSignal.any([signal,lease.signal,admission.signal]);
    const generated=input.request.kind==='musicbrainz-search'&&lease.provider==='musicbrainz'?
     musicBrainzSearchRequest(input.request.query,lease.userAgent):
     (input.request.kind==='musicbrainz-recording'||input.request.kind==='musicbrainz-release')&&lease.provider==='musicbrainz'?
      musicBrainzEntityRequest(input.request.kind==='musicbrainz-recording'?'recording':'release',input.request.id,lease.userAgent):
     input.request.kind==='acoustid-identify'&&lease.provider==='acoustid'?
      acoustIdIdentifyRequest(input.request,lease.key):undefined;
    if(!generated)throw unavailable();
    body='body' in generated?generated.body:undefined;
    const url=new URL(generated.url);
    if(url.protocol!=='https:'||url.port||url.username||url.password||!['musicbrainz.org','api.acoustid.org'].includes(url.hostname))throw unavailable();
    const addresses=await untilAbort(resolve(url.hostname),active);
    if(!addresses.length||addresses.some(value=>!publicAddress(value.address)||![4,6].includes(value.family)))throw unavailable();
    const selected=addresses[0],hostname=url.hostname==='musicbrainz.org'?'musicbrainz.org':'api.acoustid.org';
    await admission.assertReady();
    if(active.aborted)throw unavailable();admission.assertCurrent();
    response=await untilAbort(open({hostname,port:443,address:selected.address,family:selected.family===4?4:6,
     path:url.pathname+url.search,method:body?'POST':'GET',headers:generated.headers,body,signal:active}),active);
    if(response.status===401||response.status===403)throw new ProviderTransportError('credentials');
    if(response.status===429||response.status>=500&&response.status<=599){const retry=retryAfter(response.headers['retry-after']);throw new ProviderTransportError('retryable',retry.ms,!!retry.explicit);}
    if(response.status!==200||!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers['content-type']??'')||
     response.headers['content-encoding']&&response.headers['content-encoding']!=='identity')throw unavailable();
    const length=response.headers['content-length'];if(length!==undefined&&(!/^\d+$/.test(length)||Number(length)>256*1024))throw unavailable();
    if(active.aborted)throw unavailable();
    const stream=response.body;const cancel=()=>stream.destroy(unavailable());active.addEventListener('abort',cancel,{once:true});
    try{
     const chunks:Buffer[]=[];let bytes=0;
     for await(const chunk of stream){if(active.aborted)throw unavailable();const buffer=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);bytes+=buffer.length;if(bytes>256*1024)throw unavailable();chunks.push(buffer);}
     if(active.aborted)throw unavailable();const result=Buffer.concat(chunks);decodeProviderJson(result);await admission.finish('ok');return result;
    }finally{active.removeEventListener('abort',cancel);}
   }catch(error){failure=error instanceof ProviderTransportError?error:error instanceof ProviderAdmissionError?unavailable():new ProviderTransportError('retryable');
    await admission.finish(failure.outcome==='credentials'?'credentials':'retryable',{retryAfterMs:failure.retryAfterMs,requiresExplicitRetry:failure.requiresExplicitRetry||failure.outcome==='unavailable'}).catch(()=>{});throw failure;}
   finally{response?.body.destroy();body?.fill(0);}
  });}catch{throw failure??unavailable();}
 }
 return {async requestProvider(input:{request:ProviderRequest;signal:AbortSignal;beforeAttempt?:()=>Promise<void>}):Promise<Buffer>{
  for(let retries=0;;retries++){
   try{await input.beforeAttempt?.();return await attempt(input);}
   catch(error){if(!(error instanceof ProviderTransportError)||error.outcome!=='retryable'||error.requiresExplicitRetry||input.signal.aborted||retries>=2)throw error;}
  }
 }};
}
