import type { FastifyInstance } from 'fastify';
import { PodcastDirectoryError } from './directory-provider.js';
import { PodcastDirectoryService } from './directory-service.js';
export function registerPodcastDirectoryRoutes(app:FastifyInstance,service=new PodcastDirectoryService()){
 app.register(async routes=>{
  routes.addHook('onRequest',async(request,reply)=>{reply.header('Cache-Control','private, no-store');await app.authorization.requireMember(request);});
  routes.setErrorHandler((error,_request,reply)=>{if(error instanceof PodcastDirectoryError)return reply.code(error.statusCode).send({code:error.code,error:error.message});throw error;});
  routes.get<{Querystring:{q?:string;limit?:string}}>('/api/podcasts/search',async request=>{
   if(Object.keys(request.query).some(k=>!['q','limit'].includes(k)))throw new PodcastDirectoryError('INVALID_INPUT',400,'Invalid search parameters');
   const result=await service.search(request.query.q??'',request.query.limit===undefined?10:Number(request.query.limit));
   return {items:result.items.map(({id,title,description})=>({id,title,description}))};
  });
  routes.post('/api/podcasts/preview',async request=>{
   if(Object.keys(request.query as object).length)throw new PodcastDirectoryError('INVALID_INPUT',400,'Select a podcast from search');
   return service.preview(await service.resolveSelection(request.body));
  });
 });
}
