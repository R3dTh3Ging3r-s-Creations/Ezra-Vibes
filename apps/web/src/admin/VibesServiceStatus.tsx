import { Link } from 'react-router-dom';
import type { Principal } from '../app/local-account-api';
import { localTime, useOwnerObservation } from './owner-observation';
import './owner-tools.css';

type Evidence = {state:'fresh'|'stale'|'unknown'; verifiedAt:string|null};
type Health = {checkedAt:string; database:string; libraryMounts:string; snapshotStorage:string; metadataCache:string; chapterWorkerSocket:string; databaseBackup:Evidence; isolatedRestore:Evidence};
const states:Record<string,string> = {
  reachable:'Reachable', unavailable:'Unavailable', attested:'Mount identity verified',
  'verification-failed':'Verification failed', configured:'Configured', 'not-configured':'Not configured',
  'room-for-one':'Room for one maximum-size snapshot', 'low-headroom':'Low headroom',
};
function EvidenceReading({value}:{value:Evidence}) {
  if (!value.verifiedAt || !Number.isFinite(Date.parse(value.verifiedAt)) || value.state === 'unknown') return <>Not verified</>;
  return <>{value.state === 'fresh' ? 'Current' : 'Overdue'} <time dateTime={value.verifiedAt}>{localTime(value.verifiedAt)}</time></>;
}
export default function VibesServiceStatus({user}:{user:Principal}) {
  const {sample, loading, error, refresh} = useOwnerObservation<Health>(user, '/api/admin/operator-status');
  const data = sample?.value;
  return <section className="owner-workspace" aria-labelledby="status-title">
    <header className="owner-heading"><div><h1 id="status-title" tabIndex={-1}>Service status</h1>
      <p>Playback dependencies and recovery checks.</p></div><button onClick={refresh}>Refresh checks</button></header>
    <p role="status">{loading ? 'Checking services…' : data ? (error ? 'Last successful check · ' : 'Checked ') + localTime(data.checkedAt) : ''}</p>
    {error && <div className="owner-notice"><p role="alert">{error}</p><button onClick={refresh}>Retry</button></div>}
    {data && <div className="owner-status-grid">
      <section><h2>Playback services</h2><dl>{([
        ['Media database', data.database], ['Library mounts', data.libraryMounts], ['Chapter worker connection', data.chapterWorkerSocket],
        ['Metadata cache configuration', data.metadataCache], ['Snapshot storage', data.snapshotStorage],
      ]).map(([label,state]) => <div key={label}><dt>{label}</dt><dd>{states[state] || 'Not verified'}</dd></div>)}</dl></section>
      <section><h2>Data protection</h2><dl><div><dt>Database backup</dt><dd><EvidenceReading value={data.databaseBackup}/></dd></div>
        <div><dt>Isolated restore drill</dt><dd><EvidenceReading value={data.isolatedRestore}/></dd></div></dl></section>
    </div>}
    {user.adminSections?.includes('library') && <Link className="owner-return" to="/admin/library">View library status</Link>}
  </section>;
}
