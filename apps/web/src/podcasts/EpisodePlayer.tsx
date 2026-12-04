import {useEffect,useRef,useState} from 'react';
import {podcastRequest,type PodcastEpisode} from './podcast-api';
import {type EpisodeProgress} from './progress-writer';
function eligiblePlaybackUrl(value:unknown):string {
 if(typeof value!=='string'||value.length>4096)throw Error('Episode unavailable');
 let url:URL;try{url=new URL(value);}catch{throw Error('Episode unavailable');}
 const host=url.hostname.toLowerCase().replace(/\.$/,'');
 if(url.protocol!=='https:'||url.origin===window.location.origin||url.username||url.password||url.port||!host.includes('.')||host.endsWith('.localhost')||host.endsWith('.local')||host.endsWith('.internal')||/^\d+(?:\.\d+){3}$/.test(host)||host.includes(':'))throw Error('Episode unavailable');
 return url.href;
}
export function EpisodePlayer({episode,onProgress}:{episode:PodcastEpisode;onProgress:(patch:Partial<EpisodeProgress>)=>void}){
 const audio=useRef<HTMLAudioElement>(null),lastSaved=useRef(episode.seconds),disposed=useRef(false),pending=useRef<AbortController|null>(null),resumePosition=useRef(episode.seconds),metadataReady=useRef(false),[playing,setPlaying]=useState(false),[loading,setLoading]=useState(false),[seconds,setSeconds]=useState(episode.seconds),[error,setError]=useState('');
 function save(patch:Partial<EpisodeProgress>){if(!disposed.current)onProgress(patch);}
 useEffect(()=>{disposed.current=false;const element=audio.current;const stop=()=>{disposed.current=true;pending.current?.abort();pending.current=null;element?.pause();element?.removeAttribute('src');element?.load();};window.addEventListener('members-access-expired',stop);return()=>{stop();window.removeEventListener('members-access-expired',stop);};},[]);
 async function toggle(){
  const element=audio.current;if(!element||disposed.current||loading)return;setError('');
  if(!element.paused||playing){element.pause();return;}
  const controller=new AbortController();pending.current?.abort();pending.current=controller;setLoading(true);
  try{
   const result=await podcastRequest<{url:unknown}>(`/api/podcasts/episodes/${encodeURIComponent(episode.id)}/playback`,undefined,'GET',controller.signal);
   const url=eligiblePlaybackUrl(result?.url);if(controller.signal.aborted||disposed.current)return;
   if(element.getAttribute('src')!==url){if(metadataReady.current)resumePosition.current=element.currentTime;metadataReady.current=false;element.src=url;}
   window.dispatchEvent(new Event('podcast-playback-claim'));await element.play();
  }catch{if(!controller.signal.aborted&&!disposed.current)setError('Episode unavailable. Please try again; your listening progress is saved.');}
  finally{if(pending.current===controller){pending.current=null;if(!disposed.current)setLoading(false);}}
 }
 return <section className="podcast-player" aria-label="Episode player"><p className="eyebrow">NOW LISTENING</p><h2>{episode.title}</h2><p>{Math.floor(seconds/60)}:{String(Math.floor(seconds%60)).padStart(2,'0')} listened{episode.played?' · Played':''}</p><audio ref={audio} preload="none" onLoadedMetadata={e=>{metadataReady.current=true;e.currentTarget.currentTime=resumePosition.current;}} onPlay={()=>setPlaying(true)} onPause={e=>{setPlaying(false);if(metadataReady.current)save({seconds:e.currentTarget.currentTime});}} onTimeUpdate={e=>{const position=e.currentTarget.currentTime;setSeconds(position);if(Math.abs(position-lastSaved.current)>=15){lastSaved.current=position;save({seconds:position});}}} onEnded={e=>{setPlaying(false);save({seconds:e.currentTarget.currentTime,played:true});}} onError={()=>{if(!disposed.current)setError('Episode unavailable. Your progress is saved; please try again later.');}} />
 <div className="podcast-actions"><button disabled={loading} onClick={()=>void toggle()}>{playing?'Pause episode':loading?'Loading episode…':'Play episode'}</button><button onClick={()=>{if(audio.current){const next=Math.max(0,audio.current.currentTime-15);audio.current.currentTime=next;setSeconds(next);save({seconds:next});}}}>Back 15 seconds</button><button onClick={()=>save({seconds,played:!episode.played})}>{episode.played?'Mark unplayed':'Mark played'}</button></div><label>Episode position<input type="range" min={0} max={episode.duration_seconds??(Number.isFinite(audio.current?.duration)?audio.current!.duration:Math.max(seconds,1))} value={seconds} onChange={e=>{const next=Number(e.target.value);if(audio.current)audio.current.currentTime=next;setSeconds(next);save({seconds:next});}}/></label>{error&&<p role="alert">{error}</p>}</section>;
}
