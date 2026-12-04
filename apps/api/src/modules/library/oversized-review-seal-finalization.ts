import type {PoolClient} from 'pg';

type ScannerLease={
 rootId:string; jobId:string; epoch:number; actorId:string; workerId:string;
};
type ScannerTransaction=Pick<PoolClient,'query'>;

/** A reviewed authority must derive manifests from the already reconciled
 * review on this exact transaction. No request fields may select the rows.
 * No configured runtime caller or production grants are supplied. */
export interface OversizedReviewSealPublisher {
 publishFromReconciledInventory(transaction:ScannerTransaction,lease:Readonly<ScannerLease>):Promise<void>;
}

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Internal, unused seam at DurableScanStore.prepareFinalization: invoke
 * after complete source/book reconciliation, before the completed job write.
 * Caller owns media admission and reconciliation locks on this client. */
export async function finalizeOversizedReviewSeal(transaction:ScannerTransaction,lease:Readonly<ScannerLease>,
 publisher?:OversizedReviewSealPublisher):Promise<void>{
 if(!publisher)return;
 if(!/^[a-z0-9][a-z0-9-]{0,63}$/.test(lease.rootId)||![lease.jobId,lease.actorId,lease.workerId].every(value=>uuid.test(value))||
  !Number.isSafeInteger(lease.epoch)||lease.epoch<1)throw new Error('Invalid oversized review scan lease');
 const verified=await transaction.query(`
  SELECT id FROM library_scan_jobs
   WHERE id=$1 AND root_id=$2 AND actor_profile_id=$3 AND worker_id=$4 AND epoch=$5
    AND status='running' AND inventory_sealed AND lease_expires_at>clock_timestamp()
   FOR UPDATE`,[lease.jobId,lease.rootId,lease.actorId,lease.workerId,lease.epoch]);
 if(verified.rowCount!==1)throw new Error('Oversized review scan lease unavailable');
 await publisher.publishFromReconciledInventory(transaction,lease);
}
