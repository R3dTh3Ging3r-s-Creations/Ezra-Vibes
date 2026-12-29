import {pathToFileURL} from 'node:url';
import {lstat} from 'node:fs/promises';
import Module from 'node:module';
import {dirname} from 'node:path';
import {verifyTree} from './custody.mjs';
const root='/opt/ezra-vibes/audio';
const prefix='apps/api/dist/';
const ordinaryEntries={hostedStations:'modules/music/hosted-station-filters.js',groupingReview:'modules/audiobooks/review-service.js',app:'app.js',members:'modules/members/member-repository.js',auth:'plugins/authentication.js',pool:'db/pool.js',delivery:'modules/media/media-config.js',snapshots:'modules/media/verified-snapshot.js',musicArtwork:'modules/media/music-artwork.js',bookArtwork:'modules/audiobooks/audiobook-artwork.js',browse:'modules/audiobooks/audiobook-browse.js',credits:'modules/audiobooks/edition-credits.js',shelf:'modules/audiobooks/bookshelf-repository.js',saved:'modules/music/saved-stations.js',details:'modules/music/track-details-routes.js',covers:'modules/media/album-cover-runtime.js',revisions:'modules/library/catalog-revisions.js',collections:'modules/music/album-collections.js'};
/** Fixed emitted API plus its entire package/dependency tree. */
export async function loadAudioArtifact(manifest){
 const entries=ordinaryEntries;
 if(manifest?.root!==root)throw Error('Audio artifact unavailable');
 if(process.env.NODE_PATH!==undefined||process.env.NODE_OPTIONS!==undefined)throw Error('Audio resolution unavailable');
 const outside=new Set(Module.globalPaths);for(let parent=dirname(root);;parent=dirname(parent)){outside.add(parent+'/node_modules');if(parent==='/')break;}
 for(const path of outside){try{await lstat(path);throw Error('Audio resolution unavailable');}catch(error){if(!['ENOENT','EACCES'].includes(error.code))throw error;}}
 const before=await verifyTree(root,manifest);
 for(const path of Object.values(entries))if(!manifest.entries.some(row=>row.path===prefix+path&&row.kind==='file'))throw Error('Audio artifact unavailable');
 const modules=Object.fromEntries(await Promise.all(Object.entries(entries).map(async([name,path])=>[name,await import(pathToFileURL(root+'/'+prefix+path))])));
 const after=await verifyTree(root,manifest);for(const [path,pin] of before){const current=after.get(path);if(!current||!pin.every((value,n)=>value===current[n]))throw Error('Audio artifact changed during import');}return modules;
}
