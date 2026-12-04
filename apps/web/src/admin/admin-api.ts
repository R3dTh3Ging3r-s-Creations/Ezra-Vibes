import {fenceAdminRequest,localAccounts} from '../app/local-account-api';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';
export class AdminRequestError extends Error {constructor(message:string,readonly status:number,readonly code?:string,readonly requestGeneration?:number){super(message);}}
export async function adminFetch(url:string, options:RequestInit={}) {
  // A replaced route or StrictMode mount can invalidate the first read immediately.
  await Promise.resolve();
  options.signal?.throwIfAborted();
  const headers=new Headers(options.headers);
  fenceAdminRequest(headers,options.method);
  const response=await fetch(url,{...options,headers});
  if(localAccounts&&!options.signal?.aborted&&response.status===401)window.dispatchEvent(new Event('vibes-session-check'));
  return response;
}
export async function adminRequest<T>(url: string, options?: RequestInit): Promise<T> {
  const requestGeneration=captureMemberRequestGeneration();
  const headers = new Headers(options?.headers);
  if (options?.body != null && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await adminFetch(url, { credentials: 'same-origin', cache: 'no-store', ...options, headers });
  if(options?.signal?.aborted)throw new DOMException('Request superseded','AbortError');
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new AdminRequestError(localAccounts?'Your Vibes administrator session is unavailable.':'Administrator access is unavailable. Reopen Members to verify access.',response.status,undefined,requestGeneration);
    const body = await response.json().catch(() => null) as { error?: string;code?:string } | null;
    if(options?.signal?.aborted)throw new DOMException('Request superseded','AbortError');
    throw new AdminRequestError(body?.error || 'Administration is temporarily unavailable. Try again.',response.status,body?.code,requestGeneration);
  }
  if(response.status===204)return undefined as T;
  return response.json() as Promise<T>;
}
