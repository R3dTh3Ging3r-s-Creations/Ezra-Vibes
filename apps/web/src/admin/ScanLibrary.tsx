import { useEffect, useRef, useState } from 'react';
import { adminRequest, AdminRequestError } from './admin-api';
import type { Principal } from '../app/local-account-api';
import { localTime, ownerScope } from './owner-observation';

const endpoint = '/api/admin/library/scans';
const targets = {music: 'Music', audiobooks: 'Audiobooks', both: 'Both'} as const;
type Selection = keyof typeof targets;
type Scan = {
  id: string; rootId: string; kind: 'music' | 'audiobooks'; status: 'queued' | 'scanning' | 'finished' | 'stopped';
  checked: number | null; added: number | null; updated: number | null; skipped: number | null;
  reason: string | null; resumable: boolean; createdAt: string;
};
type Result = {jobs: Scan[]};
const statusLabels = {queued: 'Queued', scanning: 'Scanning', finished: 'Finished', stopped: 'Stopped'};
const counts = {checked: 'Files checked', added: 'Added', updated: 'Updated', skipped: 'Skipped'} as const;
const countKeys = Object.keys(counts) as (keyof typeof counts)[];
const active = (scan: Scan) => scan.status === 'queued' || scan.status === 'scanning';

export default function ScanLibrary({user}: {user: Principal}) {
  const [selection, setSelection] = useState<Selection>('both');
  const [jobs, setJobs] = useState<Scan[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const [denied, setDenied] = useState(false);
  const [revision, refresh] = useState(0);
  const mutation = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const scope = ownerScope(user);
  useEffect(() => () => mutation.current?.abort(), []);

  useEffect(() => {
    if (busy || denied) return;
    let closed = false, reading = false;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      if (reading || document.hidden || closed) return;
      clearTimeout(timer);
      reading = true;
      const version = generation.current;
      let delay = 10000;
      try {
        const result = await adminRequest<Result>(endpoint, {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]),
          headers: {'X-Expected-Profile-Id': user.profileId},
        });
        if (closed || version !== generation.current) return;
        setJobs(result.jobs);
        setReadError('');
        delay = result.jobs.some(active) ? 3000 : 30000;
      } catch (failure) {
        if (closed || version !== generation.current) return;
        if (failure instanceof AdminRequestError && [401,403].includes(failure.status)) {
          setDenied(true);
          setJobs(null);
          setReadError('Owner access is required to view scans.');
          return;
        }
        setReadError('Scan status could not be refreshed. Try again to see the latest progress.');
      } finally {
        reading = false;
        if (!closed && !document.hidden) timer = setTimeout(load, delay);
      }
    }
    void load();
    document.addEventListener('visibilitychange', load);
    return () => {closed = true; abort.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', load);};
  }, [revision, busy, denied, user.profileId]);

  async function submit(resumeId?: string) {
    if (mutation.current || denied) return;
    const abort = new AbortController();
    mutation.current = abort;
    generation.current++;
    setBusy(true);
    setNotice('Sending scan request…');
    setError('');
    try {
      // Keep the key until acknowledged, including across a reload after a lost response.
      const storageKey = 'vibes-scan-request:' + scope + ':' + selection;
      const requestId = resumeId ? undefined : sessionStorage.getItem(storageKey) || crypto.randomUUID();
      if (requestId) sessionStorage.setItem(storageKey, requestId);
      const result = await adminRequest<Result>(resumeId ? endpoint + '/' + encodeURIComponent(resumeId) + '/resume' : endpoint, {
        method: 'POST', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]),
        headers: {'X-Expected-Profile-Id': user.profileId},
        body: JSON.stringify(resumeId ? {} : {selection, requestId}),
      });
      if (abort.signal.aborted) return;
      if (requestId) sessionStorage.removeItem(storageKey);
      setJobs(previous => [...result.jobs, ...(previous ?? []).filter(job => !result.jobs.some(newJob => newJob.id === job.id))]);
      setNotice(resumeId ? 'Resume request accepted.' : 'Scan request accepted.');
    } catch (failure) {
      if (abort.signal.aborted) return;
      setNotice('');
      if (failure instanceof AdminRequestError && [401,403].includes(failure.status)) {
        setJobs(null);
        setDenied(true);
      }
      setError(failure instanceof AdminRequestError ? failure.message : 'Confirmation was interrupted. Check the saved status before retrying.');
    } finally {
      if (!abort.signal.aborted) {mutation.current = null; setBusy(false); refresh(n => n + 1);}
    }
  }

  return <section aria-labelledby="scan-library-title">
    <h2 id="scan-library-title">Library scans</h2>
    <form className="admin-actions" onSubmit={event => {event.preventDefault(); void submit();}}>
      <label>Library to scan <select value={selection} disabled={busy || denied} onChange={event => setSelection(event.target.value as Selection)}>
        {Object.entries(targets).map(([id,label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <button type="submit" className="vibes-primary" disabled={busy || denied}>Scan Library</button>
    </form>
    <p role="status">{notice}</p>
    {error && <p role="alert">{error}</p>}
    {readError && <p role="alert">{readError}</p>}
    {!denied && <button type="button" onClick={() => refresh(n => n + 1)}>Refresh status</button>}
    {jobs === null && !readError && !denied && <p>Loading saved scans…</p>}
    {jobs?.length === 0 && <p>No scans requested yet.</p>}
    <div className="library-timeline">
      {jobs?.map(job => <article key={job.id} className="admin-card">
        <h3>{targets[job.kind]}{job.rootId !== job.kind && ' · ' + job.rootId} · {statusLabels[job.status]}</h3>
        <small>Requested <time dateTime={job.createdAt}>{localTime(job.createdAt)}</time></small>
        <dl>{countKeys.filter(key => job[key] != null).map(key =>
          <div className="scan-count" key={key}><dt>{counts[key]}</dt><dd>{job[key]?.toLocaleString()}</dd></div>
        )}</dl>
        {job.status === 'stopped' && <>
          <p>{job.reason || 'The worker stopped before publication.'}</p>
          {job.resumable ? <button type="button" disabled={busy || denied} onClick={() => void submit(job.id)}>Resume scan</button>
            : <p>Start a new scan after resolving the issue.</p>}
        </>}
      </article>)}
    </div>
  </section>;
}
