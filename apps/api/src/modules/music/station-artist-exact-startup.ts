import {createHash} from 'node:crypto';
import {constants,type BigIntStats} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {dirname,isAbsolute,normalize} from 'node:path';
import type {Pool} from 'pg';
import {attestArtistForwardBootstrap} from './station-artist-bootstrap-proof.js';
import {exactArtistCohortOptions} from './station-artist-exact-cohort.js';

export type ExactArtistStartupDependency={readonly targetPath:string;readonly expectedSha256:string};
type Target=Parameters<typeof attestArtistForwardBootstrap>[1];
const keys=['databaseName','runtimeRole','helperOwner','schemaOwner','serverVersion','bodySha256','stockTempKiB','stockWorkMemKiB','stockStatementMs'];
const sha=/^[a-f0-9]{64}$/;
const refuse=()=>Error('Artist exact startup admission unavailable');
function record(value:unknown):value is Record<string,unknown>{return typeof value==='object'&&value!==null&&!Array.isArray(value);}
function exactKeys(value:Record<string,unknown>,expected:readonly string[]){return Reflect.ownKeys(value).length===expected.length&&expected.every(key=>Object.hasOwn(value,key));}
function unchanged(a:BigIntStats,b:BigIntStats){return a.dev===b.dev&&a.ino===b.ino&&a.uid===b.uid&&a.mode===b.mode&&a.nlink===b.nlink&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;}
async function ancestors(path:string){
 const proof=new Map<string,BigIntStats>();
 for(let current=dirname(path);;current=dirname(current)){
  const stat=await lstat(current,{bigint:true});
  if(!stat.isDirectory()||stat.uid!==0n||(stat.mode&0o022n)!==0n||await realpath(current)!==current)throw refuse();
  proof.set(current,stat);if(current==='/')return proof;
 }
}
async function readTarget(dependency:ExactArtistStartupDependency):Promise<Target>{
 if(process.platform!=='linux'||!record(dependency)||!exactKeys(dependency,['targetPath','expectedSha256']))throw refuse();
 const {targetPath,expectedSha256}=dependency;
 if(typeof targetPath!=='string'||targetPath.length>4096||targetPath.includes('\0')||!isAbsolute(targetPath)||normalize(targetPath)!==targetPath||typeof expectedSha256!=='string'||!sha.test(expectedSha256))throw refuse();
 const parents=await ancestors(targetPath),before=await lstat(targetPath,{bigint:true});
 if(!before.isFile()||before.uid!==0n||before.nlink!==1n||(before.mode&0o222n)!==0n||before.size<1n||before.size>16384n)throw refuse();
 const handle=await open(targetPath,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 let bytes:Buffer;
 try{
  if(!unchanged(before,await handle.stat({bigint:true})))throw refuse();
  const buffer=Buffer.alloc(16385);let total=0;
  while(total<buffer.length){const {bytesRead}=await handle.read(buffer,total,buffer.length-total,null);if(!bytesRead)break;total+=bytesRead;}
  if(BigInt(total)!==before.size||!unchanged(before,await handle.stat({bigint:true}))||!unchanged(before,await lstat(targetPath,{bigint:true})))throw refuse();
  for(const [path,stat] of parents)if(!unchanged(stat,await lstat(path,{bigint:true})))throw refuse();
  await ancestors(targetPath);bytes=buffer.subarray(0,total);
 }finally{await handle.close();}
 if(createHash('sha256').update(bytes).digest('hex')!==expectedSha256)throw refuse();
 const value:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
 if(!record(value)||!exactKeys(value,keys))throw refuse();
 const {databaseName,runtimeRole,helperOwner,schemaOwner,serverVersion,bodySha256,stockTempKiB,stockWorkMemKiB,stockStatementMs}=value;
 if(typeof databaseName!=='string'||!databaseName||typeof runtimeRole!=='string'||!runtimeRole||typeof helperOwner!=='string'||!helperOwner||typeof schemaOwner!=='string'||!schemaOwner||typeof bodySha256!=='string'||!sha.test(bodySha256)||typeof serverVersion!=='number'||!Number.isSafeInteger(serverVersion)||typeof stockTempKiB!=='number'||!Number.isSafeInteger(stockTempKiB)||typeof stockWorkMemKiB!=='number'||!Number.isSafeInteger(stockWorkMemKiB)||typeof stockStatementMs!=='number'||!Number.isSafeInteger(stockStatementMs))throw refuse();
 return {databaseName,runtimeRole,helperOwner,schemaOwner,serverVersion,bodySha256,stockTempKiB,stockWorkMemKiB,stockStatementMs};
}
/** Source-only admission: no environment or HTTP value can enable this path. */
export async function prepareExactArtistStartup(database:Pool,dependency:ExactArtistStartupDependency){
 try{
  const target=await readTarget(dependency),attested=await attestArtistForwardBootstrap(database,target);
  if(!attested||attested.database!==database)throw refuse();
  const options=exactArtistCohortOptions(database,{database:attested.database,capability:'artist-exact-cohort-v1'});
  if(!options)throw refuse();return options;
 }catch{throw refuse();}
}
