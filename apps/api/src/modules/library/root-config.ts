import {isAbsolute,relative,resolve,sep} from 'node:path';
import type {MediaItem} from './media-types.js';

type CommonRoot={id:string;kind:MediaItem['kind'];purpose:'library'};
export interface NativeBranch {id:string;canonicalPath:string;mountPath:string;expectedFilesystemUuid:string}
export type NativeLibraryRoot=CommonRoot & NativeBranch & {identityMode?:never};
export type NativeUnionRoot=CommonRoot & {identityMode:'native-union-v1';branches:NativeBranch[]};
export type LibraryRoot=NativeLibraryRoot|NativeUnionRoot;
export const isNativeUnion=(root:LibraryRoot):root is NativeUnionRoot=>root.identityMode==='native-union-v1';
/** Branch IDs address the existing native UUID attestation, never catalog rows. */
export function nativeLibraryRoots(root:LibraryRoot):NativeLibraryRoot[]{
 return isNativeUnion(root)?root.branches.map(branch=>({...branch,kind:root.kind,purpose:root.purpose})):[root];
}
export const libraryPathExcluded=(path:string)=>path.split(/[\\/]/).some(part=>['quarantine','uploads','upload','.quarantine','.uploads'].includes(part.toLowerCase()));
const id=(value:unknown):value is string=>typeof value==='string'&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const exact=(value:Record<string,unknown>,keys:string[])=>Object.keys(value).sort().join(',')===keys.sort().join(',');
const absolute=(value:unknown):value is string=>typeof value==='string'&&isAbsolute(value);
const canonical=(value:unknown):value is string=>absolute(value)&&value.length<=4096&&!value.includes('\0')&&resolve(value)===value;
const within=(parent:string,path:string)=>{const suffix=relative(parent,path);return suffix===''||(!isAbsolute(suffix)&&suffix!=='..'&&!suffix.startsWith('..'+sep));};
export const maximumNativeUnionBranches=4;
export type RootConfigPolicy={maxUnionBranches?:2|3|4};
export function validLibraryRoot(value:unknown,{maxUnionBranches=2}:RootConfigPolicy={}):value is LibraryRoot{
 if(!Number.isSafeInteger(maxUnionBranches)||maxUnionBranches<2||maxUnionBranches>maximumNativeUnionBranches)return false;
 if(!object(value)||!id(value.id)||value.purpose!=='library'||!['track','audiobook'].includes(String(value.kind)))return false;
 if(value.identityMode===undefined)return exact(value,['id','kind','purpose','canonicalPath','mountPath','expectedFilesystemUuid'])&&absolute(value.canonicalPath)&&absolute(value.mountPath)&&typeof value.expectedFilesystemUuid==='string'&&/^[a-f0-9-]{4,128}$/i.test(value.expectedFilesystemUuid);
 if(value.identityMode!=='native-union-v1'||!exact(value,['id','kind','purpose','identityMode','branches'])||!Array.isArray(value.branches)||(value.branches.length<2||value.branches.length>maxUnionBranches))return false;
 // Deployment policy is exactly two independently attested leaves. Changing
 // this small bound is an explicit source-set policy review, not a fallback.
 const branches=value.branches;
 if(branches.some(branch=>!object(branch)||!exact(branch,['id','canonicalPath','mountPath','expectedFilesystemUuid'])||!id(branch.id)||!canonical(branch.canonicalPath)||!canonical(branch.mountPath)||branch.mountPath===sep||!within(branch.mountPath,branch.canonicalPath)||libraryPathExcluded(branch.canonicalPath)||typeof branch.expectedFilesystemUuid!=='string'||!/^[a-f0-9-]{4,128}$/i.test(branch.expectedFilesystemUuid)))return false;
 return branches.every((a,i)=>branches.every((b,j)=>i===j||a.id!==b.id&&!within(a.canonicalPath,b.canonicalPath)&&!within(b.canonicalPath,a.canonicalPath)));
}
export function parseRootConfig(bytes:Buffer,policy:RootConfigPolicy={}):LibraryRoot[]|undefined{
 try{
  if(bytes.length>64*1024)return undefined;
  const roots:unknown=JSON.parse(bytes.toString('utf8'));
  if(!Array.isArray(roots)||roots.length>32||!roots.every(root=>validLibraryRoot(root,policy))||new Set(roots.map(root=>root.id)).size!==roots.length)return undefined;
  // Native attestation IDs must remain unambiguous across the entire config.
  const identities=roots.flatMap(nativeLibraryRoots);
  if(new Set(identities.map(root=>root.id)).size!==identities.length)return undefined;
  return roots;
 }catch{return undefined;}
}
