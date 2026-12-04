export type MembersSnapshotStatus='fresh-window'|'elapsed-window'|'unknown';
export type ReadMembersSnapshotStatus=()=>MembersSnapshotStatus;

/** This advisory observation deliberately holds no identity, issuer, JWT or raw file metadata. */
export function createMembersSnapshotObservation(clock=Date.now){
 let observed:{at:number;deadline:number}|undefined;
 return {
  markValidated(deadline:number):void{
   const at=clock();
   if(Number.isFinite(at)&&Number.isFinite(deadline)&&deadline>at)observed={at,deadline};
  },
  status():MembersSnapshotStatus{
   if(!observed)return 'unknown';
   const now=clock();
   if(!Number.isFinite(now)||now<observed.at){observed=undefined;return 'unknown';}
   return now<observed.deadline?'fresh-window':'elapsed-window';
  },
 };
}
