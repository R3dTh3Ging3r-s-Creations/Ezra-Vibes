import {rankShows} from './discovery.js';
import {canonicalFeedUrl} from './feed-identity.js';
import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import type {ParsedFeed,ParsedEpisode} from './feed-parser.js';
import {matchEpisode,type KnownEpisode} from './episode-identity.js';
async function currentEpisodes(c:PoolClient,showId:string):Promise<KnownEpisode[]> {
 const records=await c.query('SELECT e.*,COALESCE(array_agg(a.guid) FILTER(WHERE a.guid IS NOT NULL),ARRAY[]::text[]) aliases FROM podcast_episodes e LEFT JOIN podcast_episode_aliases a ON a.episode_id=e.id WHERE e.show_id=$1 GROUP BY e.id',[showId]);
 const enclosures=await c.query('SELECT episode_id,url FROM podcast_enclosure_aliases WHERE show_id=$1',[showId]);
 return records.rows.map(e=>({id:e.id,title:e.title,description:e.description,publishedAt:e.published_at??undefined,durationSeconds:e.duration_seconds??undefined,aliases:e.aliases,enclosureAliases:[...new Set<string>([e.enclosure_url,...enclosures.rows.filter(a=>a.episode_id===e.id).map(a=>a.url)].filter(Boolean))]}));
}
/** Caller holds the catalog transaction lock. A review is not an alias transfer. */
function assertAliasOwnership(ep:ParsedEpisode,episodeId:string,known:KnownEpisode[]) {
 if(known.some(e=>e.id!==episodeId&&(!!ep.guid&&e.aliases.includes(ep.guid)||!!ep.enclosureUrl&&!!e.enclosureAliases?.includes(ep.enclosureUrl))))throw Error('REVIEW_REQUIRED');
}
export class PodcastRepository {
 constructor(private db:Pool){}
 async save(url:string,feed:ParsedFeed,showId?:string,additionalAliases:string[]=[]):Promise<{id:string}>{
  url=canonicalFeedUrl(url);const urls=[...new Set([url,...additionalAliases.map(canonicalFeedUrl)])];
  const c=await this.db.connect();let id=showId;let review:{incoming:ParsedEpisode;candidates:KnownEpisode[]}|undefined;
  try{await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(711011)");
   const aliases=await c.query('SELECT a.show_id,s.enabled,s.removed FROM podcast_feed_aliases a JOIN podcast_shows s ON s.id=a.show_id WHERE a.url=ANY($1::text[])',[urls]);
   if(aliases.rows.some(a=>!a.enabled||a.removed))throw new Error('SOURCE_DISABLED');
   const owners=[...new Set<string>(aliases.rows.map(a=>a.show_id))];
   if(owners.length>1||(id&&owners.length&&owners[0]!==id))throw new Error('REVIEW_REQUIRED');
   id=id??owners[0]??randomUUID();
   const show=await c.query('SELECT enabled,removed FROM podcast_shows WHERE id=$1 FOR UPDATE',[id]);
   if(show.rows[0]?.enabled===false||show.rows[0]?.removed)throw new Error('SOURCE_DISABLED');
   await c.query('INSERT INTO podcast_shows(id,title,description,current_feed_url,categories,artwork_url) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO UPDATE SET title=$2,description=$3,current_feed_url=$4,categories=$5,artwork_url=COALESCE($6,podcast_shows.artwork_url)',[id,feed.title,feed.description,url,feed.categories??[],feed.artworkUrl??null]);
   for(const alias of urls)await c.query('INSERT INTO podcast_feed_aliases(url,show_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[alias,id]);
   const known=await currentEpisodes(c,id);
   for(const ep of feed.episodes){
    let episodeId:string;
    const resolution=await c.query('SELECT resolved_episode_id FROM podcast_identity_reviews WHERE show_id=$1 AND incoming=$2::jsonb AND resolved_at IS NOT NULL ORDER BY resolved_at DESC LIMIT 1',[id,JSON.stringify(ep)]);
    try{episodeId=resolution.rows[0]?.resolved_episode_id??matchEpisode(ep,known)??randomUUID();assertAliasOwnership(ep,episodeId,known);}catch(error){review={incoming:ep,candidates:known};throw error;}
    await c.query('INSERT INTO podcast_episodes(id,show_id,title,description,published_at,enclosure_url,duration_seconds,artwork_url) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(id) DO UPDATE SET title=$3,description=$4,enclosure_url=$6,published_at=$5,duration_seconds=$7,artwork_url=COALESCE($8,podcast_episodes.artwork_url)',[episodeId,id,ep.title,ep.description,ep.publishedAt??null,ep.enclosureUrl??null,ep.durationSeconds&&ep.durationSeconds>0?ep.durationSeconds:null,ep.artworkUrl??null]);
    if(ep.enclosureUrl)await c.query('INSERT INTO podcast_enclosure_aliases(show_id,episode_id,url) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[id,episodeId,ep.enclosureUrl]);
    if(ep.guid){const alias=await c.query('INSERT INTO podcast_episode_aliases(show_id,guid,episode_id) VALUES($1,$2,$3) ON CONFLICT(show_id,guid) DO UPDATE SET guid=EXCLUDED.guid WHERE podcast_episode_aliases.episode_id=EXCLUDED.episode_id RETURNING episode_id',[id,ep.guid,episodeId]);if(!alias.rows.length){review={incoming:ep,candidates:known};throw Error('REVIEW_REQUIRED');}}
    const existing=known.find(e=>e.id===episodeId);if(existing){existing.title=ep.title;existing.description=ep.description;existing.publishedAt=ep.publishedAt;existing.durationSeconds=ep.durationSeconds&&ep.durationSeconds>0?ep.durationSeconds:undefined;if(ep.guid)existing.aliases.push(ep.guid);if(ep.enclosureUrl)existing.enclosureAliases=[...new Set([...(existing.enclosureAliases??[]),ep.enclosureUrl])];}else known.push({id:episodeId,title:ep.title,description:ep.description,publishedAt:ep.publishedAt,durationSeconds:ep.durationSeconds,aliases:ep.guid?[ep.guid]:[],enclosureAliases:ep.enclosureUrl?[ep.enclosureUrl]:[]});
   }
   await c.query('COMMIT');return {id:id!};
  }catch(error){await c.query('ROLLBACK');if(error instanceof Error&&error.message==='REVIEW_REQUIRED')await c.query('INSERT INTO podcast_identity_reviews(id,show_id,reason,incoming,candidates,import_context) VALUES($1,(SELECT id FROM podcast_shows WHERE id=$2),$3,$4::jsonb,$5::jsonb,$6::jsonb)',[randomUUID(),showId??id??null,'AMBIGUOUS_IDENTITY',JSON.stringify(review?.incoming??null),JSON.stringify(review?.candidates??[]),JSON.stringify({url,aliases:urls,feed})]);throw error;}finally{c.release();}
 }
 async assertSaveEnabled(url:string){url=canonicalFeedUrl(url);const r=await this.db.query('SELECT s.enabled,s.removed FROM podcast_feed_aliases a JOIN podcast_shows s ON s.id=a.show_id WHERE a.url=$1',[url]);if(r.rows[0]?.enabled===false||r.rows[0]?.removed)throw new Error('SOURCE_DISABLED');}
 async source(id:string){const r=await this.db.query('SELECT enabled,removed,current_feed_url FROM podcast_shows WHERE id=$1',[id]);if(!r.rows[0]?.enabled||r.rows[0]?.removed)throw new Error('SOURCE_DISABLED');return r.rows[0].current_feed_url as string;}
 async discovery(memberId:string){
  const shows=await this.list(memberId);
  const recent=await this.db.query(`SELECT s.categories FROM podcast_progress p JOIN podcast_episodes e ON e.id=p.episode_id JOIN podcast_shows s ON s.id=e.show_id WHERE p.profile_id=$1 AND p.seconds>0 ORDER BY p.updated_at DESC LIMIT 50`,[memberId]);
  return rankShows(shows.filter(s=>!s.removed),recent.rows.flatMap(row=>row.categories));
 }
 async setSource(actor:string,id:string,enabled:boolean){
  const c=await this.db.connect();try{await c.query('BEGIN');
   const result=await c.query('UPDATE podcast_shows SET enabled=$2 WHERE id=$1 AND removed=false RETURNING id',[id,enabled]);
   if(!result.rows.length)throw new Error('INVALID_INPUT');
   await c.query('INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id) VALUES($1,$2,$3,$4,$5)',[randomUUID(),actor,enabled?'podcast.source.enable':'podcast.source.disable','podcast_show',id]);
   await c.query('COMMIT');
  }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
 }

 async removeSource(actor:string,id:string,removed:boolean){
  const c=await this.db.connect();try{await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(711011)');
   const result=await c.query('UPDATE podcast_shows SET removed=$2 WHERE id=$1 RETURNING id',[id,removed]);if(!result.rows.length)throw Error('INVALID_INPUT');
   await c.query('INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id) VALUES($1,$2,$3,$4,$5)',[randomUUID(),actor,removed?'podcast.source.remove':'podcast.source.restore','podcast_show',id]);await c.query('COMMIT');
  }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
 }
 async artwork(kind:'shows'|'episodes',id:string){
  const r=kind==='shows'?await this.db.query('SELECT artwork_url FROM podcast_shows WHERE id=$1 AND enabled=true AND removed=false',[id]):await this.db.query('SELECT e.artwork_url,s.artwork_url show_artwork FROM podcast_episodes e JOIN podcast_shows s ON s.id=e.show_id WHERE e.id=$1 AND s.enabled=true AND s.removed=false',[id]);
  if(!r.rows.length)throw Error('SOURCE_DISABLED');return [...new Set<string>([r.rows[0].artwork_url,r.rows[0].show_artwork].filter(Boolean))];
 }
 async reviews(){
  // Publisher addresses stay server-only, including in review evidence.
  return (await this.db.query('SELECT id,show_id,reason,incoming,candidates FROM podcast_identity_reviews WHERE resolved_at IS NULL ORDER BY created_at')).rows.map(r=>({...r,incoming:r.incoming?{title:r.incoming.title,description:r.incoming.description,publishedAt:r.incoming.publishedAt,durationSeconds:r.incoming.durationSeconds}:null,candidates:r.candidates.map((e:KnownEpisode)=>({id:e.id,title:e.title,description:e.description,publishedAt:e.publishedAt,durationSeconds:e.durationSeconds,enclosureMatches:!!r.incoming?.enclosureUrl&&!!e.enclosureAliases?.includes(r.incoming.enclosureUrl),guidMatches:!!r.incoming?.guid&&e.aliases.includes(r.incoming.guid)}))}));
 }
 async resolveReview(actor:string,id:string,choice:string){
  let conflict:{showId:string;incoming:ParsedEpisode;candidates:KnownEpisode[];context:unknown}|undefined;
  const c=await this.db.connect();try{await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(711011)');
   const r=(await c.query('SELECT * FROM podcast_identity_reviews WHERE id=$1 AND resolved_at IS NULL FOR UPDATE',[id])).rows[0];
   if(!r?.show_id||!r.incoming)throw Error('INVALID_INPUT');
   const show=(await c.query('SELECT enabled,removed FROM podcast_shows WHERE id=$1 FOR UPDATE',[r.show_id])).rows[0];if(!show?.enabled||show.removed)throw Error('SOURCE_DISABLED');
   const episodeId=choice==='new'?randomUUID():choice;
   const known=await currentEpisodes(c,r.show_id);
   if(choice!=='new'&&(!r.candidates.some((e:KnownEpisode)=>e.id===choice)||!known.some(e=>e.id===choice)))throw Error('INVALID_INPUT');
   try{assertAliasOwnership(r.incoming,episodeId,known);}catch(error){conflict={showId:r.show_id,incoming:r.incoming,candidates:known,context:r.import_context};throw error;}
   if(choice==='new'){
    const ep=r.incoming as ParsedEpisode;
    await c.query('INSERT INTO podcast_episodes(id,show_id,title,description,published_at,duration_seconds,enclosure_url,artwork_url) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[episodeId,r.show_id,ep.title,ep.description,ep.publishedAt??null,ep.durationSeconds&&ep.durationSeconds>0?ep.durationSeconds:null,ep.enclosureUrl??null,ep.artworkUrl??null]);
   }else{
    if(!r.candidates.some((e:KnownEpisode)=>e.id===choice))throw Error('INVALID_INPUT');
    if(!(await c.query('SELECT id FROM podcast_episodes WHERE id=$1 AND show_id=$2',[choice,r.show_id])).rows.length)throw Error('INVALID_INPUT');
   }
   // Only this exact incoming snapshot is approved; no progress or follows are moved.
   await c.query('UPDATE podcast_identity_reviews SET resolved_episode_id=$2,resolved_at=CURRENT_TIMESTAMP WHERE id=$1',[id,episodeId]);
   await c.query('INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id) VALUES($1,$2,$3,$4,$5)',[randomUUID(),actor,'podcast.identity.resolve','podcast_identity_review',id]);await c.query('COMMIT');
  }catch(error){await c.query('ROLLBACK');if(conflict)await c.query('INSERT INTO podcast_identity_reviews(id,show_id,reason,incoming,candidates,import_context) VALUES($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb)',[randomUUID(),conflict.showId,'ALIAS_OWNERSHIP_CHANGED',JSON.stringify(conflict.incoming),JSON.stringify(conflict.candidates),JSON.stringify(conflict.context)]);throw error;}finally{c.release();}
 }
 async enable(id:string,enabled:boolean){await this.db.query('UPDATE podcast_shows SET enabled=$2 WHERE id=$1',[id,enabled]);}
 async list(memberId:string){return (await this.db.query(`SELECT s.id,s.title,s.description,s.enabled,s.removed,s.categories,('/api/podcasts/shows/'||s.id||'/artwork') artwork,(f.profile_id IS NOT NULL) followed FROM podcast_shows s LEFT JOIN podcast_follows f ON f.show_id=s.id AND f.profile_id=$1 ORDER BY s.title`,[memberId])).rows;}
 async episodes(memberId:string,showId:string){return (await this.db.query(`SELECT ('/api/podcasts/episodes/'||e.id||'/artwork') artwork,e.id,e.show_id,e.title,e.description,e.published_at,e.duration_seconds,COALESCE(p.seconds,0) seconds,COALESCE(p.played,false) played FROM podcast_episodes e LEFT JOIN podcast_progress p ON p.episode_id=e.id AND p.profile_id=$1 WHERE e.show_id=$2 ORDER BY e.published_at DESC NULLS LAST`,[memberId,showId])).rows;}
 async follow(memberId:string,showId:string,followed:boolean){if(followed)await this.db.query('INSERT INTO podcast_follows(profile_id,show_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[memberId,showId]);else await this.db.query('DELETE FROM podcast_follows WHERE profile_id=$1 AND show_id=$2',[memberId,showId]);}
 async progress(memberId:string,episodeId:string,seconds:number,played:boolean){if(!Number.isFinite(seconds)||seconds<0)throw new Error('INVALID_INPUT');await this.db.query('INSERT INTO podcast_progress(profile_id,episode_id,seconds,played) VALUES($1,$2,$3,$4) ON CONFLICT(profile_id,episode_id) DO UPDATE SET seconds=$3,played=$4,updated_at=CURRENT_TIMESTAMP',[memberId,episodeId,seconds,played]);}
 async enclosure(episodeId:string){const r=await this.db.query('SELECT e.enclosure_url FROM podcast_episodes e JOIN podcast_shows s ON s.id=e.show_id WHERE e.id=$1 AND s.enabled=true AND s.removed=false',[episodeId]);if(!r.rows[0]?.enclosure_url)throw new Error('SOURCE_DISABLED');return r.rows[0].enclosure_url as string;}
}
