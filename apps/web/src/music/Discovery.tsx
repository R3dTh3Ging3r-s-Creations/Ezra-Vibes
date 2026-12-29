import {useEffect,useState} from 'react';
import {Link} from 'react-router-dom';
import {profileMusicRequest,type TrackSummary,type StationSeed} from './music-api';
import {usePlayback} from './PlaybackProvider';
import {useStationStart} from './useStationStart';
import {librarySeed,libraryStationName} from './library-station';
import {Artwork} from './Artwork';
import {Sleeve} from './Sleeve';
import {Icon} from './Icon';
import './discovery.css';

type Pick={name:string;genre:string;decade:number;total:number};
type Feed={recent:TrackSummary[];suggestions:TrackSummary[];picks:Pick[]};
type Launch={busy:boolean;start:(seed:StationSeed)=>void};

function Songs({songs,label}:{songs:TrackSummary[];label:string}) {
  const {playQueue}=usePlayback();
  return <section aria-label={label} className="discovery-songs">
    <header><h3>{label}</h3><button onClick={()=>playQueue(songs)} aria-label={'Play all · '+label}><Icon name="play"/>Play all</button></header>
    <ul>{songs.map(song=><li key={song.id}>
      <button onClick={()=>playQueue(songs,song.id)} aria-label={'Play '+song.title+' by '+song.artist}>
        <Artwork title={song.title} artist={song.artist}
          src={song.artworkReference?'/api/media/'+encodeURIComponent(song.id)+'/artwork':undefined}/>
        <span><strong>{song.title}</strong><small>{song.artist}</small></span>
        <Icon name="play"/>
      </button>
    </li>)}</ul>
  </section>;
}

function Picks({picks,launch}:{picks:Pick[];launch:Launch}) {
  return <section className="ezra-picks" aria-label="Ezra Picks">
    <h3>Ezra Picks</h3>
    <ul>{picks.map((pick,i)=>{
      const seed=librarySeed(pick.genre,pick.decade);
      const params=new URLSearchParams({view:'stations',source:'filters',genre:pick.genre,pick:pick.name});
      if (pick.decade) params.set('decade',String(pick.decade));
      return <li key={pick.name}>
        <button aria-label={'Play '+pick.name} disabled={launch.busy} onClick={()=>launch.start(seed)}>
          <Sleeve seed={pick.name} variant={[0,5,2,7][i]}/>
          <span><strong>{pick.name}</strong><small>{libraryStationName(seed.filter)}</small></span>
          <Icon name="play"/>
        </button>
        <Link to={'/music?'+params} aria-label={'Preview or save '+pick.name}>{pick.total.toLocaleString()} songs · Preview</Link>
      </li>;
    })}</ul>
  </section>;
}

export function Discovery({profileId,stations}:{profileId:string;stations?:Launch}) {
  const launch=useStationStart(profileId);
  const [personalize,choose]=useState(false);
  const [feed,setFeed]=useState<Feed>();
  const [failed,fail]=useState(false);
  const [loading,load]=useState(true);
  const [attempt,retry]=useState(0);
  useEffect(()=>{
    const abort=new AbortController();
    load(true);fail(false);
    const url='/api/music/discovery'+(personalize?'?personalize=true':'');
    void profileMusicRequest<Feed>(profileId,url,{signal:abort.signal},()=>!abort.signal.aborted)
      .then(data=>{if(!abort.signal.aborted)setFeed(data);})
      .catch(()=>{if(!abort.signal.aborted)fail(true);})
      .finally(()=>{if(!abort.signal.aborted)load(false);});
    return ()=>abort.abort();
  },[profileId,personalize,attempt]);
  if (!feed && !failed) return null;
  return <div className="music-discovery">
    {failed && <p role="status">Discovery is unavailable. <button onClick={()=>retry(n=>n+1)}>Retry</button></p>}
    {!!feed?.picks?.length && <Picks picks={feed.picks} launch={stations??launch}/>}
    {!stations && launch.error && <p role="alert">{launch.error}</p>}
    {!stations && feed && <>
      <label className="discovery-personalize"><input type="checkbox" checked={personalize}
        onChange={e=>{choose(e.target.checked);load(true);setFeed({...feed,suggestions:[]});}}/>
        Use my listening history for suggestions
      </label>
      {personalize && !failed && (loading ? <p role="status">Finding songs…</p> :
        feed.suggestions?.length ? <Songs songs={feed.suggestions} label="For you"/> :
          <p role="status">No suggestions yet. Listen to a few songs with <Link to="/music/history">history enabled</Link> to get started.</p>)}
      {!!feed.recent?.length && <Songs songs={feed.recent} label="Recently added"/>}
    </>}
  </div>;
}
