import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { loadSession, type Session } from '../api/auth/session';
import { coldOfflineLifecycleEnabled, applyColdMemberDecision } from '../offline/cold-grant-lifecycle';
import {mayApplyMemberCheck} from '../api/auth/member-check-fence';
import {nextAudioRepresentation,probeOriginalAudio,type AudioRepresentation} from './playback-format-policy';
import {captureMemberRequestGeneration,advanceMemberRequestGeneration} from '../api/auth/request-generation';
import { profileMusicRequest, type Playlist, type QueueItem, type StationSession, type TrackSummary } from './music-api';
import { MusicListeningTracker } from '../listening/music-listening-tracker';
import { listeningSettingsChannel, loadListeningSettings, submitListen, submitMusicCompletion, submitMusicSkip, type SettingsNotification } from '../listening/listening-api';
import { audiobookSaveFailureEvent, type AudiobookSaveFailure } from '../audiobooks/progress-notifications';

// Match the gateway's four-second recheck cadence for active streams.
const playbackMemberCheckMs = 4000;
const sessionRecoveryEnabled=import.meta.env.VITE_SESSION_RECOVERY==='true';

export type PlaybackSource = { kind: 'station'; sessionId: string } | { kind: 'playlist'; playlistId: string } | { kind: 'track'; trackId: string };
export interface AudiobookPlayback {
  id: string; title: string; author?: string | null; chapterId: string; chapter: string; playing: boolean; ready: boolean; position: number; duration: number | null; playbackRate: number;
  saveError: string | null; error: string; message: string; toggle: () => void; stop: () => void; skip: (seconds: number) => void; seek: (seconds: number) => void;
}
interface PlaybackState { source: PlaybackSource | null; session: StationSession | null; queue: QueueItem[]; index: number }
const empty: PlaybackState = { source: null, session: null, queue: [], index: 0 };
interface PlaybackContext extends PlaybackState {
  musicAudioElement: React.RefObject<HTMLAudioElement|null>;
  track: QueueItem | null; playing: boolean; ready: boolean; time: number; duration: number; volume: number;
  error: string; message: string; busy: boolean; canNext: boolean; canPrevious: boolean;
  memberAccess: { path: string; session: Session | null; status?: 'checking' | 'denied' | 'unavailable' } | null;
  retainedAudiobookOwner: string | null;
  audiobook: AudiobookPlayback | null; activeMedium: 'music' | 'audiobook' | 'other' | null;
  setAudiobook: (value: AudiobookPlayback | null) => void;
  audiobookFailures: AudiobookSaveFailure[]; refreshMembers: () => Promise<void>;
  updateTrackTitle: (profileId:string,mediaItemId:string,title:string)=>void;
  selectQueue: (item:QueueItem)=>void;
  playTrack: (track: TrackSummary) => void; playPlaylist: (playlist: Playlist, index?: number) => void;
  playStation: (profileId: string, session: StationSession) => void;
  playQueue: (tracks: TrackSummary[], startId?: string) => void;
  openStation: (id: string) => Promise<void>; recoverStation: (expectedStationId?: string) => Promise<StationSession | null>;
  next: () => void; skipTrack: () => void; previous: (position?: number) => void; feedback: (vote: 'up' | 'down') => void;
  save: (name: string) => Promise<boolean>; toggle: () => void; stop: () => void; seek: (time: number) => void; setVolume: (volume: number) => void; retry: () => void;
}
const Context = createContext<PlaybackContext | null>(null);
export function usePlayback() { const value = useContext(Context); if (!value) throw new Error('PlaybackProvider is required'); return value; }

export function PlaybackProvider({ children, localSession }: { children: ReactNode; localSession?: Session }) {
  const localSessionRef=useRef(localSession);
  localSessionRef.current=localSession;
  const accountMode=!!localSession;
  const navigate = useNavigate();
  const location = useLocation(), pathname = useRef(location.pathname); pathname.current = location.pathname;
  const [memberAccess, setMemberAccess] = useState<PlaybackContext['memberAccess']>(null);
  const [audiobook, setAudiobook] = useState<AudiobookPlayback | null>(null);
  const [audiobookFailures, setAudiobookFailures] = useState<AudiobookSaveFailure[]>([]);
  const [activeMedium, setActiveMedium] = useState<PlaybackContext['activeMedium']>(null);
  const identityCheck = useRef<{ version: number; controller?: AbortController }>({ version: 0 });
  const [state, setState] = useState<PlaybackState>(empty), stateRef = useRef(state);
  const [error, setError] = useState(''), [message, setMessage] = useState(''), [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false), [ready, setReady] = useState(false), [time, setTime] = useState(0), [volume, setVolume] = useState(1), [revision, setRevision] = useState(0);
  const [mediaUrl, setMediaUrl] = useState('');
  const mediaUrlRef=useRef(mediaUrl);mediaUrlRef.current=mediaUrl;
  const pendingStation = useRef<{profileId: string; session: StationSession} | null>(null);
  const audio = useRef<HTMLAudioElement>(null), identity = useRef<string | null>(null), generation = useRef(0), operation = useRef(0), shouldPlay = useRef(false);
  const representation=useRef<{url:string;mimeType:string;format:AudioRepresentation;owner:string;controller:AbortController;recovering:boolean}|null>(null);
  const verifiedMemberGeneration=useRef<number|null>(null);
  const suspendedOwner = useRef<string | null>(null);
  const listening = useRef<MusicListeningTracker | null>(null);
  if (!listening.current) listening.current = new MusicListeningTracker({ now: () => performance.now(), loadSettings: loadListeningSettings, submit: submitListen, complete: submitMusicCompletion, skip: submitMusicSkip });
  const busyRef = useRef(false), pendingEnd = useRef<{ sessionId: string; position: number; trackId: string } | null>(null);
  const setWorking = useCallback((working: boolean) => { busyRef.current = working; setBusy(working); }, []);
  const update = useCallback((value: PlaybackState) => { stateRef.current = value; setState(value); }, []);
  const clear = useCallback(() => {
    pendingStation.current = null;
    ++generation.current; ++operation.current; shouldPlay.current = false; pendingEnd.current = null;
    listening.current?.setContext(null,null,'');
    const element = audio.current; element?.pause(); element?.removeAttribute('src'); element?.load();
    update(empty); setAudiobook(null); setAudiobookFailures([]); setActiveMedium(null); setMediaUrl(''); setReady(false); setPlaying(false); setTime(0); setError(''); setMessage(''); setWorking(false);
  }, [update, setWorking]);
  const setIdentity = useCallback((id: string | null) => {
    const previous=identity.current??suspendedOwner.current;
    if(previous!==id){if(previous!==null)window.dispatchEvent(new Event('member-profile-changed'));identity.current=id;suspendedOwner.current=null;clear();}
    else {identity.current=id;suspendedOwner.current=null;}
  }, [clear]);
  const cancelIdentityCheck = useCallback(() => { verifiedMemberGeneration.current=null;identityCheck.current.version=advanceMemberRequestGeneration(); identityCheck.current.controller?.abort(); }, []);
  const expireMembers = useCallback(() => {
    if(localSessionRef.current)window.dispatchEvent(new Event('vibes-session-check'));
    cancelIdentityCheck();
    if(coldOfflineLifecycleEnabled){
      const version=identityCheck.current.version;
      void applyColdMemberDecision({status:'denied'},()=>version===identityCheck.current.version).catch(()=>{});
    }
    setIdentity(null); setMemberAccess({ path: pathname.current, session: null, status:'denied' });
  }, [cancelIdentityCheck, setIdentity]);
  const verifyMembers = useCallback(async () => {
    // Route gates, shell navigation, focus and media errors share one ordering.
    // An aborted request must never re-admit an older identity after replacement.
    cancelIdentityCheck();
    const version = identityCheck.current.version, path = pathname.current, controller = new AbortController();
    identityCheck.current.controller = controller;
    if(sessionRecoveryEnabled){if(identity.current){suspendedOwner.current=identity.current;identity.current=null;++generation.current;++operation.current;pendingEnd.current=null;setWorking(false);listening.current?.suspend();}window.dispatchEvent(new CustomEvent('members-access-suspending',{detail:{generation:version}}));setMemberAccess({path,session:null,status:'checking'});}
    const result = localSessionRef.current
      ? {status:'verified' as const, session:localSessionRef.current}
      : await loadSession(controller.signal);
    if (!mayApplyMemberCheck({generation:version,path},{generation:identityCheck.current.version,path:pathname.current},controller.signal.aborted)) return;
    if(coldOfflineLifecycleEnabled&&result.status!=='unavailable'){
      void applyColdMemberDecision(result.status==='verified'?{status:'verified',profileId:result.session.profileId}:{status:'denied'},
        ()=>mayApplyMemberCheck({generation:version,path},{generation:identityCheck.current.version,path:pathname.current},controller.signal.aborted)).catch(()=>{});
    }
    if(result.status==='unavailable'){
      if(!sessionRecoveryEnabled)setIdentity(null);
      setMemberAccess({path,session:null,status:'unavailable'});return;
    }
    if(result.status==='denied'){setIdentity(null);setMemberAccess({path,session:null,status:'denied'});return;}
    const resumePreparation=suspendedOwner.current===result.session.profileId&&!mediaUrlRef.current&&!!stateRef.current.source;
    setIdentity(result.session.profileId);verifiedMemberGeneration.current=version;if(sessionRecoveryEnabled)window.dispatchEvent(new CustomEvent('members-access-verified',{detail:{generation:version,profileId:result.session.profileId}}));setMemberAccess({path,session:result.session});if(resumePreparation)setRevision(value=>value+1);
  }, [cancelIdentityCheck, setIdentity, setWorking]);
  useEffect(() => {
    void verifyMembers(); return cancelIdentityCheck;
  }, [location.pathname, verifyMembers, cancelIdentityCheck]);
  useEffect(() => {
    const check = () => { void verifyMembers(); };
    window.addEventListener('members-access-expired', expireMembers); window.addEventListener('focus', check);
    return () => { window.removeEventListener('members-access-expired', expireMembers); window.removeEventListener('focus', check); };
  }, [expireMembers, verifyMembers]);
  useEffect(() => {
    if (accountMode || !playing) return;
    let disposed = false;
    let pending: AbortController | undefined;
    const check = async () => {
      const owner = identity.current ?? suspendedOwner.current;
      if (pending || !owner || audio.current?.paused !== false) return;
      const started = { generation: identityCheck.current.version, path: pathname.current };
      const controller = new AbortController();
      pending = controller;
      const timeout = window.setTimeout(() => controller.abort(), playbackMemberCheckMs);
      try {
        const result = await loadSession(controller.signal);
        const current = { generation: identityCheck.current.version, path: pathname.current };
        if (!mayApplyMemberCheck(started, current, disposed) ||
            owner !== (identity.current ?? suspendedOwner.current)) return;
        if (result.status === 'denied' || (result.status === 'verified' && result.session.profileId !== owner)) {
          expireMembers();
        } else if (result.status === 'unavailable') {
          // A transport failure cannot extend authorization for buffered audio.
          cancelIdentityCheck();
          setIdentity(null);
          setMemberAccess({ path: current.path, session: null, status: 'unavailable' });
        }
      } finally {
        window.clearTimeout(timeout);
        pending = undefined;
      }
    };
    const timer = window.setInterval(() => { void check(); }, playbackMemberCheckMs);
    return () => {
      window.clearInterval(timer);
      disposed = true;
      pending?.abort();
    };
  }, [accountMode, playing, expireMembers, cancelIdentityCheck, setIdentity]);
  const retryMembersOnReconnect = sessionRecoveryEnabled && (memberAccess?.status === 'unavailable' || memberAccess?.status === 'checking');
  useEffect(() => {
    if (!retryMembersOnReconnect) return;
    // Reuse the request-generation fence so a late pre-reconnect response cannot replace the new result.
    const reconnect = () => { void verifyMembers(); };
    window.addEventListener('online', reconnect);
    return () => window.removeEventListener('online', reconnect);
  }, [retryMembersOnReconnect, verifyMembers]);
  useEffect(() => {
    const expireForProfile = (event: Event) => {
      if (event instanceof CustomEvent && typeof event.detail?.profileId === 'string' && event.detail.profileId === (identity.current??suspendedOwner.current)) {
        if(sessionRecoveryEnabled&&Number.isSafeInteger(event.detail?.requestGeneration)&&event.detail.requestGeneration!==identityCheck.current.version){void verifyMembers();return;}
        expireMembers();
      }
    };
    window.addEventListener('scoped-members-access-expired',expireForProfile);
    return () => window.removeEventListener('scoped-members-access-expired',expireForProfile);
  }, [expireMembers,verifyMembers]);
  useEffect(() => {
    const apply = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      const detail = value as SettingsNotification;
      if (typeof detail.profile === 'string' && detail.profile === identity.current) listening.current?.applySettings(detail.profile,detail.settings);
    };
    const local = (event: Event) => { if (event instanceof CustomEvent) apply(event.detail); };
    window.addEventListener(listeningSettingsChannel,local);
    let channel: BroadcastChannel | null = null;
    try { channel = new BroadcastChannel(listeningSettingsChannel); channel.onmessage = event => apply(event.data); } catch { /* Other tabs refresh settings on the next track. */ }
    return () => { window.removeEventListener(listeningSettingsChannel,local); channel?.close(); };
  }, []);
  useEffect(() => {
    const handle = (event: Event) => {
      if (!(event instanceof CustomEvent) || !event.detail || typeof event.detail !== 'object') return;
      const failure = event.detail as AudiobookSaveFailure;
      if (failure.profileId !== identity.current || typeof failure.bookId !== 'string' || typeof failure.message !== 'string') return;
      setAudiobookFailures(current => [...current.filter(item => item.bookId !== failure.bookId), failure]);
    };
    window.addEventListener(audiobookSaveFailureEvent,handle);
    return () => window.removeEventListener(audiobookSaveFailureEvent,handle);
  }, []);
  useEffect(() => {
    const claim = () => { shouldPlay.current = false; audio.current?.pause(); setPlaying(false); };
    const arbitrate = (event: Event) => {
      if (!(event.target instanceof HTMLMediaElement)) return;
      for (const element of document.querySelectorAll('audio,video')) if (element !== event.target) (element as HTMLMediaElement).pause();
      setActiveMedium(event.target === audio.current ? 'music' : event.target.hasAttribute('data-audiobook-player') ? 'audiobook' : 'other');
      if (event.target !== audio.current) shouldPlay.current = false;
    };
    window.addEventListener('podcast-playback-claim', claim);
    document.addEventListener('play', arbitrate, true);
    return () => { window.removeEventListener('podcast-playback-claim', claim); document.removeEventListener('play', arbitrate, true); };
  }, []);
  const replace = useCallback((value: PlaybackState, autoplay = true) => {
    pendingStation.current = null;
    ++generation.current; ++operation.current; shouldPlay.current = autoplay; pendingEnd.current = null; setWorking(false); setError(''); setMessage(''); update(value); setRevision(value => value + 1);
  }, [update, setWorking]);
  const openStation = useCallback(async (id: string) => {
    if(!identity.current)return;
    const pending = pendingStation.current;
    pendingStation.current = null;
    // Wait for the destination route's identity check before probing audio.
    // Only a fresh create can request playback. Deep links stay paused.
    if (pending?.profileId === identity.current && pending.session.id === id) {
      const { session } = pending;
      replace({ source: { kind: 'station', sessionId: id }, session, queue: session.queue, index: session.currentPosition }, !!session.current);
      return;
    }
    if (stateRef.current.source?.kind === 'station' && stateRef.current.session?.id === id) return;
    const version = ++operation.current; const owner = identity.current; setWorking(true); setError('');
    try {
      const session = await profileMusicRequest<StationSession>(owner!,`/api/music/stations/${id}`, undefined, () => version === operation.current && identity.current === owner);
      if (version !== operation.current || identity.current !== owner) return;
      // Opening a station prepares its source; an explicit Play remains available for autoplay policy recovery.
      replace({ source: { kind: 'station', sessionId: id }, session, queue: session.queue, index: session.currentPosition }, false);
    } catch (cause) { if (version === operation.current) { setError((cause as Error).message); setWorking(false); } }
  }, [replace, setWorking]);
  const recoverStation = useCallback(async (expectedStationId?: string) => {
    const expectedRoute = expectedStationId ? `/music/stations/${expectedStationId}` : null;
    const onExpectedStation = () => !expectedRoute || (pathname.current === expectedRoute && stateRef.current.session?.id === expectedStationId);
    if (!identity.current || !onExpectedStation()) return null;
    const version = ++operation.current, owner = identity.current;
    const stillCurrent = () => version === operation.current && owner === identity.current && onExpectedStation();
    setWorking(true);
    try {
      const session = await profileMusicRequest<StationSession | null>(owner!,'/api/music/stations/current', undefined, stillCurrent);
      if (!stillCurrent()) return null;
      if (session) {
        const current = stateRef.current;
        const value: PlaybackState = { source: { kind: 'station', sessionId: session.id }, session, queue: session.queue, index: session.currentPosition };
        if (current.source?.kind === 'station' && current.session?.id === session.id) {
          if (current.session.currentPosition !== session.currentPosition || current.session.current?.mediaItemId !== session.current?.mediaItemId) ++generation.current;
          update(value);
        } else replace(value, false);
      } else if (stateRef.current.source?.kind === 'station') clear();
      if (expectedRoute && session?.id !== expectedStationId) {
        navigate(session ? `/music/stations/${session.id}` : '/music', { replace: true });
        return null;
      }
      return session;
    } finally { if (version === operation.current) setWorking(false); }
  }, [replace, update, clear, setWorking, navigate]);
  const stationAction = useCallback(async (kind: 'advance' | 'previous' | 'position' | 'feedback', argument?: number | 'up' | 'down', confirmedSkip?:()=>void) => {
    const current = stateRef.current.session; if (!identity.current || !current || stateRef.current.source?.kind !== 'station' || busyRef.current || kind==='feedback'&&!current.current) return;
    const version = ++operation.current; const sourceVersion = generation.current, owner = identity.current;
    const stillCurrent = () => version === operation.current && sourceVersion === generation.current && owner === identity.current;
    setWorking(true); setError(''); setMessage('');
    try {
      await profileMusicRequest(owner!,`/api/music/stations/${current.id}/${kind}`, { method: 'POST', body: JSON.stringify(kind === 'feedback' ? { trackId: current.current!.mediaItemId, vote: argument, expectedPosition: current.currentPosition } : kind === 'position' ? { position: argument,expectedPosition:current.currentPosition } : { expectedPosition: current.currentPosition }) }, stillCurrent);
      const session = await profileMusicRequest<StationSession>(owner!,`/api/music/stations/${current.id}`, undefined, stillCurrent);
      if (!stillCurrent()) return;
      if(kind==='advance'&&session.id===current.id&&(!session.current||
        session.currentPosition!==current.currentPosition||session.current.mediaItemId!==current.current?.mediaItemId))confirmedSkip?.();
      if(!session.current){shouldPlay.current=false;pendingEnd.current=null;audio.current?.pause();}
      if(kind==='position'&&session.current){shouldPlay.current=true;pendingEnd.current=null;++generation.current;if(session.currentPosition===current.currentPosition)setRevision(value=>value+1);}
      update({ source: { kind: 'station', sessionId: session.id }, session, queue: session.queue, index: session.currentPosition });
      if (kind === 'feedback' && (argument === 'down' || session.current?.mediaItemId === current.current?.mediaItemId)) setMessage('Feedback saved for this station');
    } catch (cause) {
      if (!stillCurrent()) return;
      setError((cause as Error).message);
      try {
        const session = await profileMusicRequest<StationSession>(owner!,`/api/music/stations/${current.id}`, undefined, stillCurrent);
        if (stillCurrent()) update({ source: { kind: 'station', sessionId: session.id }, session, queue: session.queue, index: session.currentPosition });
      } catch {
        // Another tab can deactivate this ID entirely by starting a new seed.
        // Recover the authorized current session rather than retrying a dead ID.
        if (!stillCurrent()) return;
        try {
          const session = await profileMusicRequest<StationSession | null>(owner!,'/api/music/stations/current', undefined, stillCurrent);
          if (!stillCurrent()) return;
          const onOldStationRoute = pathname.current === `/music/stations/${current.id}`;
          if (session) {
            const value: PlaybackState = { source: { kind: 'station', sessionId: session.id }, session, queue: session.queue, index: session.currentPosition };
            if (session.id === current.id) update(value);
            else {
              replace(value, shouldPlay.current);
              setMessage('Station changed in another tab. Recovered your current station.');
              if (onOldStationRoute) navigate(`/music/stations/${session.id}`, { replace: true });
            }
          } else {
            clear();
            setError('Your station is no longer active. Choose another station.');
            if (onOldStationRoute) navigate('/music', { replace: true });
          }
        } catch { /* Retain the action error when the recovery endpoint is unavailable. */ }
      }
    } finally { if (version === operation.current) setWorking(false); }
  }, [update, setWorking, replace, clear, navigate]);
  useEffect(() => {
    if (busy || !pendingEnd.current) return;
    const ended = pendingEnd.current; pendingEnd.current = null;
    const current = stateRef.current;
    // A downvote or another tab may already have advanced this exact track.
    if (current.source?.kind === 'station' && current.session?.id === ended.sessionId && current.index === ended.position && current.session.current?.mediaItemId === ended.trackId) void stationAction('advance');
  }, [busy, state, stationAction]);
  const move = (delta: number,explicitSkip=false) => {
    if(!identity.current)return;
    const current = stateRef.current;
    const element=audio.current;
    const confirm=explicitSkip&&delta>0&&element&&!element.ended&&isCurrentMedia(element)?listening.current?.captureSkip():undefined;
    if (current.source?.kind === 'station') { void stationAction(delta > 0 ? 'advance' : 'previous',undefined,confirm); return; }
    const index = current.index + delta;
    if (index >= 0 && index < current.queue.length) { confirm?.();++generation.current; update({ ...current, index }); setError(''); }
    else if (delta > 0) { shouldPlay.current = false; audio.current?.pause(); setPlaying(false); }
  };
  const track = state.source?.kind === 'station' ? state.session?.current ?? null : state.queue[state.index] ?? null;
  const sourceKey = state.source?.kind === 'station' ? `station:${state.source.sessionId}` : state.source?.kind === 'playlist' ? `playlist:${state.source.playlistId}` : state.source?.kind === 'track' ? `track:${state.source.trackId}` : '';
  useEffect(() => {
    const profile=memberAccess?.session?.profileId??null;
    if(!profile&&suspendedOwner.current)return;
    const tracker=listening.current;
    tracker?.setContext(profile,track?.mediaItemId??null,`${sourceKey}:${track?.position??''}:${revision}`);
    if(!profile)return;
    tracker?.resumeVerified(profile,()=>{
      if(identity.current!==profile)return null;
      const element=audio.current,url=mediaUrlRef.current;
      if(!element||!url||element.getAttribute('src')!==url||url.split('?')[0]!==`/api/media/${track?.mediaItemId}`||
        element.paused||element.ended||element.seeking||element.readyState<2)return NaN;
      return element.currentTime;
    });
  },[memberAccess,track?.mediaItemId,track?.position,sourceKey,revision]);
  useEffect(() => {
    const element = audio.current; if (!element) return;
    const controller = new AbortController(); const version = generation.current, owner=identity.current, requestGeneration=captureMemberRequestGeneration();
    representation.current=null;
    element.pause(); element.removeAttribute('src'); element.load(); setMediaUrl(''); setPlaying(false); setReady(false); setTime(0);
    if (!track||!identity.current) return () => controller.abort();
    async function prepare() {
      try {
        const url=`/api/media/${track!.mediaItemId}`;
        const result=await probeOriginalAudio({url,profileId:owner!,signal:controller.signal});
        if (controller.signal.aborted || version !== generation.current || owner!==identity.current || requestGeneration!==captureMemberRequestGeneration()) return;
        if (result.kind==='denied') { expireMembers(); setError((import.meta.env.MODE === 'guest' ? 'Guest listening is unavailable. Reload to reopen your session.' : 'Members access is unavailable. Reopen Members to verify access.')); return; }
        if (result.kind==='unavailable') throw new Error('This track is unavailable or has no valid audio format. Retry or skip to another track.');
        const format=element!.canPlayType(result.mimeType)||result.mimeType==='audio/mpeg'?'original':'mp3';
        representation.current={url,mimeType:result.mimeType,format,owner:owner!,controller,recovering:false};
        setMediaUrl(url+(format==='mp3'?'?format=mp3':''));
        setReady(true);
      } catch (cause) { if (!controller.signal.aborted && version === generation.current) setError((cause as Error).message); }
    }
    void prepare(); return () => controller.abort();
  }, [track?.mediaItemId, track?.position, sourceKey, revision, expireMembers]);
  useEffect(() => {
    if (!mediaUrl || !shouldPlay.current || !audio.current) return;
    const version = generation.current; let active = true;
    void audio.current.play().then(() => { if (active && version === generation.current) setPlaying(true); })
      .catch(() => { if (active && version === generation.current) { shouldPlay.current = false; setPlaying(false); setError(audio.current?.error && mediaUrl.endsWith('?format=mp3') ? 'The converted copy is unavailable. Skip to another track or contact an administrator.' : 'Playback could not continue automatically. Press Play to try again.'); } });
    return () => { active = false; };
  }, [mediaUrl]);
  async function recoverFormat(element:HTMLAudioElement) {
    const source=representation.current;
    if(!source||!element.getAttribute('src'))return;
    // A retained source can recover after revalidation, but this attempt cannot cross another check.
    const version=generation.current,requestGeneration=captureMemberRequestGeneration();
    setPlaying(false);element.pause();listening.current?.pause();
    const current=()=>representation.current===source&&!source.controller.signal.aborted&&version===generation.current&&source.owner===identity.current&&requestGeneration===captureMemberRequestGeneration()&&verifiedMemberGeneration.current===requestGeneration;
    if(!current())return;
    const unavailable=source.format==='mp3'?'The converted copy is unavailable. Skip to another track or contact an administrator.':'Audio could not be played. Retry or skip to another track.';
    setError(unavailable);
    if(!nextAudioRepresentation({mimeType:source.mimeType,current:source.format,mediaErrorCode:element.error?.code??0,sourceAuthorized:true})){
      shouldPlay.current=false;void verifyMembers();return;
    }
    if(source.recovering)return;
    source.recovering=true;
    try {
      const result=await probeOriginalAudio({url:source.url,profileId:source.owner,signal:source.controller.signal});
      if(!current())return;
      if(result.kind==='denied'){shouldPlay.current=false;expireMembers();setError((import.meta.env.MODE === 'guest' ? 'Guest listening is unavailable. Reload to reopen your session.' : 'Members access is unavailable. Reopen Members to verify access.'));return;}
      if(result.kind!=='authorized'||!nextAudioRepresentation({mimeType:result.mimeType,current:source.format,mediaErrorCode:4,sourceAuthorized:true})){shouldPlay.current=false;return;}
      // Stop and other-player claims may have changed shouldPlay while the probe was pending.
      source.format='mp3';setError('');setMediaUrl(source.url+'?format=mp3');
    } catch {if(current())shouldPlay.current=false;}
  }
  function stop() {
    shouldPlay.current = false;
    audio.current?.pause();
    setPlaying(false);
  }
  async function toggle() {
    const element = audio.current; if (!element || !ready) return;
    if (playing) { stop(); return; }
    if(!identity.current)return;
    const version = generation.current;
    try { await element.play(); if (version === generation.current) { shouldPlay.current = true; setPlaying(true); setError(''); } }
    catch { if (version === generation.current) { shouldPlay.current = false; setError(element.error && mediaUrl.endsWith('?format=mp3') ? 'The converted copy is unavailable. Skip to another track or contact an administrator.' : 'Playback could not start. Press Play to try again.'); } }
  }
  async function save(name: string) {
    const current = stateRef.current.session; if (!identity.current || !current) return false;
    const version = generation.current, owner = identity.current;
    const stillCurrent = () => version === generation.current && owner === identity.current;
    setError('');
    try { await profileMusicRequest(owner!,`/api/music/stations/${current.id}/save`, { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ name }) }, stillCurrent); if (!stillCurrent()) return false; setMessage('Station mix saved'); return true; }
    catch (cause) { if (stillCurrent()) setError((cause as Error).message); return false; }
  }
  const duration = track?.duration ?? (Number.isFinite(audio.current?.duration) ? audio.current!.duration : 0);
  const updateTrackTitle=(profileId:string,mediaItemId:string,title:string)=>{
    if(identity.current!==profileId||!title.trim())return;
    const current=stateRef.current,rename=(item:QueueItem)=>item.mediaItemId===mediaItemId?{...item,title}:item;
    const session=current.session?{...current.session,queue:current.session.queue.map(rename),current:current.session.current?rename(current.session.current):null}:null;
    update({...current,queue:current.queue.map(rename),session});
  };
  const renderedGeneration=generation.current,renderedOwner=memberAccess?.session?.profileId??null,renderedSource=state.source,renderedPosition=state.session?.currentPosition;
  const selectQueue=(item:QueueItem)=>{
    const current=stateRef.current;if(!renderedOwner||identity.current!==renderedOwner||generation.current!==renderedGeneration||busyRef.current||!renderedSource||JSON.stringify(current.source)!==JSON.stringify(renderedSource)||!Number.isSafeInteger(item.position)||item.position<0)return;
    if(current.source?.kind==='station'){
      if(!current.session||current.session.currentPosition!==renderedPosition)return;
      void stationAction('position',item.position);return;
    }
    const selected=current.queue[item.position];if(!selected||selected.position!==item.position||selected.mediaItemId!==item.mediaItemId)return;
    shouldPlay.current=true;pendingEnd.current=null;++generation.current;setError('');setMessage('');
    if(current.index===item.position)setRevision(value=>value+1);update({...current,index:item.position});
  };
  const isCurrentMedia = (element: HTMLAudioElement) => !!identity.current && !!track && !!mediaUrl && element.getAttribute('src') === mediaUrl && mediaUrl.split('?')[0] === `/api/media/${track.mediaItemId}`;
  const value: PlaybackContext = { ...state, musicAudioElement:audio, track, playing, ready, time, duration, volume, error, message, busy,
    canNext: state.source?.kind === 'station' || state.index < state.queue.length - 1, canPrevious: state.index > 0,
    memberAccess, retainedAudiobookOwner:sessionRecoveryEnabled?suspendedOwner.current:null, audiobook, activeMedium, setAudiobook, audiobookFailures, refreshMembers: verifyMembers, updateTrackTitle, selectQueue, openStation, recoverStation, save, toggle: () => void toggle(), stop, next: () => move(1), skipTrack: () => move(1,true), previous: position => { if (state.source?.kind === 'station' && position !== undefined) void stationAction('position', position); else move(-1); }, feedback: vote => void stationAction('feedback', vote),
    playStation: (profileId, session) => {
      if (!profileId || identity.current !== profileId || !session.id) return;
      pendingStation.current = { profileId, session };
      // Switching decades replaces the old, now inactive station URL.
      navigate('/music/stations/' + encodeURIComponent(session.id), {
        replace: pathname.current.startsWith('/music/stations/'),
      });
    },
    playQueue: (tracks, startId) => {
      if (!renderedOwner || renderedOwner !== identity.current) return;
      const queue = tracks.filter(track => track.availability === 'ready').map((track, position) => ({
        position, mediaItemId: track.id, title: track.title, artist: track.artist, album: track.album, duration: track.durationSeconds,
      }));
      const index = startId ? queue.findIndex(item => item.mediaItemId === startId) : 0;
      if (!queue[index]) return;
      replace({ source: { kind: 'track', trackId: queue[index].mediaItemId }, session: null, index, queue });
    },
    playTrack: item => {if(identity.current)replace({ source: { kind: 'track', trackId: item.id }, session: null, index: 0, queue: [{ position: 0, mediaItemId: item.id, title: item.title, artist: item.artist, album: item.album, duration: item.durationSeconds }] });},
    playPlaylist: (playlist, selected = 0) => {
      if(!identity.current)return;
      const items = playlist.items.filter(item => item.availability === 'ready');
      if (!items.length) { setError('This playlist has no playable tracks.'); return; }
      replace({ source: { kind: 'playlist', playlistId: playlist.id }, session: null, index: Math.max(0, Math.min(selected, items.length - 1)), queue: items.map((item, position) => ({ position, mediaItemId: item.mediaItemId, title: item.title, artist: item.artist ?? null, album: item.album ?? null, duration: typeof item.durationSeconds === 'number' && Number.isFinite(item.durationSeconds) && item.durationSeconds >= 0 ? item.durationSeconds : null })) });
      if (items.length !== playlist.items.length) setMessage('Unavailable playlist entries were skipped.');
    },
    seek: next => { if(!identity.current)return;setTime(next); try { if (audio.current) audio.current.currentTime = next; } catch { /* Metadata may still be loading. */ } },
    setVolume: next => { setVolume(next); if (audio.current) audio.current.volume = next; }, retry: () => { if(!identity.current)return;shouldPlay.current = true; setError(''); setRevision(value => value + 1); },
  };
  return <Context.Provider value={value}>{children}<audio ref={audio} src={mediaUrl || undefined} preload="none"
    onTimeUpdate={event => { setTime(event.currentTarget.currentTime); if(isCurrentMedia(event.currentTarget)) listening.current?.progress(event.currentTarget.currentTime,event.currentTarget.seeking,event.currentTarget.playbackRate); }}
    onPlaying={event => { if(isCurrentMedia(event.currentTarget)) listening.current?.playing(event.currentTarget.currentTime); }}
    onSeeking={() => listening.current?.seeking()} onPlay={() => setPlaying(true)} onPause={() => {setPlaying(false);listening.current?.pause();}}
    onEnded={event => {
      if(!event.currentTarget.ended||!isCurrentMedia(event.currentTarget))return;
      listening.current?.ended(event.currentTarget.currentTime,event.currentTarget.duration);
      shouldPlay.current = true; setPlaying(false);
      const current = stateRef.current;
      if (busyRef.current && current.source?.kind === 'station' && current.session?.current) pendingEnd.current = { sessionId: current.session.id, position: current.index, trackId: current.session.current.mediaItemId };
      else move(1);
    }}
    onError={event => {void recoverFormat(event.currentTarget);}} /></Context.Provider>;
}
