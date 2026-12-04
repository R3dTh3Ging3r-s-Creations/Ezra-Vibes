import type {UploadCheckpoint} from './resumable-upload-client.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const prefix='ezra-audio:upload-checkpoint:v1:';
function key(profileId:string){
 if(!uuid.test(profileId))throw Error('Missing upload profile');
 return prefix+profileId.toLowerCase();
}

/** One scoped, reload-only checkpoint per profile and browser tab. No file bytes. */
export function readUploadCheckpoint(profileId:string,storage:Storage):UploadCheckpoint|null{
 try{
  const raw=storage.getItem(key(profileId));
  if(!raw||raw.length>2048)return null;
  const parsed:unknown=JSON.parse(raw);
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return null;
  const row=parsed as Record<string,unknown>;
  if(Object.keys(row).sort().join(',')!=='contentHash,kind,name,profileId,requestId,sessionId,size'
   ||row.profileId!==profileId||typeof row.requestId!=='string'||!uuid.test(row.requestId)
   ||(row.sessionId!==null&&(typeof row.sessionId!=='string'||!uuid.test(row.sessionId)))
   ||(row.kind!=='track'&&row.kind!=='audiobook')||typeof row.name!=='string'||!row.name||row.name.length>255
   ||typeof row.size!=='number'||!Number.isSafeInteger(row.size)||row.size<1||row.size>2*1024*1024*1024
   ||typeof row.contentHash!=='string'||!/^[a-f0-9]{64}$/.test(row.contentHash))return null;
  return {profileId,requestId:row.requestId,sessionId:row.sessionId,kind:row.kind,name:row.name,size:row.size,contentHash:row.contentHash};
 }catch{return null;}
}
export function saveUploadCheckpoint(profileId:string,checkpoint:UploadCheckpoint,storage:Storage):void{
 if(checkpoint.profileId!==profileId)throw Error('Upload profile changed');
 storage.setItem(key(profileId),JSON.stringify(checkpoint));
}
export function clearUploadCheckpoint(profileId:string,storage:Storage):void{
 storage.removeItem(key(profileId));
}
