import {createHash,randomUUID} from 'node:crypto';
import {constants,type Stats} from 'node:fs';
import {link,lstat,open,readFile,realpath,unlink,type FileHandle} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';
import type {CandidateArtifact} from './candidate-artifacts.js';
import {readMountGeneration,type MountGenerationProbe} from '../uploads/mount-generation.js';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash=/^[a-f0-9]{64}$/;
const png=Buffer.from([137,80,78,71,13,10,26,10]);
const ihdr=Buffer.from('IHDR');
type ObjectIdentity=Pick<CandidateArtifact,'storageKey'|'checksum'|'byteLength'|'width'|'height'>;
type RootAttestation={path:string;uid:number;dev:number;ino:number;generation:string};
type RootDescriptor={directory:FileHandle;mountId:string;relative:(name:string)=>string;check:()=>Promise<void>};

function unavailable(){return new Error('Private artwork object unavailable');}
function missing(error:unknown){return (error as NodeJS.ErrnoException)?.code==='ENOENT';}
function validate(key:ObjectIdentity){
 if(!key||typeof key.storageKey!=='string'||!uuid.test(key.storageKey)||typeof key.checksum!=='string'||!hash.test(key.checksum)||
  !Number.isSafeInteger(key.byteLength)||key.byteLength<24||key.byteLength>2*1024*1024||
  !Number.isSafeInteger(key.width)||key.width<1||key.width>2048||!Number.isSafeInteger(key.height)||key.height<1||key.height>2048)throw unavailable();
}
function checkBytes(bytes:Buffer,key:ObjectIdentity){
 if(bytes.length!==key.byteLength||!bytes.subarray(0,8).equals(png)||bytes.readUInt32BE(8)!==13||
  !bytes.subarray(12,16).equals(ihdr)||bytes.readUInt32BE(16)!==key.width||bytes.readUInt32BE(20)!==key.height||
  createHash('sha256').update(bytes).digest('hex')!==key.checksum)throw unavailable();
}
async function mountId(descriptor:FileHandle):Promise<string>{
 const value=(await readFile(`/proc/self/fdinfo/${descriptor.fd}`,'utf8')).match(/^mnt_id:\s*(\d+)$/m)?.[1];
 if(!value)throw unavailable();
 return value;
}
function sameFile(a:{dev:number;ino:number},b:{dev:number;ino:number}){return a.dev===b.dev&&a.ino===b.ino;}

/** Unwired, Linux-only object store. Requires a separately attested private
 * root and exclusive writer ownership across processes. No user paths,
 * candidate lookup, authorization, or preview endpoints are accepted. */
export class CandidateObjectStore {
 private readonly root:RootAttestation;
 private readonly busy=new Set<string>();
 constructor(root:RootAttestation,private readonly probe:MountGenerationProbe=readMountGeneration){
  if(process.platform!=='linux'||!isAbsolute(root.path)||resolve(root.path)!==root.path||
   !Number.isSafeInteger(root.uid)||root.uid<0||!Number.isSafeInteger(root.dev)||root.dev<0||
   !Number.isSafeInteger(root.ino)||root.ino<1||typeof root.generation!=='string'||!root.generation)throw unavailable();
  this.root={...root};
 }
 private async withRoot<T>(key:ObjectIdentity,work:(root:RootDescriptor)=>Promise<T>):Promise<T>{
  validate(key);
  // One operation per object. In-progress exact retries can retry after it
  // settles; do not allocate an unbounded queue of pending caller buffers.
  if(this.busy.has(key.storageKey)||this.busy.size>=2)throw unavailable();
  this.busy.add(key.storageKey);
  let directory:FileHandle|undefined;
  try{
   const expected=this.root;
   directory=await open(expected.path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
   const pinned=directory,id=await mountId(pinned);
   const check=async()=>{
    const [actual,path,canonical]=await Promise.all([pinned.stat(),lstat(expected.path),realpath(expected.path)]);
    if(!actual.isDirectory()||!path.isDirectory()||path.isSymbolicLink()||canonical!==expected.path||
     !sameFile(actual,expected)||!sameFile(actual,path)||actual.uid!==expected.uid||path.uid!==expected.uid||
     (actual.mode&0o7777)!==0o700||(path.mode&0o7777)!==0o700||await mountId(pinned)!==id||
     await this.probe(pinned)!==expected.generation)throw unavailable();
   };
   await check();
   const outcome=await work({directory:pinned,mountId:id,relative:name=>`/proc/self/fd/${pinned.fd}/${name}`,check});
   await check();
   return outcome;
  }finally{try{await directory?.close();}finally{this.busy.delete(key.storageKey);}}
 }
 private async readBound(root:RootDescriptor,key:ObjectIdentity){
  const path=root.relative(key.storageKey);
  const descriptor=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
   const before=await descriptor.stat();
   if(!before.isFile()||before.uid!==this.root.uid||before.nlink!==1||
    (before.mode&0o7777)!==0o400||before.size!==key.byteLength||before.dev!==this.root.dev||
    await mountId(descriptor)!==root.mountId)throw unavailable();
   const bytes=Buffer.alloc(key.byteLength+1);let offset=0;
   while(offset<bytes.length){
    const {bytesRead}=await descriptor.read(bytes,offset,bytes.length-offset,offset);
    if(!bytesRead)break;
    offset+=bytesRead;
   }
   if(offset!==key.byteLength)throw unavailable();
   const value=bytes.subarray(0,offset);checkBytes(value,key);
   const [after,current]=await Promise.all([descriptor.stat(),lstat(path)]);
   if(!after.isFile()||!current.isFile()||!sameFile(before,after)||!sameFile(after,current)||
    after.uid!==before.uid||after.mode!==before.mode||after.nlink!==1||after.size!==before.size||
    after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||
    current.uid!==after.uid||current.mode!==after.mode||current.nlink!==after.nlink||current.size!==after.size||
    current.ctimeMs!==after.ctimeMs||current.mtimeMs!==after.mtimeMs)throw unavailable();
   return {bytes:value,info:after};
  }finally{await descriptor.close();}
 }
 async put(key:ObjectIdentity,input:Uint8Array):Promise<void>{
  const identity={...key};
  return this.withRoot(identity,async root=>{
   if(!(input instanceof Uint8Array)||input.byteLength!==identity.byteLength)throw unavailable();
   const bytes=Buffer.from(input);checkBytes(bytes,identity);
   try{await this.readBound(root,identity);await root.directory.sync();return;}
   catch(error){if(!missing(error))throw error;}
   const temporary=root.relative(`.part-${randomUUID()}`);
   const target=root.relative(identity.storageKey);
   const fd=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
   let created:Stats|undefined;
   try{
    const info=await fd.stat();created=info;
    if(!info.isFile()||info.uid!==this.root.uid||info.dev!==this.root.dev||info.nlink!==1||await mountId(fd)!==root.mountId)throw unavailable();
    await fd.writeFile(bytes);await fd.chmod(0o400);await fd.sync();
    const staged=await lstat(temporary);
    if(!staged.isFile()||!sameFile(info,staged))throw unavailable();
    await root.check();
    // link() makes a complete object visible without replacing an old key.
    try{await link(temporary,target);}
    catch(error){if((error as NodeJS.ErrnoException)?.code!=='EEXIST')throw error;}
   }finally{
    try{await fd.close();}
    finally{
     if(created){const current=await lstat(temporary);if(!current.isFile()||!sameFile(current,created))throw unavailable();await unlink(temporary);}
    }
   }
   await this.readBound(root,identity);
   await root.directory.sync();
  });
 }
 async read(key:ObjectIdentity):Promise<Buffer>{
  const identity={...key};
  return this.withRoot(identity,async root=>(await this.readBound(root,identity)).bytes);
 }
 async removeVerified(key:ObjectIdentity):Promise<'removed'|'missing'>{
  const identity={...key};
  return this.withRoot(identity,async root=>{
   let verified:Awaited<ReturnType<CandidateObjectStore['readBound']>>;
   try{verified=await this.readBound(root,identity);}
   catch(error){if(missing(error)){await root.directory.sync();return 'missing';}throw error;}
   await root.check();
   const path=root.relative(identity.storageKey),current=await lstat(path);
   if(!current.isFile()||!sameFile(current,verified.info)||current.nlink!==1||
    current.size!==verified.info.size||current.mtimeMs!==verified.info.mtimeMs||
    current.ctimeMs!==verified.info.ctimeMs||current.mode!==verified.info.mode||current.uid!==verified.info.uid)throw unavailable();
   await unlink(path);await root.directory.sync();
   return 'removed';
  });
 }
}
