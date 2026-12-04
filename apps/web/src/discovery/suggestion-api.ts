import {fenceAdminRequest,localAccounts} from '../app/local-account-api';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';
export type SuggestionKind='music'|'audiobook'|'podcast';
export interface SuggestionInput {kind:SuggestionKind;category:string;title:string;source:string;externalUrl:string|null;rationale:string;tags?:string[]}
export interface Suggestion extends SuggestionInput {id:string;archived:boolean;revision:number;availability:'not_owned';tags:string[]}
export interface MemberSuggestion extends Suggestion {interested:boolean;score:number;listeningMatch:boolean}
export interface Page<T> {items:T[];nextCursor:string|null}
export function safeSuggestionLink(value:string|null):string|null{
 if(!value||value.length>2048)return null;
 try{const url=new URL(value);return url.protocol==='https:'&&url.hostname&&!url.username&&!url.password?url.href:null;}catch{return null;}
}
export class SuggestionAccessError extends Error {}
async function request<T>(profile:string,url:string,init?:RequestInit):Promise<T>{
 const requestGeneration=localAccounts?0:captureMemberRequestGeneration();
 const headers=new Headers(init?.headers);headers.set('X-Expected-Profile-Id',profile);if(init?.body!==undefined)headers.set('Content-Type','application/json');
 if(url.startsWith('/api/admin/'))fenceAdminRequest(headers,init?.method);
 const response=await fetch(url,{credentials:'same-origin',cache:'no-store',...init,headers});
 if(!response.ok){const body=await response.json().catch(()=>null) as {error?:string;code?:string}|null;if(response.status===401||response.status===403||body?.code==='PROFILE_CHANGED'){if(!localAccounts)window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId:profile,requestGeneration}}));throw new SuggestionAccessError(body?.error??'Suggestions are unavailable.');}throw Object.assign(Error(body?.error??'Suggestions are unavailable.'),{status:response.status});}if(response.status===204)return undefined as T;return response.json() as Promise<T>;
}
export const loadSuggestions=(profile:string,kind:SuggestionKind,after?:string,category?:string,withoutHistory=false)=>request<Page<MemberSuggestion>>(profile,`/api/discovery/suggestions?kind=${encodeURIComponent(kind)}${category?`&category=${encodeURIComponent(category)}`:''}${after?`&after=${encodeURIComponent(after)}`:''}${withoutHistory?'&ranking=without-history':''}`);
export const setSuggestionInterest=(profile:string,id:string,interested:boolean)=>request<{interested:boolean}>(profile,`/api/discovery/suggestions/${encodeURIComponent(id)}/interest`,{method:'PUT',body:JSON.stringify({interested})});
export const loadAdminSuggestions=(profile:string,after?:string,search?:string)=>{
 const query=new URLSearchParams();
 if(after)query.set('after',after);
 if(search)query.set('q',search);
 return request<Page<Suggestion>>(profile,`/api/admin/suggestions${query.size?`?${query}`:''}`);
};
export const createSuggestion=(profile:string,input:SuggestionInput)=>request<Suggestion>(profile,'/api/admin/suggestions',{method:'POST',body:JSON.stringify(input)});
export const updateSuggestion=(profile:string,id:string,input:SuggestionInput,revision:number)=>request<Suggestion>(profile,`/api/admin/suggestions/${encodeURIComponent(id)}`,{method:'PUT',body:JSON.stringify({...input,revision})});
export const archiveSuggestion=(profile:string,id:string,archived:boolean,revision:number)=>request<Suggestion>(profile,`/api/admin/suggestions/${encodeURIComponent(id)}/archive`,{method:'PUT',body:JSON.stringify({archived,revision})});
export const loadSuggestionInterests=(profile:string,id:string,after?:string)=>request<Page<{profileId:string;displayName:string}>>(profile,`/api/admin/suggestions/${encodeURIComponent(id)}/interests${after?`?after=${encodeURIComponent(after)}`:''}`);

export interface DiscoveryRequestInput {id:string;kind:SuggestionKind;title:string;category:string;notes:string}
export interface DiscoveryRequest extends DiscoveryRequestInput {createdAt:string}
export interface AdminDiscoveryRequest extends DiscoveryRequest {requesterProfileId:string;requesterName:string}
export const loadDiscoveryRequests=(profile:string,signal?:AbortSignal)=>request<{items:DiscoveryRequest[]}>(profile,'/api/discovery/requests',{signal});
export const submitDiscoveryRequest=(profile:string,input:DiscoveryRequestInput,signal?:AbortSignal)=>request<DiscoveryRequest>(profile,'/api/discovery/requests',{method:'POST',body:JSON.stringify(input),signal});
export const withdrawDiscoveryRequest=(profile:string,id:string,signal?:AbortSignal)=>request<void>(profile,`/api/discovery/requests/${encodeURIComponent(id)}`,{method:'DELETE',signal});
export const loadAdminDiscoveryRequests=(profile:string,after?:string,signal?:AbortSignal)=>request<Page<AdminDiscoveryRequest>>(profile,`/api/admin/discovery-requests${after?`?after=${encodeURIComponent(after)}`:''}`,{signal});
