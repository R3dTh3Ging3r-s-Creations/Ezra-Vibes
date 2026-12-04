import type {FastifyInstance} from 'fastify';
import type {Pool} from 'pg';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';

export interface ManagedLibraryStatusOptions {rootIds:readonly string[]}
export interface ManagedLibraryStatusSnapshot {version:1;mode:'externally-managed';observedAt:string;roots:Array<{id:string;label:string}>;limit:100;atLimit:boolean;items:Array<{id:string;rootId:string;epoch:number;status:'running'|'interrupted'|'completed';lease:'active'|'expired'|'none';stagedRows:number;stagedBytes:number;verifiedFiles:number|null;updatedAt:string;completion:{verdict:'catalog-committed';completedAt:string;verifiedFiles:number|null}|null}>}
type JobRow={id:string;root_id:string;epoch:string;status:'running'|'interrupted'|'completed';staged_rows:number;staged_bytes:string;verified_files:number|null;updated_at:Date;lease_active:boolean;inventory_sealed:boolean};
/** Reads committed persistence only. Never constructs a scanner or performs recovery. */
export function registerManagedLibraryStatus(app:FastifyInstance,database:Pool,options:ManagedLibraryStatusOptions){
 const roots=[...options.rootIds];
 if(!roots.length||roots.length>2||new Set(roots).size!==roots.length||roots.some(id=>!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)))throw Error('Managed library roots unavailable');
 app.get('/api/admin/managed-library-status',async(request,reply)=>{
  reply.header('Cache-Control','private, no-store');
  try{
   const owner=await app.authorization.requireAdmin(request),expected=request.headers['x-expected-profile-id'];
   const changed=()=>reply.code(409).send({error:'Members session changed. Refresh this page.',code:'PROFILE_CHANGED'});
   if(typeof expected!=='string'||expected.toLowerCase()!==owner.profileId.toLowerCase())return changed();
   if(!request.query||typeof request.query!=='object'||Object.keys(request.query).length)return reply.code(400).send({error:'Status does not accept query parameters.'});
   const result=await database.query<JobRow>(`SELECT j.id,j.root_id,j.epoch,j.status,j.staged_rows,j.staged_bytes,j.updated_at,j.inventory_sealed,
    j.lease_expires_at > clock_timestamp() AS lease_active,
    CASE WHEN j.status='completed' THEN j.completed_verified_files ELSE
      (SELECT count(*)::integer FROM library_scan_observations o WHERE o.job_id=j.id AND o.epoch=j.epoch) END AS verified_files
    FROM library_scan_jobs j JOIN profiles p ON p.id=j.actor_profile_id AND p.role='admin'
    WHERE j.actor_profile_id=$1 AND j.root_id=ANY($2::text[])
    ORDER BY j.created_at DESC,j.id DESC LIMIT 100`,[owner.profileId,roots]);
   // Both current membership lease and database role must still hold after I/O.
   const current=await app.authorization.requireAdmin(request);
   if(current.profileId!==owner.profileId)return changed();
   const snapshot:ManagedLibraryStatusSnapshot={version:1,mode:'externally-managed',observedAt:new Date().toISOString(),
    roots:roots.map(id=>({id,label:id.split('-').map(word=>word.charAt(0).toUpperCase()+word.slice(1)).join(' ')})),
    limit:100,atLimit:result.rows.length===100,
    items:result.rows.map(row=>({id:row.id,rootId:row.root_id,epoch:Number(row.epoch),status:row.status,
     lease:row.status==='running'?(row.lease_active?'active':'expired'):'none',
     stagedRows:row.staged_rows,stagedBytes:Number(row.staged_bytes),verifiedFiles:row.verified_files,updatedAt:row.updated_at.toISOString(),
     completion:row.status==='completed'&&row.inventory_sealed?{verdict:'catalog-committed',completedAt:row.updated_at.toISOString(),verifiedFiles:row.verified_files}:null}))};
   return snapshot;
  }catch(error){
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   return reply.code(503).send({error:'Managed library status is temporarily unavailable.'});
  }
 });
}
