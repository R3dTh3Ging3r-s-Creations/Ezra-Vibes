export interface OfflineLease {version:1;profileId:string;deviceId:string;issuedAt:number;expiresAt:number}
const duration=30*24*60*60*1000;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function decode(input:string):Uint8Array<ArrayBuffer>{
 if(!input||!/^[A-Za-z0-9_-]+$/.test(input)||input.length%4===1)throw Error('Invalid encoding');
 const value=atob(input.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-input.length%4)%4));
 const bytes=Uint8Array.from(value,c=>c.charCodeAt(0));
 const canonical=btoa(value).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
 if(canonical!==input)throw Error('Noncanonical encoding');
 return bytes;
}
/** The caller supplies a locally trusted key, never a key from the token. */
export async function inspectOfflineLease(token:string,key:CryptoKey,profileId:string,deviceId:string,now=Date.now()):Promise<OfflineLease|'not-yet-valid'|null>{
 try{
  if(typeof token!=='string'||token.length>4096||!uuid.test(profileId)||!uuid.test(deviceId)||!Number.isSafeInteger(now)||now<0||key.type!=='public'||key.algorithm.name!=='ECDSA'||(key.algorithm as EcKeyAlgorithm).namedCurve!=='P-256'||!key.usages.includes('verify'))return null;
  const parts=token.split('.');if(parts.length!==2)return null;
  const payload=decode(parts[0]!),signature=decode(parts[1]!);if(signature.length!==64||payload.length>2048)return null;
  if(!await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},key,signature,payload))return null;
  const value:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(payload));
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const v=value as Record<string,unknown>;
  if(Object.keys(v).sort().join(',')!=='deviceId,expiresAt,issuedAt,profileId,version'||v.version!==1||typeof v.profileId!=='string'||typeof v.deviceId!=='string'||v.profileId!==profileId.toLowerCase()||v.deviceId!==deviceId.toLowerCase()||!Number.isSafeInteger(v.issuedAt)||!Number.isSafeInteger(v.expiresAt))return null;
  const issuedAt=v.issuedAt as number,expiresAt=v.expiresAt as number;
  if(issuedAt<0||expiresAt-issuedAt!==duration||now>=expiresAt)return null;
  if(now<issuedAt)return 'not-yet-valid';
  return v as unknown as OfflineLease;
 }catch{return null;}
}

export async function verifyOfflineLease(token:string,key:CryptoKey,profileId:string,deviceId:string,now=Date.now()):Promise<OfflineLease|null>{
 const result=await inspectOfflineLease(token,key,profileId,deviceId,now);
 return result==='not-yet-valid'?null:result;
}
