import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import pg,{type Pool} from 'pg';

/** This policy revision must change when scanner/cache semantics change. The
 * worker bytes and complete dependency lock are additionally hashed below. */
const semanticPolicy='v1';
export function scanCacheEnabled(environment:NodeJS.ProcessEnv):boolean{
 const value=environment.MEDIA_PERSISTENT_SCAN_CACHE_ENABLED;if(value===undefined||value==='false')return false;if(value==='true')return true;throw new Error('Invalid persistent scan cache configuration');
}
export function deriveScanCachePolicy(worker:Buffer,lock:Buffer,semantic:string):string{
 if(!Buffer.isBuffer(worker)||!worker.length||worker.length>1024*1024||!Buffer.isBuffer(lock)||!lock.length||lock.length>8*1024*1024||!/^[a-zA-Z0-9._-]{1,32}$/.test(semantic))throw new Error('Invalid scan cache parser policy');
 const hash=createHash('sha256');for(const value of [Buffer.from(semantic),worker,lock]){const size=Buffer.alloc(4);size.writeUInt32BE(value.length);hash.update(size).update(value);}return `${semantic}-${hash.digest('hex')}`;
}
export function currentScanCachePolicy():string{
 return deriveScanCachePolicy(readFileSync(new URL('./metadata-worker.mjs',import.meta.url)),readFileSync(new URL('../../../../../pnpm-lock.yaml',import.meta.url)),semanticPolicy);
}
/** An explicit future reusable parser policy; dormant until independently composed.
 * The legacy reader MUST continue to use currentScanCachePolicy(). */
export function currentReusableScanCachePolicy():string{
 return deriveScanCachePolicy(readFileSync(new URL('./metadata-reuse-worker.mjs',import.meta.url)),readFileSync(new URL('../../../../../pnpm-lock.yaml',import.meta.url)),'v1-worker-reuse16');
}
// This policy is a durable audiobook inventory identity, not an active global
// persistent cache namespace. Stock worker bytes and keys remain unchanged.
export function currentAudiobookCreditsScanPolicy():string{
 const pieces=['audiobook-credits-metadata-worker.mjs','audiobook-native-credits.mjs'].map(name=>{
  const bytes=readFileSync(new URL('./'+name,import.meta.url));
  const length=Buffer.alloc(4);length.writeUInt32BE(bytes.length);return Buffer.concat([length,bytes]);
 });
 return deriveScanCachePolicy(Buffer.concat(pieces),readFileSync(new URL('../../../../../pnpm-lock.yaml',import.meta.url)),'audiobook-credits-v1');
}
/** A separate pool shares only connection settings, never a checked-out client. */
export function createScanCachePool(database:Pool):Pool{
 const options=database.options;if(!options)throw new Error('Scan cache database is unavailable');
 const pool=new pg.Pool({...options,password:options.password,max:1,min:0,connectionTimeoutMillis:1000,query_timeout:1000,statement_timeout:1000,idleTimeoutMillis:10000});
 // An idle pool error cannot crash the API; cache requests still fall back.
 pool.on('error',()=>{});return pool;
}
