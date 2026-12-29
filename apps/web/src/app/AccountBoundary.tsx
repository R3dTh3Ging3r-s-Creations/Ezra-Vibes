import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../music/Icon';
import {
  accountRequest,
  AccountError,
  browserContext,
  choose,
  pendingExit,
  quietPlayers,
  setAccountScope,
  signOut,
  type Principal,
  type BrowserContext,
} from './local-account-api';
import { PasswordField } from './PasswordField';
import { AccountDetails } from './AccountDetails';
import './local-accounts.css';

const passwordChangedNotice = 'vibes-password-changed';

function Entry({
  revision,
  problem,
  retry,
}: {
  revision: BrowserContext | null;
  problem: string;
  retry: () => void;
}) {
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const message = useRef<HTMLParagraphElement>(null);
  const loginForm = useRef<HTMLFormElement>(null);
  const [passwordChanged] = useState(() => sessionStorage.getItem(passwordChangedNotice) === 'yes');
  useLayoutEffect(() => {
    if (passwordChanged) sessionStorage.removeItem(passwordChangedNotice);
    try {
      document.documentElement.dataset.appearance = localStorage.getItem('music-appearance') || 'system';
    } catch { /* Use the system appearance when browser storage is unavailable. */ }
    const oldTitle = document.title;
    document.title = 'Sign in to Vibes';
    return () => { document.title = oldTitle; };
  }, []);
  async function enter(action: 'guest' | 'login', credentials?: { username: string; password: string }) {
    if (busy || revision === null) return;
    setBusy(true);
    setError('');
    try {
      const next = await choose(action, revision, {
        ...credentials,
        returnTo: new URLSearchParams(location.search).get('returnTo') || '/music',
      });
      location.replace(next.destination);
    } catch (e) {
      const input = loginForm.current?.elements.namedItem('password');
      if (input instanceof HTMLInputElement) input.value = '';
      setError(e instanceof Error ? e.message : 'Try again.');
      if (e instanceof AccountError && (e.status === 409 || (action === 'guest' && e.status === 403))) retry();
      requestAnimationFrame(() => message.current?.focus());
    } finally {
      setBusy(false);
    }
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    // Read the actual controls, including values supplied by Safari or a password manager.
    const data = new FormData(e.currentTarget);
    void enter('login', {
      username: String(data.get('username') ?? '').trim(),
      password: String(data.get('password') ?? ''),
    });
  }
  return (
    <div className="vibes-entry">
      <header className="entry-masthead">
        <span className="brand"><Icon name="wave" />Ezra Vibes</span>
      </header>
      <main className="entry-panel" aria-labelledby="entry-title">
        <div className="entry-room">
          <h1 id="entry-title">Sign in to Vibes</h1>
          <p>Pick up your music and audiobooks across devices.</p>
        </div>
        <div className="entry-controls">
          {sessionStorage.getItem('vibes-exit-superseded') ? (
            <>
              <p role="status">
                Another tab changed this browser’s session. Your sign-out or forget request no longer
                applies.
              </p>
              <button
                onClick={() => {
                  sessionStorage.removeItem('vibes-exit-superseded');
                  retry();
                }}
              >
                Open current session
              </button>
            </>
          ) : pendingExit() ? (
            <>
              <p role="status">{problem || 'Signing you out…'}</p>
              {problem && <button onClick={retry}>Retry sign-out</button>}
            </>
          ) : (
            <>
              <form ref={loginForm} onSubmit={submit}>
                {passwordChanged && <p role="status">Password changed. Sign in again with your new password on each device.</p>}
                <label>
                  Username
                  <input
                    required
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    name="username"
                    autoCorrect="off"
                  />
                </label>
                <PasswordField label="Password" name="password" />
                {error && (
                  <p role="alert" ref={message} tabIndex={-1}>
                    {error}
                  </p>
                )}
                <button className="vibes-primary" disabled={busy || revision === null}>
                  Sign in
                </button>
              </form>
              <details className="entry-help">
                <summary>Forgot your password?</summary>
                <p>Ask the Vibes owner to reset it.</p>
              </details>
              <div className="entry-guest">
                {revision?.guestAccessEnabled === false ? <p>Guest access is off. Sign in with a Vibes account to listen.</p> : <>
                <button disabled={busy || revision === null} onClick={() => void enter('guest')} aria-describedby="guest-note">
                  <Icon name="play" />Continue as guest
                </button>
                <p id="guest-note">Guest playlists and bookmarks stay in this browser. Anyone using guest mode here can see them.</p>
                </>}
              </div>
              {problem && (
                <p role="alert" tabIndex={-1}>
                  {problem}
                </p>
              )}
              {problem && <button onClick={retry}>Try again</button>}
            </>
          )}
        </div>
      </main>
    </div>
  );
}
export function AccountBoundary({ children }: { children: (p: Principal) => ReactNode }) {
  const [principal, setPrincipal] = useState<Principal | null>(null),
    [revision, setRevision] = useState<BrowserContext | null>(null),
    [error, setError] = useState(''),
    [attempt, retry] = useState(0);
  useEffect(() => {
    let alive = true,
      epoch = 0,
      timer: ReturnType<typeof setTimeout>,
      expiry: ReturnType<typeof setTimeout>;
    const onLogin = location.pathname === '/login';
    const proofLifetime = 60_000;
    const refreshInterval = 30_000;
    const retryInterval = 5_000;
    let checking = false;
    function clear() {
      setAccountScope(null);
      quietPlayers();
      if (alive) {
        setPrincipal(null);
        setRevision(null);
      }
    }
    function chooser() {
      if (!onLogin) {
        const ret =
          location.pathname === '/' ? '/music' : location.pathname + location.search + location.hash;
        location.replace('/login?returnTo=' + encodeURIComponent(ret));
      }
    }
    let identity = '',
      proofUntil = 0;
    let resumeMedia: Array<{ el: HTMLMediaElement; url: string }> = [];
    const restoring = new WeakSet<HTMLMediaElement>();
    function playbackActive() {
      return resumeMedia.length > 0 || [...document.querySelectorAll<HTMLMediaElement>('audio,video')]
        .some(el => !el.paused && !el.ended);
    }
    function schedulePlaybackCheck(delay: number) {
      clearTimeout(timer);
      if (playbackActive()) timer = setTimeout(() => {
        if (playbackActive()) void check();
      }, Math.max(0, delay));
    }
    function hold() {
      for (const el of document.querySelectorAll<HTMLMediaElement>('audio,video')) {
        if (!el.paused) {
          resumeMedia.push({ el, url: el.currentSrc });
          el.pause();
        }
      }
    }
    function restore() {
      for (const { el, url } of resumeMedia) {
        if (el.isConnected && el.currentSrc === url) {
          restoring.add(el);
          void el.play().catch(() => restoring.delete(el));
        }
      }
      resumeMedia = [];
    }
    async function check() {
      if (checking) return;
      checking = true;
      const seq = ++epoch,
        started = performance.now();
      clearTimeout(timer);
      try {
        if (sessionStorage.getItem('vibes-exit-superseded')) {
          clear();
          return;
        }
        const exit = pendingExit();
        if (exit) {
          clear();
          try {
            await choose(exit.action, { revision: exit.revision, contextTag: exit.contextTag });
          } catch (e) {
            if (!(e instanceof AccountError && e.code === 'SESSION_SUPERSEDED')) throw e;
            sessionStorage.setItem('vibes-exit-superseded', '1');
            sessionStorage.removeItem('vibes-account-exit');
            setError('Session changed.');
            return;
          }
          sessionStorage.removeItem('vibes-account-exit');
        }
        const p = await accountRequest<Principal>('/api/session');
        if (!alive || seq !== epoch) return;
        if (!p.profileId || !['guest', 'account'].includes(p.principalKind))
          throw Error('Unable to verify your account.');
        if (performance.now() >= started + proofLifetime) throw Error('Session check expired.');
        if (onLogin) {
          location.replace('/music');
          return;
        }
        const key = p.contextTag + '/' + p.profileId + '/' + p.contextRevision;
        if (key === identity) restore();
        else {
          resumeMedia = [];
          quietPlayers();
        }
        identity = key;
        proofUntil = started + proofLifetime;
        setAccountScope(p);
        setPrincipal(p);
        setError('');
        clearTimeout(expiry);
        expiry = setTimeout(
          () => {
            if (!playbackActive()) return;
            identity = '';
            resumeMedia = [];
            clear();
            setError('Listening paused. Vibes could not verify your session.');
          },
          Math.max(0, proofUntil - performance.now()),
        );
        schedulePlaybackCheck(started + refreshInterval - performance.now());
      } catch (e) {
        if (!alive || seq !== epoch) return;
        if (e instanceof AccountError && e.status === 401 && !pendingExit()) {
          clearTimeout(expiry);
          identity = '';
          resumeMedia = [];
          clear();
          chooser();
          if (!onLogin) return;
          try {
            if (!navigator.locks)
              throw Error('Open Vibes in an up-to-date Safari, Chrome, Edge or Firefox browser.');
            const rev = await browserContext();
            if (alive && seq === epoch) {
              setRevision(rev);
              setError('');
            }
          } catch (err) {
            if (alive) setError(err instanceof Error ? err.message : 'Could not open Vibes.');
          }
        } else {
          if (!identity || performance.now() >= proofUntil) {
            clear();
            identity = '';
            resumeMedia = [];
          }
          setError(
            pendingExit()
              ? 'Sign-out could not be confirmed. Retry to finish.'
              : 'Vibes could not verify your session. Try again.',
          );
          if (!pendingExit() && !onLogin) schedulePlaybackCheck(retryInterval);
        }
      } finally {
        if (seq === epoch) checking = false;
      }
    }
    const play = (event: Event) => {
      const el = event.target;
      if (!(el instanceof HTMLMediaElement) || el.paused) return;
      if (restoring.delete(el) && performance.now() < proofUntil) {
        schedulePlaybackCheck(proofUntil - proofLifetime + refreshInterval - performance.now());
        return;
      }
      if (performance.now() >= proofUntil) hold();
      void check();
    };
    const pause = () => {
      if (!playbackActive()) clearTimeout(timer);
    };
    const changed = (event: StorageEvent) => {
      if (event.key === 'vibes-account-change') {
        invalidate();
      }
    };
    const focus = () => {
      if (document.visibilityState !== 'visible') return;
      if (performance.now() >= proofUntil) hold();
      void check();
    };
    const resume = () => {
      if (document.visibilityState !== 'visible') return;
      hold();
      // A request from before the tab was suspended cannot confirm its return.
      checking = false;
      void check();
    };
    const pageshow = (event: PageTransitionEvent) => {
      if (event.persisted) resume();
    };
    function invalidate() {
      clearTimeout(expiry);
      checking = false;
      clear();
      identity = '';
      resumeMedia = [];
      void check();
    }
    window.addEventListener('vibes-session-check', invalidate);
    window.addEventListener('focus', focus);
    window.addEventListener('storage', changed);
    document.addEventListener('play', play, true);
    document.addEventListener('pause', pause, true);
    document.addEventListener('ended', pause, true);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', pageshow);
    void check();
    return () => {
      alive = false;
      clearTimeout(timer);
      clearTimeout(expiry);
      window.removeEventListener('vibes-session-check', invalidate);
      window.removeEventListener('focus', focus);
      window.removeEventListener('storage', changed);
      document.removeEventListener('play', play, true);
      document.removeEventListener('pause', pause, true);
      document.removeEventListener('ended', pause, true);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', pageshow);
    };
  }, [attempt]);
  if (!principal) {
    const choosing =
      location.pathname === '/login' &&
      (revision || pendingExit() || sessionStorage.getItem('vibes-exit-superseded'));
    if (choosing)
      return <Entry revision={revision} problem={error} retry={() => retry((n) => n + 1)} />;
    return (
      <main className="vibes-card">
        <p role="status">{error || 'Opening Vibes…'}</p>
        {error && <button onClick={() => retry((n) => n + 1)}>Try again</button>}
      </main>
    );
  }
  return <div key={[principal.contextTag, principal.profileId, principal.contextRevision].join('/')}>{children(principal)}</div>;
}
export function AccountMenu({ user }: { user: Principal }) {
  const [error, setError] = useState(''),
    [forget, setForget] = useState(false),
    [changing, setChanging] = useState(false);
  async function change(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (changing) return;
    // Autofill can replace the visible values without notifying React.
    const form = e.currentTarget;
    const data = new FormData(form);
    const password = data.get('password');
    if (password !== data.get('confirmPassword')) {
      setError('The new passwords do not match. Check both entries and try again.');
      const confirmation = form.elements.namedItem('confirmPassword');
      if (confirmation instanceof HTMLInputElement) confirmation.focus();
      return;
    }
    setError('');
    setChanging(true);
    try {
      await accountRequest('/api/auth/change-password', 'POST', {
        currentPassword: data.get('currentPassword'),
        password,
        operationId: crypto.randomUUID(),
      });
    } catch (e) {
      setError(e instanceof AccountError && e.status < 500
        ? e.message
        : 'Could not confirm the change. Try signing in with your new password before trying again.');
      setChanging(false);
      return;
    } finally {
      form.reset();
    }
    quietPlayers();
    // The server has already ended all sessions, even if browser storage fails.
    try { sessionStorage.setItem(passwordChangedNotice, 'yes'); } catch {}
    try { localStorage.setItem('vibes-account-change', crypto.randomUUID()); } catch {}
    location.replace('/login');
  }
  return (
    <section className="vibes-card">
      <Link to="/music">← Music</Link>
      <h1>{user.username || 'Listening as a guest'}</h1>
      {user.canManageAccounts && (
        <p>
          <Link to="/admin">{(user.adminSections ?? ['accounts']).includes('accounts') ? 'Admin · Accounts' : 'Admin'}</Link>
        </p>
      )}
      {user.principalKind === 'guest' ? (
        <>
          <p>Guest listening history belongs to this browser.</p>
          <button onClick={() => void signOut('logout', user)}>Sign in to an account</button>
          <button onClick={() => (forget ? void signOut('forget-guest', user) : setForget(true))}>
            {forget ? 'Confirm forget guest' : 'Forget guest on this device'}
          </button>
        </>
      ) : (
        <>
        <AccountDetails/>
        <details>
          <summary>Change password</summary>
          <form onSubmit={change}>
            <PasswordField label="Current password" name="currentPassword" />
            <small>Use 15–128 characters. Changing your password signs you out on all devices.</small>
            <PasswordField creating label="New password" name="password" />
            <PasswordField creating label="Confirm new password" name="confirmPassword" />
            {error && <p role="alert">{error}</p>}
            <button className="vibes-primary" disabled={changing}>
              {changing ? 'Changing password…' : 'Change password'}
            </button>
          </form>
        </details>
        </>
      )}
      <button onClick={() => void signOut('logout', user)}>Sign out</button>
    </section>
  );
}
