import {retryTransport, transportInterrupted} from '../api/retry-transport';
import type { Session } from '../api/auth/session';
export const localAccounts = import.meta.env.VITE_VIBES_ACCOUNTS === 'true';
export type Principal = Session & {
  profileId: string;
  role: 'member' | 'admin';
  principalKind: 'account' | 'guest';
  username: string | null;
  canManageAccounts: boolean;
  adminSections?: string[];
  adminOperations?: string[];
  contextRevision: number;
  contextTag: string;
};
let currentProfileId: string | null = null;
let currentScope: string | null = null;
export function setAccountScope(user: Principal | null) {
  currentProfileId = user?.profileId ?? null;
  currentScope = user ? user.contextTag + '.' + user.contextRevision : null;
}
export function fenceAccountWrite(headers: Headers, method?: string) {
  if (localAccounts && method && !['GET', 'HEAD'].includes(method))
    headers.set('X-Vibes-Account-Scope', currentScope || 'signed-out');
}
export function canAdminOperation(user: Principal, operation: string) {
  if (!user.canManageAccounts || user.principalKind !== 'account') return false;
  if (user.adminSections === undefined && user.adminOperations === undefined)
    return ['accounts.create', 'accounts.reset', 'accounts.enable', 'accounts.disable'].includes(operation);
  return user.adminOperations?.includes(operation) === true;
}
export function fenceAdminRequest(headers: Headers, method = 'GET') {
  if (!localAccounts) return;
  fenceAccountWrite(headers, method);
  if (currentProfileId && !headers.has('X-Expected-Profile-Id')) headers.set('X-Expected-Profile-Id', currentProfileId);
}
export class AccountError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}
export async function accountRequest<T>(path: string, method = 'GET', data?: unknown): Promise<T> {
  const headers = new Headers();
  if (data !== undefined) headers.set('Content-Type', 'application/json');
  if (path === '/api/auth/account') headers.set('X-Vibes-Account-Scope', currentScope || 'signed-out');
  else if (path.startsWith('/api/admin/')) fenceAdminRequest(headers, method);
  else if (path === '/api/auth/reauth' || path === '/api/auth/change-password')
    fenceAccountWrite(headers, method);
  const request = async () => {
    const response = await fetch(path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      ...(path === '/api/session' ? { priority: 'high' as const } : {}),
      signal: AbortSignal.timeout(path.endsWith('/welcome-email') ? 20000 : 4000),
      headers,
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new AccountError(
        result.error || 'Vibes is temporarily unavailable.',
        response.status,
        result.code,
      );
    }
    return await response.json() as T;
  };
  // Context initialization returns the existing context when its cookie is present.
  return (path === '/api/session' && method === 'GET') || path === '/api/auth/context'
    ? retryTransport(request) : request();
}
export type BrowserContext = { revision: number; contextTag: string; guestAccessEnabled?: boolean };
export async function browserContext(): Promise<BrowserContext> {
  return navigator.locks.request('vibes-account-choice', async () => {
    await accountRequest('/api/auth/context', 'POST', {});
    return accountRequest<BrowserContext>('/api/auth/context');
  });
}
export async function choose(action: string, ctx: BrowserContext, data: Record<string, unknown> = {}) {
  return navigator.locks.request('vibes-account-choice', async () => {
    const submit = () => accountRequest<{ destination: string; revision: number }>(
      '/api/auth/' + action,
      'POST',
      { ...data, revision:ctx.revision, contextTag:ctx.contextTag },
    );
    let result;
    try {
      result = await submit();
    } catch (error) {
      if (action !== 'guest' || !transportInterrupted(error)) throw error;
      const current = await accountRequest<BrowserContext>('/api/auth/context');
      if (current.contextTag !== ctx.contextTag) throw new AccountError('Browser session changed. Try again.', 409);
      if (current.revision === ctx.revision) {
        // The original request and this retry compete for the same revision.
        try { result = await submit(); }
        catch (retryError) {
          if (!(retryError instanceof AccountError && retryError.status === 409) && !transportInterrupted(retryError)) throw retryError;
        }
      }
      if (!result) {
        const session = await accountRequest<Principal>('/api/session').catch(reason => {
          if (reason instanceof AccountError && reason.status === 401)
            throw new AccountError('The connection changed. Choose guest again.', 409);
          throw reason;
        });
        if (session.principalKind !== 'guest' || session.contextTag !== ctx.contextTag || session.contextRevision !== ctx.revision + 1)
          throw new AccountError('Browser session changed. Try again.', 409);
        const target = new URL(typeof data.returnTo === 'string' ? data.returnTo : '/music', location.origin);
        const destination = target.origin === location.origin && /^\/(music|audiobooks|account)(\/|$)/.test(target.pathname)
          ? target.pathname + target.search + target.hash : '/music';
        result = {destination, revision: session.contextRevision};
      }
    }
    localStorage.setItem('vibes-account-change', crypto.randomUUID());
    return result;
  });
}
export function quietPlayers() {
  document.querySelectorAll<HTMLMediaElement>('audio,video').forEach((el) => {
    el.pause();
    el.removeAttribute('src');
    el.load();
  });
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
}
export function pendingExit() {
  try {
    return JSON.parse(sessionStorage.getItem('vibes-account-exit') || 'null') as
      | ({ action: string } & BrowserContext)
      | null;
  } catch {
    return null;
  }
}
export async function signOut(action: string, user: Principal) {
  sessionStorage.setItem(
    'vibes-account-exit',
    JSON.stringify({ action, revision: user.contextRevision, contextTag: user.contextTag }),
  );
  quietPlayers();
  location.replace('/login');
}
