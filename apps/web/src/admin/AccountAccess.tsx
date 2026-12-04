import { useEffect, useRef, useState } from 'react';
import { AdminRequestError, adminRequest } from './admin-api';
import { usePlayback } from '../music/PlaybackProvider';
interface Account { profileId: string; displayName: string; role: 'member' | 'admin'; grantStatus: 'granted' | 'revoked' | 'unknown' }
interface Audit { id: string; actorProfileId: string; action: string; targetType: string; targetId: string | null; createdAt: string }
function accountLabels(accounts:Account[]) {
  const rows=accounts.map(account=>{
    const name=account.displayName.trim()||'Unnamed profile';
    return {name,key:name.toLowerCase(),suffix:account.profileId.slice(-8),id:account.profileId};
  });
  const names=new Map<string,number>(),suffixes=new Map<string,Set<string>>(),collisions=new Set<string>();
  for(const row of rows){
    names.set(row.key,(names.get(row.key)??0)+1);
    const seen=suffixes.get(row.key)??new Set<string>();
    const collisionKey=JSON.stringify([row.key,row.suffix]);
    if(seen.has(row.suffix))collisions.add(collisionKey);
    seen.add(row.suffix);suffixes.set(row.key,seen);
  }
  return rows.map(row=>(names.get(row.key)??0)<2?row.name:
    collisions.has(JSON.stringify([row.key,row.suffix]))?row.name+' · ID '+row.id:row.name+' · ID ending '+row.suffix);
}
export function AccountAccess() {
  const profileId=usePlayback().memberAccess?.session?.profileId??'';
  const active=useRef<AbortController|null>(null);
  const [accounts,setAccounts] = useState<Account[] | null>(null), [audit,setAudit] = useState<Audit[]>([]);
  const [roles,setRoles] = useState<Record<string,Account['role']>>({});
  const [deleting,setDeleting] = useState<string | null>(null), [confirmation,setConfirmation] = useState('');
  const [error,setError] = useState(''), [busy,setBusy] = useState(false);
  function failed(reason:unknown){
    if(reason instanceof AdminRequestError&&([401,403].includes(reason.status)||reason.code==='PROFILE_CHANGED'))window.dispatchEvent(new CustomEvent('scoped-members-access-expired',{detail:{profileId,requestGeneration:reason.requestGeneration}}));
  }
  async function load(signal?: AbortSignal) {
    const headers={'X-Expected-Profile-Id':profileId};
    const [rows,events] = await Promise.all([adminRequest<Account[]>('/api/admin/accounts',{signal,headers}),adminRequest<Audit[]>('/api/admin/audit',{signal,headers})]);
    if (!signal?.aborted) {setAccounts(rows);setAudit(events);setRoles({});}
  }
  useEffect(()=>{
    if(!profileId)return;
    const controller=new AbortController();active.current=controller;
    setAccounts(null);setAudit([]);setRoles({});setError('');setBusy(false);
    void load(controller.signal).catch(reason=>{if (!controller.signal.aborted){failed(reason);setError('Account access unavailable. Check Members access and try again.');}});
    return ()=>controller.abort();
  },[profileId]);
  async function action(operation?: (signal:AbortSignal)=>Promise<unknown>) {
    const controller=active.current;if(!controller||controller.signal.aborted||!profileId)return;
    setBusy(true);setError('');
    try {await operation?.(controller.signal);if(controller.signal.aborted)return;setDeleting(null);setConfirmation('');await load(controller.signal);}
    catch(error) {if(!controller.signal.aborted){failed(error);setAccounts(null);setAudit([]);setError((error as Error).message);}} finally {if(!controller.signal.aborted)setBusy(false);}
  }
  const labels=accountLabels(accounts??[]);
  return <section aria-labelledby="account-access-title"><h2 id="account-access-title">Account access</h2>
    <p>Members manages sign-in and app grants. These controls change existing media profiles only. Revoked grants block access while retaining the profile. Unknown means the registry status could not be verified.</p>
    <button disabled={busy} onClick={()=>void action()}>Refresh accounts</button>
    {error && <p role="alert">{error}</p>}
    {!accounts && !error && <p role="status">Loading accounts…</p>}
    {accounts?.length===0 && <p>No media profiles yet. People appear here after signing in with a Members grant.</p>}
    <div className="admin-grid">{accounts?.map((account,index)=><article className="admin-card" key={account.profileId} aria-labelledby={'account-'+account.profileId}>
      <h3 id={'account-'+account.profileId}>{labels[index]}</h3>
      <details><summary>Technical details</summary><p className="profile-id">Profile ID: <code>{account.profileId}</code></p></details>
      <p>Current Members app grant: <strong>{account.grantStatus}</strong></p>
      <form className="admin-form" onSubmit={event=>{event.preventDefault();void action(signal=>adminRequest(`/api/admin/accounts/${account.profileId}/role`,{method:'PATCH',signal,headers:{'X-Expected-Profile-Id':profileId},body:JSON.stringify({role:roles[account.profileId] ?? account.role})}));}}>
        <label>App role<select aria-label={`App role for ${labels[index]}`} value={roles[account.profileId] ?? account.role} disabled={busy} onChange={event=>setRoles({...roles,[account.profileId]:event.target.value as Account['role']})}>
          <option value="member">Member</option><option value="admin">Admin</option>
        </select></label>
        <button disabled={busy || !roles[account.profileId] || roles[account.profileId] === account.role} aria-label={`Save role for ${labels[index]}`}>Save role</button>
      </form>
      <button className="danger" disabled={busy} aria-label={`Delete profile ${labels[index]}`} onClick={()=>{setDeleting(account.profileId);setConfirmation('');}}>Delete profile</button>
      {deleting === account.profileId && <form className="delete-confirmation" aria-label={"Confirm deletion for "+labels[index]} onSubmit={event=>{event.preventDefault();if (confirmation === account.profileId) void action(signal=>adminRequest(`/api/admin/accounts/${account.profileId}`,{method:'DELETE',signal,headers:{'X-Expected-Profile-Id':profileId},body:JSON.stringify({confirmationProfileId:confirmation})}));}}>
        <p>This permanently deletes personal preferences and listening state. Approved household media, moderation records and audit history are retained. Members access is managed separately. If the Members grant stays active, signing in can create a new member profile.</p>
        <p>Confirm deletion for <strong>{labels[index]}</strong> using this profile ID: <code>{account.profileId}</code>.</p>
        <label>Confirm profile ID<input value={confirmation} autoComplete="off" onChange={event=>setConfirmation(event.target.value)} /></label>
        <div className="admin-actions"><button className="danger" disabled={busy || confirmation !== account.profileId}>Permanently delete profile</button><button type="button" disabled={busy} onClick={()=>setDeleting(null)}>Cancel</button></div>
      </form>}
    </article>)}</div>
    <h2>Recent administrative activity</h2>
    {audit.length === 0 ? <p>No recent administrative events.</p> : <ol className="audit-list">{audit.map(event=><li key={event.id}><strong>{event.action}</strong> · <time dateTime={event.createdAt}>{new Date(event.createdAt).toLocaleString()}</time><br/>Actor profile: {event.actorProfileId}<br/>Target: {event.targetType} {event.targetId}</li>)}</ol>}
    <p className="admin-note">Shows the latest 100 administrative events. The last app administrator must be retained.</p>
  </section>;
}
