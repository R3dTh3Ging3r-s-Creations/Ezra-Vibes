import { Fragment, createContext, useContext, useLayoutEffect, useRef, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { usePlayback } from '../music/PlaybackProvider';

export function MemberRoute({ children, admin = false }: { children: ReactNode; admin?: boolean }) {
  const location = useLocation();
  const { memberAccess: state, refreshMembers } = usePlayback();
  if (!state || state.path !== location.pathname) return <p>Checking Members access…</p>;
  if (state.status==='checking') return <p>Checking Members access…</p>;
  if (!state.session) return <section><h1>Members access</h1><p>{state.status==='unavailable'?'Access could not be checked right now. Check your connection and retry.':'Access could not be verified. Retry or sign in through Members.'}</p><button onClick={()=>void refreshMembers()}>Retry access</button><button onClick={()=>window.location.reload()}>Continue with Members</button></section>;
  if (admin && state.session.role !== 'admin') return <section><h1>Access denied</h1><p>Administrator access is required.</p></section>;
  return <Fragment key={state.session.profileId}>{children}</Fragment>;
}


const RetainedUploadProfile = createContext<string | null>(null);
export const useRetainedFilePickerProfileId = () => useContext(RetainedUploadProfile);
export const useRetainedUploadProfileId = useRetainedFilePickerProfileId;

/** A native file picker can return focus before its change event. Keep its
 * node attached but hidden and inert while the same route rechecks access. */
export function UploadMemberRoute({ children,admin=false }: { children: ReactNode;admin?:boolean }) {
  const { pathname } = useLocation();
  const { memberAccess: state } = usePlayback();
  const current = state?.path === pathname ? state : null;
  const verified = admin&&current?.session?.role!=='admin'?null:current?.session?.profileId ?? null;
  const checking = current?.status === 'checking';
  const last = useRef<{ pathname: string; profileId: string } | null>(null);
  useLayoutEffect(() => {
    if (verified) last.current = { pathname, profileId: verified };
    else if (!checking || last.current?.pathname !== pathname) last.current = null;
  }, [verified, checking, pathname]);
  const retained = checking && last.current?.pathname === pathname ? last.current.profileId : null;
  const profileId = verified ?? retained;

  if (!profileId) return <MemberRoute admin={admin}>{null}</MemberRoute>;
  return <>
    {checking && <p role="status">Checking Members access…</p>}
    <div key={profileId} hidden={checking} inert={checking}>
      <RetainedUploadProfile.Provider value={profileId}>{children}</RetainedUploadProfile.Provider>
    </div>
  </>;
}
