import type { ParsedEpisode } from './feed-parser.js';
export interface KnownEpisode { id:string;title:string;description?:string;publishedAt?:string;durationSeconds?:number;aliases:string[];enclosureAliases?:string[] }
const titleKey=(title:string)=>title.normalize('NFKC').trim().replace(/\s+/g,' ').toLowerCase();
const timeKey=(date?:string)=>date&&Number.isFinite(Date.parse(date))?new Date(date).toISOString():undefined;
const durationKey=(duration?:number)=>typeof duration==='number'&&Number.isFinite(duration)&&duration>0?duration:undefined;
/** GUID aliases are authoritative. Incomplete GUIDless metadata can only reuse a
 * unique enclosure/title alias when all available fingerprint fields agree. */
export function matchEpisode(incoming:ParsedEpisode,known:KnownEpisode[]):string|undefined {
 const aliases=incoming.guid?known.filter(e=>e.aliases.includes(incoming.guid!)):[];
 if(aliases.length>1)throw new Error('REVIEW_REQUIRED');
 if(aliases.length===1)return aliases[0].id;
 const sameTitle=known.filter(e=>titleKey(e.title)===titleKey(incoming.title));
 const time=timeKey(incoming.publishedAt),duration=durationKey(incoming.durationSeconds);
 if(!incoming.guid&&incoming.enclosureUrl){
  const enclosure=known.filter(e=>e.enclosureAliases?.includes(incoming.enclosureUrl!));
  if(enclosure.length){
   const candidate=enclosure[0];
   if(enclosure.length!==1||titleKey(candidate.title)!==titleKey(incoming.title)||time&&timeKey(candidate.publishedAt)&&time!==timeKey(candidate.publishedAt)||duration!==undefined&&durationKey(candidate.durationSeconds)!==undefined&&duration!==durationKey(candidate.durationSeconds))throw new Error('REVIEW_REQUIRED');
   return candidate.id;
  }
 }
 const collisions=sameTitle.filter(e=>!time||!timeKey(e.publishedAt)||timeKey(e.publishedAt)===time);
 const fallback=collisions.filter(e=>time&&duration!==undefined&&timeKey(e.publishedAt)===time&&durationKey(e.durationSeconds)===duration);
 if(collisions.length&&(fallback.length!==1||collisions.length!==1))throw new Error('REVIEW_REQUIRED');
 return fallback[0]?.id;
}
