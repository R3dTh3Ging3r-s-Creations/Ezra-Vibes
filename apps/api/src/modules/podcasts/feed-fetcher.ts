import http from 'node:http';
import https from 'node:https';
import { parseFeed, type ParsedFeed } from './feed-parser.js';
import { checkRefresh, withinRefresh, type RefreshOptions } from './refresh-budget.js';
import { PublicUrlPolicy, publicUrlReference, type ValidatedPublicTarget } from './public-url-policy.js';
export interface PublicResponse {status:number;headers:Record<string,string|undefined>;body:AsyncIterable<Uint8Array>; cancel?:()=>void;closed?:Promise<void>}
export type PublicTransport=(target:ValidatedPublicTarget,signal:AbortSignal,headers?:Record<string,string>)=>Promise<PublicResponse>;
/** Only the pinned address is dialed; the URL hostname still controls Host and TLS certificate verification. */
export const pinnedTransport: PublicTransport=(target,signal,headers={})=>new Promise((resolve,reject)=>{
  let settled!:()=>void;const closed=new Promise<void>(done=>settled=done);
  const request=(target.url.protocol==='https:'?https:http).request(target.url,{
    method:'GET',signal,agent:false,family:target.family,servername:target.hostname,
    headers:{...headers,Host:target.url.host,'Accept-Encoding':'identity','User-Agent':'HouseholdMedia-Podcast/1.0'},
    lookup:(_host,_options,callback)=>callback(null,target.address,target.family),
  },response=>{
    const normalized:Record<string,string|undefined>={};
    for(const [key,value] of Object.entries(response.headers)) normalized[key]=Array.isArray(value)?value[0]:value;
    resolve({status:response.statusCode??0,headers:normalized,body:response,closed,cancel:()=>{response.destroy();request.destroy();}});
  });
  request.once('close',settled);
  request.on('error',error=>{request.destroy();void closed.then(()=>reject(error));});request.end();
});
export interface FeedDocument { xml:string; url:string }
export class FeedFetcher {
  constructor(private readonly policy=new PublicUrlPolicy(),private readonly transport:PublicTransport=pinnedTransport){}
  async fetchParsed(input:string,options:RefreshOptions & {maxBytes?:number}={}):Promise<ParsedFeed>{
    const deadline=Math.min(options.deadline??Infinity,Date.now()+10_000);
    return (await this.fetchParsedDocument(input,{...options,deadline})).feed;
  }
  async fetchParsedDocument(input:string,options:RefreshOptions & {maxBytes?:number}={}):Promise<{feed:ParsedFeed;url:string}>{
    const deadline=Math.min(options.deadline??Infinity,Date.now()+10_000);
    return withinRefresh({...options,deadline},async signal=>{const document=await this.fetch(input,options.maxBytes,deadline,signal);return {feed:await parseFeed(document.xml,this.policy,{deadline,signal}),url:document.url};});
  }
  async fetch(input:string,maxBytes=5*1024*1024,deadline=Date.now()+10_000,signal?:AbortSignal):Promise<FeedDocument>{
    checkRefresh({deadline,signal});
    if(!Number.isSafeInteger(maxBytes)||maxBytes<=0)throw new Error('Invalid feed byte limit');
    const limit=Math.min(5*1024*1024,maxBytes);const end=Math.min(deadline,Date.now()+10_000);
    const controller=new AbortController();let current:PublicResponse|undefined;
    let timer:ReturnType<typeof setTimeout>|undefined;
    const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();current?.cancel?.();reject(new Error('Feed deadline exceeded'));},Math.max(0,end-Date.now()));});
    const work=async()=>{
      let url=input;
      for(let redirects=0;;redirects++){
        const target=await this.policy.resolveAndValidate(url,controller.signal);if(controller.signal.aborted) throw new Error('Feed deadline exceeded');
        current=await this.transport(target,controller.signal);
        if(controller.signal.aborted){current.cancel?.();throw new Error('Feed deadline exceeded');}
        if([301,302,303,307,308].includes(current.status)){
          current.cancel?.();if(redirects>=3||!current.headers.location)throw new Error('Feed redirect limit');
          url=publicUrlReference(current.headers.location,target.url).href;continue;
        }
        if(current.status!==200)throw new Error('Feed upstream status');
        if(current.headers['content-encoding'] && current.headers['content-encoding']!=='identity') throw new Error('Compressed feed unsupported');
        const chunks:Buffer[]=[];let bytes=0;
        for await(const chunk of current.body){if(controller.signal.aborted)throw new Error('Feed deadline exceeded');bytes+=chunk.byteLength;if(bytes>limit)throw new Error('Feed size limit');chunks.push(Buffer.from(chunk));}
        return {xml:new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)),url:target.url.href};
      }
    };
    try{return await withinRefresh({deadline:end,signal},async activeSignal=>{const abort=()=>{controller.abort();current?.cancel?.();};activeSignal.addEventListener('abort',abort,{once:true});try{return await Promise.race([work(),timeout]);}finally{activeSignal.removeEventListener('abort',abort);}});}finally{if(timer)clearTimeout(timer);controller.abort();current?.cancel?.();}
  }
}
