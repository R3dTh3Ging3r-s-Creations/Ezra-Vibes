import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import type {CandidateArtifactIdentity} from './candidate-artifacts.js';

const maxChapters=512;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[0-9a-f]{12}$/i;
const hash=/^[a-f0-9]{64}$/;
type Source={sourceId:string;rootId:string;relativePath:string;contentHash:string};
type ObservedSource=Source&{chapterId:string|null;sortOrder:number|null;segmentKind:string|null;sampleRate:number|null;start:string|null;end:string|null};
type CandidateRow={id:string;item_kind:'track'|'audiobook';item_id:string;revision:number;checksum:string;width:number;height:number;epoch:string;sources:ObservedSource[]};
type Binding={identity:CandidateArtifactIdentity;width:number;height:number};
// Private verifier must positively revalidate the configured root and
// exact source identity/bytes for every distinct source. Never a URL fetch.
export type VerifySources=(kind:'track'|'audiobook',sources:readonly Readonly<Source>[])=>Promise<boolean>;
const safePath=(p:string)=>typeof p==='string'&&p.length>0&&p.length<=4096&&!p.startsWith('/')&&!p.includes('\\')&&!p.includes('\0')&&
 p.split('/').every(part=>part&&part!=='.'&&part!=='..'&&!part.includes(':'));
const validRootIds=(input:readonly string[])=>input.length>0&&input.length<=32&&input.every(x=>typeof x==='string'&&x.length>0&&x.length<=128);

const snapshot=`WITH candidate AS (
 SELECT a.*,e.epoch::text AS epoch
 FROM artwork_review_candidates a JOIN artwork_target_epochs e ON e.kind=a.item_kind AND e.item_id=a.item_id
 WHERE a.id=$1 AND ((NOT $6::boolean AND a.revision=$2 AND a.status='pending')
   OR ($6::boolean AND a.revision=$2::bigint+1 AND a.status='approved'))
), facts AS (
 SELECT s.id AS "sourceId",s.root_id AS "rootId",s.relative_path AS "relativePath",s.content_hash AS "contentHash",
 NULL::uuid AS "chapterId",NULL::int AS "sortOrder",NULL::text AS "segmentKind",NULL::int AS "sampleRate",NULL::text AS start,NULL::text AS "end"
 FROM candidate a JOIN media_items m ON m.id=a.item_id AND m.kind='track' AND m.availability='ready'
 JOIN LATERAL (SELECT s.* FROM source_files s WHERE s.media_item_id=m.id AND s.present
   AND s.root_id=ANY($3::text[]) AND s.content_hash=m.content_sha256 ORDER BY s.id LIMIT 1) s ON true
 WHERE a.item_kind='track'
 UNION ALL
 SELECT selected.id,selected.root_id,selected.relative_path,selected.content_hash,
    ch.id,ch.sort_order,selected.segment_kind,selected.sample_rate,selected.start_sample_offset::text,selected.end_sample_offset::text
 FROM candidate a JOIN audiobooks b ON b.id=a.item_id
 JOIN LATERAL (SELECT ch.id,ch.sort_order FROM audiobook_chapters ch
   WHERE ch.book_id=b.id ORDER BY ch.sort_order,ch.id LIMIT $5) ch ON true
 LEFT JOIN LATERAL (
   SELECT s.id,s.root_id,s.relative_path,s.content_hash,cs.segment_kind,cs.sample_rate,cs.start_sample_offset,cs.end_sample_offset
   FROM audiobook_chapter_sources cs JOIN media_items m ON m.id=cs.media_item_id AND m.kind='audiobook' AND m.availability='ready'
   JOIN source_files s ON s.media_item_id=m.id AND s.present AND s.content_hash=m.content_sha256 AND s.root_id=ANY($4::text[])
   WHERE cs.book_id=b.id AND cs.chapter_id=ch.id
     AND EXISTS(SELECT 1 FROM audiobook_group_aliases g WHERE g.book_id=b.id AND g.root_id=s.root_id)
   ORDER BY cs.start_sample_offset,cs.media_item_id,s.id LIMIT 1
 ) selected ON true
 WHERE a.item_kind='audiobook'
)
SELECT c.id,c.item_kind,c.item_id,c.revision,c.checksum,c.width,c.height,c.epoch,
 COALESCE((SELECT jsonb_agg(f ORDER BY f."sortOrder",f."chapterId",f."sourceId") FROM facts f),'[]'::jsonb) AS sources
FROM candidate c`;

/** Local catalog side of the binding. Nothing sets a runtime verifier today. */
export class CandidateTargetResolver {
 private readonly tracks:readonly string[];
 private readonly books:readonly string[];
 constructor(private readonly db:Pool,private readonly verify:VerifySources,roots:{tracks:readonly string[];books:readonly string[]}){
  if(!validRootIds(roots.tracks)||!validRootIds(roots.books))throw new Error('Invalid artwork catalog roots');
  this.tracks=[...new Set(roots.tracks)];this.books=[...new Set(roots.books)];
 }
 private async capture(candidateId:string,revision:number,approved:boolean){
  const {rows:[row]}=await this.db.query<CandidateRow>(snapshot,[candidateId,revision,this.tracks,this.books,maxChapters+1,approved]);
  if(!row||!hash.test(row.checksum)||!Array.isArray(row.sources)||row.sources.length===0||row.sources.length>maxChapters||
   row.sources.some(s=>typeof s.sourceId!=='string'||!uuid.test(s.sourceId)||typeof s.rootId!=='string'||!safePath(s.relativePath)||
    typeof s.contentHash!=='string'||!hash.test(s.contentHash)))return null;
  const targetFingerprint=createHash('sha256').update(JSON.stringify([
   'ezra-artwork-catalog-v1',row.id,revision,row.item_kind,row.item_id,row.checksum,row.width,row.height,row.epoch,row.sources,
  ])).digest('hex');
  return {row,targetFingerprint};
 }
 resolveCurrent(candidateId:string,revision:number):Promise<Binding|null>{return this.resolve(candidateId,revision,false);}
 /** Re-attest the sources of the prior reviewed revision after approval.
  * This alone carries no permission to read any private image. */
 resolveApprovedOrigin(candidateId:string,reviewedRevision:number):Promise<Binding|null>{return this.resolve(candidateId,reviewedRevision,true);}
 private async resolve(candidateId:string,revision:number,approved:boolean):Promise<Binding|null>{
  if(typeof candidateId!=='string'||!uuid.test(candidateId)||!Number.isSafeInteger(revision)||revision<1||revision>(approved?2147483646:2147483647))return null;
  const observed=await this.capture(candidateId,revision,approved);
  if(!observed)return null;
  const {row,targetFingerprint}=observed;
  const byId=new Map<string,Source>();
  for(const {sourceId,rootId,relativePath,contentHash} of row.sources)byId.set(sourceId,{sourceId,rootId,relativePath,contentHash});
  if(!await this.verify(row.item_kind,[...byId.values()]))return null;
  const latest=await this.capture(candidateId,revision,approved);
  if(!latest||latest.targetFingerprint!==targetFingerprint)return null;
  return {identity:{candidateId:row.id,revision,sourceChecksum:row.checksum,targetFingerprint},width:row.width,height:row.height};
 }
}
