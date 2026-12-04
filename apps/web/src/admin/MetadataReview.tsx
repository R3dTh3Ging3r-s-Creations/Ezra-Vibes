import {canAdminOperation,fenceAdminRequest,type Principal} from '../app/local-account-api';
import {useEffect,useRef,useState} from 'react';
import {usePlayback} from '../music/PlaybackProvider';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';

type Source={mediaId:string;sourceId:string;contentHash:string};
type SourceChoice=Source&{title:string;artist:string};
type Job={jobId:string;status:'pending'|'complete'|'no-match'|'unavailable'|'cancelled';attempts:number};
type Lookup={source:Source;method:'metadata'|'fingerprint';requestId:string};
type Candidate={id:string;mediaId:string;provider:'musicbrainz'|'apple';recordingId?:string;releaseId?:string;trackId?:string;title:string;artist:string;album?:string;durationMs?:number;currentTitle:string;source?:Source;evidence?:{observed?:{title:string|null;artist:string|null;durationSeconds:number|null};identificationScore?:number|null;retrievedAt:string;matchReasons:string[];conflicts:string[];yearRevision:string;yearState:string;releases:{recordingId:string;releaseId:string;releaseYear:number;datePrecision:string;isCompilation:boolean;verified:boolean}[]};status:'pending'|'accepted'|'rejected';revision:number};
type Page={items:Candidate[];nextCursor:string|null;applyAvailable:boolean};
type TitleState={revision:string;effective:{source:'manual'|'provider'|'tagged'|'catalog';value:string|null};tagged:{value:string}|null;approvedProvider:{value:string;receiptId:string;provider:'musicbrainz'|'apple'}|null;correction:{value:string}|null;sourceState:string;selectedReceipt:string|null;legacyProviderNeedsTransfer:boolean};
type ProviderState='disabled'|'ready'|'credentials-required'|'unavailable';
type Providers={enabled:boolean;musicbrainz:ProviderState;acoustid:ProviderState;connectivity:'disabled'|'not-verified';lookupAvailable:boolean;fingerprintAvailable:boolean};
const providerStateLabel=(state:ProviderState)=>state==='ready'?'Configured':state==='credentials-required'?'Credentials required':state==='unavailable'?'Unavailable':'Disabled';

function validYearEvidence(item:Candidate){
 const releases=item.evidence?.releases??[],years=new Map<string,number>();
 if(!item.recordingId||!item.source||!releases.some(f=>!f.isCompilation))return false;
 return releases.every(f=>{
  if(f.verified!==true||typeof f.isCompilation!=='boolean'||!['year','month','day'].includes(f.datePrecision)||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(f.releaseId)||f.recordingId!==item.recordingId||!f.releaseId||!Number.isInteger(f.releaseYear)||f.releaseYear<1||f.releaseYear>9999||years.has(f.releaseId)&&years.get(f.releaseId)!==f.releaseYear)return false;
  years.set(f.releaseId,f.releaseYear);return true;
 });
}
export function MetadataReview(){
 const profile=usePlayback().memberAccess?.session?.profileId;
 return <MetadataReviewView profile={profile}/>;
}
export function MetadataReviewView({user,profile}:{user?:Principal;profile?:string|null}){
 const can=(op:string)=>!user||canAdminOperation(user,op);
 // The local view remounts on owner, context revision or capability changes.
 // Its AbortController scopes every read independently of the legacy player.
 const requestIdentityGeneration=()=>user?0:captureMemberRequestGeneration();
 const [detail,setDetail]=useState<string|null>(null);
 const heading=useRef<HTMLHeadingElement>(null);
 useEffect(()=>{if(detail)heading.current?.focus();},[detail]);
 const [page,setPage]=useState<Page|null>(null),[cursor,setCursor]=useState<string|undefined>(),[back,setBack]=useState<Array<string|undefined>>([]);
 const [sources,setSources]=useState<SourceChoice[]|null>(null),[selected,setSelected]=useState(''),[lastLookup,setLastLookup]=useState<{input:Lookup;job:Job}|null>(null);
 const [providers,setProviders]=useState<Providers|null>(null),[providerError,setProviderError]=useState('');
 const [refresh,setRefresh]=useState(0),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
 const [titleView,setTitleView]=useState<{candidateId:string;memberGeneration:number;state:TitleState}|null>(null);
 useEffect(()=>{setCursor(undefined);setBack([]);setMessage('');},[profile]);
 const generation=useRef(0),controller=useRef<AbortController|null>(null);
 async function request(path:string,init:RequestInit={},signal?:AbortSignal){
  const requestGeneration=requestIdentityGeneration();
  if(!profile)throw Error('Administrator access is unavailable.');
  const headers=new Headers(init.headers);headers.set('X-Expected-Profile-Id',profile);if(init.body)headers.set('Content-Type','application/json');
  if(user)fenceAdminRequest(headers,init.method);
  const response=await fetch(path,{...init,credentials:'same-origin',cache:'no-store',headers,signal});
  if(signal?.aborted||requestIdentityGeneration()!==requestGeneration)throw new DOMException('Request superseded','AbortError');
  if(!response.ok){const body=await response.json().catch(()=>null) as {error?:string;code?:string}|null;
   if(signal?.aborted||requestIdentityGeneration()!==requestGeneration)throw new DOMException('Request superseded','AbortError');
   if(!user&&(response.status===401||response.status===403||body?.code==='PROFILE_CHANGED'))window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId:profile,requestGeneration}}));
   throw Error(body?.error??'Metadata review is unavailable.');}
  const value=response.status===204?undefined:await response.json();
  if(signal?.aborted||requestIdentityGeneration()!==requestGeneration)throw new DOMException('Request superseded','AbortError');
  return value;
 }
 useEffect(()=>{
  if(!profile)return;const active=new AbortController(),current=++generation.current;controller.current=active;setPage(null);setTitleView(null);setProviders(null);setSources(null);setSelected('');setLastLookup(null);setProviderError('');setError('');setBusy(false);
  void request('/api/admin/metadata/providers',{},active.signal).then((value:Providers)=>{if(!active.signal.aborted&&current===generation.current)setProviders(value);}).catch(()=>{if(!active.signal.aborted&&current===generation.current)setProviderError('Provider settings are unavailable. Refresh review to try again.');});
  const query=new URLSearchParams({limit:'20'});if(cursor)query.set('cursor',cursor);
  void request(`/api/admin/metadata/candidates?${query}`,{},active.signal).then((value:Page)=>{if(!active.signal.aborted&&current===generation.current)setPage(value);}).catch(reason=>{if(!active.signal.aborted&&current===generation.current&&!(reason instanceof DOMException&&reason.name==='AbortError'))setError((reason as Error).message);});
  return()=>{active.abort();generation.current++;};
 },[profile,cursor,refresh]);
 async function reconnectProviders(){
  const active=controller.current,current=generation.current;if(!active||active.signal.aborted||busy||!providers?.enabled)return;
  setBusy(true);setProviderError('');setMessage('');
  try{
   const value:Providers=await request('/api/admin/metadata/providers/reconnect',{method:'POST',body:'{}'},active.signal);
   if(!active.signal.aborted&&current===generation.current){setProviders(value);setMessage(value.musicbrainz==='unavailable'||value.acoustid==='unavailable'?'Provider settings could not be reloaded. Correct the server configuration and reconnect again.':'Provider settings reloaded. Connection has not been checked.');}
  }catch{if(!active.signal.aborted&&current===generation.current)setProviderError('Provider settings could not be reloaded. Try reconnecting again.');}
  finally{if(!active.signal.aborted&&current===generation.current)setBusy(false);}
 }
 async function chooseSource(){
  const active=controller.current,current=generation.current;if(!active||busy)return;setBusy(true);setError('');
  try{const result:{items:SourceChoice[]}=await request('/api/admin/metadata/provider-sources',{},active.signal);if(!active.signal.aborted&&current===generation.current){setSources(result.items);setSelected(result.items[0]?.sourceId??'');}}
  catch(reason){if(!active.signal.aborted&&current===generation.current)setError((reason as Error).message);}finally{if(!active.signal.aborted&&current===generation.current)setBusy(false);}
 }
 async function lookup(method:'metadata'|'fingerprint',retry=false){
  const active=controller.current,current=generation.current;if(!active||active.signal.aborted||busy)return;
  const source=sources?.find(source=>source.sourceId===selected),input=retry?lastLookup?.input:source?{source:{mediaId:source.mediaId,sourceId:source.sourceId,contentHash:source.contentHash},method,requestId:crypto.randomUUID()}:undefined;
  if(!input)return;
  if(user&&!window.confirm((method==='fingerprint'?'AcoustID receives the fingerprint, duration and application key.':'MusicBrainz receives the title and artist.')+' MusicBrainz may receive candidate recording and release IDs to retrieve details. Start lookup?'))return;
  setBusy(true);setError('');setMessage('Looking up the selected song. Candidates require review.');
  try{
   let job:Job=await request('/api/admin/metadata/provider-lookups',{method:'POST',body:JSON.stringify(input)},active.signal);
   for(let polls=0;job.status==='pending'&&polls<100;polls++){
    if(!active.signal.aborted&&current===generation.current)setLastLookup({input,job});
    await new Promise<void>((resolve,reject)=>{const timer=setTimeout(done,1000);function done(){active!.signal.removeEventListener('abort',abort);resolve();}function abort(){clearTimeout(timer);reject(new DOMException('Request superseded','AbortError'));}active!.signal.addEventListener('abort',abort,{once:true});});
    job=await request(`/api/admin/metadata/provider-jobs/${job.jobId}`,{},active.signal);
   }
   if(!active.signal.aborted&&current===generation.current){if(job.status==='complete'){setCursor(undefined);setBack([]);setRefresh(value=>value+1);}setLastLookup({input,job});setMessage(job.status==='no-match'?'No matching recordings found. Your library is unchanged.':job.status==='complete'?'Lookup complete. Compare the suggestions below.':job.status==='pending'?'Lookup is still pending. Check its status before retrying.':'Provider work is unavailable. Reconnect credentials if needed, then explicitly retry.');}
  }catch(reason){if(!active.signal.aborted&&current===generation.current&&!(reason instanceof DOMException&&reason.name==='AbortError')){setLastLookup({input,job:{jobId:'',status:'unavailable',attempts:0}});setError((reason as Error).message);}}
  finally{if(!active.signal.aborted&&current===generation.current)setBusy(false);}
 }
 async function reviewYear(item:Candidate,decision:'confirm'|'withdraw'){
  const active=controller.current,current=generation.current;if(!active||active.signal.aborted||busy||!item.evidence)return;
  setBusy(true);setError('');setMessage('');
  try{await request(`/api/admin/metadata/candidates/${item.id}/recording-year-review`,{method:'POST',body:JSON.stringify({revision:item.evidence.yearRevision,decision})},active.signal);if(!active.signal.aborted&&current===generation.current){setMessage(decision==='confirm'?'Recording identity and release years confirmed. The title is unchanged.':'Recording year review withdrawn. The title is unchanged.');setRefresh(value=>value+1);}}
  catch(reason){if(!active.signal.aborted&&current===generation.current)setError((reason as Error).message);}finally{if(!active.signal.aborted&&current===generation.current)setBusy(false);}
 }
 async function decide(item:Candidate,status:'accepted'|'rejected'){
  const active=controller.current,current=generation.current;if(!active||active.signal.aborted||busy)return;
  setBusy(true);setError('');setMessage('');
  try{
   await request(`/api/admin/metadata/candidates/${item.id}/decision`,{method:'POST',body:JSON.stringify({revision:item.revision,status})},active.signal);
   if(!active.signal.aborted&&current===generation.current){setMessage(status==='accepted'?'Candidate accepted. The library is unchanged.':'Candidate rejected. The library is unchanged.');setRefresh(value=>value+1);}
  }catch(reason){if(!active.signal.aborted&&current===generation.current&&!(reason instanceof DOMException&&reason.name==='AbortError'))setError((reason as Error).message);}
  finally{if(!active.signal.aborted&&current===generation.current)setBusy(false);}
 }
 async function remove(item:Candidate){
  const active=controller.current,current=generation.current;if(!active||active.signal.aborted||busy)return;
  if(user&&!window.confirm('Remove review for '+item.currentTitle+' · '+item.provider+' · '+item.id+'? The effective title and existing selection are retained.'))return;
  setBusy(true);setError('');setMessage('');
  try{
   await request(`/api/admin/metadata/candidates/${item.id}`,{method:'DELETE',body:JSON.stringify({revision:item.revision})},active.signal);
   if(!active.signal.aborted&&current===generation.current){setDetail(null);setMessage('Reviewed record removed. The library is unchanged.');setRefresh(value=>value+1);}
  }catch(reason){if(!active.signal.aborted&&current===generation.current&&!(reason instanceof DOMException&&reason.name==='AbortError'))setError((reason as Error).message);}
  finally{if(!active.signal.aborted&&current===generation.current)setBusy(false);}
 }
 async function inspectTitle(item:Candidate){
  const active=controller.current,current=generation.current;if(!active||active.signal.aborted||busy)return;
  setBusy(true);setError('');setTitleView(null);
  try{
   const state:TitleState=await request('/api/admin/metadata/music-title/v1',{method:'POST',body:JSON.stringify({target:{kind:'music_track',mediaItemId:item.mediaId}})},active.signal);
   if(!/^[a-f0-9]{64}$/.test(state.revision)||!state.effective||!('tagged' in state)||!('approvedProvider' in state)||!('correction' in state)||typeof state.legacyProviderNeedsTransfer!=='boolean')throw Error('Title layers are unavailable. Refresh review before applying.');
   if(!active.signal.aborted&&current===generation.current)setTitleView({candidateId:item.id,memberGeneration:requestIdentityGeneration(),state});
  }catch(reason){if(!active.signal.aborted&&current===generation.current&&!(reason instanceof DOMException&&reason.name==='AbortError'))setError((reason as Error).message);}
  finally{if(!active.signal.aborted&&current===generation.current)setBusy(false);}
 }
 async function applyTitle(item:Candidate){
  const active=controller.current,current=generation.current;if(!active||active.signal.aborted||busy||!page?.applyAvailable||titleView?.candidateId!==item.id||titleView.state.legacyProviderNeedsTransfer)return;
  if(titleView.memberGeneration!==requestIdentityGeneration()){setTitleView(null);setError('Members session changed. Refresh review before applying.');return;}
  setBusy(true);setError('');setMessage('');
  try{
   const result:unknown=await request('/api/admin/metadata/music-title/v1/provider-application',{method:'POST',body:JSON.stringify({candidateId:item.id,candidateRevision:item.revision,titleRevision:titleView.state.revision})},active.signal);
   if(!result||typeof result!=='object'||!('receiptId' in result)||typeof result.receiptId!=='string'||!/^[a-f0-9-]{36}$/i.test(result.receiptId)||!('revision' in result)||typeof result.revision!=='string'||!/^[a-f0-9]{64}$/.test(result.revision))throw Error('Application result is uncertain. Refresh review before trying again.');
   if(!active.signal.aborted&&current===generation.current){setMessage(user?'Provider title selected. Human correction is preserved.':'Provider title selected. Human correction is preserved. Undo the provider title from the song editor.');setRefresh(value=>value+1);}
  }catch(reason){if(!active.signal.aborted&&current===generation.current&&!(reason instanceof DOMException&&reason.name==='AbortError')){setTitleView(null);setError((reason as Error).message);}}
  finally{if(!active.signal.aborted&&current===generation.current)setBusy(false);}
 }
 return <section><h2>Music metadata review</h2><p>Compare candidates with your current library. Accepting a candidate records your decision; it does not change your library.</p>
  <details open={!user} aria-label="Metadata provider settings"><summary>Look up one song</summary>
   {!providers&&!providerError&&<p role="status">Loading provider settings…</p>}
   {providerError&&<p role="alert">{providerError} <button disabled={busy} onClick={()=>setRefresh(value=>value+1)}>Refresh provider settings</button></p>}
   {providers&&<>{!providers.enabled?<p>Providers are disabled. Lookup and identification are unavailable.</p>:<>
    <p>MusicBrainz: {providerStateLabel(providers.musicbrainz)}. AcoustID: {providerStateLabel(providers.acoustid)}.</p>
    <p>{providers.lookupAvailable?'Lookup is available for one selected song. Each result requires review.':'Connection has not been checked. Lookup and identification are unavailable.'}</p>
    {can('metadata.reconnect')&&<button disabled={busy} onClick={()=>void reconnectProviders()}>Reload provider credentials</button>}
    <p>Reloading credentials reads the protected server settings. It does not contact a provider.</p>
   </>}<p>When lookup becomes available, MusicBrainz will receive the selected song title and artist. Optional AcoustID identification will receive a locally generated fingerprint, duration and application key. Audio, file paths, member details and listening history are never sent. Each lookup or identification requires an explicit choice.</p></>}
   {can('metadata.lookup')&&providers?.lookupAvailable&&<div aria-label="Single song provider lookup"><button disabled={busy} onClick={()=>void chooseSource()}>Choose song for lookup</button>
    {sources&&<>{sources.length?<><label>Song <select disabled={busy} value={selected} onChange={event=>setSelected(event.target.value)}>{sources.map(source=><option key={source.sourceId} value={source.sourceId}>{source.title} · {source.artist}</option>)}</select></label><button disabled={busy||!selected} onClick={()=>void lookup('metadata')}>Look up selected song</button><button disabled={busy||!selected||!providers.fingerprintAvailable} onClick={()=>void lookup('fingerprint')}>Identify selected song with fingerprint</button></>:<p>No verified songs are available for lookup.</p>}</>}
    {lastLookup?.job.status==='unavailable'&&<button disabled={busy} onClick={()=>void lookup(lastLookup.input.method,true)}>Retry this lookup</button>}
    {lastLookup&&<p>Lookup state: {lastLookup.job.status}. Attempts: {lastLookup.job.attempts}.</p>}
    {busy&&<p role="status">Provider review request in progress…</p>}
   </div>}
  </details>
  {page&&!page.applyAvailable&&<p>Applying accepted titles is unavailable. Verified source access and installed title layers are required.</p>}
  {error&&<p role="alert">{error} <button onClick={()=>setRefresh(value=>value+1)}>Refresh review</button></p>}{message&&<p role="status">{message}</p>}
  {!page&&!error&&<p role="status">Loading metadata candidates…</p>}
  {page&&<>{!page.items.length?<p>No metadata candidates to review.</p>:<ul className="catalog-cards">{page.items.filter(item=>!user||!detail||item.id===detail).map(item=><li key={item.id}>
   {user&&!detail?<><h3>{item.currentTitle}</h3><p>{item.title} · {item.artist} · {item.status==='pending'?'Needs review':item.status}</p><button id={'metadata-'+item.id} onClick={()=>setDetail(item.id)}>Compare {item.title}</button></>:<>
   {user&&<button onClick={()=>{setDetail(null);setTitleView(null);requestAnimationFrame(()=>document.getElementById('metadata-'+item.id)?.focus());}}>Back to candidates</button>}
   <h3 ref={heading} tabIndex={-1}>{item.title}</h3>{user&&<dl className="catalog-comparison"><dt>Current library title</dt><dd>{item.currentTitle}</dd><dt>Proposed title</dt><dd>{item.title}</dd><dt>Recording artist</dt><dd>{item.artist}</dd><dt>Album</dt><dd>{item.album||'Unreported'}</dd></dl>}<p>Provider candidate. Compare before accepting or applying.</p><p>{item.artist}{item.album?` · ${item.album}`:''}</p><p>Current library title: <strong>{item.currentTitle}</strong></p>
   <p>{item.provider==='musicbrainz'?'MusicBrainz':'Apple'} · <span>{item.status==='pending'?'Needs review':item.status==='accepted'?'Accepted':'Rejected'}</span></p>
   {item.provider==='musicbrainz'?<p>Recording ID: {item.recordingId}{item.releaseId?` · Release ID: ${item.releaseId}`:''}</p>:<p>Apple track ID: {item.trackId}</p>}
   {item.evidence&&<div aria-label="Recording evidence"><p>Retrieved: {item.evidence.retrievedAt}</p>{item.evidence.observed&&<p>Observed source tags: {item.evidence.observed.title??'Unavailable'} · {item.evidence.observed.artist??'Unavailable artist'}{item.evidence.observed.durationSeconds!=null?` · ${item.evidence.observed.durationSeconds} seconds`: ''}. Suggested duration: {item.durationMs!=null?`${item.durationMs/1000} seconds`:'Unknown'}.</p>}<p>Match evidence: {item.evidence.matchReasons.join(', ')}. These are suggestions, never certainty.</p>{item.evidence.identificationScore!=null&&<p>AcoustID identification score: {item.evidence.identificationScore}. This identifies a possible recording; it is not metadata certainty.</p>}<p>Uncertainty: {item.evidence.conflicts.join(', ')||'Identity and years still require explicit review.'}</p><p>Recording year review: {item.evidence.yearState} · Revision {item.evidence.yearRevision}</p>
    <ul>{item.evidence.releases.map(fact=><li key={`${fact.recordingId}:${fact.releaseId}`}>Recording {fact.recordingId} occurs on release {fact.releaseId}. Release year {fact.releaseYear}, precision {fact.datePrecision}. {fact.isCompilation?'Compilation container date excluded.':'Non-compilation release.'}</li>)}</ul>
    {user&&can('metadata.year')&&!validYearEvidence(item)&&<p>Confirmation needs verified facts for this recording with consistent release years and a non-compilation release.</p>}
    {can('metadata.year')&&<button disabled={busy||item.status!=='accepted'||!(user?validYearEvidence(item):item.evidence.releases.length)} onClick={()=>void reviewYear(item,'confirm')}>Confirm recording identity and release years for {item.title}</button>}
    {can('metadata.year')&&<button disabled={busy||item.evidence.yearState==='withdrawn'} onClick={()=>void reviewYear(item,'withdraw')}>Withdraw recording year review for {item.title}</button>}
   </div>}
   {can('metadata.decide')&&item.status==='pending' &&<div><button disabled={busy} onClick={()=>void decide(item,'accepted')}>Accept {item.title}</button>{' '}<button disabled={busy} onClick={()=>void decide(item,'rejected')}>Reject {item.title}</button></div>}
   {can('metadata.inspect')&&<button disabled={busy} onClick={()=>void inspectTitle(item)}>Review title layers for {item.title}</button>}
   {titleView?.candidateId===item.id&&<div aria-label="Title layers"><p>Source tags: {titleView.state.tagged?.value??`Unavailable (${titleView.state.sourceState})`}</p><p>Approved provider suggestion: {titleView.state.approvedProvider?.value??'None selected'}</p><p>Administrator correction: {titleView.state.correction?.value??'None'}</p><p>Effective title ({titleView.state.effective.source==='manual'?'administrator correction':titleView.state.effective.source==='provider'?'approved provider suggestion':titleView.state.effective.source==='tagged'?'source tags':'catalog title'}): {titleView.state.effective.value??'Not set'}</p>{titleView.state.approvedProvider&&<p>Selected receipt: {titleView.state.approvedProvider.receiptId}</p>}{titleView.state.legacyProviderNeedsTransfer&&<p>Older provider correction requires transfer. Applying is unavailable.</p>}</div>}
   {can('metadata.apply')&&item.status==='accepted'&&<button disabled={busy||!page.applyAvailable||titleView?.candidateId!==item.id||titleView.state.legacyProviderNeedsTransfer} onClick={()=>void applyTitle(item)}>Apply title {item.title}</button>}
   {can('metadata.remove')&&item.status!=='pending'&&<button disabled={busy} onClick={()=>void remove(item)}>Remove reviewed record for {item.title}</button>}
  </>}</li>)}</ul>}{!detail&&<nav aria-label="Metadata review pages"><button disabled={busy||!back.length} onClick={()=>{setCursor(back.at(-1));setBack(old=>old.slice(0,-1));}}>Previous</button>{' '}<button disabled={busy||!page.nextCursor} onClick={()=>{if(page.nextCursor){setBack(old=>[...old,cursor]);setCursor(page.nextCursor);}}}>Next</button></nav>}</>}
 </section>;
}
