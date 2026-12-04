import {createHash} from 'node:crypto';
import {Worker} from 'node:worker_threads';

const maxBytes=2*1024*1024;
const maxEdge=2048;
const maxWorkers=2;
const validEdge=(n:number)=>Number.isSafeInteger(n)&&n>=1&&n<=maxEdge;
const checksum=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
export type CandidateImageClaim={checksum:string;width:number;height:number};
export type PreparedCandidateImage=CandidateImageClaim&{bytes:Buffer;mime:'image/png'};

/** Private intake primitive, not an endpoint or authorization decision. Use one
 * configured instance; calls over its budget fail without queueing bytes. */
export class CandidateImageValidator {
 private active=0;
 async prepare(input:Uint8Array,claim:CandidateImageClaim):Promise<PreparedCandidateImage|null>{
  if(!(input instanceof Uint8Array)||input.byteLength<1||input.byteLength>maxBytes||
   !claim||typeof claim.checksum!=='string'||!/^[a-f0-9]{64}$/.test(claim.checksum)||
   !validEdge(claim.width)||!validEdge(claim.height)||this.active>=maxWorkers)return null;
  // Copy before verifying and transferring. Never detach or normalize the
  // caller's buffer, and never hand a mutable source reference to the worker.
  const bytes=new Uint8Array(input);
  const width=claim.width,height=claim.height;
  if(checksum(bytes)!==claim.checksum)return null;
  this.active++;
  try{
   return await new Promise<PreparedCandidateImage|null>(resolve=>{
    const worker=new Worker(new URL('./candidate-image-worker.mjs',import.meta.url),{
     workerData:{bytes,width,height,maxBytes,maxEdge},transferList:[bytes.buffer],
     resourceLimits:{maxOldGenerationSizeMb:96,maxYoungGenerationSizeMb:12,stackSizeMb:4},
     execArgv:[],stdout:true,stderr:true,
    });
    worker.stdout?.resume();worker.stderr?.resume();
    let done=false;
    const finish=(value:PreparedCandidateImage|null)=>{
     if(done)return;done=true;clearTimeout(timer);
     void worker.terminate().then(()=>resolve(value),()=>resolve(null));
    };
    const timer=setTimeout(()=>finish(null),5000);
    worker.once('error',()=>finish(null));worker.once('exit',()=>finish(null));
    worker.once('message',(result:Partial<{width:number;height:number;bytes:Uint8Array}>|null)=>{
     if(!(result?.bytes instanceof Uint8Array)||result.bytes.byteLength<1||result.bytes.byteLength>maxBytes||
      typeof result.width!=='number'||!validEdge(result.width)||typeof result.height!=='number'||!validEdge(result.height)){finish(null);return;}
     const normalized=Buffer.from(result.bytes);
     finish({bytes:normalized,checksum:checksum(normalized),width:result.width,height:result.height,mime:'image/png'});
    });
   });
  }catch{return null;}
  finally{this.active--;}
 }
}
