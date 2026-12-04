import {constants} from 'node:fs';
import {lstat,open,readdir,readlink,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {dirname,join,resolve,relative} from 'node:path';
const fail=()=>{throw Error('Protected artifact unavailable');};
const stamp=s=>[s.dev,s.ino,s.mode,s.uid,s.gid,s.nlink,s.size,s.mtimeNs,s.ctimeNs];
const same=(a,b)=>a.length===b.length&&a.every((v,n)=>v===b[n]);
export async function protectedAncestors(path){
 const pins=new Map();for(let parent=dirname(path);;parent=dirname(parent)){const stat=await lstat(parent,{bigint:true});if(!stat.isDirectory()||stat.uid!==0n||(stat.mode&0o022n)!==0n||await realpath(parent)!==parent)fail();pins.set(parent,stamp(stat));if(parent==='/')return pins;}
}
export async function unchangedParents(pins){for(const [path,pin] of pins)if(!same(pin,stamp(await lstat(path,{bigint:true}))))fail();}
export async function boundedFile(path,expectedSha256,maximum=268435456,{bytes=false}={}){
 const parents=await protectedAncestors(path),before=await lstat(path,{bigint:true});
 if(!before.isFile()||before.uid!==0n||before.nlink!==1n||(before.mode&0o222n)!==0n||before.size<0n||before.size>BigInt(maximum))fail();
 const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK),hash=createHash('sha256'),chunks=[];let count=0;
 try{if(!same(stamp(before),stamp(await fd.stat({bigint:true}))))fail();const buffer=Buffer.alloc(65536);while(true){const read=await fd.read(buffer,0,buffer.length,null);if(!read.bytesRead)break;count+=read.bytesRead;if(count>maximum)fail();const value=buffer.subarray(0,read.bytesRead);hash.update(value);if(bytes)chunks.push(Buffer.from(value));}if(BigInt(count)!==before.size||!same(stamp(before),stamp(await fd.stat({bigint:true})))||!same(stamp(before),stamp(await lstat(path,{bigint:true}))))fail();await unchangedParents(parents);}finally{await fd.close();}
 if(typeof expectedSha256!=='string'||!/^[a-f0-9]{64}$/.test(expectedSha256)||hash.digest('hex')!==expectedSha256)fail();return {stamp:stamp(before),bytes:bytes?Buffer.concat(chunks,count):undefined};
}
/** Exact recursive source + dependency inventory, including package scopes.
 * Only declared in-root relative symlinks are admitted; traversal never follows
 * them while inspecting the tree. Every real target must also be inventoried. */
export async function verifyTree(root,manifest){
 if(typeof root!=='string'||!root.startsWith('/')||resolve(root)!==root||!manifest||manifest.root!==root||!Array.isArray(manifest.entries)||manifest.entries.length>10000)fail();
 const parents=await protectedAncestors(root),expected=new Map(),snapshot=new Map();
 for(const row of manifest.entries){if(!row||typeof row.path!=='string'||row.path.startsWith('/')||row.path.split('/').some(p=>!p||p==='.'||p==='..')||expected.has(row.path)||!['file','directory','symlink'].includes(row.kind))fail();expected.set(row.path,row);}
 const visit=async(path,leaf)=>{
  const stat=await lstat(path,{bigint:true});if(stat.uid!==0n||stat.gid!==0n)fail();snapshot.set(leaf,stamp(stat));
  const row=leaf?expected.get(leaf):{kind:'directory'};if(!row)fail();
  if(stat.isSymbolicLink()){
   if(row.kind!=='symlink'||typeof row.target!=='string'||row.target.startsWith('/')||await readlink(path)!==row.target)fail();const target=resolve(dirname(path),row.target),rel=relative(root,target);
   const resolved=await realpath(path),resolvedRel=relative(root,resolved);
   if(!rel||rel.startsWith('../')||rel==='..'||!expected.has(rel)||!resolvedRel||resolvedRel.startsWith('../')||resolvedRel==='..'||!expected.has(resolvedRel)||resolved!==await realpath(target))fail();
  }else if(stat.isDirectory()){
   if(row.kind!=='directory'||(leaf&&Number(stat.mode&0o7777n)!==row.mode)||(stat.mode&0o222n)!==0n)fail();for(const name of (await readdir(path)).sort())await visit(join(path,name),leaf?leaf+'/'+name:name);
  }else if(stat.isFile()){
   if(row.kind!=='file'||Number(stat.size)!==row.bytes||Number(stat.mode&0o7777n)!==row.mode)fail();await boundedFile(path,row.sha256,268435456);
  }else fail();
 };
 await visit(root,'');if(snapshot.size!==expected.size+1)fail();for(const [path,pin] of snapshot)if(!same(pin,stamp(await lstat(path?join(root,path):root,{bigint:true}))))fail();await unchangedParents(parents);return snapshot;
}
