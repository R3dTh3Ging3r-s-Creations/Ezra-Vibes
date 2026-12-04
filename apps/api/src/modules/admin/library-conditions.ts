import {isNativeUnion} from '../library/root-config.js';
import {NativeUnionSource} from '../library/native-union-source.js';
import {performance} from 'node:perf_hooks';
import {verifyLinuxMount} from '../library/mount-verifier.js';
import type {LibraryRoot} from '../library/scanner.js';
import {checkSnapshotStorage,type SnapshotStorageSettings} from './snapshot-storage-status.js';

export type MountStatus='attested'|'verification-failed'|'not-configured'|'unknown';
export type CacheStatus='configured'|'not-configured'|'unknown';

type Inputs={
 rootsConfigured:boolean;
 roots?:readonly LibraryRoot[];
 metadataCacheConfigured:boolean;
 snapshotStorage?:SnapshotStorageSettings;
};

export function createLibraryConditions(inputs:Inputs,verify:typeof verifyLinuxMount=verifyLinuxMount){
 const {rootsConfigured,roots,metadataCacheConfigured}=inputs;
 return {
  checkSnapshotStorage:()=>checkSnapshotStorage(inputs.snapshotStorage),
  metadataCache:metadataCacheConfigured?'configured' as const:'not-configured' as const,
  async checkMount():Promise<MountStatus>{
   if(!rootsConfigured)return 'not-configured';
   if(!roots?.length||roots.length>32)return 'unknown';
   // Verify one root at a time; do not fan out mount utilities. Stop starting
   // additional work when this request's observation budget has expired.
   const deadline=performance.now()+1_750;
   for(const root of roots){
    if(performance.now()>=deadline)return 'unknown';
    try{if(isNativeUnion(root)){const source=await NativeUnionSource.open(root,{verifyMount:verify});await source.close();}else await verify(root);}catch{return 'verification-failed';}
   }
   return performance.now()<deadline?'attested':'unknown';
  }
 };
}

export type LibraryConditions=ReturnType<typeof createLibraryConditions>;
