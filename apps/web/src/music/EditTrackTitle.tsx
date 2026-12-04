import {useEffect,useRef,useState,type FormEvent} from 'react';
import type {TrackSummary} from './music-api';
import {captureMemberRequestGeneration} from '../api/auth/request-generation';

export function EditTrackTitle({track,profileId,onClose,onSaved,musicTitleVersion}:{track:TrackSummary;profileId:string;musicTitleVersion?:1;onClose:()=>void;onSaved:(title:string|null,warning?:'restored'|'uncertain')=>void}){
 return <EditMetadataField target={{kind:'music_track',mediaItemId:track.id}} field="title" label="Song title" profileId={profileId} musicTitleVersion={musicTitleVersion} onClose={onClose} onSaved={onSaved} />;
}
type Target={kind:'music_track';mediaItemId:string}|{kind:'book';bookId:string}|{kind:'chapter';bookId:string;chapterId:string};
type MusicValue={source:'manual'|'provider'|'tagged'|'catalog';value:string|null};
type MusicLayers={tagged:{value:string}|null;approvedProvider:{value:string;receiptId:string;provider:'musicbrainz'|'apple'}|null;correction:{value:string}|null;sourceState:string;selectedReceipt:string|null};
type FieldInspection={memberGeneration?:number;music?:{effective:MusicValue;afterClear:MusicValue;legacyProviderNeedsTransfer:boolean;providerSelectionAvailable:boolean;layers?:MusicLayers};revision?:string;value:string|null;source:'manual'|'original';originalValue?:string|null;provenance?:{kind:'original'|'manual'|'provider'}};
type FieldProps={target:Target;field:'title'|'author';label:string;profileId:string;onClose:()=>void;onSaved:(value:string|null,warning?:'restored'|'uncertain')=>void};
type EditorMode={bookFieldVersion?:never;musicTitleVersion?:never;target:Target}
 |{musicTitleVersion?:1;bookFieldVersion?:never;target:Extract<Target,{kind:'music_track'}>}
 |{bookFieldVersion:1;musicTitleVersion?:never;target:Exclude<Target,{kind:'music_track'}>};
const musicSource={manual:'Administrator correction',provider:'Approved provider suggestion',tagged:'Source tags',catalog:'Catalog title'} as const;
function musicValue(value:unknown):value is MusicValue{
 if(!value||typeof value!=='object'||!('source' in value)||!('value' in value))return false;
 return (value.source==='manual'||value.source==='provider'||value.source==='tagged'||value.source==='catalog')&&
   (value.value===null||typeof value.value==='string'&&value.value.length<=2048);
}
function musicLayers(value:unknown):MusicLayers|undefined{
 if(!value||typeof value!=='object'||!('tagged' in value))return undefined;
 if(!('approvedProvider' in value)||!('correction' in value)||!('sourceState' in value)||!('selectedReceipt' in value))throw Error('Music title layers unavailable.');
 const {tagged,approvedProvider,correction,sourceState,selectedReceipt}=value;
 const readLayer=(layer:unknown):{value:string}|null=>{if(layer===null)return null;if(layer&&typeof layer==='object'&&'value' in layer&&typeof layer.value==='string')return {value:layer.value};throw Error('Music title layer unavailable.');};
 const taggedLayer=readLayer(tagged),correctionLayer=readLayer(correction);

 if(selectedReceipt!==null&&(typeof selectedReceipt!=='string'||!/^[a-f0-9-]{36}$/i.test(selectedReceipt)))throw Error('Music receipt unavailable.');
 if(sourceState!=='consistent'&&sourceState!=='conflicting'&&sourceState!=='missing'&&sourceState!=='incomplete')throw Error('Music source state unavailable.');
 if(approvedProvider!==null){
  if(!approvedProvider||typeof approvedProvider!=='object'||!('value' in approvedProvider)||typeof approvedProvider.value!=='string'||!('receiptId' in approvedProvider)||approvedProvider.receiptId!==selectedReceipt||typeof approvedProvider.receiptId!=='string'||!('provider' in approvedProvider)||(approvedProvider.provider!=='musicbrainz'&&approvedProvider.provider!=='apple'))throw Error('Music provider receipt unavailable.');
  return {tagged:taggedLayer,correction:correctionLayer,sourceState,selectedReceipt,approvedProvider:{value:approvedProvider.value,receiptId:approvedProvider.receiptId,provider:approvedProvider.provider}};
 }
 return {tagged:taggedLayer,correction:correctionLayer,sourceState,selectedReceipt,approvedProvider:null};
}
class MetadataRevisionConflict extends Error {
 constructor(message:string,readonly requiresReload:boolean){super(message);}
}
export function EditMetadataField({target,field,label,profileId,onClose,onSaved,bookFieldVersion,musicTitleVersion}:Omit<FieldProps,'target'>&EditorMode){
 const dialog=useRef<HTMLDialogElement>(null),controller=useRef<AbortController|null>(null);
 const [value,setValue]=useState(''),[inspection,setInspection]=useState<FieldInspection|null>(null),[busy,setBusy]=useState(true),[error,setError]=useState('');
 const [saving,setSaving]=useState(false),source=inspection?.source;
 const [reload,setReload]=useState(0),[canReload,setCanReload]=useState(false);
 const pending=useRef(false);
 const music=inspection?.music,blocked=music?.legacyProviderNeedsTransfer===true;
 const sourceLabel=music?musicSource[music.effective.source]:source==='manual'
  ?(inspection?.provenance?.kind==='provider'?'Approved provider suggestion':'Administrator correction')
  :`Source ${field}`;
 const originalValue=inspection?.originalValue;
 const request=async(method:'POST'|'PUT'|'DELETE',title?:string,requestSignal?:AbortSignal,withdraw=false)=>{
  const requestGeneration=captureMemberRequestGeneration();
  const musicV1=musicTitleVersion===1,versioned=bookFieldVersion===1||musicV1;
  if(versioned&&method!=='POST'&&!inspection?.revision)throw new MetadataRevisionConflict('Reload the metadata before trying again.',true);
  const legacy={target,field,...(method==='PUT'?{value:title}:{})};
  const body=versioned&&method!=='POST'?{target,field,revision:inspection?.revision,
   action:method==='PUT'?{kind:'set',value:title}:{kind:'clear'}}:legacy;
  const musicBody=method==='POST'?{target}:{target,revision:inspection?.revision,
   action:withdraw?{kind:'withdraw'}:method==='PUT'?{kind:'set-manual',value:title}:{kind:'clear-manual'}};
  const url=versioned?'/api/admin/metadata/'+(musicV1?'music-title':'book-field')+'/v1'+(method==='POST'?'':'/change'):'/api/admin/metadata';
  const signal=requestSignal??controller.current?.signal;
  const response=await fetch(url,{method:versioned?'POST':method,credentials:'same-origin',cache:'no-store',signal,headers:{'Content-Type':'application/json','X-Expected-Profile-Id':profileId},body:JSON.stringify(musicV1?musicBody:body)});
  if(signal?.aborted)throw new DOMException('Request superseded','AbortError');
  if(versioned&&captureMemberRequestGeneration()!==requestGeneration)
   throw new MetadataRevisionConflict('Members session changed. Close the editor and try again.',false);
  if(!response.ok){const data=await response.json().catch(()=>null) as {error?:string;code?:string}|null;
   if(signal?.aborted||versioned&&captureMemberRequestGeneration()!==requestGeneration)throw new DOMException('Request superseded','AbortError');
   if(response.status===401||response.status===403||(response.status===409&&data?.error==='Members session changed'))window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId,requestGeneration}}));
   if(versioned&&(response.status===404||response.status===405))
    throw new MetadataRevisionConflict((musicV1?'Music':'Audiobook')+' editor unavailable. Close it and refresh before trying again.',false);
   if(data?.code==='MUSIC_TITLE_RELOAD_REQUIRED'||musicV1&&response.status===409)
    throw new MetadataRevisionConflict(data?.error??'Music title changed. Reload before trying again.',musicV1&&data?.code!=='MUSIC_TITLE_RELOAD_REQUIRED'&&data?.error!=='Members session changed');
   if(data?.code==='STALE_REVISION'||data?.code==='BOOK_FIELD_RELOAD_REQUIRED')
    throw new MetadataRevisionConflict(data.error??'Metadata changed. Reload before trying again.',data.code==='STALE_REVISION');
   throw Error(data?.error||`Could not update the ${label.toLowerCase()}.`);}
  if(response.status===204)return null;
  if(!versioned)return response.json() as Promise<FieldInspection>;
  if(musicV1){
   const result=await response.json() as {revision?:unknown;effective?:unknown;afterClear?:unknown;legacyProviderNeedsTransfer?:unknown}|null;
   if(signal?.aborted||captureMemberRequestGeneration()!==requestGeneration)throw new MetadataRevisionConflict('Members session changed. Close the editor and try again.',false);
   if(!result||typeof result.revision!=='string'||!/^[a-f0-9]{64}$/.test(result.revision)||
    !musicValue(result.effective)||!musicValue(result.afterClear)||result.afterClear.source==='manual'||typeof result.legacyProviderNeedsTransfer!=='boolean')
    throw Error('Music title revision unavailable.');
   return {revision:result.revision,memberGeneration:requestGeneration,value:result.effective.value,source:result.effective.source==='manual'?'manual':'original',
    music:{effective:result.effective,afterClear:result.afterClear,legacyProviderNeedsTransfer:result.legacyProviderNeedsTransfer,providerSelectionAvailable:'providerSelectionAvailable' in result&&result.providerSelectionAvailable===true,layers:musicLayers(result)}} as FieldInspection;
  }
  const result=await response.json() as Partial<FieldInspection>|null;
  if(signal?.aborted||captureMemberRequestGeneration()!==requestGeneration)throw new DOMException('Request superseded','AbortError');
  if(!result||typeof result.revision!=='string'||!/^[a-f0-9]{64}$/.test(result.revision)||
    (result.value!==null&&typeof result.value!=='string')||
    (result.originalValue!==null&&typeof result.originalValue!=='string')||
    (result.provenance?.kind!=='manual'&&result.provenance?.kind!=='original'))throw Error('Metadata revision unavailable.');
  return {...result,source:result.provenance.kind,memberGeneration:requestGeneration} as FieldInspection;
 };
 useEffect(()=>{
  const node=dialog.current,active=new AbortController();controller.current=active;setInspection(null);setBusy(true);setCanReload(false);setError('');pending.current=false;setSaving(false);node?.showModal();
  void request('POST').then(result=>{if(!active.signal.aborted&&result){setValue(result.value??'');setInspection(result);setBusy(false);}}).catch(reason=>{if(!active.signal.aborted){setError((reason as Error).message);setBusy(false);}});
  return()=>{active.abort();if(node?.open)node.close();};
 },[profileId,JSON.stringify(target),field,bookFieldVersion,musicTitleVersion,reload]);
 async function change(method:'PUT'|'DELETE',event?:FormEvent,withdraw=false){
  event?.preventDefault();
  const active=controller.current;
  if(!active||active.signal.aborted||pending.current||!inspection||blocked||withdraw&&!music?.providerSelectionAvailable)return;
  if((musicTitleVersion===1||bookFieldVersion===1)&&inspection.memberGeneration!==captureMemberRequestGeneration()){setInspection(null);setCanReload(false);setError("Members session changed. Close the editor and try again.");return;}
  pending.current=true;setBusy(true);setSaving(true);setError('');
  const requestController=new AbortController();let timedOut=false;
  const cancelRequest=()=>requestController.abort();active.signal.addEventListener('abort',cancelRequest,{once:true});
  if(active.signal.aborted)cancelRequest();
  const timer=setTimeout(()=>{timedOut=true;requestController.abort();},15000),signal=requestController.signal;
  try{
   await request(method,value,signal,withdraw);let savedTitle:string|null=method==='PUT'?value:null;
   if(method==='DELETE'){
    try{savedTitle=(await request('POST',undefined,signal))?.value??null;}
    catch(reason){if(active.signal.aborted)throw reason;onSaved(null,'restored');onClose();return;}
   }
   if(!active.signal.aborted){onSaved(savedTitle);onClose();}
  }
  catch(reason){if(!active.signal.aborted){if(timedOut){onSaved(null,'uncertain');onClose();}else {
   if(reason instanceof MetadataRevisionConflict){setInspection(null);setCanReload(reason.requiresReload);}
   setError((reason as Error).message);
  }}}
  finally{clearTimeout(timer);active.signal.removeEventListener('abort',cancelRequest);if(!active.signal.aborted){pending.current=false;setBusy(false);setSaving(false);}}
 }
 return <dialog ref={dialog} aria-labelledby="edit-metadata-title" onCancel={event=>{event.preventDefault();if(!saving)onClose();}}><form onSubmit={event=>void change('PUT',event)}>
  <h2 id="edit-metadata-title">Edit {label.toLowerCase()}</h2><p>Original audio files are not changed. This correction is shared with the household.</p>
  {source&&<p>{sourceLabel}{inspection?.value===''?(source==='manual'?': Intentionally blank':': Blank'):inspection?.value===null?': Not set':''}</p>}
  {source==='manual'&&originalValue!==undefined&&<><p>Current source {field}: {originalValue===null?'Not set':originalValue===''?'Blank':originalValue}</p><p>Undo restores source {field}: {originalValue===null?'Not set':originalValue===''?'Blank':originalValue}</p></>}
  {music&&source==='manual'&&!blocked&&<p>Undo restores {musicSource[music.afterClear.source].toLowerCase()}: {music.afterClear.value===null?'Not set':music.afterClear.value===''?'Blank':music.afterClear.value}</p>}
  {music?.layers&&<div aria-label="Song title layers"><p>Source tags: {music.layers.tagged?.value??`Unavailable (${music.layers.sourceState})`}</p><p>Approved provider suggestion: {music.layers.approvedProvider?.value??(music.layers.selectedReceipt?'Selected receipt is unavailable for the current sources':'None selected')}</p><p>Administrator correction: {music.layers.correction?.value??'None'}</p>{music.layers.approvedProvider&&<p>Selected receipt: {music.layers.approvedProvider.receiptId} · {music.layers.approvedProvider.provider==='musicbrainz'?'MusicBrainz':'Apple'}</p>}{music.layers.selectedReceipt&&!blocked&&<p>{music.layers.correction?`Undo provider title keeps administrator correction: ${music.layers.correction.value}. Clearing the correction then reveals `:'Undo provider title reveals '}{music.layers.tagged?`source tags: ${music.layers.tagged.value}`:'the current catalog title'}</p>}{music.layers.selectedReceipt&&!music.providerSelectionAvailable&&<p>Provider title Undo is unavailable until verified source access is ready.</p>}</div>}
  {blocked&&<p role="status">This title uses an older provider correction. Editing is unavailable until it is transferred.</p>}
  {error&&<p role="alert">{error}</p>}
  {canReload&&<button type="button" onClick={()=>setReload(version=>version+1)}>Reload metadata</button>}
  <label>{label}<input value={value} maxLength={1024} onChange={event=>setValue(event.target.value)} required={field==='title'} disabled={busy||!source||blocked} /></label>
  <div><button type="submit" disabled={busy||!source||blocked||(field==='title'&&!value.trim())}>Save {field}</button>{source==='manual'&&<button type="button" disabled={busy||blocked} onClick={()=>void change('DELETE')}>{music?'Undo title correction':`Restore source ${field}`}</button>}{music?.layers?.selectedReceipt&&!blocked&&<button type="button" disabled={busy||!music.providerSelectionAvailable} onClick={()=>void change('DELETE',undefined,true)}>Undo provider title</button>}<button type="button" disabled={saving} onClick={onClose}>Cancel</button></div>
 </form></dialog>;
}
