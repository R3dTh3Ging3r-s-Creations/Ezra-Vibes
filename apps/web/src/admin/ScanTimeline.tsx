import { useEffect, useRef, useState } from 'react';
import type { ManagedLibraryStatus } from './managed-library-api';

export function ScanTimeline({
  snapshot,
  root,
}: {
  snapshot: ManagedLibraryStatus;
  root: string;
}) {
  const jobs = snapshot.items.filter((job) => !root || job.rootId === root);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const previous = useRef(new Map<string, string>());
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const updates = snapshot.items.filter(
      (job) =>
        previous.current.get(job.id) === 'running' && job.status !== 'running',
    );
    previous.current = new Map(
      snapshot.items.map((job) => [job.id, job.status]),
    );
    if (updates.length)
      setNotice(
        updates
          .map((job) => 'Scan ' + job.id.slice(0, 8) + ' ' + job.status + '.')
          .join(' '),
      );
  }, [snapshot]);
  useEffect(() => {
    if (expanded && !jobs.some((job) => job.id === expanded)) {
      setExpanded(null);
      heading.current?.focus();
    }
  }, [expanded, jobs]);
  return (
    <>
      <h3 tabIndex={-1} ref={heading}>
        Scan history
      </h3>
      <p className="sr-only" role="status">
        {notice}
      </p>
      <div className="library-timeline">
        {jobs.map((job) => {
          const status =
            job.status === 'completed'
              ? 'Catalog committed'
              : job.status === 'interrupted'
                ? 'Interrupted'
                : job.lease === 'expired'
                  ? 'Worker lease expired'
                  : 'Running';
          return (
            <article key={job.id} className="library-detail">
              <button
                type="button"
                aria-expanded={expanded === job.id}
                aria-controls={'scan-' + job.id}
                onClick={() => setExpanded(expanded === job.id ? null : job.id)}
              >
                <strong>
                  {
                    snapshot.roots.find((entry) => entry.id === job.rootId)
                      ?.label
                  }
                </strong>{' '}
                · {status}
                <small>
                  Saved {new Date(job.updatedAt).toLocaleString()} ·{' '}
                  {job.id.slice(0, 8)}
                </small>
              </button>
              {expanded === job.id && (
                <div id={'scan-' + job.id}>
                  <p>
                    {job.completion
                      ? 'The catalog committed this scan.'
                      : job.lease === 'expired'
                        ? 'Completion is unconfirmed.'
                        : 'The server operator manages this scan.'}
                  </p>
                  <dl>
                    <dt>Verified files</dt>
                    <dd>{job.verifiedFiles?.toLocaleString() ?? 'Unknown'}</dd>
                    <dt>Staged records</dt>
                    <dd>{job.stagedRows.toLocaleString()}</dd>
                    <dt>Staged bytes</dt>
                    <dd>{job.stagedBytes.toLocaleString()}</dd>
                    <dt>Generation</dt>
                    <dd>{job.epoch}</dd>
                    <dt>Scan reference</dt>
                    <dd>{job.id}</dd>
                  </dl>
                </div>
              )}
            </article>
          );
        })}
      </div>
    </>
  );
}
