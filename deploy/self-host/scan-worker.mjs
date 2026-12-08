import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {readFile} from 'node:fs/promises';
import pg from '../audio/apps/api/node_modules/pg/esm/index.mjs';
import {scanDiagnostic} from './scan-diagnostic.mjs';
import {scanRoot} from '../audio/apps/api/dist/modules/library/portable-scan.js';
import {libraryRootsFromEnvironment} from '../audio/apps/api/dist/modules/library/library-config.js';

const roots = libraryRootsFromEnvironment({MEDIA_LIBRARY_ROOTS_FILE:'/etc/ezra-vibes/library-roots.json'});
if (!roots?.length) throw Error('Missing or invalid scan root configuration.');
const pool = new pg.Pool({connectionString:(await readFile('/etc/ezra-vibes/scan-db-url','utf8')).trim(),
  connectionTimeoutMillis:10000,max:6});
const lockKey = [121005,571];
const shutdown = new AbortController();
for (const signal of ['SIGTERM','SIGINT']) process.once(signal,()=>shutdown.abort());
async function execute(job,signal) {
  const root = roots.find(r=>r.id===job.root_id);
  try {
    if (!root) throw Object.assign(Error('Root configuration changed'),{code:'invalid_scan_settings',resumable:false});
    const result = await scanRoot({pool,root,jobId:job.id,actorId:job.actor_id,signal,
      onProgress: async ({checked,added,updated,skipped})=>{
        const r = await pool.query(`UPDATE vibes_library_scans SET checked=$3,added=$4,updated=$5,skipped=$6,
          updated_at=now() WHERE id=$1 AND run_id=$2`,[job.id,job.run_id,checked,added,updated,skipped]);
        if (!r.rowCount) throw Object.assign(Error('Worker superseded'),{code:'scan_interrupted'});
      }});
    await pool.query(`UPDATE vibes_library_scans SET status='finished',run_id=NULL,reason=NULL,resumable=false,
      checked=$3,added=$4,updated=$5,skipped=$6,updated_at=now() WHERE id=$1 AND run_id=$2`,
      [job.id,job.run_id,result.checked,result.added,result.updated,result.skipped]);
  } catch(error) {
    const diagnostic = scanDiagnostic(error,signal.aborted);
    console.error('Scan stopped',job.id,JSON.stringify(diagnostic));
    await pool.query(`UPDATE vibes_library_scans SET status='stopped',run_id=NULL,reason=$3,
      resumable=$4,updated_at=now() WHERE id=$1 AND run_id=$2`, [job.id,job.run_id,diagnostic.reason,error.resumable!==false]);
  }
}

async function work(ids) {
  // The session lock spans traversal. On worker death PostgreSQL releases it.
  // A replacement can recover the same job and its committed receipt.
  const client=await pool.connect();
  const connectionLost = new AbortController();
  const signal=AbortSignal.any([shutdown.signal,connectionLost.signal]);
  const lost=()=>connectionLost.abort();
  client.once('error',lost);
  let held=false;
  try {
    held=(await client.query('SELECT pg_try_advisory_lock($1,$2) AS held',lockKey)).rows[0].held;
    if (!held) return;
    await client.query("UPDATE vibes_library_scans SET status='queued',run_id=NULL,updated_at=now() WHERE status='scanning'");
    while (!signal.aborted) {
      const {rows:[job]}=await client.query(`UPDATE vibes_library_scans SET status='scanning',run_id=$1,updated_at=now()
        WHERE id=(SELECT id FROM vibes_library_scans WHERE status='queued' ORDER BY created_at,id LIMIT 1)
        RETURNING id,root_id,actor_id,run_id`,[randomUUID()]);
      if (job) await execute(job,signal);
      else if (ids) return;
      else await delay(1500,undefined,{signal}).catch(()=>{});
    }
  } finally {
    client.removeListener('error',lost);
    try {if (held && !connectionLost.signal.aborted) await client.query('SELECT pg_advisory_unlock($1,$2)',lockKey);}
    finally {client.release(connectionLost.signal.aborted);}
  }
}

async function main(){
  let ids;
  if (process.argv[2]==='once'){
    const {rows:[owner]}=await pool.query("SELECT id FROM profiles WHERE role='admin'");
    if (!owner) throw Error('Create the owner first.');
    const result=await pool.query("SELECT vibes_submit_scan($1,$2,'both',$3,$4) AS ids",
      [owner.id,randomUUID(),roots.map(r=>r.id),roots.map(r=>r.kind==='track'?'music':'audiobooks')]);
    ids=result.rows[0].ids;
  }
  while (!shutdown.signal.aborted){
    await work(ids);
    if (ids){
      const result=await pool.query('SELECT root_id,status,checked,added,updated,skipped,reason FROM vibes_library_scans WHERE id=ANY($1::uuid[])',[ids]);
      if (result.rows.every(row=>['finished','stopped'].includes(row.status))){
        console.log(JSON.stringify(result.rows));
        if (result.rows.some(row=>row.status==='stopped'))process.exitCode=1;
        return;
      }
    }
    await delay(1500,undefined,{signal:shutdown.signal}).catch(()=>{});
  }
  if(ids)process.exitCode=1;
}
try{await main();}catch(error){console.error('Scan worker unavailable',JSON.stringify(scanDiagnostic(error)));process.exitCode=1;}
finally{await pool.end();}
