import {readFileSync} from 'node:fs';
import type {MetadataReader} from './metadata-reader.js';
import {createBoundedMetadataReader,readMetadata,MetadataReadError} from './metadata-reader.js';
import {currentAudiobookCreditsScanPolicy,currentScanCachePolicy,currentReusableScanCachePolicy,deriveScanCachePolicy} from './scan-cache-runtime.js';

export type ScanMetadataProfileId='legacy-v1'|'recording-ids-v1'|'reuse16-recording-ids-v1';
export type ScanMetadataProfile=Readonly<{id:ScanMetadataProfileId;collectCredits:boolean;plainPolicy:string;creditsPolicy:string}>;
export type ScanMetadataRuntime={readonly reader:MetadataReader;close:()=>Promise<void>};
const admitted=new WeakSet<ScanMetadataProfile>();
const ids=['legacy-v1','recording-ids-v1','reuse16-recording-ids-v1'] as const;
const invalid=()=>new Error('Invalid scan metadata profile');
const versioned=new URL('./metadata-profiles/recording-ids-v1/',import.meta.url);
function creditsPolicy(reuse:boolean){
 const pieces=[reuse?'audiobook-credits-metadata-reuse-worker.mjs':'audiobook-credits-metadata-worker.mjs','audiobook-native-credits.mjs'].map(name=>{
  const bytes=readFileSync(new URL(name,versioned)),size=Buffer.alloc(4);size.writeUInt32BE(bytes.length);return Buffer.concat([size,bytes]);
 });
 return deriveScanCachePolicy(Buffer.concat(pieces),readFileSync(new URL('../../../../../pnpm-lock.yaml',import.meta.url)),reuse?'audiobook-ids-reuse16-v1':'audiobook-recording-ids-v1');
}
export function resolveScanMetadataProfile(environment:NodeJS.ProcessEnv):ScanMetadataProfile{
 const id=environment.MEDIA_SCAN_METADATA_PROFILE??'legacy-v1',setting=environment.MEDIA_AUDIOBOOK_EMBEDDED_CREDITS_SCAN;
 if(!ids.includes(id as ScanMetadataProfileId)||(setting!==undefined&&setting!=='true'&&setting!=='false')||id!=='legacy-v1'&&setting!=='true')throw invalid();
 const profile=Object.freeze({id:id as ScanMetadataProfileId,collectCredits:setting==='true',plainPolicy:id==='reuse16-recording-ids-v1'?currentReusableScanCachePolicy():currentScanCachePolicy(),creditsPolicy:id==='legacy-v1'?currentAudiobookCreditsScanPolicy():creditsPolicy(id==='reuse16-recording-ids-v1')});
 admitted.add(profile);return profile;
}
export function assertScanMetadataProfile(profile:ScanMetadataProfile):void{if(!admitted.has(profile))throw invalid();}
export function knownScanParserPolicies(kind:'track'|'audiobook'):readonly string[]{
 const profiles=ids.map(id=>resolveScanMetadataProfile({MEDIA_SCAN_METADATA_PROFILE:id,MEDIA_AUDIOBOOK_EMBEDDED_CREDITS_SCAN:'true'}));
 return [...new Set(['metadata-v1',...profiles.map(p=>p.plainPolicy),...(kind==='audiobook'?profiles.map(p=>p.creditsPolicy):[])])];
}
/** One scan owns this capability. The fixed profile binds parser bytes and job identity. */
export function openScanMetadataRuntime(profile:ScanMetadataProfile,kind:'track'|'audiobook'):ScanMetadataRuntime{
 assertScanMetadataProfile(profile);
 const credits=kind==='audiobook'&&profile.collectCredits;
 const bounded=profile.id==='reuse16-recording-ids-v1'?createBoundedMetadataReader():undefined;
 const workerUrl=credits&&profile.id!=='legacy-v1'?new URL('audiobook-credits-metadata-worker.mjs',versioned):undefined;
 let closed=false,pending:ReturnType<MetadataReader>|undefined;
 const controller=new AbortController();
 return {reader:async(file,size,timeout,options={})=>{
  if(!options||typeof options!=='object'||Object.keys(options).some(key=>key!=='signal'&&key!=='audiobookCredits')||Object.getOwnPropertySymbols(options).length)throw invalid();
  if(closed||pending||options.audiobookCredits!==undefined&&options.audiobookCredits!==credits)throw new MetadataReadError(invalid());
  const signal=options.signal?AbortSignal.any([controller.signal,options.signal]):controller.signal;
  const input={signal,...(credits?{audiobookCredits:true as const}:{})};
  const operation=bounded?bounded.read(file,size,timeout,input):readMetadata(file,size,timeout,{...input,...(workerUrl?{workerUrl}:{})});
  pending=operation;try{return await operation;}finally{if(pending===operation)pending=undefined;}
 },async close(){
  closed=true;controller.abort(new Error('Scan metadata runtime closed'));
  const results=await Promise.allSettled([bounded?.close(),pending?.then(()=>{},()=>{})]);
  const failures=results.filter(result=>result.status==='rejected').map(result=>result.reason);
  if(failures.length)throw new AggregateError(failures,'Scan metadata shutdown failed');
 }};
}
