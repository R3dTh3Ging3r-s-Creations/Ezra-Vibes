import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { usePlayback } from './PlaybackProvider';
import { PlayerPage } from './PlayerPage';
import { FavoriteStation } from './FavoriteStation';
import { StationDownvotes } from './StationDownvotes';
import {StationDecade} from './StationDecade';
import {readStationFilterCapability,type StationFilterCapability} from './music-api';
import { usePlaybackSourceIdentity } from './playback-source-identity';

export function StationPage() {
  const { id } = useParams(), player = usePlayback(), navigate = useNavigate();
  const { openStation, recoverStation } = player;
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true), [error, setError] = useState('');
  useEffect(() => {
    let active = true; setLoading(true); setError('');
    const request = id ? openStation(id) : recoverStation().then(session => { if (active) navigate(session ? `/music/stations/${session.id}` : (import.meta.env.MODE === 'guest' ? '/music?view=stations' : '/music'), { replace: true }); });
    void request.catch(cause => { if (active) setError((cause as Error).message); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [id, openStation, recoverStation, navigate, retry]);
  const session = player.source?.kind === 'station' && player.session?.id === id ? player.session : null;
  const location=useLocation();
  const identity=usePlaybackSourceIdentity(session?player.source:null,session,player.memberAccess?.path===location.pathname?player.memberAccess:null);
  // A mood label describes this session, not the generic station picker.
  // Artist/playlist targets appear only after their profile-bound lookup resolves.
  const sourcePresentation=identity?{title:identity.title,to:identity.to.startsWith('/music?artistId=')||identity.to.startsWith('/music/playlists/')?identity.to:undefined}:null;
  const member=player.memberAccess?.path===location.pathname?player.memberAccess.session:undefined;
  const [cap,setCap]=useState<{profile:string;choices:StationFilterCapability}|null>(null);
  const filterProfile=member?.profileId;
  useEffect(()=>{setCap(null);if(!filterProfile||session?.seed.kind!=='filter')return;const owner=new AbortController();void readStationFilterCapability(filterProfile,owner.signal).then(choices=>{if(!owner.signal.aborted)setCap({profile:filterProfile,choices});}).catch(()=>{});return()=>owner.abort();},[filterProfile,session?.id,session?.seed.kind]);
  const canFavorite=!!session&&(session.seed.kind==='filter'?!!cap&&cap.profile===filterProfile:member?.savedStations?.seedKinds.includes(session.seed.kind));
  const hosted = import.meta.env.MODE === 'guest';
  const favorite = session && canFavorite && member && <FavoriteStation key={member.profileId+':'+session.id}
    profileId={member.profileId} seed={session.seed} suggestedName={hosted ? identity?.title : undefined} />;
  const mix=session?.seed.kind==='filter' && session.seed.preset?.id==='library-tags' ? session.seed.filter : null;
  const genre=mix?.genres[0];
  return <section className="station-player">
    {hosted ? <Link to="/music?view=stations">All stations</Link> : <Link to="/music">Back to music</Link>}
    {hosted && genre && cap && cap.profile===filterProfile && cap.choices.yearBasis==='library' &&
      <StationDecade key={session!.id} genre={genre} current={mix?.decades[0]??0} profileId={cap.profile}
        decades={cap.choices.decades.map(item=>item.seed.filter.decades[0]!)} busy={player.busy}/>}
    {hosted && !loading && !session && !error && <p role="alert">This station could not be opened. <button onClick={() => setRetry(n => n + 1)}>Retry station</button></p>}
    {error && <p role="alert">{error}</p>}
    {loading && <p role="status">Loading station…</p>}
    {session && <><PlayerPage session={session} busy={player.busy} message={player.message}
      favorite={hosted ? favorite : undefined} onFeedback={player.feedback} onSkip={player.skipTrack} onPrevious={player.previous} onSave={player.save} sourcePresentation={sourcePresentation} />
      {!hosted && favorite}
      <StationDownvotes key={session.id} stationId={session.id} refreshToken={`${session.currentPosition}:${session.currentVote}:${session.exhausted??false}`} onRestored={async()=>{const restored=await recoverStation(session.id);if(restored?.id===session.id&&restored.exhausted)player.next();}} /></>}
  </section>;
}
