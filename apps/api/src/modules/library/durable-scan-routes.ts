import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {DurableScanError} from './durable-scan-store.js';
import {ScanAdmissionGate,ScanMaintenanceError} from './scan-maintenance.js';
import type {DurableScanLifecycle} from './durable-scan-lifecycle.js';

const id=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const rootId=/^[a-z0-9][a-z0-9-]{0,63}$/;
class InvalidScanRequest extends Error {}
function noQuery(request:FastifyRequest){if(!request.query||typeof request.query!=='object'||Array.isArray(request.query)||Object.keys(request.query).length)throw new InvalidScanRequest();}

/** Versioned opt-in API; legacy scan routes retain their original contract. */
export function registerDurableScanRoutes(app:FastifyInstance,lifecycle:Pick<DurableScanLifecycle,'start'|'status'|'resume'|'list'|'discard'|'inspectBlocker'|'discardAbandoned'|'readIssues'|'readStagingLimits'>,maintenance=new ScanAdmissionGate()){
 app.register(async routes=>{
  const owners=new WeakMap<FastifyRequest,string>();
  routes.addHook('onRequest',async(request,reply)=>{
   reply.header('Cache-Control','private, no-store');const owner=(await app.authorization.requireAdmin(request)).profileId;
   const expected=request.headers['x-expected-profile-id'];
   if(typeof expected!=='string'||expected.toLowerCase()!==owner.toLowerCase())return reply.code(409).send({error:'Members session changed. Refresh this page.',code:'PROFILE_CHANGED'});
   owners.set(request,owner);
  });
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof InvalidScanRequest)return reply.code(400).send({error:'Invalid scan request.'});
   if(error instanceof ScanMaintenanceError)return reply.code(503).send({error:error.message});
   if(error instanceof DurableScanError){if(error.code==='capacity')return reply.code(429).send({error:'Scan staging is full. Discard completed or interrupted scan work to free space.'});return reply.code(409).send({error:'Scan unavailable or already running.'});}
   if(error&&typeof error==='object'&&'code' in error&&error.code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:'Scan request too large.'});
   if(error&&typeof error==='object'&&'code' in error&&['FST_ERR_CTP_INVALID_JSON_BODY','FST_ERR_CTP_EMPTY_JSON_BODY'].includes(String(error.code)))return reply.code(400).send({error:'Invalid scan request.'});
   return reply.code(503).send({error:'Scan service temporarily unavailable.'});
  });
  const owner=(request:FastifyRequest)=>owners.get(request)!;
  routes.get('/api/admin/durable-scans',async request=>{noQuery(request);return {items:await lifecycle.list(owner(request))};});
  routes.get<{Querystring:{jobId?:unknown}}>('/api/admin/durable-scans/staging-limits',async(request,reply)=>{
   const {jobId}=request.query;
   if(Object.keys(request.query).some(key=>key!=='jobId')||jobId!==undefined&&(typeof jobId!=='string'||!id.test(jobId)))throw new InvalidScanRequest();
   return await lifecycle.readStagingLimits(owner(request),jobId)??reply.code(404).send({error:'Scan unavailable.'});
  });
  routes.post('/api/admin/durable-scans',{bodyLimit:4096},async(request,reply)=>{
   noQuery(request);const body=request.body;
   if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).join()!=='rootId'||typeof (body as {rootId?:unknown}).rootId!=='string'||!rootId.test((body as {rootId:string}).rootId))return reply.code(400).send({error:'Expected configured root ID.'});
   return reply.code(202).send(await maintenance.admit(()=>lifecycle.start((body as {rootId:string}).rootId,owner(request))));
  });
  routes.post('/api/admin/durable-scans/blocker',{bodyLimit:4096},async(request,reply)=>{
   noQuery(request);const body=request.body;
   if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).join()!=='rootId'||typeof (body as {rootId?:unknown}).rootId!=='string'||!rootId.test((body as {rootId:string}).rootId))return reply.code(400).send({error:'Expected configured root ID.'});
   return await lifecycle.inspectBlocker((body as {rootId:string}).rootId,owner(request))??reply.code(404).send({error:'Scan unavailable.'});
  });
  routes.post('/api/admin/durable-scans/clear-blocker',{bodyLimit:4096},async(request,reply)=>{
   noQuery(request);const body=request.body as {rootId?:unknown;jobId?:unknown;epoch?:unknown}|null;
   if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join()!=='epoch,jobId,rootId'||typeof body.rootId!=='string'||!rootId.test(body.rootId)||typeof body.jobId!=='string'||!id.test(body.jobId)||typeof body.epoch!=='number'||!Number.isSafeInteger(body.epoch)||body.epoch<1)return reply.code(400).send({error:'Expected inspected scan generation.'});
   return lifecycle.discardAbandoned(body.rootId,owner(request),body.jobId,body.epoch);
  });
  routes.get<{Params:{id:string}}>('/api/admin/durable-scans/:id',async(request,reply)=>{
   noQuery(request);if(!id.test(request.params.id))return reply.code(404).send({error:'Scan unavailable.'});
   const result=await lifecycle.status(request.params.id,owner(request));return result??reply.code(404).send({error:'Scan unavailable.'});
  });
  routes.get<{Params:{id:string};Querystring:{epoch?:unknown;after?:unknown;limit?:unknown}}>('/api/admin/durable-scans/:id/issues',async(request,reply)=>{
   if(!id.test(request.params.id))return reply.code(404).send({error:'Scan unavailable.'});
   const {epoch,after,limit}=request.query;
   if(Object.keys(request.query).some(key=>!['epoch','after','limit'].includes(key))||
      typeof epoch!=='string'||!/^\d{1,16}$/.test(epoch)||!Number.isSafeInteger(Number(epoch))||Number(epoch)<1||
      after!==undefined&&(typeof after!=='string'||!/^\d{1,2}$/.test(after)||Number(after)>24)||
      limit!==undefined&&(typeof limit!=='string'||!/^\d{1,2}$/.test(limit)||Number(limit)<1||Number(limit)>25))throw new InvalidScanRequest();
   const result=await lifecycle.readIssues({jobId:request.params.id,actorId:owner(request),epoch:Number(epoch),limit:Number(limit??10),after:after===undefined?undefined:Number(after)});
   return result??reply.code(404).send({error:'Scan unavailable.'});
  });
  routes.post<{Params:{id:string}}>('/api/admin/durable-scans/:id/resume',{bodyLimit:4096},async(request,reply)=>{
   noQuery(request);if(!id.test(request.params.id))return reply.code(404).send({error:'Scan unavailable.'});
   if(request.body!==undefined&&request.body!==null)return reply.code(400).send({error:'Resume does not accept a request body.'});
   return reply.code(202).send(await maintenance.admit(()=>lifecycle.resume(request.params.id,owner(request))));
  });
  routes.delete<{Params:{id:string}}>('/api/admin/durable-scans/:id',async(request,reply)=>{
   noQuery(request);if(!id.test(request.params.id))return reply.code(404).send({error:'Scan unavailable.'});
   await lifecycle.discard(request.params.id,owner(request));return reply.code(204).send();
  });
 });
}
