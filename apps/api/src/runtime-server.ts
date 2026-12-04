import {buildRuntimeApp} from './app.js';
import {createDatabasePool} from './db/pool.js';
import {startSparseArtistMaterializer} from './modules/music/station-sparse-artist-host.js';
import type {SparseArtistSnapshot} from './modules/music/station-sparse-artist-window.js';
import type {ExactArtistStartupDependency} from './modules/music/station-artist-exact-startup.js';

export type RuntimeServerSelection =
  | {kind:'standard'}
  | {kind:'artist-exact';dependency:ExactArtistStartupDependency};

/** Both release entry points use the same listener, lifecycle and authentication.
 * Only the explicit Artist entry point supplies its protected bootstrap dependency. */
export async function startRuntimeServer(selection:RuntimeServerSelection){
 const database=createDatabasePool();
 let app:Awaited<ReturnType<typeof buildRuntimeApp>>|undefined;
 try{
  let observeArtist:(()=>SparseArtistSnapshot|undefined)|undefined;
  app=await buildRuntimeApp({database,logger:true,closeDatabase:()=>database.end(),
   registerSparseArtistObservation:read=>{observeArtist=read;}},undefined,undefined,
   selection.kind==='artist-exact'?selection.dependency:undefined);
  if(observeArtist){const closeArtist=await startSparseArtistMaterializer(observeArtist);app.addHook('onClose',closeArtist);}
  const server=app;
  database.on('error',()=>server.log.error('Idle database connection failed'));
  for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>{
   void server.close().catch(()=>{process.exitCode=1;});
  });
  await app.listen({host:process.env.HOST??'127.0.0.1',port:Number(process.env.PORT??3001)});
 }catch{
  if(app){app.log.error('API failed to start');await app.close().catch(()=>{});}
  else{process.stderr.write('API failed to start\n');await database.end().catch(()=>{});}
  process.exitCode=1;
 }
}
