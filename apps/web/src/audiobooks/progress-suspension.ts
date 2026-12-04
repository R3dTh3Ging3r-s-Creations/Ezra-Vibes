/** Local-only admission prototype. Callers still authenticate every request,
 * send the captured expected profile and enforce the server revision compare.
 * Every transport failure, malformed acknowledgement or CAS rejection must
 * call markConflict(ticket), or suspend before retrying. A thrown malformed
 * acknowledgement intentionally leaves its ticket active until resolved.
 * This does not cancel a request or make an aborted server write roll back. */
export type ProgressTicket={readonly generation:number;readonly sequence:number;readonly owner:string;readonly expectedRevision:number};
export type ProgressGateState='verified'|'suspended'|'rechecking'|'conflict'|'closed';
const revisionValid=(value:number)=>Number.isSafeInteger(value)&&value>=0&&value<Number.MAX_SAFE_INTEGER;

export class ProgressSuspension {
 private generation=0;private sequence=0;private state:ProgressGateState='verified';private ambiguous=false;private active:ProgressTicket|null=null;
 constructor(private readonly owner:string,private revision:number){if(!owner||!revisionValid(revision))throw new Error('Invalid progress state');}
 status():ProgressGateState{return this.state;}
 /** Only one versioned write can be in flight for this owner/book. */
 beginWrite():ProgressTicket|null{
  if(this.state!=='verified'||this.active)return null;
  const ticket=Object.freeze({generation:this.generation,sequence:++this.sequence,owner:this.owner,expectedRevision:this.revision});this.active=ticket;return ticket;
 }
 /** An accepted response is useful only for the still-current generation. */
 acknowledge(ticket:ProgressTicket,nextRevision:number):boolean{
  if(this.state!=='verified'||this.active!==ticket||ticket.generation!==this.generation)return false;
  if(!revisionValid(nextRevision)||nextRevision!==ticket.expectedRevision+1)throw new Error('Invalid progress acknowledgement');
  this.revision=nextRevision;this.active=null;return true;
 }
 /** The server may still commit a sent request after its browser abort. */
 suspend():number{
  if(this.state==='closed')return this.generation;
  ++this.generation;if(this.active){this.ambiguous=true;this.active=null;}if(this.state!=='conflict')this.state='suspended';return this.generation;
 }
 /** Identity result must belong to the latest check; a different or denied
  * owner permanently closes this instance. It may not be reused for another. */
 confirmIdentity(generation:number,owner:string|null):boolean{
  if(this.state==='closed'||generation!==this.generation)return false;
  if(owner!==this.owner){this.close();return false;}
  if(this.state==='conflict')return false;
  if(this.state!=='suspended')return false;
  this.state=this.ambiguous?'rechecking':'verified';return true;
 }
 /** Caller fetches the owner's current server revision after identity confirms.
  * A changed revision is a conflict; equal permits a future CAS write. A late
  * old request can still win that CAS race, in which case the new write must
  * honor the server's revision-conflict response and stop. */
 reconcile(generation:number,serverRevision:number):boolean{
  if(this.state!=='rechecking'||generation!==this.generation)return false;
  if(!revisionValid(serverRevision))throw new Error('Invalid server revision');
  if(serverRevision!==this.revision){this.state='conflict';return false;}
  this.ambiguous=false;this.state='verified';return true;
 }
 /** Any CAS conflict or unknown non-acknowledged write requires user recovery. */
 markConflict(ticket:ProgressTicket):void{
  if(this.state==='verified'&&this.active===ticket&&ticket.generation===this.generation){this.active=null;this.state='conflict';}
 }
 close():void{++this.generation;this.active=null;this.ambiguous=false;this.state='closed';}
}
