import type {FastifyInstance,FastifyRequest} from 'fastify';

export class AudiobookProfileChanged extends Error {constructor(){super('Members session changed');}}
/** Bind a request to its first verified principal and recheck membership before
 * each personal operation. Never authorize using the expected-profile header. */
export class AudiobookRequestIdentity {
 private readonly owners=new WeakMap<FastifyRequest,string>();
 bind(request:FastifyRequest,owner:string):void{this.owners.set(request,owner);}
 async revalidate(app:FastifyInstance,request:FastifyRequest):Promise<string>{
  return (await this.revalidateMember(app,request)).profileId;
 }
 async revalidateMember(app:FastifyInstance,request:FastifyRequest){
  const bound=this.owners.get(request),current=await app.authorization.requireMember(request);
  if(!bound||current.profileId.toLowerCase()!==bound.toLowerCase())throw new AudiobookProfileChanged();
  return current;
 }
}
