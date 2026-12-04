import { useCallback, useEffect, useState } from 'react';
import type { Principal } from '../app/local-account-api';

type Sample<T> = { value: T; readAt: Date; scope: string };
export function ownerScope(user: Principal) {
  return [user.profileId, user.contextTag, user.contextRevision].join(':');
}

// Keep a previous observation only while the same verified owner is reading it.
export function useOwnerObservation<T>(user: Principal, path: string) {
  const scope = ownerScope(user);
  const [attempt, setAttempt] = useState(0);
  const [sample, setSample] = useState<Sample<T> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const refresh = useCallback(() => setAttempt(n => n + 1), []);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 4000);
    setError('');
    setLoading(true);
    (async () => {
      const res = await fetch(path, {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: { 'X-Expected-Profile-Id': user.profileId },
      });
      if (!active) return;
      if (res.status === 401 || res.status === 403) {
        setSample(null);
        if (res.status === 401) window.dispatchEvent(new Event('vibes-session-check'));
        setError(res.status === 401 ? 'Your session ended.' : 'This section is unavailable for this account.');
        return;
      }
      if (!res.ok) throw new Error();
      const value = await res.json() as T;
      if (active) setSample({ value, readAt: new Date(), scope });
    })().catch(() => { if (active) setError('The latest check could not be completed.'); })
      .finally(() => { clearTimeout(timeout); if (active) setLoading(false); });
    return () => { active = false; clearTimeout(timeout); controller.abort(); };
  }, [scope, user.profileId, path, attempt]);
  return { sample: sample?.scope === scope ? sample : null, loading, error, refresh };
}

export function localTime(value: string | Date) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(date) : 'Time unknown';
}
