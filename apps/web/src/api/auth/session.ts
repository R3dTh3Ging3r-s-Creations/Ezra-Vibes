export type SavedStationKind='artist'|'playlist'|'mood';
export type SavedStationsCapability={version:1;seedKinds:readonly SavedStationKind[]};
export interface Session { profileId: string; role: 'member' | 'admin'; administration?:'managed-library-read-only'; audiobookFieldEditorVersion?:1; musicTitleEditorVersion?:1; audiobookBookshelfVersion?:1; songDetailsMetadataVersion?:1; albumGridCovers?:true; savedStations?:SavedStationsCapability }
export type SessionResult={status:'verified';session:Session}|{status:'denied'}|{status:'unavailable'};
export async function loadSession(signal?: AbortSignal): Promise<SessionResult> {
  try {
    const response = await fetch('/api/session', { credentials: 'same-origin', cache: 'no-store', signal });
    if (response.status===401||response.status===403) return {status:'denied'};
    if (!response.ok) return {status:'unavailable'};
    const value: unknown = await response.json();
    const session=parseSession(value);
    return session?{status:'verified',session}:{status:'unavailable'};
  } catch { return {status:'unavailable'}; }
}

function parseSession(value:unknown):Session|null{
 if(!value||typeof value!=='object'||!('profileId' in value)||typeof value.profileId!=='string'||
  !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.profileId)||
  !('role' in value)||(value.role!=='member'&&value.role!=='admin'))return null;
 const version=value.role==='admin'&&'audiobookFieldEditorVersion' in value&&value.audiobookFieldEditorVersion===1;
 const musicVersion=value.role==='admin'&&'musicTitleEditorVersion' in value&&value.musicTitleEditorVersion===1;
 const savedStations='savedStations' in value?parseSavedStations(value.savedStations):null;
 return {profileId:value.profileId,role:value.role,...('administration' in value&&value.administration==='managed-library-read-only'?{administration:value.administration}:{}),...('albumGridCovers' in value && value.albumGridCovers===true?{albumGridCovers:true as const}:{}),...('songDetailsMetadataVersion' in value && value.songDetailsMetadataVersion===1?{songDetailsMetadataVersion:1 as const}:{}),...(version?{audiobookFieldEditorVersion:1 as const}:{}),...(musicVersion?{musicTitleEditorVersion:1 as const}:{}),...('audiobookBookshelfVersion' in value && value.audiobookBookshelfVersion===1?{audiobookBookshelfVersion:1 as const}:{}),...(savedStations?{savedStations}:{})};
}

function parseSavedStations(value:unknown):SavedStationsCapability|null{
 if(!value||typeof value!=='object'||!('version' in value)||value.version!==1||!('seedKinds' in value)||!Array.isArray(value.seedKinds))return null;
 const seedKinds:SavedStationKind[]=[];
 for(const kind of value.seedKinds){if((kind!=='artist'&&kind!=='playlist'&&kind!=='mood')||seedKinds.includes(kind))return null;seedKinds.push(kind);}
 return seedKinds.length?{version:1,seedKinds}:null;
}

export type ColdMembersOutcome=
 |{status:'verified';session:Session}
 |{status:'denied'|'transport-failure'|'unexpected-response'|'cancelled'};

/** Only transport failures might be a real disconnect. This classifier
 * never treats them as permission and never follows an identity redirect. */
export async function probeColdMembers(signal?:AbortSignal):Promise<ColdMembersOutcome>{
 if(signal?.aborted)return {status:'cancelled'};
 let response:Response;
 try{response=await fetch('/api/session',{credentials:'same-origin',cache:'no-store',redirect:'manual',signal});}
 catch{return {status:signal?.aborted?'cancelled':'transport-failure'};}
 if(signal?.aborted)return {status:'cancelled'};
 if(response.status===401||response.status===403)return {status:'denied'};
 if(response.status!==200||response.redirected||response.type==='opaqueredirect')return {status:'unexpected-response'};
 try{
  if(!response.body)return {status:'unexpected-response'};
  const bytes=new Uint8Array(8192), reader=response.body.getReader();
  let offset=0;
  try{
   for(;;){
    const part=await reader.read();
    if(part.done)break;
    if(offset+part.value.length>bytes.length)return {status:'unexpected-response'};
    bytes.set(part.value,offset);offset+=part.value.length;
   }
  }finally{void reader.cancel().catch(()=>{});reader.releaseLock();}
  const session=parseSession(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset))));
  if(signal?.aborted)return {status:'cancelled'};
  return session?{status:'verified',session}:{status:'unexpected-response'};
 }catch{return {status:signal?.aborted?'cancelled':'unexpected-response'};}
}
