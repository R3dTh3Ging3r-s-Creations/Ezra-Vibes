import {createHash} from 'node:crypto';
import {open,rm} from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run=promisify(execFile),path='/work/input';
const size=Number(process.argv[2]),hash=process.argv[3];
const end=performance.now()+15000;
let child;
const expire=()=>{
 child?.kill('SIGKILL');process.stdin.destroy();
 // A Docker attach pipe can keep stdin's iterator pending after destroy.
 // Unlink the private input and terminate instead of waiting on that iterator.
 void rm(path,{force:true}).finally(()=>process.exit(1));
};
const timer=setTimeout(expire,15000);process.once('SIGTERM',expire);
let handle;
try{
 if(!Number.isSafeInteger(size)||size<1||size>32*1024*1024||!/^[a-f0-9]{64}$/.test(hash??''))throw Error();
 const version=await run('/usr/bin/fpcalc',['-version'],{timeout:Math.min(2000,end-performance.now()),maxBuffer:4096,env:{PATH:'/usr/bin:/bin',TMPDIR:'/work'}});
 if(!/^fpcalc version 1\.5\.1 /m.test(version.stdout))throw Error();
 handle=await open(path,'wx',0o600);const digest=createHash('sha256');let bytes=0;
 for await(const chunk of process.stdin){
  bytes+=chunk.length;if(bytes>size||performance.now()>=end)throw Error();digest.update(chunk);
  for(let offset=0;offset<chunk.length;){const result=await handle.write(chunk,offset,chunk.length-offset);if(!result.bytesWritten)throw Error();offset+=result.bytesWritten;}
 }
 await handle.close();handle=undefined;
 if(bytes!==size||digest.digest('hex')!==hash||performance.now()>=end)throw Error();
 // No chunk mode: fpcalc reports the full container duration from its local
 // FFmpeg reader while fingerprinting only the first 120 seconds of audio.
 const pending=run('/usr/bin/fpcalc',['-json','-length','120',path],{
  timeout:Math.max(1,Math.floor(end-performance.now())),killSignal:'SIGKILL',maxBuffer:64*1024,
  env:{PATH:'/usr/bin:/bin',TMPDIR:'/work'},
 });child=pending.child;
 const {stdout}=await pending;
 const value=JSON.parse(stdout);
 if(!value||typeof value!=='object'||Object.keys(value).sort().join(',')!=='duration,fingerprint'||
  typeof value.fingerprint!=='string'||value.fingerprint.length<1||value.fingerprint.length>64*1024||!/^[A-Za-z0-9_-]+$/.test(value.fingerprint)||
  typeof value.duration!=='number'||!Number.isFinite(value.duration)||value.duration<=0||value.duration>86400||performance.now()>=end)throw Error();
 process.stdout.write(JSON.stringify({fingerprint:value.fingerprint,durationSeconds:value.duration}));
}catch{process.exitCode=1;}
finally{clearTimeout(timer);process.off('SIGTERM',expire);child?.kill('SIGKILL');await handle?.close().catch(()=>{});await rm(path,{force:true}).catch(()=>{process.exitCode=1;});}
