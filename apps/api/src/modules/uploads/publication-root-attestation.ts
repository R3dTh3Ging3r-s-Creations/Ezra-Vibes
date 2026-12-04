import {isNativeUnion,type NativeLibraryRoot} from '../library/root-config.js';
import {constants} from 'node:fs';
import {lstat,open,readFile,realpath} from 'node:fs/promises';
import {isAbsolute,join,resolve} from 'node:path';
import type {LibraryRoot} from '../library/scanner.js';
import type {MountIdentity} from '../library/mount-verifier.js';
import type {MountGenerationProbe} from './mount-generation.js';
import {ResumableUploadError} from './resumable-session-store.js';

export function publicationIdentity(root:LibraryRoot,info:{dev:number;ino:number},mount:MountIdentity|void):string{
 if(isNativeUnion(root))throw new ResumableUploadError('invalid');
 return JSON.stringify([root.expectedFilesystemUuid,String(info.dev),String(info.ino),mount?.mountId??'unattested']);
}

/** Experimental Linux-only identity and absence checks. Call under the
 * shared physical fence; external writers and mount changes are release gates. */
export async function publicationRootIdentity(root:LibraryRoot,verify:(root:NativeLibraryRoot)=>Promise<MountIdentity|void>,name?:string,probe?:MountGenerationProbe):Promise<{identity:string;absent:boolean;generation?:string}>{
 if(isNativeUnion(root)||process.platform!=='linux'||root.purpose!=='library'||!isAbsolute(root.canonicalPath)||!root.expectedFilesystemUuid||name!==undefined&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:mp3|m4a|aac|flac|wav|ogg|oga|opus|m4b)$/.test(name))throw new ResumableUploadError('invalid');
 const path=resolve(root.canonicalPath),before=await lstat(path),mount=await verify(root);if(!before.isDirectory()||before.isSymbolicLink()||await realpath(path)!==path)throw new ResumableUploadError();
 const fd=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{const info=await fd.stat();if(!info.isDirectory()||info.dev!==before.dev||info.ino!==before.ino)throw new ResumableUploadError();
  if(mount){const fdinfo=await readFile(`/proc/self/fdinfo/${fd.fd}`,'utf8');if(fdinfo.match(/^mnt_id:\s*(\d+)$/m)?.[1]!==mount.mountId)throw new ResumableUploadError();}
  let absent=true;if(name)try{await lstat(join(`/proc/self/fd/${fd.fd}`,name));absent=false;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const generation=probe?await probe(fd):undefined;
  const after=await lstat(path),latest=await verify(root);if(!after.isDirectory()||after.isSymbolicLink()||after.dev!==info.dev||after.ino!==info.ino||mount?.mountId!==latest?.mountId)throw new ResumableUploadError();
  return {identity:publicationIdentity(root,info,mount),absent,generation};
 }finally{await fd.close();}
}
