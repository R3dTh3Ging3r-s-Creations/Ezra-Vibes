import type {PoolClient} from 'pg';
import type {MediaAdmission,MediaAdmissionOptions} from './media-admission.js';
import type {MountIdentity} from './mount-verifier.js';
import type {QuarantineRoot} from '../uploads/resumable-chunk-writer.js';
import {withGlobalIoFence} from '../uploads/session-io-fence.js';

/** Shared candidate. Publication is safe only if *every* scanner and publisher shares this
 * stable, private physical fence as well as the DB admission transaction. */
export class GuardedMediaAdmission {
 constructor(private readonly admission:MediaAdmission,private readonly root:QuarantineRoot,private readonly verify:(root:QuarantineRoot)=>Promise<MountIdentity|void>){}
 run<T>(work:(client:PoolClient)=>Promise<T>,options:MediaAdmissionOptions={}):Promise<T>{
  options.signal?.throwIfAborted();
  return withGlobalIoFence(this.root,this.verify,()=>this.admission.run(work,options));
 }
 /** Keep the physical fence across multiple independently committed DB
  * transactions. Used only by isolated publication recovery candidates. */
 runPhases<T>(work:(transaction:<U>(operation:(client:PoolClient)=>Promise<U>,options?:MediaAdmissionOptions)=>Promise<U>)=>Promise<T>):Promise<T>{
  return withGlobalIoFence(this.root,this.verify,()=>work((operation,options)=>this.admission.run(operation,options)));
 }
}
