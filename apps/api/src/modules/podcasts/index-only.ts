import {createHash} from 'node:crypto';
import https from 'node:https';
import {isIP} from 'node:net';
import {PodcastDirectoryError,validateSearch,type PodcastCandidate} from './directory-provider.js';
import {PodcastDirectoryService} from './directory-service.js';
import {sanitizeFeedText,type ParsedEpisode,type ParsedFeed} from './feed-parser.js';
import {PodcastService} from './podcast-catalog.js';
import type {PodcastRepository} from './podcast-repository.js';
import {publicUrlReference} from './public-url-policy.js';

export interface IndexShow {id:string;title:string;description:string}
export interface IndexEpisode {id:string;title:string;description:string;publishedAt?:string;durationSeconds?:number;enclosureUrl?:string}
export interface PodcastIndexOnlyClient {
 search(query:string,limit:number):Promise<PodcastCandidate[]>;
 show(id:string):Promise<IndexShow>;
 episodes(id:string,limit:number):Promise<IndexEpisode[]>;
}
export type IndexTransport=(request:{path:string;headers:Record<string,string>;signal:AbortSignal;maxBytes:number})=>Promise<{status:number;body:unknown}>;
const indexHost='api.podcastindex.org';
const indexId=(value:unknown):string=>{
 const id=typeof value==='number'&&Number.isSafeInteger(value)?String(value):typeof value==='string'?value:'';
 if(!/^\d{1,20}$/.test(id))throw Error('INVALID_INPUT');return id;
};
const indexSource=(id:string)=>`https://${indexHost}/feeds/${indexId(id)}`;
function sourceId(value:string){const match=new RegExp(`^https://${indexHost.replaceAll('.','\\.')}/feeds/(\\d{1,20})$`).exec(value);if(!match)throw Error('INVALID_INPUT');return indexId(match[1]);}
const boundedText=(value:unknown,max:number)=>typeof value==='string'?sanitizeFeedText(value,max):'';

/** Lexical checks only: client DNS and redirects are not under server control. */
export function safeBrowserAudioUrl(input:string):string {
 const url=publicUrlReference(input),host=url.hostname.toLowerCase().replace(/\.$/,'');
 if(url.protocol!=='https:'||url.username||url.password||url.port||url.hash||url.href.length>4096||isIP(host)||!host.includes('.')||host==='localhost'||/\.(?:localhost|local|localdomain|internal|lan|home\.arpa|onion)$/.test(host)||[...url.searchParams.keys()].some(k=>/token|secret|password|credential|auth|api.?key|signature/i.test(k)))throw Error('PLAYBACK_UNAVAILABLE');
 return url.href;
}

/** Only this fixed HTTPS origin is reachable through this adapter. No redirects,
 * proxy environment, arbitrary URLs, publisher sockets, or caller headers. */
export const fixedIndexHttpsTransport:IndexTransport=({path,headers,signal,maxBytes})=>new Promise((resolve,reject)=>{
 const endpoint=new URL(path,`https://${indexHost}`);
 if(endpoint.origin!==`https://${indexHost}`||!['/api/1.0/search/byterm','/api/1.0/podcasts/byfeedid','/api/1.0/episodes/byfeedid'].includes(endpoint.pathname)||maxBytes>1024*1024||signal.aborted){reject(Error('DIRECTORY_UNAVAILABLE'));return;}
 const req=https.request({hostname:indexHost,port:443,servername:indexHost,method:'GET',path:endpoint.pathname+endpoint.search,headers,signal,timeout:5000,agent:false},res=>{
  if(res.statusCode!==200){res.resume();resolve({status:res.statusCode??503,body:null});return;}
  if(res.headers['content-encoding']&&res.headers['content-encoding']!=='identity'){res.destroy();reject(Error('DIRECTORY_UNAVAILABLE'));return;}
  const chunks:Buffer[]=[];let size=0;
  res.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>maxBytes){res.destroy(Error('response too large'));return;}chunks.push(chunk);});
  res.once('end',()=>{try{resolve({status:200,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))});}catch{reject(Error('DIRECTORY_UNAVAILABLE'));}});
  res.once('error',()=>reject(Error('DIRECTORY_UNAVAILABLE')));
 });
 req.once('timeout',()=>req.destroy(Error('timeout')));req.once('error',()=>reject(Error('DIRECTORY_UNAVAILABLE')));req.end();
});

export class FixedPodcastIndexProvider implements PodcastIndexOnlyClient {
 constructor(private readonly credentials:{key:string;secret:string},private readonly transport:IndexTransport=fixedIndexHttpsTransport){}
 private async get(path:string):Promise<Record<string,unknown>>{
  if(!this.credentials.key||!this.credentials.secret)throw new PodcastDirectoryError('DIRECTORY_UNAVAILABLE',503,'Podcast search is unavailable');
  const date=String(Math.floor(Date.now()/1000)),controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
  try{
   const response=await Promise.race([this.transport({path,signal:controller.signal,maxBytes:1024*1024,headers:{'User-Agent':'HouseholdMedia/1.0','Accept-Encoding':'identity','X-Auth-Key':this.credentials.key,'X-Auth-Date':date,Authorization:createHash('sha1').update(this.credentials.key+this.credentials.secret+date).digest('hex')}}),new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('timeout'));},5000);})]);
   if(response.status===429)throw new PodcastDirectoryError('DIRECTORY_RATE_LIMITED',429,'Podcast search is busy; try again later');
   if(response.status!==200||!response.body||typeof response.body!=='object'||Array.isArray(response.body))throw Error('bad response');
   return response.body as Record<string,unknown>;
  }catch(e){if(e instanceof PodcastDirectoryError)throw e;throw new PodcastDirectoryError('DIRECTORY_UNAVAILABLE',503,'Podcast search is temporarily unavailable');}finally{if(timer)clearTimeout(timer);controller.abort();}
 }
 async search(query:string,limit:number):Promise<PodcastCandidate[]>{
  validateSearch(query,limit);const body=await this.get(`/api/1.0/search/byterm?q=${encodeURIComponent(query.trim())}&max=${limit}`);
  if(!Array.isArray(body.feeds))throw new PodcastDirectoryError('DIRECTORY_UNAVAILABLE',503,'Podcast search is temporarily unavailable');
  return body.feeds.slice(0,limit).flatMap((value:unknown)=>{try{if(!value||typeof value!=='object')return [];const row=value as Record<string,unknown>,id=indexId(row.id),title=boundedText(row.title,500);if(!title)return [];return [{id,title,description:boundedText(row.description,2000),feedUrl:indexSource(id)}];}catch{return [];}});
 }
 async show(input:string):Promise<IndexShow>{
  const id=indexId(input),body=await this.get(`/api/1.0/podcasts/byfeedid?id=${id}`),value=body.feed;
  if(!value||typeof value!=='object'||Array.isArray(value))throw new PodcastDirectoryError('DIRECTORY_UNAVAILABLE',503,'Podcast is unavailable');
  const row=value as Record<string,unknown>,title=boundedText(row.title,500);if(indexId(row.id)!==id||!title)throw new PodcastDirectoryError('DIRECTORY_UNAVAILABLE',503,'Podcast is unavailable');
  return {id,title,description:boundedText(row.description,4000)};
 }
 async episodes(input:string,limit:number):Promise<IndexEpisode[]>{
  const id=indexId(input);if(!Number.isInteger(limit)||limit<1||limit>100)throw Error('INVALID_INPUT');
  const body=await this.get(`/api/1.0/episodes/byfeedid?id=${id}&max=${limit}`);
  if(!Array.isArray(body.items))throw new PodcastDirectoryError('DIRECTORY_UNAVAILABLE',503,'Podcast episodes are unavailable');
  return body.items.slice(0,limit).flatMap((value:unknown)=>{try{
   if(!value||typeof value!=='object')return [];const row=value as Record<string,unknown>,episodeId=indexId(row.id),title=boundedText(row.title,500);if(!title||indexId(row.feedId)!==id)return [];
   const episode:IndexEpisode={id:episodeId,title,description:boundedText(row.description,4000)};
   if(typeof row.datePublished==='number'&&Number.isFinite(row.datePublished)){const date=new Date(row.datePublished*1000);if(Number.isFinite(date.getTime()))episode.publishedAt=date.toISOString();}
   if(typeof row.duration==='number'&&Number.isFinite(row.duration)&&row.duration>0&&row.duration<604800)episode.durationSeconds=row.duration;
   if(typeof row.enclosureUrl==='string')try{episode.enclosureUrl=safeBrowserAudioUrl(row.enclosureUrl);}catch{/* Unsupported sources remain visible but unplayable. */}
   return [episode];
  }catch{return [];}});
 }
}

export class IndexOnlyPodcastService extends PodcastService {
 constructor(repository:PodcastRepository,private readonly index:PodcastIndexOnlyClient){super(repository);}
 override async save(memberId:string,source:string,showId?:string){
  if(!memberId)throw Error('ACCESS_DENIED');const id=sourceId(source);
  if(showId)await this.repository.source(showId);
  await this.repository.assertSaveEnabled(source);
  const [show,items]=await Promise.all([this.index.show(id),this.index.episodes(id,100)]);
  if(indexId(show.id)!==id||!boundedText(show.title,500)||items.length>100)throw Error('DIRECTORY_UNAVAILABLE');
  const episodes:ParsedEpisode[]=items.map(item=>{
   const episode:ParsedEpisode={guid:`podcastindex:episode:${indexId(item.id)}`,title:boundedText(item.title,500),description:boundedText(item.description,4000)};
   if(item.publishedAt&&Number.isFinite(Date.parse(item.publishedAt)))episode.publishedAt=new Date(item.publishedAt).toISOString();
   if(typeof item.durationSeconds==='number'&&Number.isFinite(item.durationSeconds)&&item.durationSeconds>0&&item.durationSeconds<604800)episode.durationSeconds=item.durationSeconds;
   if(item.enclosureUrl)try{episode.enclosureUrl=safeBrowserAudioUrl(item.enclosureUrl);}catch{/* unplayable */}
   return episode;
  });
  const feed:ParsedFeed={title:boundedText(show.title,500),description:boundedText(show.description,4000),episodes};
  await this.repository.assertSaveEnabled(source);
  return this.repository.save(source,feed,showId);
 }
 async playbackUrl(memberId:string,episodeId:string){
  if(!memberId)throw Error('ACCESS_DENIED');
  try{return safeBrowserAudioUrl(await this.repository.enclosure(episodeId));}catch(e){if(e instanceof Error&&e.message==='SOURCE_DISABLED')throw e;throw Error('PLAYBACK_UNAVAILABLE');}
 }
}
export function podcastsWithIndex(repository:PodcastRepository,index:PodcastIndexOnlyClient){
 const podcasts=new IndexOnlyPodcastService(repository,index);
 class IndexDirectory extends PodcastDirectoryService {
  constructor(){super(index);}
  override async preview(source:string){
   const id=sourceId(source);await repository.assertSaveEnabled(source);
   const [show,episodes]=await Promise.all([index.show(id),index.episodes(id,20)]);
   if(indexId(show.id)!==id||!boundedText(show.title,500)||episodes.length>20)throw Error('DIRECTORY_UNAVAILABLE');
   return {status:'validated_preview' as const,title:boundedText(show.title,500),description:boundedText(show.description,4000),episodeCount:episodes.length};
  }
 }
 return {podcasts,podcastDirectory:new IndexDirectory()};
}
