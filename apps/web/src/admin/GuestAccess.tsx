import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccountError, accountRequest, type Principal } from '../app/local-account-api';
import { PasswordField } from '../app/PasswordField';
import { useOwnerObservation } from './owner-observation';

const endpoint = '/api/admin/guest-access';
type Policy = { enabled: boolean; revision: number };

export function GuestAccess({ user }: { user: Principal }) {
  const { sample, error, loading, refresh } = useOwnerObservation<Policy>(user, endpoint);
  const policy = sample?.value;
  const [change, setChange] = useState<Policy | null>(null);
  const [reauth, setReauth] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const mounted = useRef(false);
  const saving = useRef(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const passwordForm = useRef<HTMLFormElement>(null);
  const restoreFocus = useRef(false);
  const valid = typeof policy?.enabled === 'boolean' && Number.isSafeInteger(policy.revision);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (reauth) passwordForm.current?.querySelector('input')?.focus();
    else if (change) confirm.current?.focus();
    else if (restoreFocus.current && !loading && !busy && toggle.current) {
      restoreFocus.current = false;
      toggle.current.focus();
    }
  }, [change, reauth, busy, loading]);

  function close() {
    restoreFocus.current = true;
    setChange(null);
    setReauth(false);
  }
  async function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!change || saving.current) return;
    const password = reauth ? new FormData(event.currentTarget).get('current') : null;
    saving.current = true;
    setBusy(true);
    setNotice('');
    try {
      if (reauth) {
        await accountRequest('/api/auth/reauth', 'POST', { currentPassword: password });
        if (mounted.current) {
          setReauth(false);
          setNotice('Password confirmed. Review the change and confirm.');
        }
        return;
      }
      const saved = await accountRequest<Policy>(endpoint, 'PATCH', change);
      if (saved.enabled !== change.enabled || !Number.isSafeInteger(saved.revision)) throw Error();
      if (mounted.current) {
        close();
        setNotice(saved.enabled ? 'Guest access turned on.' : 'Guest access turned off.');
        refresh();
      }
    } catch (reason) {
      if (!mounted.current) return;
      if (reason instanceof AccountError && reason.code === 'REAUTH_REQUIRED') {
        setReauth(true);
      } else if (reauth) {
        setNotice('Could not confirm your password. Try again.');
        passwordForm.current?.reset();
      } else {
        close();
        setNotice(reason instanceof AccountError && reason.status === 409
          ? 'Another change was saved. Review the current setting.'
          : 'The change could not be confirmed. Check the current setting before trying again.');
        refresh();
      }
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return <section className="owner-card owner-guest-access" aria-labelledby="guest-access-title">
    <h2 id="guest-access-title">Guest access</h2>
    {loading ? <p role="status">Checking guest access…</p> : error || !valid ? <>
      <p role="alert">Guest access could not be checked.</p>
      <button onClick={refresh}>Retry guest access</button>
    </> : <>
      <p><strong>{policy.enabled ? 'On' : 'Off'}</strong> · {policy.enabled
        ? 'Visitors can listen without an account.' : 'Visitors need an account to listen.'}</p>
      {change ? <form ref={passwordForm} className="owner-form" onSubmit={apply}
        onKeyDown={event=>{ if (event.key === 'Escape' && !busy) { event.preventDefault(); close(); } }}>
        {reauth ? <PasswordField label="Your current password" name="current"/> :
          <p>{change.enabled ? 'Allow visitors to enter as guests again?' :
            'Turning this off ends current guest sessions and stops their playback. Guest playlists and bookmarks are kept.'}</p>}
        <div className="owner-actions">
          <button ref={confirm} className="owner-primary" disabled={busy}>
            {reauth ? 'Confirm password' : change.enabled ? 'Confirm turn on' : 'Confirm turn off'}
          </button>
          <button type="button" disabled={busy} onClick={close}>Cancel</button>
        </div>
      </form> : <button ref={toggle} onClick={() => {
        setNotice('');
        setChange({ enabled: !policy.enabled, revision: policy.revision });
      }}>{policy.enabled ? 'Turn off guest access' : 'Turn on guest access'}</button>}
    </>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
