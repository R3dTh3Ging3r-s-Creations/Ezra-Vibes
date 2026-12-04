import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {createDatabasePool} from './db/pool.js';
import {readGroupingPublisherDatabase,readGroupingPublisherManifest} from './modules/library/grouping-publisher-manifest.js';
import {openManagedGroupingScanner} from './modules/library/managed-grouping-scanner.js';
import {currentScanCachePolicy} from './modules/library/scan-cache-runtime.js';
import {ScanAdmissionGate,ScanMaintenanceError,scanMaintenanceTokenFromEnvironment} from './modules/library/scan-maintenance.js';

const abort=new AbortController();
let database:ReturnType<typeof createDatabasePool>|undefined;
let scanner:Awaited<ReturnType<typeof openManagedGroupingScanner>>|undefined;
const stop=()=>{abort.abort();};
for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,stop);
try{
 // A supervised held restart refuses before manifest or credential access.
 new ScanAdmissionGate(scanMaintenanceTokenFromEnvironment(process.env)).admit(()=>undefined);
 const args=process.argv.slice(2);
 if((args.length!==2&&args.length!==3)||args[0]!=='--manifest'||!args[1]||(args.length===3&&args[2]!=='--resume'))
  throw Error('A protected launch manifest and optional resume flag are required');
 const manifest=await readGroupingPublisherManifest(args[1]);
 // External, normal migration pre-start checks the database ledger; this
 // executable additionally refuses a 046-only/different package before
 // opening credentials, without granting the runtime access to the ledger.
 const migration=await readFile(new URL('./db/migrations/047_oversized_review_seal.sql',import.meta.url));
 if(createHash('sha256').update(migration).digest('hex')!==manifest.migrationSha256||
    currentScanCachePolicy()!==manifest.parserPolicy)throw Error('Grouping package identity does not match the manifest');
 abort.signal.throwIfAborted();
 const connectionString=await readGroupingPublisherDatabase(manifest.databaseSecretFile,manifest.scannerRole);
 abort.signal.throwIfAborted();
 // A supervised standalone process gets no implicit psql/pg location,
 // options or secret overrides from its inherited environment.
 for(const key of Object.keys(process.env))if(/^PG[A-Z_]/.test(key))delete process.env[key];
 database=createDatabasePool(connectionString);
 database.on('error',stop);
 scanner=await openManagedGroupingScanner({database,root:manifest.root,actorId:manifest.actorId,
  scannerRole:manifest.scannerRole,parserVersion:manifest.parserPolicy});
 abort.signal.throwIfAborted();
 const started=args.length===3?await scanner.resume():await scanner.start();
 let status=started;
 while(status.status==='running'){
  await delay(500,undefined,{signal:abort.signal});
  const current=await scanner.status(started.id);
  if(!current)throw Error('Grouping publication status unavailable');
  status=current;
 }
 if(status.status!=='completed')throw Error('Grouping publication did not finish');
 process.stdout.write(JSON.stringify({status:status.status,jobId:status.id,epoch:status.epoch})+'\n');
}catch(error){
 process.stderr.write(error instanceof ScanMaintenanceError?'Dedicated grouping publisher is paused for scan maintenance\n':'Dedicated grouping publisher did not complete\n');process.exitCode=abort.signal.aborted?130:1;
}finally{
 try{await scanner?.close();}catch{process.exitCode=1;}
 try{await database?.end();}catch{process.exitCode=1;}
 for(const signal of ['SIGINT','SIGTERM'] as const)process.removeListener(signal,stop);
}
