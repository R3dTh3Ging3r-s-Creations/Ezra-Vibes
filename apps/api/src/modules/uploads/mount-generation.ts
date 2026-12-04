import {spawn} from 'node:child_process';
import {lstat,realpath,type FileHandle} from 'node:fs/promises';
import {ResumableUploadError} from './resumable-session-store.js';

const binary='/usr/local/libexec/ezra-mount-generation';
const boot=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const decimal=/^[1-9][0-9]{0,19}$/;
const unavailable=()=>new ResumableUploadError();
export type MountGenerationProbe=(directory:FileHandle)=>Promise<string>;
export type PublicationGenerations={root:string;quarantine:string};
export type PersistedGeneration={root_generation:string|null;quarantine_generation:string|null};
export function samePublicationGenerations(row:PersistedGeneration,generations?:PublicationGenerations):boolean{
 return row.root_generation===(generations?.root??null)&&row.quarantine_generation===(generations?.quarantine??null);
}

async function assertNativeHelper(directory:FileHandle){
 if(process.platform!=='linux'||directory.fd<0||await realpath(binary)!==binary)throw unavailable();
 const metadata=await lstat(binary);
 if(!metadata.isFile()||metadata.uid!==0||metadata.nlink!==1||(metadata.mode&0o777)!==0o555)throw unavailable();
}

export async function readMountGeneration(directory:FileHandle):Promise<string>{
 await assertNativeHelper(directory);
 return new Promise((resolve,reject)=>{
  const child=spawn(binary,[],{stdio:['ignore','pipe','ignore',directory.fd],env:{}});
  let text='',settled=false;
  const stop=(value?:string)=>{
   if(settled)return;settled=true;clearTimeout(timer);
   if(value)resolve(value);else{child.kill('SIGKILL');reject(unavailable());}
  };
  const timer=setTimeout(()=>stop(),2000);
  child.stdout?.setEncoding('utf8').on('data',value=>{text+=value;if(text.length>256)stop();});
  child.once('error',()=>stop());
  child.once('close',code=>{
   if(code!==0)return stop();
   try{
    const data=JSON.parse(text);
    if(!data||Object.keys(data).sort().join(',')!=='bootId,mountUniqueId,version'||data.version!==2||
     typeof data.bootId!=='string'||!boot.test(data.bootId)||typeof data.mountUniqueId!=='string'||!decimal.test(data.mountUniqueId)||
     BigInt(data.mountUniqueId)>0xffffffffffffffffn)return stop();
    stop(`v2:${data.bootId}:${data.mountUniqueId}`);
   }catch{stop();}
  });
 });
}

export type PromoteAudiobookDirectory=(source:FileHandle,target:FileHandle,staged:FileHandle,groupId:string)=>Promise<void>;
export const promoteAudiobookDirectory:PromoteAudiobookDirectory=async(source,target,staged,groupId)=>{
 await assertNativeHelper(source);
 await new Promise<void>((resolve,reject)=>{
  const child=spawn(binary,['promote-audiobook',groupId],{stdio:['ignore','ignore','ignore',source.fd,target.fd,staged.fd],env:{}});
  const timer=setTimeout(()=>child.kill('SIGKILL'),2000);
  child.once('error',()=>{clearTimeout(timer);reject(unavailable());});
  child.once('close',code=>{clearTimeout(timer);if(code===0)resolve();else reject(unavailable());});
 });
};
