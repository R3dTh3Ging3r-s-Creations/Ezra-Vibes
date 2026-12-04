import type {QuarantineRemover} from './quarantine-remover.js';
import type {ResumableSessionStore} from './resumable-session-store.js';

interface CleanupPassOptions {
  store: Pick<ResumableSessionStore, 'listAbandonedForCleanup' | 'cleanupAbandoned'>;
  remover: Pick<QuarantineRemover, 'remove'>;
  after?: string | null;
  limit?: number;
}

/**
 * One bounded operator/worker pass, not an API endpoint or a timer.
 * Discovery is advisory: the store rechecks eligibility under its transaction
 * and the remover holds the physical session fence. Continue from nextAfter,
 * then start a later sweep from null to retry failed or newly eligible rows.
 */
export async function runAbandonedUploadCleanupPass({
  store, remover, after = null, limit = 10,
}: CleanupPassOptions) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError('Invalid abandoned upload cleanup batch size');
  }
  const candidates = await store.listAbandonedForCleanup(after, limit + 1);
  const batch = candidates.slice(0, limit);
  let cleaned = 0, skipped = 0, failed = 0;
  for (const id of batch) {
    try {
      const removed = await store.cleanupAbandoned(id, (sessionId, chunks, hasAssembly) =>
        remover.remove(sessionId, chunks, hasAssembly));
      if (removed) cleaned++;
      else skipped++;
    } catch {
      // Reservations survive failure; do not expose paths or account details.
      failed++;
    }
  }
  return {
    attempted: batch.length, cleaned, skipped, failed,
    nextAfter: candidates.length > limit ? batch.at(-1) ?? null : null,
  };
}
