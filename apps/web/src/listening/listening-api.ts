import {localAccounts,fenceAccountWrite} from '../app/local-account-api';
import type { ListeningSettings, QualifiedListen } from './music-listening-tracker';
import type {QualifiedAudiobookListen} from './audiobook-listening-tracker';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';

async function request<T>(profile:string,url:string,init?:RequestInit):Promise<T>{
 const requestGeneration=captureMemberRequestGeneration();
 const headers=new Headers(init?.headers);headers.set('X-Expected-Profile-Id',profile);
 if(init?.body!==undefined)headers.set('Content-Type','application/json');
 fenceAccountWrite(headers,init?.method);
 const response=await fetch(url,{credentials:'same-origin',cache:'no-store',...init,headers});
 if(!response.ok){const body=await response.json().catch(()=>null) as {error?:string;code?:string}|null;if(response.status===401||(!localAccounts&&response.status===403)||body?.code==='PROFILE_CHANGED')window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId:profile,requestGeneration}}));throw new Error(body?.error??'Listening history is unavailable.');}
 return response.json() as Promise<T>;
}
export const loadListeningSettings=(profile:string)=>request<ListeningSettings>(profile,'/api/listening/settings');
export const saveListeningSettings=(profile:string,settings:{enabled:boolean;generation:number})=>request<ListeningSettings>(profile,'/api/listening/settings',{method:'PUT',body:JSON.stringify(settings)});
export const clearListeningHistory=(profile:string,id?:string)=>request<ListeningSettings>(profile,`/api/listening/history${id?`/${encodeURIComponent(id)}`:''}`,{method:'DELETE'});
export const listeningSettingsChannel='ezra-listening-settings';
export const listeningActivityChannel='ezra-listening-activity';
export interface SettingsNotification {profile:string;settings:ListeningSettings}
export function notifyListeningSettings(profile:string,settings:ListeningSettings):void{
 const detail:SettingsNotification={profile,settings};
 window.dispatchEvent(new CustomEvent(listeningSettingsChannel,{detail}));
 try{const channel=new BroadcastChannel(listeningSettingsChannel);channel.postMessage(detail);channel.close();}catch{/* Other tabs refresh on the next track if unavailable. */}
}
export interface HistoryPage {items:Array<{id:string;kind?:'music'|'audiobook';mediaId:string|null;bookId?:string|null;chapterId?:string|null;title:string;listenedMs:number;musicCompleted?:boolean;musicSkipped?:boolean;at:string}>;nextCursor:string|null}
export const loadListeningHistory=(profile:string,after?:string)=>request<HistoryPage>(profile,`/api/listening/history${after?`?after=${encodeURIComponent(after)}`:''}`);
function notifyActivity(profileId:string):void{
 const detail={profileId};window.dispatchEvent(new CustomEvent(listeningActivityChannel,{detail}));
 try{const channel=new BroadcastChannel(listeningActivityChannel);channel.postMessage(detail);channel.close();}catch{/* The next discovery refresh still reads current data. */}
}
export async function submitListen(profile:string,event:QualifiedListen):Promise<void>{
 // A retry uses the same event ID and cannot cross a changed profile or settings generation.
 try { await request(profile,'/api/listening/events',{method:'POST',body:JSON.stringify(event)});notifyActivity(profile); }
 catch (error) {
   if (!(error instanceof TypeError)) return;
   try{await request(profile,'/api/listening/events',{method:'POST',body:JSON.stringify(event)});notifyActivity(profile);}catch{/* Playback remains independent of history availability. */}
 }
}
async function submitMusicOutcome(profile:string,id:string,generation:number,action:'completion'|'skip'):Promise<void>{
 const url=`/api/listening/events/${encodeURIComponent(id)}/${action}`,init={method:'PUT',body:JSON.stringify({generation})};
 try{await request(profile,url,init);}
 catch(error){if(error instanceof TypeError)await request(profile,url,init).catch(()=>{});}
}
export const submitMusicCompletion=(profile:string,id:string,generation:number)=>submitMusicOutcome(profile,id,generation,'completion');
export const submitMusicSkip=(profile:string,id:string,generation:number)=>submitMusicOutcome(profile,id,generation,'skip');
export async function submitAudiobookListen(profile:string,event:QualifiedAudiobookListen):Promise<void>{
 try{await request(profile,'/api/listening/audiobook-events',{method:'POST',body:JSON.stringify(event)});notifyActivity(profile);}
 catch(error){if(!(error instanceof TypeError))return;try{await request(profile,'/api/listening/audiobook-events',{method:'POST',body:JSON.stringify(event)});notifyActivity(profile);}catch{/* Playback remains independent of history availability. */}}
}
