import { Readable } from 'node:stream';
import type { PublicResponse, PublicTransport } from './feed-fetcher.js';
import { PublicUrlPolicy, publicUrlReference } from './public-url-policy.js';
export class PodcastPlaybackError extends Error {constructor(readonly code:string){super(code);}}
/** Transport must be supplied by the reviewed egress broker; never default to direct networking. */
export class PodcastPlayback {
 constructor(private policy=new PublicUrlPolicy(),private transport?:PublicTransport){}
 async open(input:string,range?:string,signal?:AbortSignal):Promise<{status:number;headers:Record<string,string>;stream:Readable}> {
  if(!this.transport)throw new PodcastPlaybackError('EGRESS_UNAVAILABLE');
  const match=range?.match(/^bytes=(\d+)-(\d*)$/);
  if(range&&(!match||Number(match[1])>Number(match[2]||Infinity)))throw new PodcastPlaybackError('INVALID_RANGE');
  const controller=new AbortController();let response:PublicResponse|undefined;
  const abort=()=>{controller.abort();response?.cancel?.();};
  signal?.addEventListener('abort',abort,{once:true});
  try {
   let url=input;
   for(let redirects=0;;redirects++){
    if(signal?.aborted)throw new Error();
    const target=await this.policy.resolveAndValidate(url,controller.signal);
    response=await this.transport(target,controller.signal,range?{Range:range}:{});
    if([301,302,303,307,308].includes(response.status)){
     response.cancel?.();if(redirects>=3||!response.headers.location)throw new Error();
     url=publicUrlReference(response.headers.location,target.url).href;continue;
    }
    if(range&&response.status!==206)throw new PodcastPlaybackError('RANGE_UNSUPPORTED');
    if(!range&&response.status!==200)throw new Error();
    const headers:Record<string,string>={'cache-control':'private, no-store','content-type':'application/octet-stream'};
    const mime=response.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if(mime&&['audio/mpeg','audio/mp4','audio/aac','audio/ogg','audio/opus','audio/wav','audio/x-wav','audio/flac','application/ogg'].includes(mime))headers['content-type']=mime;
    if(response.headers['content-encoding']&&response.headers['content-encoding']!=='identity')throw new Error();
    if(range){
     const cr=response.headers['content-range']?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
     if(!cr||Number(cr[1])!==Number(match![1])||Number(cr[2])<Number(cr[1])||Number(cr[2])>=Number(cr[3])||(match![2]&&Number(cr[2])!==Math.min(Number(match![2]),Number(cr[3])-1)))throw new PodcastPlaybackError('RANGE_MISMATCH');
     headers['content-range']=response.headers['content-range']!;
     if(response.headers['content-length']&&Number(response.headers['content-length'])!==Number(cr[2])-Number(cr[1])+1)throw new PodcastPlaybackError('RANGE_MISMATCH');
    }
    if(response.headers['content-length']){if(!/^\d+$/.test(response.headers['content-length']))throw new Error();headers['content-length']=response.headers['content-length'];}
    const upstream=response;const stream=Readable.from((async function*(){try{for await(const chunk of upstream.body)yield chunk;}catch{throw new PodcastPlaybackError('PLAYBACK_UNAVAILABLE');}finally{abort();signal?.removeEventListener('abort',abort);}})());
    stream.once('close',()=>{abort();signal?.removeEventListener('abort',abort);});
    return {status:response.status,headers,stream};
   }
  }catch(error){abort();signal?.removeEventListener('abort',abort);throw error instanceof PodcastPlaybackError?error:new PodcastPlaybackError('PLAYBACK_UNAVAILABLE');}
 }
}
