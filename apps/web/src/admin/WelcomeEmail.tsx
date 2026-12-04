import { useRef, useState, type FormEvent } from 'react';
import { PasswordField } from '../app/PasswordField';
import { accountRequest, AccountError } from '../app/local-account-api';

export async function sendWelcomeEmail(id: string, revision: number, password: string) {
  const key = 'vibes-welcome-operation:' + id + ':' + revision;
  const operationId = sessionStorage.getItem(key) || crypto.randomUUID();
  sessionStorage.setItem(key, operationId);
  try {
    const result = await accountRequest<{sent: boolean}>('/api/admin/accounts/' + id + '/welcome-email', 'POST', {
      revision, password, operationId,
    });
    if (!result.sent) throw Error('Could not confirm delivery.');
    sessionStorage.removeItem(key);
  } catch (error) {
    if (error instanceof AccountError && error.status === 409) sessionStorage.removeItem(key);
    throw error;
  }
}

export function WelcomeEmail({ account, disabled, reload }: {
  account: { id: string; email: string | null; revision: number };
  disabled: boolean;
  reload: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirmPassword, setConfirmPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const saving = useRef(false);
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving.current || disabled) return;
    const form = event.currentTarget;
    saving.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      if (confirmPassword) {
        await accountRequest('/api/auth/reauth', 'POST', {currentPassword: new FormData(form).get('current')});
        setConfirmPassword(false);
        setMessage('Password confirmed. You can now send the email.');
        return;
      }
      await sendWelcomeEmail(account.id, account.revision, String(new FormData(form).get('listenerPassword') ?? ''));
      setOpen(false);
      setMessage('Welcome email sent to ' + account.email + '.');
    } catch (e) {
      if (e instanceof AccountError && e.code === 'REAUTH_REQUIRED') {
        setConfirmPassword(true);
      } else {
        setError(e instanceof AccountError ? e.message : 'Could not confirm delivery. Retry this send.');
        if (e instanceof AccountError && e.status === 409) reload();
      }
    } finally {
      form.reset();
      saving.current = false;
      setBusy(false);
    }
  }
  return <section className="owner-welcome-email" aria-labelledby="welcome-heading">
    <h2 id="welcome-heading">Welcome email</h2>
    {open ? <form className="owner-form" onSubmit={send}>
      <p>The welcome message will include their username and password. Send it to <strong>{account.email}</strong>?</p>
      {confirmPassword
        ? <PasswordField key="owner" label="Your current password" name="current"/>
        : <div><PasswordField key="listener" label="Listener’s current password" name="listenerPassword" autocomplete="off"/>
            <small>If you don’t know their password, use Set new password first.</small></div>}
      <div className="owner-actions">
        <button className="owner-primary" disabled={busy || disabled}>{confirmPassword ? 'Confirm password' : busy ? 'Sending…' : 'Confirm send'}</button>
        <button type="button" disabled={busy} onClick={()=>{setOpen(false);setConfirmPassword(false);setMessage('');setError('');}}>Cancel</button>
      </div>
    </form> : <button disabled={disabled} onClick={()=>{setOpen(true);setMessage('');setError('');}}>Send welcome email</button>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
