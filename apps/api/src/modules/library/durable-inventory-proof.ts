import {createHash} from 'node:crypto';
import type {StagedObservation} from './durable-scan-store.js';

export interface OrderedInventoryProof {readonly count:number;readonly digest:string}

/** Same row semantics on the scanner and JSONB readback. Objects have no
 * significant key order; array order and the UTF-8 sequence of rows do. */
export function orderedInventoryDigest() {
 const hash=createHash('sha256').update('ezra-scan-observation-v1\n');
 let count=0;
 return {
  get count(){return count;},
  append(row:StagedObservation) {
   const i=row.identity;
   const line=JSON.stringify([row.relativePath,row.contentHash,row.kind,row.title,row.metadata,row.parserVersion,i.device,i.inode,i.size,i.mtimeNs,i.ctimeNs],
    (_key,value:unknown)=>{
     if(!value||typeof value!=='object'||Array.isArray(value))return value;
     return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0));
    });
   // JSON escapes literal LF in strings, so newline is an unambiguous separator.
   hash.update(line).update('\n');count++;
  },
  finish():OrderedInventoryProof{return {count,digest:hash.digest('hex')};},
 };
}
