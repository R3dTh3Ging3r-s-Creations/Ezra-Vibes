import {ProgressSuspension,type ProgressGateState} from './progress-suspension';

export type GuardedPosition={chapterId:string;positionMs:number;completed:boolean};
export interface GuardedProgressTransport {
 save(owner:string,expectedRevision:number,value:GuardedPosition,signal:AbortSignal):Promise<{revision:number}>;
 readRevision(owner:string,signal:AbortSignal):Promise<number>;
}
type Result='saved'|'blocked'|'conflict'|'superseded';
type Verification='verified'|'recovering'|'conflict'|'closed'|'superseded'|'unavailable';

/** Unwired prototype: does not retain queued positions or authenticate. The
 * caller must hold a locally retained position until a confirmed profile and
 * successful recovery permit an explicit retry. Server auth, expected-profile
 * fencing and atomic revision CAS remain mandatory. */
export class GuardedProgressCoordinator {
 private readonly gate:ProgressSuspension;private pendingSave:AbortController|null=null;private pendingRead:AbortController|null=null;private generation=0;
 constructor(private readonly owner:string,revision:number,private readonly transport:GuardedProgressTransport){this.gate=new ProgressSuspension(owner,revision);}
 status():ProgressGateState{return this.gate.status();}
 suspend():number{this.generation=this.gate.suspend();this.pendingSave?.abort();this.pendingRead?.abort();this.pendingRead=null;return this.generation;}
 async save(value:GuardedPosition):Promise<Result>{
  if(!value||typeof value.chapterId!=='string'||!value.chapterId||value.chapterId.length>128||!Number.isSafeInteger(value.positionMs)||value.positionMs<0||typeof value.completed!=='boolean')throw new Error('Invalid progress position');
  const ticket=this.gate.beginWrite();if(!ticket)return 'blocked';const controller=new AbortController();this.pendingSave=controller;
  const snapshot={chapterId:value.chapterId,positionMs:value.positionMs,completed:value.completed};
  try{const response=await this.transport.save(ticket.owner,ticket.expectedRevision,snapshot,controller.signal);if(controller.signal.aborted)return 'superseded';
   return this.gate.acknowledge(ticket,response?.revision)?'saved':'superseded';
  }catch{if(controller.signal.aborted)return 'superseded';this.gate.markConflict(ticket);return 'conflict';}
  finally{if(this.pendingSave===controller)this.pendingSave=null;}
 }
 async confirm(generation:number,owner:string|null):Promise<Verification>{
  if(!this.gate.confirmIdentity(generation,owner)){if(this.gate.status()==='closed'){this.pendingSave?.abort();this.pendingRead?.abort();this.pendingRead=null;return 'closed';}return this.gate.status()==='conflict'?'conflict':'superseded';}
  return this.gate.status()==='verified'?'verified':this.recover(generation);
 }
 async recover(generation:number):Promise<Verification>{
  if(generation!==this.generation)return 'superseded';if(this.gate.status()!=='rechecking')return this.gate.status()==='closed'?'closed':this.gate.status()==='conflict'?'conflict':'superseded';
  if(this.pendingRead)return 'recovering';const controller=new AbortController();this.pendingRead=controller;
  try{const revision=await this.transport.readRevision(this.owner,controller.signal);if(controller.signal.aborted||generation!==this.generation)return 'superseded';return this.gate.reconcile(generation,revision)?'verified':this.gate.status()==='conflict'?'conflict':'superseded';}
  catch{return controller.signal.aborted||generation!==this.generation?'superseded':'unavailable';}
  finally{if(this.pendingRead===controller)this.pendingRead=null;}
 }
 close():void{this.gate.close();this.pendingSave?.abort();this.pendingRead?.abort();this.pendingRead=null;}
}
