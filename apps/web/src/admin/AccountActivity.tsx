import { Link } from 'react-router-dom';
import type { Principal } from '../app/local-account-api';
import { useOwnerObservation, localTime } from './owner-observation';
import './owner-tools.css';

const labels = {
  bootstrap: 'Owner account set up', recover: 'Owner access recovered', create: 'Listener created',
  delete: 'Listener permanently deleted', reset: 'Password reset', disable: 'Account disabled', enable: 'Account enabled', 'change-password': 'Own password changed',
  'change-contact': 'Account details changed', 'welcome-requested': 'Welcome email requested', 'send-welcome': 'Welcome email sent',
};
type AuditRow = { actor: string; target: string; action: keyof typeof labels; created_at: string };
export default function AccountActivity({user}: {user: Principal}) {
  const {sample, loading, error, refresh} = useOwnerObservation<{events: AuditRow[]}>(user, '/api/admin/account-activity');
  const canReturn = !user.adminSections || user.adminSections.includes('accounts');
  return <section className="owner-workspace" aria-labelledby="activity-title">
    <header className="owner-heading">
      <div><h1 id="activity-title" tabIndex={-1}>Account activity</h1>
        <p>The latest 50 account changes, newest first.</p></div>
      <button onClick={refresh} aria-label="Refresh account activity">Refresh</button>
    </header>
    <p role="status">{loading ? 'Loading account activity…' : error ? (sample ? 'Last successful check · ' + localTime(sample.readAt) : '') :
      sample?.value.events.length ? sample.value.events.length + ' changes loaded.' : 'No account changes recorded yet.'}</p>
    {error && <div className="owner-notice"><p role="alert">{error}</p><button onClick={refresh}>Retry</button></div>}
    {!!sample?.value.events.length && <ol className="owner-timeline" aria-label="Account changes">
      {sample.value.events.map((event, index) => <li key={event.created_at + index}>
        <div><strong>{labels[event.action] || 'Account updated'}</strong><span>{event.target}</span></div>
        <div><span>Changed by {event.actor}</span><time dateTime={event.created_at}>{localTime(event.created_at)}</time></div>
      </li>)}
    </ol>}
    <Link className="owner-return" to={canReturn ? '/admin/accounts' : '/music'} state={canReturn ? {returnFromActivity:true} : null}>{canReturn ? 'Back to accounts' : 'Back to music'}</Link>
  </section>;
}
