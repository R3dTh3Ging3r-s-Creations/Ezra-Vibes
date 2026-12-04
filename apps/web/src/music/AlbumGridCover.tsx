import { useEffect, useRef, useState } from 'react';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const magic=[137,80,78,71,13,10,26,10];
const maxBytes=10*1024*1024;

async function readCover(response:Response):Promise<Blob|null>{
 if(!response.ok || response.redirected || response.headers.get('content-type')?.split(';')[0]?.trim()!=='image/png' || !response.body) { void response.body?.cancel().catch(()=>{});return null; }
 const reader=response.body.getReader();
 const chunks:Uint8Array<ArrayBuffer>[]=[];let size=0;
 try{
  for(;;){
   const part=await reader.read(); if(part.done) break;
   size+=part.value.byteLength;
   if(size>maxBytes){ await reader.cancel();return null; }
   chunks.push(Uint8Array.from(part.value));
  }
 }finally{reader.releaseLock();}
 const body=new Blob(chunks,{type:'image/png'});
 const header=new Uint8Array(await body.slice(0,8).arrayBuffer());
 return header.length===8 && magic.every((byte,i)=>header[i]===byte) ? body : null;
}

export function AlbumGridCover({albumId,trackId,profileId}:{albumId:string;trackId?:string|null;profileId:string}){
 const marker=useRef<HTMLSpanElement>(null);
 const [image,setImage]=useState<string>();
 useEffect(()=>{
  const element=marker.current;
  if(!element || !trackId || !uuid.test(trackId) || !uuid.test(albumId) || !uuid.test(profileId) || !('IntersectionObserver' in window))return;
  const controller=new AbortController();let objectUrl:string|undefined;let started=false;
  const observer=new IntersectionObserver(entries=>{
   if(started || !entries.some(entry=>entry.isIntersecting))return;
   started=true;observer.disconnect();
   const path=`/api/music/albums/${encodeURIComponent(albumId)}/cover/${encodeURIComponent(trackId)}`;
   void fetch(path,{credentials:'same-origin',redirect:'error',cache:'no-store',headers:{'X-Expected-Profile-Id':profileId},signal:controller.signal})
   .then(readCover).then(blob=>{
    if(blob && !controller.signal.aborted){objectUrl=URL.createObjectURL(blob);setImage(objectUrl);}
   }).catch(()=>{ /* An unverified image stays a placeholder. */ });
  },{rootMargin:'160px'});
  observer.observe(element);
  return ()=>{observer.disconnect();controller.abort();if(objectUrl)URL.revokeObjectURL(objectUrl);};
 },[albumId,profileId,trackId]);
 return <span className="catalog-album-placeholder" aria-hidden="true" ref={marker}>{image
  ? <img src={image} alt="" decoding="async" onError={()=>{URL.revokeObjectURL(image);setImage(undefined);}}/>
  : <svg viewBox="0 0 80 80" focusable="false"><circle cx="40" cy="40" r="27"/><circle cx="40" cy="40" r="19"/><circle cx="40" cy="40" r="4"/></svg>}</span>;
}
