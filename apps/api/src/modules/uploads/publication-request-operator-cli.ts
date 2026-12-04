import {pathToFileURL} from 'node:url';
import {ScanAdmissionGate,scanMaintenanceTokenFromEnvironment} from '../library/scan-maintenance.js';
import {createDatabasePool} from '../../db/pool.js';
import {createConfiguredPublicationRequestWorker,selectPublication} from './publication-operator.js';
import {audiobookPublicationOperatorEnabled,resumableRuntimeEnabled} from './resumable-runtime.js';

export async function runOnePublicationRequest(args:readonly string[],environment=process.env){
 new ScanAdmissionGate(scanMaintenanceTokenFromEnvironment(environment)).admit(()=>undefined);
 const {reviewId:requestId}=selectPublication('track',args);
 if(environment.MEDIA_ADMIN_PUBLICATION_REQUEST_OPERATOR_ENABLED!=='true')
  throw Error('Explicit publication request operator is disabled');
 if(!resumableRuntimeEnabled(environment)||
    (environment.MEDIA_RESUMABLE_UPLOAD_PUBLICATION_ENABLED!=='true'&&!audiobookPublicationOperatorEnabled(environment))||
    !environment.DATABASE_URL)
  throw Error('Protected publication configuration is incomplete');
 const database=createDatabasePool(environment.DATABASE_URL);
 try{
  return {requestId,...await createConfiguredPublicationRequestWorker(database,environment).executeExplicitly(requestId)};
 }finally{await database.end();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 void runOnePublicationRequest(process.argv.slice(2)).then(result=>{
  process.stdout.write(JSON.stringify(result)+'\n');
  if(result.state!=='completed')process.exitCode=1;
 }).catch(()=>{
  process.stderr.write('Publication request not confirmed. Do not retry an admitted operation without reconciliation.\n');
  process.exitCode=1;
 });
}
