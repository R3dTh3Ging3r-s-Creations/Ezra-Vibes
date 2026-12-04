import {pathToFileURL} from 'node:url';
import {publishSelectedUpload,selectPublication} from './publication-operator.js';

/** No network listener. Accepts exactly one approved UUID, never a path or root. */
export async function publishOneApprovedAudiobookGroup(args:readonly string[],environment=process.env){
 const result=await publishSelectedUpload(selectPublication('audiobook',args),environment);
 if(result.kind!=='audiobook')throw Error('Unexpected publication receipt');
 return {groupId:result.reviewId,bookId:result.bookId,partCount:result.partCount,state:result.state};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 void publishOneApprovedAudiobookGroup(process.argv.slice(2)).then(result=>process.stdout.write(JSON.stringify(result)+'\n')).catch(()=>{
  process.stderr.write('Audiobook publication was not confirmed. Preserve promoted and staged files and reservations.\n');
  process.exitCode=1;
 });
}
