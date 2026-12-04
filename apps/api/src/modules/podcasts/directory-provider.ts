import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { sanitizeFeedText } from './feed-parser.js';
import { isPublicAddress, publicUrlReference } from './public-url-policy.js';
export function candidateFeedUrl(input:string):string {
 const url=publicUrlReference(input),host=url.hostname.replace(/^\[|\]$/g,'');
 if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.href.length>4096||host==='localhost'||host.endsWith('.localhost')||isIP(host)&&!isPublicAddress(host)||[...url.searchParams.keys()].some(k=>/token|secret|password|credential|auth|api.?key|signature/i.test(k)))throw Error('Invalid public feed URL');
 return url.href;
}
export class PodcastDirectoryError extends Error {
 constructor(public readonly code:'INVALID_INPUT'|'DIRECTORY_UNAVAILABLE'|'DIRECTORY_RATE_LIMITED'|'FEED_UNAVAILABLE'|'INVALID_FEED',public readonly statusCode:number,message:string){super(message);}
}
export interface PodcastCandidate { id:string; title:string; description:string; feedUrl:string }
export interface PodcastDirectoryProvider {search(query:string,limit:number):Promise<PodcastCandidate[]>}
/** Implement only in a reviewed egress broker. Must bound response bytes and honor signal; never forward member identity. No direct network fallback. */
export type DirectoryTransport=(request:{url:string;headers:Record<string,string>;signal:AbortSignal;maxBytes:number})=>Promise<{status:number;body:unknown}>;
export function validateSearch(query:string,limit:number){if(typeof query!=='string'||query.trim().length<2||query.length>200||!Number.isInteger(limit)||limit<1||limit>50)throw new PodcastDirectoryError('INVALID_INPUT',400,'Use 2–200 search characters and a result limit of 1–50');}
export class PodcastIndexProvider implements PodcastDirectoryProvider {
 constructor(private readonly credentials?:{key:string;secret:string},private readonly transport?:DirectoryTransport){}
 async search(query:string,limit:number):Promise<PodcastCandidate[]>{
  validateSearch(query,limit);
  if(!this.credentials?.key||!this.credentials.secret||!this.transport)throw new PodcastDirectoryError('DIRECTORY_UNAVAILABLE',503,'Podcast search is unavailable until directory credentials and an approved broker are configured');
  const date=String(Math.floor(Date.now()/1000));const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
  try{
   const response=await Promise.race([this.transport({url:`https://api.podcastindex.org/api/1.0/search/byterm?q=${encodeURIComponent(query.trim())}&max=${limit}`,headers:{'User-Agent':'HouseholdMedia/1.0','X-Auth-Key':this.credentials.key,'X-Auth-Date':date,Authorization:createHash('sha1').update(this.credentials.key+this.credentials.secret+date).digest('hex')},signal:controller.signal,maxBytes:1024*1024}),new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('timeout'));},5000);})]);
   if(response.status===429)throw new PodcastDirectoryError('DIRECTORY_RATE_LIMITED',429,'Podcast search is busy; try again later');
   if(response.status!==200||!response.body||typeof response.body!=='object'||!Array.isArray((response.body as {feeds?:unknown}).feeds))throw Error('Invalid directory response');
   return ((response.body as {feeds:unknown[]}).feeds).slice(0,limit).flatMap(value=>{
    if(!value||typeof value!=='object')return [];const feed=value as Record<string,unknown>;
    if(typeof feed.url!=='string'||feed.url.length>4096||typeof feed.title!=='string')return [];
    try{const feedUrl=candidateFeedUrl(feed.url);return [{id:String(feed.id??'').slice(0,100),title:sanitizeFeedText(feed.title,500),description:sanitizeFeedText(typeof feed.description==='string'?feed.description:'',2000),feedUrl}];}catch{return [];}
   });
  }catch(error){if(error instanceof PodcastDirectoryError)throw error;throw new PodcastDirectoryError('DIRECTORY_UNAVAILABLE',503,'Podcast search is temporarily unavailable');}finally{if(timer)clearTimeout(timer);controller.abort();}
 }
}
