import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { usePlayback } from './PlaybackProvider';
import { PlayerPage } from './PlayerPage';
import { FavoriteStation } from './FavoriteStation';
import { StationDownvotes } from './StationDownvotes';
import {readStationFilterCapability} from './music-api';
import { usePlaybackSourceIdentity } from './playback-source-identity';

export function StationPage() {
  const { id } = useParams(), player = usePlayback(), navigate = useNavigate();
  const { openStation, recoverStation } = player;
  const [loading, setLoading] = useState(true), [error, setError] = useState('');
  useEffect(() => {
    let active = true; setLoading(true); setError('');
    const request = id ? openStation(id) : recoverStation().then(session => { if (active) navigate(session ? `/music/stations/${session.id}` : (import.meta.env.MODE === 'guest' ? '/music?view=stations' : '/music'), { replace: true }); });
    void request.catch(cause => { if (active) setError((cause as Error).message); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [id, openStation, recoverStation, navigate]);
  const session = player.source?.kind === 'station' && player.session?.id === id ? player.session : null;
  const location=useLocation();
  const identity=usePlaybackSourceIdentity(session?player.source:null,session,player.memberAccess?.path===location.pathname?player.memberAccess:null);
  // A mood label describes this session, not the generic station picker.
  // Artist/playlist targets appear only after their profile-bound lookup resolves.
  const sourcePresentation=identity?{title:identity.title,to:identity.to.startsWith('/music?artistId=')||identity.to.startsWith('/music/playlists/')?identity.to:undefined}:null;
  const member=player.memberAccess?.path===location.pathname?player.memberAccess.session:undefined;
  const [filterReady,setFilterReady]=useState<string|null>(null);
  const filterProfile=member?.profileId;
  useEffect(()=>{setFilterReady(null);if(!filterProfile||session?.seed.kind!=='filter')return;const owner=new AbortController();void readStationFilterCapability(filterProfile,owner.signal).then(()=>{if(!owner.signal.aborted)setFilterReady(filterProfile);}).catch(()=>{});return()=>owner.abort();},[filterProfile,session?.id,session?.seed.kind]);
  const canFavorite=!!session&&(session.seed.kind==='filter'?filterReady===filterProfile:member?.savedStations?.seedKinds.includes(session.seed.kind));
  return <section><Link to="/music">Back to music</Link>
    {error && <p role="alert">{error}</p>}
    {loading && <p role="status">Loading station…</p>}
    {session && <><PlayerPage session={session} busy={player.busy} message={player.message}
      onFeedback={player.feedback} onSkip={player.skipTrack} onPrevious={player.previous} onSave={player.save} sourcePresentation={sourcePresentation} />
      {canFavorite&&member&&<FavoriteStation key={member.profileId+':'+session.id} profileId={member.profileId} seed={session.seed}/>}
      <StationDownvotes key={session.id} stationId={session.id} refreshToken={`${session.currentPosition}:${session.currentVote}:${session.exhausted??false}`} onRestored={async()=>{const restored=await recoverStation(session.id);if(restored?.id===session.id&&restored.exhausted)player.next();}} /></>}
  </section>;
}
