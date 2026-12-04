import type {Pool} from 'pg';
import type {MusicAlbumSummary,MusicTrackSummary} from '../../db/repositories/media-repository.js';
import {isUuid} from './playlists.js';
import type {DiscoveredCompilation} from './catalog-compilations.js';

type Part={id:string;disc:number};
type Edition={label:string;parts:Part[]};
type CompilationEvidence={year:string;artworkReference:string};
type Collection={title:string;editions:Edition[];compilation?:CompilationEvidence};
type Row=MusicTrackSummary & {disc:number|null;number:number|null;albumArtistId?:string|null;year?:string|null};
const maxTracks=400;
const text=(value:unknown):value is string=>typeof value==='string'&&value.trim()===value&&value.length>0&&value.length<=180&&!/[\p{Cc}\p{Cf}]/u.test(value);
const pk=(n:unknown):n is number=>Number.isSafeInteger(n)&&Number(n)>0&&Number(n)<=999;
export type AlbumCollectionCard=MusicAlbumSummary & {discCount:number;editionCount:number};
export type AlbumCollectionDetail={
 title:string;activeEdition:string;focusDisc:number;editions:{id:string;label:string}[];
 discs:{number:number;tracks:MusicTrackSummary[]}[];
};

function parse(input:string):Collection[]{
 if(Buffer.byteLength(input)>32768)throw new Error('Oversized album collections');
 const parsed=JSON.parse(input) as unknown, all=new Set<string>();
 if(!Array.isArray(parsed)||parsed.length>24)throw new Error('Invalid album collections');
 return parsed.map(value=>{
  if(!text(value?.title)||!Array.isArray(value?.editions)||!value.editions.length||value.editions.length>8)throw new Error('Invalid album collection');
  if(value.kind!==undefined&&value.kind!=='compilation')throw new Error('Unknown collection kind');
  let compilation:CompilationEvidence|undefined;
  if(value.kind==='compilation'){
   if(value.editions.length!==1||typeof value.year!=='string'||!/^\d{4}$/.test(value.year)||
     typeof value.artworkReference!=='string'||!/^embedded-sha256:[0-9a-f]{64}$/.test(value.artworkReference))throw new Error('Invalid compilation evidence');
   compilation={year:value.year,artworkReference:value.artworkReference};
  }
  const labels=new Set<string>();let partsCount=0;
  const editions:Edition[]=value.editions.map((edition:Edition)=>{
   if(!text(edition?.label)||labels.has(edition.label)||!Array.isArray(edition?.parts)||!edition.parts.length||edition.parts.length>(compilation?128:24))throw new Error('Invalid edition');
   labels.add(edition.label);const discs=new Set<number>();
   return {label:edition.label,parts:edition.parts.map(part=>{
    const id=typeof part?.id==='string'?part.id.toLowerCase():'';
    if(!isUuid(id)||all.has(id)||!pk(part?.disc)||(!compilation&&discs.has(part.disc))||++partsCount>(compilation?128:32))throw new Error('Invalid album part');
    all.add(id);discs.add(part.disc);return{id,disc:part.disc};
   }).sort((a,b)=>a.disc-b.disc)};
  });
  if(partsCount<2)throw new Error('No other album parts');
  return {title:value.title,editions,compilation};
 });
}

export function makeAlbumCollections(db:Pick<Pool,'query'>,input:string|undefined,
 readDiscovered?:()=>Promise<DiscoveredCompilation[]>) {
 if(input===undefined&&!readDiscovered)return undefined;
 let collections:Collection[]=[];
 if(input!==undefined)try{collections=parse(input);}catch{if(!readDiscovered)return undefined;}
 const configured=new Map<string,Collection>();
 for(const group of collections)for(const e of group.editions)for(const part of e.parts)configured.set(part.id,group);
 let last:DiscoveredCompilation[]|undefined;
 let index=configured;
 async function collectionIndex(){
  if(!readDiscovered)return configured;
  const snapshot=await readDiscovered();
  if(snapshot===last)return index;
  const next=new Map(configured);
  for(const raw of snapshot){
   let group:Collection;
   try{group=parse(JSON.stringify([raw]))[0]!;}catch{continue;}
   const parts=group.editions.flatMap(e=>e.parts);
   if(parts.some(p=>next.has(p.id)))continue;
   for(const part of parts)next.set(part.id,group);
  }
  last=snapshot;index=next;
  return index;
 }

 async function resolve(group:Collection){
  const parts=group.editions.flatMap(edition=>edition.parts);
  const {rows}=await db.query<Row>(`
   SELECT m.id,m.effective_music_title AS title,m.artist_id AS "artistId",m.album_id AS "albumId",
     a.name AS artist,b.title AS album,b.artist_id AS "albumArtistId",m.availability,m.metadata->>'year' AS year,
     CASE WHEN jsonb_typeof(m.metadata->'duration')='number' THEN (m.metadata->>'duration')::double precision END AS "durationSeconds",
     CASE WHEN (m.metadata->'artwork'->0->>'reference') ~ '^embedded-sha256:[0-9a-f]{64}$' THEN m.metadata->'artwork'->0->>'reference' END AS "artworkReference",
     CASE WHEN jsonb_typeof(m.metadata->'discNumber')='number' AND m.metadata->>'discNumber' ~ '^[1-9][0-9]{0,2}$' THEN (m.metadata->>'discNumber')::int END AS disc,
     CASE WHEN jsonb_typeof(m.metadata->'trackNumber')='number' AND m.metadata->>'trackNumber' ~ '^[1-9][0-9]{0,2}$' THEN (m.metadata->>'trackNumber')::int END AS number
   FROM media_items m JOIN albums b ON b.id=m.album_id LEFT JOIN artists a ON a.id=m.artist_id
   WHERE m.kind='track' AND m.availability='ready' AND m.album_id=ANY($1::uuid[])
   LIMIT $2`,[parts.map(p=>p.id),maxTracks+1]);
  if(!rows.length||rows.length>maxTracks)return null;
  const artistId=rows[0]!.artistId;
  if(group.compilation){
   const {year,artworkReference}=group.compilation;
   const positions=new Set<string>(), ids=new Set<string>();
   for(const row of rows){
    if(row.album!==group.title||row.year!==year||row.artworkReference!==artworkReference||
      !pk(row.disc)||!pk(row.number)||!row.artistId||ids.has(row.id))return null;
    const position=String(row.disc)+':'+String(row.number);
    if(positions.has(position))return null;
    positions.add(position);ids.add(row.id);
   }
   if(new Set(rows.map(row=>row.artistId)).size<2)return null;
  }else if(!artistId||rows.some(row=>row.artistId!==artistId||(row.albumArtistId!==undefined&&row.albumArtistId!==artistId)))return null;
  const grouped=new Map<string,Row[]>();
  for(const row of rows){if(!row.albumId)return null;const known=grouped.get(row.albumId);if(known)known.push(row);else grouped.set(row.albumId,[row]);}
  if(parts.some(p=>!grouped.has(p.id)||grouped.get(p.id)!.some(t=>t.disc!==p.disc)))return null;
  return {grouped,artistId:group.compilation?null:artistId,artist:group.compilation?'Various Artists':rows[0]!.artist};
 }
 return {
  async cards(ids:readonly string[]){
   const byPart=await collectionIndex();
   const output=new Map<string,AlbumCollectionCard>(), touched=new Set(ids.flatMap(id=>{const g=byPart.get(id);return g?[g]:[];}));
   for(const group of touched){
    const current=await resolve(group);if(!current)continue;
    const edition=group.editions[0]!,id=edition.parts[0]!.id;
    const card={id,title:group.title,artistId:current.artistId,artist:current.artist,discCount:new Set(edition.parts.map(part=>part.disc)).size,editionCount:group.editions.length};
    for(const p of group.editions.flatMap(e=>e.parts))output.set(p.id,card);
   }
   return output;
  },
  async detail(id:string):Promise<AlbumCollectionDetail|null>{
   const group=(await collectionIndex()).get(id);if(!group)return null;
   const current=await resolve(group);if(!current)return null;
   const selected=group.editions.find(e=>e.parts.some(p=>p.id===id))!;
   return {title:group.title,activeEdition:selected.parts[0]!.id,focusDisc:selected.parts.find(p=>p.id===id)!.disc,
    editions:group.editions.map(e=>({id:e.parts[0]!.id,label:e.label})),
    discs:[...new Set(selected.parts.map(part=>part.disc))].map(number=>({number,tracks:selected.parts
      .filter(part=>part.disc===number).flatMap(part=>current.grouped.get(part.id)!)
      .sort((a,b)=>(a.number??Infinity)-(b.number??Infinity)||a.title.localeCompare(b.title)||a.id.localeCompare(b.id))
      .map(({disc,number,albumArtistId,year,...t})=>t)}))};
  }
 };
}
export type AlbumCollections=NonNullable<ReturnType<typeof makeAlbumCollections>>;
