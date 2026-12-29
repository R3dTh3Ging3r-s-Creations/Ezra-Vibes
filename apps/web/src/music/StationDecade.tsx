import {useEffect,useState} from 'react';
import {profileMusicRequest} from './music-api';
import {genreLabel,librarySeed} from './library-station';
import {useStationStart} from './useStationStart';

export function DecadeSelect({value,decades,onChange,disabled}:{
  value:number; decades:number[]; onChange:(value:number)=>void; disabled?:boolean;
}) {
  return <label>Decade<select value={value} disabled={disabled} onChange={e=>onChange(Number(e.target.value))}>
    <option value={0}>All decades</option>
    {decades.map(n=><option key={n} value={n}>{n}s</option>)}
  </select></label>;
}

// Changing the selector only previews a new rule. An explicit switch starts
// a separate session, leaving the original saved station and votes intact.
export function StationDecade({profileId,genre,current,decades,busy}:{
  profileId:string; genre:string; current:number; decades:number[]; busy:boolean;
}) {
  const [decade,setDecade]=useState(current);
  const [matches,setMatches]=useState<number|null>(null);
  const [failed,setFailed]=useState(false);
  const [attempt,retry]=useState(0);
  const {start,busy:starting,error,clearError}=useStationStart(profileId);
  const title=genreLabel(genre);
  useEffect(()=>{
    if(decade===current)return;
    const owner=new AbortController();
    void profileMusicRequest<{total:number}>(profileId,'/api/music/station-filters/preview',{
      method:'POST',body:JSON.stringify({filter:librarySeed(genre,decade).filter}),signal:owner.signal,
    },()=>!owner.signal.aborted).then(({total})=>{
      if(!owner.signal.aborted)setMatches(total);
    }).catch(()=>{if(!owner.signal.aborted)setFailed(true);});
    return ()=>owner.abort();
  },[profileId,genre,decade,current,attempt]);
  function choose(value:number){
    clearError();setFailed(false);setMatches(null);setDecade(value);
  }
  return <section className="station-decade" aria-label="Change station decade">
    <div>
      <strong>{title}</strong>
      <DecadeSelect value={decade} decades={decades} onChange={choose} disabled={starting}/>
    </div>
    {decade!==current && <div>
      {failed ? <p role="alert">Couldn’t check songs. <button onClick={()=>{setFailed(false);retry(n=>n+1);}}>Retry</button></p> :
        <p role="status">{matches===null?'Checking songs…':matches===0?'No matching songs. Your station is unchanged.':
          matches.toLocaleString('en-US')+(matches===1?' song':' songs')}</p>}
      <div>
        <button onClick={()=>choose(current)} disabled={starting}>Cancel</button>
        {!!matches && <button disabled={starting||busy} onClick={()=>void start(librarySeed(genre,decade))}>
          {starting?'Switching…':'Switch station'}
        </button>}
      </div>
    </div>}
    {error&&<p role="alert">{error}</p>}
  </section>;
}
