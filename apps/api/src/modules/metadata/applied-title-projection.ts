import type {Pool,PoolClient} from 'pg';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const limit=16;
const validTitle=(value:unknown):value is string=>typeof value==='string'&&!!value.trim()&&
 Array.from(value).length<=1024&&!/[\u0000-\u001f\u007f]/.test(value);
type Observation={id:string;title:string|null};
type Row={id:string;canonical:string;manual:string|null;receipt_id:string|null;candidate_id:string|null;
 details:{provider?:unknown;titleProjection?:{version?:unknown;field?:unknown;value?:unknown;sourceId?:unknown}}|null;observations:Observation[]};

/** Read-only title projection for one exact selected apply receipt. Queue
 * acceptance alone is not an applied provider value. Receipt provenance must
 * still name a present same-content source in the bounded observation set. */
export async function inspectAppliedTitleProjection(db:Pick<Pool|PoolClient,'query'>,mediaId:string,receiptId:string|null){
 if(typeof mediaId!=='string'||!uuid.test(mediaId)||(receiptId!==null&&(typeof receiptId!=='string'||!uuid.test(receiptId))))return null;
 const {rows:[row]}=await db.query<Row>(`
  SELECT m.id,m.title AS canonical,o.value AS manual,e.id AS receipt_id,e.target_id AS candidate_id,e.details,
   (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',q.id,'title',q.title) ORDER BY q.id),'[]'::jsonb)
    FROM (SELECT s.id,ms.title FROM source_files s
     LEFT JOIN source_metadata_snapshots ms ON ms.source_file_id=s.id AND ms.kind='track' AND ms.content_hash=m.content_sha256
     WHERE s.media_item_id=m.id AND s.present AND s.content_hash=m.content_sha256
     ORDER BY s.id LIMIT $3) q) AS observations
  FROM media_items m LEFT JOIN manual_metadata_overrides o
   ON o.media_item_id=m.id AND o.kind='music_track' AND o.field='title' AND o.provider_candidate_id IS NULL
  LEFT JOIN admin_audit_events e ON e.id=$2 AND e.action='metadata.candidate.title.applied'
   AND e.target_type='metadata_candidate' AND e.details->>'mediaId'=m.id::text
   AND e.details->>'contentHash'=m.content_sha256
  WHERE m.id=$1 AND m.kind='track' AND m.availability='ready'`,[mediaId,receiptId,limit+1]);
 if(!row)return null;
 const truncated=row.observations.length>limit,observed=row.observations.slice(0,limit);
 const titles=new Set(observed.flatMap(o=>validTitle(o.title)?[o.title]:[]));
 const sourceState=titles.size>1?'conflicting':!observed.length?'missing':
  truncated||observed.some(o=>!validTitle(o.title))?'incomplete':'consistent';
 const tagged=sourceState==='consistent'?{value:observed[0]!.title!,occurrenceIds:observed.map(o=>o.id)}:null;
 const details=row.details,title=details?.titleProjection;
 const approvedProvider=row.receipt_id&&row.candidate_id&&observed.length&&
  (details?.provider==='apple'||details?.provider==='musicbrainz')&&title?.version===1&&title.field==='title'&&
  typeof title.sourceId==='string'&&uuid.test(title.sourceId)&&validTitle(title.value)&&
  observed.some(source=>source.id===title.sourceId&&validTitle(source.title))
   ?{value:title.value,provider:details.provider,candidateId:row.candidate_id,receiptId:row.receipt_id,appliedSourceId:title.sourceId}:null;
 const correction=validTitle(row.manual)?{value:row.manual}:null;
 const revealed=approvedProvider?{source:'provider' as const,value:approvedProvider.value}:
  tagged?{source:'tagged' as const,value:tagged.value}:{source:'catalog' as const,value:row.canonical};
 return {field:'title' as const,sourceState,truncated,tagged,approvedProvider,correction,
  effective:correction?{source:'manual' as const,value:correction.value}:revealed,
  afterClear:revealed};
}
