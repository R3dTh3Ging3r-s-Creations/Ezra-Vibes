import {fetchArtwork} from './podcast-artwork.js';
import {canonicalFeedUrl} from './feed-identity.js';
import {FeedFetcher,type PublicTransport} from './feed-fetcher.js';
import {PublicUrlPolicy} from './public-url-policy.js';
import {PodcastRepository} from './podcast-repository.js';
import {PodcastPlayback,PodcastPlaybackError} from './podcast-playback.js';
export class PodcastService {
 readonly playback:PodcastPlayback;
 constructor(readonly repository:PodcastRepository,private readonly transport?:PublicTransport,private readonly policy=new PublicUrlPolicy(),private readonly audioTransport:PublicTransport|undefined=transport,private readonly imageTransport?:PublicTransport){
  this.playback=new PodcastPlayback(policy,audioTransport);
 }
 async save(_memberId:string,url:string,showId?:string){
  if(!this.transport)throw new PodcastPlaybackError('EGRESS_UNAVAILABLE');
  url=canonicalFeedUrl(url);
  if(showId)await this.repository.source(showId);
  await this.repository.assertSaveEnabled(url);
  // Preview and directory metadata are intentionally never accepted as authority.
  const fetcher=new FeedFetcher(this.policy,async(target,signal,headers)=>{
   if(showId)await this.repository.source(showId);
   await this.repository.assertSaveEnabled(url);
   await this.repository.assertSaveEnabled(canonicalFeedUrl(target.url.href));
   return this.transport!(target,signal,headers);
  });
  const document=await fetcher.fetchParsedDocument(url);
  const finalUrl=canonicalFeedUrl(document.url);
  await this.repository.assertSaveEnabled(finalUrl);
  return this.repository.save(finalUrl,document.feed,showId,[url]);
 }
 async artwork(kind:'shows'|'episodes',id:string,signal?:AbortSignal){
  if(!this.imageTransport)throw new PodcastPlaybackError('EGRESS_UNAVAILABLE');
  const candidates=await this.repository.artwork(kind,id);
  for(const url of candidates){try{return await fetchArtwork(url,this.policy,this.imageTransport,async target=>{
   await this.repository.artwork(kind,id);await this.repository.assertSaveEnabled(canonicalFeedUrl(target));
  },signal);}catch(error){if(signal?.aborted||error instanceof Error&&error.message==='SOURCE_DISABLED')throw error;}}
  throw Error('ARTWORK_UNAVAILABLE');
 }
 async refresh(memberId:string,showId:string){return this.save(memberId,await this.repository.source(showId),showId);}
 /** Server-only capability: consumers must never serialize this publisher address. */
 async resolveDownload(memberId:string,episodeId:string){
  if(!memberId)throw new Error('ACCESS_DENIED');
  await this.repository.enclosure(episodeId);
  const playback=new PodcastPlayback(this.policy,this.audioTransport?async(target,signal,headers)=>{
   await this.repository.enclosure(episodeId);
   await this.repository.assertSaveEnabled(canonicalFeedUrl(target.url.href));
   return this.audioTransport!(target,signal,headers);
  }:undefined);
  return {open:async(range?:string,signal?:AbortSignal)=>playback.open(await this.repository.enclosure(episodeId),range,signal)};
 }
}
