import {openOfflineDatabase} from './database';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fingerprintPattern=/^[a-f0-9]{64}$/;
type StoredKey={id:string;profileId:string;deviceId:string;keyVersion:string;fingerprint:string;privateKey:CryptoKey;publicKey:CryptoKey};
const request=<T>(value:IDBRequest<T>)=>new Promise<T>((resolve,reject)=>{value.onsuccess=()=>resolve(value.result);value.onerror=()=>reject(value.error);});
const complete=(tx:IDBTransaction)=>new Promise<void>((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error??new Error('Device key transaction aborted'));});
const toHex=(bytes:ArrayBuffer)=>Array.from(new Uint8Array(bytes),value=>value.toString(16).padStart(2,'0')).join('');
const base64url=(value:ArrayBuffer)=>btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
function checkKey(key:CryptoKey,type:KeyType,usage:KeyUsage){return key instanceof CryptoKey&&key.type===type&&key.algorithm.name==='ECDSA'&&(key.algorithm as EcKeyAlgorithm).namedCurve==='P-256'&&key.usages.length===1&&key.usages[0]===usage&&(type!=='private'||!key.extractable);}
function identity(profileId:string,deviceId:string){if(!uuid.test(profileId)||!uuid.test(deviceId))throw Error('Invalid device identity');return [profileId.toLowerCase(),deviceId.toLowerCase()] as const;}
/** Experimental only: keys protect the online proof, not storage against a
 * device owner or scripts running in this origin. No route/UI is wired here. */
export class BrowserDeviceKey {
 private binding:readonly [string,string]|null=null;private keyVersion:string|null=null;private persisting=false;
 private constructor(private readonly privateKey:CryptoKey,private readonly publicKey:CryptoKey){}
 static async generate():Promise<BrowserDeviceKey>{
  const pair=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify']);return new BrowserDeviceKey(pair.privateKey,pair.publicKey);
 }
 async publicKeyBytes():Promise<ArrayBuffer>{return crypto.subtle.exportKey('spki',this.publicKey);}
 async fingerprint():Promise<string>{return toHex(await crypto.subtle.digest('SHA-256',await this.publicKeyBytes()));}
 isBound(profileId:string,deviceId:string):boolean{const [profile,device]=identity(profileId,deviceId);return !!this.binding&&this.binding[0]===profile&&this.binding[1]===device;}
 version():string|null{return this.keyVersion;}
 async proveChallenge(message:string,profileId:string,deviceId:string,now=Date.now()):Promise<string>{
  return this.prove(message,profileId,deviceId,now);
 }
 async proveManifestChallenge(message:string,profileId:string,deviceId:string,selectionId:string,now=Date.now()):Promise<string>{
  if(!uuid.test(selectionId))throw Error('Invalid device challenge');return this.prove(message,profileId,deviceId,now,selectionId.toLowerCase());
 }
 async proveRangeChallenge(message:string,profileId:string,deviceId:string,selectionId:string,manifestHash:string,index:number,now=Date.now(),maxIndex:127|511=127):Promise<string>{
  if(!uuid.test(selectionId)||!/^[a-f0-9]{64}$/.test(manifestHash)||!Number.isSafeInteger(index)||index<0||(maxIndex!==127&&maxIndex!==511)||index>maxIndex||!this.isBound(profileId,deviceId))throw Error('Invalid device challenge');return this.prove(message,profileId,deviceId,now,selectionId.toLowerCase(),{manifestHash,index});
 }
 private async prove(message:string,profileId:string,deviceId:string,now:number,selectionId?:string,range?:{manifestHash:string;index:number}):Promise<string>{
  const [profile,device]=identity(profileId,deviceId);if(typeof message!=='string'||message.length>1024||!Number.isSafeInteger(now)||now<0)throw Error('Invalid device challenge');
  if(this.binding&&(this.binding[0]!==profile||this.binding[1]!==device))throw Error('Invalid device challenge');
  let value:unknown;try{value=JSON.parse(message);}catch{throw Error('Invalid device challenge');}
  if(!Array.isArray(value)||value.length!==(range?11:selectionId?9:8)||JSON.stringify(value)!==message||value[0]!=='ezra-offline-device-proof'||value[1]!==1||(range?value[2]!=='range'||value[8]!==selectionId||value[9]!==range.manifestHash||value[10]!==range.index:selectionId?value[2]!=='manifest'||value[8]!==selectionId:value[2]!=='enroll'&&value[2]!=='renew')||value[3]!==profile||value[4]!==device||typeof value[5]!=='string'||!fingerprintPattern.test(value[5])||value[5]!==await this.fingerprint()||typeof value[6]!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(value[6])||!Number.isSafeInteger(value[7])||value[7]<=now||value[7]>now+5*60*1000)throw Error('Invalid device challenge');
  const signature=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},this.privateKey,new TextEncoder().encode(message));return base64url(signature);
 }
 async persist(profileId:string,deviceId:string):Promise<void>{
  const [profile,device]=identity(profileId,deviceId);if(this.binding||this.persisting)throw Error('Device key is already assigned');this.persisting=true;
  try{const fingerprint=await this.fingerprint(),keyVersion=crypto.randomUUID(),db=await openOfflineDatabase();try{const tx=db.transaction('keys','readwrite'),done=complete(tx);tx.objectStore('keys').add({id:JSON.stringify([profile,device]),profileId:profile,deviceId:device,keyVersion,fingerprint,privateKey:this.privateKey,publicKey:this.publicKey} satisfies StoredKey);await done;this.binding=[profile,device];this.keyVersion=keyVersion;}finally{db.close();}}finally{this.persisting=false;}
 }
 static async load(profileId:string,deviceId:string):Promise<BrowserDeviceKey|null>{
  const [profile,device]=identity(profileId,deviceId),db=await openOfflineDatabase();
  try{
   const tx=db.transaction('keys','readonly'),done=complete(tx),value=await request(tx.objectStore('keys').get(JSON.stringify([profile,device]))) as StoredKey|undefined;await done;
   if(!value||value.id!==JSON.stringify([profile,device])||value.profileId!==profile||value.deviceId!==device||!uuid.test(value.keyVersion)||!fingerprintPattern.test(value.fingerprint)||!checkKey(value.privateKey,'private','sign')||!checkKey(value.publicKey,'public','verify'))return null;
   const nonce=crypto.getRandomValues(new Uint8Array(32)),signature=await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},value.privateKey,nonce);
   if(!await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'},value.publicKey,signature,nonce))return null;
   const key=new BrowserDeviceKey(value.privateKey,value.publicKey);if(await key.fingerprint()!==value.fingerprint)return null;key.binding=[profile,device];key.keyVersion=value.keyVersion;return key;
  }catch{return null;}finally{db.close();}
 }
}
