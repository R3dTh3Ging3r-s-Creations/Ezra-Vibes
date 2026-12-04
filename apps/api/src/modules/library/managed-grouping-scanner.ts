import {isNativeUnion} from './root-config.js';
import {isAbsolute} from 'node:path';
import type {Pool} from 'pg';
import {ManagedGroupingHistoryLimitExceeded,MediaRepository} from '../../db/repositories/media-repository.js';
import {BookRepository} from '../audiobooks/book-repository.js';
import {boundedOversizedReviewPublisher} from './bounded-oversized-review-publisher.js';
import {DurableScanLifecycle} from './durable-scan-lifecycle.js';
import {DurableScanError,DurableScanStore} from './durable-scan-store.js';
import {LibraryMediaAdmission} from './media-admission.js';
import {scanEntryLimit,type LibraryRoot,type Scanner} from './scanner.js';

type ScannerOptions=ConstructorParameters<typeof Scanner>[0];

/** Internal dedicated publisher entrypoint. No server or normal scanner
 * caller selects it. Scope and identity must be approved by its owner, and
 * no ordinary API/profile credential is an acceptable replacement. */
export async function openManagedGroupingScanner(options:{
 database:Pool; root:LibraryRoot; actorId:string; scannerRole:string; parserVersion:string;
 verifyMount?:ScannerOptions['verifyMount']; metadataReader?:ScannerOptions['metadataReader'];
}){
 const {database,actorId,scannerRole,parserVersion}=options;
 const root={...options.root};
 if(isNativeUnion(root)||root.kind!=='audiobook'||root.purpose!=='library'||!/^[a-z0-9][a-z0-9-]{0,63}$/.test(root.id)||
    !/^[a-z_][a-z0-9_]{0,62}$/.test(scannerRole)||!isAbsolute(root.canonicalPath)||!isAbsolute(root.mountPath)||
    !/^[0-9a-f-]{36}$/.test(actorId))
  throw Error('Invalid dedicated grouping scanner scope');
 async function assertCustody(client:Pick<Pool,'query'>){
  const status=await client.query<{ok:boolean}>(`
   SELECT current_user=$1 AND session_user=current_user
    AND p.rolcanlogin AND NOT (p.rolsuper OR p.rolbypassrls OR p.rolcreaterole OR p.rolcreatedb OR p.rolinherit OR p.rolreplication)
    AND NOT EXISTS(SELECT FROM pg_auth_members WHERE member=p.oid OR roleid=p.oid)
    AND audiobook_seal.actor_matches($1,$2,'publisher')
    AND audiobook_seal.current_actor_root()=$2
    AND NOT has_any_column_privilege(current_user,'audiobook_seal.actor_root_scope','SELECT,INSERT,UPDATE,REFERENCES')
    AND has_schema_privilege(current_user,'audiobook_seal','USAGE')
    AND has_table_privilege(current_user,'audiobook_seal.root_head','INSERT')
    AND NOT has_any_column_privilege(current_user,'audiobook_seal.root_head','SELECT')
    AND has_table_privilege(current_user,'audiobook_seal.continuation','SELECT')
    AND has_table_privilege(current_user,'audiobook_seal.continuation','INSERT')
    AND has_table_privilege(current_user,'audiobook_seal.confirmation','SELECT')
    AND has_table_privilege(current_user,'audiobook_seal.confirmed_source','SELECT')
    AND bool_and(has_table_privilege(current_user,rel,'SELECT') AND has_table_privilege(current_user,rel,'INSERT'))
      FILTER (WHERE rel IN ('audiobook_seal.manifest','audiobook_seal.member','audiobook_seal.child','audiobook_seal.child_member'))
    AND NOT bool_or(has_table_privilege(current_user,rel,'DELETE,TRUNCATE,TRIGGER')
                  OR has_any_column_privilege(current_user,rel,'UPDATE')
                  OR (rel IN ('audiobook_seal.confirmation','audiobook_seal.confirmed_source')
                      AND has_any_column_privilege(current_user,rel,'INSERT'))) AS ok
   FROM pg_roles p CROSS JOIN unnest(ARRAY['audiobook_seal.root_head','audiobook_seal.manifest','audiobook_seal.member',
      'audiobook_seal.child','audiobook_seal.child_member','audiobook_seal.confirmation','audiobook_seal.confirmed_source','audiobook_seal.continuation']) AS rel
   WHERE p.rolname=current_user GROUP BY p.oid,p.rolsuper,p.rolbypassrls,p.rolcreaterole,p.rolcreatedb,p.rolcanlogin,p.rolinherit,p.rolreplication`,[scannerRole,root.id])
   .catch(()=>{throw Error('Grouping scanner custody unavailable');});
  if(status.rows[0]?.ok!==true)throw Error('Grouping scanner custody unavailable');
 }
 await assertCustody(database);
 const publisher=boundedOversizedReviewPublisher(new Set([root.id]));
 const media=new MediaRepository(database),books=new BookRepository(database);
 const reconcileStaged:NonNullable<ConstructorParameters<typeof DurableScanLifecycle>[0]['reconcileStaged']> =
  async(client,rootId,entries,actor)=>{
   try{return await media.reconcileSourcesInTransaction(client,rootId,entries,actor,
    (id,tx)=>books.reconcileInTransaction(id,tx).then(()=>undefined),undefined,scanEntryLimit);}
   catch(error){if(error instanceof ManagedGroupingHistoryLimitExceeded)throw new DurableScanError('capacity');throw error;}
  };
 const store=new DurableScanStore(database,[root.id]);
 const lifecycle=new DurableScanLifecycle({roots:[root],store,
  admission:new LibraryMediaAdmission(database),parserVersion,verifyMount:options.verifyMount,metadataReader:options.metadataReader,
  reconcile:async()=>{throw Error('Dedicated grouping scanner requires staged reconciliation');},reconcileStaged,
  oversizedPublisher:{async publishFromReconciledInventory(client,lease){
   await assertCustody(client);
   await publisher.publishFromReconciledInventory(client,lease);
  }}});
 return {start:()=>lifecycle.start(root.id,actorId),async resume(){
  // No caller chooses a job. Recover and select only this immutable root/actor;
  // the existing lifecycle rechecks parser/configuration, admin and lease CAS.
  await assertCustody(database);
  await store.recoverExpired(actorId);
  const interrupted=await database.query<{id:string}>(`SELECT id FROM library_scan_jobs
   WHERE root_id=$1 AND actor_profile_id=$2 AND status='interrupted' LIMIT 2`,[root.id,actorId]);
  if(interrupted.rows.length!==1)throw Error('Dedicated grouping resume unavailable');
  return lifecycle.resume(interrupted.rows[0]!.id,actorId);
 },status:(id:string)=>lifecycle.status(id,actorId),close:()=>lifecycle.close()};
}
