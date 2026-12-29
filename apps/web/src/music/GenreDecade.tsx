import {useEffect, useRef, useState} from 'react';
import {useSearchParams} from 'react-router-dom';
import {profileMusicRequest,readStationFilterCapability,type StationFilterCapability,type FilterStationSeed} from './music-api';
import {genreLabel,librarySeed,libraryStationName} from './library-station';
import {DecadeSelect} from './StationDecade';
import {Icon} from './Icon';
import './genre-decade.css';

const suggestions = ['country','rock','pop','hip hop','rnb','metal'] as const;
type Actions = {
  profileId:string;
  busy:boolean;
  start:(seed:FilterStationSeed)=>void;
  saved:()=>void;
  initialName:string;
};
type Sample = {total:number;items:{mediaItemId:string;title:string;artist:string|null;year:number|null}[]};

export function GenreDecade(props:Actions) {
  const [url,setParams]=useSearchParams();
  // A router transition can still be pending when the next select fires.
  // Commit the choice and retire the old preview in the same input event.
  const [params,select]=useState(url);
  useEffect(()=>{select(url);},[url]);
  const [customName,rename]=useState<string|null>(props.initialName||null);
  const [cap,setCap]=useState<StationFilterCapability>();
  const [failed,setFailed]=useState(false);
  const [retry,setRetry]=useState(0);
  const [saving,setSaving]=useState(false);
  useEffect(()=>{
    const owner=new AbortController();
    setFailed(false);
    void readStationFilterCapability(props.profileId,owner.signal).then(value=>{
      if (!value.genres || value.yearBasis!=='library') throw Error('Missing catalog choices');
      if (!owner.signal.aborted) setCap(value);
    }).catch(()=>{if(!owner.signal.aborted)setFailed(true);});
    return ()=>owner.abort();
  },[props.profileId,retry]);
  if (failed) return <p role="alert">Couldn’t load genres and decades. <button onClick={()=>setRetry(n=>n+1)}>Retry</button></p>;
  if (!cap?.genres) return <p role="status">Finding genres and decades…</p>;
  const genres=cap.genres;
  const decades=cap.decades.map(item=>item.seed.filter.decades[0]!);
  const genre=params.get('genre')??'';
  const decade=Number(params.get('decade')??0);
  const invalid=!!((genre && !genres.includes(genre)) || (params.has('decade')&&!decades.includes(decade)));
  function choose(nextGenre:string,nextDecade:number) {
    const next=new URLSearchParams({view:'stations',source:'filters'});
    if(nextGenre)next.set('genre',nextGenre);
    if(nextDecade)next.set('decade',String(nextDecade));
    if (params.has('pick') && customName===props.initialName) rename(null);
    select(next);
    setParams(next,{replace:true});
  }
  return <div className="library-mix">
    <fieldset disabled={props.busy||saving}>
      <legend>Choose a genre</legend>
      <div className="mix-shortcuts">
        {suggestions.filter(g=>genres.includes(g)).map(g=>
          <button key={g} type="button" aria-pressed={genre===g} onClick={()=>choose(g,decade)}>
            {genreLabel(g)}
          </button>)}
      </div>
      <div className="mix-fields">
        <label>Genre<select value={genre} onChange={e=>choose(e.target.value,decade)}>
          <option value="">All genres</option>
          {genres.map(key=><option key={key} value={key}>{genreLabel(key)}</option>)}
        </select></label>
        <DecadeSelect value={decade} decades={decades} onChange={value=>choose(genre,value)} />
      </div>
      <div className="mix-help">
        <p>{decade ? 'Decades use the year in your library, which may be a reissue year.' :
          'All decades includes songs without a year.'}</p>
        {(genre||decade||invalid)?<button type="button" className="mix-clear" onClick={()=>choose('',0)}>Clear filters</button>:null}
      </div>
    </fieldset>
    {invalid ? <p role="alert">This choice is no longer in the library. Clear the filters and try another mix.</p> :
      genre||decade ? <MixPreview key={JSON.stringify([genre,decade])} {...props}
        seed={librarySeed(genre,decade)} customName={customName} rename={rename} setSaving={setSaving} /> : null}
  </div>;
}

function MixPreview({profileId,seed,customName,rename,busy,start,saved,setSaving}:Actions & {
  seed:FilterStationSeed; customName:string|null; rename:(value:string)=>void; setSaving:(saving:boolean)=>void;
}) {
  const title=libraryStationName(seed.filter);
  const name=customName??title;
  const [sample,setSample]=useState<Sample>();
  const [error,setError]=useState('');
  const [attempt,retry]=useState(0);
  const [pending,setPending]=useState(false);
  const [receipt,setReceipt]=useState('');
  const owner=useRef<AbortController|null>(null);
  const body=JSON.stringify({filter:seed.filter});
  useEffect(()=>{
    const controller=new AbortController();
    owner.current=controller;
    setError('');
    void profileMusicRequest<Sample>(profileId,'/api/music/station-filters/preview',
      {method:'POST',body,signal:controller.signal},()=>!controller.signal.aborted)
      .then(value=>{if(!controller.signal.aborted)setSample(value);})
      .catch(()=>{if(!controller.signal.aborted)setError('Couldn’t preview this station.');});
    return ()=>{controller.abort();setSaving(false);};
  },[profileId,body,attempt,setSaving]);

  async function save() {
    const controller=owner.current;
    if(!controller || controller.signal.aborted || busy || pending || !sample?.total || !name.trim())return;
    setPending(true);setSaving(true);setError('');
    try {
      const card=await profileMusicRequest<{name:string}>(profileId,'/api/music/saved-stations',{
        method:'POST',signal:controller.signal,body:JSON.stringify({name:name.trim(),origin:'created',seed}),
      },()=>!controller.signal.aborted);
      if(!controller.signal.aborted){setReceipt(card.name);saved();}
    } catch(cause) {
      if(!controller.signal.aborted)setError(cause instanceof Error?cause.message:'Couldn’t save station.');
    } finally {
      if(!controller.signal.aborted){setPending(false);setSaving(false);}
    }
  }
  if (!sample) return error ? <p role="alert">{error} <button onClick={()=>retry(n=>n+1)}>Retry preview</button></p> :
    <p role="status">Looking for songs…</p>;
  if(!sample.total)return <p role="status">No songs match {title}. Try another decade or choose All genres.</p>;
  return <section className="mix-preview" aria-label="Station preview">
    <div>
      <h3>{title}</h3>
      <p role="status">{sample.total.toLocaleString('en-US')} {sample.total===1?'song':'songs'} in your library</p>
      <button className="mix-play" disabled={pending||busy} onClick={()=>start(seed)}><Icon name="play" />Play station</button>
      {receipt ? <p role="status">Saved as <strong>{receipt}</strong> in Saved stations.</p> :
        <form onSubmit={event=>{event.preventDefault();void save();}}>
          <label>Station name<input value={name} maxLength={80} required disabled={pending} onChange={e=>rename(e.target.value)} /></label>
          <button disabled={pending||busy||!name.trim()}>{pending?'Saving…':'Save station'}</button>
        </form>}
      {error&&<p role="alert">{error}</p>}
    </div>
    <div>
      <h4>Matching songs</h4>
      <ul>{sample.items.map(item=><li key={item.mediaItemId}>
        <div><strong>{item.title}</strong><small>{item.artist}</small></div>
        <span>{item.year}</span>
      </li>)}</ul>
    </div>
  </section>;
}
