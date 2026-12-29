import {localAccounts,fenceAccountWrite} from '../app/local-account-api';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';
export interface PlaylistSummary { id: string; name: string }
export interface Page<T> { items: T[]; nextCursor: string | null }
export interface ArtistSummary { id: string; name: string; artTrackId?:string; artAlbumId?:string }
export interface AlbumSummary { id: string; title: string; artistId: string | null; artist: string | null; coverTrackId?: string | null; discCount?:number; editionCount?:number; collection?:AlbumCollection }
export interface TrackSummary { id: string; title: string; artistId: string | null; albumId: string | null; artist: string | null; album: string | null; availability: string; durationSeconds: number | null; artworkReference: string | null }
export interface AlbumCollection {
 title:string; activeEdition:string; focusDisc:number; editions:{id:string;label:string}[];
 discs:{number:number;tracks:TrackSummary[]}[];
}
export interface BrowseOptions { search?: string; artistId?: string; albumId?: string; cursor?: string; signal?: AbortSignal; profileId?:string; albumGridCovers?:true }
function browse<T>(resource: string, options: BrowseOptions = {}): Promise<Page<T>> {
  const params = new URLSearchParams({ limit: resource==='albums' && options.albumGridCovers ? '32' : '50' });
  for (const key of ['search', 'artistId', 'albumId', 'cursor'] as const) if (options[key]) params.set(key, options[key]!);
  return profileMusicRequest<Page<T>>(options.profileId??'',`/api/music/${resource}?${params}`, { signal: options.signal });
}
export const browseTracks = (options?: BrowseOptions) => browse<TrackSummary>('tracks', options);
export const browseArtists = (options?: BrowseOptions) => browse<ArtistSummary>('artists', options);
export const browseAlbums = (options?: BrowseOptions) => browse<AlbumSummary>('albums', options);
export interface PlaylistItem { id: string; mediaItemId: string; title: string; availability: 'ready' | 'missing' | 'quarantined'; artist?: string | null; album?: string | null; durationSeconds?: number | null }
export interface Playlist extends PlaylistSummary { items: PlaylistItem[] }
export type StationFilter={decades:readonly number[];genres:readonly string[]};
export type FilterStationSeed={kind:'filter';version:1;filter:StationFilter;preset?:{id:string;version:1}};
export type StationSeed = FilterStationSeed | { kind: 'artist'; artistId: string } | { kind: 'playlist'; playlistId: string } | { kind: 'mood'; moodKey: string };
export interface QueueItem { position: number; mediaItemId: string; title: string; artist: string | null; album: string | null; duration: number | null }
export interface StationQueuePage { items: QueueItem[]; previousCursor: string | null; nextCursor: string | null }
export interface StationSession { id: string; seed: StationSeed; currentPosition: number; current: QueueItem | null; queue: QueueItem[]; currentVote: 'up' | 'down' | null; exhausted?: true; queuePage?: { previousCursor: string | null; nextCursor: string | null } }
export interface MoodSnapshot {
  baselineMood: string;
  baselineVersion: number;
  moodKey: string;
  personalCorrection: string | null;
  consensus: { moodKey: string; votes: number } | null;
}
export interface MusicLibrary {
  tracks: { id: string; title: string; artistId: string | null; albumId: string | null; artist: string | null; album: string | null; availability: string }[];
  artists: { id: string; name: string }[];
  albums: { id: string; title: string; artistId: string | null }[];
}
class MusicResponseError extends Error {
  constructor(message:string,readonly status:number,readonly code?:string){super(message);}
}
type StationProtocol='3'|'4';
let stationProtocol:{profileId:string;generation:number;protocol:StationProtocol}|undefined;
function requireCurrentRequest(generation:number,options?:RequestInit,isCurrent?:()=>boolean):void {
  if(options?.signal?.aborted||captureMemberRequestGeneration()!==generation||(isCurrent&&!isCurrent()))throw new DOMException('Music request was superseded.','AbortError');
}
/** Choose the protocol before sending a station action. Never replay an action. */
export async function musicRequest<T>(url: string, options?: RequestInit, isCurrent?: () => boolean, canReportFailure?: () => boolean): Promise<T> {
  const requestGeneration=captureMemberRequestGeneration();
  const headers = new Headers(options?.headers);
  const explicitProtocol=headers.has('X-Ezra-Station-Contract');
  requireCurrentRequest(requestGeneration,options,isCurrent);
  if(url==='/api/music/station-filters'||url.startsWith('/api/music/station-filters/'))headers.set('X-Ezra-Station-Contract','4');
  else if(!headers.has('X-Ezra-Station-Contract')&&/^\/api\/music\/(?:stations|saved-stations)(?:[/?]|$)/.test(url)){
    const profileId=headers.get('X-Expected-Profile-Id');
    if(!profileId)throw new Error('Members access is unavailable.');
    let protocol: StationProtocol | undefined = import.meta.env.MODE === 'guest' ? (localAccounts ? '4' : '3') : stationProtocol?.profileId===profileId&&stationProtocol.generation===requestGeneration?stationProtocol.protocol:undefined;
    if(!protocol){
      try {
        const value=await fetchMusicRequest<unknown>('/api/music/station-filters',{signal:options?.signal,headers:{'X-Expected-Profile-Id':profileId,'X-Ezra-Station-Contract':'4'}},requestGeneration,isCurrent,canReportFailure);
        parseStationFilterCapability(value);
        protocol='4';
      }catch(error){
        if(!(error instanceof MusicResponseError)||error.status!==404)throw error;
        protocol='3';
      }
      requireCurrentRequest(requestGeneration,options,isCurrent);
      stationProtocol={profileId,generation:requestGeneration,protocol};
    }
    headers.set('X-Ezra-Station-Contract',protocol);
  }
  requireCurrentRequest(requestGeneration,options,isCurrent);
  try{return await fetchMusicRequest<T>(url,{...options,headers},requestGeneration,isCurrent,canReportFailure);}
  catch(error){
    // A filter-aware rollback may expose retained rules for reading while rule
    // actions stay OFF. Only this safe GET may retry the explicit upgrade.
    if(explicitProtocol||url!=='/api/music/saved-stations'||(options?.method??'GET').toUpperCase()!=='GET'||headers.get('X-Ezra-Station-Contract')!=='3'||!(error instanceof MusicResponseError)||error.status!==409||error.code!=='UPGRADE_REQUIRED')throw error;
    requireCurrentRequest(requestGeneration,options,isCurrent);
    headers.set('X-Ezra-Station-Contract','4');
    return fetchMusicRequest<T>(url,{...options,headers},requestGeneration,isCurrent,canReportFailure);
  }
}
async function fetchMusicRequest<T>(url:string,options:RequestInit|undefined,requestGeneration:number,isCurrent?:()=>boolean,canReportFailure?:()=>boolean):Promise<T>{
  const headers=new Headers(options?.headers);
  if (options?.body != null) headers.set('Content-Type', 'application/json');
  fenceAccountWrite(headers,options?.method);
  const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...options, headers });
  requireCurrentRequest(requestGeneration,options,isCurrent);
  // A superseded playback request cannot revoke a newer queue/member through
  // the global authorization-expiry event before its caller checks ownership.
  if (isCurrent && !isCurrent()) throw new DOMException('Music request was superseded.', 'AbortError');
  if (!response.ok) {
    if (canReportFailure && !canReportFailure()) throw new DOMException('Music request was superseded.', 'AbortError');
    if (response.status === 401 || (!localAccounts && response.status === 403)) {
      const profileId=headers.get('X-Expected-Profile-Id');window.dispatchEvent(profileId?new CustomEvent('scoped-members-access-expired',{detail:{profileId,requestGeneration}}):new Event('members-access-expired'));
      throw new Error((import.meta.env.MODE === 'guest' ? 'Guest listening is unavailable. Reload to reopen your session.' : 'Members access is unavailable. Reopen Members to verify access.'));
    }
    const body:unknown = await response.json().catch(() => null);
    requireCurrentRequest(requestGeneration,options,isCurrent);
    if (canReportFailure && !canReportFailure()) throw new DOMException('Music request was superseded.', 'AbortError');
    const code=isRecord(body)&&typeof body.code==='string'?body.code:undefined;
    const message=isRecord(body)&&typeof body.error==='string'&&body.error?body.error:'Music is temporarily unavailable. Try again.';
    const profileId=headers.get('X-Expected-Profile-Id');
    if(response.status===409&&code==='PROFILE_CHANGED'&&profileId)window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId,requestGeneration}}));
    throw new MusicResponseError(message,response.status,code);
  }
  const body:unknown=await response.json();
  requireCurrentRequest(requestGeneration,options,isCurrent);
  return body as T;
}
/** Bind an action to the profile captured by its caller, never a later login. */
export function profileMusicRequest<T>(profileId:string,url:string,options?:RequestInit,isCurrent?:()=>boolean,canReportFailure?:()=>boolean):Promise<T>{
  if(!profileId)return Promise.reject(new Error('Members access is unavailable.'));
  const headers=new Headers(options?.headers);headers.set('X-Expected-Profile-Id',profileId);
  return musicRequest<T>(url,{...options,headers},isCurrent,canReportFailure);
}

export type StationFilterPreview={items:QueueItem[];hasMore:boolean;coverage:{eligible:number;unknown:number;ambiguous:number}};
export type StationFilterCapability={yearBasis?:'library';genres?:string[];contract:4;version:1;seedKinds:readonly ['filter'];timeZone:string;timeZoneSource:string;coverage:StationFilterPreview['coverage'];decades:{label:string;seed:FilterStationSeed}[];picks:{label:string;seed:FilterStationSeed}[]};
function isRecord(value:unknown):value is Record<string,unknown>{return typeof value==='object'&&value!==null&&!Array.isArray(value);}
function isFilterSeed(value:unknown):value is FilterStationSeed {
 if(!isRecord(value)||value.kind!=='filter'||value.version!==1||!isRecord(value.filter))return false;
 return Array.isArray(value.filter.decades)&&value.filter.decades.every(v=>Number.isInteger(v))&&Array.isArray(value.filter.genres)&&value.filter.genres.every(v=>typeof v==='string')&&(value.preset===undefined||(isRecord(value.preset)&&typeof value.preset.id==='string'&&value.preset.version===1));
}
function isFilterPicks(value:unknown):value is StationFilterCapability['picks']{return Array.isArray(value)&&value.every(v=>isRecord(v)&&typeof v.label==='string'&&isFilterSeed(v.seed));}
function parseStationFilterCapability(value:unknown):StationFilterCapability {
 if(!isRecord(value)||value.contract!==4||value.version!==1||!Array.isArray(value.seedKinds)||value.seedKinds.length!==1||value.seedKinds[0]!=='filter'||typeof value.timeZone!=='string'||!value.timeZone||typeof value.timeZoneSource!=='string'||!value.timeZoneSource||!isRecord(value.coverage)||![value.coverage.eligible,value.coverage.unknown,value.coverage.ambiguous].every(v=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0)||!isFilterPicks(value.decades)||!isFilterPicks(value.picks))throw Error('Rule stations are unavailable.');
 return {contract:4,version:1,seedKinds:['filter'],timeZone:value.timeZone,timeZoneSource:value.timeZoneSource,coverage:{eligible:Number(value.coverage.eligible),unknown:Number(value.coverage.unknown),ambiguous:Number(value.coverage.ambiguous)},decades:value.decades,picks:value.picks,
  ...(value.yearBasis==='library'&&Array.isArray(value.genres)&&value.genres.every(key=>typeof key==='string'&&key.length<=80)
    ? {yearBasis:'library',genres:value.genres} : {})};
}
/** A separate authenticated readiness response preserves the legacy signed cap. */
export async function readStationFilterCapability(profileId:string,signal:AbortSignal):Promise<StationFilterCapability>{
 const generation=captureMemberRequestGeneration();
 const value=parseStationFilterCapability(await profileMusicRequest<unknown>(profileId,'/api/music/station-filters',{signal},()=>!signal.aborted));
 requireCurrentRequest(generation,{signal});
 stationProtocol={profileId,generation,protocol:'4'};
 return value;
}
