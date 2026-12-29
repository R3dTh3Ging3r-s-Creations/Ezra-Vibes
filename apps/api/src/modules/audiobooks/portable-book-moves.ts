import type {PoolClient} from 'pg';

// A missing path alone is never a removal. A completed leaf on both sides
// and one verified rename of the same file can disprove a duplicate created
// by an additive scan. Do not touch chapters or partially assigned reviews.
export async function reconcileBookMoves(client:PoolClient,root:string,attempt:string,job:string,actor:string){
 const {rowCount}=await client.query(`
   CREATE TEMP TABLE portable_book_moves ON COMMIT DROP AS
   WITH folders AS (
    SELECT r.id,r.group_keys->>0 AS key FROM audiobook_group_reviews r
    WHERE r.root_id=$1 AND r.resolved_at IS NULL AND r.reason='large_folder'
      AND r.media_item_id IS NULL AND jsonb_array_length(r.group_keys)=1
      AND NOT EXISTS (SELECT 1 FROM audiobook_review_assignments a WHERE a.review_id=r.id)
   ), paired AS (
    SELECT media_item_id FROM source_files
    WHERE root_id=$1 AND present GROUP BY media_item_id HAVING count(*)=2
   ), paths AS MATERIALIZED (
    SELECT s.id,s.media_item_id,s.content_hash,s.relative_path,
      'folder:'||regexp_replace(s.relative_path,'/[^/]+$','') AS folder,
      f.attempt=$2 AS current,f.published,f.fingerprint::jsonb AS stamp
    FROM paired JOIN source_files s USING(media_item_id)
    JOIN portable_scan_files f USING(root_id,relative_path)
    JOIN portable_scan_directories d ON d.root_id=$1 AND d.attempt=$2 AND d.leaf_job=$3
      AND d.path=regexp_replace(s.relative_path,'/[^/]+$','')
      AND d.leaf_work @> '{"rejected":0,"skipped":0}' AND d.leaf_scope=f.fingerprint::jsonb->>0
    WHERE s.root_id=$1 AND s.present AND f.observation->>'contentHash'=s.content_hash
      AND f.observation->>'kind'='audiobook'
   )
   SELECT p.id AS previous_id,q.id AS current_id,p.media_item_id,p.relative_path AS previous_path,
     q.relative_path AS current_path,p.folder,q.folder AS destination,folders.id AS review_id
   FROM paths p JOIN paths q USING(media_item_id,content_hash)
   JOIN folders ON folders.key=p.folder
   WHERE p.published AND NOT p.current AND q.current AND p.folder<>q.folder
     AND jsonb_array_length(p.stamp)=6 AND jsonb_array_length(q.stamp)=6
     AND p.stamp-5=q.stamp-5 AND p.stamp->>2<>'0'
     AND NOT EXISTS(SELECT 1 FROM audiobook_chapter_sources c WHERE c.media_item_id=p.media_item_id)
     AND NOT EXISTS(SELECT 1 FROM audiobook_upload_catalog_sources c WHERE c.media_item_id=p.media_item_id)
     AND NOT EXISTS(SELECT 1 FROM audiobook_group_reviews r
        JOIN audiobook_review_assignments a ON a.review_id=r.id
        WHERE r.root_id=$1 AND r.resolved_at IS NULL)
 `,[root,attempt,job]);
 if(!rowCount)return false;
 // Keep the old source, its tags and the review history. A reappearance
 // re-enters the normal conflict checks on the next verified scan.
 const updated=await client.query(`UPDATE source_files s SET present=false
   FROM portable_book_moves m WHERE s.id=m.previous_id AND s.present AND s.root_id=$1`,[root]);
 if(updated.rowCount!==rowCount)throw Error('Audiobook move set changed');
 await client.query(`UPDATE portable_scan_files f SET published=false
   FROM portable_book_moves m WHERE f.root_id=$1 AND f.relative_path=m.current_path AND f.attempt=$2`,[root,attempt]);
 await client.query(`UPDATE audiobook_group_reviews r SET resolved_at=now()
   FROM portable_book_moves m WHERE r.root_id=$1 AND r.resolved_at IS NULL
    AND r.reason='shared_content' AND r.media_item_id=m.media_item_id
    AND jsonb_array_length(r.group_keys)=2 AND r.group_keys ?& ARRAY[m.folder,m.destination]
    AND NOT EXISTS(SELECT 1 FROM audiobook_review_assignments a WHERE a.review_id=r.id)`,[root]);
 await client.query(`UPDATE audiobook_group_reviews r SET resolved_at=now()
   FROM (SELECT DISTINCT review_id,folder FROM portable_book_moves) m WHERE r.id=m.review_id
    AND r.resolved_at IS NULL AND (SELECT count(*) FROM source_files s
      WHERE s.root_id=$1 AND s.present AND 'folder:'||regexp_replace(s.relative_path,'/[^/]+$','')=m.folder)<=300`,[root]);
 await client.query(`INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details)
    SELECT gen_random_uuid(),$2,'library.book_source_moved','media_item',media_item_id,
      jsonb_build_object('rootId',$1::text,'previousSource',previous_id,'currentSource',current_id)
    FROM portable_book_moves`,[root,actor]);
 return true;
}
