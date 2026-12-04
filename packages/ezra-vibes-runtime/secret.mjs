import {constants} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {protectedAncestors,unchangedParents} from './custody.mjs';
const secretPath='/etc/ezra-vibes/database-url';
const fail=()=>{throw Error('Invalid database secret file');};
const stamp=s=>[s.dev,s.ino,s.uid,s.gid,s.mode,s.nlink,s.size,s.mtimeNs,s.ctimeNs].join(':');
// Fixed in production; path parameter is for isolated custody tests only.
export async function readDatabaseSecret(path=secretPath){
 const parents=await protectedAncestors(path),before=await lstat(path,{bigint:true});
 if(!before.isFile()||before.uid!==0n||before.nlink!==1n||!((before.mode&0o777n)===0o400n||((before.mode&0o777n)===0o440n&&before.gid===10001n))||before.size<1n||before.size>8192n)fail();
 const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 let bytes;try{
  if(stamp(before)!==stamp(await fd.stat({bigint:true})))fail();
  const buffer=Buffer.alloc(8193);let count=0;
  while(count<buffer.length){const r=await fd.read(buffer,count,buffer.length-count,null);if(!r.bytesRead)break;count+=r.bytesRead;}
  if(BigInt(count)!==before.size||stamp(before)!==stamp(await fd.stat({bigint:true}))||stamp(before)!==stamp(await lstat(path,{bigint:true})))fail();
  await unchangedParents(parents);bytes=buffer.subarray(0,count);
 }finally{await fd.close();}
 const value=new TextDecoder('utf-8',{fatal:true}).decode(bytes).replace(/\n$/,'');
 if(!value||/[\s\0]/.test(value)||!/^postgres(?:ql)?:\/\//.test(value))fail();
 return value;
}
