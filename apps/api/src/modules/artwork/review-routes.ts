import type {FastifyInstance,FastifyRequest} from 'fastify';
import {AuthError} from '../../plugins/authentication.js';
import {AppGrantDenied} from '../members/member-repository.js';
import {ArtworkQueueError,isArtworkReviewStatus,type ArtworkReviewQueue} from './review-queue.js';
import {localReplacementMaxBytes,type createLocalReplacementBrowserIntake} from './local-replacement-browser-intake.js';
import type {createLocalReplacementApproval} from './local-replacement-approval-proposal.js';
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
type ReplacementIntents={origin:string;record:ArtworkReviewQueue['recordReplacementIntent'];approve?:ReturnType<typeof createLocalReplacementApproval>;fulfill?:ReturnType<typeof createLocalReplacementBrowserIntake>;preparedPreviewRevisions?:(candidates:readonly {id:string;revision:number}[])=>Promise<ReadonlySet<string>>};
/** Review queue; the optional replacement handler records intent only. */
export function registerArtworkReviewRoutes(app:FastifyInstance,queue?:Pick<ArtworkReviewQueue,'list'|'decide'|'remove'>,previewAvailable=false,replacements?:ReplacementIntents){
 if(replacements){
  const origin=new URL(replacements.origin);
  if(origin.protocol!=='https:'||origin.origin!==replacements.origin||replacements.fulfill&&(!previewAvailable||!replacements.preparedPreviewRevisions))throw new Error('A canonical HTTPS origin is required');
 }
 app.register(async routes=>{
  const owners=new WeakMap<FastifyRequest,string>();
  routes.addHook('onRequest',async(request,reply)=>{reply.header('Cache-Control','private, no-store');const admin=await app.authorization.requireAdmin(request),expected=request.headers['x-expected-profile-id'];if(typeof expected!=='string'||expected.toLowerCase()!==admin.profileId.toLowerCase())return reply.code(409).send({error:'Members session changed',code:'PROFILE_CHANGED'});owners.set(request,admin.profileId);});
  routes.setErrorHandler((error,_request,reply)=>{
   if(error instanceof AuthError||error instanceof AppGrantDenied)return reply.code(error.statusCode).send({error:error.message});
   if(error instanceof ArtworkQueueError)return reply.code(error.code==='invalid'?400:error.code==='conflict'?409:error.code==='capacity'?429:error.code==='forbidden'?403:404).send({error:error.code==='conflict'?'Candidate changed. Refresh and try again.':'Artwork candidate unavailable.'});
   const code=error&&typeof error==='object'&&'code' in error?error.code:undefined;if(replacements?.fulfill&&code==='FST_ERR_CTP_INVALID_MEDIA_TYPE')return reply.code(415).send({error:'PNG image required.'});if(code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:'Request too large.'});if(code==='FST_ERR_CTP_INVALID_JSON_BODY'||code==='FST_ERR_CTP_EMPTY_JSON_BODY')return reply.code(400).send({error:'Invalid request.'});return reply.code(503).send({error:'Artwork review temporarily unavailable.'});
  });
  const checked=()=>{if(!queue)throw Error('Unavailable');return queue;};
  routes.get('/api/admin/artwork/candidates',async request=>{const q=request.query as Record<string,unknown>;if(!q||Object.keys(q).some(k=>!['limit','cursor','status'].includes(k))||q.limit!==undefined&&(typeof q.limit!=='string'||!/^([1-9]|[1-9][0-9]|100)$/.test(q.limit))||q.cursor!==undefined&&(typeof q.cursor!=='string'||!uuid.test(q.cursor))||q.status!==undefined&&!isArtworkReviewStatus(q.status))throw new ArtworkQueueError('invalid');const page=await checked().list({limit:q.limit===undefined?20:Number(q.limit),...(q.cursor?{cursor:q.cursor as string}:{}),...(isArtworkReviewStatus(q.status)?{status:q.status}:{})});
   if(!replacements)return {...page,previewAvailable};
   const ready=previewAvailable&&replacements.preparedPreviewRevisions
    ?await replacements.preparedPreviewRevisions(page.items.filter(item=>item.status==='pending').map(({id,revision})=>({id,revision})))
    :null;
   const items=page.items.map(({sourceReference:_protectedSource,...visible})=>ready?.has(visible.id+':'+visible.revision)
    ?{...visible,preparedPreviewAvailable:true}:visible);
   return {...page,items,previewAvailable,replacementIntentVersion:1,...(replacements.fulfill?{replacementIntakeVersion:1}:{})};});
  routes.post<{Params:{id:string}}>('/api/admin/artwork/candidates/:id/decision',{bodyLimit:2048},async(request,reply)=>{if(!uuid.test(request.params.id)||Object.keys(request.query as object).length||!request.body||typeof request.body!=='object'||Array.isArray(request.body))throw new ArtworkQueueError('invalid');const body=request.body as Record<string,unknown>;if(Object.keys(body).sort().join()!=='revision,status'||typeof body.revision!=='number'||!Number.isSafeInteger(body.revision)||body.revision<1||body.status!=='approved'&&body.status!=='rejected')throw new ArtworkQueueError('invalid');if(body.status==='approved'){
   if(!replacements?.approve)return reply.code(503).send({error:'Approval is unavailable until artwork previews are ready.'});
   if(request.headers.origin!==replacements.origin)throw new AppGrantDenied();
   return reply.code(200).send(await replacements.approve(owners.get(request)!,request.params.id,body.revision));
  }await checked().decide(owners.get(request)!,request.params.id,body.revision,body.status);return reply.code(204).send();});
  if(replacements)routes.post<{Params:{id:string}}>('/api/admin/artwork/candidates/:id/request-another',{bodyLimit:512},async(request,reply)=>{
   if(request.headers.origin!==replacements.origin)throw new AppGrantDenied();
   if(!uuid.test(request.params.id)||Object.keys(request.query as object).length||!request.body||typeof request.body!=='object'||Array.isArray(request.body))throw new ArtworkQueueError('invalid');
   const body=request.body as Record<string,unknown>;
   if(Object.keys(body).join()!=='revision'||typeof body.revision!=='number'||!Number.isSafeInteger(body.revision)||body.revision<1||body.revision>2147483647)throw new ArtworkQueueError('invalid');
   const receipt=await replacements.record(owners.get(request)!,request.params.id,body.revision);
   return reply.code(receipt.replayed?200:201).send({receiptId:receipt.id,status:'recorded'});
  });
  const fulfill=replacements?.fulfill;
  if(fulfill){
   routes.addContentTypeParser('image/png',{parseAs:'buffer',bodyLimit:localReplacementMaxBytes},(_request,body,done)=>done(null,body));
   routes.put<{Params:{id:string}}>('/api/admin/artwork/candidates/:id/local-replacement',{
    bodyLimit:localReplacementMaxBytes,
    onRequest:async(request,reply)=>{
     if(request.headers.origin!==replacements?.origin)throw new AppGrantDenied();
     if(request.headers['content-type']!=='image/png')return reply.code(415).send({error:'PNG image required.'});
    },
   },async(request,reply)=>{
    const receiptId=request.headers['x-replacement-receipt'],rawRevision=request.headers['x-candidate-revision'];
    if(!uuid.test(request.params.id)||Object.keys(request.query as object).length||!Buffer.isBuffer(request.body)||
       typeof receiptId!=='string'||!uuid.test(receiptId)||typeof rawRevision!=='string'||!/^[1-9][0-9]{0,9}$/.test(rawRevision)||
       Number(rawRevision)>2147483647)throw new ArtworkQueueError('invalid');
    const actor=owners.get(request)!;
    const result=await fulfill({actor,candidateId:request.params.id,revision:Number(rawRevision),receiptId,bytes:request.body});
    if((await app.authorization.requireAdmin(request)).profileId!==actor)return reply.code(409).send({error:'Members session changed',code:'PROFILE_CHANGED'});
    return reply.code(200).send(result);
   });
  }
  routes.delete<{Params:{id:string}}>('/api/admin/artwork/candidates/:id',{bodyLimit:2048},async(request,reply)=>{if(!uuid.test(request.params.id)||Object.keys(request.query as object).length||!request.body||typeof request.body!=='object'||Array.isArray(request.body))throw new ArtworkQueueError('invalid');const body=request.body as Record<string,unknown>;if(Object.keys(body).join()!=='revision'||typeof body.revision!=='number'||!Number.isSafeInteger(body.revision)||body.revision<1)throw new ArtworkQueueError('invalid');await checked().remove(owners.get(request)!,request.params.id,body.revision);return reply.code(204).send();});
 });
}
