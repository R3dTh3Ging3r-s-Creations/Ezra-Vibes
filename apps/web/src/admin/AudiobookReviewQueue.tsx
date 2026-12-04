import {canAdminOperation,type Principal} from '../app/local-account-api';
import {displayLibrary} from './library-label';
import {useEffect,useRef,useState} from 'react';
import {Link} from 'react-router-dom';
import {AdminRequestError,adminRequest} from './admin-api';
import {usePlayback} from '../music/PlaybackProvider';
import {AudiobookGroupingPreview,useAudiobookGroupingPreview} from './AudiobookGroupingPreview';
import {OversizedGroupingOperator} from './OversizedGroupingOperator';
import {AudiobookAssignment,type ReviewSource} from './AudiobookAssignment';

interface ReviewSummary {id:string;reason:string;createdAt:string;rootId:string}
interface ReviewDetail extends ReviewSummary {revision:string;canAssign:boolean;assignmentUnavailableReason:string|null;sourceCount:number;sourcesTruncated:boolean;sourceMatchingPartial:boolean;sources:ReviewSource[];sourceOffset?:number;nextSourceOffset?:number|null;canPreviewGrouping?:boolean;oversizedOperatorAvailable?:boolean;manualChapterOrder?:boolean;savedOrderBook?:{id:string;title:string}}
interface ReviewPage {items:ReviewSummary[];nextCursor:string|null}

const reasons:Record<string,string>={
 ambiguous_work:'These files may belong to different books.',
 ambiguous_order:'The chapter order needs review.',
 ambiguous_disc:'The disc numbers conflict or are unclear.',
 ambiguous_parts:'The book parts could not be grouped confidently.',
 ambiguous_duplicate_positions:'Identical files appear in different chapter positions.',
 embedded_chapters:'The embedded chapter markers need review.',
 conflicting_metadata:'The files have conflicting book information.',
 shared_content:'The same audio appears in more than one book or location.',
 multiple_work_ids:'This folder contains more than one book identity.',
 large_folder:'This folder contains too many files to group automatically.',
};
const describe=(reason:string)=>reasons[reason]??'This audiobook grouping needs review.';
const displayDate=(value:string)=>{const date=new Date(value);return Number.isNaN(date.valueOf())?'Unknown date':date.toLocaleDateString();};

/** The admin route and server both enforce access. */
export function AudiobookReviewQueue(){
 const profileId=usePlayback().memberAccess?.session?.profileId;
 return <ProfileAudiobookReviewQueue key={profileId??''} profileId={profileId}/>;
}
export function ProfileAudiobookReviewQueue({profileId,user}:{profileId?:string;user?:Principal}){
 const initiator=useRef<HTMLButtonElement|null>(null);
 const grouping=useAudiobookGroupingPreview(profileId,Boolean(user));
 const [savingGrouping,setSavingGrouping]=useState(false);
 const [page,setPage]=useState<ReviewPage|null>(null),[cursor,setCursor]=useState<string|null>(null),[history,setHistory]=useState<(string|null)[]>([]);
 const [selected,setSelected]=useState<string|null>(null),[detail,setDetail]=useState<ReviewDetail|null>(null);
 const [error,setError]=useState(''),[refresh,setRefresh]=useState(0);
 const [preview,setPreview]=useState<{offset:number;revision:string}|null>(null),[detailError,setDetailError]=useState('');
 const [detailVersion,setDetailVersion]=useState(0),[success,setSuccess]=useState('');

 useEffect(()=>{
  const controller=new AbortController();setPage(null);setSelected(null);setDetail(null);setPreview(null);setError('');grouping.clear();
  const query=new URLSearchParams({limit:'10'});if(cursor)query.set('cursor',cursor);
  void adminRequest<ReviewPage>(`/api/admin/audiobooks/reviews?${query}`,{signal:controller.signal})
   .then(result=>{if(!controller.signal.aborted)setPage(result);})
   .catch(error=>{if(!controller.signal.aborted){setPage(null);setSelected(null);setDetail(null);setError((error as Error).message);}});
  return ()=>controller.abort();
 },[cursor,refresh]);
 useEffect(()=>{
  setDetail(null);setDetailError('');if(!selected)return;
  const controller=new AbortController();
  const query=preview?'?'+new URLSearchParams({sourceOffset:String(preview.offset),revision:preview.revision}):'';
  void adminRequest<ReviewDetail>(`/api/admin/audiobooks/reviews/${encodeURIComponent(selected)}${query}`,{signal:controller.signal})
   .then(result=>{if(!controller.signal.aborted)setDetail(user?{...result,canAssign:result.canAssign&&canAdminOperation(user,'grouping.assign'),canPreviewGrouping:result.canPreviewGrouping&&canAdminOperation(user,'grouping.preview'),oversizedOperatorAvailable:false}:result);})
   .catch(error=>{
    if(controller.signal.aborted)return;
    setDetail(null);
    if(error instanceof AdminRequestError&&(error.status===401||error.status===403||error.code==='PROFILE_CHANGED')){setSelected(null);setPage(null);setError(error.message);return;}
    grouping.clear();
    setDetailError(error instanceof AdminRequestError&&error.code==='STALE_REVIEW'?'The source evidence changed. Reload the preview to start from the first page.':(error as Error).message);
   });
  return ()=>controller.abort();
 },[selected,detailVersion,preview]);
 function next(){if(!page?.nextCursor)return;setHistory(old=>[...old,cursor]);setCursor(page.nextCursor);}
 function previous(){if(!history.length)return;setCursor(history[history.length-1]!);setHistory(old=>old.slice(0,-1));}
 function denyAccess(){setSavingGrouping(false);grouping.clear();setPage(null);setDetail(null);setSelected(null);setError(user?'Your Vibes administrator session is unavailable.':'Administrator access is unavailable. Reopen Members to verify access.');}
 function refreshEvidence(){
  grouping.clear();setPreview(null);setDetailVersion(value=>value+1);
 }
 const draft=grouping.draft;
 const sourcePreviewLimit=1_000;
 const previewLimitLabel=sourcePreviewLimit.toLocaleString('en-US');
 const exceedsPreviewLimit=detail&&!detail.sourceMatchingPartial&&!detail.canPreviewGrouping&&detail.sourcesTruncated&&detail.sourceCount>sourcePreviewLimit;
 const confirmation=detail?.canPreviewGrouping&&draft?.id===detail.id&&draft.revision===detail.revision&&draft.selectionDigest
  ?{digest:draft.selectionDigest,sourceIds:Object.keys(draft.selected),labels:draft.selected,chapters:draft.chapters,requiredBook:draft.requiredBook,orderMode:draft.orderMode}:null;
 function reload(){setSelected(null);setDetail(null);setRefresh(value=>value+1);}
 return <section aria-labelledby="audiobook-review-title">
  <h2 id="audiobook-review-title">Audiobook grouping review</h2>
  <p>These issues were held for review because the app could not safely group or order the audio. Some issues need a separate resolution workflow.</p>
  <button disabled={savingGrouping} onClick={reload}>Refresh reviews</button>
  {error&&<p role="alert">{error}</p>}
  {success&&<p role="status">{success}</p>}
  {!page&&!error&&<p role="status">Loading reviews…</p>}
  {page?.items.length===0&&<p>No audiobook grouping issues to review.</p>}
  {page&&<>
   <div className={user?'library-split':''} data-detail={Boolean(selected)}>
   {user&&<div className="library-list">{page.items.map(item=><button key={item.id} aria-expanded={selected===item.id} onClick={event=>{initiator.current=event.currentTarget;grouping.clear();setPreview(null);setSelected(item.id);}}>
     <strong>{describe(item.reason)}</strong><small>{displayLibrary(item.rootId)} · {item.id.slice(0,8)}</small></button>)}</div>}
   <div className="admin-grid">{page.items.filter(item=>!user||selected===item.id).map(item=><article className="admin-card" key={item.id} style={{minWidth:0,overflowWrap:'anywhere'}}>
    <h3>{describe(item.reason)}</h3><p>Library: {displayLibrary(item.rootId)} · Added {displayDate(item.createdAt)}{user&&<> · {item.id.slice(0,8)}</>}</p>
    {user?<button disabled={savingGrouping} onClick={()=>{setSelected(null);grouping.clear();requestAnimationFrame(()=>initiator.current?.focus());}}>Back to reviews</button>:<button disabled={savingGrouping} aria-expanded={selected===item.id} onClick={()=>{grouping.clear();setPreview(null);setSelected(selected===item.id?null:item.id);}}>{selected===item.id?'Hide details':'View details'}</button>}
    {selected===item.id&&<div>
     {detailError&&<><p role="alert">{detailError}</p><button onClick={()=>{grouping.clear();setPreview(null);setDetailVersion(value=>value+1);}}>Reload source preview</button></>}
     {!detail&&!detailError&&<p role="status">Loading details…</p>}
     {detail&&<>
      <p>{detail.sourceCount} matching sources{detail.sourceMatchingPartial?' (at least)':''}.</p>
      {detail.reason==='ambiguous_order'&&<div>
       <p>The saved chapter order was kept.</p>
       <p>Check the missing files and chapter numbers before rescanning. This review does not move existing chapters.</p>
       {detail.savedOrderBook&&<p><Link to={'/audiobooks/'+detail.savedOrderBook.id}>Open {detail.savedOrderBook.title}</Link></p>}
      </div>}
      {detail.oversizedOperatorAvailable===true&&profileId?<OversizedGroupingOperator key={profileId+':'+detail.id} reviewId={detail.id} profileId={profileId} onClosed={()=>{setSuccess('Large grouping review closed.');reload();}} onCheckQueue={()=>{setSuccess('Check whether the large grouping review is still listed.');reload();}} onAccessDenied={denyAccess} onBusy={setSavingGrouping}/>:<>
      {detail.sourcesTruncated&&<p>{detail.sourceMatchingPartial?'Some matching sources are not shown.':detail.canPreviewGrouping?'Preview selected files to check their chapter order.':exceedsPreviewLimit?'This review exceeds the '+previewLimitLabel+'-source preview limit. No files can be assigned from this review.':'Preview only. Assigning is unavailable for this source set.'}</p>}
      {detail.sourcesTruncated&&!detail.sourceMatchingPartial&&<p>Showing sources {(detail.sourceOffset??0)+1} to {(detail.sourceOffset??0)+detail.sources.length}. Up to {previewLimitLabel} sources are available for preview.</p>}
      {detail.sourceMatchingPartial&&<p>Some matches could not be identified from the stored grouping information.</p>}
      {detail.sources.length===0&&<p>No matching sources were found.</p>}
      <AudiobookAssignment localUser={user} key={`${detail.id}:${detail.revision}`} review={detail} displaySourcesOnly={detail.canPreviewGrouping} onRefresh={()=>setDetailVersion(value=>value+1)} onComplete={message=>{setSuccess(message);reload();}} onAccessDenied={denyAccess} />
      {detail.canPreviewGrouping&&<AudiobookGroupingPreview review={detail} controls={grouping} onAccessDenied={denyAccess} onReload={refreshEvidence} locked={savingGrouping}/>}
      {confirmation&&(!user||canAdminOperation(user,'grouping.assign'))&&<AudiobookAssignment localUser={user} key={confirmation.digest} review={detail} confirmation={confirmation}
       onSaving={setSavingGrouping} onRefresh={refreshEvidence} onAccessDenied={denyAccess}
       onPartial={message=>{setSuccess(message);refreshEvidence();}}
       onComplete={message=>{setSuccess(message);reload();}}/>}
      {((detail.sourceOffset??0)>0||detail.nextSourceOffset!=null)&&<nav className="admin-actions" aria-label="Review source pages">
       <button disabled={savingGrouping||!detail.sourceOffset} onClick={()=>setPreview(detail.sourceOffset!>25?{offset:detail.sourceOffset!-25,revision:detail.revision}:null)}>Previous sources</button>
       <button disabled={savingGrouping||detail.nextSourceOffset==null} onClick={()=>setPreview({offset:detail.nextSourceOffset!,revision:detail.revision})}>Next sources</button>
      </nav>}
      </>}
     </>}
    </div>}
   </article>)}</div></div>
   <div className="admin-actions"><button disabled={savingGrouping||!history.length} onClick={previous}>Previous page</button><button disabled={savingGrouping||!page.nextCursor} onClick={next}>Next page</button></div>
  </>}
 </section>;
}
