import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { AccountError, accountRequest, canAdminOperation, type Principal } from '../app/local-account-api';
import { PasswordField } from '../app/PasswordField';
import { ownerScope } from './owner-observation';
import { GuestAccess } from './GuestAccess';
import { WelcomeEmail, sendWelcomeEmail } from './WelcomeEmail';
import './owner-tools.css';

type Row = { id: string; username: string; email: string | null; role: string; enabled: boolean; revision: number };
type View = 'list' | 'create' | 'manage' | 'reset' | 'status' | 'delete';
type Operation = {id: string; action: 'create' | 'reset' | 'enable' | 'disable' | 'delete'; target: string};
type Directory = {q: string; filter: string; after: string};
const initialDirectory: Directory = {q:'', filter:'all', after:''};
let lastDirectory: {scope:string; value:Directory; focusId?:string} | undefined;

function pendingOperation(key: string):Operation|null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) || 'null');
    return value && typeof value.id === 'string' && typeof value.target === 'string'
      && ['create','reset','disable','enable','delete'].includes(value.action) ? value : null;
  } catch { return null; }
}

export default function LocalAccounts({user}: {user:Principal}) {
  const scope = ownerScope(user), receiptKey = 'vibes-pending-edit:' + scope;
  const location = useLocation(), navigate = useNavigate();
  const nav = location.state?.accounts?.scope === scope ? location.state.accounts : null;
  const view: View = nav?.view || 'list';
  const [directory, setDirectory] = useState<Directory>(() => lastDirectory?.scope === scope ? lastDirectory.value : initialDirectory);
  const [rows, setRows] = useState<Row[]>([]), [next, setNext] = useState<string | null>(null);
  const [reading, setReading] = useState(true), [readError, setReadError] = useState(''), [tick, refresh] = useState(0);
  const [message, notice] = useState(''), [problem, setProblem] = useState('');
  const [pending, setPending] = useState(() => pendingOperation(receiptKey));
  const [busy, setBusy] = useState(false), [reauth, confirm] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [missingReceipt, setMissingReceipt] = useState(false);
  const [email, setEmail] = useState(''), [sendWelcome, setSendWelcome] = useState(false);
  const [username, setUsername] = useState(''), [password, setPassword] = useState(''), [current, setCurrent] = useState('');
  const [selected, select] = useState<Row|null>(null);
  const row = nav?.id ? rows.find(r => r.id === nav.id) || (selected?.id === nav.id ? selected : null) : null;
  const lastFocus = useRef(lastDirectory?.scope === scope ? lastDirectory.focusId : undefined);
  const restoreFocus = useRef(location.state?.returnFromActivity === true);
  const focusAfter = useRef<{id: string; neighbor?:string; created?:Row} | null>(null);
  const title = useRef<HTMLHeadingElement>(null), problemEl = useRef<HTMLParagraphElement>(null);
  const saving = useRef(false), mounted = useRef(false);
  const directoryFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (view !== 'list' || reading || !directoryFocus.current) return;
    const element = document.getElementById(directoryFocus.current) || document.getElementById('account-results');
    directoryFocus.current = null;
    element?.focus();
  }, [view, rows, reading, location.key]);
  const can = (action:string) => canAdminOperation(user, 'accounts.' + action);

  function visit(view:View, targetId?:string, replace=false) {
    navigate('/admin/accounts', {replace, state:{accounts:{scope, view, id:targetId}}});
  }
  useEffect(() => {
    mounted.current = true;
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith('vibes-pending-edit:') && key !== receiptKey) sessionStorage.removeItem(key);
    }
    return () => {mounted.current = false;};
  }, [receiptKey]);
  useEffect(() => {
    setPassword(''); setCurrent(''); setConfirmation(''); confirm(false); setProblem('');
    if (view !== 'list') title.current?.focus();
  }, [location.key, view]);
  useEffect(() => {
    lastDirectory = {scope, value:directory, focusId:lastFocus.current};
    const query = new URLSearchParams({q:directory.q,state:directory.filter,after:directory.after});
    let active = true;
    setReading(true); setReadError('');
    accountRequest<{accounts:Row[]; after:string|null}>('/api/admin/accounts?' + query).then(result => {
      if (!active) return;
      setRows(result.accounts); setNext(result.after);
      const focus = focusAfter.current;
      focusAfter.current = null;
      if (restoreFocus.current) {
        restoreFocus.current = false;
        directoryFocus.current = lastFocus.current || 'account-results';
      }
      if (focus) {
        const match = result.accounts.find(r => r.id === focus.id);
        if (!match && focus.created) {
          select(focus.created);
          visit('manage', focus.created.id, true);
        } else {
          directoryFocus.current = 'manage-' + (match?.id || focus.neighbor);
        }
      }
    }).catch(error => {
      if (!active) return;
      setRows([]);setNext(null);setReadError(error.message);
      if (error instanceof AccountError && error.status === 401) window.dispatchEvent(new Event('vibes-session-check'));
    }).finally(() => { if (active) setReading(false); });
    return () => {active=false;};
  }, [scope, directory, tick]);

  function open(mode:View, account:Row|null=null) {
    select(account);
    if (mode==='create') { setUsername(''); setEmail(''); setSendWelcome(false); }
    notice(''); visit(mode,account?.id);
  }
  function back() {
    const trigger = row && rows.some(r=>r.id===row.id) ? 'manage-'+row.id : 'add-account';
    directoryFocus.current = trigger;
    visit('list',undefined,true);
  }
  async function reconcile() {
    if (!pending || saving.current) return;
    saving.current=true;setBusy(true);setProblem('');
    try {
      const receipt = await accountRequest<{target:string;action:string}>('/api/admin/account-operations/'+pending.id);
      if (receipt.target !== pending.target || receipt.action !== pending.action) throw Error('The receipt does not match this change.');
      sessionStorage.removeItem(receiptKey);
      if (!mounted.current) return;
      setPending(null);visit('list',undefined,true);
      notice(pending.action === 'delete' ? 'Listener account and personal listening data deleted.' : 'The original change was saved.');refresh(n=>n+1);
    } catch(error) {
      if (mounted.current) setMissingReceipt(error instanceof AccountError && error.status === 404);
      if (mounted.current) setProblem(error instanceof AccountError && error.status === 404 ? 'No receipt yet. The change is still unconfirmed.' : 'Could not confirm the original change. Try checking again.');
    } finally {saving.current=false;if (mounted.current) setBusy(false);}
  }
  async function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving.current || pending) return;
    const data = new FormData(event.currentTarget);
    const submittedUsername = String(data.get('username') || username);
    const submittedEmail = String(data.get('email') || email).trim();
    const action = view === 'status' ? (row?.enabled ? 'disable' : 'enable') : view;
    if (action === 'list' || action === 'manage') return;
    if (action === 'delete' && (row?.role !== 'member' || row.id === user.profileId || (!reauth && confirmation !== row.username))) return;
    if (!can(action) || (!row && view !== 'create')) return;
    saving.current=true;setBusy(true);notice('');setProblem('');
    let intent: Operation|undefined;
    try {
      if (reauth) {
        await accountRequest('/api/auth/reauth','POST',{currentPassword:data.get('current')});
        if (mounted.current) {setCurrent('');confirm(false);notice('Password confirmed. Review and submit the action.');}
        return;
      }
      intent = {id:crypto.randomUUID(), action, target:row?.id || crypto.randomUUID()};
      sessionStorage.setItem(receiptKey,JSON.stringify(intent));
      const revision = row?.revision, operationId = intent.id;
      const path = '/api/admin/accounts/'+intent.target;
      type Receipt = {profile_id:string;revision:number};
      let result: Receipt;
      if (view === 'delete') {
        result = await accountRequest<Receipt>(path, 'DELETE', {revision,operationId,confirmUsername:confirmation});
      } else result = view === 'create'
        ? await accountRequest<Receipt>('/api/admin/accounts','POST',{username:submittedUsername,email:submittedEmail,password:data.get('password'),targetId:intent.target,operationId})
        : await accountRequest<Receipt>(path+(view==='reset'?'/reset-password':'/status'),view==='reset'?'POST':'PATCH',{
            revision,operationId,...(view==='reset'?{password:data.get('password')}:{enabled:action==='enable'}),
          });
      if (result.profile_id !== intent.target || !Number.isSafeInteger(result.revision)) throw Error('Receipt incomplete');
      sessionStorage.removeItem(receiptKey);
      if (!mounted.current) return;
      const index = rows.findIndex(r=>r.id===intent!.target);
      focusAfter.current = {id:intent.target, neighbor:rows[index+1]?.id || rows[index-1]?.id,
        ...(view==='create'?{created:{id:intent.target,username:submittedUsername,email:submittedEmail,enabled:true,role:'member',revision:result.revision}}:{})};
      let createMessage = 'Account created. ' + submittedUsername;
      if (view === 'create' && sendWelcome && can('welcome-email')) {
        try {
          await sendWelcomeEmail(intent.target, result.revision, String(data.get('password') ?? ''));
          createMessage += '. Welcome email sent to ' + submittedEmail + '.';
        } catch (error) {
          createMessage += '. Welcome email delivery was not confirmed. Open Manage to send it again.';
          if (error instanceof AccountError && error.status < 500) {
            createMessage = 'Account created. ' + submittedUsername + '. ' + error.message + ' Open Manage to send the welcome email.';
          }
        }
        if (!mounted.current) return;
      }
      if (action==='delete') select(null);
      notice(action==='delete'? 'Listener account and personal listening data deleted.' : view==='create'? createMessage : view==='reset'? 'Password set. Previous sessions have ended.' : action==='disable'? 'Account disabled.' : 'Account enabled.');
      visit('list',undefined,true);refresh(n=>n+1);
    } catch(error) {
      const known = error instanceof AccountError && error.status < 500;
      if (known && intent) sessionStorage.removeItem(receiptKey);
      if (!mounted.current) return;
      if (error instanceof AccountError && error.code === 'REAUTH_REQUIRED') {
        confirm(true);notice('Confirm your current password to continue.');
      } else if (intent && !known) {
        setMissingReceipt(false);setPending(intent);setProblem('The response was interrupted. Check the original change before continuing.');
      } else if (error instanceof AccountError && error.status===409 && view!=='create') {
        visit('list',undefined,true);notice(error.code==='PROTECTED_ACCOUNT'?error.message:'This account changed. Review its current details before trying again.');refresh(n=>n+1);
      } else {
        setProblem(error instanceof Error?error.message:'The change could not be completed.');
        if (error instanceof AccountError && error.status===401) window.dispatchEvent(new Event('vibes-session-check'));
      }
      requestAnimationFrame(()=>problemEl.current?.focus());
    } finally {
      saving.current=false;
      if (mounted.current) {setBusy(false);setCurrent('');setPassword('');}
    }
  }
  const creating = view==='create', deleting = view==='delete';
  const formAction = creating ? 'create' : deleting ? 'delete' : view==='reset' ? 'reset' : row?.enabled ? 'disable' : 'enable';
  const heading = view==='list'?'Accounts':creating?'Add account':deleting?'Permanently delete listener':view==='reset'?'Set new password':row?.username || 'Manage listener';
  return <section className="owner-workspace" aria-labelledby="accounts-title"
    onFocusCapture={event=>{
      if(view==='list' && event.target.id && event.target.matches('input,button,select,a')) {
        lastFocus.current=event.target.id;
        lastDirectory={scope,value:directory,focusId:event.target.id};
      }
    }} onKeyDown={event=>{
      if(event.key==='Escape' && view!=='list' && !busy) {event.preventDefault();back();}
    }}>
    {view!=='list' && <button className="owner-back" disabled={busy} onClick={back}>Back to accounts</button>}
    <header className="owner-heading"><div><h1 tabIndex={-1} ref={title} id="accounts-title">{heading}</h1>
      {view==='list' && <p>Manage listener sign-in and access to Vibes.</p>}</div>
      {view==='list' && can('create') && <button className="owner-primary" id="add-account" disabled={!!pending || busy} onClick={()=>open('create')}>Add account</button>}
    </header>
    {message && <p role="status">{message}</p>}
    {problem && <p role="alert" tabIndex={-1} ref={problemEl}>{problem}</p>}
    {pending && <aside className="owner-notice" aria-label="Unconfirmed change"><p>One account change is awaiting confirmation.</p><div className="owner-actions">
      <button disabled={busy} onClick={()=>void reconcile()}>Check original change</button>
      {pending.action==='delete' && missingReceipt && <button disabled={busy} onClick={()=>{
        sessionStorage.removeItem(receiptKey);setPending(null);setMissingReceipt(false);
        select(null);visit('list',undefined,true);refresh(n=>n+1);setProblem('');
        notice('Deletion is unconfirmed. Review the listener before trying again.');
      }}>Return to directory</button>}
      {view!=='list' && <button onClick={()=>{visit('list',undefined,true);refresh(n=>n+1);}}>Review accounts</button>}
    </div></aside>}
    {view==='list' ? <>
      {can('guest-access') && <GuestAccess key={scope} user={user}/>}
      <div className="owner-filters">
        <label>Find an account<input id="account-search" type="search" value={directory.q} onChange={e=>setDirectory({...directory,q:e.target.value,after:''})}/></label>
        <div><label htmlFor="account-filter">Status</label><select id="account-filter" value={directory.filter} onChange={e=>setDirectory({...directory,filter:e.target.value,after:''})}>
          <option value="all">All</option><option value="enabled">Enabled</option><option value="disabled">Disabled</option></select></div>
      </div>
      <h2 id="account-results" tabIndex={-1}>Directory</h2>
      {readError ? <div className="owner-notice"><p role="alert">{readError}</p><button onClick={()=>refresh(n=>n+1)}>Retry loading</button></div>
       : reading ? <p role="status">Loading accounts…</p>
       : rows.length === 0 ? <div className="owner-card"><p role="status">No matching accounts.</p><button onClick={()=>setDirectory({...initialDirectory})}>Clear filters</button></div>
       : <div className="owner-directory">
          <div className="owner-row owner-row-heading" aria-hidden="true"><span>Username</span><span>Role</span><span>Status</span><span>Action</span></div>
          {rows.map(r=><article className="owner-row" key={r.id}>
            <strong>{r.username}</strong><span className="owner-role"><small>Role · </small>{r.role==='admin'?'Owner · You':'Listener'}</span>
            <span className="owner-state"><small>Status · </small>{r.enabled?'Enabled':'Disabled'}</span>
            {r.role==='admin'? <Link className="owner-action" to="/account">My account</Link> :
              <button className="owner-action" id={'manage-'+r.id} aria-label={'Manage '+r.username} onClick={()=>open('manage',r)}>Manage</button>}
          </article>)}
        </div>}
      <div className="owner-actions">{directory.after && <button onClick={()=>setDirectory({...directory,after:''})}>First page</button>}
        {next && <button onClick={()=>setDirectory({...directory,after:next})}>Next page</button>}</div>
    </> : (!creating && !row) ? <div className="owner-card"><p>{reading?'Loading listener…':'Reopen the listener from the directory.'}</p></div>
    : view==='manage' && row ? <div className="owner-card">
      <p>Listener · {row.enabled?'Enabled':'Disabled'}</p>
      <p>{row.email || 'No email address on file'}</p>
      <div className="owner-actions">
        {can('reset') && <button disabled={!!pending} onClick={()=>open('reset',row)}>Set new password</button>}
        {can(row.enabled?'disable':'enable') && <button disabled={!!pending} onClick={()=>open('status',row)}>{row.enabled?'Disable account':'Enable account'}</button>}
      </div>
      {row.role==='member' && row.id!==user.profileId && can('delete') &&
        <button className="owner-delete" disabled={!!pending} onClick={()=>open('delete',row)}>Delete account…</button>}
      {row.enabled && row.email && can('welcome-email') && <WelcomeEmail key={row.id + ':' + row.revision} account={row} disabled={!!pending} reload={()=>refresh(n=>n+1)}/>}
    </div> : !pending && <form className="owner-card owner-form" onSubmit={e=>void save(e)}>
      {reauth ? <PasswordField label="Your current password" name="current" value={current} set={setCurrent}/> : <>
        {creating && <div><label>Username<input required aria-describedby="username-rule" name="username" autoCapitalize="none" autoCorrect="off" autoComplete="off" pattern="[a-zA-Z0-9._\-]{3,40}" value={username} onChange={e=>setUsername(e.target.value)}/></label>
          <small id="username-rule">3–40 letters, numbers, dots, underscores or hyphens.</small></div>}
        {creating && <label>Email address<input required type="email" maxLength={254} name="email" autoComplete="off" autoCapitalize="none" spellCheck={false} value={email} onChange={e=>setEmail(e.target.value)}/></label>}
        {(creating || view==='reset') ? <>
          <PasswordField label={creating?'Starting password':'New password'} name="password" creating value={password} set={setPassword}/>
          <small>Use 15–128 characters.</small><div className="owner-actions">
            <button type="button" onClick={()=>setPassword(crypto.randomUUID()+crypto.randomUUID().slice(0,8))}>Generate password</button>
            {password && <button type="button" onClick={async()=>{try{await navigator.clipboard.writeText(password);notice('Password copied. Share it privately.');}catch{notice('Use Show password to copy it manually.');}}}>Copy password</button>}
          </div>
          {creating && can('welcome-email')
            ? <label className="owner-mail-choice"><input type="checkbox" checked={sendWelcome} onChange={e=>setSendWelcome(e.target.checked)}/>
                <span>Send a welcome email with the username and starting password{email.trim() ? ' to ' + email.trim() : ''}</span></label>
            : <p>{creating?'Share the starting password privately before saving.':'Setting a new password for '+row?.username+' ends their sessions on all devices and keeps their progress.'}</p>}
        </> : deleting && row ? <>
          <p>Deleting <strong>{row.username}</strong> permanently removes their login, playlists, saved stations, listening history, bookmarks and audiobook progress. This cannot be undone.</p>
          <label>Type {row.username} to confirm<input name="confirmUsername" autoComplete="off" autoCorrect="off" autoCapitalize="none"
            spellCheck={false} required maxLength={40} value={confirmation} onChange={event=>setConfirmation(event.target.value)}/></label>
        </> : <p>{row?.enabled ? 'Disable '+row.username+' and end their sessions on all devices? Their music and book progress will be saved.' : 'Allow '+row?.username+' to sign in again with their current password?'}</p>}
      </>}
      <div className="owner-actions"><button className={deleting && !reauth ? 'owner-delete' : 'owner-primary'} disabled={busy || !can(formAction) || (deleting && !reauth && (!row || row.role !== 'member' || row.id === user.profileId || confirmation !== row.username))}>
        {reauth?'Confirm password':deleting?'Permanently delete account':creating?'Create account':view==='reset'?'Set password':row?.enabled?'Confirm disable':'Enable account'}
      </button><button type="button" disabled={busy} onClick={back}>Cancel</button></div>
    </form>}
  </section>;
}
