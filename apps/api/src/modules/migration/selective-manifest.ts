import {createHash} from 'node:crypto';

/** Local-only identity and reference validator. No database, filesystem, media,
 * artwork, credentials, network transfer, encryption or import is performed. */
export class SelectiveManifestError extends Error {constructor(){super('Selective migration input is invalid or ambiguous');}}
type Obj=Record<string,unknown>;
type Seed={kind:'artist';artistId:string}|{kind:'playlist';playlistId:string}|{kind:'mood';moodKey:string};
type Pair={sourceId:string;targetId:string};
type PortablePayload={profiles:Pair[];artists:Pair[];media:Array<Pair&{contentHash:string;kind:string;sourceContextId:string}>;books:Pair[];chapters:Array<Pair&{bookId:string;mediaId:string;sortOrder:number;segmentKind:string;sampleRate:number|null;startSample:number;endSample:number|null}>;playlists:Array<Pair&{ownerId:string;provenance:{stationId:string;seedKey:string}|null}>;playlistItems:Array<{playlistId:string;position:number;mediaId:string}>;stations:Array<{sourceId:string;id:string;ownerId:string;seed:Seed;seedKey:string}>;feedback:Array<{ownerId:string;seed:Seed;seedKey:string;mediaId:string;vote:'up'|'down'}>};
type Counts=Record<keyof PortablePayload,number>;
export type SelectiveManifest={version:1;snapshotAt:string;schemaRevision:string;schemaDigest:string;appRevision:string;counts:Counts;payloadSha256:string;manifestSha256:string};
export type SelectiveBundle={manifest:SelectiveManifest;payload:PortablePayload};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest=/^[0-9a-f]{64}$/;
const revision=/^[a-zA-Z0-9._-]{1,128}$/;
const moods=new Set(['calm','energetic','focused','melancholy','romantic','upbeat','unclassified']);
const fail=():never=>{throw new SelectiveManifestError();};
function object(value:unknown,keys:readonly string[]):Obj{
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.getPrototypeOf(value)!==Object.prototype||Object.getOwnPropertySymbols(value).length)return fail();
 const descriptors=Object.getOwnPropertyDescriptors(value);if(Object.keys(descriptors).sort().join()!==[...keys].sort().join()||Object.values(descriptors).some(d=>!d.enumerable||!('value' in d)))return fail();return value as Obj;
}
function identifier(value:unknown):string {if(typeof value!=='string'||!uuid.test(value))return fail();return value;}
function integer(value:unknown):number {if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)return fail();return value;}
function int32(value:unknown):number {const number=integer(value);if(number>2147483647)return fail();return number;}
function array(value:unknown):unknown[]{
 if(!Array.isArray(value)||value.length>100000||Object.getOwnPropertySymbols(value).length)return fail();
 const names=Object.getOwnPropertyNames(value);if(names.length!==value.length+1||names.at(-1)!=='length'||names.slice(0,-1).some((name,index)=>name!==String(index)))return fail();
 for(let index=0;index<value.length;index++){const descriptor=Object.getOwnPropertyDescriptor(value,String(index));if(!descriptor?.enumerable||!('value' in descriptor))return fail();}return value;
}
function canonical(value:unknown):string {
 let remaining=32*1024*1024,nodes=0;const active=new Set<object>();
 const append=(part:string)=>{remaining-=Buffer.byteLength(part,'utf8');if(remaining<0)return fail();return part;};
 const visit=(item:unknown,depth:number):string=>{
  if(++nodes>2000000||depth>16)return fail();
  if(item===null||typeof item==='boolean')return append(JSON.stringify(item));
  if(typeof item==='number'){if(!Number.isSafeInteger(item)||item<0)return fail();return append(JSON.stringify(item));}
  if(typeof item==='string'){if(item.length>1024)return fail();return append(JSON.stringify(item));}
  if(!item||typeof item!=='object'||active.has(item)||Object.getOwnPropertySymbols(item).length)return fail();
  active.add(item);
  try{
   if(Array.isArray(item)){array(item);append('[]');const values=item.map(child=>visit(child,depth+1));remaining-=Math.max(0,values.length-1);if(remaining<0)return fail();return `[${values.join(',')}]`;}
   if(Object.getPrototypeOf(item)!==Object.prototype)return fail();const descriptors=Object.getOwnPropertyDescriptors(item),keys=Object.keys(descriptors).sort();if(keys.length>100||Object.values(descriptors).some(d=>!d.enumerable||!('value' in d)))return fail();append('{}');const values=keys.map(key=>{if(key.length>128)return fail();return `${append(JSON.stringify(key))}${append(':')}${visit(descriptors[key]!.value,depth+1)}`;});remaining-=Math.max(0,values.length-1);if(remaining<0)return fail();return `{${values.join(',')}}`;
  }finally{active.delete(item);}
 };
 return visit(value,0);
}
function mapping(items:unknown[],fields:readonly string[]=[]):{rows:Obj[];map:Map<string,string>}{
 const rows:Obj[]=[],map=new Map<string,string>(),targets=new Set<string>();
 for(const value of items){const row=object(value,['sourceId','targetId',...fields]),source=identifier(row.sourceId),target=identifier(row.targetId);if(map.has(source)||targets.has(target))return fail();map.set(source,target);targets.add(target);rows.push(row);}
 return {rows,map};
}
function mapped(map:Map<string,string>,value:unknown):string {const id=identifier(value),target=map.get(id);return target??fail();}
function unique(set:Set<string>,key:string){if(set.has(key))fail();set.add(key);}
/** Validates a small allowlist of portable identity/reference records only. */
export function buildSelectiveManifest(input:unknown):SelectiveBundle{
 const data=object(input,['snapshotAt','schemaRevision','schemaDigest','appRevision','profiles','artists','media','books','chapters','playlists','playlistItems','stations','feedback']);
 if(typeof data.snapshotAt!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(data.snapshotAt)||!Number.isFinite(Date.parse(data.snapshotAt))||new Date(data.snapshotAt).toISOString()!==data.snapshotAt||typeof data.schemaRevision!=='string'||!revision.test(data.schemaRevision)||typeof data.schemaDigest!=='string'||!digest.test(data.schemaDigest)||typeof data.appRevision!=='string'||!revision.test(data.appRevision))return fail();
 const inputs=['profiles','artists','media','books','chapters','playlists','playlistItems','stations','feedback'] as const;
 const lists=Object.fromEntries(inputs.map(name=>[name,array(data[name])] )) as Record<typeof inputs[number],unknown[]>;
 if(inputs.reduce((sum,name)=>sum+lists[name].length,0)>100000)return fail();
 const profiles=mapping(lists.profiles),artists=mapping(lists.artists),media=mapping(lists.media,['contentHash','kind','sourceContextId']),books=mapping(lists.books),chapters=mapping(lists.chapters,['bookSourceId','mediaSourceId','sortOrder','segmentKind','sampleRate','startSample','endSample']),playlists=mapping(lists.playlists,['ownerSourceId','provenance']),stations=mapping(lists.stations,['ownerSourceId','seed','seedKey']);
 const hashes=new Set<string>(),mediaKind=new Map<string,string>();
 const mediaRows=media.rows.map(row=>{if(typeof row.contentHash!=='string'||!digest.test(row.contentHash)||row.kind!=='track'&&row.kind!=='audiobook')return fail();unique(hashes,row.contentHash);mediaKind.set(identifier(row.sourceId),row.kind);return {sourceId:identifier(row.sourceId),targetId:identifier(row.targetId),contentHash:row.contentHash,kind:row.kind,sourceContextId:identifier(row.sourceContextId)};});
 const pairs=(rows:Obj[]):Pair[]=>rows.map(row=>({sourceId:identifier(row.sourceId),targetId:identifier(row.targetId)}));
 const playlistOwner=new Map<string,string>();for(const row of playlists.rows)playlistOwner.set(identifier(row.sourceId),identifier(row.ownerSourceId));
 const remapSeed=(value:unknown,owner:unknown):{seed:Seed;sourceKey:string;targetKey:string}=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return fail();const kind=(value as Obj).kind;
  if(kind==='artist'){const row=object(value,['kind','artistId']),id=identifier(row.artistId),target=mapped(artists.map,id);return {seed:{kind:'artist',artistId:target},sourceKey:`artist:${id}`,targetKey:`artist:${target}`};}
  if(kind==='playlist'){const row=object(value,['kind','playlistId']),id=identifier(row.playlistId),target=mapped(playlists.map,id);if(playlistOwner.get(id)!==identifier(owner))return fail();return {seed:{kind:'playlist',playlistId:target},sourceKey:`playlist:${id}`,targetKey:`playlist:${target}`};}
  if(kind==='mood'){const row=object(value,['kind','moodKey']);if(typeof row.moodKey!=='string'||!moods.has(row.moodKey))return fail();return {seed:{kind:'mood',moodKey:row.moodKey},sourceKey:`mood:${row.moodKey}`,targetKey:`mood:${row.moodKey}`};}
  return fail();
 };
 const stationBySource=new Map<string,{owner:string;sourceKey:string;targetKey:string;targetId:string}>();
 const stationRows=stations.rows.map(row=>{const sourceId=identifier(row.sourceId),owner=identifier(row.ownerSourceId),ownerId=mapped(profiles.map,owner),seed=remapSeed(row.seed,owner);if(row.seedKey!==seed.sourceKey)return fail();stationBySource.set(sourceId,{owner,sourceKey:seed.sourceKey,targetKey:seed.targetKey,targetId:identifier(row.targetId)});return {sourceId,id:identifier(row.targetId),ownerId,seed:seed.seed,seedKey:seed.targetKey};});
 const playlistRows=playlists.rows.map(row=>{const owner=identifier(row.ownerSourceId),ownerId=mapped(profiles.map,owner);let provenance:null|{stationId:string;seedKey:string}=null;if(row.provenance!==null){const p=object(row.provenance,['stationSourceId','seedKey']),station=stationBySource.get(identifier(p.stationSourceId));if(!station||station.owner!==owner||p.seedKey!==station.sourceKey)return fail();provenance={stationId:station.targetId,seedKey:station.targetKey};}return {sourceId:identifier(row.sourceId),targetId:identifier(row.targetId),ownerId,provenance};});
 const positions=new Set<string>(),playlistItems=lists.playlistItems.map(value=>{const row=object(value,['playlistSourceId','position','mediaSourceId']),playlistId=mapped(playlists.map,row.playlistSourceId),position=int32(row.position),source=identifier(row.mediaSourceId),mediaId=mapped(media.map,source);if(mediaKind.get(source)!=='track')return fail();unique(positions,`${playlistId}:${position}`);return {playlistId,position,mediaId};});
 const segments=new Set<string>(),chapterOrders=new Set<string>(),chapterRows=chapters.rows.map(row=>{const bookId=mapped(books.map,row.bookSourceId),source=identifier(row.mediaSourceId),mediaId=mapped(media.map,source),start=integer(row.startSample),sortOrder=int32(row.sortOrder);if(mediaKind.get(source)!=='audiobook')return fail();let sampleRate:null|number=null,endSample:null|number=null;if(row.segmentKind==='whole_file'){if(row.sampleRate!==null||start!==0||row.endSample!==null)return fail();}else if(row.segmentKind==='embedded'){sampleRate=integer(row.sampleRate);if(sampleRate<1||sampleRate>768000)return fail();if(row.endSample!==null){endSample=integer(row.endSample);if(endSample<=start)return fail();}}else return fail();unique(segments,`${bookId}:${mediaId}:${start}`);unique(chapterOrders,`${bookId}:${sortOrder}`);return {sourceId:identifier(row.sourceId),targetId:identifier(row.targetId),bookId,mediaId,sortOrder,segmentKind:row.segmentKind as string,sampleRate,startSample:start,endSample};});
 const ordered=[...chapterRows].sort((a,b)=>a.bookId.localeCompare(b.bookId)||a.mediaId.localeCompare(b.mediaId)||a.startSample-b.startSample);
 for(let i=1;i<ordered.length;i++){const a=ordered[i-1]!,b=ordered[i]!;if(a.bookId===b.bookId&&a.mediaId===b.mediaId&&(a.sampleRate!==b.sampleRate||a.endSample===null||a.endSample>b.startSample))return fail();}
 const votes=new Set<string>(),feedback=lists.feedback.map(value=>{const row=object(value,['ownerSourceId','seed','seedKey','mediaSourceId','vote']),owner=identifier(row.ownerSourceId),ownerId=mapped(profiles.map,owner),seed=remapSeed(row.seed,owner),source=identifier(row.mediaSourceId),mediaId=mapped(media.map,source);if(row.seedKey!==seed.sourceKey||mediaKind.get(source)!=='track'||row.vote!=='up'&&row.vote!=='down')return fail();unique(votes,`${ownerId}:${seed.targetKey}:${mediaId}`);return {ownerId,seed:seed.seed,seedKey:seed.targetKey,mediaId,vote:row.vote as 'up'|'down'};});
 const payload:PortablePayload={profiles:pairs(profiles.rows),artists:pairs(artists.rows),media:mediaRows,books:pairs(books.rows),chapters:chapterRows,playlists:playlistRows,playlistItems,stations:stationRows,feedback};
 const encoded=canonical(payload);if(Buffer.byteLength(encoded,'utf8')>32*1024*1024)return fail();const counts=Object.fromEntries(inputs.map(name=>[name,payload[name].length])) as Counts;
 const core={version:1 as const,snapshotAt:data.snapshotAt,schemaRevision:data.schemaRevision,schemaDigest:data.schemaDigest,appRevision:data.appRevision,counts,payloadSha256:createHash('sha256').update(encoded).digest('hex')};
 return {manifest:{...core,manifestSha256:createHash('sha256').update(canonical(core)).digest('hex')},payload};
}
/** Integrity comparison only: no authenticity, import safety or target validation. */
export function verifySelectiveManifest(bundle:SelectiveBundle):boolean{
 try{const outer=object(bundle,['manifest','payload']),manifest=object(outer.manifest,['version','snapshotAt','schemaRevision','schemaDigest','appRevision','counts','payloadSha256','manifestSha256']),payload=object(outer.payload,['profiles','artists','media','books','chapters','playlists','playlistItems','stations','feedback']),counts=object(manifest.counts,Object.keys(payload));
  if(manifest.version!==1||typeof manifest.payloadSha256!=='string'||!digest.test(manifest.payloadSha256)||typeof manifest.manifestSha256!=='string'||!digest.test(manifest.manifestSha256))return false;
  const {manifestSha256,...core}=manifest;if(createHash('sha256').update(canonical(core)).digest('hex')!==manifestSha256)return false;
  let total=0;for(const key of Object.keys(payload)){if(!Array.isArray(payload[key])||payload[key].length>100000||payload[key].length!==counts[key])return false;total+=payload[key].length;}if(total>100000)return false;
  const encoded=canonical(payload);return Buffer.byteLength(encoded,'utf8')<=32*1024*1024&&createHash('sha256').update(encoded).digest('hex')===manifest.payloadSha256;
 }catch{return false;}
}
