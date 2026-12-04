import {createHash} from 'node:crypto';
import type {FileHandle} from 'node:fs/promises';
import {verifyLinuxMount} from '../library/mount-verifier.js';
import type {LibraryRoot} from '../library/scanner.js';
import {openSecureLibrarySource} from '../media/media-delivery.js';
import type {Pool} from 'pg';
import {CandidateTargetResolver,type VerifySources} from './candidate-target.js';

const maxFiles=24;
const maxBytes=128*1024*1024;
const budgetMs=8000;
const sha256=/^[a-f0-9]{64}$/;
type OpenSource=typeof openSecureLibrarySource;
type MountVerifier=typeof verifyLinuxMount;

async function identity(file:FileHandle) {
 const s=await file.stat({bigint:true});
 if(!s.isFile()||s.size<1n)throw new Error('Invalid artwork source');
 return {size:s.size,key:[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':')};
}

/** Opt-in composition only. No persistent positive/hash cache: every selected
 * physical source must positively revalidate now, or the target is unavailable.
 * A single verifier instance admits one bounded verification at a time. */
export function createCandidateSourceVerifier(approvedRoots:readonly LibraryRoot[],{
 attestMount=verifyLinuxMount,openSource=openSecureLibrarySource,
}:{attestMount?:MountVerifier;openSource?:OpenSource}={}):VerifySources {
 const roots=new Map<string,LibraryRoot>();
 for(const root of approvedRoots){
  if(roots.has(root.id)||root.purpose!=='library')throw new Error('Invalid artwork library roots');
  roots.set(root.id,{...root});
 }
 let busy=false;
 return async (kind,sources)=>{
  if(busy||sources.length===0||sources.length>maxFiles)return false;
  busy=true;
  const deadline=performance.now()+budgetMs;
  const withinBudget=()=>performance.now()<=deadline;
  const mountIds=new Map<string,string>();
  const openPinned=(root:LibraryRoot,path:string)=>openSource(root,path,{onIdentity:token=>{
   const key=`union:${root.id}`,prior=mountIds.get(key);
   if(prior!==undefined&&prior!==token)throw new Error('Artwork union identity changed');
   mountIds.set(key,token);
  },verifyMount:async native=>{
   if(!withinBudget())throw new Error('Artwork verification deadline');
   const mounted=await attestMount(native);
   if(!/^[0-9]+$/.test(mounted?.mountId??''))throw new Error('Artwork mount not attested');
   const prior=mountIds.get(native.id);
   if(prior!==undefined&&prior!==mounted.mountId)throw new Error('Artwork mount changed');
   mountIds.set(native.id,mounted.mountId);
   return mounted;
  }});
  try {
   const seen=new Set<string>(), checked:{root:LibraryRoot;path:string;key:string}[]=[];
   const buf=Buffer.alloc(256*1024);
   let remaining=maxBytes;
   for(const {sourceId,rootId,relativePath,contentHash} of sources){
    const root=roots.get(rootId);
    if(!withinBudget()||!root||root.kind!==kind||seen.has(sourceId)||!sha256.test(contentHash))return false;
    seen.add(sourceId);
    const {handle,size,validate}=await openPinned(root,relativePath);
    try {
     const before=await identity(handle);
     if(!Number.isSafeInteger(size)||size<1||size>remaining||before.size!==BigInt(size))return false;
     remaining-=size;
     const digest=createHash('sha256');
     for(let offset=0;offset<size;){
      if(!withinBudget())return false;
      const {bytesRead}=await handle.read(buf,0,Math.min(buf.length,size-offset),offset);
      if(!bytesRead)return false;
      digest.update(buf.subarray(0,bytesRead));offset+=bytesRead;
     }
     if((await identity(handle)).key!==before.key||digest.digest('hex')!==contentHash)return false;
     await validate?.();
     checked.push({root,path:relativePath,key:before.key});
    }finally{await handle.close();}
   }
   // Detect replacement of a path or mount while checking later book sources.
   for(const {root,path,key} of checked){
    if(!withinBudget())return false;
    const {handle}=await openPinned(root,path);
    try{if((await identity(handle)).key!==key)return false;}
    finally{await handle.close();}
   }
   return withinBudget();
  }catch{return false;}
  finally{busy=false;}
 };
}

/** Intended for explicit dependency composition only. Resolver root choices
 * are derived from the same approved sources as the physical verifier. */
export function createVerifiedCandidateTargetResolver(db:Pool,roots:readonly LibraryRoot[],dependencies?:Parameters<typeof createCandidateSourceVerifier>[1]) {
 return new CandidateTargetResolver(db,createCandidateSourceVerifier(roots,dependencies),{
  tracks:roots.filter(root=>root.kind==='track').map(root=>root.id),
  books:roots.filter(root=>root.kind==='audiobook').map(root=>root.id),
 });
}
