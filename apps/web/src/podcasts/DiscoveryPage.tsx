import {PodcastArtwork} from './PodcastArtwork';
import {useEffect,useState} from 'react';
import {Link} from 'react-router-dom';
import {PodcastSearchPage} from './PodcastSearchPage';
import {podcastRequest,type PodcastShow} from './podcast-api';
import './podcasts.css';
export function DiscoveryPage(){
 const [shows,setShows]=useState<PodcastShow[]>([]),[error,setError]=useState(''),[loading,setLoading]=useState(true);
 useEffect(()=>{const controller=new AbortController();podcastRequest<PodcastShow[]>('/api/podcasts/discovery',undefined,'GET',controller.signal).then(setShows).catch(e=>{if(!controller.signal.aborted)setError(e.message);}).finally(()=>{if(!controller.signal.aborted)setLoading(false);});return()=>controller.abort();},[]);
 return <div className="podcast-page"><header className="podcast-heading"><p className="eyebrow">YOUR HOUSEHOLD · YOUR LISTENING</p><h1>Podcasts</h1><p>A shared shelf of stories, with a listening journey that belongs to you.</p></header><section aria-label="Your podcast discovery"><h2>Find your next listen</h2><p>Followed shows and topics from your recent listening come first.</p>{loading&&<p role="status">Loading your shows…</p>}{error&&<p role="alert">{error}</p>}{!loading&&!error&&!shows.length&&<p>Your shared shelf is waiting. Add a public show below to get started.</p>}<div className="podcast-grid">{shows.map(show=><article className="podcast-card" key={show.id}><PodcastArtwork path={show.artwork} title={show.title}/><div><p className="eyebrow">{show.followed?'FOLLOWING':'SHARED SHOW'}{!show.enabled?' · SOURCE DISABLED':''}</p><h3><Link to={`/podcasts/shows/${show.id}`}>{show.title}</Link></h3><p>{show.description}</p>{show.categories?.length? <small>{show.categories.join(' · ')}</small>:null}</div></article>)}</div></section><PodcastSearchPage /></div>;
}
