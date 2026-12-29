// Stream each database through the operator. Include committed WAL entries
// without copying open SQLite files or relying on host SQLite versions.
import {DatabaseSync, backup} from 'node:sqlite';
import {createReadStream,createWriteStream} from 'node:fs';
import {link,rm,mkdtemp,readdir} from 'node:fs/promises';
import {pipeline} from 'node:stream/promises';
import {join} from 'node:path';

process.umask(0o077);
const [action,name] = process.argv.slice(2);
const tables = new Map([['state.db','jobs'],['book-reviews.sqlite','decisions']]);
if (!tables.has(name) || !['backup','restore'].includes(action)) throw Error('Invalid review backup request');
const live = join('/queue',name);
const dir = await mkdtemp('/queue/.snapshot-');
const temp = join(dir,'copy');
function check() {
  const db = new DatabaseSync(temp,{readOnly:true});
  try {
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw Error('Invalid review database');
    db.prepare('SELECT 1 FROM '+tables.get(name)+' LIMIT 1').get();
  } finally { db.close(); }
}
try {
  if (action === 'backup') {
    const db = new DatabaseSync(live,{readOnly:true});
    try { await backup(db,temp); } finally { db.close(); }
    check();
    await pipeline(createReadStream(temp),process.stdout);
  } else {
    if ((await readdir('/queue')).some(file=>file===name || file.startsWith(name+'-')))
      throw Error('Restore requires an unused reviews volume');
    await pipeline(process.stdin,createWriteStream(temp,{flags:'wx'}));
    check();
    await link(temp,live);
  }
} finally { await rm(dir,{recursive:true,force:true}); }
