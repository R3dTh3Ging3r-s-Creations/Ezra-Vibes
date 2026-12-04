import type { FastifyInstance,FastifyReply,FastifyRequest } from 'fastify';
import { ScanJobs, ScanRequestError } from './scan-jobs.js';
import {ScanAdmissionGate,ScanMaintenanceError,ScanMaintenanceOwnerError} from './scan-maintenance.js';
import type {DurableScanLifecycle} from './durable-scan-lifecycle.js';

export function registerLibraryRoutes(app: FastifyInstance, jobs?: ScanJobs, durableEnabled=false, maintenance=new ScanAdmissionGate(), durable?:Pick<DurableScanLifecycle,'maintenanceBusy'>, requirePersonalProfile=false) {
  const maintenanceStatus=()=>{
    const gate=maintenance.status(),items=jobs?.recent()??[];
    const running=items.filter(item=>item.status==='running').length,queued=items.filter(item=>item.status==='queued').length;
    const durableBusy=durable?.maintenanceBusy()??false;
    return {...gate,running,queued,durableBusy,drained:gate.paused&&!gate.admitting&&!running&&!queued&&!durableBusy};
  };
  const requireMaintenanceAdmin=async(request:FastifyRequest,reply:FastifyReply)=>{
    reply.header('Cache-Control','private, no-store');const admin=await app.authorization.requireAdmin(request);
    const expected=request.headers['x-expected-profile-id'];
    if(typeof expected!=='string'||expected.toLowerCase()!==admin.profileId.toLowerCase())return false;
    return true;
  };
  app.get('/api/admin/scan-maintenance',async(request,reply)=>{
    if(!await requireMaintenanceAdmin(request,reply))return reply.code(409).send({error:'Members session changed. Refresh this page.',code:'PROFILE_CHANGED'});
    return maintenanceStatus();
  });
  app.post('/api/admin/scan-maintenance',async(request,reply)=>{
    if(!await requireMaintenanceAdmin(request,reply))return reply.code(409).send({error:'Members session changed. Refresh this page.',code:'PROFILE_CHANGED'});
    const body=request.body;
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join()!=='paused,token'||typeof (body as {paused?:unknown}).paused!=='boolean'||typeof (body as {token?:unknown}).token!=='string')return reply.code(400).send({error:'Expected maintenance state.'});
    try{if((body as {paused:boolean}).paused)maintenance.pause((body as {token:string}).token);else maintenance.open((body as {token:string}).token);}
    catch(error){if(error instanceof ScanMaintenanceOwnerError)return reply.code(409).send({error:error.message,code:'MAINTENANCE_OWNED'});throw error;}
    return maintenanceStatus();
  });
  app.get('/api/admin/scan-capabilities', async (request,reply)=>{
    reply.header('Cache-Control','private, no-store');const owner=await app.authorization.requireAdmin(request);
    const expected=request.headers['x-expected-profile-id'];
    if(typeof expected!=='string'||expected.toLowerCase()!==owner.profileId.toLowerCase())return reply.code(409).send({error:'Members session changed. Refresh this page.',code:'PROFILE_CHANGED'});
    return {durableScans:durableEnabled};
  });
  app.get('/api/library/roots', async (request, reply) => {
    reply.header('Cache-Control','private, no-store');await app.authorization.requireAdmin(request);
    if(!jobs)return reply.code(503).send({error:'Library scanning is not configured'});
    return {roots:jobs.roots()};
  });
  app.get('/api/library/scans', async (request, reply) => {
    reply.header('Cache-Control','private, no-store');await app.authorization.requireAdmin(request);
    if(!jobs)return reply.code(503).send({error:'Library scanning is not configured'});
    return {items:jobs.recent()};
  });
  app.post('/api/library/scans', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const admin = await app.authorization.requireAdmin(request);
    if(maintenance.status().paused)return reply.code(503).send({error:new ScanMaintenanceError().message});
    if(durableEnabled)return reply.code(409).send({error:'Resumable scanning is enabled. Refresh this page before starting a scan.'});
    const expected=request.headers['x-expected-profile-id'];
    if(requirePersonalProfile&&typeof expected!=='string')return reply.code(409).send({error:'Ezra Audio was updated. Refresh this page, then try again.',code:'UPGRADE_REQUIRED'});
    if(expected!==undefined&&(typeof expected!=='string'||expected.toLowerCase()!==admin.profileId.toLowerCase()))return reply.code(409).send({error:'Members session changed. Refresh this page.',code:'PROFILE_CHANGED'});
    const input = request.body;
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 || !('rootId' in input) || typeof input.rootId !== 'string' || input.rootId.length > 128) return reply.code(400).send({ error: 'Expected configured rootId only' });
    if (!jobs) return reply.code(503).send({ error: 'Library scanning is not configured' });
    const rootId=input.rootId;
    try { return reply.code(202).send(maintenance.admit(()=>jobs.start(rootId, admin.profileId))); }
    catch (error) { if (error instanceof ScanRequestError || error instanceof ScanMaintenanceError) return reply.code(error.statusCode).send({ error: error.message }); throw error; }
  });
  app.get<{ Params: { id: string } }>('/api/library/scans/:id', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    await app.authorization.requireAdmin(request);
    if (!jobs) return reply.code(503).send({ error: 'Library scanning is not configured' });
    try { return jobs.get(request.params.id); }
    catch (error) { if (error instanceof ScanRequestError) return reply.code(error.statusCode).send({ error: error.message }); throw error; }
  });
  app.get<{ Params: { id: string } }>('/api/library/scans/:id/issues', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    await app.authorization.requireAdmin(request);
    if (!jobs) return reply.code(503).send({ error: 'Library scanning is not configured' });
    try { return jobs.getIssues(request.params.id); }
    catch (error) { if (error instanceof ScanRequestError) return reply.code(error.statusCode).send({error:error.message}); throw error; }
  });
}
