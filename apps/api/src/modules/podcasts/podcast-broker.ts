import {PodcastPlaybackError} from './podcast-playback.js';
import {artworkLimit,rasterMime} from './podcast-artwork.js';
import http from 'node:http';
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pinnedTransport, type PublicResponse, type PublicTransport } from './feed-fetcher.js';
import { isPublicAddress, PublicUrlPolicy, type PublicResolver, type ValidatedPublicTarget } from './public-url-policy.js';
import { PodcastIndexProvider, PodcastDirectoryError, validateSearch, type PodcastCandidate } from './directory-provider.js';

const redirects = [301, 302, 303, 307, 308];
const responseHeaders = ['content-type', 'content-length', 'content-range', 'content-encoding', 'location'];
const unavailable = () => new Error('EGRESS_UNAVAILABLE');
/** A dedicated c-ares resolver owns these queries; cancel terminates its native
 * work. Never use OS getaddrinfo here: abort cannot cancel that threadpool job.
 */
function approvedResolvers(input:readonly string[]|undefined):string[]{
 if(!Array.isArray(input)||input.length<1||input.length>4)throw Error('INVALID_PODCAST_DNS_SERVERS');
 const servers=[...input];
 if(servers.some(server=>typeof server!=='string'||isIP(server)!==4||!isPublicAddress(server))||new Set(servers).size!==servers.length)throw Error('INVALID_PODCAST_DNS_SERVERS');
 return servers;
}
const brokerDns=(servers:readonly string[]):PublicResolver=>async(hostname,signal)=>{
 if(signal?.aborted)throw unavailable();
 const resolver=new Resolver({timeout:3000,tries:1});
 resolver.setServers([...servers]);
 let expired=false;
 const abort=()=>resolver.cancel();
 const timer=setTimeout(()=>{expired=true;abort();},3000);
 signal?.addEventListener('abort',abort,{once:true});
 try{
  // Await settlement of BOTH native queries before capacity can be reused.
  const results=await Promise.allSettled([resolver.resolve4(hostname),resolver.resolve6(hostname)]);
  if(expired||signal?.aborted)throw unavailable();
  const addresses:Array<{address:string;family:number}>=[];
  for(const [index,result] of results.entries()){
   if(result.status==='fulfilled')addresses.push(...result.value.map(address=>({address,family:index===0?4:6})));
   else if(!['ENODATA','ENOTFOUND'].includes((result.reason as NodeJS.ErrnoException)?.code??''))throw unavailable();
  }
  return addresses;
 }finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);resolver.cancel();}
};
function validRange(range: unknown): range is string {
 if(typeof range!=='string')return false;
 const match=/^bytes=(\d+)-(\d*)$/.exec(range);
 return !!match && Number.isSafeInteger(Number(match[1])) && (!match[2] || Number.isSafeInteger(Number(match[2])) && Number(match[2])>=Number(match[1]));
}
async function collect(body:AsyncIterable<Uint8Array>,limit:number):Promise<Buffer>{
 const chunks:Buffer[]=[];let bytes=0;
 for await(const chunk of body){bytes+=chunk.byteLength;if(bytes>limit)throw unavailable();chunks.push(Buffer.from(chunk));}
 return Buffer.concat(chunks);
}
function authenticate(actual:unknown,token:string){
 if(typeof actual!=='string')return false;
 const expected=Buffer.from(`Bearer ${token}`),received=Buffer.from(actual);
 return expected.length===received.length && timingSafeEqual(expected,received);
}
/** Library only: production launch remains blocked pending host firewall qualification.
 * Bind exclusively to a permission-restricted Unix socket. Never listen on TCP.
 * Resolver/connector injection is for offline tests; the default connector pins DNS.
 */
export function createPodcastBroker({token,policy,connector=pinnedTransport,credentials,dnsServers}:{token:string;policy?:PublicUrlPolicy;connector?:PublicTransport;credentials?:{key:string;secret:string};dnsServers?:readonly string[]}):http.Server {
 if(token.length<32||/[\r\n]/.test(token))throw Error('Invalid broker capability');
 policy ??= new PublicUrlPolicy(brokerDns(approvedResolvers(dnsServers)));
 let active=0;
 const server=http.createServer({maxHeaderSize:8192},(request,response)=>{
  const fail=(status:number,code:'EGRESS_UNAVAILABLE'|'DIRECTORY_UNAVAILABLE'|'DIRECTORY_RATE_LIMITED'|'RANGE_UNSUPPORTED'|'RANGE_MISMATCH'='EGRESS_UNAVAILABLE')=>{if(response.headersSent){response.destroy();return;}response.writeHead(status,{'x-podcast-error':code,'cache-control':'no-store'});response.end();};
  if(!authenticate(request.headers.authorization,token)){fail(403);return;}
  if(request.method!=='POST'){fail(405);return;}
  const operation=request.url?.match(/^\/v1\/(validate|feed|audio|image|directory)$/)?.[1];
  if(!operation){fail(404);return;}
  if(active>=8){fail(503);return;}
  active++;
  const controller=new AbortController();let upstream:PublicResponse|undefined;
  const pending=new Set<Promise<unknown>>();
  const track=<T>(work:Promise<T>):Promise<T>=>{pending.add(work);void work.then(()=>pending.delete(work),()=>pending.delete(work));return work;};
  const abort=()=>{controller.abort();upstream?.cancel?.();if(!request.complete)request.destroy();};
  const total=setTimeout(()=>{abort();fail(504);},operation==='audio'?7_200_000:10_000);
  let idle:ReturnType<typeof setTimeout>|undefined;
  const armIdle=(ms:number)=>{if(idle)clearTimeout(idle);idle=setTimeout(()=>{abort();fail(504);},ms);};
  armIdle(5000);
  response.once('close',abort);
  void (async()=>{
   try{
    const payload:unknown=JSON.parse((await collect(request,8192)).toString('utf8'));
    if(!payload||typeof payload!=='object'||Array.isArray(payload)){fail(400);return;}
    const data=payload as Record<string,unknown>;
    const allowed=operation==='directory'?['query','limit']:operation==='audio'?['url','range']:['url'];
    if(Object.keys(data).some(key=>!allowed.includes(key))){fail(400);return;}
    armIdle(10_000);
    const resolveTarget=async(url:string)=>{
     const target=await policy.resolveAndValidate(url,controller.signal);
     if(target.url.port)throw unavailable();
     if(controller.signal.aborted)throw unavailable();
     return target;
    };
    if(operation==='directory'){
     if(typeof data.query!=='string'||typeof data.limit!=='number'){fail(400);return;}
     try{validateSearch(data.query,data.limit);}catch{fail(400);return;}
     const provider=new PodcastIndexProvider(credentials,({url,headers,signal,maxBytes})=>track((async()=>{
      // Credentials are constructed here and can only reach this fixed origin/path.
      const endpoint=new URL(url);
      if(endpoint.origin!=='https://api.podcastindex.org'||endpoint.pathname!=='/api/1.0/search/byterm')throw unavailable();
      const target=await resolveTarget(url);
      upstream=await connector(target,AbortSignal.any([controller.signal,signal]),headers);
      if(controller.signal.aborted||signal.aborted){upstream.cancel?.();throw unavailable();}
      if(upstream.status!==200)return {status:upstream.status,body:null}; // no redirects, ever
      if(upstream.headers['content-encoding']&&upstream.headers['content-encoding']!=='identity')throw unavailable();
      return {status:200,body:JSON.parse((await collect(upstream.body,Math.min(maxBytes,1024*1024))).toString('utf8'))};
     })()));
     const items=await provider.search(data.query,data.limit);
     if(controller.signal.aborted)throw unavailable();
     response.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify(items));return;
    }
    if(typeof data.url!=='string'||data.url.length>4096||operation==='audio'&&data.range!==undefined&&!validRange(data.range)){fail(400);return;}
    const target=await resolveTarget(data.url);
    if(operation==='validate'){
     response.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
     response.end(JSON.stringify({url:target.url.href,address:target.address,family:target.family,hostname:target.hostname}));return;
    }
    upstream=await connector(target,controller.signal,typeof data.range==='string'?{Range:data.range}:{});
    if(controller.signal.aborted)throw unavailable();
    if(redirects.includes(upstream.status)){
     const location=upstream.headers.location;
     if(!location||location.length>4096)throw unavailable();
     // API must reauthorize the destination and submit a new one-hop request.
     response.writeHead(upstream.status,{location,'cache-control':'no-store'});response.end();return;
    }
    const range=typeof data.range==='string'?data.range:undefined;
    if(range&&upstream.status!==206)throw new PodcastPlaybackError('RANGE_UNSUPPORTED');
    if(upstream.status!==(range?206:200))throw unavailable();
    if(upstream.headers['content-encoding']&&upstream.headers['content-encoding']!=='identity')throw unavailable();
    const limit=operation==='image'?artworkLimit:operation==='feed'?5*1024*1024:512*1024*1024;
    const length=upstream.headers['content-length'];
    if(length!==undefined&&(!/^\d+$/.test(length)||!Number.isSafeInteger(Number(length))||Number(length)>limit))throw unavailable();
    let expectedBytes=length===undefined?undefined:Number(length);
    if(range){
     const requested=/^bytes=(\d+)-(\d*)$/.exec(range)!;
     const actual=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(upstream.headers['content-range']??'');
     if(!actual||actual.slice(1).some(n=>!Number.isSafeInteger(Number(n)))||Number(actual[1])!==Number(requested[1])||Number(actual[2])<Number(actual[1])||Number(actual[2])>=Number(actual[3])||requested[2]&&Number(actual[2])!==Math.min(Number(requested[2]),Number(actual[3])-1)||length!==undefined&&Number(length)!==Number(actual[2])-Number(actual[1])+1)throw new PodcastPlaybackError('RANGE_MISMATCH');
     expectedBytes=Number(actual[2])-Number(actual[1])+1;
     if(expectedBytes>limit)throw unavailable();
    }
    if(operation==='image'){
     const bytes=await collect(upstream.body,artworkLimit);const mime=rasterMime(bytes,upstream.headers['content-type']);
     if(expectedBytes!==undefined&&bytes.length!==expectedBytes)throw unavailable();
     response.writeHead(200,{'content-type':mime,'content-length':String(bytes.length),'cache-control':'no-store','x-content-type-options':'nosniff'});response.end(bytes);return;
    }
    const headers:Record<string,string>={'cache-control':'no-store','content-type':'application/octet-stream'};
    const mime=upstream.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if(mime&&['audio/mpeg','audio/mp4','audio/aac','audio/ogg','audio/opus','audio/wav','audio/x-wav','audio/flac','application/ogg'].includes(mime))headers['content-type']=mime;
    if(length!==undefined)headers['content-length']=length;
    if(range)headers['content-range']=upstream.headers['content-range']!;
    response.writeHead(upstream.status,headers);response.flushHeaders();armIdle(30_000);
    const body=upstream.body;
    await pipeline(Readable.from((async function*(){let bytes=0;for await(const chunk of body){if(controller.signal.aborted)throw unavailable();bytes+=chunk.byteLength;if(bytes>limit||expectedBytes!==undefined&&bytes>expectedBytes)throw unavailable();armIdle(30_000);yield chunk;}if(expectedBytes!==undefined&&bytes!==expectedBytes)throw unavailable();})()),response,{signal:controller.signal});
   }catch(error){
    if(operation==='directory'&&error instanceof PodcastDirectoryError&&error.code==='DIRECTORY_RATE_LIMITED')fail(429,'DIRECTORY_RATE_LIMITED');
    else if(error instanceof PodcastPlaybackError&&['RANGE_UNSUPPORTED','RANGE_MISMATCH'].includes(error.code))fail(503,error.code as 'RANGE_UNSUPPORTED'|'RANGE_MISMATCH');
    else fail(503,operation==='directory'?'DIRECTORY_UNAVAILABLE':'EGRESS_UNAVAILABLE');
   }finally{
    clearTimeout(total);if(idle)clearTimeout(idle);abort();
    // The directory provider races a timeout against transport work. Never
    // release its slot while that work remains alive. Uncooperative injected
    // dependencies fail closed by retaining capacity rather than leaking jobs.
    await Promise.allSettled([...pending]);await upstream?.closed;active--;
   }
  })();
 });
 server.requestTimeout=5000;server.headersTimeout=5000;server.keepAliveTimeout=1000;server.maxRequestsPerSocket=1;server.maxConnections=16;
 server.on('clientError',(_error,socket)=>socket.destroy());
 return server;
}

/** This client cannot connect to an internet host; every operation uses socketPath. */
export class PodcastBrokerClient {
 readonly policy:PublicUrlPolicy;
 constructor(private readonly socketPath:string,private readonly token:string){
  const resolve=async(input:string|URL,signal?:AbortSignal):Promise<ValidatedPublicTarget>=>{
   const result=await this.call('validate',{url:String(input)},signal);
   const value=JSON.parse((await collect(result.body,8192)).toString('utf8')) as ValidatedPublicTarget & {url:string};
   return {...value,url:new URL(value.url)};
  };
  this.policy=new class extends PublicUrlPolicy {override resolveAndValidate=resolve;}();
 }
 private call(operation:string,payload:unknown,signal?:AbortSignal):Promise<PublicResponse>{
  return new Promise((resolve,reject)=>{
   let incoming:http.IncomingMessage|undefined;
   const request=http.request({socketPath:this.socketPath,path:`/v1/${operation}`,method:'POST',agent:false,signal,headers:{'content-type':'application/json',authorization:`Bearer ${this.token}`}},response=>{
    incoming=response;
    if(response.headers['x-podcast-error']){
     response.destroy();
     if(operation==='audio'&&['RANGE_UNSUPPORTED','RANGE_MISMATCH'].includes(String(response.headers['x-podcast-error']))){reject(new PodcastPlaybackError(String(response.headers['x-podcast-error'])));return;}
     reject(operation==='directory'&&response.statusCode===429&&response.headers['x-podcast-error']==='DIRECTORY_RATE_LIMITED'
      ?new PodcastDirectoryError('DIRECTORY_RATE_LIMITED',429,'Podcast search is busy; try again later'):unavailable());return;
    }
    const headers:Record<string,string|undefined>={};
    for(const key of responseHeaders){const value=response.headers[key];if(typeof value==='string')headers[key]=value;}
    resolve({status:response.statusCode??0,headers,body:response,cancel:()=>{response.destroy();request.destroy();}});
   });
   request.setTimeout(operation==='audio'?35_000:11_000,()=>{incoming?.destroy();request.destroy(unavailable());});
   request.once('error',()=>reject(unavailable()));request.end(JSON.stringify(payload));
  });
 }
 readonly image:PublicTransport=(target,signal)=>this.call('image',{url:target.url.href},signal);
 readonly feed:PublicTransport=(target,signal)=>this.call('feed',{url:target.url.href},signal);
 readonly audio:PublicTransport=(target,signal,headers)=>this.call('audio',{url:target.url.href,...(headers?.Range?{range:headers.Range}:{})},signal);
 async search(query:string,limit:number):Promise<PodcastCandidate[]>{
  validateSearch(query,limit);
  try{const response=await this.call('directory',{query,limit});if(response.status!==200)throw unavailable();return JSON.parse((await collect(response.body,1024*1024)).toString('utf8')) as PodcastCandidate[];}
  catch(error){if(error instanceof PodcastDirectoryError&&error.code==='DIRECTORY_RATE_LIMITED')throw error;throw new PodcastDirectoryError('DIRECTORY_UNAVAILABLE',503,'DIRECTORY_UNAVAILABLE: configure the approved broker and Podcast Index credentials');}
 }
}
