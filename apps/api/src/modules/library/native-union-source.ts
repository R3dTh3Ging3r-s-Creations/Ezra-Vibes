import {constants,type BigIntStats} from 'node:fs';
import {lstat,open,opendir,readFile,realpath,type FileHandle} from 'node:fs/promises';
import {join} from 'node:path';
import {verifyLinuxMount,type MountIdentity} from './mount-verifier.js';
import {isNativeUnion,nativeLibraryRoots,validLibraryRoot,libraryPathExcluded,type NativeLibraryRoot,type NativeUnionRoot} from './root-config.js';
import {readMountGeneration,type MountGenerationProbe} from '../uploads/mount-generation.js';

export type NativeVerifier=(root:NativeLibraryRoot)=>Promise<MountIdentity|void>;
import type {ScanCheckpoint,ScanDirectory,LeafWork,VerifyLeafFile} from './scanner.js';
export type UnionSourceOptions={verifyMount?:NativeVerifier;mountGeneration?:MountGenerationProbe;onIdentity?:(token:string)=>void;journal?:Pick<ScanCheckpoint,'seenDirectory'|'directories'>;resumeLeaf?:(dir:ScanDirectory,anchoredPath:string,verifyFile:VerifyLeafFile)=>Promise<boolean>;leafState?:()=>LeafWork;saveLeaf?:(dir:ScanDirectory,before:LeafWork)=>Promise<void>};
type Branch={root:NativeLibraryRoot;handle:FileHandle;stat:BigIntStats;mountId:string;generation:string};
type Directory={branch:Branch;handle:FileHandle;parts:string[];stat:BigIntStats};
const flags=constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK;
const fdPath=(handle:FileHandle)=>`/proc/self/fd/${handle.fd}`;
const changed=()=>new Error('Native union source identity changed');
const same=(a:BigIntStats,b:BigIntStats)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
const closeAll=async(handles:FileHandle[])=>{await Promise.all(handles.map(handle=>handle.close().catch(()=>{})));};
export function safeUnionParts(path:string):string[]{
 const parts=path.split('/');
 if(!path||libraryPathExcluded(path)||path.includes('\\')||path.includes('\0')||parts.some(part=>!part||part==='.'||part==='..'||part.includes(':')))throw Error('Invalid media source');
 return parts;
}
/** One operation owns both native roots. UUID checks are the existing native
 * verifier; the unique generation probe is the existing privileged helper.
 * No descriptor or generation authority is cached across operations. */
export class NativeUnionSource{
 private readonly branches:Branch[]=[];
 private closed=false;
 private readonly directories:{branch:Branch;parts:string[];stat:BigIntStats}[]=[];
 private constructor(private readonly root:NativeUnionRoot,private readonly options:UnionSourceOptions){}
 static async open(root:NativeUnionRoot,options:UnionSourceOptions={}):Promise<NativeUnionSource>{
  if(process.platform!=='linux'||!isNativeUnion(root)||!validLibraryRoot(root,{maxUnionBranches:4}))throw Error('Invalid native union root');
  const source=new NativeUnionSource(root,options);
  try{
   for(const native of nativeLibraryRoots(root)){
    const mount=await source.mount(native); // Before any configured path access.
    if(await realpath(native.canonicalPath)!==native.canonicalPath||(await lstat(native.canonicalPath)).isSymbolicLink())throw changed();
    const handle=await open(native.canonicalPath,flags|constants.O_DIRECTORY);
    try{
     const stat=await handle.stat({bigint:true});
     if(!stat.isDirectory())throw changed();
     await source.descriptor(handle,mount.mountId,stat.dev);
     const generation=await source.probe(handle);
     source.branches.push({root:native,handle,stat,mountId:mount.mountId,generation});
    }catch(error){await handle.close();throw error;}
   }
   await source.validateRoots();
   return source;
  }catch(error){await source.close();throw error;}
 }
 private async mount(root:NativeLibraryRoot):Promise<MountIdentity>{
  const value=await(this.options.verifyMount??verifyLinuxMount)(root);
  if(!value||!/^\d+$/.test(value.mountId))throw changed();
  return value;
 }
 private probe(handle:FileHandle){return(this.options.mountGeneration??readMountGeneration)(handle);}
 private async descriptor(handle:FileHandle,mountId:string,dev:bigint){
  const info=await readFile(`/proc/self/fdinfo/${handle.fd}`,'utf8');
  if(info.match(/^mnt_id:\s*(\d+)$/m)?.[1]!==mountId||(await handle.stat({bigint:true})).dev!==dev)throw changed();
 }
 private async directory(branch:Branch,handle:FileHandle){
  await this.descriptor(handle,branch.mountId,branch.stat.dev);
  if(!(await handle.stat()).isDirectory()||await this.probe(handle)!==branch.generation)throw changed();
 }
 async validateRoots():Promise<void>{
  if(this.closed||this.branches.length!==this.root.branches.length)throw changed();
  for(const branch of this.branches){
   if((await this.mount(branch.root)).mountId!==branch.mountId)throw changed();
   await this.directory(branch,branch.handle);
   if(!same(branch.stat,await branch.handle.stat({bigint:true}))||await realpath(branch.root.canonicalPath)!==branch.root.canonicalPath)throw changed();
   const named=await open(branch.root.canonicalPath,flags|constants.O_DIRECTORY);
   try{await this.directory(branch,named);if(!same(branch.stat,await named.stat({bigint:true})))throw changed();}
   finally{await named.close();}
  }
  this.options.onIdentity?.(JSON.stringify(this.branches.map(branch=>[branch.root.id,branch.root.canonicalPath,branch.root.mountPath,branch.root.expectedFilesystemUuid,branch.mountId,branch.generation,String(branch.stat.dev),String(branch.stat.ino)])));
 }
 private async openPath(branch:Branch,parts:string[],directoryOnly=false):Promise<FileHandle|undefined>{
  let parent=branch.handle,current:FileHandle|undefined;
  try{
   for(let i=0;i<parts.length;i++){
    const isDirectory=i<parts.length-1||directoryOnly;
    const child=await open(join(fdPath(parent),parts[i]),flags|(isDirectory?constants.O_DIRECTORY:0));
    try{
     await this.descriptor(child,branch.mountId,branch.stat.dev);
     const stat=await child.stat();
     if(isDirectory){if(!stat.isDirectory())throw changed();await this.directory(branch,child);}
     else if(!stat.isFile()&&!stat.isDirectory())throw changed();
    }catch(error){await child.close();throw error;}
    await current?.close();current=child;parent=child;
   }
   const result=current;current=undefined;return result;
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
  finally{await current?.close();}
 }
 /** Resolve every branch, including intermediate components; ENOTDIR, symlink,
  * device changes and duplicate files are errors, never absent alternatives. */
 async locate(parts:string[]):Promise<{handle:FileHandle;branch:Branch}>{
  await this.validateRoots();
  const found:{handle:FileHandle;branch:Branch}[]=[];
  try{
   for(const branch of this.branches){const handle=await this.openPath(branch,parts);if(handle)found.push({handle,branch});}
   if(found.length!==1||!(await found[0].handle.stat()).isFile())throw Error('Native union source is absent or ambiguous');
   const result=found.pop()!;return result;
  }finally{await closeAll(found.map(entry=>entry.handle));}
 }
 async verifyFile(parts:string[],handle:FileHandle,before?:BigIntStats):Promise<void>{
  const current=await this.locate(parts);
  try{
   const actual=await handle.stat({bigint:true}),named=await current.handle.stat({bigint:true});
   await this.descriptor(handle,current.branch.mountId,current.branch.stat.dev);
   if(!same(actual,named)||before&&!same(actual,before))throw changed();
  }finally{await current.handle.close();}
  await this.validateRoots();
 }
 /** Entries are merged before the scanner budgets/grouping observe them.
  * Each recursive level holds at most one directory per native branch. */
 async *walk(onEntry:()=>void,maxDepth:number,excluded:(name:string)=>boolean):AsyncGenerator<{name:string;parts:string[];path:string;device:number}>{
  const walk=async function*(source:NativeUnionSource,dirs:Directory[],depth:number):AsyncGenerator<{name:string;parts:string[];path:string;device:number}>{
   if(source.options.journal){
    // Process the first branch containing each merged directory. Peer lookups
    // replace the root-sized name map when a single directory is very wide.
    for(const [index,dir] of dirs.entries()){
     await source.directory(dir.branch,dir.handle);
     const snapshot={branch:dir.branch.root.id,path:dir.parts.join('/'),device:String(dir.stat.dev),inode:String(dir.stat.ino),ctimeNs:String(dir.stat.ctimeNs),mtimeNs:String(dir.stat.mtimeNs)};
     if(dirs.length===1&&await source.options.resumeLeaf?.(snapshot,fdPath(dir.handle),(path,handle)=>source.verifyFile(path.split('/'),handle)))continue;
     await source.options.journal.seenDirectory(snapshot);
     const before=source.options.leafState?.();let leaf=true;
     for await(const entry of await opendir(fdPath(dir.handle))){
      if(entry.isSymbolicLink()||!entry.isDirectory()&&!entry.isFile())throw Error('Unsafe native union entry');
      const peers:Directory[]=[];
      let previouslyVisited=false;
      for(const [otherIndex,other] of dirs.entries()){
       if(otherIndex===index){peers.push(dir);continue;}
       const stat=await lstat(join(fdPath(other.handle),entry.name)).catch((error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return undefined;throw error;});
       if(!stat)continue;
       if(!stat.isDirectory()||!entry.isDirectory())throw Error('Native union path collision');
       if(otherIndex<index){previouslyVisited=true;break;}
       peers.push(other);
      }
      if(previouslyVisited)continue;
      onEntry();
      if(excluded(entry.name))continue;
      const parts=[...dir.parts,entry.name];
      if(entry.isFile()){yield {name:entry.name,parts,path:join(fdPath(dir.handle),entry.name),device:Number(dir.branch.stat.dev)};continue;}
      leaf=false;
      if(depth>=maxDepth)throw Error('Scan depth limit reached');
      const children:Directory[]=[];
      try{
       for(const peer of peers){
        const handle=await open(join(fdPath(peer.handle),entry.name),flags|constants.O_DIRECTORY);
        try{await source.directory(peer.branch,handle);children.push({branch:peer.branch,handle,parts,stat:await handle.stat({bigint:true})});}
        catch(error){await handle.close();throw error;}
       }
       yield* walk(source,children,depth+1);
      }finally{await closeAll(children.map(child=>child.handle));}
     }
     if(!same(dir.stat,await dir.handle.stat({bigint:true})))throw changed();
     if(leaf&&before&&dirs.length===1)await source.options.saveLeaf?.(snapshot,before);
    }
    return;
   }
   const entries=new Map<string,{directory:boolean;parents:Directory[]}>();
   for(const dir of dirs){
    await source.directory(dir.branch,dir.handle);
    const iterator=await opendir(fdPath(dir.handle));
    for await(const entry of iterator){
     // Reject unsafe entries even when extension/exclusion would skip parsing.
     if(entry.isSymbolicLink()||!entry.isDirectory()&&!entry.isFile())throw Error('Unsafe native union entry');
     const prior=entries.get(entry.name);
     if(prior){if(!prior.directory||!entry.isDirectory())throw Error('Native union path collision');prior.parents.push(dir);}
     else{onEntry();entries.set(entry.name,{directory:entry.isDirectory(),parents:[dir]});}
    }
    if(!same(dir.stat,await dir.handle.stat({bigint:true})))throw changed();
    source.directories.push({branch:dir.branch,parts:dir.parts,stat:dir.stat});
   }
   for(const [name,entry] of entries){
    if(excluded(name))continue;
    const parts=[...entry.parents[0].parts,name];
    if(entry.directory){
     if(depth>=maxDepth)throw Error('Scan depth limit reached');
     const children:Directory[]=[];
     try{
      for(const parent of entry.parents){
       const handle=await open(join(fdPath(parent.handle),name),flags|constants.O_DIRECTORY);
       try{await source.directory(parent.branch,handle);children.push({branch:parent.branch,handle,parts,stat:await handle.stat({bigint:true})});}
       catch(error){await handle.close();throw error;}
      }
      yield* walk(source,children,depth+1);
     }finally{await closeAll(children.map(child=>child.handle));}
    }else{
     const parent=entry.parents[0];
     yield {name,parts,path:join(fdPath(parent.handle),name),device:Number(parent.branch.stat.dev)};
    }
   }
  };
  yield* walk(this,this.branches.map(branch=>({branch,handle:branch.handle,parts:[],stat:branch.stat})),0);
 }
 /** Reopening every discovered directory detects late additions, removals and
  * renamed/replaced ancestors before any catalog reconciliation. */
 async validateInventory():Promise<void>{
  await this.validateRoots();
  if(this.options.journal){
   for await(const dir of this.options.journal.directories()){
    const branch=this.branches.find(branch=>branch.root.id===dir.branch);
    if(!branch)throw changed();
    if(!dir.path)continue;
    const handle=await this.openPath(branch,dir.path.split('/'),true);
    if(!handle)throw changed();
    try{const stat=await handle.stat({bigint:true});if(String(stat.ino)!==dir.inode||String(stat.dev)!==dir.device||String(stat.ctimeNs)!==dir.ctimeNs||String(stat.mtimeNs)!==dir.mtimeNs)throw changed();}
    finally{await handle.close();}
   }
  }
  for(const entry of this.directories){
   if(entry.parts.length===0)continue;
   const handle=await this.openPath(entry.branch,entry.parts,true);
   if(!handle)throw changed();
   try{if(!same(entry.stat,await handle.stat({bigint:true})))throw changed();}
   finally{await handle.close();}
  }
  await this.validateRoots();
 }
 async close():Promise<void>{this.closed=true;await closeAll(this.branches.splice(0).map(branch=>branch.handle));}
}

export async function openNativeUnionSource(root:NativeUnionRoot,path:string,options:UnionSourceOptions={}):Promise<{handle:FileHandle;size:number;validate:()=>Promise<void>}>{
 const parts=safeUnionParts(path),source=await NativeUnionSource.open(root,options);
 let handle:FileHandle|undefined;
 try{
  handle=(await source.locate(parts)).handle;
  const stat=await handle.stat({bigint:true});
  if(stat.size<1n||stat.size>BigInt(Number.MAX_SAFE_INTEGER))throw Error('Invalid media source');
  const pinned=handle;
  const validate=()=>source.verifyFile(parts,pinned,stat);
  await validate();
  const close=handle.close.bind(handle);let closed=false;
  // FileHandle ownership remains unchanged for existing callers. The branch
  // descriptors stay pinned until the caller releases the source handle.
  handle.close=async()=>{if(closed)return;closed=true;try{await close();}finally{await source.close();}};
  return {handle,size:Number(stat.size),validate};
 }catch(error){await handle?.close().catch(()=>{});await source.close();throw error;}
}
