export interface PodcastShow {id:string;title:string;description:string;enabled:boolean;removed?:boolean;artwork?:string;followed:boolean;rank?:number;categories?:string[]}
export interface PodcastEpisode {id:string;title:string;description:string;seconds:number;played:boolean;artwork?:string;duration_seconds?:number;published_at?:string}
export async function podcastRequest<T>(path:string,body?:object,method=body?'PUT':'GET',signal?:AbortSignal):Promise<T>{
 const current=()=>{if(signal?.aborted)throw new DOMException('Podcast request was superseded.','AbortError');};
 current();
 const response=await fetch(path,{method,credentials:'same-origin',cache:'no-store',signal,...(body?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
 // An obsolete response must not revoke a replacement profile through a global event.
 current();
 if(response.status===401||response.status===403){window.dispatchEvent(new Event('members-access-expired'));throw Error('Members access is unavailable. Reopen Members to verify access.');}
 const data=await response.json();current();if(!response.ok)throw Error(data.error??(data.code==='EGRESS_UNAVAILABLE'?'Podcast validation and playback require an approved broker.':data.code==='REVIEW_REQUIRED'?'Episode identity needs administrator review before this refresh can finish.':data.code==='SOURCE_DISABLED'?'This shared source is disabled. Your listening history is saved.':'Podcasts are temporarily unavailable. Try again.'));return data;
}
