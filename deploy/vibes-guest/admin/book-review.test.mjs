import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {Readable} from 'node:stream';
import {cleanCredits,coverJPEG,openReviews,reviewedArtwork,reviewedIndex,reviewPage,reviewSection} from './book-review.mjs';

const sharp=createRequire(new URL('../../../apps/api/package.json',import.meta.url))('sharp');
const book={id:'00000000-0000-4000-8000-000000000001',stamp:'audio',title:'Shared title',author:null,series:null};
const credits={title:'The second volume',author:'A. Writer',series:'A Quartet',position:'2.5',narrator:'A. Reader'};
const open=t=>{const store=openReviews(':memory:');t.after(store.close);return store;};
const local={get:()=>null,available:()=>'missing'};
const database={query:async()=>({rows:[book]})};

test('series positions need a series and sortable numeric values',()=>{
  assert.equal(cleanCredits(credits).position,'2.5');
  for (const bad of [{title:' '},{series:''},{position:'-2'},{position:'NaN'},{position:'1.0001'},{author:'a\nb'}])
    assert.throws(()=>cleanCredits({...credits,...bad}),{statusCode:400});
});

test('edits and covers follow the exact audio and leave the original available',async t=>{
  const store=open(t),page=(rows,query='')=>reviewPage(rows,store,local,new URLSearchParams(query));
  const token=store.token(book), image=Buffer.from('image');
  store.write(book,token,'import','operator',{credits,image,source:'Work cover'});
  assert.equal(page([book],'q=reader').items[0].original.title,book.title);
  assert.equal(page([book],'q=shared').items[0].source,'Work cover');
  assert.equal((await reviewedIndex(store,database,[]))[0].title,credits.title);
  assert.throws(()=>store.write(book,token,'hide','owner'),{statusCode:409});
  const art=reviewedArtwork(store,database,[],local);
  assert.deepEqual((await art.get(book.id)).bytes,image);
  const replaced={...book,stamp:'changed'},other={query:async()=>({rows:[replaced]})};
  assert.equal(await reviewedArtwork(store,other,[],local).get(book.id),null);
  assert.deepEqual(await reviewedIndex(store,other,[]),[]);
  assert.equal(page([replaced],'filter=stale').total,1);
  const act=action=>store.transaction(()=>store.write(book,store.token(book),action,'owner'));
  act('hide');
  assert.equal(await art.get(book.id),null);
  assert.equal(page([book]).counts.missing,1);
  act('undo');
  assert.deepEqual((await art.get(book.id)).bytes,image);
  act('reset');
  assert.equal(page([book]).items[0].credits.title,book.title);
  assert.deepEqual((await art.get(book.id)).bytes,image);
  act('original');
  assert.equal(await art.get(book.id),null);
});

test('series sort, repeated titles, paging and atomic rollback',t=>{
  const store=open(t);
  const books=Array.from({length:13},(_,i)=>({...book,id:String(i+1)}));
  for(const b of books)store.write(b,store.token(b),'save','owner',{credits:{...credits,position:b.id}});
  const page=reviewPage(books,store,local,new URLSearchParams('filter=series&page=1'));
  assert.equal(page.items[0].credits.position,'13');
  assert.equal(page.counts.repeated,13);
  assert.throws(()=>store.transaction(()=>{
    store.write(book,store.token(book),'save','owner',{credits});
    store.write(book,store.token(book),'import','operator',{credits});
  }),{statusCode:409});
  assert.equal(store.version(),13);
});

test('owner writes recheck profile, reject import requests and only accept bounded PNG uploads',async t=>{
  const store=open(t),user={profile_id:'owner'};
  let session=user;
  const accounts={required:async(_req,admin)=>{assert.equal(admin,true);return session;}};
  const {routes}=reviewSection({store,database,roots:[],accounts,local,sharp});
  async function run(method,body,expected='owner'){
    const req=Readable.from([Buffer.isBuffer(body)?body:Buffer.from(JSON.stringify(body))]);
    req.method=method;
    req.url='/api/admin/book-review?id='+book.id+'&token='+store.token(book);
    req.headers={'x-expected-profile-id':expected,'content-type':method==='PUT'?'image/png':'application/json'};
    const res={writeHead(code,headers){assert.equal(code,200);assert.match(headers['Cache-Control'],/no-store/);},end(){}};
    return routes.find(r=>r.method===method).handle(req,res,user);
  }
  const input={id:book.id,token:store.token(book),action:'save',credits};
  await assert.rejects(run('POST',input,'other'),{statusCode:403});
  session={profile_id:'other'};
  await assert.rejects(run('POST',input),{statusCode:403});
  session=user;
  await assert.rejects(run('POST',{...input,action:'import'}),{statusCode:400});
  await run('POST',input);
  await assert.rejects(run('POST',input),{statusCode:409});
  const png=await sharp({create:{width:800,height:400,channels:3,background:'red'}}).png().toBuffer();
  await assert.rejects(run('PUT',Buffer.from('invalid')),{statusCode:400});
  await assert.rejects(coverJPEG(sharp,await sharp(png).resize(40).png().toBuffer(),true),{statusCode:400});
  await run('PUT',png);
  const row=store.current(book);
  const meta=await sharp(store.image(row.cover)).metadata();
  assert.deepEqual([meta.format,meta.width,meta.height],['jpeg',600,300]);
  assert.equal(JSON.parse(row.credits).author,credits.author);
});
