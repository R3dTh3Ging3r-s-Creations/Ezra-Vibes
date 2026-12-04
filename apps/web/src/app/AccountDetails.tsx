import { useEffect, useRef, useState, type FormEvent } from 'react';
import { PasswordField } from './PasswordField';
import { AccountError, accountRequest } from './local-account-api';

type Details = { username: string; email: string | null; revision: number };
const endpoint = '/api/auth/account';

export function AccountDetails() {
  const [saved, setSaved] = useState<Details | null>(null);
  const [load, reload] = useState(0);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [reloadNeeded, setReloadNeeded] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const usernameField = useRef<HTMLInputElement>(null);
  const saving = useRef(false);

  useEffect(() => {
    let active = true;
    setError('');
    setSaved(null);
    accountRequest<Details>(endpoint).then(details => {
      if (active) setSaved(details);
    }).catch(e => {
      if (active) setError(e instanceof Error ? e.message : 'Could not load your account details.');
    });
    return () => { active = false; };
  }, [load]);
  useEffect(() => {
    if (editing) usernameField.current?.focus();
  }, [editing]);

  function close() {
    setEditing(false);
    setReloadNeeded(false);
    requestAnimationFrame(() => editButton.current?.focus());
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!saved || saving.current) return;
    const form = event.currentTarget, data = new FormData(form);
    saving.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await accountRequest<Details>(endpoint, 'PATCH', {
        username: String(data.get('username') ?? '').trim(),
        email: String(data.get('email') ?? '').trim(),
        currentPassword: data.get('currentPassword'),
        revision: saved.revision,
        operationId: crypto.randomUUID(),
      });
      setSaved(result);
      close();
      setMessage('Account details saved. Sign in with ' + result.username + '.');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not confirm the change.');
      setReloadNeeded(!(e instanceof AccountError) || e.status === 409 || e.status >= 500);
    } finally {
      const password = form.elements.namedItem('currentPassword');
      if (password instanceof HTMLInputElement) password.value = '';
      saving.current = false;
      setBusy(false);
    }
  }
  function loadSaved() {
    close();
    setMessage('');
    reload(n => n + 1);
  }
  return <section className="vibes-account-details" aria-labelledby="account-details-title">
    <h2 id="account-details-title">Account details</h2>
    {saved ? editing ? <form onSubmit={save}>
      <div><label>Username<input ref={usernameField} name="username" defaultValue={saved.username} required
        autoComplete="username" spellCheck={false} autoCapitalize="none" autoCorrect="off"
        pattern="[a-zA-Z0-9._\-]{3,40}" aria-describedby="account-name-help"/></label>
        <small id="account-name-help">3–40 letters, numbers, dots, underscores or hyphens.</small></div>
      <label>Email address<input name="email" type="email" defaultValue={saved.email ?? ''} required
        maxLength={254} autoComplete="email" autoCapitalize="none" spellCheck={false}/></label>
      <PasswordField label="Confirm with your current password" name="currentPassword"/>
      <div className="account-detail-actions"><button className="vibes-primary" disabled={busy}>Save changes</button>
        <button type="button" disabled={busy} onClick={()=>{setError('');close();}}>Cancel</button></div>
    </form> : <>
      <dl><div><dt>Username</dt><dd>{saved.username}</dd></div>
        <div><dt>Email address</dt><dd>{saved.email || 'No email address yet'}</dd></div></dl>
      <button ref={editButton} onClick={()=>{setEditing(true);setMessage('');setError('');}}>Edit account details</button>
    </> : !error && <p role="status">Loading account details…</p>}
    {error && <p role="alert">{error}</p>}
    {((!saved && error) || reloadNeeded) && <button disabled={busy} onClick={loadSaved}>Reload saved details</button>}
    {message && <p role="status">{message}</p>}
  </section>;
}
