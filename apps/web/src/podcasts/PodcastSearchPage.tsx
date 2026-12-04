import { Link } from 'react-router-dom';
import { podcastRequest } from './podcast-api';
import { useRef, useState, useEffect } from 'react';
type Candidate={id:string;title:string;description:string};
type Preview={title:string;description:string;episodeCount:number};
export function PodcastSearchPage(){
 const [query,setQuery]=useState(''),[searchedQuery,setSearchedQuery]=useState(''),[items,setItems]=useState<Candidate[]>([]),[preview,setPreview]=useState<Preview|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[selection,setSelection]=useState<{query:string;id:string}|null>(null),[saved,setSaved]=useState('');
 const active=useRef<AbortController|null>(null);useEffect(()=>()=>active.current?.abort(),[]);
 async function request<T>(path:string,body?:object):Promise<T|undefined>{active.current?.abort();const controller=new AbortController();active.current=controller;setBusy(true);setError('');setPreview(null);try{return await podcastRequest<T>(path,body,body?'POST':'GET',controller.signal);}catch(cause){if(!controller.signal.aborted)setError((cause as Error).message);}finally{if(active.current===controller)setBusy(false);}}
 async function validate(id:string){const selected={query:searchedQuery,id};const data=await request<Preview>('/api/podcasts/preview',selected);if(data){setPreview(data);setSelection(selected);setSaved('');}}
 return <section aria-label="Add a shared podcast"><h2>Add to the shared shelf</h2><p>Search for a show, preview its episodes, and add it for the household.</p>
 <form onSubmit={e=>{e.preventDefault();setItems([]);const search=query;void request<{items:Candidate[]}>(`/api/podcasts/search?q=${encodeURIComponent(search)}&limit=10`).then(data=>{if(data){setSearchedQuery(search);setItems(data.items);}});}}><label>Search podcasts<input minLength={2} maxLength={200} required value={query} onChange={e=>setQuery(e.target.value)} /></label><button disabled={busy}>Search</button></form>
 <p><a href="https://podcastindex.org/" rel="noreferrer">Search powered by Podcast Index</a></p>
 {busy&&<p role="status">Loading podcasts…</p>}{error&&<p role="alert">{error}</p>}
 <ul>{items.map((item,i)=><li key={`${item.id}-${i}`}><h2>{item.title}</h2><p>{item.description}</p><button disabled={busy} onClick={()=>{void validate(item.id);}}>Validate feed</button></li>)}</ul>
 {preview&&<section aria-label="Validated feed preview"><h2>Validated preview: {preview.title}</h2><p>{preview.description}</p><p>{preview.episodeCount} episodes found.{!saved && " This preview has not been saved."}</p>{saved?<p role="status">Added to the shared catalog. <Link to={`/podcasts/shows/${saved}`}>Open show</Link></p>:<button disabled={busy||!selection} onClick={async()=>{if(!selection)return;active.current?.abort();const c=new AbortController();active.current=c;setBusy(true);setError('');try{const result=await podcastRequest<{id:string}>('/api/podcasts/shows',selection,'POST',c.signal);if(!c.signal.aborted)setSaved(result.id);}catch(e){if(!c.signal.aborted)setError((e as Error).message);}finally{if(!c.signal.aborted)setBusy(false);}}}>Add to shared catalog</button>}</section>}</section>;
}
