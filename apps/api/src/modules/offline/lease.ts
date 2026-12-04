import {sign, type KeyObject} from 'node:crypto';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const offlineLeaseDurationMs=30*24*60*60*1000;
/** Signing primitive only. A future route must authenticate Members, verify
 * a device proof and obtain its private key from approved server config. */
export function issueOfflineLease(key:KeyObject, input:{profileId:string;deviceId:string;issuedAt:number}):string{
 if(key.type!=='private'||key.asymmetricKeyType!=='ec'||key.asymmetricKeyDetails?.namedCurve!=='prime256v1')throw Error('Invalid signing key');
 if(!uuid.test(input.profileId)||!uuid.test(input.deviceId)||!Number.isSafeInteger(input.issuedAt)||input.issuedAt<0||!Number.isSafeInteger(input.issuedAt+offlineLeaseDurationMs))throw Error('Invalid lease input');
 const payload=Buffer.from(JSON.stringify({version:1,profileId:input.profileId.toLowerCase(),deviceId:input.deviceId.toLowerCase(),issuedAt:input.issuedAt,expiresAt:input.issuedAt+offlineLeaseDurationMs}));
 const signature=sign('sha256',payload,{key,dsaEncoding:'ieee-p1363'});
 return `${payload.toString('base64url')}.${signature.toString('base64url')}`;
}
