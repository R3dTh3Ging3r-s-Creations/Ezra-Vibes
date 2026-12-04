import type {PoolClient} from 'pg';
import type {GuardedMediaAdmission} from './guarded-media-admission.js';
import {Scanner,type LibraryRoot,type ObservedSource,type ReconcileReport} from './scanner.js';
import {PublicationReservations} from '../uploads/publication-reservations.js';

/** Experimental only. All scanners and publishers must share the same stable
 * physical fence. `verifyRootIdentity` must attest the configured root; this
 * wrapper does not make a partial rollout or an untrusted callback safe. */
export async function scanWithPublicationReservations(options:{
 admission:GuardedMediaAdmission;reservations:PublicationReservations;root:LibraryRoot;rootIdentity:string;
 verifyRootIdentity:(root:LibraryRoot)=>Promise<string>;
 verifyMount?:ConstructorParameters<typeof Scanner>[0]['verifyMount'];metadataReader?:ConstructorParameters<typeof Scanner>[0]['metadataReader'];
 reconcile:(client:PoolClient,rootId:string,entries:readonly ObservedSource[])=>Promise<ReconcileReport>;
}){
 const root={...options.root};return options.admission.run(async client=>{
  if(await options.verifyRootIdentity(root)!==options.rootIdentity)throw new Error('Publication root identity changed');
  const paths=await options.reservations.excluded(client,root.id,options.rootIdentity);
  const scanner=new Scanner({roots:[root],verifyMount:options.verifyMount,metadataReader:options.metadataReader,publicationExclusion:{rootId:root.id,paths},
   reconcile:async(id,entries)=>{if(await options.verifyRootIdentity(root)!==options.rootIdentity)throw new Error('Publication root identity changed');const current=await options.reservations.excluded(client,id,options.rootIdentity);if(current.length!==paths.length||current.some((path,index)=>path!==paths[index]))throw new Error('Publication reservations changed');return options.reconcile(client,id,entries);}});
  return scanner.scanRoot(root.id);
 });
}
