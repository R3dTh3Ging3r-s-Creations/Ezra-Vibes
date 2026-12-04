import {PodcastArtwork} from './PodcastArtwork';
import {useEffect,useRef,useState} from 'react';
import {Link,useParams} from 'react-router-dom';
import {podcastRequest,type PodcastShow,type PodcastEpisode} from './podcast-api';
import {createProgressWriter,type EpisodeProgress} from './progress-writer';
import {EpisodePlayer} from './EpisodePlayer';
import './podcasts.css';
export function ShowPage(){
 const {id}=useParams(),[show,setShow]=useState<PodcastShow|null>(null),[episodes,setEpisodes]=useState<PodcastEpisode[]>([]),[selected,setSelected]=useState<string|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[artRevision,setArtRevision]=useState(0);
 const ownership=useRef<AbortController|null>(null),writers=useRef(new Map<string,ReturnType<typeof createProgressWriter>>());
 useEffect(()=>{
  const c=new AbortController();ownership.current=c;writers.current=new Map();setShow(null);setEpisodes([]);setSelected(null);setError('');setMessage('');setBusy(false);setArtRevision(0);
  Promise.all([podcastRequest<PodcastShow[]>('/api/podcasts/shows',undefined,'GET',c.signal),podcastRequest<PodcastEpisode[]>(`/api/podcasts/shows/${encodeURIComponent(id!)}/episodes`,undefined,'GET',c.signal)]).then(([shows,items])=>{if(c.signal.aborted)return;const found=shows.find(s=>s.id===id);if(!found)throw Error('Show not found.');setShow(found);setEpisodes(items);}).catch(e=>{if(!c.signal.aborted)setError(e.message);});
  return()=>c.abort();
 },[id]);
 async function refresh(){const c=ownership.current;if(!show||!c||c.signal.aborted)return;setBusy(true);setError('');setMessage('');try{
  await podcastRequest(`/api/podcasts/shows/${encodeURIComponent(show.id)}/refresh`,undefined,'POST',c.signal);
  const items=await podcastRequest<PodcastEpisode[]>(`/api/podcasts/shows/${encodeURIComponent(show.id)}/episodes`,undefined,'GET',c.signal);
  const shows=await podcastRequest<PodcastShow[]>('/api/podcasts/shows',undefined,'GET',c.signal);
  if(c.signal.aborted)return;setEpisodes(previous=>items.map(item=>{const local=previous.find(ep=>ep.id===item.id);return local&&writers.current.has(item.id)?{...item,seconds:local.seconds,played:local.played}:item;}));setArtRevision(v=>v+1);setShow(shows.find(s=>s.id===show.id)??show);setMessage(`Refresh complete. ${items.length} episodes available.`);
 }catch(e){if(!c.signal.aborted)setError((e as Error).message);}finally{if(!c.signal.aborted)setBusy(false);}}
 async function follow(){const c=ownership.current;if(!show||!c||c.signal.aborted)return;setBusy(true);try{await podcastRequest(`/api/podcasts/shows/${encodeURIComponent(show.id)}/follow`,{followed:!show.followed},'PUT',c.signal);if(!c.signal.aborted)setShow({...show,followed:!show.followed});}catch(e){if(!c.signal.aborted)setError((e as Error).message);}finally{if(!c.signal.aborted)setBusy(false);}}
 function progress(episode:PodcastEpisode,patch:Partial<EpisodeProgress>){
  const c=ownership.current;if(!c||c.signal.aborted)return;
  let writer=writers.current.get(episode.id);
  if(!writer){
   writer=createProgressWriter({seconds:episode.seconds,played:episode.played},state=>podcastRequest(`/api/podcasts/episodes/${encodeURIComponent(episode.id)}/progress`,state,'PUT',c.signal),()=>!c.signal.aborted,state=>setEpisodes(items=>items.map(e=>e.id===episode.id?{...e,...state}:e)),e=>setError(e.message));
   writers.current.set(episode.id,writer);
  }
  writer.update(patch);
 }
 const active=episodes.find(e=>e.id===selected);
 return <section className="podcast-page"><Link to="/podcasts">← All podcasts</Link>{error&&<p role="alert">{error}</p>}{message&&<p role="status">{message}</p>}{show?<><header className="podcast-heading"><p className="eyebrow">SHARED SHOW · PERSONAL PROGRESS</p><PodcastArtwork key={`${show.artwork}:${artRevision}`} path={show.artwork} title={show.title}/><h1>{show.title}</h1><p>{show.description}</p><button disabled={busy} onClick={()=>void follow()}>{show.followed?'Unfollow show':'Follow show'}</button><button disabled={busy||!show.enabled||show.removed} onClick={()=>void refresh()}>Refresh episodes</button>{show.removed&&<p role="status">This show was removed from discovery. An administrator can restore it. Your listening history is preserved.</p>}{!show.enabled&&<p role="status">This source is disabled. Your follows and listening history are preserved.</p>}</header>{active&&show.enabled&&!show.removed&&<EpisodePlayer key={active.id} episode={active} onProgress={patch=>progress(active,patch)}/>}<h2>Episodes</h2>{!episodes.length&&<p>No episodes are available yet.</p>}<ol className="podcast-episodes">{episodes.map(ep=><li key={ep.id}><PodcastArtwork key={`${ep.artwork}:${artRevision}`} path={ep.artwork} title={ep.title}/><div><p className="eyebrow">{ep.played?'PLAYED':ep.seconds>0?'IN PROGRESS':'READY WHEN YOU ARE'}</p><h3>{ep.title}</h3><p>{ep.description}</p>{ep.published_at&&<small>{new Date(ep.published_at).toLocaleDateString()}</small>}</div><div className="podcast-actions"><button disabled={!show.enabled||show.removed} aria-label={`Listen to ${ep.title}`} onClick={()=>setSelected(ep.id)}>{ep.seconds>0&&!ep.played?'Resume':'Listen'}</button><button onClick={()=>progress(ep,{played:!ep.played})}>{ep.played?'Mark unplayed':'Mark played'}</button></div></li>)}</ol></>:!error&&<p role="status">Loading show…</p>}</section>;
}
