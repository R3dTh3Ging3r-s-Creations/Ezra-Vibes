import type {DurableScanJob} from './durable-scan-store.js';

export interface DurableScanCompletionReceipt {
  version: 1;
  scanId: string;
  rootId: string;
  epoch: number;
  configurationDigest: string;
  completedAt: string;
  verifiedFiles: number;
  verdict: 'catalog-committed';
}

/** Use committed job state, not an in-process runner result. */
export function completionReceiptFor(job: DurableScanJob): DurableScanCompletionReceipt | undefined {
  if (job.status !== 'completed' || !job.completedAt) return undefined;
  return {
    version: 1,
    scanId: job.id,
    rootId: job.rootId,
    epoch: job.epoch,
    configurationDigest: job.configurationDigest,
    completedAt: job.completedAt,
    verifiedFiles: job.verifiedFiles,
    verdict: 'catalog-committed',
  };
}
