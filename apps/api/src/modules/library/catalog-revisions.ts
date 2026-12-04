import {createHash} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import type {Pool} from 'pg';
import type {LibraryRoot} from './scanner.js';

export type CatalogRevisions={music:string|null;audiobooks:string|null};
export function catalogRevisionReader(database:Pick<Pool,'query'>,roots:readonly Pick<LibraryRoot,'id'|'kind'>[]){
 return async():Promise<CatalogRevisions>=>{
  // Reconciliation writes this event in the same transaction as the catalog.
  // Unlike durable job receipts these survive discarding scan staging. Events
  // cover legacy scans, too. No actor, job, mount path or count leaves the API.
  const result=await database.query<{root_id:string;id:string}>(`
    SELECT r.root_id,a.id FROM unnest($1::text[]) AS r(root_id)
    JOIN LATERAL (
      SELECT e.id FROM catalog_scan_revisions e
      WHERE e.root_id=r.root_id
      ORDER BY e.created_at DESC,e.id DESC LIMIT 1
    ) a ON true ORDER BY r.root_id COLLATE "C"`,[roots.map(root=>root.id)]);
  const kinds=new Map(roots.map(root=>[root.id,root.kind]));
  const token=(kind:LibraryRoot['kind'])=>{
   const current=result.rows.filter(row=>kinds.get(row.root_id)===kind);
   return current.length?createHash('sha256').update(JSON.stringify(current.map(row=>[row.root_id,row.id]))).digest('hex'):null;
  };
  return {music:token('track'),audiobooks:token('audiobook')};
 };
}

export function registerCatalogRevisionRoutes(app:FastifyInstance,read?:()=>Promise<CatalogRevisions>){
 app.get('/api/library/catalog-revisions',async(request,reply)=>{
  reply.header('Cache-Control','private, no-store');
  await app.authorization.requireMember(request);
  if(!read)return reply.code(503).send({error:'Catalog revisions unavailable'});
  return read();
 });
}
