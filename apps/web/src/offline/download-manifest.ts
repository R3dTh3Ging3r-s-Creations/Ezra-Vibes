import {validateOfflineSelection,type OfflineSelection} from './device-store';
import {verifyOfflineLease} from './lease';
import {BrowserDeviceKey} from './device-key';

export interface DownloadManifest {domain:'ezra-offline-download';version:1;profileId:string;deviceId:string;keyFingerprint:string;issuedAt:number;expiresAt:number;selection:OfflineSelection}
function decode(value:string):Uint8Array<ArrayBuffer>{
 if(!value||!/^[A-Za-z0-9_-]+$/.test(value)||value.length%4===1)throw Error('Invalid encoding');
 const raw=atob(value.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-value.length%4)%4));
 if(btoa(raw).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')!==value)throw Error('Invalid encoding');
 return Uint8Array.from(raw,char=>char.charCodeAt(0));
}
/** Verifies an opt-in server manifest against the trusted signer, scoped lease
 * and persisted device key. Server issuance is disabled in configured apps. */
async function verifyManifest(token:string,leaseToken:string,signer:CryptoKey,deviceKey:BrowserDeviceKey,profileId:string,deviceId:string,now:number,allowExpired:boolean):Promise<DownloadManifest|null>{
 try{
  if(typeof token!=='string'||token.length>2*1024*1024||!Number.isSafeInteger(now)||!deviceKey.isBound(profileId,deviceId))return null;
  const lease=await verifyOfflineLease(leaseToken,signer,profileId,deviceId,now);if(!lease)return null;
  const parts=token.split('.');if(parts.length!==2)return null;
  const bytes=decode(parts[0]!),signature=decode(parts[1]!);if(bytes.length>1536*1024||signature.length!==64)return null;
  if(!await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},signer,signature,bytes))return null;
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes),parsed:unknown=JSON.parse(text);
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||JSON.stringify(parsed)!==text)return null;
  const value=parsed as Record<string,unknown>;
  if(Object.keys(value).sort().join(',')!=='deviceId,domain,expiresAt,issuedAt,keyFingerprint,profileId,selection,version'||value.domain!=='ezra-offline-download'||value.version!==1||value.profileId!==lease.profileId||value.deviceId!==lease.deviceId||typeof value.keyFingerprint!=='string'||value.keyFingerprint!==await deviceKey.fingerprint()||!Number.isSafeInteger(value.issuedAt)||!Number.isSafeInteger(value.expiresAt))return null;
  const issued=value.issuedAt as number,expires=value.expiresAt as number;if(issued<0||issued>now||!allowExpired&&expires<=now||expires>lease.expiresAt||expires<=issued||expires-issued>30*86400000)return null;
  const selection=validateOfflineSelection(value.selection as OfflineSelection);if(JSON.stringify(selection)!==JSON.stringify(value.selection))return null;
  return {...value,selection} as unknown as DownloadManifest;
 }catch{return null;}
}
export async function verifyDownloadManifest(token:string,leaseToken:string,signer:CryptoKey,deviceKey:BrowserDeviceKey,profileId:string,deviceId:string,now=Date.now()):Promise<DownloadManifest|null>{return verifyManifest(token,leaseToken,signer,deviceKey,profileId,deviceId,now,false);}
/** Inspection for explicit removal only. The current device lease and profile
 * remain mandatory; an expired manifest returned here cannot authorize bytes. */
export async function inspectDownloadManifestForRemoval(token:string,leaseToken:string,signer:CryptoKey,deviceKey:BrowserDeviceKey,profileId:string,deviceId:string,now=Date.now()):Promise<DownloadManifest|null>{return verifyManifest(token,leaseToken,signer,deviceKey,profileId,deviceId,now,true);}
