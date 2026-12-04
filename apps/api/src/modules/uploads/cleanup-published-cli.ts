import {pathToFileURL} from 'node:url';
import {createDatabasePool} from '../../db/pool.js';
import {openResumableRuntime,resumableRuntimeEnabled} from './resumable-runtime.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function cleanupOnePublishedUpload(args:readonly string[],environment=process.env){
 const [reviewId]=args;
 if(args.length!==1||!reviewId||!uuid.test(reviewId))throw Error('Expected one published upload review ID');
 if(!resumableRuntimeEnabled(environment)||environment.MEDIA_RESUMABLE_UPLOAD_PUBLISHED_CLEANUP_ENABLED!=='true')throw Error('Published upload cleanup is disabled');
 const db=createDatabasePool(environment.DATABASE_URL);
 try{
  const runtime=await openResumableRuntime(db,environment);
  if(!runtime.cleanupPublishedResumableUpload)throw Error('Published upload cleanup is unavailable');
  return await runtime.cleanupPublishedResumableUpload(reviewId);
 }finally{await db.end();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 void cleanupOnePublishedUpload(process.argv.slice(2)).then(result=>process.stdout.write(JSON.stringify(result)+'\n')).catch(()=>{
  process.stderr.write('Published upload cleanup was not confirmed. Preserve catalog files and reservations.\n');
  process.exitCode=1;
 });
}
