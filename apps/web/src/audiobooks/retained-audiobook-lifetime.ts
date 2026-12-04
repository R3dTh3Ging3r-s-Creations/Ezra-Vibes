export type AudiobookLifetimeResult={status:'verified';profileId:string}|{status:'unavailable'}|{status:'denied'};
export type AudiobookLifetimeState='verified'|'checking'|'unavailable'|'closed';
export type AudiobookActionTicket=Readonly<{owner:string;generation:number}>;

/** Unwired lifetime primitive, not an authorization service. An already-open
 * media element can stay mounted while its owner is revalidated. Callers must
 * still mask UI, cancel/revalidate requests, use server authorization and
 * dispose the element on close; this object sends no requests and owns no DOM. */
export class RetainedAudiobookLifetime {
 private state:AudiobookLifetimeState='verified';private generation=0;
 constructor(private readonly owner:string){if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(owner))throw new Error('Invalid retained audiobook owner');}
 status():AudiobookLifetimeState{return this.state;}
 beginCheck():number|null{if(this.state==='closed')return null;this.state='checking';return ++this.generation;}
 settle(generation:number,result:AudiobookLifetimeResult):boolean{
  if(this.state!=='checking'||generation!==this.generation)return false;
  if(result?.status==='unavailable'){this.state='unavailable';return true;}
  if(result?.status==='verified'&&typeof result.profileId==='string'&&result.profileId.toLowerCase()===this.owner.toLowerCase()){this.state='verified';return true;}
  this.close();return false;
 }
 beginAction():AudiobookActionTicket|null{return this.state==='verified'?Object.freeze({owner:this.owner,generation:this.generation}):null;}
 allows(ticket:AudiobookActionTicket):boolean{return this.state==='verified'&&ticket?.owner===this.owner&&ticket.generation===this.generation;}
 close():void{if(this.state!=='closed'){++this.generation;this.state='closed';}}
}
