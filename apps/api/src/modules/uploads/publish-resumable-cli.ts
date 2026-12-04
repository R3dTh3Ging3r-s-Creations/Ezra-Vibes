import {pathToFileURL} from 'node:url';
import {publishSelectedUpload,selectPublication} from './publication-operator.js';

/** No network listener. Accepts exactly one approved UUID, never a path or root. */
export async function publishOneApprovedUpload(args:readonly string[],environment=process.env){
 const result=await publishSelectedUpload(selectPublication('track',args),environment);
 if(result.kind!=='track')throw Error('Unexpected publication receipt');
 return {reviewId:result.reviewId,mediaId:result.mediaId,state:result.state};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 void publishOneApprovedUpload(process.argv.slice(2)).then(result=>process.stdout.write(JSON.stringify(result)+'\n')).catch(()=>{
  process.stderr.write('Resumable upload publication was not confirmed. Preserve staged files and reservations.\n');
  process.exitCode=1;
 });
}
