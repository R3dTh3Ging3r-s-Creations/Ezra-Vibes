import type {PoolClient} from 'pg';
import type {PublicationRequests} from './publication-requests.js';

type OperatorSelection={kind:'track'|'audiobook';reviewId:string};
export type PublicationRequestGuard={
 authorize(client:PoolClient):Promise<void>;
 finalize<T>(client:PoolClient,publish:()=>Promise<T>):Promise<T>;
};

/** Capability can only be supplied by an isolated, configured publication operator.
 * The caller must invoke finalize inside the existing scan-fenced final transaction.
 * No discovery/sweep, extra retry loop, scheduler, process launch, or storage path. */
export type AttestedPublicationCapability={
 execute(selection:OperatorSelection,guard:PublicationRequestGuard):Promise<void>;
};

export class PublicationRequestWorker {
 constructor(
  private readonly requests:Pick<PublicationRequests,'admit'|'operatorState'|'withPublisherTransaction'|'authorizePublisherTransaction'>,
  private readonly operator:AttestedPublicationCapability,
 ){}

 async executeExplicitly(requestId:string){
  const decision=await this.requests.admit(requestId);
  if(!decision)return this.requests.operatorState(requestId);

  const {kind,reviewId}=decision;
  try{
   await this.operator.execute({kind,reviewId},{
    authorize:client=>this.requests.authorizePublisherTransaction(client,decision,kind,reviewId),
    finalize:async(client,publish)=>(await this.requests.withPublisherTransaction(client,decision,kind,reviewId,publish)).result,
   });
  }catch{
   // A transport/process failure does not mean the final transaction rolled back.
   // Trust only the durable receipt backed by its journal. Never replay writes.
  }
  return this.requests.operatorState(requestId);
 }
}
