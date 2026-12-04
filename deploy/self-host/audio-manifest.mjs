import { readFile, readdir, lstat, readlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const root = '/opt/ezra-vibes/audio';
const entries = [];
async function visit(path) {
  for (const name of (await readdir(path)).sort()) {
    const file = path + '/' + name;
    const relative = file.slice(root.length + 1);
    const stat = await lstat(file);
    const base = {path:relative,mode:stat.mode & 0o7777};
    if (stat.isDirectory()) {entries.push({...base,kind:'directory'}); await visit(file);}
    else if (stat.isSymbolicLink()) entries.push({...base,kind:'symlink',target:await readlink(file)});
    else if (stat.isFile()) entries.push({...base,kind:'file',bytes:stat.size,sha256:createHash('sha256').update(await readFile(file)).digest('hex')});
    else throw Error('Unexpected staged artifact entry: ' + relative);
  }
}
await visit(root);
await writeFile('/etc/ezra-vibes/audio-artifact.json',JSON.stringify({root,entries}),{mode:0o444});
