import {constants,type Stats} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {dirname,isAbsolute,relative,resolve,sep} from 'node:path';
import type {LibraryRoot} from './scanner.js';

const invalid=()=>new Error('Invalid dedicated grouping publisher manifest');
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const hash=/^[a-f0-9]{64}$/;
const absolute=(value:unknown):value is string=>typeof value==='string'&&value.length<=4096&&isAbsolute(value)&&resolve(value)===value&&!value.includes('\0');
const object=(value:unknown,keys:string[]):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value)&&
 Object.keys(value).sort().join('|')===keys.sort().join('|');
const unchanged=(a:Stats,b:Stats)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mode===b.mode&&a.uid===b.uid&&a.nlink===b.nlink&&
 a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;

export type GroupingPublisherManifest={
 readonly root:LibraryRoot;readonly actorId:string;readonly scannerRole:string;
 readonly databaseSecretFile:string;readonly parserPolicy:string;readonly migrationSha256:string;
};

/** Exact scope, no optional overrides or implicit defaults in a launch manifest. */
export function parseGroupingPublisherManifest(value:unknown):GroupingPublisherManifest {
 if(!object(value,['version','root','actorId','scannerRole','databaseSecretFile','parserPolicy','migrationSha256'])||value.version!==1||
    typeof value.actorId!=='string'||!uuid.test(value.actorId)||typeof value.scannerRole!=='string'||!/^[a-z_][a-z0-9_]{0,62}$/.test(value.scannerRole)||
    typeof value.parserPolicy!=='string'||!/^v1-[a-f0-9]{64}$/.test(value.parserPolicy)||
    typeof value.migrationSha256!=='string'||!hash.test(value.migrationSha256)||!absolute(value.databaseSecretFile))
  throw invalid();
 const root=value.root;
 if(!object(root,['id','kind','purpose','canonicalPath','mountPath','expectedFilesystemUuid'])||
    typeof root.id!=='string'||!/^[a-z0-9][a-z0-9-]{0,63}$/.test(root.id)||root.kind!=='audiobook'||root.purpose!=='library'||
    !absolute(root.canonicalPath)||!absolute(root.mountPath)||root.mountPath===sep||
    typeof root.expectedFilesystemUuid!=='string'||!/^[a-fA-F0-9-]{4,128}$/.test(root.expectedFilesystemUuid))
  throw invalid();
 const path=relative(root.mountPath,root.canonicalPath);
 if(path==='..'||path.startsWith('..'+sep)||isAbsolute(path))throw invalid();
 return {actorId:value.actorId,scannerRole:value.scannerRole,databaseSecretFile:value.databaseSecretFile,
  parserPolicy:value.parserPolicy,migrationSha256:value.migrationSha256,root:{id:root.id,kind:root.kind,purpose:root.purpose,
   canonicalPath:root.canonicalPath,mountPath:root.mountPath,expectedFilesystemUuid:root.expectedFilesystemUuid}};
}

async function readProtected(path:string,max:number):Promise<Buffer>{
 if(process.platform!=='linux'||!absolute(path))throw invalid();
 const uid=process.getuid!(),parent=dirname(path),owner=await lstat(parent);
 if(!owner.isDirectory()||owner.isSymbolicLink()||await realpath(parent)!==parent||(owner.mode&0o022)!==0||
    (owner.uid!==uid&&owner.uid!==0))throw invalid();
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const before=await file.stat();
  if(!before.isFile()||before.uid!==uid||before.nlink!==1||(before.mode&0o7777)!==0o400||
     before.size<1||before.size>max||await realpath(path)!==path)throw invalid();
  const buffer=Buffer.alloc(max+1);let read=0;
  while(read<buffer.length){const got=await file.read(buffer,read,buffer.length-read,read);if(!got.bytesRead)break;read+=got.bytesRead;}
  if(read!==before.size||!unchanged(before,await file.stat()))throw invalid();
  return buffer.subarray(0,read);
 }finally{await file.close();}
}

export async function readGroupingPublisherManifest(path:string):Promise<GroupingPublisherManifest>{
 try{
  const bytes=await readProtected(path,16_384);
  return parseGroupingPublisherManifest(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
 }catch{throw invalid();}
}

// The protected credential binds the exact login; startup separately checks
// its owner-installed database root/kind against the protected manifest.
export async function readGroupingPublisherDatabase(path:string,role:string):Promise<string>{
 if(!/^[a-z][a-z0-9_]{0,62}$/.test(role))throw new Error('Invalid dedicated grouping publisher database role');
 let bytes:Buffer|undefined;
 try{
  bytes=await readProtected(path,2_048);
  const exact=new TextDecoder('utf-8',{fatal:true}).decode(bytes).replace(/\r?\n$/,'');
  if(!exact||/[\s\u0000]/.test(exact))throw invalid();
  const url=new URL(exact);
  if(url.protocol!=='postgresql:'||!url.hostname||!url.port||!url.password||decodeURIComponent(url.username)!==role||
     !/^\/[a-zA-Z0-9_]{1,63}$/.test(url.pathname)||url.search||url.hash)throw invalid();
  return exact;
 }catch{throw new Error('Invalid dedicated grouping publisher database secret');}
 finally{bytes?.fill(0);}
}
