import type { Pool, PoolClient, QueryConfig } from 'pg';

export interface MediaAdmissionOptions {signal?:AbortSignal;onConnectionLost?:(error:Error)=>void;durablePublication?:true}
const durableCommitAckMs=15_000;

export async function lockLibraryMediaAdmission(client: Pick<PoolClient, 'query'>,signal?:AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await client.query('SET LOCAL statement_timeout = 0');
  for (;;) {
    signal?.throwIfAborted();
    const result = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_xact_lock(hashtext('library-media-admission')) AS acquired");
    signal?.throwIfAborted();
    if (result.rows[0]?.acquired) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** Serializes complete filesystem scans with approved-media publication. The
 * scanner holds this transaction-scoped lock while it inventories a root;
 * upload publication takes the same key before its atomic final rename.
 */
export class LibraryMediaAdmission {
  constructor(private readonly database: Pick<Pool, 'connect'>) {}
  async run<T>(operation: (client: PoolClient) => Promise<T>,options:MediaAdmissionOptions={}): Promise<T> {
    options.signal?.throwIfAborted();
    const client = await this.database.connect();
    let connectionFailure: Error | undefined;
    // A checked-out pg client can emit an error during a long scan. Observe it
    // so a dead admission session cannot crash the process or be reused.
    const onConnectionError = (error: Error) => { connectionFailure ??= error;try{options.onConnectionLost?.(error);}catch{/* Error reporting must not replace the database failure. */} };
    client.on('error', onConnectionError);
    try {
      await client.query('BEGIN');
      await lockLibraryMediaAdmission(client,options.signal);
      const result = await operation(client);
      if (connectionFailure) throw connectionFailure;
      options.signal?.throwIfAborted();
      // A large durable catalog commit can outlast the pool's normal client
      // read timeout while PostgreSQL evaluates deferred guards and flushes WAL.
      // Extend only this command's acknowledgement, never the DB lease/guards.
      const durableCommit: QueryConfig & {query_timeout:number}={text:'COMMIT',query_timeout:durableCommitAckMs};
      await client.query(options.durablePublication?durableCommit:'COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => { connectionFailure ??= new Error('Admission connection unavailable'); });
      throw error;
    } finally { client.release(connectionFailure); client.off('error', onConnectionError); }
  }
}

/** Participants accept either database-only or attested physical admission. */
export type MediaAdmission = Pick<LibraryMediaAdmission,'run'>;
