import type { MediaRepository } from '../../db/repositories/media-repository.js';
import type { ObservedSource, ReconcileReport } from './scanner.js';
import type { UUID } from './media-types.js';
import type { PoolClient } from 'pg';

export class IdentityReconciler {
  constructor(private readonly repository: MediaRepository, private readonly actorProfileId: UUID, private readonly afterReconcile?: (rootId: string, client: PoolClient) => Promise<void>) {}
  async reconcile(rootId: string, entries: readonly ObservedSource[], onSource?: (processed:number) => void, transactionClient?: PoolClient): Promise<ReconcileReport> {
    const paths = new Set<string>();
    for (const source of entries) {
      if (!source.relativePath || source.relativePath.startsWith('/') || source.relativePath.includes('\\') || source.relativePath.split('/').some(part => !part || part === '.' || part === '..') || paths.has(source.relativePath) || !/^[a-f0-9]{64}$/.test(source.contentHash)) throw new Error('Invalid source inventory');
      paths.add(source.relativePath);
    }
    return transactionClient
      ? this.repository.reconcileSourcesInTransaction(transactionClient, rootId, entries, this.actorProfileId, this.afterReconcile, onSource)
      : this.repository.reconcileSources(rootId, entries, this.actorProfileId, this.afterReconcile, onSource);
  }
}
