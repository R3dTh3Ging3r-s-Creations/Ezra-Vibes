import type {PublicTransport} from './feed-fetcher.js';
import {PublicUrlPolicy,publicUrlReference} from './public-url-policy.js';
export const artworkLimit=2*1024*1024;
/** Never serve active formats, MIME-only claims, compressed responses or partial images. */
export function rasterMime(bytes:Buffer,mime:string|undefined):string {
 const type=mime?.split(';')[0].trim().toLowerCase();
 const valid=type==='image/png'&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
  ||type==='image/jpeg'&&bytes.length>=3&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255
  ||type==='image/webp'&&bytes.length>=12&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP';
 if(!valid||bytes.length>artworkLimit)throw Error('ARTWORK_UNAVAILABLE');return type!;
}
export async function fetchArtwork(url:string,policy:PublicUrlPolicy,transport:PublicTransport,check:(url:string)=>Promise<void>,signal?:AbortSignal){
 const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),10000);
 const combined=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
 try{for(let hops=0;;hops++){
  const target=await policy.resolveAndValidate(url,combined);await check(target.url.href);
  const response=await transport(target,combined);
  try{
   if([301,302,303,307,308].includes(response.status)){if(hops>=3||!response.headers.location)throw Error('ARTWORK_UNAVAILABLE');url=publicUrlReference(response.headers.location,target.url).href;continue;}
   if(response.status!==200||response.headers['content-encoding']&&response.headers['content-encoding']!=='identity')throw Error('ARTWORK_UNAVAILABLE');
   const chunks:Buffer[]=[];let size=0;for await(const chunk of response.body){size+=chunk.byteLength;if(size>artworkLimit||combined.aborted)throw Error('ARTWORK_UNAVAILABLE');chunks.push(Buffer.from(chunk));}
   const bytes=Buffer.concat(chunks);return {bytes,mime:rasterMime(bytes,response.headers['content-type'])};
  }finally{response.cancel?.();}
 }}finally{clearTimeout(timer);controller.abort();}
}
