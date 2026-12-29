import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createDiscovery,displayCredit,stationMenu} from './discovery.mjs';

test('curation follows the calendar and drops unavailable stations',async()=>{
  assert.equal(stationMenu(new Date('2026-12-16'))[0].genre,'christmas');
  assert.equal(stationMenu(new Date('2026-12-27'))[0].name,'Sunday Slowdown');
  const reads=[];
  const discovery=createDiscovery({database:{async query(sql,params){
    reads.push(params);
    return {rows:[{title:'Example',artist:params[1]||'Shared',hash:'private'}]};
  }},musicRoots:['library'],readCatalogRevisions:async()=>({music:'one'}),baseHints:{},
    stationFilters:{async preview(filter){return {total:filter.genres[0]==='country'?11:0};}}});
  const a=await discovery.home('A',false);
  assert.deepEqual(a.suggestions,[]);
  assert.equal(reads.length,1);
  assert.deepEqual(a.picks,[{name:'Backroads',genre:'country',decade:1990,total:11}]);
  assert.equal((await discovery.home('A',true)).suggestions[0].artist,'A');
  assert.equal((await discovery.home('B',true)).suggestions[0].artist,'B');
  assert.equal(reads.length,3);
  assert.doesNotMatch(JSON.stringify(a),/private/);
});
test('missing credits follow approved content while embedded credits win',()=>{
  const hints={titles:{hash:'My Song'},artists:{hash:'The Artist'}};
  assert.deepEqual(displayCredit({hash:'hash',title:'Untitled audio',artist:null},hints),{title:'My Song',artist:'The Artist'});
  assert.deepEqual(displayCredit({hash:'hash',title:'My Cut',artist:'The Band'},hints),{title:'My Cut',artist:'The Band'});
  assert.equal(displayCredit({hash:'replacement',title:'Untitled audio'},hints).title,'Untitled audio');
});
