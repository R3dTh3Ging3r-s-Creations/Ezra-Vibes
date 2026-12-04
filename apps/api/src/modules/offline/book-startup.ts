import {createPrivateKey,type KeyObject} from 'node:crypto';
import {constants,type Stats} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {dirname,isAbsolute,resolve} from 'node:path';
import {validateVerifiedConversionSocket} from '../media/verified-conversion-secrets.js';

const same=(a:Stats,b:Stats)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mode===b.mode&&
 a.uid===b.uid&&a.nlink===b.nlink&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;
const profileId=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function offlinePilotProfile(environment:NodeJS.ProcessEnv){
 const value=environment.MEDIA_OFFLINE_AUDIOBOOK_PILOT_PROFILE_ID;
 if(value!==undefined&&value!==''&&!profileId.test(value))throw new Error('Invalid offline audiobook pilot profile');
 return value||undefined;
}

/** Never widen an existing owner rollout by dropping a profile identifier. */
export function offlineBookAudience(environment:NodeJS.ProcessEnv):'owner'|'members'|undefined{
 const audience=environment.MEDIA_OFFLINE_AUDIOBOOKS_AUDIENCE,owner=offlinePilotProfile(environment);
 if(audience===undefined)return owner?'owner':undefined;
 if(audience==='members'&&!owner)return audience;
 if(audience==='owner'&&owner)return audience;
 throw Error('Invalid offline audiobook audience');
}

const rejected=()=>new Error('Invalid protected offline audiobook signer');

export function offlineAudiobooksEnabled(environment:NodeJS.ProcessEnv):boolean{
 const flag=environment.MEDIA_OFFLINE_AUDIOBOOKS_ENABLED;
 if(flag===undefined||flag==='false')return false;
 if(flag==='true')return true;
 throw new Error('Invalid offline audiobook configuration');
}

/** Load only an API-owned, private canonical PKCS#8 DER P-256 file on Linux.
 * Path, underlying errors, and private bytes are not included in diagnostics. */
export async function readOfflineBookSigner(path:string):Promise<KeyObject>{
 if(process.platform!=='linux'||!isAbsolute(path)||resolve(path)!==path)throw rejected();
 let handle:Awaited<ReturnType<typeof open>>|undefined,canonical:Buffer|undefined;
 const bytes=Buffer.alloc(1025);
 try{
  const parent=dirname(path),parentStat=await lstat(parent),uid=process.getuid?.();
  if(!parentStat.isDirectory()||parentStat.isSymbolicLink()||await realpath(parent)!==parent||
   (parentStat.mode&0o022)!==0||![0,uid].includes(parentStat.uid))throw rejected();
  handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const before=await handle.stat();
  if(!before.isFile()||before.size<1||before.size>=bytes.length||before.nlink!==1||
   ![0o400,0o600].includes(before.mode&0o7777)||before.uid!==uid||await realpath(path)!==path)throw rejected();
  let offset=0;
  while(offset<bytes.length){
   const part=await handle.read(bytes,offset,bytes.length-offset,offset);
   if(!part.bytesRead)break;
   offset+=part.bytesRead;
  }
  if(offset!==before.size||!same(before,await handle.stat())||!same(before,await lstat(path)))throw rejected();
  const input=bytes.subarray(0,offset),key=createPrivateKey({key:input,format:'der',type:'pkcs8'});
  if(key.type!=='private'||key.asymmetricKeyType!=='ec'||key.asymmetricKeyDetails?.namedCurve!=='prime256v1')throw rejected();
  canonical=key.export({format:'der',type:'pkcs8'});
  if(!canonical.equals(input))throw rejected();
  return key;
 }catch{throw rejected();}
 finally{bytes.fill(0);canonical?.fill(0);await handle?.close().catch(()=>{});}
}

export function embeddedOfflineBookSettings(environment:NodeJS.ProcessEnv):{directory:string;socketPath:string;groupThresholdBytes?:number}|undefined{
 const flag=environment.MEDIA_OFFLINE_EMBEDDED_BOOKS_ENABLED;
 if(flag===undefined||flag==='false')return undefined;
 const directory=environment.MEDIA_OFFLINE_EMBEDDED_CACHE_DIR,socketPath=environment.MEDIA_OFFLINE_EMBEDDED_WORKER_SOCKET;
 if(flag!=='true'||!directory||!socketPath||!isAbsolute(directory)||resolve(directory)!==directory||!isAbsolute(socketPath)||resolve(socketPath)!==socketPath)
  throw Error('Invalid embedded offline audiobook configuration');
 const raw=environment.MEDIA_OFFLINE_BOOK_GROUP_THRESHOLD_BYTES;
 const groupThresholdBytes=raw===undefined?undefined:Number(raw);
 if(groupThresholdBytes!==undefined&&(!Number.isSafeInteger(groupThresholdBytes)||groupThresholdBytes<16384||groupThresholdBytes>1024**3))
  throw Error('Invalid offline audiobook group threshold');
 return {directory,socketPath,groupThresholdBytes};
}

export async function validateEmbeddedOfflineStorage(settings:{directory:string;socketPath:string}){
 const dir=await lstat(settings.directory);
 if(!dir.isDirectory()||dir.isSymbolicLink()||await realpath(settings.directory)!==settings.directory||
  dir.uid!==process.getuid?.()||(dir.mode&0o077)!==0)throw Error('Invalid embedded offline audiobook storage');
 await validateVerifiedConversionSocket(settings.socketPath);
}
