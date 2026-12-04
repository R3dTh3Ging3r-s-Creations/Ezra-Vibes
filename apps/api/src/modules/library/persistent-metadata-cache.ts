import type {Pool,PoolClient} from 'pg';
import type {ReadMetadataResult} from './metadata-reader.js';
import {MetadataParseCache} from './metadata-parse-cache.js';
import {performance} from 'node:perf_hooks';

export type PersistentMetadataKey={contentHash:string;kind:'track'|'audiobook';parserPolicy:string};
const valid=(key:PersistentMetadataKey)=>!!key&&typeof key.contentHash==='string'&&/^[a-f0-9]{64}$/.test(key.contentHash)&&['track','audiobook'].includes(key.kind)&&typeof key.parserPolicy==='string'&&/^[a-zA-Z0-9._-]{1,128}$/.test(key.parserPolicy);
export const DEFAULT_METADATA_CACHE_LIMITS = Object.freeze({ maxEntries: 1000, maxBytes: 64 * 1024 * 1024 });
class NotAdmitted extends Error {}
export class MetadataCachePolicyMismatch extends Error {constructor(){super('Metadata cache parser policy differs; cache disabled for this scan');}}
/** Optional private cache. Use a dedicated bounded pool; never the scan's admission client. */
export class PersistentMetadataCache {
 private busy=false;private closed=false;private closing?:Promise<void>;
 constructor(private readonly db:Pool,private readonly limits:{maxEntries:number;maxBytes:number}=DEFAULT_METADATA_CACHE_LIMITS,private readonly now:()=>number=()=>performance.now()){
  if(!Number.isSafeInteger(limits.maxEntries)||limits.maxEntries<1||limits.maxEntries>50000||!Number.isSafeInteger(limits.maxBytes)||limits.maxBytes<1||limits.maxBytes>64*1024*1024)throw new Error('Invalid metadata cache limits');
 }
 private async tx<T>(work:(client:PoolClient)=>Promise<T>):Promise<T>{
  const client=await this.db.connect();let broken:Error|undefined;const onError=(error:Error)=>{broken??=error;};client.on('error',onError);
  try{await client.query('BEGIN');await client.query("SET LOCAL statement_timeout='500ms'");await client.query("SET LOCAL lock_timeout='250ms'");const result=await work(client);if(broken)throw broken;await client.query('COMMIT');return result;}
  catch(error){await client.query('ROLLBACK').catch(()=>{broken??=new Error('Database unavailable');});throw error;}finally{client.release(broken);client.off('error',onError);}
 }
 private clean(key:PersistentMetadataKey,value:ReadMetadataResult):ReadMetadataResult|undefined{
  const check=new MetadataParseCache(key.parserPolicy);check.put(key.contentHash,key.kind,value);return check.get(key.contentHash,key.kind);
 }
 async get(key:PersistentMetadataKey):Promise<ReadMetadataResult|undefined>{
  if(!valid(key))throw new Error('Invalid metadata cache key');if(this.closed||this.busy)return undefined;this.busy=true;
  try{return await this.tx(async client=>{const result=await client.query<{active_policy:string|null;payload:string|null}>('SELECT b.active_policy,c.payload FROM metadata_parse_cache_budget b LEFT JOIN metadata_parse_cache c ON c.content_hash=$1 AND c.kind=$2 AND c.parser_policy=$3 WHERE b.singleton=true',[key.contentHash,key.kind,key.parserPolicy]);const row=result.rows[0];if(!row)throw new Error('Metadata cache unavailable');if(row.active_policy!==null&&row.active_policy!==key.parserPolicy)throw new MetadataCachePolicyMismatch();const payload=row.payload;if(typeof payload!=='string'||Buffer.byteLength(payload,'utf8')>256*1024)return undefined;try{return this.clean(key,JSON.parse(payload) as ReadMetadataResult);}catch{return undefined;}});}finally{this.busy=false;}
 }
 async put(key:PersistentMetadataKey,value:ReadMetadataResult):Promise<void>{
  if(!valid(key))throw new Error('Invalid metadata cache key');if(this.closed||this.busy)return;const clean=this.clean(key,value);if(!clean)return;
  const payload=JSON.stringify(clean),bytes=Buffer.byteLength(payload,'utf8')+Buffer.byteLength(key.parserPolicy,'utf8')+128;if(bytes>this.limits.maxBytes)return;this.busy=true;
  try{await this.tx(async client=>{
   // A small configured cap can require many evictions. Bound total work as
   // well as each SQL statement, preserving the original rows on timeout.
   const deadline=this.now()+1000;
   const budget=(await client.query<{entries:number;bytes:string;active_policy:string|null}>('SELECT entries,bytes,active_policy FROM metadata_parse_cache_budget WHERE singleton=true FOR UPDATE')).rows[0];if(!budget)throw new Error('Metadata cache unavailable');
   if(budget.active_policy!==null&&budget.active_policy!==key.parserPolicy)throw new MetadataCachePolicyMismatch();
   if(budget.active_policy===null)await client.query('UPDATE metadata_parse_cache_budget SET active_policy=$1 WHERE singleton=true',[key.parserPolicy]);
   if((await client.query('SELECT 1 FROM metadata_parse_cache WHERE content_hash=$1 AND kind=$2 AND parser_policy=$3',[key.contentHash,key.kind,key.parserPolicy])).rowCount)return;
   let entries=budget.entries,total=Number(budget.bytes);
   while(entries>=this.limits.maxEntries||total+bytes>this.limits.maxBytes){
    if(this.now()>deadline)throw new Error('Metadata cache timed out');
    // Retain a deterministic subset of content hashes instead of evicting the
    // next file a sequential scan will need. If insufficient lower-priority
    // space exists, rollback all tentative evictions and skip this entry.
    const removed=await client.query<{payload_bytes:number}>(`DELETE FROM metadata_parse_cache WHERE (content_hash,kind,parser_policy)=(SELECT content_hash,kind,parser_policy FROM metadata_parse_cache WHERE (content_hash,kind,parser_policy)>($1,$2,$3) ORDER BY content_hash DESC,kind DESC,parser_policy DESC LIMIT 1) RETURNING payload_bytes`,[key.contentHash,key.kind,key.parserPolicy]);
    if(!removed.rowCount)throw new NotAdmitted();entries--;total-=removed.rows[0]!.payload_bytes;
   }
   if(this.now()>deadline)throw new Error('Metadata cache timed out');
   await client.query('INSERT INTO metadata_parse_cache(content_hash,kind,parser_policy,payload) VALUES($1,$2,$3,$4)',[key.contentHash,key.kind,key.parserPolicy,payload]);
   await client.query('UPDATE metadata_parse_cache_budget SET entries=$1,bytes=$2 WHERE singleton=true',[entries+1,total+bytes]);
  });}catch(error){if(!(error instanceof NotAdmitted))throw error;}finally{this.busy=false;}
 }
 /** Stop admitting optional work before draining the independently owned pool. */
 close():Promise<void>{this.closed=true;return this.closing??=(this.db.end());}
}
