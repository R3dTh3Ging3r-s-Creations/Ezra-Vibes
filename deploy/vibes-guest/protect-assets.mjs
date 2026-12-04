// Expand the Caddy owner matcher from the emitted graph. Include CSS and split
// dependencies that only the owner console uses; shared player assets stay public.
import {readFile, writeFile, unlink} from 'node:fs/promises';
import {join} from 'node:path';
const [dist, config] = process.argv.slice(2);
const manifestPath = join(dist,'.vite/manifest.json');
const manifest = JSON.parse(await readFile(manifestPath,'utf8'));
const owner='src/admin/VibesAdminShell.tsx';
if (!manifest[owner]) throw Error('Missing private console entry');
function files(roots, skipOwner) {
  const visited=new Set(), result=new Set();
  function walk(key) {
    if (visited.has(key) || (skipOwner && key===owner)) return;
    visited.add(key);
    const chunk=manifest[key];
    if (!chunk) throw Error('Incomplete asset manifest');
    for (const file of [chunk.file,...(chunk.css??[]),...(chunk.assets??[])]) result.add(file);
    for (const key of [...(chunk.imports??[]),...(chunk.dynamicImports??[])]) walk(key);
  }
  roots.forEach(walk);
  return result;
}
const privateFiles=files([owner],false);
const publicFiles=files(Object.keys(manifest).filter(key=>manifest[key].isEntry),true);
if (!publicFiles.size || publicFiles.has(manifest[owner].file)) throw Error('Invalid console asset boundary');
const paths=[...privateFiles].filter(file=>!publicFiles.has(file));
if (!paths.length || paths.some(file=>!/^assets\/[\w./-]+$/.test(file))) throw Error('Unexpected private asset name');
const marker='@adminAssets path /assets/vibes-admin/* /assets/LocalAccounts-*';
const caddy=await readFile(config,'utf8');
if (!caddy.includes(marker)) throw Error('Missing private asset matcher');
const publicMarker='path /assets/*';
if (!caddy.includes(publicMarker)) throw Error('Missing public asset matcher');
const publicPaths=[...publicFiles].filter(file=>file.startsWith('assets/'));
if (!publicPaths.length || publicPaths.some(file=>!/^assets\/[\w./-]+$/.test(file))) throw Error('Unexpected public asset name');
await writeFile(config,caddy
  .replace(marker,marker+' '+paths.map(file=>'/'+file).join(' '))
  .replace(publicMarker,'path '+publicPaths.map(file=>'/'+file).join(' ')));
await unlink(manifestPath);
