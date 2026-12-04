import {isAbsolute,resolve} from 'node:path';
import {isIP} from 'node:net';

/** Version of the local disclosure/configuration contract, not live terms approval. */
export const providerTermsRevision='2026-11-30-source-contract-v1';
export type ProviderPolicy=Readonly<{enabled:false}>|Readonly<{
 enabled:true;
 musicbrainz:Readonly<{userAgent:string}>;
 acoustid?:Readonly<{keyFile:string}>;
 termsRevision:typeof providerTermsRevision;
 allowFingerprint:boolean;
}>;
const invalid=()=>new Error('Invalid metadata provider configuration');
function flag(value:string|undefined){
 if(value===undefined||value==='false')return false;
 if(value==='true')return true;
 throw invalid();
}
function dnsName(value:string){
 const labels=value.split('.');
 return value.length<=253&&labels.length>=2&&labels.every(label=>/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
}
function contactSyntax(contact:string){
 if(contact.startsWith('https://')){
  // Reject repaired authority/backslash forms and malformed percent escapes.
  if(!/^https:\/\/[^/?#\\]+(?:[/?#].*)?$/.test(contact)||contact.includes('\\')||/%(?![A-Fa-f0-9]{2})/.test(contact))return false;
  try{
   const url=new URL(contact),host=url.hostname;
   const address=host.startsWith('[')&&host.endsWith(']')?host.slice(1,-1):host;
   return url.protocol==='https:'&&!url.username&&!url.password&&!!host&&
    (isIP(address)!==0||dnsName(host.endsWith('.')?host.slice(0,-1):host));
  }catch{return false;}
 }
 const email=/^([A-Za-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+\/=?^_`{|}~-]+)*)@([^@]+)$/.exec(contact);
 return !!email&&email[1].length<=64&&dnsName(email[2]);
}
function userAgentSyntax(value:string){
 if(value.length>256||/[^\x20-\x7e]/.test(value))return false;
 const match=/^[A-Za-z][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+ \(([^\s()]+)\)$/.exec(value);
 return !!match&&contactSyntax(match[1]);
}
/** Explicit opt-in only. Disabled configuration never opens a credential reference. */
export function readProviderPolicy(environment:NodeJS.ProcessEnv):ProviderPolicy{
 const enabled=flag(environment.MEDIA_METADATA_PROVIDERS_ENABLED);
 if(!enabled)return Object.freeze({enabled:false});
 const userAgent=environment.MEDIA_MUSICBRAINZ_USER_AGENT;
 const allowFingerprint=flag(environment.MEDIA_METADATA_ALLOW_FINGERPRINT);
 const keyFile=environment.MEDIA_ACOUSTID_KEY_FILE;
 // Validate bounded ASCII application/version and contact syntax locally. No DNS probe.
 if(!userAgent||!userAgentSyntax(userAgent)||
  environment.MEDIA_METADATA_PROVIDER_TERMS_REVISION!==providerTermsRevision||
  keyFile!==undefined&&(!keyFile||!isAbsolute(keyFile)||resolve(keyFile)!==keyFile||/[\u0000-\u001f\u007f]/.test(keyFile))||
  keyFile!==undefined&&!allowFingerprint)throw invalid();
 return Object.freeze({enabled:true,musicbrainz:Object.freeze({userAgent}),
  ...(keyFile?{acoustid:Object.freeze({keyFile})}:{}),termsRevision:providerTermsRevision,allowFingerprint});
}
