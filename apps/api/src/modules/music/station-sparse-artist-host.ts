import {constants} from 'node:fs';
import {lstat,mkdir,open,readFile,rename,statfs,unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {projectHostArtistAggregate} from './station-sparse-artist-project.js';
import {createPrivateSparseArtistWindow,type SparseArtistSnapshot,type SparseArtistWindow} from './station-sparse-artist-window.js';

const parent='/tmp',directory=parent+'/ezra-artist-observation',slot=directory+'/window.json';
const unavailable={state:'unavailable'} as const;
const cap=2_048, interval=300_100, lifetime=305_000, uid=10001;

async function namespaceEpoch(){
  if(process.platform!=='linux'||process.getuid?.()!==uid||process.getgid?.()!==uid)throw Error('Unavailable operator storage');
  const stat=await readFile('/proc/1/stat','utf8');
  const fields=stat.slice(stat.lastIndexOf(') ')+2).split(' ');
  if(!stat.startsWith('1 (')||!fields[19]||!/^[0-9]{1,20}$/.test(fields[19]))throw Error('Unavailable process generation');
  return fields[19];
}
async function privateDirectory(path:string){
  const d=await lstat(path);
  if(!d.isDirectory()||d.uid!==uid||d.gid!==uid||(d.mode&0o777)!==0o700)throw Error('Unavailable operator storage');
}
async function clearSlot(){
  try{await unlink(slot);}catch(error){if(!(error instanceof Error&&'code'in error&&error.code==='ENOENT'))throw error;}
}
async function publish(epoch:string,value:SparseArtistWindow){
  await privateDirectory(directory);
  if(value.state!=='available'){await clearSlot();return;}
  const payload=JSON.stringify({epoch,value});
  if(Buffer.byteLength(payload)>cap)throw Error('Unavailable operator window');
  const temporary=directory+'/.next-'+randomUUID();
  const file=await open(temporary,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
  try {
    try{await file.writeFile(payload);}finally{await file.close();}
    await rename(temporary,slot);
  }finally{await unlink(temporary).catch(()=>{});}
}

/** Called only by the server entrypoint after a valid opt-in policy. */
export async function startSparseArtistMaterializer(snapshot:()=>SparseArtistSnapshot|undefined){
  if(process.pid!==1)throw Error('Artist observation requires the container PID 1 entrypoint');
  const instance=await namespaceEpoch();
  await privateDirectory(parent);
  if((await statfs(parent)).type!==0x01021994)throw Error('Unavailable operator tmpfs');
  try{await mkdir(directory,{mode:0o700});}
  catch(error){if(!(error instanceof Error&&'code'in error&&error.code==='EEXIST'))throw error;}
  await privateDirectory(directory);
  await clearSlot();
  const epoch=Symbol(), window=createPrivateSparseArtistWindow();
  window.tick(epoch,snapshot());
  let pending:Promise<void>|undefined,last:SparseArtistWindow|undefined;
  const timer=setInterval(()=>{
    if(pending)return;
    pending=(async()=>{
      window.tick(epoch,snapshot());
      const next=window.read();
      if(next!==last){await publish(instance,next);last=next;}
    })().catch(async()=>{await clearSlot().catch(()=>{});}).finally(()=>{pending=undefined;});
  },interval);
  timer.unref();
  return async()=>{clearInterval(timer);await pending;await clearSlot();};
}

/** Fixed reader for the existing host operator; no caller path or payload. */
export async function readSparseArtistHostWindow():Promise<SparseArtistWindow>{
  try{
    const epoch=await namespaceEpoch();
    await privateDirectory(parent);await privateDirectory(directory);
    const file=await open(slot,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
      const initial=await file.stat();
      const age=Date.now()-initial.mtimeMs;
      if(!initial.isFile()||initial.uid!==uid||initial.gid!==uid||initial.nlink!==1||(initial.mode&0o777)!==0o600||
         initial.size<1||initial.size>cap||age<0||age>=lifetime)return unavailable;
      const data=Buffer.alloc(cap+1);
      const {bytesRead}=await file.read(data,0,data.length,0);
      const after=await file.stat();
      if(bytesRead!==initial.size||after.size!==initial.size||after.mtimeMs!==initial.mtimeMs||after.ctimeMs!==initial.ctimeMs)return unavailable;
      const raw:unknown=JSON.parse(data.subarray(0,bytesRead).toString('utf8'));
      if(!raw||typeof raw!=='object'||!('epoch'in raw)||raw.epoch!==epoch||!('value'in raw))return unavailable;
      return projectHostArtistAggregate(raw.value)??unavailable;
    }finally{await file.close();}
  }catch{return unavailable;}
}
