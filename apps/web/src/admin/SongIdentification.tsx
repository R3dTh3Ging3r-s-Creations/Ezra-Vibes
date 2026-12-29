import {useEffect, useRef, useState} from 'react';
import {adminRequest, AdminRequestError} from './admin-api';
import './song-identification.css';

const endpoint='/api/admin/identification';
const views={review:'Needs review',unmatched:'No match',error:'Scan failed',automatic:'Automatic',approved:'Approved',skipped:'Skipped'};
type View=keyof typeof views;
type Status={
  counts:Record<View|'total'|'pending'|'tagged',number>;
  genresPending:number; genresWaiting:boolean; localOnly:boolean; paused:boolean; online:boolean; catalogReady:boolean; wait:number; reason:string|null;
};
const checks={version:'Different version',conflict:'Conflicting credits',audio:'Also matches local audio',credit:'Credits agree'};
type Recording={verdict?:keyof typeof checks|null;id:string;title:string;artist:string;genres:string[];basis:'artist'|'song'|'recording'|'performer'|null;score:number;duration:number|null};
type Job={
  id:string;token:string;title:string;artist:string|null;album:string|null;year:number|null;duration:number|null;
  state:View;reason:string|null;candidates:Recording[];
  reference?:{id:string;artist:string;title:string;duration:number|null;audio:boolean;same:boolean;genres:string[]};
  proposal?:{basis:'artist'|'song'|'version'|'lead';genres:string[]};
  file?:{artist:string;title:string;conflict:boolean;matches:string|null}|null;
  decision:{source?:string;id:string|null;title:string|null;artist:string|null;genres:string[]}|null;
};
type Result=Status & {total:number;page:number;size:number;items:Job[]};
type Edit={action:'approve'|'skip'|'reopen'|'retry'|'pause'|'resume';id?:string;token?:string;recording?:string;genres?:string[];title?:string;artist?:string};
const messages:Record<Edit['action'],string>={
  approve:'Saved for stations.',skip:'Song moved to Skipped.',reopen:'Decision removed. Song returned to Needs review.',
  retry:'Queued for a fresh audio scan.',pause:'Queue paused. Current lookups may still finish.',resume:'Queue resumed.',
};
const reasons:Record<string,string>={
  local:'Local review. Choose a file credit or enter the song details.',
  ambiguous:'Several recordings sound alike.',weak:'The audio match is weak.',duration:'The length differs or could not be verified.',
  metadata:'The artist or title could not be confirmed.',manual:'Waiting for your decision.',
  no_match:'No recording matched this audio.',short_or_repetitive:'Too little distinct audio to identify.',
  unreadable:'The audio could not be decoded.',source_changed:'This file changed or is unavailable. Run a library scan before retrying.',
  lookup_failed:'The identification service did not return a result.',provider_busy:'The service was busy. Try again later.',
};
const sources={version:'another version in your library',lead:'other songs by the lead artist',song:'another copy of this song',artist:'other songs by this artist',recording:'MusicBrainz recording tags',performer:'MusicBrainz artist tags'};
const count=(n:number)=>n.toLocaleString();
function clock(seconds:number|null) {
  if (!seconds) return 'Length unknown';
  const n=Math.round(seconds);
  return Math.floor(n/60)+':'+String(n%60).padStart(2,'0');
}
const label=(job:Job)=>job.title==='Untitled audio'
  ? job.decision?.title || job.file?.title || (job.candidates[0] ? job.candidates[0].title+'?' : job.title) : job.title;
const deny=(e:unknown)=>e instanceof AdminRequestError && [401,403].includes(e.status);
const problem=(e:unknown)=>e instanceof AdminRequestError ? e.message : 'Unable to reach the identification queue.';

function Review({job,busy,submit}:{job:Job;busy:boolean;submit:(input:Edit)=>void}) {
  const [recording,choose]=useState(job.decision?.id || job.decision?.source || '');
  const [title,setTitle]=useState(job.decision?.title || job.file?.title || (job.title==='Untitled audio'?'':job.title));
  const [artist,setArtist]=useState(job.decision?.artist || job.file?.artist || job.artist || '');
  const [tags,setTags]=useState(job.decision?.genres.join(', ') || '');
  const [changed,mark]=useState(false);
  const original=useRef<HTMLAudioElement>(null);
  const comparison=useRef<HTMLAudioElement>(null);
  const [referenceFailed,setReferenceFailed]=useState(false);
  const ref=job.reference;
  const suggested=job.proposal;
  const [audioFailed,setAudioFailed]=useState(false);
  const done=Boolean(job.decision) || job.state==='skipped';
  const genres=tags.split(/[,;/]/).map(tag=>tag.trim()).filter(Boolean);
  const candidate=job.candidates.find(c=>c.id===recording);
  const manual=recording==='manual';
  const invalid=manual ? !artist.trim() || !title.trim() : !recording && !genres.length;
  const edit=(action:Edit['action'])=>submit({action,id:job.id,token:job.token,
    ...(action==='approve'?{recording,genres,...(manual?{artist:artist.trim(),title:title.trim()}:{})}:{})});
  const pickLocal=(source:'manual'|'file')=>{
    choose(source);
    if (!changed) setTags(source==='file' ? suggested?.genres.join(', ') || '' : '');
  };
  const pick=(hit?:Recording)=>{
    choose(hit?.id || '');
    if (!changed) setTags(hit?.genres.join(', ') || '');
  };
  return <article className="song-decision" aria-label="Recording review">
    <h2>{job.decision?.title || job.title}</h2>
    <p className="song-credit">{[job.decision?.artist || job.artist || 'Unknown artist',job.album,job.year,clock(job.duration)].filter(Boolean).join(' · ')}</p>
    <audio ref={original} onPlay={()=>comparison.current?.pause()} controls preload="none" aria-label="Listen to library audio" src={'/api/media/'+encodeURIComponent(job.id)}
      onError={()=>setAudioFailed(true)}/>
    {audioFailed && <p role="alert">Audio preview is unavailable for this song.</p>}
    {job.file?.conflict && !done
      ? <p className="song-reason">The file name and audio match disagree. Listen before choosing a recording.</p>
      : job.reason && <p className="song-reason">{reasons[job.reason] || 'Check this recording before saving.'}</p>}
    {ref && !done && <section className="song-comparison" aria-label="Compare with library">
      <strong>{ref.audio?'Matching audio excerpt':'Related recording'}</strong>
      <p>{ref.title} · {ref.artist} · {clock(ref.duration)}</p>
      <small>{ref.audio?'Listen for a shared intro, different edit or sample.':'The lead artist and song title agree. Check the version before saving.'}</small>
      <audio ref={comparison} controls preload="none" aria-label="Listen to comparison"
        src={'/api/media/'+encodeURIComponent(ref.id)} onPlay={()=>original.current?.pause()} onError={()=>setReferenceFailed(true)}/>
      {referenceFailed && <p role="alert">Comparison audio is unavailable.</p>}
      {ref.audio && !ref.same && <button disabled={busy} onClick={()=>{
        choose('manual');setArtist(ref.artist);setTitle(ref.title);
        if (!changed) setTags(ref.genres.join(', '));
      }}>Copy credits to editor</button>}
    </section>}
    {job.state==='skipped' ? <p>This song is skipped. Reopen it to choose a match or add genres.</p> : <>
      <fieldset disabled={busy}>
        <legend>{job.decision ? 'Saved recording' : 'Choose a recording'}</legend>
        <div className="song-options">
          {job.file && !job.file.matches && <label>
            <input type="radio" name="recording" checked={recording==='file'} onChange={()=>pickLocal('file')}/>
            <span><strong>{job.file.title}</strong><span>{job.file.artist}</span></span>
            <span className="song-score"><small>File name</small></span>
          </label>}
          {job.candidates.map(hit=>
          <label key={hit.id}>
            <input type="radio" name="recording" checked={recording===hit.id} onChange={()=>pick(hit)}/>
            <span><strong>{hit.title}</strong><span>{hit.artist} · {clock(hit.duration)}</span></span>
            <span className="song-score"><small>AcoustID{job.file?.matches===hit.id?' + file name':''}</small>
              {hit.verdict && <small className="song-check">{checks[hit.verdict]}</small>}
              {hit.verdict!=='conflict' && hit.verdict!=='version' && <small>Score {Math.round(hit.score*100)}/100</small>}</span>
          </label>)}
        </div>
        <div className="song-options song-other">
          <label><input type="radio" name="recording" checked={manual} onChange={()=>pickLocal('manual')}/><span>Enter artist and title</span></label>
          <label><input type="radio" name="recording" checked={!recording} onChange={()=>pick()}/><span>Keep library details</span></label>
        </div>
        {manual && <div className="song-manual">
          <small>Enter the exact artist and title, including any remix or live version.</small>
          <label className="song-tags">Artist<input type="text" value={artist} maxLength={240} onChange={e=>setArtist(e.target.value)}/></label>
          <label className="song-tags">Song title<input type="text" value={title} maxLength={240} onChange={e=>setTitle(e.target.value)}/></label>
        </div>}
      </fieldset>
      <label className="song-tags">Genres
        <input type="text" placeholder="Country, country rock" value={tags} disabled={busy} maxLength={780}
          onChange={event=>{mark(true);setTags(event.target.value);}} aria-describedby="song-tags-help"/>
      </label>
      {suggested && !done && <div className="song-suggestions">
        <small>Suggested from {sources[suggested.basis]}</small>
        {suggested.genres.map(tag=><button key={tag} type="button" disabled={busy || genres.some(g=>g.toLowerCase()===tag) || genres.length>=12}
          onClick={()=>{mark(true);setTags([...genres,tag].join(', '));}}>+ {tag}</button>)}
      </div>}
      <small id="song-tags-help">{candidate?.basis && !changed ? 'Suggested from '+sources[candidate.basis]+'. ' : ''}
        Separate genres with commas. Stations use these tags and fill missing credits. Your files stay unchanged.</small>
    </>}
    <div className="song-actions">
      {job.state!=='skipped' && <button className="song-save" disabled={busy || invalid} onClick={()=>edit('approve')}>
        {job.decision?'Save changes':manual?'Save correction':recording==='file'?'Use file details':recording?'Approve match':'Save genres'}</button>}
      {done ? <button disabled={busy} onClick={()=>edit('reopen')}>{job.state==='skipped'?'Reopen':'Undo decision'}</button> :
        <><button disabled={busy} onClick={()=>edit('skip')}>Skip</button>
          <button disabled={busy} onClick={()=>edit('retry')}>Rescan</button></>}
    </div>
  </article>;
}

function stateText(status:Status) {
  if (status.paused && status.reason==='credentials') return 'Reconnect AcoustID on the server, then resume the queue';
  if (status.paused) return 'Paused';
  if (status.localOnly) return status.catalogReady ? 'Local review · online lookup off' : 'Checking the library';
  if (!status.online) return 'Worker offline';
  if (status.wait) return 'Service busy · retrying automatically';
  if (!status.catalogReady) return 'Checking the library';
  return status.counts.pending ? 'Scanning' : status.genresPending ? 'Audio scan complete' : 'Up to date';
}

export default function SongIdentification() {
  const [view,setView]=useState<View>('review');
  const [search,setSearch]=useState('');
  const [query,setQuery]=useState('');
  const [comparisons,onlyComparisons]=useState(false);
  const [untagged,filter]=useState(false);
  const [page,setPage]=useState(0);
  const [index,select]=useState(0);
  const [result,show]=useState<Result>();
  const [status,update]=useState<Status>();
  const [revision,refresh]=useState(0);
  const [busy,lock]=useState(false);
  const [error,fail]=useState('');
  const [notice,report]=useState('');
  const [denied,hide]=useState(false);
  const mutation=useRef<AbortController|null>(null);
  const review=useRef<HTMLDivElement>(null);
  const focusNext=useRef(false);
  useEffect(()=>()=>mutation.current?.abort(),[]);
  useEffect(()=>{
    if (busy || denied) return;
    const controller=new AbortController();
    const signal=controller.signal;
    const params=new URLSearchParams({state:view,page:String(page),q:query,untagged:untagged?'1':'0',comparisons:comparisons?'1':'0'});
    let timer:ReturnType<typeof setTimeout>;
    let loaded=false;
    async function read() {
      try {
        if (document.hidden) return;
        // Only poll counts. Keep the active recording, draft and player intact.
        if (loaded) {
          const next=await adminRequest<Status>(endpoint+'?status',{signal});
          if (!signal.aborted) update(next);
        } else {
          const data=await adminRequest<Result>(endpoint+'?'+params,{signal});
          if (signal.aborted) return;
          loaded=data.items.length>0;
          show(data);update(data);
          select(i=>Math.min(i,Math.max(0,data.items.length-1)));
          if (focusNext.current) {
            focusNext.current=false;
            requestAnimationFrame(()=>review.current?.focus({preventScroll:true}));
          }
        }
      } catch(e) {
        if (!signal.aborted) {fail(problem(e));if (deny(e)) hide(true);}
      } finally {
        if (!signal.aborted) timer=setTimeout(read,12000);
      }
    }
    void read();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[view,page,query,revision,busy,denied,untagged,comparisons]);

  function reset(nextPage=0) {
    select(0);setPage(nextPage);show(undefined);fail('');report('');refresh(n=>n+1);
  }
  async function submit(input:Edit) {
    if (mutation.current) return;
    const controller=new AbortController();
    mutation.current=controller;
    lock(true);fail('');report('');
    try {
      await adminRequest(endpoint,{method:'POST',body:JSON.stringify(input),signal:controller.signal});
      if (controller.signal.aborted) return;
      if (input.id) {show(undefined);focusNext.current=true;}
      report(messages[input.action]);
    } catch(e) {
      if (!controller.signal.aborted) {fail(problem(e));if (deny(e)) hide(true);}
    } finally {
      mutation.current=null;
      if (!controller.signal.aborted) lock(false);
    }
  }
  if (denied) return <p role="alert">{error}</p>;
  const counts=status?.counts;
  const job=result?.items[index];
  const resolved=['automatic','approved'].includes(view);
  const pageNumber=result?.page??0;
  return <div className="song-identification">
    <div className="song-head"><h1>Song identification</h1>
      {status && <button disabled={busy} onClick={()=>void submit({action:status.paused?'resume':'pause'})}>{status.paused?'Resume queue':'Pause queue'}</button>}</div>
    {counts && status && <section className="song-progress" aria-label="Scan progress">
      <div><strong>{stateText(status)}</strong><span>{count(counts.total-counts.pending)} of {count(counts.total)} processed</span></div>
      <progress value={counts.total-counts.pending} max={counts.total||1} aria-label="Songs processed"/>
      <div><span>{count(counts.review)} need review · {count(counts.automatic)} automatic · {count(counts.approved)} approved</span>
        <span>{count(counts.tagged)} with new genres</span></div>
      {!status.localOnly && status.genresPending>0 && <p>{count(status.genresPending)} genre checks {status.genresWaiting?'waiting for MusicBrainz':'pending'}.</p>}
    </section>}
    <div className="song-tools">
      <select aria-label="Show songs" value={view} disabled={busy} onChange={e=>{setView(e.target.value as View);filter(false);onlyComparisons(false);reset();}}>
        {(Object.keys(views) as View[]).map(k=><option key={k} value={k}>{views[k]}{counts?' ('+count(counts[k])+')':''}</option>)}
      </select>
      <form role="search" onSubmit={e=>{e.preventDefault();setQuery(search.trim());reset();}}>
        <input type="search" value={search} maxLength={100} placeholder="Title, artist or album" aria-label="Search songs" onChange={e=>setSearch(e.target.value)}/>
        <button disabled={busy}>Search</button>
      </form>
      <button disabled={busy} onClick={()=>{fail('');report('');refresh(n=>n+1);}}>Refresh</button>
    </div>
    {(view==='review' || view==='unmatched') && <label className="song-untagged"><input type="checkbox" checked={comparisons} disabled={busy || !status?.catalogReady}
      onChange={e=>{onlyComparisons(e.target.checked);reset();}}/> Only songs with a library comparison or genre suggestion</label>}
    {resolved && <label className="song-untagged"><input type="checkbox" checked={untagged} disabled={busy} onChange={e=>{filter(e.target.checked);reset();}}/> Only songs still missing genres</label>}
    {error && <p role="alert">{error}</p>}
    <div role="status">{notice}</div>
    {!result && !error && <p>{busy?'Saving…':'Loading songs…'}</p>}
    {result && !result.total && <p>{query || untagged || comparisons ? 'No songs match these filters.' :
      view==='review'?'No songs are waiting for review.':'There are no songs in this view.'}</p>}
    {result && job && <div className="song-layout">
      <div className="song-queue">
        <div className="song-paging">
          <button disabled={!pageNumber || busy} onClick={()=>reset(pageNumber-1)} aria-label="Previous page">‹</button>
          <span>{count(pageNumber*result.size+1)}–{count(pageNumber*result.size+result.items.length)} of {count(result.total)}</span>
          <button disabled={(pageNumber+1)*result.size>=result.total || busy} onClick={()=>reset(pageNumber+1)} aria-label="Next page">›</button>
        </div>
        <select className="song-compact" aria-label="Current song" disabled={busy} value={index} onChange={e=>select(Number(e.target.value))}>
          {result.items.map((item,i)=><option key={item.id} value={i}>{i+1}. {label(item)} · {item.decision?.artist || item.artist || item.file?.artist || clock(item.duration)}</option>)}
        </select>
        <div className="song-list">{result.items.map((item,i)=><button key={item.id} aria-pressed={i===index} disabled={busy}
          onClick={()=>{select(i);fail('');report('');}}><strong>{label(item)}</strong><span>{item.decision?.artist || item.artist || item.file?.artist || 'Unknown artist'} · {clock(item.duration)}</span></button>)}</div>
      </div>
      <div ref={review} tabIndex={-1}><Review key={job.token} job={job} busy={busy} submit={submit}/></div>
    </div>}
  </div>;
}
