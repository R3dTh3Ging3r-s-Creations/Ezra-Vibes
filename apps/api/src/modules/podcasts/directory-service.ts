import type { FeedFetcher } from './feed-fetcher.js';
import { sanitizeFeedText } from './feed-parser.js';
import { publicUrlReference } from './public-url-policy.js';
import { candidateFeedUrl, PodcastDirectoryError, validateSearch, type PodcastDirectoryProvider } from './directory-provider.js';
/** Inject a FeedFetcher backed by the reviewed broker. Never construct its direct-network default here. */
export class PodcastDirectoryService {
 constructor(private readonly provider?:PodcastDirectoryProvider,private readonly feeds?:Pick<FeedFetcher,'fetchParsed'>){}
 async search(query:string,limit=10){validateSearch(query,limit);if(!this.provider)throw new PodcastDirectoryError('DIRECTORY_UNAVAILABLE',503,'Podcast search requires directory configuration and an approved broker');return {items:await this.provider.search(query.trim(),limit)};}
 async resolveSelection(input:unknown){
  if(!input||typeof input!=='object'||Array.isArray(input))throw new PodcastDirectoryError('INVALID_INPUT',400,'Select a podcast from search');
  const body=input as Record<string,unknown>;
  if(Object.keys(body).length!==2||typeof body.query!=='string'||typeof body.id!=='string'||!/^\d{1,20}$/.test(body.id))throw new PodcastDirectoryError('INVALID_INPUT',400,'Select a podcast from search');
  const matches=(await this.search(body.query,50)).items.filter(item=>item.id===body.id);
  if(matches.length!==1)throw new PodcastDirectoryError('INVALID_INPUT',400,'Podcast is no longer in the search results');
  return matches[0].feedUrl;
 }
 async preview(feedUrl:string){
  if(typeof feedUrl!=='string'||feedUrl.length>4096)throw new PodcastDirectoryError('INVALID_INPUT',400,'Enter a public feed URL');
  try{candidateFeedUrl(feedUrl);}catch{throw new PodcastDirectoryError('INVALID_INPUT',400,'Enter a public HTTP or HTTPS feed URL');}
  if(!this.feeds)throw new PodcastDirectoryError('FEED_UNAVAILABLE',503,'Feed validation requires an approved broker');
  try{const feed=await this.feeds.fetchParsed(feedUrl,{maxBytes:5*1024*1024,deadline:Date.now()+10000});if(!feed.title.trim())throw Error('Missing title');return {status:'validated_preview' as const,title:sanitizeFeedText(feed.title,500),description:sanitizeFeedText(feed.description),episodeCount:feed.episodes.length};}
  catch(error){if(error instanceof Error&&error.message==='EGRESS_UNAVAILABLE')throw new PodcastDirectoryError('FEED_UNAVAILABLE',503,'Feed validation is temporarily unavailable');throw new PodcastDirectoryError('INVALID_FEED',422,'Unable to validate this publisher feed');}
 }
}
