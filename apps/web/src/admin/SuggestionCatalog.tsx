import {canAdminOperation,type Principal} from '../app/local-account-api';
import {useEffect,useLayoutEffect,useRef,useState,type FormEvent} from 'react';
import {AdminDiscoveryRequests} from './AdminDiscoveryRequests';
import {usePlayback} from '../music/PlaybackProvider';
import {archiveSuggestion,createSuggestion,loadAdminSuggestions,loadSuggestionInterests,safeSuggestionLink,updateSuggestion,type Page,type Suggestion,type SuggestionInput,type SuggestionKind} from '../discovery/suggestion-api';

type Form={kind:SuggestionKind;category:string;title:string;source:string;externalUrl:string;rationale:string;tags:string};
const empty:Form={kind:'music',category:'',title:'',source:'',externalUrl:'',rationale:'',tags:''};
export function SuggestionCatalog(){
 const profile=usePlayback().memberAccess?.session?.profileId;
 return <SuggestionCatalogView profile={profile}/>;
}
export function SuggestionCatalogView({user,profile}:{user?:Principal;profile?:string|null}){
 const can=(op:string)=>!user||canAdminOperation(user,op);
 const [workspace,setWorkspace]=useState<'curated'|'requests'>('curated');
 const [detail,setDetail]=useState<string|null>(null);
 const [interestsError,setInterestsError]=useState('');
 const detailHeading=useRef<HTMLHeadingElement>(null);
 useEffect(()=>{if(detail)detailHeading.current?.focus();},[detail]);
 const [adding,setAdding]=useState(false);
 const pendingKey='vibes-suggestion-create.'+profile;
 const [uncertain,setUncertain]=useState(()=>!!user&&sessionStorage.getItem(pendingKey)==='pending');
 const [form,setForm]=useState<Form>(empty),[editing,setEditing]=useState<Suggestion|null>(null);
 const [searchInput,setSearchInput]=useState(''),[search,setSearch]=useState('');
 const searchField=useRef<HTMLInputElement>(null),titleField=useRef<HTMLInputElement>(null);
 const editOrigin=useRef<HTMLButtonElement|null>(null);
 useLayoutEffect(()=>{if(editing)titleField.current?.focus();},[editing]);
 const [cursor,setCursor]=useState<string|undefined>(),[back,setBack]=useState<Array<string|undefined>>([]),[revision,setRevision]=useState(0);
 const [page,setPage]=useState<Page<Suggestion>|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
 const [requests,setRequests]=useState<{id:string;page:Page<{profileId:string;displayName:string}>}|null>(null),version=useRef(0),requestVersion=useRef(0);
 useEffect(()=>{if(!profile)return;const current=++version.current;setPage(null);setError('');
  void loadAdminSuggestions(profile,cursor,search).then(value=>{if(current===version.current)setPage(value);}).catch(reason=>{if(current===version.current)setError((reason as Error).message);});
  return()=>{version.current++;};
 },[profile,cursor,revision,search]);
 const refresh=()=>{requestVersion.current++;setCursor(undefined);setBack([]);setRequests(null);setRevision(value=>value+1);};
 async function save(event:FormEvent){
  event.preventDefault();if(!profile||busy||(!editing&&uncertain))return;const current=++version.current;setBusy(true);setError('');setMessage('');
  const input:SuggestionInput={...form,tags:form.tags.split(',').map(tag=>tag.trim()).filter(Boolean),externalUrl:form.externalUrl.trim()||null};
  try{
   if(user&&!editing){sessionStorage.setItem(pendingKey,'pending');setUncertain(true);}
   if(editing)await updateSuggestion(profile,editing.id,input,editing.revision);else await createSuggestion(profile,input);
   if(user&&!editing){sessionStorage.removeItem(pendingKey);setUncertain(false);}if(current!==version.current)return;setAdding(false);setEditing(null);setForm(empty);setMessage('Suggestion saved.');refresh();
  }catch(reason){if(user&&!editing&&reason instanceof Error&&'status' in reason&&typeof reason.status==='number'&&reason.status<500){sessionStorage.removeItem(pendingKey);setUncertain(false);}if(current===version.current){setError((reason as Error).message);if(user&&reason instanceof Error&&'status' in reason&&reason.status===409){setEditing(null);setDetail(null);refresh();setMessage('Suggestion changed. Review the current record before making another decision.');}}}
  finally{if(current===version.current)setBusy(false);}
 }
 async function archive(item:Suggestion){
  if(!profile||busy)return;if(user&&!window.confirm((item.archived?'Restore ':'Archive ')+item.title+' · '+item.id+'? Its interest records are retained.'))return;const current=++version.current;setBusy(true);setError('');setMessage('');
  try{await archiveSuggestion(profile,item.id,!item.archived,item.revision);if(current===version.current){setMessage(item.archived?'Suggestion restored.':'Suggestion archived.');refresh();}}
  catch(reason){if(current===version.current){setError((reason as Error).message);if(user&&reason instanceof Error&&'status' in reason&&reason.status===409){refresh();setMessage('Suggestion changed. Review the current record before making another decision.');}}}finally{if(current===version.current)setBusy(false);}
 }
 async function showRequests(item:Suggestion,after?:string){
  if(!profile)return;const current=++requestVersion.current;setInterestsError('');
  try{const value=await loadSuggestionInterests(profile,item.id,after);if(current===requestVersion.current)setRequests(old=>({id:item.id,page:after&&old?.id===item.id?{items:[...old.page.items,...value.items],nextCursor:value.nextCursor}:value}));}
  catch(reason){if(current===requestVersion.current)setInterestsError((reason as Error).message);}
 }
 return <section><h2>Outside suggestions</h2><p>Catalog ideas for the household to source. These entries do not add or play media. Only people who mark an item as interesting appear in its request list.</p><p>Up to 1,000 suggestions can be active. Archiving an item frees a space and preserves its requests.</p>
  {user&&<nav aria-label="Suggestion workspaces"><button aria-pressed={workspace==='curated'} onClick={()=>setWorkspace('curated')}>Curated suggestions</button>{can('suggestions.requests')&&<button aria-pressed={workspace==='requests'} onClick={()=>{setWorkspace('requests');setForm(empty);setEditing(null);setDetail(null);setAdding(false);setRequests(null);}}>Private listener requests</button>}</nav>}
  {profile&&can('suggestions.requests')&&(!user||workspace==='requests')&&<AdminDiscoveryRequests key={profile} profile={profile} local={!!user}/>}
  {(!user||workspace==='curated')&&<>
  {user&&!can('suggestions.requests')&&<p>Private listener requests are unavailable.</p>}
  {error&&<p role="alert">{error}</p>}{message&&<p role="status">{message}</p>}
  {uncertain&&<section aria-label="Unconfirmed submission"><h3>Creation could not be confirmed</h3><p>The server did not confirm which record belongs to this submission. Duplicate titles are possible.</p><button onClick={()=>{sessionStorage.removeItem(pendingKey);setUncertain(false);setAdding(false);setEditing(null);setForm(empty);refresh();}}>Return to catalog</button></section>}
  {user&&!uncertain&&!detail&&!adding&&!editing&&can('suggestions.create')&&<button disabled={uncertain} onClick={()=>{setForm(empty);setAdding(true);requestAnimationFrame(()=>titleField.current?.focus());}}>Add suggestion</button>}
  {!uncertain&&((can('suggestions.create')&&(!user||adding))||(can('suggestions.edit')&&editing))&&<form className="admin-form" onSubmit={event=>void save(event)}><h3>{editing?'Edit suggestion':'Add suggestion'}</h3>{user&&<p><strong>Visible in the listener suggestions catalog</strong></p>}
   <label>Type <select value={form.kind} onChange={event=>setForm(old=>({...old,kind:event.target.value as SuggestionKind}))}><option value="music">Music</option><option value="audiobook">Audiobook</option><option value="podcast">Podcast</option></select></label>
   <label>Title <input ref={titleField} required maxLength={200} value={form.title} onChange={event=>setForm(old=>({...old,title:event.target.value}))}/></label>
   <label>Category <input required maxLength={80} value={form.category} onChange={event=>setForm(old=>({...old,category:event.target.value}))}/></label>
   <label>Tags (comma separated) <input maxLength={1295} value={form.tags} onChange={event=>setForm(old=>({...old,tags:event.target.value}))}/></label><p>Use up to 16 distinct tags.</p>
   <label>Source <input required maxLength={200} value={form.source} onChange={event=>setForm(old=>({...old,source:event.target.value}))}/></label>
   <label>Information link (HTTPS, optional) <input type="url" maxLength={2048} value={form.externalUrl} onChange={event=>setForm(old=>({...old,externalUrl:event.target.value}))}/></label>
   <label>Why suggest it? <textarea maxLength={1000} value={form.rationale} onChange={event=>setForm(old=>({...old,rationale:event.target.value}))}/></label>
   <button disabled={busy}>{editing?'Save changes':user?'Add to listener catalog':'Add suggestion'}</button>{editing&&<button type="button" disabled={busy} onClick={()=>{setEditing(null);setForm(empty);
    if(editOrigin.current?.isConnected)editOrigin.current.focus();else searchField.current?.focus();
    editOrigin.current=null;
   }}>Cancel editing</button>}
  {user&&adding&&!editing&&<button type="button" onClick={()=>setAdding(false)}>Cancel</button>}</form>}
  <form className="admin-form" aria-label="Search curated suggestions" onSubmit={event=>{event.preventDefault();setSearch(searchInput.trim());setDetail(null);refresh();}}>
   <label>Search by title or category <input type="search" ref={searchField} value={searchInput} maxLength={80} onChange={event=>setSearchInput(event.target.value)}/></label>
   <button disabled={busy}>Search suggestions</button>
   {search&&<button type="button" disabled={busy} onClick={()=>{setSearchInput('');setSearch('');refresh();searchField.current?.focus();}}>Clear suggestion search</button>}
  </form>
  {!page&&!error&&<p role="status">Loading suggestions…</p>}
  {page&&<p role="status">{page.items.length?(search?`Showing matches for “${search}”.`:'Showing curated suggestions.'):search?`No curated suggestions match “${search}”.`:'No curated suggestions yet.'}</p>}
  {page&&<><ul className="catalog-cards">{page.items.filter(item=>!user||!detail||item.id===detail).map(item=><li key={item.id}>
   {user&&detail&&<button onClick={()=>{const id=detail;setDetail(null);setRequests(null);setEditing(null);setInterestsError('');requestAnimationFrame(()=>document.getElementById('inspect-'+id)?.focus());}}>Back to suggestions</button>}
   <h3 ref={detail===item.id?detailHeading:undefined} tabIndex={-1}>{item.title}</h3><p>{item.kind} · {item.category} · {item.source}{item.archived?' · Archived':''}</p>
   {user&&!detail?<button id={'inspect-'+item.id} onClick={()=>setDetail(item.id)}>View {item.title}</button>:<>
   {item.rationale&&<p>{item.rationale}</p>}{safeSuggestionLink(item.externalUrl)&&<p><a href={safeSuggestionLink(item.externalUrl)!} target="_blank" rel="noopener noreferrer">More about {item.title}</a></p>}
   {can('suggestions.edit')&&<button disabled={busy} onClick={event=>{editOrigin.current=event.currentTarget;if(editing===item)titleField.current?.focus();setEditing(item);setForm({kind:item.kind,category:item.category,title:item.title,source:item.source,externalUrl:item.externalUrl??'',rationale:item.rationale,tags:(item.tags??[]).join(', ')});}}>Edit {item.title}</button>}{' '}
   {can('suggestions.archive')&&<button disabled={busy} onClick={()=>void archive(item)}>{item.archived?'Restore':'Archive'} {item.title}</button>}{' '}
   {can('suggestions.interests')&&<button onClick={()=>void showRequests(item)}>Who is interested in {item.title}?</button>}
   {requests?.id===item.id&&<section aria-label={`Requests for ${item.title}`}><h4>Interested members</h4>{requests.page.items.length?<ul>{requests.page.items.map(person=><li key={person.profileId}>{person.displayName}</li>)}</ul>:<p>No one has requested this yet.</p>}{requests.page.nextCursor&&<button onClick={()=>void showRequests(item,requests.page.nextCursor!)}>Load more interested members</button>}</section>}
   {interestsError&&<p role="alert">{interestsError} <button onClick={()=>void showRequests(item)}>Retry interested listeners</button></p>}</>}
  </li>)}</ul><nav aria-label="Suggestion admin pages"><button disabled={busy||!back.length} onClick={()=>{setCursor(back.at(-1));setBack(old=>old.slice(0,-1));}}>Previous</button>{' '}<button disabled={busy||!page.nextCursor} onClick={()=>{if(page.nextCursor){setBack(old=>[...old,cursor]);setCursor(page.nextCursor);}}}>Next</button></nav></>}
 </>}</section>;
}
