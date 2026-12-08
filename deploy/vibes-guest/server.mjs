import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {loadAudioArtifact} from '/opt/ezra-vibes/runtime/artifact.mjs';
import {readDatabaseSecret} from '/opt/ezra-vibes/runtime/secret.mjs';
import {admitProtocol, ordinaryRoute, requestHeaders} from '/opt/ezra-vibes/runtime/policy.mjs';
import {createAccounts} from './accounts/service.mjs';
import {scanSection} from './admin/scans.mjs';
import {accountSections, adminConfig, createAdminRegistry} from './admin/sections.mjs';

const origin = process.env.VIBES_PUBLIC_ORIGIN;
if (!origin) throw Error('Set VIBES_PUBLIC_ORIGIN to your own HTTPS origin.');
if(new URL(origin).origin!==origin || new URL(origin).protocol!=='https:') throw Error('Invalid Vibes public origin');

const key = await readFile('/etc/ezra-vibes/guest-key');
if (key.length !== 32) throw new Error('Invalid guest key');
const modules = await loadAudioArtifact(JSON.parse(await readFile('/etc/ezra-vibes/audio-artifact.json', 'utf8')));
const adminSettings = adminConfig(process.env);
const database = modules.pool.createDatabasePool(await readDatabaseSecret());
const environment = {MEDIA_LIBRARY_ROOTS_FILE:'/etc/ezra-vibes/library-roots.json', MEDIA_ALBUM_GRID_COVERS:'true',
  MEDIA_VERIFIED_SNAPSHOTS:'true', MEDIA_VERIFIED_SNAPSHOT_DIR:'/var/cache/ezra-vibes/guest/snapshots',
  MEDIA_VERIFIED_SNAPSHOT_MAX_FILE_BYTES:'2147483648', MEDIA_VERIFIED_SNAPSHOT_MAX_TOTAL_BYTES:'4294967296',
  MEDIA_VERIFIED_SNAPSHOT_MAX_CONCURRENT:'6', MEDIA_VERIFIED_SNAPSHOT_TIMEOUT_MS:'180000'};
const roots = modules.delivery.rootsFromEnvironment(environment);
const musicRoots = roots?.filter(root => root.kind === 'track').map(root => root.id);
const bookRoots = roots?.filter(root => root.kind === 'audiobook').map(root => root.id);
if (!musicRoots?.length || !bookRoots?.length || roots.some(root => root.purpose !== 'library')) throw new Error('Expected music and audiobook libraries');
const credits = new modules.credits.AudiobookEditionCredits(database, bookRoots);
const snapshots = await modules.snapshots.VerifiedSnapshotPool.openExclusive(modules.delivery.verifiedSnapshotOptions(environment));
const authDatabase = modules.pool.createDatabasePool(await readDatabaseSecret('/etc/ezra-vibes/auth-db-url'));
let registry;
const accounts = await createAccounts({pool:authDatabase,key,origin,operationEnabled: id => registry?.operationEnabled(id) === true});
const authentication = {
  identityVerifier: {async verify(request) { return {request}; }},
  repository: {async resolveOrCreateProfile({request}) {
    const p = await accounts.granted(request).catch(()=>{throw Object.assign(new Error('Session unavailable'),{statusCode:503});});
    if (!p) throw new modules.auth.AuthError();
    return {profileId:p.profile_id, issuer:p.issuer, subject:p.subject, role:p.role};
  }}
};
const artwork = new modules.musicArtwork.MusicArtworkService({roots, repository:new modules.musicArtwork.PostgresMusicArtworkRepository(database, musicRoots)});
const app = modules.app.buildApp({database, authentication, requirePersonalProfile:true,
  mediaDelivery:modules.delivery.mediaDeliveryFromEnvironment(database, environment, snapshots), musicArtwork:artwork,
  audiobookBrowse:new modules.browse.AudiobookBrowseRepository(database, bookRoots, true, credits), editionCredits:credits,
  audiobookBookshelf:new modules.shelf.AudiobookBookshelf(database, bookRoots),
  audiobookArtwork:new modules.bookArtwork.AudiobookArtworkService(database, roots),
  albumGridCovers:modules.covers.albumGridCoverRuntime(database, environment, true, roots, artwork),
  albumCollections:modules.collections.makeAlbumCollections(database, undefined), songDetailsReader:modules.details.makeTrackDetailsReader(database, roots),
  readCatalogRevisions:modules.revisions.catalogRevisionReader(database, roots), savedStations:new modules.saved.SavedStations(database),
  closeSnapshots:()=>snapshots.close(), closeDatabase:()=>Promise.all([database.end(),authDatabase.end()])});

app.addHook('preSerialization',async(request,reply,payload)=>{
  if (request.url.split('?')[0]!=='/api/session' || reply.statusCode!==200 || !payload?.profileId) return payload;
  const p=await accounts.granted(request).catch(()=>{throw Object.assign(new Error('Session unavailable'),{statusCode:503});});
  if(!p) throw new modules.auth.AuthError();
  if(p.profile_id!==payload.profileId) throw new modules.auth.AuthError();
  return {...payload,...(p.role==='admin' && p.kind==='account' ? registry.capabilities() : {}),role:p.role,principalKind:p.kind,username:p.username,canManageAccounts:p.role==='admin',
    contextRevision:p.context_revision,contextTag:accounts.contextTag(request)};
});
app.setErrorHandler((error,request,reply)=>{
  const status=error.statusCode===503?503:error instanceof modules.auth.AuthError?401:error instanceof modules.members.AppGrantDenied?403:500;
  return reply.header('Cache-Control','private, no-store').code(status).send({error:status===401?'Sign in to Vibes.':status===403?'Access denied.':'Request unavailable.'});
});
const server = app.server;
const [dispatch] = server.listeners('request');
server.removeListener('request', dispatch);
registry = createAdminRegistry([...accountSections(accounts),scanSection(authDatabase,roots)],adminSettings);
function deny(res,status) { res.writeHead(status,{'Cache-Control':'private, no-store'}); res.end(); }
function guardStream(req,res,started) {
  // Bound the outstanding proof even if DB acquisition stalls. Never renew from
  // the completion time of a query that began before revocation.
  let timer, deadline, closed=false;
  const stop=()=>{closed=true;clearTimeout(timer);clearTimeout(deadline);};
  const expire=()=>{stop();res.destroy();};
  const schedule=since=>{
    deadline=setTimeout(expire,Math.max(0,since+8000-performance.now()));
    timer=setTimeout(async()=>{
      const checked=performance.now();
      try{await accounts.required(req);}catch{return expire();}
      if(closed)return;
      clearTimeout(deadline);schedule(checked);
    },Math.max(0,since+4000-performance.now()));
  };
  res.once('close',stop);res.once('finish',stop);schedule(started);
}
server.on('request', async (req, res) => {
  res.setHeader('Cache-Control','private, no-store');
  try {
    const path=req.url.split('?')[0];
    if(req.method==='GET' && path==='/health/ready') {
      await authDatabase.query('SELECT p.profile_id,a.email FROM vibes_auth.principals p JOIN vibes_auth.accounts a USING(profile_id) LIMIT 0');
      const readiness = await authDatabase.query(`SELECT enabled,revision,
        has_function_privilege(current_user,'vibes_auth.set_guest_access(text,text,integer,boolean)','EXECUTE') AS writable,
        has_function_privilege(current_user,'vibes_auth.edit_contact(text,text,integer,text,text,uuid)','EXECUTE') AS editable,
        has_function_privilege(current_user,'vibes_auth.edit_account(text,text,text,uuid,integer,text,text,uuid,text)','EXECUTE') AS accounts_writable
        FROM vibes_auth.guest_access WHERE singleton`);
      if(readiness.rowCount !== 1 || !readiness.rows[0].editable || !readiness.rows[0].accounts_writable || (registry.operationEnabled('accounts.guest-access') && !readiness.rows[0].writable)) return deny(res,503);
      if (registry.operationEnabled('accounts.delete')) {
        const {rows:[grant]} = await authDatabase.query(`SELECT
          has_function_privilege(current_user,'vibes_auth.delete_account(text,text,uuid,integer,text,uuid)','EXECUTE') AS allowed`);
        if (!grant.allowed) return deny(res,503);
      }
      if (registry.operationEnabled('accounts.welcome-email')) {
        const {rows:[mail]} = await authDatabase.query(`SELECT
          has_function_privilege(current_user,'vibes_auth.prepare_welcome(text,text,uuid,integer,uuid)','EXECUTE')
          AND has_function_privilege(current_user,'vibes_auth.finish_welcome(uuid,uuid)','EXECUTE') AS writable`);
        if (!mail.writable || !process.env.VIBES_MAIL_FROM) return deny(res,503);
      }
      return dispatch.call(server,req,res);
    }
    if(path==='/internal/admin-asset' && req.method==='GET') {
      await accounts.required(req,true);return deny(res,204);
    }
    if(path.startsWith('/api/auth/')) return await accounts.handle(req,res,path);
    const adminRoute=registry.lookup(req.method,path);
    if(adminRoute) {
      const user=await accounts.required(req,true);
      if(!adminRoute.enabled) return deny(res,403);
      const length=requestHeaders(req);
      if(['GET','HEAD'].includes(req.method)) {
        if(length) return deny(res,400);
      } else {
        if(req.headers.origin!==origin || req.headers['sec-fetch-site']!=='same-origin') return deny(res,403);
        if(length>(req.headers['content-type']==='image/png' ? 2097152 : 8192)) return deny(res,413);
      }
      const expected=req.headers['x-expected-profile-id'];
      if(expected!==undefined && expected!==user.profile_id) return deny(res,403);
      return await adminRoute.handle(req,res,user);
    }
    if(path.startsWith('/api/admin/')) {
      await accounts.required(req,true);
      return deny(res,404);
    }
    const route=ordinaryRoute(req.method,req.url);
    if(!route || !(route.path.startsWith('/api/music/') || route.path.startsWith('/api/media/') || route.path.startsWith('/api/listening/')
      || route.path==='/api/audiobooks' || route.path.startsWith('/api/audiobooks/') || route.path==='/api/session'
      || route.path==='/api/library/catalog-revisions')) return deny(res,404);
    admitProtocol(req,{origin});
    const started=performance.now();
    const p=await accounts.required(req);
    if(route.mutation && !req.headers['x-expected-profile-id'])return deny(res,400);
    if(req.headers['x-expected-profile-id'] && req.headers['x-expected-profile-id']!==p.profile_id) return deny(res,403);
    if(route.stream) guardStream(req,res,started);
    return dispatch.call(server,req,res);
  } catch(error) { if(!res.headersSent)accounts.error(res,error);else res.destroy(); }
});
await app.listen({host:'0.0.0.0',port:4101});
for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => app.close().catch(() => {process.exitCode = 1;}));
