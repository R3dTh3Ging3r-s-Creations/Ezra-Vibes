import {retryTransport} from '../api/retry-transport';
import {localAccounts,fenceAccountWrite} from '../app/local-account-api';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';
export interface BookProgress {chapterId:string;positionMs:number;completed:boolean;revision?:number}
export interface BookSummary {series?:string|null;seriesPosition?:string|null;narrator?:string|null;edition?:string|null;id:string;title:string;author:string|null;chapterCount:number;progress:BookProgress|null}
export interface BookChapter {id:string;title:string;mediaItemId:string|null;mimeType:string|null;available:boolean;startMs:number;endMs:number|null}
export interface VerifiedBookCredits {author?:string;narrator?:string;publisher?:string;series?:string;seriesPosition?:string}
export interface BookDetail extends BookSummary {chapters:BookChapter[];bookCredits?:VerifiedBookCredits;bookCreditsEditing?:true;bookMatching?:true;bookmarkCreateContract?:'profile-create-id-v1'}
export class AudiobookHttpError extends Error {
 constructor(readonly status:number,message:string){super(message);}
}
export async function audiobookRequest<T>(path:string,options:RequestInit={}):Promise<T>{
 const requestGeneration=captureMemberRequestGeneration();
 const headers=new Headers(options.headers);if(options.body!==undefined&&!headers.has('Content-Type'))headers.set('Content-Type','application/json');
 const expire=()=>{const profileId=headers.get('X-Expected-Profile-Id');window.dispatchEvent(profileId?new CustomEvent('scoped-members-access-expired',{detail:{profileId,requestGeneration}}):new Event('members-access-expired'));};
 fenceAccountWrite(headers,options.method);
 const request=async()=>{
 const response=await fetch(path,{credentials:'same-origin',cache:'no-store',...options,headers});
 if(options.signal?.aborted)throw new DOMException('Request superseded','AbortError');
 if(response.status===401||(!localAccounts&&response.status===403)){expire();throw Error(localAccounts?'Your session ended. Sign in to Vibes.':'Members access is unavailable. Reopen Members to verify access.');}
 if(!response.ok){const data=await response.json().catch(()=>null) as {error?:string;code?:string}|null;if(options.signal?.aborted)throw new DOMException('Request superseded','AbortError');if(response.status===409&&(data?.code==='PROFILE_CHANGED'||data?.error==='Members session changed'))expire();throw new AudiobookHttpError(response.status,data?.error??'Audiobooks are temporarily unavailable.');}
 return response.status===204?undefined as T:response.json() as Promise<T>;
 };
 return (options.method ?? 'GET') === 'GET' ? retryTransport(request, options.signal) : request();
}

/** One identity per explicit Save action. Serializing this object once keeps
 * transport retries on the same durable key; older backends receive old bodies. */
export function bookmarkCreatePayload(contract:unknown,chapterId:string,positionMs:number,label:string):{chapterId:string;positionMs:number;label:string;createId?:string}{
 return {chapterId,positionMs,label,...(contract==='profile-create-id-v1'?{createId:crypto.randomUUID()}:{})};
}

export class BookmarkCreateContractChanged extends Error {
 constructor(){super('Bookmark saving could not be confirmed with this version. Reload this book, review your bookmarks, then save again if needed.');this.name='BookmarkCreateContractChanged';}
}
/** A single explicit action: never turn a rejected keyed create into an
 * unkeyed replay after rollback. The caller must require reload and review. */
export async function createAudiobookBookmark<T>(path:string,input:{contract:unknown;chapterId:string;positionMs:number;label:string;profileId:string;signal?:AbortSignal}):Promise<T>{
 const body=JSON.stringify(bookmarkCreatePayload(input.contract,input.chapterId,input.positionMs,input.label));
 try{return await audiobookRequest<T>(path,{method:'POST',headers:{'X-Expected-Profile-Id':input.profileId},body,signal:input.signal});}
 catch(reason){if(input.contract==='profile-create-id-v1'&&reason instanceof AudiobookHttpError&&reason.status===400)throw new BookmarkCreateContractChanged();throw reason;}
}
