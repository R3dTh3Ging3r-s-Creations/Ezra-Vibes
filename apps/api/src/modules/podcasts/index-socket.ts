import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { validateSearch, type PodcastCandidate } from './directory-provider.js';

export interface IndexSocketShow {id:string;title:string;description:string}
export interface IndexSocketEpisode {id:string;title:string;description:string;publishedAt?:string;durationSeconds?:number;enclosureUrl?:string}
export interface IndexSocketProvider {
 search(query:string,limit:number):Promise<PodcastCandidate[]>;
 show(id:string):Promise<IndexSocketShow>;
 episodes(id:string,limit:number):Promise<IndexSocketEpisode[]>;
}
const unavailable=()=>new Error('DIRECTORY_UNAVAILABLE');
function validateId(id:unknown):asserts id is string {if(typeof id!=='string'||!/^\d{1,20}$/.test(id))throw unavailable();}
function validateLimit(limit:unknown,max:number):asserts limit is number {if(typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>max)throw unavailable();}
async function readBody(input:AsyncIterable<Uint8Array>,limit:number):Promise<Buffer>{
 let length=0;const chunks:Buffer[]=[];
 for await(const chunk of input){length+=chunk.byteLength;if(length>limit)throw unavailable();chunks.push(Buffer.from(chunk));}
 return Buffer.concat(chunks);
}
/** The caller must bind this server to an authenticated, permission-restricted Unix socket. */
export function createIndexSocketServer(provider:IndexSocketProvider,token:string):http.Server {
 if(token.length<32||/[\r\n]/.test(token))throw unavailable();
 let active=0;
 const server=http.createServer({maxHeaderSize:8192},(request,response)=>{
  const fail=(status:number)=>{if(!response.headersSent)response.writeHead(status,{'cache-control':'no-store'});response.end();};
  const expected=Buffer.from(`Bearer ${token}`),actual=Buffer.from(request.headers.authorization??'');
  if(actual.length!==expected.length||!timingSafeEqual(expected,actual)){fail(403);return;}
  if(request.method!=='POST'){fail(405);return;}
  const operation=request.url?.match(/^\/v1\/(search|show|episodes)$/)?.[1];
  if(!operation){fail(404);return;}
  if(active>=8){fail(503);return;}active++;
  const timer=setTimeout(()=>{response.destroy();request.destroy();},10_000);
  void (async()=>{
   try{
    const input:unknown=JSON.parse((await readBody(request,8192)).toString('utf8'));
    if(!input||typeof input!=='object'||Array.isArray(input))throw unavailable();
    const data=input as Record<string,unknown>;let result:unknown;
    if(operation==='search'){
     if(Object.keys(data).sort().join()!=='limit,query'||typeof data.query!=='string')throw unavailable();
     validateLimit(data.limit,50);validateSearch(data.query,data.limit);
     result=await provider.search(data.query,data.limit);
    }else if(operation==='show'){
     if(Object.keys(data).join()!=='id')throw unavailable();validateId(data.id);result=await provider.show(data.id);
    }else{
     if(Object.keys(data).sort().join()!=='id,limit')throw unavailable();validateId(data.id);validateLimit(data.limit,100);result=await provider.episodes(data.id,data.limit);
    }
    const encoded=JSON.stringify(result);if(Buffer.byteLength(encoded)>1024*1024)throw unavailable();
    if(!response.destroyed){response.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});response.end(encoded);}
   }catch{if(!response.destroyed)fail(503);}finally{clearTimeout(timer);active--;}
  })();
 });
 server.requestTimeout=5000;server.headersTimeout=5000;server.keepAliveTimeout=1000;server.maxRequestsPerSocket=1;server.maxConnections=16;
 server.on('clientError',(_error,socket)=>socket.destroy());return server;
}

/** This client uses only the supplied Unix socket, never a network address. */
export class IndexSocketClient implements IndexSocketProvider {
 constructor(private readonly socketPath:string,private readonly token:string){if(!socketPath||token.length<32||/[\r\n]/.test(token))throw unavailable();}
 private async call(operation:'search'|'show'|'episodes',body:object):Promise<unknown>{
  return new Promise((resolve,reject)=>{
   const req=http.request({socketPath:this.socketPath,path:`/v1/${operation}`,method:'POST',agent:false,headers:{authorization:`Bearer ${this.token}`,'content-type':'application/json'}},response=>{
    if(response.statusCode!==200){response.resume();reject(unavailable());return;}
    void readBody(response,1024*1024).then(bytes=>{try{resolve(JSON.parse(bytes.toString('utf8')));}catch{reject(unavailable());}},()=>{response.destroy();reject(unavailable());});
   });
   req.setTimeout(11_000,()=>req.destroy(unavailable()));req.once('error',()=>reject(unavailable()));req.end(JSON.stringify(body));
  });
 }
 async search(query:string,limit:number):Promise<PodcastCandidate[]>{validateSearch(query,limit);return await this.call('search',{query,limit}) as PodcastCandidate[];}
 async show(id:string):Promise<IndexSocketShow>{validateId(id);return await this.call('show',{id}) as IndexSocketShow;}
 async episodes(id:string,limit:number):Promise<IndexSocketEpisode[]>{validateId(id);validateLimit(limit,100);return await this.call('episodes',{id,limit}) as IndexSocketEpisode[];}
}
