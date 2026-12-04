import {hashResumableUpload} from './resumable-upload-hash';
import {uploadResumableFile,type UploadCheckpoint} from './resumable-upload-client';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const hash=/^[a-f0-9]{64}$/;
const maxFile=2*1024**3;
const endpoint='/api/uploads/resumable/audiobook-groups';
const key=(profile:string)=>'ezra-audio:book-upload:v1:'+profile;
type Chapter={name:string;size:number;contentHash:string;requestId:string;sessionId:string|null};
type Checkpoint={profile:string;requestId:string;chapters:Chapter[]};
export function readBookUpload(profile:string):Checkpoint|null{
 try{
  const raw=sessionStorage.getItem(key(profile));
  if(!raw||raw.length>8192)return null;
  const row=JSON.parse(raw) as Checkpoint;
  if(row?.profile!==profile||typeof row.requestId!=='string'||!uuid.test(row.requestId)||!Array.isArray(row.chapters)
    ||row.chapters.length<2||row.chapters.length>8||!row.chapters.every(c=>c&&typeof c.name==='string'&&c.name.length>0&&c.name.length<=255&&Number.isSafeInteger(c.size)&&c.size>0&&c.size<=maxFile
     &&typeof c.contentHash==='string'&&hash.test(c.contentHash)&&typeof c.requestId==='string'&&uuid.test(c.requestId)
     &&(c.sessionId===null||(typeof c.sessionId==='string'&&uuid.test(c.sessionId)))))return null;
  return row;
 }catch{return null;}
}
export function clearBookUpload(profile:string){sessionStorage.removeItem(key(profile));}
export class BookUploadMismatch extends Error {}

export async function submitBookUpload(profile:string,files:readonly File[],signal:AbortSignal,
 progress:(message:string,done:number,total:number)=>void,prior:Checkpoint|null){
 if(!uuid.test(profile)||files.length<2||files.length>8||files.some(f=>!f.name||f.name.length>255||f.size<1||f.size>maxFile))throw Error('Invalid chapters');
 if(prior&&(prior.chapters.length!==files.length||prior.chapters.some((c,i)=>c.name!==files[i]!.name||c.size!==files[i]!.size)))throw new BookUploadMismatch();
 const chapters:Chapter[]=[];
 for(const [index,file] of files.entries()){
  const earlier=prior?.chapters[index];
  const contentHash=await hashResumableUpload(file,{signal,onProgress:p=>progress('Checking chapter '+(index+1),p.hashedBytes,p.totalBytes)});
  if(earlier&&earlier.contentHash!==contentHash)throw new BookUploadMismatch();
  chapters.push(earlier??{name:file.name,size:file.size,contentHash,requestId:crypto.randomUUID(),sessionId:null});
 }
 const checkpoint:Checkpoint={profile,requestId:prior?.requestId??crypto.randomUUID(),chapters};
 function save(){
  signal.throwIfAborted();
  sessionStorage.setItem(key(profile),JSON.stringify(checkpoint));
 }
 async function send(path:string,status:number,body?:object){
  signal.throwIfAborted();
  const headers=new Headers({'X-Expected-Profile-Id':profile});
  if(body)headers.set('Content-Type','application/json');
  const response=await fetch(path,{method:'POST',headers,body:body?JSON.stringify(body):undefined,signal,credentials:'same-origin',mode:'same-origin',redirect:'error',cache:'no-store',referrerPolicy:'no-referrer'});
  if(response.status!==status)throw Error('Book request failed');
  return response.json();
 }
 // Persist all chapter identities before making any mutating request.
 save();
 const group=await send(endpoint,201,{partCount:files.length,requestId:checkpoint.requestId});
 if(!group||typeof group.id!=='string'||!uuid.test(group.id)||group.declaredParts!==files.length||!['open','sealed'].includes(group.state))throw Error('Invalid audiobook reservation');
 if(group.state==='open'){
  for(const [index,file] of files.entries()){
   const chapter=chapters[index]!;
   const partCheckpoint:UploadCheckpoint={profileId:profile,kind:'audiobook',...chapter};
   await uploadResumableFile({enabled:true,profileId:profile,kind:'audiobook',file,contentHash:chapter.contentHash,backupConfirmed:true,
    checkpoint:partCheckpoint,signal,bookPart:{groupId:group.id,ordinal:index+1},
    saveCheckpoint:next=>{chapter.sessionId=next.sessionId;save();},
    onProgress:p=>progress((p.committedBytes===p.totalBytes?'Verifying chapter ':'Uploading chapter ')+(index+1),p.committedBytes,p.totalBytes)});
  }
  const total=files.reduce((sum,file)=>sum+file.size,0);
  progress('Submitting audiobook for review',total,total);
  const receipt=await send(endpoint+'/'+group.id+'/seal',200,{});
  if(!receipt||receipt.id!==group.id||receipt.state!=='sealed'||receipt.declaredParts!==files.length||!hash.test(receipt.manifestSha256))throw Error('Invalid audiobook submission');
 }
 // A repeated declaration reports sealed when the previous seal response was lost.
 signal.throwIfAborted();
 clearBookUpload(profile);
}
