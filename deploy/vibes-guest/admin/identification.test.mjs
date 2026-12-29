import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {Readable} from 'node:stream';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assess,classify,enroll,fileCredit} from './identify-evidence.mjs';
import {decide,overlays,page,reviewSection,summary} from './identification.mjs';

const song={hash:'c'.repeat(64),id:'00000000-0000-4000-a000-333333333333',title:'Untitled audio',
  year:1994,duration:200,artist:null,album:null,path:'private/June Creek - Wildflowers.mp3'};
const hit={artist:'June Creek',title:'Wildflowers',id:'00000000-0000-4000-b000-000000000000',duration:201,score:.987};
const suggest=()=>({genres:['country','folk'],basis:'song'});
const genres=tag=>new Set(tag==='unknown'?[]:[tag]);
function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(readFileSync(new URL('../audio-match/queue/schema.sql',import.meta.url),'utf8'));
  enroll(db,[song],{},'first');
  db.prepare("UPDATE jobs SET state='review',candidates=?,fingerprint='secret'").run(JSON.stringify([hit]));
  return db;
}
test('strong matching requires compatible lengths, corroboration and no competing identity',()=>{
  const result=(hits,fields={})=>assess({...song,...fields,candidates:JSON.stringify(hits)},suggest);
  assert.deepEqual(result([hit,{...hit,id:'duplicate'}]).decision,{artist:hit.artist,title:hit.title,id:hit.id,genres:['country','folk']});
  assert.equal(result([hit],{artist:'Someone Else'}).reason,'metadata');
  assert.equal(result([hit],{path:'private/Track 01.mp3'}).reason,'metadata');
  assert.equal(result([{...hit,duration:null}]).reason,'duration');
  assert.equal(result([{...hit,score:.9}]).reason,'weak');
  assert.equal(result([hit,{...hit,artist:'Cover Band'}]).reason,'ambiguous');
  assert.equal(result([{...hit,truncated:true}]).reason,'ambiguous');
});
test('decisions affect station hints by content, preserve earlier evidence and can be undone',t=>{
  const db=fixture(t);
  const base={titles:{existing:'Home'}};
  const view=overlays(db,base),before=view.refresh();
  assert.equal(summary(db).counts.pending,1);
  db.exec('UPDATE control SET paused=1');
  classify(db,suggest);
  assert.equal(summary(db).counts.automatic,0);
  db.exec('UPDATE control SET paused=0');
  classify(db,suggest);
  assert.equal(summary(db).counts.automatic,1);
  assert.ok(view.refresh()>before);
  assert.equal(view.hints.titles[song.hash],hit.title);
  assert.deepEqual(view.hints.reviewed[song.hash],['country','folk']);
  const item=page(db,new URLSearchParams('state=automatic&q=Wildflowers')).items[0];
  assert.doesNotMatch(JSON.stringify(item),/private|secret|cccccccc/);
  decide(db,{...item,action:'reopen'},'owner',genres);
  view.refresh();
  assert.deepEqual(view.hints.titles,base.titles);
  assert.equal(view.hints.reviewed[song.hash],undefined);
  assert.throws(()=>decide(db,{...item,action:'approve',genres:['rock']},'owner',genres),{statusCode:409});
  const pending=page(db,new URLSearchParams()).items[0];
  assert.throws(()=>decide(db,{...pending,action:'approve',recording:'forged',genres:[]},'owner',genres),{statusCode:409});
  assert.throws(()=>decide(db,{...pending,action:'approve',genres:['unknown']},'owner',genres),{statusCode:400});
  decide(db,{...pending,action:'approve',genres:['Rock','country','rock'],recording:hit.id},'owner',genres);
  view.refresh();
  assert.deepEqual(view.hints.reviewed[song.hash],['rock','country']);
  assert.equal(summary(db).counts.tagged,1);
  enroll(db,[],{},'gone');
  view.refresh();
  assert.equal(view.hints.reviewed[song.hash],undefined);
  enroll(db,[{...song,path:'moved/song.mp3'}],{},'back');
  assert.equal(summary(db).counts.approved,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM history').get().n,3);
});
test('retry never auto-accepts a manually reopened result, even for the same fingerprint',t=>{
  const db=fixture(t);
  classify(db,suggest);
  const apply=(action,state)=>decide(db,{...page(db,new URLSearchParams({state})).items[0],action},'owner',genres);
  apply('reopen','automatic');apply('skip','review');apply('reopen','skipped');apply('retry','review');
  assert.equal(summary(db).counts.pending,1);
  db.prepare("UPDATE jobs SET state='review',candidates=?").run(JSON.stringify([hit]));
  classify(db,suggest);
  assert.equal(summary(db).counts.automatic,0);
  assert.equal(page(db,new URLSearchParams()).items[0].reason,'manual');
});
test('owner endpoint rechecks catalog identity, account and profile before saving',async t=>{
  const db=fixture(t);
  db.exec("UPDATE jobs SET state='unmatched',reason='no_match',candidates='[]'");
  const item=page(db,new URLSearchParams('state=unmatched')).items[0];
  const owner={profile_id:'owner'};
  let active=owner,exists=0;
  const section=reviewSection({db,database:{query:async()=>({rowCount:exists})},accounts:{required:async()=>active},genreKeys:genres});
  const save=async(profile='owner')=>{
    const req=Readable.from([Buffer.from(JSON.stringify({...item,action:'approve',genres:['pop']}))]);
    Object.assign(req,{method:'POST',url:'/api/admin/identification',headers:{'content-type':'application/json','x-expected-profile-id':profile}});
    const res={writeHead(c){assert.equal(c,200);},end(){}};
    return section.routes[1].handle(req,res,owner);
  };
  await assert.rejects(save('other'),{statusCode:403});
  await assert.rejects(save(),{statusCode:409});
  exists=1;
  active={profile_id:'other'};
  await assert.rejects(save(),{statusCode:403});
  active=owner;
  await save();
  assert.equal(summary(db).counts.approved,1);
});

test('conflicting audio and file names stay separate, searchable and correctable',t=>{
  const db=fixture(t);
  const original={...hit,title:'Other Song',artist:'Other Band'};
  db.prepare("UPDATE jobs SET candidates=?").run(JSON.stringify([original]));
  classify(db,suggest);
  const get=state=>page(db,new URLSearchParams({state,q:'Wildflowers'})).items[0];
  const row=get('review');
  assert.equal(row.file.conflict,true);
  assert.equal(row.file.artist,'June Creek');
  assert.equal(row.candidates[0].title,'Other Song');
  assert.doesNotMatch(JSON.stringify(row),/private|\.mp3|secret/);
  decide(db,{...row,action:'approve',recording:'file',genres:[],title:'forged'},'owner',genres);
  assert.equal(get('approved').decision.title,'Wildflowers');
  const edit={...get('approved'),action:'approve',recording:'manual',genres:['pop']};
  assert.throws(()=>decide(db,{...edit,title:'',artist:'Not enough'},'owner',genres),{statusCode:400});
  decide(db,{...edit,title:'Wildflowers (Remix)',artist:'June Creek & May'},'owner',genres);
  const view=overlays(db,{});
  view.refresh();
  assert.equal(view.hints.titles[song.hash],'Wildflowers (Remix)');
  assert.equal(view.hints.artists[song.hash],'June Creek & May');
  assert.deepEqual(view.hints.reviewed[song.hash],['pop']);
});

test('related editions can suggest genres but never replace the specific mix or confirm a disputed ID',async t=>{
  const {comparisons,compareResults}=await import('./identify-evidence.mjs');
  const remix={...song,path:'private/June Creek, Ella & Sam - Wildflowers (May Remix).mp3'};
  const original={...hit,hash:'d'.repeat(64),genre:['dance']};
  const result=comparisons([remix,original],[remix],{},tags=>new Set(tags),()=>({genres:[]}));
  const notes=result.advice.get(song.hash);
  assert.equal(notes.reference.audio,false);
  assert.deepEqual(notes.proposal,{basis:'version',genres:['dance']});
  assert.deepEqual(result.supplement,{});
  const wrong={...hit,artist:'Other Act',title:'Other Song'};
  const ranked=compareResults(remix,[wrong,hit],notes);
  assert.equal(ranked.candidates[0].verdict,'version');
  assert.equal(ranked.candidates[1].verdict,'conflict');
  assert.equal(ranked.file.title,'Wildflowers (May Remix)');
  const changed={...remix,title:hit.title,artist:hit.artist,candidates:JSON.stringify([hit])};
  assert.equal(assess(changed,suggest).reason,'metadata');
  const db=fixture(t);
  db.exec("UPDATE jobs SET reason='metadata'");
  const query=new URLSearchParams('comparisons=1');
  assert.equal(page(db,query,new Map()).total,0);
  const comparison=page(db,query,result.advice);
  assert.equal(comparison.total,1);
  assert.doesNotMatch(JSON.stringify(comparison),/private|secret|dddddddd/);
});

test('direct subgenre evidence and overlapping excerpts are separate from review decisions',async t=>{
  const {comparisons}=await import('./identify-evidence.mjs');
  const local={...song,...hit};
  const original={...hit,hash:'d'.repeat(64),genre:['tech house']};
  const make=track=>comparisons([track,original],[track],{[song.hash]:[original.hash]},tags=>new Set(tags),suggest);
  const match=make(local);
  assert.deepEqual(match.supplement[original.hash],['dance','electronic']);
  assert.deepEqual(match.supplement[song.hash],['tech house']);
  assert.equal(match.advice.get(song.hash).reference.audio,true);
  assert.equal(make(song).supplement[song.hash],undefined);
  assert.equal(make({...local,title:'Wildflowers (Demo)'}).supplement[song.hash],undefined);
  const db=fixture(t);
  const view=overlays(db,{});
  view.setSupplement(match.supplement);
  view.refresh();
  classify(db,suggest);
  view.refresh();
  assert.deepEqual(view.hints.reviewed[song.hash],['country','folk']);
});

test('complete tags cannot conceal a conflicting live take, remix, demo or artist on disk',()=>{
  const tagged={...song,artist:hit.artist,title:hit.title,candidates:JSON.stringify([hit])};
  for(const label of ['June Creek - Wildflowers - Live in May','June Creek - Wildflowers [Club Remix]',
    'June Creek - Wildflowers (Demo)','Cover Artist - Wildflowers']) {
    const result=assess({...tagged,path:'private/'+label+'.mp3'},suggest);
    assert.equal(result.reason,'metadata',label);
    assert.equal(result.decision,null);
  }
  assert.equal(assess({...tagged,path:'01. June Creek - Wildflowers.mp3'},suggest).decision.id,hit.id);
  assert.equal(assess({...tagged,path:'01 - June Creek - Wildflowers.mp3'},suggest).decision.id,hit.id);
  assert.equal(fileCredit('01 - Wildflowers.mp3'),null);
  assert.equal(fileCredit('311 - Wildflowers.mp3').artist,'311');
  assert.equal(fileCredit('01 - June Creek - Wildflowers - Live.mp3').title,'Wildflowers - Live');
  assert.equal(assess({...tagged,path:'01.mp3'},suggest).decision.id,hit.id);
});

test('replacing a file at the same path does not pass its manual edits to another recording',t=>{
  const db=fixture(t);
  classify(db,suggest);
  const view=overlays(db,{});
  const row=page(db,new URLSearchParams('state=automatic')).items[0];
  decide(db,{...row,action:'approve',recording:'manual',artist:'Correct Artist',title:'Correct Song',genres:['rock']},'owner',genres);
  const replacement={...song,hash:'f'.repeat(64)};
  enroll(db,[replacement],{},'replacement');
  view.refresh();
  assert.equal(summary(db).counts.approved,0);
  assert.equal(view.hints.titles[replacement.hash],undefined);
  assert.equal(view.hints.reviewed[replacement.hash],undefined);
  enroll(db,[{...song,path:'renamed/song.mp3',album:'Updated tags'}],{},'restored');
  view.refresh();
  assert.equal(view.hints.titles[song.hash],'Correct Song');
  assert.deepEqual(view.hints.reviewed[song.hash],['rock']);
  assert.equal(db.prepare("SELECT count(*) n FROM history WHERE actor='owner'").get().n,1);
});
