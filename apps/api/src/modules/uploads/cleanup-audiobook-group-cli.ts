import {pathToFileURL} from 'node:url';
import {createDatabasePool} from '../../db/pool.js';
import {audiobookPublicationOperatorEnabled,openResumableRuntime} from './resumable-runtime.js';

const pattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function cleanupOnePublishedAudiobookGroup(args:readonly string[],environment=process.env){
 const [groupId]=args;
 if(args.length!==1||!groupId||!pattern.test(groupId))throw Error('Expected one published audiobook group ID');
 if(environment.MEDIA_RESUMABLE_AUDIOBOOK_CLEANUP_ENABLED!=='true'||!audiobookPublicationOperatorEnabled(environment))
  throw Error('Audiobook staging cleanup is disabled');
 const database=createDatabasePool(environment.DATABASE_URL);
 try{
  const runtime=await openResumableRuntime(database,environment,'audiobook-cleanup');
  if(!runtime.cleanupPublishedAudiobookGroup)throw Error('Audiobook staging cleanup is unavailable');
  return await runtime.cleanupPublishedAudiobookGroup(groupId);
 }finally{await database.end();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 void cleanupOnePublishedAudiobookGroup(process.argv.slice(2)).then(result=>process.stdout.write(JSON.stringify(result)+'\n')).catch(()=>{
  process.stderr.write('Audiobook staging cleanup was not confirmed. Preserve catalog bytes and all remaining staging.\n');
  process.exitCode=1;
 });
}
