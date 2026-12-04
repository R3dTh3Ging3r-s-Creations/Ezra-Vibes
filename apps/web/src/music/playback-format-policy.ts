export type AudioRepresentation = 'original' | 'mp3';

export function isAudioMimeType(mimeType:string):boolean {
  return /^(?:audio\/[a-z0-9!#$&^_.+-]+|application\/ogg)$/i.test(mimeType);
}

/** Only an authorized original with a rejected codec may try another representation. */
export function nextAudioRepresentation(input:{mimeType:string;current:AudioRepresentation;mediaErrorCode:number;sourceAuthorized:boolean}):'mp3'|null {
  return input.sourceAuthorized && input.current==='original' && input.mediaErrorCode===4 &&
    isAudioMimeType(input.mimeType) && input.mimeType.toLowerCase()!=='audio/mpeg' ? 'mp3' : null;
}

export async function probeOriginalAudio(input:{url:string;profileId:string;signal:AbortSignal}) {
  const response=await fetch(input.url,{method:'HEAD',credentials:'same-origin',cache:'no-store',signal:input.signal,headers:{'X-Expected-Profile-Id':input.profileId}});
  const mimeType=response.headers.get('content-type')?.split(';',1)[0]?.trim()??'';
  if(response.status===401||response.status===403||response.status===409)return {kind:'denied'} as const;
  if(!response.ok||!isAudioMimeType(mimeType))return {kind:'unavailable'} as const;
  return {kind:'authorized',mimeType} as const;
}
