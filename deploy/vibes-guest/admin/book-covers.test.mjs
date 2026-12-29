import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,open,rm,writeFile,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {bookCovers,buildJackets,coverPlan,pinnedPicture} from './book-covers.mjs';

const sharp=createRequire(new URL('../../../apps/api/package.json',import.meta.url))('sharp');
const ref=bytes=>'embedded-sha256:'+createHash('sha256').update(bytes).digest('hex');
const fixture=Buffer.from([255,216,255,...Buffer.from('pinned image data')]);
const row={id:'file',book:'alpha',eligible:true,path:'Author/Book/Disc 1/1.mp3',reference:ref(fixture),bytes:fixture.length};
const root={id:'books',kind:'audiobook',purpose:'library',canonicalPath:'/books',mountPath:'/books',expectedFilesystemUuid:'fafa'};
const directory=async t=>{
  const dir=await mkdtemp(join(tmpdir(),'vibes-book-covers-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return dir;
};

test('only book-owned folders supply images, including parents of disc folders',()=>{
  const find=coverPlan([row,{...row,book:'beta',path:'Author/Another/1.mp3'},{...row,eligible:false,path:'Unknown/2.mp3'}]);
  assert.equal(find('Author/Book/CoVer.JPG').row.book,'alpha');
  assert.equal(find('Author/Book/Disc 1/folder.png').row.book,'alpha');
  assert.equal(find(row.path).prefix,null);
  for (const path of ['Author/cover.jpg','cover.jpg','Author/Book/../cover.jpg','Unknown/front.jpg','Author/Book/photo.png']) assert.equal(find(path),undefined);
  assert.equal(coverPlan([row,{...row,book:null,path:'Author/Book/2.mp3'}])('Author/Book/cover.jpg'),undefined);
});

test('a large file needs only bounded reads, with exact embedded bytes and digest',async t=>{
  const handle=await open(join(await directory(t),'long'),'w+');
  t.after(()=>handle.close());
  const size=2**32+120;
  await handle.write(fixture,0,fixture.length,size-fixture.length);
  let read=0;
  const counter={read(...args){read+=args[2];return handle.read(...args);}};
  assert.deepEqual(await pinnedPicture(counter,size,fixture.length,ref(fixture)),fixture);
  assert(read<600000);
  assert.equal(await pinnedPicture(handle,size,fixture.length,ref('changed')),null);
  assert.equal(await pinnedPicture(handle,size,fixture.length-1,ref(fixture)),null);
  assert.equal(await pinnedPicture(handle,size,9*1024**2,ref(fixture)),null);
});

test('MP4 seeks past extended mdat and chapter tables, skipping unrelated pictures',async t=>{
  function box(type,...data) {
    const blob=Buffer.concat([Buffer.alloc(4),Buffer.from(type),...data]);
    blob.writeUInt32BE(blob.length);
    return blob;
  }
  const large=Buffer.alloc(16);
  large.writeUInt32BE(1);large.write('mdat',4);large.writeBigUInt64BE(2n**32n,8);
  const header=box('ftyp',Buffer.from('M4B '));
  const art=box('covr',box('data',Buffer.alloc(8),fixture));
  const tail=box('moov',box('trak',Buffer.alloc(300000)),box('udta',box('meta',Buffer.alloc(4),box('ilst',art))),box('free',Buffer.alloc(300000)));
  const h=await open(join(await directory(t),'test'),'w+');
  t.after(()=>h.close());
  await h.write(Buffer.concat([header,large]));
  const offset=header.length+2**32;
  await h.write(tail,0,tail.length,offset);
  assert.deepEqual(await pinnedPicture(h,offset+tail.length,fixture.length,ref(fixture)),fixture);
  await h.write(Buffer.alloc(8,255),0,8,header.length+8);
  assert.equal(await pinnedPicture(h,offset+tail.length,fixture.length,ref(fixture)),null);
});

test('a verified sidecar wins, scales without cropping, and stays private after a remap',async t=>{
  const path=join(await directory(t),'jacket.png');
  await writeFile(path,await sharp({create:{width:800,height:1200,channels:3,background:'blue'}}).png().toBuffer());
  const device=(await stat(path)).dev;
  let valid=true, current=true, closed=0;
  const union={async open(){return {
    async *walk(){yield {path,device,parts:['Author','Book','cover.png']};},
    async validateInventory(){if (!valid) throw Error('changed');},
    async close(){closed++;}
  };}};
  const database={async query(sql,params){
    if(params.length===2) return {rows:[row]};
    assert.equal(params[6],'Author/Book/');
    return {rows:current?[{}]:[]};
  }};
  const options={roots:[root],union,sharp,database,readCatalogRevisions:async()=>({audiobooks:'v1'}),legacy:{get:async()=>null}};
  const service=bookCovers(options);
  let first;
  for(let i=0;i<100&&!first;i++){
    await new Promise(resolve=>setTimeout(resolve,10));
    first=await service.get('alpha');
  }
  assert.equal(first.mime,'image/jpeg');
  const info=await sharp(first.bytes).metadata();
  assert.deepEqual([info.width,info.height],[400,600]);
  current=false;
  assert.equal(await service.get('alpha'),null);
  valid=false;
  await assert.rejects(buildJackets(options),/changed/);
  assert.equal(closed,2);
});
