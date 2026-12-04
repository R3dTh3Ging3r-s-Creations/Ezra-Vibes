import {nativeLibraryRoots} from '../library/root-config.js';
import {createHash} from 'node:crypto';
import {constants,type Stats} from 'node:fs';
import {lstat,mkdir,open,realpath,rmdir,type FileHandle} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';
import type {Pool} from 'pg';
import {loadMigrations} from '../../db/migrate.js';
import {authenticationFromEnvironment} from '../../plugins/authentication-config.js';
import type {LibraryRoot} from '../library/scanner.js';
import {rootsFromEnvironment,snapshotStorageIsSeparate} from '../media/media-config.js';
import {readMountGeneration,type MountGenerationProbe} from '../uploads/mount-generation.js';
import {CandidateArtifactRepository} from './candidate-artifacts.js';
import {CandidateImageValidator} from './candidate-image.js';
import {CandidateIntake} from './candidate-intake.js';
import {CandidateObjectStore} from './candidate-object-store.js';
import {createVerifiedCandidateTargetResolver,createCandidateSourceVerifier} from './candidate-source-verifier.js';
import type {registerArtworkPreviewRoutes} from './review-preview-routes.js';

const flag='MEDIA_ARTWORK_CANDIDATE_PREVIEW';
const prefix='MEDIA_ARTWORK_PRIVATE_';
const insufficient=()=>new Error('Private artwork startup configuration is unavailable');
const same=(a:Pick<Stats,'dev'|'ino'>,b:Pick<Stats,'dev'|'ino'>)=>a.dev===b.dev&&a.ino===b.ino;
const generationPattern=/^v2:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:[1-9][0-9]{0,19}$/;
const numeric=(s:string|undefined)=>s&&/^(0|[1-9][0-9]{0,15})$/.test(s)?Number(s):NaN;
type SourceDependencies=Parameters<typeof createCandidateSourceVerifier>[1];
export type ArtworkPreviewRuntimeDependencies={probe?:MountGenerationProbe;sources?:SourceDependencies};
type RouteOptions=NonNullable<Parameters<typeof registerArtworkPreviewRoutes>[1]>;
export type ArtworkPreviewRuntime={routes:RouteOptions;close:()=>Promise<void>};

export function artworkPreviewEnabled(environment:NodeJS.ProcessEnv):boolean{
 const value=environment[flag];
 if(value!==undefined&&value!=='false'&&value!=='true')throw insufficient();
 return value==='true';
}

async function verifyLedger(db:Pool) {
 const expected=(await loadMigrations()).find(m=>m.version===43);
 if(!expected)throw insufficient();
 const checksum=createHash('sha256').update(expected.sql.replace(/\r\n/g,'\n'),'utf8').digest('hex');
 const {rowCount}=await db.query('SELECT 1 FROM migration_history WHERE version=43 AND name=$1 AND checksum=$2',[expected.name,checksum]);
 if(rowCount!==1)throw insufficient();
}

async function acquireRoot(environment:NodeJS.ProcessEnv,roots:readonly LibraryRoot[],probe:MountGenerationProbe) {
 const path=environment[prefix+'ROOT'],generation=environment[prefix+'GENERATION'];
 const uid=numeric(environment[prefix+'UID']),dev=numeric(environment[prefix+'DEV']),ino=numeric(environment[prefix+'INO']);
 if(process.platform!=='linux'||!path||!isAbsolute(path)||resolve(path)!==path||uid!==process.getuid?.()||
    !Number.isSafeInteger(dev)||dev<0||!Number.isSafeInteger(ino)||ino<1||
    !generation||!generationPattern.test(generation)||BigInt(generation.split(':')[2]!)>0xffffffffffffffffn)throw insufficient();
 const excluded=[...roots.flatMap(nativeLibraryRoots).flatMap(root=>[root.canonicalPath,root.mountPath]),...Object.entries(environment)
  .filter(([key,value])=>/^(MEDIA|MEMBERS)_/.test(key)&&!key.startsWith(prefix)&&/(DIR|FILE|SOCKET|ROOT|PATH)$/.test(key)&&!!value&&isAbsolute(value))
  .map(([,value])=>value!)];
 if(!snapshotStorageIsSeparate(path,excluded)||await realpath(path)!==path||
    !snapshotStorageIsSeparate(path,await Promise.all(excluded.map(value=>realpath(value).catch(error=>{
     if((error as NodeJS.ErrnoException).code==='ENOENT')return value;
     throw error;
    })))))throw insufficient();
 const root=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 const config={path,uid,dev,ino,generation};
 const checkRoot=async()=>{
  const [opened,atPath,canonical]=await Promise.all([root.stat(),lstat(path),realpath(path)]);
  if(!opened.isDirectory()||!atPath.isDirectory()||canonical!==path||!same(opened,config)||!same(opened,atPath)||
    opened.uid!==uid||atPath.uid!==uid||(opened.mode&0o7777)!==0o700||(atPath.mode&0o7777)!==0o700||
    await probe(root)!==generation)throw insufficient();
 };
 const lockPath=`/proc/self/fd/${root.fd}/.ezra-artwork-writer-lock`;
 let lock:Stats|undefined;
 const checkLock=async()=>{
  const current=await lstat(lockPath);
  if(!lock||!current.isDirectory()||!same(lock,current)||current.uid!==uid||(current.mode&0o7777)!==0o700)throw insufficient();
 };
 try{
  await checkRoot();
  await mkdir(lockPath,{mode:0o700});
  lock=await lstat(lockPath);
  await checkLock();await checkRoot();
 }catch{
  // Unknown/stale locks are never removed automatically.
  if(lock)await checkLock().then(()=>rmdir(lockPath)).catch(()=>{});
  await root.close().catch(()=>{});throw insufficient();
 }
 let closed=false;
 return {
  config,
  probe:async(descriptor:FileHandle)=>{
   if(closed)throw insufficient();
   await checkLock();
   return probe(descriptor);
  },
  async close(){
   if(closed)return;
   closed=true;
   try{await checkRoot();await checkLock();await rmdir(lockPath);}
   finally{await root.close();}
  },
 };
}

/** No provider lookup, outbound image requests, approval or publication is composed. */
export async function openArtworkPreviewRuntime(db:Pool,environment:NodeJS.ProcessEnv,dependencies:ArtworkPreviewRuntimeDependencies={}):Promise<ArtworkPreviewRuntime|undefined>{
 if(!artworkPreviewEnabled(environment))return undefined;
 const origin=environment.MEMBERS_MEDIA_ORIGIN;
 if(!origin||!authenticationFromEnvironment(db,environment))throw insufficient();
 return openLocalAccountArtworkPreviewRuntime(db,environment,origin,dependencies);
}

/** The standalone owner gateway authenticates each request and enforces the supplied canonical origin. */
export async function openLocalAccountArtworkPreviewRuntime(db:Pool,environment:NodeJS.ProcessEnv,origin:string,dependencies:ArtworkPreviewRuntimeDependencies={}):Promise<ArtworkPreviewRuntime|undefined>{
 if(!artworkPreviewEnabled(environment))return undefined;
 const roots=rootsFromEnvironment(environment),url=new URL(origin);
 if(!roots||url.protocol!=='https:'||url.origin!==origin||!roots.some(root=>root.kind==='track')||!roots.some(root=>root.kind==='audiobook'))throw insufficient();
 await verifyLedger(db);
 const resolver=createVerifiedCandidateTargetResolver(db,roots,dependencies.sources);
 const root=await acquireRoot(environment,roots,dependencies.probe??readMountGeneration).catch(()=>{throw insufficient();});
 try{
  const resolveCurrent=resolver.resolveCurrent.bind(resolver);
  const intake=new CandidateIntake({
   artifacts:new CandidateArtifactRepository(db),
   images:new CandidateImageValidator(),
   objects:new CandidateObjectStore(root.config,root.probe),
   currentTargetFingerprint:async(id,revision)=>(await resolveCurrent(id,revision))?.identity.targetFingerprint??null,
  });
  return {routes:{enabled:true,origin,intake,resolveCurrent},close:()=>root.close()};
 }catch(error){await root.close().catch(()=>{});throw error;}
}
