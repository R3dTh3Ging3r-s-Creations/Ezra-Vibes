import {parentPort, workerData} from 'node:worker_threads';
import {DatabaseSync} from 'node:sqlite';
import {evidence,enroll,classify,comparisons} from './identify-evidence.mjs';

const {path,base,genreModule,related} = workerData;
const genres = await import(genreModule);
const db = new DatabaseSync(path);
db.exec('PRAGMA busy_timeout=5000');
// Without external services, unmatched tracks go directly to owner review.
function syncMode() {
  db.exec(workerData.lookup
    ? "UPDATE jobs SET state='fingerprint',reason=NULL,version=version+1 WHERE state='review' AND reason='local'"
    : "UPDATE jobs SET state='review',reason='local',lease=NULL,version=version+1 WHERE state IN ('queued','running','fingerprint')");
}
let suggest;
parentPort.on('message',({rows,revision})=>{
  try {
    const index=evidence(rows,base,genres);
    enroll(db,index.missing,base,revision);
    syncMode();
    suggest=index.suggest;
    const result=comparisons(rows,index.missing,related,genres.fileGenres,suggest);
    parentPort.postMessage({revision,...result});
  } catch {
    parentPort.postMessage({failed:true});
  }
});
setInterval(()=>{
  if (suggest) {
    try {if (!workerData.lookup) syncMode(); classify(db,suggest);}
    catch {parentPort.postMessage({failed:true});}
  }
},10000);
