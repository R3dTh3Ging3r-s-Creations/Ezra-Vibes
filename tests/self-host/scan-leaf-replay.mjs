// Dedicated empty PostgreSQL test database, one generated PCM WAV per leaf.
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {mkdtemp,readFile,mkdir,writeFile,stat,rename,open,utimes} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import pg from '../../apps/api/node_modules/pg/esm/index.mjs';
import {migrate} from '../../apps/api/dist/db/migrate.js';
import {scanRoot} from '../../apps/api/dist/modules/library/portable-scan.js';

const database=new URL(process.env.VIBES_TEST_SCAN_DB);
if(database.hostname!=='127.0.0.1'||!/^\/vibes_qa_[a-z0-9_]+$/.test(database.pathname))throw Error('Requires a disposable localhost vibes_qa_* database');
const pool=new pg.Pool({connectionString:database.href});
const path=await mkdtemp(join(tmpdir(),'vibes-synthetic-replay-'));
function wav(tone){
 const data=Buffer.alloc(44+2000);
 data.write('RIFF');data.writeUInt32LE(data.length-8,4);data.write('WAVEfmt ',8);
 data.writeUInt32LE(16,16);data.writeUInt16LE(1,20);data.writeUInt16LE(1,22);
 data.writeUInt32LE(8000,24);data.writeUInt32LE(16000,28);data.writeUInt16LE(2,32);data.writeUInt16LE(16,34);
 data.write('data',36);data.writeUInt32LE(2000,40);
 for(let i=0;i<1000;i++)data.writeInt16LE(Math.round(1000*Math.sin(i*tone)),44+2*i);
 return data;
}
try{
 assert.equal((await pool.query("SELECT to_regclass('public.profiles') fixture")).rows[0].fixture,null);
 for(const suffix of ['owner','operator','publisher','invalidator']){
  const role='ezra_audio_grouping_'+suffix;
  if(!(await pool.query('SELECT 1 FROM pg_roles WHERE rolname=$1',[role])).rowCount)await pool.query('CREATE ROLE '+role+' NOLOGIN NOINHERIT');
 }
 await migrate(pool);
 const actorId=randomUUID(),jobId=randomUUID();
 await pool.query("INSERT INTO profiles(id,issuer,subject,role) VALUES($1,'fixture','owner','admin')",[actorId]);
 for(let n=0;n<8;n++){
  const dir=join(path,'leaf-'+n);await mkdir(dir);await writeFile(join(dir,'fixture.wav'),wav(n+1));
 }
 const root={id:'music',kind:'track',purpose:'library',canonicalPath:path,mountPath:path,expectedFilesystemUuid:'abcd'};
 let mountRevision;
 const scan=(id,limit)=>scanRoot({root,pool,actorId,jobId:id,environment:{VIBES_SCAN_MAX_ENTRIES:String(limit)},verifyMount:async()=>mountRevision});
 await assert.rejects(scan(jobId,8),{code:'entry_limit'});
 const leaves=(await pool.query('SELECT path FROM portable_scan_directories WHERE leaf_job=$1 ORDER BY path',[jobId])).rows;
 assert.ok(leaves.length>=2);
 assert.equal((await pool.query('SELECT count(*) FROM source_files')).rows[0].count,'0');
 const leaf=join(path,leaves[0].path),file=join(leaf,'fixture.wav');
 const dirStamp=(await stat(leaf,{bigint:true})).ctimeNs;
 await writeFile(file,wav(24));assert.equal((await stat(leaf,{bigint:true})).ctimeNs,dirStamp);
 const digest=createHash('sha256').update(await readFile(file)).digest('hex');
 const done=await scan(jobId,200);
 assert.deepEqual(done,{checked:8,added:8,updated:0,skipped:0});
 assert.equal((await pool.query('SELECT content_hash FROM source_files WHERE relative_path=$1',[leaves[0].path+'/fixture.wav'])).rows[0].content_hash,digest);
 const snapshots=async()=>(await pool.query(`SELECT s.id,s.xmin::text source_version,t.xmin::text snapshot_version,m.xmin::text media_version
   FROM source_files s JOIN source_metadata_snapshots t ON t.source_file_id=s.id JOIN media_items m ON m.id=s.media_item_id ORDER BY s.id`)).rows;
 const stable=await snapshots();
 await utimes(file,new Date(),new Date());
 const fresh=await scan(randomUUID(),200);
 assert.deepEqual(fresh,{checked:8,skipped:8,added:0,updated:0});
 assert.deepEqual(await snapshots(),stable);
 const anchor=await open(path);
 try{mountRevision={mountId:(await readFile('/proc/self/fdinfo/'+anchor.fd,'utf8')).match(/^mnt_id:\s*(\d+)$/m)[1]};}finally{await anchor.close();}
 const remounted=await scan(randomUUID(),200);
 assert.deepEqual(remounted,fresh);
 assert.deepEqual(await snapshots(),stable);
 // An unavailable source with identical bytes still needs its catalog repair.
 await pool.query("UPDATE source_files SET present=false WHERE relative_path=$1",[leaves[0].path+'/fixture.wav']);
 assert.deepEqual(await scan(randomUUID(),200),{checked:8,skipped:7,added:0,updated:1});
 // No mounted file access on the commit-before-queue-ack crash path.
 await rename(path,path+'.offline');
 assert.deepEqual(await scan(jobId,200),done);
 await assert.rejects(scan(randomUUID(),200),{code:'source_unavailable'});
 assert.equal((await pool.query('SELECT count(*) FROM source_files WHERE present')).rows[0].count,'8');
 console.log('PASS completed leaf resume after in-place change with unchanged directory timestamp, full hash agreement, atomic root receipt replay while offline, unchanged catalog tuples after timestamp and mount identity changes, missing-source repair');
}finally{await pool.end();}
