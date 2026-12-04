import {createHmac,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type {QueryResult,QueryResultRow} from 'pg';
export type ProviderBroker={query<Row extends QueryResultRow>(config:{text:string;values:unknown[];query_timeout?:number}):Promise<QueryResult<Row>>};
export type AdmissionInput={provider:'musicbrainz'|'acoustid';scopeKey:string;requestDigest:string};
export type ProviderGrant={readonly signal:AbortSignal;assertReady():Promise<void>;assertCurrent():void;
 finish(outcome:'ok'|'empty'|'retryable'|'credentials',retry?:{retryAfterMs?:number;requiresExplicitRetry?:boolean}):Promise<void>};
export class ProviderAdmissionError extends Error{
 constructor(readonly reason:'duplicate'|'credentials'|'exhausted'|'wait'|'expired'|'unavailable'){super('Provider admission unavailable');}
}
/** Scope input identifies the shared egress/application-key group. Never store it
 * or a credential directly in broker rows. All workers must share this HMAC key. */
export function providerScopeKey(secret:Buffer,scope:string){
 if(!Buffer.isBuffer(secret)||secret.length<16||typeof scope!=='string'||!scope||scope.length>1024)throw new ProviderAdmissionError('unavailable');
 return createHmac('sha256',secret).update('ezra-provider-scope-v1\0').update(scope).digest('hex');
}
export function providerRequestDigest(secret:Buffer,canonicalRequest:string){
 if(!Buffer.isBuffer(secret)||secret.length<16||typeof canonicalRequest!=='string'||!canonicalRequest||canonicalRequest.length>128*1024)throw new ProviderAdmissionError('unavailable');
 return createHmac('sha256',secret).update('ezra-provider-request-v1\0').update(canonicalRequest).digest('hex');
}
function valid(input:AdmissionInput){
 if(!input||!['musicbrainz','acoustid'].includes(input.provider)||!/^[a-f0-9]{64}$/.test(input.scopeKey)||!/^[a-f0-9]{64}$/.test(input.requestDigest))throw new ProviderAdmissionError('unavailable');
}
/** Enforce a client-side deadline even when a supplied adapter ignores pg's
 * query_timeout. Late replies never grant permission; SQL still checks ownership.
 * A timeout may consume an attempt, never refund or silently extend its lease. */
async function boundedQuery<Row extends QueryResultRow>(broker:ProviderBroker,text:string,values:unknown[],signal?:AbortSignal):Promise<QueryResult<Row>>{
 const active=signal?AbortSignal.any([signal,AbortSignal.timeout(2000)]):AbortSignal.timeout(2000);
 if(active.aborted)throw new ProviderAdmissionError('unavailable');
 let abort=()=>{};
 try{
  const query={text,values,query_timeout:2000};
  return await Promise.race([broker.query<Row>(query),new Promise<never>((_,reject)=>{abort=()=>reject(new ProviderAdmissionError('unavailable'));active.addEventListener('abort',abort,{once:true});})]);
 }catch{throw new ProviderAdmissionError('unavailable');}
 finally{active.removeEventListener('abort',abort);}
}
/** Supply a dedicated broker pool, never the household database pool. SQL owns
 * clock and leases. Local monotonic deadlines account for the whole query RTT;
 * fresh ownership checks after DNS cannot renew or resurrect an expired grant. */
export class ProviderAdmission{
 readonly #pollMs:number;readonly #maxWaitMs:number;
 constructor(private readonly options:{broker:ProviderBroker;pollMs?:number;maxWaitMs?:number;admin?:ProviderBroker}){
  this.#pollMs=options.pollMs??100;this.#maxWaitMs=options.maxWaitMs??60000;
  if(!Number.isSafeInteger(this.#pollMs)||this.#pollMs<1||this.#pollMs>1000||!Number.isSafeInteger(this.#maxWaitMs)||this.#maxWaitMs<1||this.#maxWaitMs>3600000)throw new ProviderAdmissionError('unavailable');
 }
 async acquire(input:AdmissionInput,signal:AbortSignal):Promise<ProviderGrant>{
  valid(input);const owner=randomUUID(),end=performance.now()+this.#maxWaitMs;
  while(true){
   if(signal.aborted)throw new ProviderAdmissionError('unavailable');
   const queryStart=performance.now();
   const result=await boundedQuery<{decision:string;wait_ms:string;lease_ms:string}>(this.options.broker,'SELECT * FROM provider_broker.acquire($1,$2,$3,$4)',[input.provider,input.scopeKey,input.requestDigest,owner],signal);
   const row=result.rows[0];
   if(row?.decision==='admitted'){
    const leaseMs=Number(row.lease_ms);
    // Use query START, never response time: every millisecond of latency reduces
    // the usable grant. Reserve 2 s for finalization inside the 15 s SQL lease.
    let expires=queryStart+leaseMs;
    const control=new AbortController();let finished=false,ready=false;
    if(!Number.isSafeInteger(leaseMs)||leaseMs<1||leaseMs>15000||signal.aborted||expires-performance.now()<12000)throw new ProviderAdmissionError('expired');
    const active=AbortSignal.any([signal,control.signal,AbortSignal.timeout(Math.floor(expires-performance.now()-2000))]);
    const current=()=>{if(finished||active.aborted||expires-performance.now()<12000)throw new ProviderAdmissionError('expired');};
    return {signal:active,assertCurrent:()=>{if(!ready)throw new ProviderAdmissionError('expired');current();},assertReady:async()=>{
     current();const started=performance.now();
     const checked=await boundedQuery<{remaining:string}>(this.options.broker,'SELECT provider_broker.remaining($1,$2,$3,$4) AS remaining',[input.provider,input.scopeKey,input.requestDigest,owner],active);
     const remaining=Number(checked.rows[0]?.remaining);
     if(!Number.isSafeInteger(remaining)||remaining<12000||remaining>15000)throw new ProviderAdmissionError('expired');
     expires=Math.min(expires,started+remaining);current();ready=true;
    },finish:async(outcome,retry={})=>{
     if(finished)throw new ProviderAdmissionError('expired');
     if(!['ok','empty','retryable','credentials'].includes(outcome)||retry.retryAfterMs!==undefined&&(!Number.isSafeInteger(retry.retryAfterMs)||retry.retryAfterMs<0||retry.retryAfterMs>3600000))throw new ProviderAdmissionError('unavailable');
     try{
      const result=await boundedQuery<{finished:boolean}>(this.options.broker,'SELECT provider_broker.finish($1,$2,$3,$4,$5,$6,$7) AS finished',[input.provider,input.scopeKey,input.requestDigest,owner,outcome,retry.retryAfterMs??null,retry.requiresExplicitRetry??false]);
      if(result.rows[0]?.finished!==true)throw new ProviderAdmissionError('expired');
     }finally{finished=true;control.abort();}
    }};
   }
   if(row?.decision==='duplicate'||row?.decision==='credentials'||row?.decision==='exhausted')throw new ProviderAdmissionError(row.decision);
   if(row?.decision!=='wait')throw new ProviderAdmissionError('unavailable');
   const remaining=end-performance.now();if(remaining<=0)throw new ProviderAdmissionError('wait');
   try{await delay(Math.min(this.#pollMs,remaining,Math.max(1,Number(row.wait_ms))),undefined,{signal});}
   catch{throw new ProviderAdmissionError('unavailable');}
  }
 }
 async reconnect(input:Pick<AdmissionInput,'provider'|'scopeKey'>){
  valid({...input,requestDigest:'0'.repeat(64)});
  if(!this.options.admin)throw new ProviderAdmissionError('unavailable');
  await boundedQuery(this.options.admin,'SELECT provider_broker.reconnect($1,$2)',[input.provider,input.scopeKey]);
 }
}
