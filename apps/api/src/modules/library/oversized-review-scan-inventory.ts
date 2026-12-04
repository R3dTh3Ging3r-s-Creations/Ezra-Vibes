import type {PoolClient} from 'pg';

type Transaction=Pick<PoolClient,'query'>;
type ExactInventoryRow={sourceId:string;mediaId:string;contentHash:string};
export type OversizedInventoryKey={rootId:string;jobId:string;epoch:number;reviewId:string};

const LIMIT=50_000;
const PAGE=256;
export class OversizedInventoryNotEligible extends Error {}

/**
 * Inactive data accessor. Caller must be the scanner publisher, with the
 * exact current leased job and reconciliation transaction. This deliberately
 * handles only a scanner-generated exact direct-folder review; work groups,
 * nested paths, missing rows and shared component identities return no seal.
 * Membership is necessary but not sufficient: scope revision and ownership
 * geometry still have to be derived on this same transaction.
 */
export async function extractOversizedDirectFolderInventory(client:Transaction,key:Readonly<OversizedInventoryKey>,
 acceptPage:(rows:readonly ExactInventoryRow[])=>Promise<void>,limit=LIMIT):Promise<number>{
 if(!Number.isSafeInteger(limit)||limit<1001||limit>LIMIT)throw new Error('Invalid oversized inventory bound');
 const bind=[key.rootId,key.jobId,key.epoch,key.reviewId];
 // Use persisted scanner scope, never a path or source list supplied by an admin.
 const review=(await client.query<{folder:string}>(`
  SELECT substr(group_keys->>0,8) AS folder FROM audiobook_group_reviews
  WHERE id=$2 AND root_id=$1 AND reason='large_folder' AND resolved_at IS NULL
   AND media_item_id IS NULL
   AND CASE WHEN jsonb_typeof(group_keys)='array' THEN jsonb_array_length(group_keys)=1 ELSE false END
   AND left(group_keys->>0,7)='folder:' AND length(group_keys->>0) BETWEEN 8 AND 4006`,
  [key.rootId,key.reviewId])).rows[0];
 if(!review||review.folder.split('/').some(part=>!part||part==='.'||part==='..'||/[\\:]/.test(part)))
  throw new OversizedInventoryNotEligible('No exact oversized review scope');

 const args=[...bind.slice(0,3),review.folder];
 const materialize=limit<LIMIT?' MATERIALIZED':'';
 const joined=`
  WITH scanned AS${materialize} (
   SELECT o.relative_path,o.content_hash,o.kind,
    NULLIF(btrim(o.metadata->>'workId'),'') IS NULL AS untagged_work
   FROM library_scan_observations o WHERE o.job_id=$2 AND o.epoch=$3
    AND left(o.relative_path,length($4)+1)=$4||'/'
  ), catalog AS${materialize} (
   SELECT s.id AS source_id,s.media_item_id,s.relative_path,s.content_hash,
    s.present AND m.kind='audiobook' AND m.availability='ready'
     AND m.content_sha256=s.content_hash AND NULLIF(btrim(m.metadata->>'workId'),'') IS NULL
     AND NOT EXISTS(SELECT 1 FROM source_files peer WHERE peer.media_item_id=s.media_item_id AND peer.id<>s.id) AS eligible
   FROM source_files s JOIN media_items m ON m.id=s.media_item_id
   WHERE s.root_id=$1 AND left(s.relative_path,length($4)+1)=$4||'/'
  )`;
 const invalid=`c.source_id IS NULL OR o.relative_path IS NULL OR c.eligible IS NOT TRUE
   OR c.content_hash<>o.content_hash OR o.kind<>'audiobook' OR NOT o.untagged_work
   OR strpos(substr(o.relative_path,length($4)+2),'/')<>0`;
 if(limit<LIMIT){
  // Small publisher: compare both complete scopes once on one snapshot and
  // accept at most the explicit bound. Don't rebuild the join per ID page.
  const rows=(await client.query<ExactInventoryRow & {invalid:boolean}>(`${joined}
   SELECT c.source_id AS "sourceId",c.media_item_id AS "mediaId",c.content_hash AS "contentHash",
    COALESCE(${invalid},true) AS invalid
   FROM scanned o FULL JOIN catalog c USING(relative_path)
   ORDER BY c.source_id LIMIT $5`,[...args,limit+1])).rows;
  if(rows.length<=1000||rows.length>limit||rows.some(row=>row.invalid))
   throw new OversizedInventoryNotEligible('Oversized review inventory is not exact');
  for(let offset=0;offset<rows.length;offset+=PAGE)
   await acceptPage(rows.slice(offset,offset+PAGE).map(({sourceId,mediaId,contentHash})=>({sourceId,mediaId,contentHash})));
  return rows.length;
 }
 const proof=(await client.query<{count:number;invalid:boolean}>(`${joined}
  SELECT count(*)::int AS count,COALESCE(bool_or(${invalid}),false) AS invalid
  FROM scanned o FULL JOIN catalog c USING(relative_path)`,args)).rows[0]!;
 if(proof.invalid||proof.count<=1000||proof.count>limit)throw new OversizedInventoryNotEligible('Oversized review inventory is not exact');

 let count=0,cursor:string|null=null;
 while(count<proof.count){
  const page:ExactInventoryRow[]=(await client.query<ExactInventoryRow>(`${joined}
   SELECT c.source_id AS "sourceId",c.media_item_id AS "mediaId",c.content_hash AS "contentHash"
   FROM catalog c JOIN scanned o USING(relative_path)
   WHERE ($5::uuid IS NULL OR c.source_id>$5::uuid) ORDER BY c.source_id LIMIT $6`,
   [...args,cursor,PAGE])).rows;
  if(!page.length||count+page.length>proof.count)throw new Error('Oversized review inventory changed');
  await acceptPage(page);
  cursor=page.at(-1)!.sourceId;
  count+=page.length;
 }
 return count;
}
