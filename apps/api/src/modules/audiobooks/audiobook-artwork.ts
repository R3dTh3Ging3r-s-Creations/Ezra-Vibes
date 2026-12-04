import type {Pool} from 'pg';
import type {LibraryRoot} from '../library/scanner.js';
import {openSecureLibrarySource,type SecureSourceOpener} from '../media/media-delivery.js';

import {readVerifiedEmbeddedArtwork,scannedArtworkHash} from '../media/music-artwork.js';

export interface AudiobookArtwork {bytes:Buffer;mime:'image/jpeg'|'image/png'|'image/webp'}
const maxArtworkBytes=2*1024*1024;
const maxSourceRows=32;
const maxDirectories=2;
const maxEmbeddedAttempts=2;
type ArtworkSource={
 id:string;root_id:string;relative_path:string;content_hash:string|null;artwork_reference:string|null;book_root:boolean;
};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// These are fixed local names, never supplied by a request or read from tags.
// Limit negative lookups: each secure open revalidates the mounted filesystem.
const coverNames=['cover.jpg','folder.jpg','front.jpg','cover.png','cover.jpeg','folder.png','front.png','cover.webp'] as const;

function sourceDirectory(path:unknown):string[]|null {
 if(typeof path!=='string'||!path||path.length>4096||path.startsWith('/')||path.includes('\\')||path.includes('\0'))return null;
 const parts=path.split('/');
 if(parts.some(part=>!part||part==='.'||part==='..'||part.includes(':')))return null;
 return parts.slice(0,-1);
}
function imageMime(bytes:Buffer):AudiobookArtwork['mime']|null {
 if(bytes.length>=8&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
 if(bytes.length>=3&&bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff)return 'image/jpeg';
 if(bytes.length>=12&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')return 'image/webp';
 return null;
}

/** Sidecar lookup is restricted to catalog-owned local directories; the caller
 * is responsible for requiring Members access and private, nosniff responses. */
export class AudiobookArtworkService {
 private readonly roots:Map<string,LibraryRoot>;
 private active=0;
 private readonly waiting:Array<(granted:boolean)=>void>=[];
 private readonly pending=new Map<string,Promise<AudiobookArtwork|null>>();
 constructor(private readonly database:Pool,roots:readonly LibraryRoot[],private readonly opener:SecureSourceOpener=openSecureLibrarySource){
  this.roots=new Map();
  for(const root of roots){
   if(root.kind!=='audiobook'||root.purpose!=='library')continue;
   if(this.roots.has(root.id))throw Error('Duplicate audiobook root');
   this.roots.set(root.id,{...root});
  }
 }

 private async acquire():Promise<boolean>{
  if(this.active<3){this.active++;return true;}
  if(this.waiting.length>=32)return false;
  return new Promise(resolve=>{
   let finished=false;
   const grant=(value:boolean)=>{if(finished)return;finished=true;clearTimeout(timer);resolve(value);};
   const timer=setTimeout(()=>{const index=this.waiting.indexOf(grant);if(index>=0)this.waiting.splice(index,1);grant(false);},10000);
   timer.unref?.();this.waiting.push(grant);
  });
 }
 private release(){const next=this.waiting.shift();if(next)next(true);else this.active--;}
 async get(bookId:string):Promise<AudiobookArtwork|null>{
  if(typeof bookId!=='string'||!uuid.test(bookId)||!this.roots.size)return null;
  const key=bookId.toLowerCase(),existing=this.pending.get(key);if(existing)return existing;
  const task=(async()=>{if(!await this.acquire())return null;try{return await this.lookup(key);}finally{this.release();}})();
  this.pending.set(key,task);
  try{return await task;}finally{if(this.pending.get(key)===task)this.pending.delete(key);}
 }
 private async sources(bookId:string):Promise<ArtworkSource[]>{
  // An item may have identical bytes in unrelated books or folders. Without a
  // durable book-to-source occurrence binding, guessing a folder can display
  // another book's artwork, so admit only unambiguous present occurrences.
  const result=await this.database.query<ArtworkSource>(`SELECT f.id,f.root_id,f.relative_path,
      m.content_sha256 AS content_hash,m.metadata#>>'{artwork,0,reference}' AS artwork_reference,
      EXISTS(SELECT 1 FROM audiobook_group_aliases a WHERE a.book_id=$1 AND a.root_id=f.root_id) AS book_root
    FROM source_files f JOIN media_items m ON m.id=f.media_item_id
    WHERE f.present=true AND m.kind='audiobook' AND m.availability='ready' AND f.root_id=ANY($2::text[])
      AND EXISTS (SELECT 1 FROM audiobook_chapter_sources cs WHERE cs.book_id=$1 AND cs.media_item_id=f.media_item_id)
      AND NOT EXISTS (SELECT 1 FROM audiobook_chapter_sources cs2 WHERE cs2.media_item_id=f.media_item_id AND cs2.book_id<>$1)
      AND NOT EXISTS (SELECT 1 FROM source_files f2 WHERE f2.media_item_id=f.media_item_id AND f2.present=true AND f2.root_id=ANY($2::text[]) AND f2.id<>f.id)
    ORDER BY f.root_id,f.relative_path LIMIT $3`,[bookId,[...this.roots.keys()],maxSourceRows]);
  return result.rows.slice(0,maxSourceRows);
 }

 private async lookup(bookId:string):Promise<AudiobookArtwork|null>{
  const rows=await this.sources(bookId);
  const directories:Array<{root:LibraryRoot;parts:string[]}>=[];
  const seen=new Set<string>();
  const add=(root:LibraryRoot,parts:string[])=>{
   const key=JSON.stringify([root.id,parts]);
   if(!seen.has(key)&&directories.length<maxDirectories){seen.add(key);directories.push({root,parts});}
  };
  for(const source of rows){
   const root=this.roots.get(source.root_id),parts=sourceDirectory(source.relative_path);
   if(!root||!parts)continue;
   add(root,parts);
   if(parts.length&&/^(?:disc|disk|cd|part|pt)[\s._-]*\d+$/i.test(parts.at(-1)!))add(root,parts.slice(0,-1));
   if(directories.length>=maxDirectories)break;
  }
  for(const {root,parts} of directories){
   if(!await this.directoryBelongsToBook(bookId,root,parts))continue;
   for(const name of coverNames){
    const artwork=await this.read(root,[...parts,name].join('/'));
    if(!artwork)continue;
    // A scan or review may have changed the mapping while the file was read.
    if(await this.directoryBelongsToBook(bookId,root,parts))return artwork;
    break;
   }
  }
  // A sidecar chosen for the book is authoritative. Only if none is
  // available, consider a scanner-pinned image from a unique book source.
  let attempts=0;
  for(const source of rows){
   const root=this.roots.get(source.root_id),hash=scannedArtworkHash(source.artwork_reference);
   if(!root||!source.book_root||!sourceDirectory(source.relative_path)||!hash||
    !source.content_hash||!/^[a-f0-9]{64}$/.test(source.content_hash))continue;
   if(++attempts>maxEmbeddedAttempts)break;
   const artwork=await readVerifiedEmbeddedArtwork(root,source.relative_path,hash,source.content_hash,this.opener,async()=>{
    const latest=await this.sources(bookId);
    return latest.some(item=>item.book_root&&item.id===source.id&&item.root_id===source.root_id&&
     item.relative_path===source.relative_path&&item.content_hash===source.content_hash&&item.artwork_reference===source.artwork_reference);
   });
   if(artwork)return artwork;
  }
  return null;
 }

 /** This is a conservative check against indexed, currently present sources;
  * unsupported or not-yet-scanned audio files cannot be inferred from the DB.
  * Rechecking after the read detects changed mappings without holding the
  * global reconciliation lock across potentially slow filesystem operations. */
 private async directoryBelongsToBook(bookId:string,root:LibraryRoot,parts:readonly string[]):Promise<boolean>{
  const prefix=parts.length?`${parts.join('/')}/`:'';
  const result=await this.database.query<{safe:boolean}>(`SELECT
    EXISTS (SELECT 1 FROM audiobook_group_aliases a WHERE a.book_id=$1 AND a.root_id=$2)
    AND EXISTS (
      SELECT 1 FROM source_files f WHERE f.root_id=$2 AND f.present=true AND starts_with(f.relative_path,$3)
        AND EXISTS (SELECT 1 FROM audiobook_chapter_sources cs WHERE cs.media_item_id=f.media_item_id AND cs.book_id=$1)
    )
    AND NOT EXISTS (
      SELECT 1 FROM source_files f WHERE f.root_id=$2 AND f.present=true AND starts_with(f.relative_path,$3)
        AND (NOT EXISTS (SELECT 1 FROM audiobook_chapter_sources cs WHERE cs.media_item_id=f.media_item_id AND cs.book_id=$1)
          OR EXISTS (SELECT 1 FROM audiobook_chapter_sources cs2 WHERE cs2.media_item_id=f.media_item_id AND cs2.book_id<>$1))
    ) AS safe`,[bookId,root.id,prefix]);
  return result.rows[0]?.safe===true;
 }

 private async read(root:LibraryRoot,path:string):Promise<AudiobookArtwork|null>{
  let opened:Awaited<ReturnType<SecureSourceOpener>>|undefined;
  try{
   opened=await this.opener(root,path);
   const {handle,size}=opened;
   if(!Number.isSafeInteger(size)||size<1||size>maxArtworkBytes)return null;
   const before=await handle.stat();
   if(!before.isFile()||before.size!==size)return null;
   // The one extra byte detects a file that grew after its initial size check.
   const buffer=Buffer.alloc(size+1);let offset=0;
   while(offset<buffer.length){
    const {bytesRead}=await handle.read(buffer,offset,buffer.length-offset,offset);
    if(!Number.isSafeInteger(bytesRead)||bytesRead<0||bytesRead>buffer.length-offset)return null;
    if(bytesRead===0)break;
    offset+=bytesRead;
   }
   if(offset!==size)return null;
   const after=await handle.stat();
   if(!after.isFile()||after.size!==size||after.dev!==before.dev||after.ino!==before.ino||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs)return null;
   const bytes=buffer.subarray(0,size),mime=imageMime(bytes);
   return mime?{bytes,mime}:null;
  }catch{return null;}
  finally{await opened?.handle.close().catch(()=>{});}
 }
}
