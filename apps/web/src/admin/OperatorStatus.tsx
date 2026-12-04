import {useEffect,useState} from 'react';
import {Link} from 'react-router-dom';
import {usePlayback} from '../music/PlaybackProvider';
import {AdminRequestError,adminRequest} from './admin-api';

type Freshness={state:'fresh'|'stale'|'unknown';verifiedAt:string|null};
const socketLabel={'not-configured':'Not configured',reachable:'Reachable',unavailable:'Unavailable',unknown:'Not verified'};
const mountLabel={attested:'Attested','verification-failed':'Verification failed','not-configured':'Not configured',unknown:'Not verified'};
const cacheLabel={configured:'Configured','not-configured':'Not configured',unknown:'Not verified'};
const storageLabel={'room-for-one':'Room for one maximum-size snapshot','low-headroom':'Low headroom','not-configured':'Not configured',unknown:'Not verified'};
const membersLabel={'fresh-window':'Within freshness window','elapsed-window':'Freshness window elapsed',unknown:'Not observed'};
type OperatorStatus={membersSnapshot?:keyof typeof membersLabel;snapshotStorage?:keyof typeof storageLabel;libraryMounts?:keyof typeof mountLabel;metadataCache?:keyof typeof cacheLabel;chapterWorkerSocket?:keyof typeof socketLabel;database:'reachable'|'unavailable'|'unknown';databaseBackup:Freshness;isolatedRestore:Freshness};
const label={fresh:'Current',stale:'Overdue',unknown:'Not verified'};

function Evidence({value}:{value:Freshness}){
 const date=value.verifiedAt?new Date(value.verifiedAt):null;
 return <>{label[value.state]??'Not verified'}{date&&Number.isFinite(date.getTime())&&<> · <time dateTime={date.toISOString()}>{date.toLocaleString()}</time></>}</>;
}

function StatusPanel({profileId}:{profileId:string}){
 const [attempt,setAttempt]=useState(0),[status,setStatus]=useState<OperatorStatus|null>(null),[message,setMessage]=useState('');
 useEffect(()=>{
  const abort=new AbortController();
  setStatus(null);setMessage('');
  void adminRequest<OperatorStatus>('/api/admin/operator-status',{signal:abort.signal,headers:{'X-Expected-Profile-Id':profileId}}).then(value=>{
   if(!abort.signal.aborted)setStatus(value);
  }).catch(error=>{
   if(abort.signal.aborted)return;
   if(error instanceof AdminRequestError&&([401,403].includes(error.status)||error.code==='PROFILE_CHANGED')){
    setMessage('Administrator access is unavailable. Reopen Members to verify access.');
    window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId,requestGeneration:error.requestGeneration}}));
   }else setMessage('Service status could not be checked. Try again.');
  });
  return()=>abort.abort();
 },[profileId,attempt]);
 const checking=!status&&!message;
 function refresh(){
  if(checking)return;
  setStatus(null);setMessage('');
  setAttempt(value=>value+1);
 }
 return <section aria-labelledby="operator-status-title">
  <h2 id="operator-status-title">Service status</h2>
  <p>Read-only health check. A backup receipt does not prove the backup can be restored. The offline chapter worker connection does not prove it can render media.</p>
  <button type="button" onClick={refresh} aria-disabled={checking}>Refresh service status</button>
  <div role="status">{message||(checking?'Checking service status…':null)}
  {status&&<dl>
   <dt>Last validated Members snapshots</dt><dd>{membersLabel[status.membersSnapshot??'unknown']}</dd>
   <dt>Database</dt><dd>{status.database==='reachable'?'Reachable':status.database==='unavailable'?'Unavailable':'Not verified'}</dd>
   <dt>Offline chapter worker connection</dt><dd>{socketLabel[status.chapterWorkerSocket??'unknown']}</dd>
   <dt>Library mount identities</dt><dd>{mountLabel[status.libraryMounts??'unknown']}</dd>
   <dt>Persistent metadata cache configuration</dt><dd>{cacheLabel[status.metadataCache??'unknown']}</dd>
   <dt>Verified snapshot scratch space</dt><dd>{storageLabel[status.snapshotStorage??'unknown']}</dd>
   <dt>Database backup</dt><dd><Evidence value={status.databaseBackup}/></dd>
   <dt>Isolated restore drill</dt><dd><Evidence value={status.isolatedRestore}/></dd>
  </dl>}</div>
  <p>Members freshness reflects the last validated registry and session-fence pair. It does not check the sign-in provider or guarantee current access.</p>
  <p>Mount identity does not verify media contents. Cache configuration does not verify reads, writes, or hits. Snapshot scratch space does not verify that a file can be written.</p>
  <p><Link to="/admin/library">View library scan status</Link></p>
 </section>;
}

export function OperatorStatusPage(){
 const {memberAccess}=usePlayback(),profile=memberAccess?.session?.profileId;
 return profile?<StatusPanel key={profile} profileId={profile}/>:null;
}
