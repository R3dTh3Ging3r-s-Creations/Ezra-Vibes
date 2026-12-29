import {inferDiscFromPath,inferPartFromPath,inferTrackFromFilename} from './chapter-order.js';

/** Scanner snapshots are private infrastructure data. Never expose relativePath
 * or grouping keys to members. Work IDs are optional; the current scanner does
 * not yet extract them. */
export interface BookSource {
  rootId:string;
  relativePath:string;
  mediaItemId:string;
  title:string;
  metadata:Record<string,unknown>;
}
export interface BookCandidate {rootId:string;groupKey:string;title:string;author:string|null;sources:BookSource[]}
export interface BookGroupingReview {rootId:string;reason:'conflicting_metadata'|'shared_content'|'multiple_work_ids'|'large_folder'|'ambiguous_disc'|'embedded_chapters'|'ambiguous_parts'|'ambiguous_duplicate_positions'|'ambiguous_work'|'ambiguous_order';groupKeys:string[];mediaItemId?:string}
export interface BookGrouping {candidates:BookCandidate[];reviews:BookGroupingReview[]}
export interface BookSegment {kind:'whole_file'|'embedded';start:number;end:number|null;sampleRate:number|null;title:string}
const clean=(value:unknown)=>typeof value==='string'?value.replace(/\0/g,' ').trim().replace(/\s+/g,' ').slice(0,1024):'';
const key=(s:string)=>s.normalize('NFKC').toLowerCase();
const folder=(path:string)=>path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';
const groupFolder=(path:string)=>{const parent=folder(path),last=parent.split('/').pop()??'',grandparent=folder(parent);return grandparent&&/^(?:disc|disk|cd)[\s._-]*\d+$/i.test(last)?grandparent:parent;};
const identity=(rootId:string,groupKey:string)=>`${rootId}\0${groupKey}`;
const partParent=(path:string)=>{const parent=groupFolder(path),last=parent.split('/').pop()??'',grandparent=folder(parent);return grandparent&&/^(?:part|pt)[\s._-]*\d+$/i.test(last)?grandparent:'';};
const untaggedContainer=(source:BookSource)=>/\.m4b$/i.test(source.relativePath)&&!clean(source.metadata?.workId)&&!clean(source.metadata?.album);

/** Conservative grouping boundaries. Sources sharing any token must be
 * considered together, including ambiguous part/disc and shared-content cases. */
export function bookGroupingTokens(source:BookSource):string[]{
 const parent=groupFolder(source.relativePath);
 const tokens=['media:'+source.mediaItemId];
 const work=clean(source.metadata.workId);
 if(work)tokens.push('work:'+work);
 if(parent&&!untaggedContainer(source))tokens.push('folder:'+parent);
 const part=partParent(source.relativePath);
 if(part)tokens.push('folder:'+part);
 if(untaggedContainer(source)){
  const stem=(source.relativePath.split('/').pop()??'').replace(/\.m4b$/i,'');
  const numbered=/^(.*?)(?:[\s._-]+(?:part|pt|disc|disk|cd)[\s._-]*|[\s._-]+)(\d+)$/i.exec(stem)??/^(\d+)$/.exec(stem);
  if(numbered)tokens.push('series:'+JSON.stringify([folder(source.relativePath),numbered.length===2?'':key(numbered[1]!.trim())]));
 }
 return tokens;
}

/** Null means untrusted/incomplete markers: caller must queue review, never
 * synthesize a chapter that skips an introduction or guesses a time base. */
export function segmentsForBookSource(source:BookSource):BookSegment[]|null {
 const chapters=source.metadata?.chapters;
 const title=clean(source.title)||source.relativePath.split('/').pop()||'Chapter';
 if(source.metadata?.chapterMarkersTruncated!==undefined&&source.metadata.chapterMarkersTruncated!==false)return null;
 if(chapters===undefined||Array.isArray(chapters)&&chapters.length===0)return [{kind:'whole_file',start:0,end:null,sampleRate:null,title}];
 const rate=source.metadata?.sampleRate,duration=source.metadata?.duration;
 if(!Array.isArray(chapters)||chapters.length>1000||!Number.isSafeInteger(rate)||typeof rate!=='number'||rate<1||rate>768000||typeof duration!=='number'||!Number.isFinite(duration)||duration<=0)return null;
 const result:BookSegment[]=[];let previous=-1;
 for(const [index,value] of chapters.entries()){
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const row=value as Record<string,unknown>,offset=row.sampleOffset;
  if(typeof offset!=='number'||!Number.isSafeInteger(offset)||offset<0||index===0&&offset!==0||offset<=previous||typeof duration==='number'&&offset/rate>=duration)return null;
  if(result.length)result[result.length-1]!.end=offset;
  result.push({kind:'embedded',start:offset,end:null,sampleRate:rate,title:clean(row.title)||`Chapter ${index+1}`});previous=offset;
 }
 return result.length?result:null;
}

export function groupBookSources(input:readonly BookSource[]):BookGrouping {
 const folders=new Map<string,Set<string>>(),seenPaths=new Set<string>();
 for(const source of input){
  if(typeof source.rootId!=='string'||!source.rootId||source.rootId.length>128||source.rootId.includes('\0')||typeof source.relativePath!=='string'||source.relativePath.length>4000||source.relativePath.startsWith('/')||source.relativePath.includes('\\')||source.relativePath.includes('\0')||source.relativePath.split('/').some(part=>!part||part==='.'||part==='..')||typeof source.mediaItemId!=='string'||!source.mediaItemId)throw Error('Invalid audiobook source');
  const pathKey=identity(source.rootId,source.relativePath);if(seenPaths.has(pathKey))throw Error('Duplicate audiobook source path');seenPaths.add(pathKey);
 }
 const partGroups=new Map<string,{rootId:string;folders:Set<string>;identities:Set<string>;missing:boolean}>();
 for(const source of input){const parent=partParent(source.relativePath);if(!parent)continue;const id=identity(source.rootId,parent),group=partGroups.get(id)??{rootId:source.rootId,folders:new Set<string>(),identities:new Set<string>(),missing:false};group.folders.add(groupFolder(source.relativePath));const album=clean(source.metadata?.album),author=clean(source.metadata?.albumartist)||clean(source.metadata?.artist);if(!album||!author)group.missing=true;else group.identities.add(`${key(album)}\0${key(author)}`);partGroups.set(id,group);}
 const resolvedFolder=(source:BookSource)=>{const parent=partParent(source.relativePath),group=parent?partGroups.get(identity(source.rootId,parent)):undefined;return parent&&group&&!group.missing&&group.identities.size===1?parent:groupFolder(source.relativePath);};
 const folderIdentity=(source:BookSource)=>{const parent=resolvedFolder(source);return identity(source.rootId,parent&&!untaggedContainer(source)?`folder:${parent}`:`file:${source.relativePath}`);};
 for(const source of input){const work=clean(source.metadata?.workId);if(work){const id=folderIdentity(source),items=folders.get(id)??new Set<string>();items.add(work);folders.set(id,items);}}
 const grouped=new Map<string,{rootId:string;groupKey:string;workId:string;sources:BookSource[]}>();
 for(const source of input){
  const directory=resolvedFolder(source),workIds=folders.get(folderIdentity(source));
  const ownWork=clean(source.metadata?.workId),work=ownWork||(workIds?.size===1?[...workIds][0]:'');
  const groupKey=work?`work:${work}`:directory&&!untaggedContainer(source)?`folder:${directory}`:`file:${source.relativePath}`;
  const id=identity(source.rootId,groupKey),entry=grouped.get(id)??{rootId:source.rootId,groupKey,workId:work,sources:[]};entry.sources.push(source);grouped.set(id,entry);
 }
 const invalid=new Set<string>(),reviews:BookGroupingReview[]=[];
 const addReview=(rootId:string,reason:BookGroupingReview['reason'],ids:string[],mediaItemId?:string)=>{
  const groupKeys=[...new Set(ids.map(id=>grouped.get(id)!.groupKey))].sort();
  for(const id of ids)invalid.add(id);
  reviews.push({rootId,reason,groupKeys,...(mediaItemId?{mediaItemId}:{})});
 };
 for(const [partKey,part] of partGroups){
  if(part.folders.size<2||!part.missing&&part.identities.size===1)continue;
  const ids=[...grouped].filter(([,group])=>group.sources.some(source=>partParent(source.relativePath)&&identity(source.rootId,partParent(source.relativePath))===partKey)).map(([id])=>id);
  if(ids.length)addReview(part.rootId,'ambiguous_parts',ids);
 }
 const numberedContainers=new Map<string,{rootId:string;ids:Set<string>}>();
 for(const [groupId,group] of grouped)for(const source of group.sources){
  if(!untaggedContainer(source))continue;
  const stem=(source.relativePath.split('/').pop()??'').replace(/\.m4b$/i,'');
  const match=/^(.*?)(?:[\s._-]+(?:part|pt|disc|disk|cd)[\s._-]*|[\s._-]+)(\d+)$/i.exec(stem)??/^(\d+)$/.exec(stem);
  if(!match)continue;const prefix=match.length===2?'':key(match[1]!.trim());
  const id=identity(source.rootId,`${folder(source.relativePath)}\0${prefix}`),entry=numberedContainers.get(id)??{rootId:source.rootId,ids:new Set<string>()};entry.ids.add(groupId);numberedContainers.set(id,entry);
 }
 for(const entry of numberedContainers.values())if(entry.ids.size>1)addReview(entry.rootId,'ambiguous_parts',[...entry.ids]);
 for(const [folderKey,workIds] of folders){
  if(workIds.size<2)continue;
  const groupIds=[...grouped].filter(([,group])=>group.sources.some(source=>folderIdentity(source)===folderKey)).map(([id])=>id);
  if(groupIds.length)addReview(grouped.get(groupIds[0])!.rootId,'multiple_work_ids',groupIds);
 }
 for(const [id,group] of grouped){
  const albums=new Set(group.sources.map(s=>clean(s.metadata?.album)).filter(Boolean).map(key));
  const authors=new Set(group.sources.map(s=>clean(s.metadata?.albumartist)||clean(s.metadata?.artist)).filter(Boolean).map(key));
  if(albums.size>1||authors.size>1)addReview(group.rootId,'conflicting_metadata',[id]);
  const distinctSources=[...new Map(group.sources.map(source=>[source.mediaItemId,source])).values()];
  const sharedAlbum=group.sources.every(source=>{const album=clean(source.metadata?.album);return !!album&&!/^(?:unknown(?: album)?|untitled(?: album)?|audio\s*books?)$/i.test(album);});
  const numbered=distinctSources.map(source=>{
   const tag=source.metadata?.trackNumber,track=typeof tag==='number'&&Number.isSafeInteger(tag)&&tag>=0?tag:inferTrackFromFilename(source.relativePath);
   const disc=inferDiscFromPath(source.relativePath),part=inferPartFromPath(source.relativePath);
   return track===undefined||disc.kind==='ambiguous'||part.kind==='ambiguous'?undefined:`${part.kind==='part'?part.number:1}:${disc.kind==='disc'?disc.number:1}:${track}`;
  });
  const explicitChapters=distinctSources.every(source=>/(?:^|[^\p{L}\p{N}])(?:chapter|chap|ch|track)[\s._-]*\d+(?=$|[^\p{L}\p{N}])/iu.test((source.relativePath.split('/').pop()??'').replace(/\.[^/.]+$/,'')));
  const bookFolder=distinctSources.every(source=>resolvedFolder(source).split('/').length>=2||inferDiscFromPath(source.relativePath).kind==='disc'||inferPartFromPath(source.relativePath).kind==='part');
  const credibleNumbering=!numbered.some(position=>position===undefined)&&new Set(numbered).size===numbered.length&&(explicitChapters||bookFolder);
  if(!group.workId&&distinctSources.length>1&&!sharedAlbum&&!credibleNumbering)addReview(group.rootId,'ambiguous_work',[id]);
  if(group.sources.some(source=>segmentsForBookSource(source)===null))addReview(group.rootId,'embedded_chapters',[id]);
  if(group.sources.some(source=>inferPartFromPath(source.relativePath).kind==='ambiguous'))addReview(group.rootId,'ambiguous_parts',[id]);
  if(group.sources.some(source=>{const disc=inferDiscFromPath(source.relativePath),metadata=source.metadata?.discNumber;return disc.kind==='ambiguous'||disc.kind==='disc'&&typeof metadata==='number'&&Number.isSafeInteger(metadata)&&metadata>0&&metadata!==disc.number;}))addReview(group.rootId,'ambiguous_disc',[id]);
  const positions=new Map<string,{tracks:Set<number>;discs:Set<number>;parts:Set<number>;names:Set<string>}>();
  for(const source of group.sources){
   const value=positions.get(source.mediaItemId)??{tracks:new Set<number>(),discs:new Set<number>(),parts:new Set<number>(),names:new Set<string>()},track=inferTrackFromFilename(source.relativePath),disc=inferDiscFromPath(source.relativePath),part=inferPartFromPath(source.relativePath);
   if(track!==undefined)value.tracks.add(track);if(disc.kind==='disc')value.discs.add(disc.number);if(part.kind==='part')value.parts.add(part.number);
   const stem=key((source.relativePath.split('/').pop()??'').replace(/\.[^/.]+$/,''));
   const normalized=/^copy(?:[\s._-]+\d+)?$/.test(stem)?'':stem.replace(/^copy of\s+/,'').replace(/(?:[\s._-]+copy(?:[\s._-]+\d+)?|\s*\(copy(?:\s+\d+)?\))$/,'').trim();
   if(normalized)value.names.add(normalized);positions.set(source.mediaItemId,value);
  }
  for(const [mediaItemId,position] of positions)if(position.tracks.size>1||position.discs.size>1||position.parts.size>1||position.names.size>1)addReview(group.rootId,'ambiguous_duplicate_positions',[id],mediaItemId);
  if(!group.workId&&group.sources.length>300)addReview(group.rootId,'large_folder',[id]);
 }
 const owners=new Map<string,Set<string>>();
 for(const [id,group] of grouped)for(const source of group.sources){const set=owners.get(source.mediaItemId)??new Set<string>();set.add(id);owners.set(source.mediaItemId,set);}
 for(const [mediaItemId,groups] of owners){
  if(groups.size<2)continue;
  // Separate roots/groups are never silently collapsed merely because bytes match.
  const byRoot=new Map<string,string[]>();for(const id of groups){const root=grouped.get(id)!.rootId,ids=byRoot.get(root)??[];ids.push(id);byRoot.set(root,ids);}
  for(const [root,ids] of byRoot)addReview(root,'shared_content',ids,mediaItemId);
 }
 const candidates:BookCandidate[]=[];
 for(const [id,group] of grouped){
  if(invalid.has(id))continue;
  const all=[...group.sources].sort((a,b)=>a.relativePath.localeCompare(b.relativePath,'en'));
  const distinct=[...new Map(all.map(source=>[source.mediaItemId,source])).values()];
  const first=all[0]!,title=clean(all.map(s=>clean(s.metadata?.album)).find(Boolean)||(group.groupKey.startsWith('file:')?clean(first.title)||first.relativePath.split('/').pop()?.replace(/\.[^/.]+$/,''):resolvedFolder(first).split('/').pop())||clean(first.title)||first.relativePath.replace(/\.[^/.]+$/,''))||'Untitled audiobook';
  const author=all.map(s=>clean(s.metadata?.albumartist)||clean(s.metadata?.artist)).find(Boolean)||null;
  candidates.push({rootId:group.rootId,groupKey:group.groupKey,title,author,sources:distinct});
 }
 return {candidates,reviews};
}
