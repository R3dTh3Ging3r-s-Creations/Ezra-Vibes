import type {DurableScanStore} from './durable-scan-store.js';
import type {VerifiedSourceObserver} from './scanner.js';

/**
 * Optional experimental bridge. Staging is private, is never publication, and
 * is not proof that a future scan may reuse an observation. Callers must own a
 * live lease; a failed write aborts the current scanner before reconciliation.
 * This is intentionally not wired to production scanner configuration.
 */
export function stagingObservationSink(store:DurableScanStore, lease:{jobId:string;actorId:string;workerId:string;epoch:number;parserVersion:string}):VerifiedSourceObserver {
 const {parserVersion,...owner}=lease;
 return async (source,identity)=>store.stage({...owner,observations:[{...source,identity,parserVersion}]});
}
