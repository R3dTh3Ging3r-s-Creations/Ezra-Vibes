import {randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import {readLocalArtworkApprovalBinding} from './local-replacement-approval-proposal.js';
import {ArtworkQueueError} from './review-queue.js';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][0-9a-f]{3}-[a-f0-9]{12}$/i;
type State={revision:string;approvalId:string|null};
type Command={kind:'select';approvalId:string}|{kind:'withdraw'};

export class ManagedLocalTrackSelection {
 constructor(private readonly db:Pool){}
 async inspect(trackId:string):Promise<State|null>{
  if(typeof trackId!=='string'||!uuid.test(trackId))return null;
  return (await this.db.query<State>('SELECT approval_id AS "approvalId",revision::text FROM artwork_managed_track_selections WHERE track_id=$1',[trackId])).rows[0]??null;
 }
 async selected(trackId:string):Promise<{approvalId:string;revision:string}|null>{
  const state=await this.inspect(trackId);
  return state?.approvalId?{approvalId:state.approvalId,revision:state.revision}:null;
 }
 /** Exact, audited owner choice; not called by stock startup or any route. */
 async change(actor:string,trackId:string,expected:string|null,command:Command):Promise<State>{
  if(typeof actor!=='string'||!uuid.test(actor)||typeof trackId!=='string'||!uuid.test(trackId)||
   expected!==null&&(typeof expected!=='string'||!/^[1-9][0-9]{0,18}$/.test(expected))||
   !command||command.kind!=='select'&&command.kind!=='withdraw'||
   command.kind==='select'&&(typeof command.approvalId!=='string'||!uuid.test(command.approvalId)))
   throw new ArtworkQueueError('invalid');
  const client=await this.db.connect();let broken:Error|undefined;
  const onError=(error:Error)=>{broken??=error;};client.on('error',onError);
  try{
   await client.query("BEGIN; SET LOCAL lock_timeout='750ms'; SET LOCAL statement_timeout='5s'");
   await client.query("SELECT pg_advisory_xact_lock(hashtext('library-reconciliation'))");
   if(!(await client.query("SELECT 1 FROM profiles WHERE id=$1 AND role='admin' FOR SHARE",[actor])).rowCount)
    throw new ArtworkQueueError('forbidden');
   const prior=(await client.query<State>('SELECT approval_id AS "approvalId",revision::text FROM artwork_managed_track_selections WHERE track_id=$1 FOR UPDATE',[trackId])).rows[0];
   if((prior?.revision??null)!==expected||(!prior&&command.kind==='withdraw'))throw new ArtworkQueueError('conflict');
   const approvalId=command.kind==='select'?command.approvalId.toLowerCase():null;
   if(approvalId){
    // Keep a concurrent real catalog epoch update from overtaking selection.
    if(!(await client.query("SELECT 1 FROM artwork_target_epochs WHERE kind='track' AND item_id=$1 FOR SHARE",[trackId])).rowCount||
       !(await readLocalArtworkApprovalBinding(client,approvalId,'track',trackId)))
     throw new ArtworkQueueError('conflict');
   }
   let result=prior;
   if(!prior||prior.approvalId!==approvalId){
    result=(await client.query<State>(`INSERT INTO artwork_managed_track_selections(track_id,approval_id,revision)
     VALUES($1,$2,1) ON CONFLICT(track_id) DO UPDATE SET approval_id=EXCLUDED.approval_id,
      revision=artwork_managed_track_selections.revision+1
     RETURNING approval_id AS "approvalId",revision::text`,[trackId,approvalId])).rows[0]!;
    await client.query(`INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details)
     VALUES($1,$2,$3,'media_item',$4,$5)`,[randomUUID(),actor,
     approvalId?'artwork.track.approval_selected':'artwork.track.approval_withdrawn',trackId,
     {priorApprovalId:prior?.approvalId??null,approvalId,revision:result.revision}]);
   }
   if(broken)throw broken;
   await client.query('COMMIT');return result;
  }catch(error){
   await client.query('ROLLBACK').catch(()=>{broken??=new Error('Artwork selection connection unavailable');});
   throw error;
  }finally{client.release(broken);client.off('error',onError);}
 }
}
