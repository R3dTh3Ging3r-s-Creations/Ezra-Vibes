import {parseRootConfig} from '../library/root-config.js';
import type {MediaUpsertFailure} from './media-upsert-diagnostic.js';
import {assertNoPendingPublication} from '../uploads/publication-reservations.js';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { MediaRepository } from '../../db/repositories/media-repository.js';
import { IdentityReconciler } from './identity-reconciler.js';
import { Scanner, type LibraryRoot } from './scanner.js';
import { ScanJobs } from './scan-jobs.js';
import { LibraryMediaAdmission, type MediaAdmission } from './media-admission.js';
import { BookRepository } from '../audiobooks/book-repository.js';
import {DurableScanStore} from './durable-scan-store.js';
import {currentScanCachePolicy} from './scan-cache-runtime.js';
import {DurableScanLifecycle} from './durable-scan-lifecycle.js';
import {resolveScanMetadataProfile,openScanMetadataRuntime} from './scan-metadata-profile.js';
import {qualifiedDurableScanCapPolicy,type DurableScanCapPolicy} from './durable-scan-runner.js';
import {scanMaintenanceTokenFromEnvironment} from './scan-maintenance.js';

/** Decisions derive only from the protected configured root definitions. */
export function createAudiobookReconcileHook(roots:readonly Pick<LibraryRoot,'id'|'kind'>[],books:Pick<BookRepository,'reconcileInTransaction'>){
  return async(rootId:string,client:PoolClient):Promise<void>=>{
    const root=roots.find(entry=>entry.id===rootId);
    if(!root)throw Error('Unconfigured library root');
    if(root.kind==='audiobook')await books.reconcileInTransaction(rootId,client);
  };
}

/** Operator-owned JSON outside request input; no identity discovery or defaults.
 * A malformed/missing configuration leaves scan admission closed.
 */
export function libraryRootsFromEnvironment(environment:NodeJS.ProcessEnv):LibraryRoot[]|undefined {
  const file = environment.MEDIA_LIBRARY_ROOTS_FILE;
  if (!file || !isAbsolute(file)) return undefined;
  try {
    return parseLibraryRootsConfig(readFileSync(file));
  } catch { return undefined; }
}

export const parseLibraryRootsConfig=parseRootConfig;

export function libraryFromEnvironment(database: Pool, environment: NodeJS.ProcessEnv,persistentMetadataCache?:ConstructorParameters<typeof Scanner>[0]['persistentMetadataCache'],sharedAdmission?:MediaAdmission): ScanJobs | undefined {
  const metadataProfile=resolveScanMetadataProfile(environment),collectCredits=metadataProfile.collectCredits?true:undefined;
  if(persistentMetadataCache&&persistentMetadataCache.parserPolicy!==metadataProfile.plainPolicy)throw Error('Scan metadata cache profile mismatch');
  const roots=libraryRootsFromEnvironment(environment);if(!roots)return undefined;
  try {
    const admission = sharedAdmission??new LibraryMediaAdmission(database);
    return new ScanJobs(roots.map(root => root.id), actor => {
      const reconciler = new IdentityReconciler(new MediaRepository(database), actor, createAudiobookReconcileHook(roots,new BookRepository(database)));
      return { scanRoot: (rootId, onProgress, onIssue) => admission.run(async client => {
        await assertNoPendingPublication(client,rootId);
        const root=roots.find(root=>root.id===rootId);if(!root)throw Error('Unconfigured library root');
        const runtime=openScanMetadataRuntime(metadataProfile,root.kind);
        try{
        const scanner = new Scanner({ roots,persistentMetadataCache,metadataReader:runtime.reader,collectAudiobookCredits:collectCredits, reconcile: (id, entries, onSource) => reconciler.reconcile(id, entries, onSource, client) });
        return await scanner.scanRoot(rootId, onProgress, onIssue);
        }finally{await runtime.close();}
      }) };
    },roots.filter(root=>root.kind==='audiobook').map(root=>root.id));
  } catch { return undefined; }
}

/** Select only the artifact's reviewed qualification policy. Numeric caps and
 * unpaused startup are never accepted as release configuration. The root file
 * is the same operator-owned descriptor used by both scan implementations. */
export function selectedScanCapPolicy(environment:NodeJS.ProcessEnv):DurableScanCapPolicy|undefined{
 const selection=environment.MEDIA_DURABLE_SCAN_CAP_POLICY;
 if(selection===undefined)return undefined;
 if(selection!==qualifiedDurableScanCapPolicy)throw Error('Unknown reviewed scan cap policy');
 if(environment.MEDIA_DURABLE_SCANS_ENABLED!=='true'||!scanMaintenanceTokenFromEnvironment(environment))
  throw Error('Selected scan cap requires the exact paused durable runtime');
 if(!libraryRootsFromEnvironment(environment)?.length)throw Error('Selected scan cap requires reviewed library roots');
 return selection;
}

/** Explicit opt-in only. Root settings are the same protected operator config
 * used by the legacy scanner. A new epoch rehashes every source; parsing may
 * be reused only by configured verified metadata caches or explicit resume. */
export function durableLibraryFromEnvironment(database:Pool,environment:NodeJS.ProcessEnv,persistentMetadataCache?:ConstructorParameters<typeof Scanner>[0]['persistentMetadataCache'],sharedAdmission?:MediaAdmission,upsertWait?:(notice:MediaUpsertFailure)=>void,capPolicy?:DurableScanCapPolicy):DurableScanLifecycle|undefined{
 // This argument must be the reviewed literal selected at guarded startup.
 // The default remains the existing 50,000-entry policy.
 if(capPolicy!==undefined&&(capPolicy!==qualifiedDurableScanCapPolicy||
    environment.MEDIA_DURABLE_SCANS_ENABLED!=='true'||!scanMaintenanceTokenFromEnvironment(environment)))
  throw Error('Candidate scan cap requires the exact paused durable runtime');
 const metadataProfile=resolveScanMetadataProfile(environment),collectCredits=metadataProfile.collectCredits;
 if(persistentMetadataCache&&persistentMetadataCache.parserPolicy!==metadataProfile.plainPolicy)throw Error('Scan metadata cache profile mismatch');
 if(environment.MEDIA_DURABLE_SCANS_ENABLED!=='true')return undefined;
 const roots=libraryRootsFromEnvironment(environment);
 if(!roots||capPolicy!==undefined&&roots.length===0){
  if(capPolicy!==undefined)throw Error('Candidate scan cap requires reviewed library roots');
  return undefined;
 }
 const store=new DurableScanStore(database,roots.map(root=>root.id)),admission=sharedAdmission??new LibraryMediaAdmission(database);
 // Literal metadata-v1 is not a fingerprint of the current parser artifact.
 // Do not activate on legacy jobs; retaining their digest keeps resume working.
 let reusePreviousMetadataOnResume=false;
 if(environment.MEDIA_DURABLE_SCAN_RESUME_PREVIOUS_METADATA_ENABLED==='true'&&persistentMetadataCache){
  try{reusePreviousMetadataOnResume=persistentMetadataCache.parserPolicy===currentScanCachePolicy();}catch{/* ordinary resume is unchanged */}
 }
 const repository=new MediaRepository(database,upsertWait),books=new BookRepository(database),hook=createAudiobookReconcileHook(roots,books);
 return new DurableScanLifecycle({roots,store,admission,capPolicy,metadataProfile,pruneCompleted:environment.MEDIA_DURABLE_SCAN_PRUNE_COMPLETED_ENABLED==='true',reusePreviousMetadataOnResume,parserVersion:persistentMetadataCache?.parserPolicy??(metadataProfile.id!=='reuse16-recording-ids-v1'?'metadata-v1':metadataProfile.plainPolicy),audiobookCreditsParserVersion:collectCredits?metadataProfile.creditsPolicy:undefined,persistentMetadataCache,reconcile:(client,rootId,entries,actor)=>repository.reconcileSourcesInTransaction(client,rootId,entries,actor,hook),
  reconcileStaged:(client,rootId,entries,actor)=>repository.reconcileSourcesInTransaction(client,rootId,entries,actor,hook)});
}
