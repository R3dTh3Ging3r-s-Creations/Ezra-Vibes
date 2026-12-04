import {createHash} from 'node:crypto';
import type {PreparedPart} from './embedded-book-preparation.js';

export const maxGroupedBookBytes=4*1024**3;
const maxGroupBytes=512*1024**2,manifestBytes=45*1024,groupManifestBytes=48_500;
export const maxGroupedChapterBytes=2*1024**3;
export type BookDownloadGroup={id:string;index:number;parts:PreparedPart[];bytes:number};
export type OfflineGroupBinding={bookId:string;revision:string;index:number;total:number};
const length=(part:PreparedPart)=>part.chunks.reduce((n,c)=>n+c.size,0);
const signatureSize=(id:string,parts:readonly PreparedPart[],group?:OfflineGroupBinding)=>
 Buffer.byteLength(JSON.stringify({id,kind:'book',parts,...(group?{group}:{})}));

export function offlineGroupId(bookId:string,revision:string,index:number){
 const hex=createHash('sha256').update(JSON.stringify(['offline-chapter-group-v1',bookId,revision,index])).digest('hex');
 return hex.slice(0,8)+'-'+hex.slice(8,12)+'-5'+hex.slice(13,16)+'-8'+hex.slice(17,20)+'-'+hex.slice(20,32);
}

/** Keep the existing selection and lease for books that fit comfortably. */
export function planBookDownloadGroups(bookId:string,revision:string,parts:readonly PreparedPart[],thresholdBytes=1024**3):BookDownloadGroup[]|null {
 if(!parts.length)return null;
 const total=parts.reduce((n,p)=>n+length(p),0);
 if(total<=thresholdBytes&&signatureSize(bookId,parts)<=manifestBytes)return null;
 if(!Number.isSafeInteger(total)||total>maxGroupedBookBytes)throw Error('Audiobook exceeds download limit');
 const target=Math.max(...parts.map(length),Math.min(maxGroupBytes,thresholdBytes));
 const groups:BookDownloadGroup[]=[];
 const groupFor=(index:number):BookDownloadGroup=>({id:offlineGroupId(bookId,revision,index),index,parts:[],bytes:0});
 let current=groupFor(0);
 for(const part of parts){
  const bytes=length(part);
  if(bytes<1||bytes>maxGroupedChapterBytes)throw Error('Audiobook chapter exceeds download limit');
  const fits=(group:BookDownloadGroup)=>group.bytes+bytes<=target&&
   signatureSize(group.id,[...group.parts,part],{bookId,revision,index:group.index,total:256})<=groupManifestBytes;
  if(!fits(current)){
   if(!current.parts.length)throw Error('Audiobook chapter exceeds manifest limit');
   groups.push(current);current=groupFor(groups.length);
  }
  if(!fits(current))throw Error('Audiobook chapter exceeds manifest limit');
  current.parts.push(part);current.bytes+=bytes;
 }
 groups.push(current);
 return groups;
}
