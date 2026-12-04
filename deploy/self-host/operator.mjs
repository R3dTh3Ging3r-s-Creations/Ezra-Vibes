// Runs only in the one-off Compose operator. Serving processes use separate logins.
import { randomBytes, randomUUID, pbkdf2Sync, createHash, createHmac } from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline/promises';
import {Writable} from 'node:stream';
import pg from '../audio/apps/api/node_modules/pg/esm/index.mjs';
import {migrate} from '../audio/apps/api/dist/db/migrate.js';
import {Scanner} from '../audio/apps/api/dist/modules/library/scanner.js';
import {MediaRepository} from '../audio/apps/api/dist/db/repositories/media-repository.js';
import {IdentityReconciler} from '../audio/apps/api/dist/modules/library/identity-reconciler.js';
import {BookRepository} from '../audio/apps/api/dist/modules/audiobooks/book-repository.js';
import {libraryRootsFromEnvironment,createAudiobookReconcileHook} from '../audio/apps/api/dist/modules/library/library-config.js';
import {LibraryMediaAdmission} from '../audio/apps/api/dist/modules/library/media-admission.js';
import {assertNoPendingPublication} from '../audio/apps/api/dist/modules/uploads/publication-reservations.js';
import {hashPassword,normalizedEmail,normalizedUsername} from '../guest/accounts/password.mjs';

const secret = async path => (await readFile(path,'utf8')).trim();
const files = {vibes_scan:'scan-db-url',vibes_web_auth:'auth-db-url',vibes_media:'database-url'};
const grouping = ['owner','publisher','operator','invalidator'].map(suffix=>'ezra_audio_grouping_'+suffix);
const config = '/etc/ezra-vibes/';
function scram(password) {
  const salt = randomBytes(16), salted = pbkdf2Sync(password,salt,4096,32,'sha256');
  const key = label => createHmac('sha256',salted).update(label).digest();
  return 'SCRAM-SHA-256$4096:'+salt.toString('base64')+'$'+createHash('sha256').update(key('Client Key')).digest('base64')+':'+key('Server Key').toString('base64');
}
async function transaction(pool, body) {
  const db=await pool.connect();
  try {await db.query('BEGIN');await body(db);await db.query('COMMIT');}
  catch(error){await db.query('ROLLBACK').catch(()=>{});throw error;}
  finally{db.release();}
}
async function install(pool) {
  await transaction(pool, async db => {
    await db.query('SELECT pg_advisory_xact_lock(121005,56)');
    for(const role of [...grouping,...Object.keys(files)]) {
      const login=Object.hasOwn(files,role);
      const {rows:[present]}=await db.query('SELECT rolcanlogin, rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls AS elevated FROM pg_roles WHERE rolname=$1',[role]);
      if(present && (present.elevated || present.rolcanlogin!==login))throw Error('Unexpected database role attributes for '+role);
      if(!present)await db.query('CREATE ROLE '+role+(login?' LOGIN':' NOLOGIN')+' NOINHERIT');
      if(login){
        const url=new URL(await secret(config+files[role]));
        if(url.username!==role || !/^[0-9a-f]{64}$/.test(url.password))throw Error('Invalid password file for '+role);
        await db.query("ALTER ROLE "+role+" PASSWORD '"+scram(url.password)+"'");
      }
    }
  });
  await migrate(pool);
  const auth=(await readFile(new URL('../guest/operator/grants.sql',import.meta.url),'utf8')).replaceAll(':database','vibes');
  const media=await readFile(new URL('./media-grants.sql',import.meta.url),'utf8');
  await transaction(pool, async db=>{await db.query(auth);await db.query(media);});
  console.log('Database migrations and application grants verified.');
}
async function password(stdin) {
  if(stdin){
    if(process.stdin.isTTY)throw Error('Redirect a private one-line password file when using --password-stdin.');
    let raw='';
    for await(const chunk of process.stdin){raw+=chunk.toString();if(raw.length>1024)throw Error('Password input too long.');}
    const value=raw.replace(/\r?\n$/,'');
    if(/[\r\n]/.test(value))throw Error('Expected one line.');
    return value;
  }
  if(!process.stdin.isTTY)throw Error('Use a private interactive terminal or --password-stdin.');
  const hidden=new Writable({write(_chunk,_enc,done){done();}});
  const reader=createInterface({input:process.stdin,output:hidden,terminal:true});
  try{
    process.stdout.write('Password (15–128 characters): ');
    const value=await reader.question('');
    process.stdout.write('\nConfirm password: ');
    if(value!==await reader.question(''))throw Error('Passwords differ.');
    return value;
  }finally{reader.close();process.stdout.write('\n');}
}
async function owner(pool,action,args){
  const stdin=args.at(-1)==='--password-stdin';
  if(stdin)args.pop();
  if(args.length!==(action==='owner'?2:1))throw Error('Use owner USERNAME EMAIL or recover USERNAME.');
  const [name,email]=args, key=normalizedUsername(name);
  const contact=action==='owner'?normalizedEmail(email):null;
  const verifier=await hashPassword(await password(stdin));
  await transaction(pool,async db=>{
    await db.query('SELECT pg_advisory_xact_lock(121005,51)');
    const {rows:[bound]}=await db.query('SELECT profile_id FROM vibes_auth.owner_binding');
    let id,rev;
    if(action==='owner'){
      if(bound)throw Error('An owner already exists.');
      id=randomUUID();rev=1;
      await db.query("INSERT INTO profiles(id,issuer,subject,role) VALUES($1,'urn:vibes:local',$1::uuid::text,'admin')",[id]);
      await db.query('INSERT INTO vibes_auth.accounts(profile_id,username,email,verifier) VALUES($1,$2,$3,$4)',[id,name,contact,verifier]);
      await db.query('INSERT INTO vibes_auth.owner_binding(profile_id) VALUES($1)',[id]);
    }else{
      id=bound?.profile_id;
      const {rows:[changed]}=await db.query('UPDATE vibes_auth.accounts SET verifier=$3,enabled=true,generation=generation+1,revision=revision+1 WHERE profile_id=$1 AND username_key=$2 RETURNING revision',[id,key,verifier]);
      if(!changed)throw Error('Bound owner username did not match.');
      rev=changed.revision;
      await db.query('DELETE FROM vibes_auth.sessions WHERE profile_id=$1',[id]);
    }
    await db.query('INSERT INTO vibes_auth.audit(actor,target,action,result_revision) VALUES($1,$1,$2,$3)',[id,action==='owner'?'bootstrap':'recover',rev]);
  });
  console.log('Owner account ready.');
}
async function scan(pool){
  const roots=libraryRootsFromEnvironment({MEDIA_LIBRARY_ROOTS_FILE:config+'library-roots.json'});
  if(roots?.length!==2)throw Error('Invalid music and audiobook roots.');
  const {rows:[owner]}=await pool.query("SELECT id FROM profiles WHERE role='admin'");
  if(!owner)throw Error('Create the first owner before scanning.');
  const reconcile=new IdentityReconciler(new MediaRepository(pool),owner.id,createAudiobookReconcileHook(roots,new BookRepository(pool)));
  const admission=new LibraryMediaAdmission(pool);
  for(const root of roots){
    const report=await admission.run(async client=>{
      await assertNoPendingPublication(client,root.id);
      return new Scanner({roots,collectAudiobookCredits:true,reconcile:(id,items,progress)=>reconcile.reconcile(id,items,progress,client)}).scanRoot(root.id);
    });
    console.log(root.id,JSON.stringify(report));
  }
}
async function main(){
  const [command,...args]=process.argv.slice(2);
  if(!['owner','recover','migrate','scan'].includes(command) || (['scan','migrate'].includes(command)&&args.length))throw Error('Commands: migrate, owner USERNAME EMAIL, recover USERNAME, scan.');
  const connectionString=command==='scan'?await secret(config+files.vibes_scan):'postgresql://postgres:'+encodeURIComponent(await secret('/run/secrets/postgres-password'))+'@db:5432/vibes';
  const pool=new pg.Pool({connectionString,max:2,connectionTimeoutMillis:10000});
  try{
    if(command==='migrate')await install(pool);
    else if(command==='scan')await scan(pool);
    else await owner(pool,command,args);
  }finally{await pool.end();}
}
main().catch(e=>{ console.error('Vibes operator:',e.message.replace(/postgres(?:ql)?:\/\/[^\s]+/gi,'[database URL]')); process.exitCode=1;});
