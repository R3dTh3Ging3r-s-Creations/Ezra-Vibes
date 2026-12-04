import {offlineGroupId,type OfflineGroupBinding} from './book-download-groups.js';
import {createHash,createPublicKey,randomBytes,randomUUID,sign,verify,type KeyObject} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {issueOfflineLease,offlineLeaseDurationMs} from './lease.js';

// Internal primitive only. Its caller must authorize current Members access,
// enforce origin/CSRF and profile fencing, and protect the signing key.
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const challengeLifetime=5*60*1000,deviceLimit=100;
type Device={id:string;owner_profile_id:string;public_key:Buffer;key_fingerprint:string;status:'pending'|'active'|'revoked'};
type Challenge={action:'enroll'|'renew'|'manifest'|'range';nonce:Buffer;expires_at_ms:string;selection_id?:string|null;manifest_hash?:string|null;chunk_index?:number|null};
export type OfflineTrackSelection={id:string;kind:'track';parts:[{id:string;chunks:Array<{size:number;sha256:string}>}]};
type OfflineManifestPart={id:string;chunks:readonly {size:number;sha256:string}[]};
type OfflineBookSelection={id:string;kind:'book';parts:OfflineManifestPart[];group?:OfflineGroupBinding};

export class OfflineDeviceError extends Error{constructor(){super('Offline device unavailable');}}
export class OfflineDeviceRateLimited extends Error{constructor(){super('Offline device requests are temporarily limited');}}
function fail():never{throw new OfflineDeviceError();}
function validId(id:string){if(typeof id!=='string'||!uuid.test(id))fail();return id.toLowerCase();}
function publicKey(der:Buffer):KeyObject{
 try{if(!Buffer.isBuffer(der)||der.length!==91)fail();const value=createPublicKey({key:der,format:'der',type:'spki'});
  if(value.asymmetricKeyType!=='ec'||value.asymmetricKeyDetails?.namedCurve!=='prime256v1'||!der.equals(value.export({format:'der',type:'spki'})))fail();return value;
 }catch{return fail();}
}
function message(device:Device,challenge:Challenge):string{
 return JSON.stringify(['ezra-offline-device-proof',1,challenge.action,device.owner_profile_id,device.id,device.key_fingerprint,challenge.nonce.toString('base64url'),Number(challenge.expires_at_ms),...(challenge.action==='manifest'||challenge.action==='range'?[challenge.selection_id]:[]),...(challenge.action==='range'?[challenge.manifest_hash,challenge.chunk_index]:[])]);
}
function leaseExpiry(token:string,key:KeyObject,owner:string,device:string,now:number):number{
 try{if(typeof token!=='string'||token.length>4096)fail();const parts=token.split('.');if(parts.length!==2||!parts.every(part=>/^[A-Za-z0-9_-]+$/.test(part)))fail();
  const payload=Buffer.from(parts[0]!,'base64url'),signature=Buffer.from(parts[1]!,'base64url');if(payload.toString('base64url')!==parts[0]||signature.toString('base64url')!==parts[1]||signature.length!==64||payload.length>2048||!verify('sha256',payload,{key:createPublicKey(key),dsaEncoding:'ieee-p1363'},signature))fail();
  const value=JSON.parse(payload.toString('utf8')) as Record<string,unknown>;
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!=='deviceId,expiresAt,issuedAt,profileId,version'||value.version!==1||value.profileId!==owner||value.deviceId!==device||!Number.isSafeInteger(value.issuedAt)||!Number.isSafeInteger(value.expiresAt))fail();
  const issued=value.issuedAt as number,expires=value.expiresAt as number;if(issued<0||now<issued||now>=expires||expires-issued!==offlineLeaseDurationMs)fail();return expires;
 }catch{return fail();}
}
function selectionValid(value:OfflineTrackSelection,id:string){
 if(!value||Object.keys(value).sort().join(',')!=='id,kind,parts'||value.id!==id||value.kind!=='track'||!Array.isArray(value.parts)||value.parts.length!==1||Object.keys(value.parts[0]??{}).sort().join(',')!=='chunks,id'||value.parts[0]?.id!==id||!Array.isArray(value.parts[0]?.chunks)||value.parts[0].chunks.length<1||value.parts[0].chunks.length>128)fail();
 for(const [index,chunk] of value.parts[0].chunks.entries())if(!chunk||Object.keys(chunk).sort().join(',')!=='sha256,size'||!Number.isSafeInteger(chunk.size)||chunk.size<1||chunk.size>4*1024*1024||(index<value.parts[0].chunks.length-1&&chunk.size!==4*1024*1024)||typeof chunk.sha256!=='string'||!/^[a-f0-9]{64}$/.test(chunk.sha256))fail();
}
/** Prepare a canonical whole-book payload from trusted catalog order and
 * verified immutable-source chunk descriptors. Do not accept request data. */
function completeBook(id:string,orderedPartIds:readonly string[],verifiedParts:readonly OfflineManifestPart[]):OfflineBookSelection{
 const chunkSize=4*1024*1024;
 if(!Array.isArray(orderedPartIds)||orderedPartIds.length<1||orderedPartIds.length>1000||!Array.isArray(verifiedParts)||verifiedParts.length!==orderedPartIds.length)fail();
 const byId=new Map<string,OfflineManifestPart>();let count=0,total=0;
 for(const part of verifiedParts){
  if(!part||Object.keys(part).sort().join(',')!=='chunks,id'||!Array.isArray(part.chunks)||part.chunks.length<1||part.chunks.length>512)fail();
  const partId=validId(part.id);if(byId.has(partId))fail();
  const suppliedChunks:OfflineManifestPart['chunks']=part.chunks; const chunks=suppliedChunks.map((chunk,index)=>{
   if(!chunk||Object.keys(chunk).sort().join(',')!=='sha256,size'||!Number.isSafeInteger(chunk.size)||chunk.size<1||chunk.size>chunkSize||(index<part.chunks.length-1&&chunk.size!==chunkSize)||typeof chunk.sha256!=='string'||!/^[a-f0-9]{64}$/.test(chunk.sha256))fail();
   if(++count>10_000||(total+=chunk.size)>10*1024*1024*1024)fail();
   return {size:chunk.size,sha256:chunk.sha256};
  });
  if(Object.keys(chunks).length!==chunks.length)fail();
  byId.set(partId,{id:partId,chunks});
 }
 const parts:OfflineManifestPart[]=[];
 for(const expected of orderedPartIds){
  const partId=validId(expected),part=byId.get(partId)??fail();parts.push(part);byId.delete(partId);
 }
 return {id,kind:'book',parts};
}
function withGroup(selection:OfflineBookSelection,group:OfflineGroupBinding):OfflineBookSelection{
 if(!group||Object.keys(group).sort().join(',')!=='bookId,index,revision,total')fail();
 const {bookId,revision,index,total}=group;
 if(validId(bookId)!==bookId||bookId===selection.id||!/^[a-f0-9]{64}$/.test(revision)||
  !Number.isInteger(index)||!Number.isInteger(total)||index<0||total<1||total>256||index>=total||
  offlineGroupId(bookId,revision,index)!==selection.id)fail();
 return {...selection,group:{bookId,revision,index,total}};
}
function verifiedRangeManifest<T>(token:string,key:KeyObject,owner:string,device:Device,leaseExpires:number,now:number,parseSelection:(value:unknown)=>T):{selection:T;expiresAt:number}{
 try{
  if(typeof token!=='string'||token.length>65536)fail();const parts=token.split('.');if(parts.length!==2||!parts.every(part=>/^[A-Za-z0-9_-]+$/.test(part)))fail();
  const payload=Buffer.from(parts[0]!,'base64url'),signature=Buffer.from(parts[1]!,'base64url');if(payload.length>49152||payload.toString('base64url')!==parts[0]||signature.length!==64||signature.toString('base64url')!==parts[1]||!verify('sha256',payload,{key:createPublicKey(key),dsaEncoding:'ieee-p1363'},signature))fail();
  const text=new TextDecoder('utf-8',{fatal:true}).decode(payload),value=JSON.parse(text) as Record<string,unknown>;
  if(!value||typeof value!=='object'||Array.isArray(value)||JSON.stringify(value)!==text||Object.keys(value).sort().join(',')!=='deviceId,domain,expiresAt,issuedAt,keyFingerprint,profileId,selection,version'||value.domain!=='ezra-offline-download'||value.version!==1||value.profileId!==owner||value.deviceId!==device.id||value.keyFingerprint!==device.key_fingerprint||!Number.isSafeInteger(value.issuedAt)||!Number.isSafeInteger(value.expiresAt))fail();
  const issued=value.issuedAt as number,expires=value.expiresAt as number;if(issued<0||issued>now||expires<=now||expires<=issued||expires>leaseExpires||expires-issued>offlineLeaseDurationMs)fail();
  return {selection:parseSelection(value.selection),expiresAt:expires};
 }catch{return fail();}
}
export class OfflineDevices {
 constructor(private readonly db:Pool,private readonly signingKey:KeyObject){}
 verifierPublicKey():string{
  return createPublicKey(this.signingKey).export({format:'der',type:'spki'}).toString('base64url');
 }
 // Separate committed admission: malformed proofs and failed transactions must
 // still consume a slot, and separate API processes share the same limit.
 async admitRequest(ownerId:string):Promise<void>{
  const owner=validId(ownerId),result=await this.db.query(`WITH moment AS (SELECT clock_timestamp() AS now)
   INSERT INTO offline_device_request_limits(owner_profile_id,window_started,request_count)
   SELECT $1,now,1 FROM moment ON CONFLICT(owner_profile_id) DO UPDATE SET
    window_started=CASE WHEN offline_device_request_limits.window_started<=(SELECT now FROM moment)-interval '1 minute' THEN (SELECT now FROM moment) ELSE offline_device_request_limits.window_started END,
    request_count=CASE WHEN offline_device_request_limits.window_started<=(SELECT now FROM moment)-interval '1 minute' THEN 1 ELSE offline_device_request_limits.request_count+1 END
   WHERE offline_device_request_limits.window_started<=(SELECT now FROM moment)-interval '1 minute' OR offline_device_request_limits.request_count<30 RETURNING owner_profile_id`,[owner]);
  if(!result.rowCount)throw new OfflineDeviceRateLimited();
 }
 /** Group byte transfer has its own budget, so it cannot starve device or
  * manifest requests. Each admitted request is still subject to signed proof,
  * per-range byte caps and the global concurrent reader limit. */
 async admitGroupedRangeRequest(ownerId:string):Promise<void>{
  const owner=validId(ownerId),result=await this.db.query(`WITH moment AS (SELECT clock_timestamp() AS now)
   INSERT INTO offline_group_range_request_limits(owner_profile_id,window_started,request_count)
   SELECT $1,now,1 FROM moment ON CONFLICT(owner_profile_id) DO UPDATE SET
    window_started=CASE WHEN offline_group_range_request_limits.window_started<=(SELECT now FROM moment)-interval '1 minute' THEN (SELECT now FROM moment) ELSE offline_group_range_request_limits.window_started END,
    request_count=CASE WHEN offline_group_range_request_limits.window_started<=(SELECT now FROM moment)-interval '1 minute' THEN 1 ELSE offline_group_range_request_limits.request_count+1 END
   WHERE offline_group_range_request_limits.window_started<=(SELECT now FROM moment)-interval '1 minute'
     OR offline_group_range_request_limits.request_count<120 RETURNING owner_profile_id`,[owner]);
  if(!result.rowCount)throw new OfflineDeviceRateLimited();
 }
 private async transaction<T>(work:(client:PoolClient)=>Promise<T>):Promise<T>{
  const client=await this.db.connect();let broken:Error|undefined;const onError=(error:Error)=>{broken??=error;};client.on('error',onError);
  try{await client.query('BEGIN');const value=await work(client);if(broken)throw broken;await client.query('COMMIT');return value;}
  catch(error){await client.query('ROLLBACK').catch(()=>{broken??=new Error('Database unavailable');});throw error;}
  finally{client.release(broken);client.off('error',onError);}
 }
 private async now(client:PoolClient):Promise<number>{const value=await client.query<{now:string}>('SELECT floor(extract(epoch from clock_timestamp())*1000)::bigint::text AS now');const n=Number(value.rows[0]?.now);if(!Number.isSafeInteger(n)||n<0)fail();return n;}
 private async challenge(client:PoolClient,device:Device,action:'enroll'|'renew'|'manifest'|'range',selectionId:string|null=null,manifestHash:string|null=null,chunkIndex:number|null=null){
  const expires=await this.now(client)+challengeLifetime,nonce=randomBytes(32);
  await client.query('INSERT INTO offline_device_challenges(device_id,action,nonce,expires_at_ms,selection_id,manifest_hash,chunk_index) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(device_id) DO UPDATE SET action=EXCLUDED.action,nonce=EXCLUDED.nonce,expires_at_ms=EXCLUDED.expires_at_ms,selection_id=EXCLUDED.selection_id,manifest_hash=EXCLUDED.manifest_hash,chunk_index=EXCLUDED.chunk_index',[device.id,action,nonce,expires,selectionId,manifestHash,chunkIndex]);
  return {deviceId:device.id,message:message(device,{action,nonce,expires_at_ms:String(expires),selection_id:selectionId,manifest_hash:manifestHash,chunk_index:chunkIndex})};
 }
 async beginEnrollment(ownerId:string,der:Buffer){
  const owner=validId(ownerId),key=publicKey(der),encoded=key.export({format:'der',type:'spki'}),fingerprint=createHash('sha256').update(encoded).digest('hex');
  return this.transaction(async client=>{
   const ownerRow=await client.query('SELECT id FROM profiles WHERE id=$1 FOR UPDATE',[owner]);if(!ownerRow.rowCount)fail();
   const now=await this.now(client);
   // An expired pending proof cannot be completed; revoked registrations stay
   // until their last issued lease has reached its server-side expiry.
   await client.query(`DELETE FROM offline_devices d WHERE d.owner_profile_id=$1 AND
    ((d.status='revoked' AND d.last_lease_expires_at_ms<=$2) OR
     (d.status='pending' AND NOT EXISTS (SELECT 1 FROM offline_device_challenges c WHERE c.device_id=d.id AND c.expires_at_ms>$2)))`,[owner,now]);
   const count=await client.query<{count:number}>('SELECT count(*)::int AS count FROM offline_devices WHERE owner_profile_id=$1',[owner]);if(count.rows[0]!.count>=deviceLimit)fail();
   const device:Device={id:randomUUID(),owner_profile_id:owner,public_key:encoded,key_fingerprint:fingerprint,status:'pending'};
   await client.query('INSERT INTO offline_devices(id,owner_profile_id,public_key,key_fingerprint,status) VALUES($1,$2,$3,$4,$5)',[device.id,owner,encoded,fingerprint,device.status]);
   return this.challenge(client,device,'enroll');
  });
 }
 private async locked(client:PoolClient,owner:string,id:string):Promise<Device>{
  const result=await client.query<Device>('SELECT id,owner_profile_id,public_key,key_fingerprint,status FROM offline_devices WHERE id=$1 AND owner_profile_id=$2 FOR UPDATE',[id,owner]);return result.rows[0]??fail();
 }
 async beginRenewal(ownerId:string,deviceId:string){
  const owner=validId(ownerId),id=validId(deviceId);return this.transaction(async client=>{const device=await this.locked(client,owner,id);if(device.status!=='active')fail();return this.challenge(client,device,'renew');});
 }
 async requireActivePreparationDevice(ownerId:string,deviceId:string):Promise<void>{
  const {rows}=await this.db.query<{status:string}>('SELECT status FROM offline_devices WHERE owner_profile_id=$1 AND id=$2',[validId(ownerId),validId(deviceId)]);
  if(rows[0]?.status!=='active')fail();
 }
 async beginManifest(ownerId:string,deviceId:string,selectionId:string){
  const owner=validId(ownerId),id=validId(deviceId),selection=validId(selectionId);return this.transaction(async client=>{const device=await this.locked(client,owner,id);if(device.status!=='active')fail();return this.challenge(client,device,'manifest',selection);});
 }
 async beginRange(ownerId:string,deviceId:string,selectionId:string,manifestHash:string,index:number){
  const owner=validId(ownerId),id=validId(deviceId),selection=validId(selectionId);if(typeof manifestHash!=='string'||!/^[a-f0-9]{64}$/.test(manifestHash)||!Number.isSafeInteger(index)||index<0||index>511)fail();
  return this.transaction(async client=>{const device=await this.locked(client,owner,id);if(device.status!=='active')fail();return this.challenge(client,device,'range',selection,manifestHash,index);});
 }
 private async verifyManifestProof(client:PoolClient,owner:string,id:string,selection:string,signature:Buffer,leaseToken:string,lock:boolean){
  if(!Buffer.isBuffer(signature)||signature.length!==64)fail();
  const device=lock?await this.locked(client,owner,id):(await client.query<Device>('SELECT id,owner_profile_id,public_key,key_fingerprint,status FROM offline_devices WHERE id=$1 AND owner_profile_id=$2',[id,owner])).rows[0]??fail();
  const challenge=(await client.query<Challenge>(`SELECT action,nonce,expires_at_ms::text,selection_id FROM offline_device_challenges WHERE device_id=$1${lock?' FOR UPDATE':''}`,[id])).rows[0],now=await this.now(client);
  if(device.status!=='active'||!challenge||challenge.action!=='manifest'||challenge.selection_id!==selection||!Number.isSafeInteger(Number(challenge.expires_at_ms))||Number(challenge.expires_at_ms)<=now||Number(challenge.expires_at_ms)>now+challengeLifetime||!verify('sha256',Buffer.from(message(device,challenge)),{key:publicKey(device.public_key),dsaEncoding:'ieee-p1363'},signature))fail();
  return {device,now,expires:leaseExpiry(leaseToken,this.signingKey,owner,id,now)};
 }
 async preflightManifest(ownerId:string,deviceId:string,selectionId:string,signature:Buffer,leaseToken:string):Promise<void>{
  const owner=validId(ownerId),id=validId(deviceId),selection=validId(selectionId);await this.transaction(async client=>{await this.verifyManifestProof(client,owner,id,selection,signature,leaseToken,false);});
 }
 /** Single-use possession proof plus signed manifest for one online chunk.
  * Caller must separately fence current Members identity and origin. */
 async consumeRangeProof(ownerId:string,deviceId:string,selectionId:string,index:number,signature:Buffer,leaseToken:string,manifest:string){
  const selection=validId(selectionId);
  return this.consumeBoundRange(ownerId,deviceId,selection,index,signature,leaseToken,manifest,value=>{
   const track=value as OfflineTrackSelection;selectionValid(track,selection);return track;
  });
 }
 /** The one-use range proof is scoped to the part ID and exact signed book manifest hash. */
 async consumeBookPartRangeProof(ownerId:string,deviceId:string,bookId:string,partId:string,index:number,signature:Buffer,leaseToken:string,manifest:string,groupId?:string){
  const book=validId(bookId),part=validId(partId);
  return this.consumeBoundRange(ownerId,deviceId,part,index,signature,leaseToken,manifest,value=>{
   const selection=value as OfflineBookSelection;
   if(!selection||selection.kind!=='book'||selection.id!==(groupId??book)||!Array.isArray(selection.parts)||selection.parts.length>1000)fail();
   let checked=completeBook(groupId??book,selection.parts.map(entry=>entry?.id??''),selection.parts);
   if(groupId){
    if(selection.group?.bookId!==book)fail();
    checked=withGroup(checked,selection.group);
   }else if(selection.group!==undefined)fail();
   if(JSON.stringify(checked)!==JSON.stringify(selection))fail();
   return checked.parts.find(entry=>entry.id===part)??fail();
  });
 }
 private consumeBoundRange<T>(ownerId:string,deviceId:string,selection:string,index:number,signature:Buffer,leaseToken:string,manifest:string,parseSelection:(value:unknown)=>T){
  const owner=validId(ownerId),id=validId(deviceId);if(!Buffer.isBuffer(signature)||signature.length!==64||typeof manifest!=='string'||manifest.length>65536||!Number.isSafeInteger(index)||index<0||index>511)fail();const proof=Buffer.from(signature),manifestHash=createHash('sha256').update(manifest,'utf8').digest('hex');return this.transaction(async client=>{
   const device=await this.locked(client,owner,id),challenge=(await client.query<Challenge>('SELECT action,nonce,expires_at_ms::text,selection_id,manifest_hash,chunk_index FROM offline_device_challenges WHERE device_id=$1 FOR UPDATE',[id])).rows[0],now=await this.now(client);
   if(device.status!=='active'||!challenge||challenge.action!=='range'||challenge.selection_id!==selection||challenge.manifest_hash!==manifestHash||challenge.chunk_index!==index||!Number.isSafeInteger(Number(challenge.expires_at_ms))||Number(challenge.expires_at_ms)<=now||Number(challenge.expires_at_ms)>now+challengeLifetime||!verify('sha256',Buffer.from(message(device,challenge)),{key:publicKey(device.public_key),dsaEncoding:'ieee-p1363'},proof))fail();
   const expires=leaseExpiry(leaseToken,this.signingKey,owner,id,now),verified=verifiedRangeManifest(manifest,this.signingKey,owner,device,expires,now,parseSelection);
   await client.query('DELETE FROM offline_device_challenges WHERE device_id=$1',[id]);return {...verified,fingerprint:device.key_fingerprint};
  });
 }
 /** Rechecks revocation and expiry after the snapshot is read. External
  * Members grants cannot be made atomic with this database transaction. */
 async recheckRangeDevice(ownerId:string,deviceId:string,fingerprint:string,leaseToken:string,manifestExpires:number):Promise<void>{
  const owner=validId(ownerId),id=validId(deviceId);await this.transaction(async client=>{const device=await this.locked(client,owner,id),now=await this.now(client),lease=leaseExpiry(leaseToken,this.signingKey,owner,id,now);if(device.status!=='active'||device.key_fingerprint!==fingerprint||!Number.isSafeInteger(manifestExpires)||manifestExpires<=now||manifestExpires>lease)fail();});
 }
 async issueManifest(ownerId:string,deviceId:string,selection:OfflineTrackSelection,signature:Buffer,leaseToken:string):Promise<string>{
  const owner=validId(ownerId),id=validId(deviceId),selectionId=validId(selection?.id);selectionValid(selection,selectionId);
  const snapshot=JSON.parse(JSON.stringify(selection)) as OfflineTrackSelection;selectionValid(snapshot,selectionId);
  return this.signManifest(owner,id,snapshot,signature,leaseToken);
 }
 /** Not registered with any app route. Callers must use verified complete
  * media parts and independently recheck the current Members grant. */
 async issueBookManifest(ownerId:string,deviceId:string,bookId:string,orderedPartIds:readonly string[],verifiedParts:readonly OfflineManifestPart[],signature:Buffer,leaseToken:string):Promise<string>{
  const owner=validId(ownerId),id=validId(deviceId),snapshot=completeBook(validId(bookId),orderedPartIds,verifiedParts);
  return this.signManifest(owner,id,snapshot,signature,leaseToken);
 }
 async issueBookGroupManifest(ownerId:string,deviceId:string,groupId:string,group:OfflineGroupBinding,parts:readonly OfflineManifestPart[],signature:Buffer,leaseToken:string):Promise<string>{
  const snapshot=withGroup(completeBook(validId(groupId),parts.map(part=>part.id),parts),group);
  return this.signManifest(validId(ownerId),validId(deviceId),snapshot,signature,leaseToken);
 }
 private signManifest(owner:string,id:string,snapshot:OfflineTrackSelection|OfflineBookSelection,signature:Buffer,leaseToken:string):Promise<string>{
  const proof=Buffer.from(signature);
  return this.transaction(async client=>{
   const {device,now,expires}=await this.verifyManifestProof(client,owner,id,snapshot.id,proof,leaseToken,true);
   const payload=Buffer.from(JSON.stringify({domain:'ezra-offline-download',version:1,profileId:owner,deviceId:id,keyFingerprint:device.key_fingerprint,issuedAt:now,expiresAt:expires,selection:snapshot}));
   if(payload.length>1536*1024)fail();const signatureOut=sign('sha256',payload,{key:this.signingKey,dsaEncoding:'ieee-p1363'});
   await client.query('DELETE FROM offline_device_challenges WHERE device_id=$1',[id]);return `${payload.toString('base64url')}.${signatureOut.toString('base64url')}`;
  });
 }
 async complete(ownerId:string,deviceId:string,signature:Buffer):Promise<string>{
  const owner=validId(ownerId),id=validId(deviceId);if(!Buffer.isBuffer(signature)||signature.length!==64)fail();
  return this.transaction(async client=>{
   const device=await this.locked(client,owner,id),result=await client.query<Challenge>('SELECT action,nonce,expires_at_ms::text,selection_id FROM offline_device_challenges WHERE device_id=$1 FOR UPDATE',[id]),challenge=result.rows[0];
   if(!challenge||(device.status==='pending'&&challenge.action!=='enroll')||(device.status==='active'&&challenge.action!=='renew')||device.status==='revoked')fail();
   const now=await this.now(client),expiry=Number(challenge.expires_at_ms);if(!Number.isSafeInteger(expiry)||now>=expiry||expiry>now+challengeLifetime)fail();
   if(!verify('sha256',Buffer.from(message(device,challenge)),{key:publicKey(device.public_key),dsaEncoding:'ieee-p1363'},signature))fail();
   await client.query('DELETE FROM offline_device_challenges WHERE device_id=$1',[id]);
   await client.query("UPDATE offline_devices SET status='active',last_lease_expires_at_ms=GREATEST(last_lease_expires_at_ms,$2) WHERE id=$1",[id,now+offlineLeaseDurationMs]);
   return issueOfflineLease(this.signingKey,{profileId:owner,deviceId:id,issuedAt:now});
  });
 }
 async revoke(ownerId:string,deviceId:string):Promise<void>{
  const owner=validId(ownerId),id=validId(deviceId);await this.transaction(async client=>{await this.locked(client,owner,id);await client.query("UPDATE offline_devices SET status='revoked',revoked_at=COALESCE(revoked_at,clock_timestamp()) WHERE id=$1",[id]);await client.query('DELETE FROM offline_device_challenges WHERE device_id=$1',[id]);});
 }
}
