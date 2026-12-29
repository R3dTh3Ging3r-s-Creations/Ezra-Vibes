import {useLayoutEffect,useRef,useState,type FormEvent} from 'react';
import {Link} from 'react-router-dom';
import {profileMusicRequest,type StationSeed} from './music-api';
export function FavoriteStation({profileId,seed,suggestedName}:{profileId:string;seed:StationSeed;suggestedName?:string}){
 const lifetime=useRef<AbortController|null>(null),pending=useRef(false),trigger=useRef<HTMLButtonElement>(null),dialog=useRef<HTMLDialogElement>(null),input=useRef<HTMLInputElement>(null);
 const [name,label]=useState(''),[busy,setBusy]=useState(false),[error,fail]=useState(false),[saved,setSaved]=useState('');
 useLayoutEffect(()=>{const controller=new AbortController();lifetime.current=controller;return()=>{controller.abort();lifetime.current=null;};},[]);
 function close(){dialog.current?.close();trigger.current?.focus();}
 async function submit(event:FormEvent){
  event.preventDefault();const owner=lifetime.current;if(!owner||!name.trim()||pending.current)return;
  pending.current=true;setBusy(true);fail(false);
  try{
   const value=await profileMusicRequest<{name:string;origin:'created'|'favorite'}>(profileId,'/api/music/saved-stations',{method:'POST',headers:{'X-Ezra-Station-Contract':seed.kind==='filter'?'4':'3'},body:JSON.stringify({name:name.trim(),origin:'favorite',seed}),signal:owner.signal},()=>!owner.signal.aborted);
   if(!owner.signal.aborted){setSaved(value.origin==='created'?'Already saved under Created by you.':'Saved in Favorites.');close();}
  }catch{if(!owner.signal.aborted)fail(true);}
  finally{if(!owner.signal.aborted){pending.current=false;setBusy(false);}}
 }
 return <div><button ref={trigger} type="button" onClick={()=>{fail(false);if(!name && suggestedName)label(suggestedName.slice(0,80));dialog.current?.showModal();input.current?.focus();}}>Favorite station</button>
  {saved&&<p role="status">{saved} <Link to="/music?view=stations">View saved stations</Link></p>}
  <dialog ref={dialog} aria-label="Favorite station" onCancel={event=>{event.preventDefault();if(!pending.current)close();}}><h2>Favorite station</h2>
   <p>Save the station source so you can start it again. This does not save the current queue as a playlist.</p>
   <form className="admin-form" onSubmit={event=>void submit(event)}><label>Station name<input ref={input} value={name} onChange={event=>label(event.target.value)} maxLength={80} required/></label>
    <button type="submit" disabled={busy||!name.trim()}>Save favorite</button> <button type="button" disabled={busy} onClick={close}>Cancel</button>
    {error&&<p role="alert">Favorite could not be saved. Try again.</p>}
   </form>
  </dialog>
 </div>;
}
