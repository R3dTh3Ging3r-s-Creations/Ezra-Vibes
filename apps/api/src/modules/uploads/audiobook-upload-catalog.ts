import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {ResumableUploadError} from './resumable-session-store.js';

type CatalogPart={ordinal:number;relativePath:string;hash:string;title:string;metadata:unknown;sessionId:string;sizeBytes:number;chunkCount:number};
type CatalogInput={groupId:string;rootId:string;manifest:string;rootGeneration:string;quarantineGeneration:string;approvedBy:string;ownerId:string;directoryDevice:string;directoryInode:string;parts:readonly CatalogPart[]};
const invalid=()=>new ResumableUploadError();
function titleOf(value:string){return value.replace(/\0/g,' ').trim().slice(0,1024);}

/** Called only with the exact verified promoted sources and common media admission.
 * Logical rows and the scanner gate all share the outer caller transaction. */
export async function commitAudiobookUploadCatalog(client:PoolClient,input:CatalogInput){
 const {groupId,rootId,manifest,rootGeneration,quarantineGeneration,approvedBy,ownerId,directoryDevice,directoryInode,parts}=input;
 if(parts.length<2||parts.length>8||parts.some((part,index)=>part.ordinal!==index+1)||new Set(parts.map(part=>part.hash)).size!==parts.length)throw invalid();
 await client.query("SELECT pg_advisory_xact_lock(hashtext('library-reconciliation'))");
 const bookId=randomUUID(),first=parts[0]!;
 const metadata=first.metadata;
 const tags=metadata&&typeof metadata==='object'&&!Array.isArray(metadata)?metadata as Record<string,unknown>:{};
 const title=titleOf(typeof tags.album==='string'?tags.album:'')||titleOf(first.title)||'Uploaded audiobook';
 await client.query('INSERT INTO audiobooks(id,title) VALUES($1,$2)',[bookId,title]);
 await client.query(`INSERT INTO audiobook_upload_group_catalog
  (group_id,book_id,root_id,manifest_sha256,root_generation,quarantine_generation,part_count,owner_profile_id,approved_by,directory_device,directory_inode)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[groupId,bookId,rootId,manifest,rootGeneration,quarantineGeneration,parts.length,ownerId,approvedBy,directoryDevice,directoryInode]);
 for(const part of parts){
  const mediaId=randomUUID(),sourceId=randomUUID(),chapterId=randomUUID(),display=titleOf(part.title)||'Chapter '+part.ordinal;
  const encoded=JSON.stringify(part.metadata??{});
  // Never adopt preexisting content, including ordinary library items, duplicates,
  // or a track with the same bytes. A conflict aborts every catalog row.
  await client.query(`INSERT INTO media_items(id,kind,title,metadata,availability,content_sha256)
   VALUES($1,'audiobook',$2,$3,'ready',$4)`,[mediaId,display,encoded,part.hash]);
  await client.query(`INSERT INTO source_files(id,media_item_id,root_id,relative_path,content_hash,present)
   VALUES($1,$2,$3,$4,$5,true)`,[sourceId,mediaId,rootId,part.relativePath,part.hash]);
  await client.query(`INSERT INTO source_metadata_snapshots(source_file_id,content_hash,kind,title,metadata,metadata_truncated)
   VALUES($1,$2,'audiobook',$3,$4,false)`,[sourceId,part.hash,display,encoded]);
  await client.query('INSERT INTO audiobook_chapters(id,book_id,title,sort_order) VALUES($1,$2,$3,$4)',[chapterId,bookId,display,part.ordinal-1]);
  await client.query('INSERT INTO audiobook_chapter_sources(chapter_id,book_id,media_item_id) VALUES($1,$2,$3)',[chapterId,bookId,mediaId]);
  await client.query(`INSERT INTO audiobook_upload_catalog_sources(group_id,book_id,root_id,ordinal,relative_path,content_sha256,chapter_id,media_item_id,staging_session_id,staging_size,staging_chunks)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[groupId,bookId,rootId,part.ordinal,part.relativePath,part.hash,chapterId,mediaId,part.sessionId,part.sizeBytes,part.chunkCount]);
  const session=await client.query(`UPDATE resumable_upload_sessions SET status='published_cleanup_pending'
   WHERE id=$1 AND owner_profile_id=$2 AND kind='audiobook' AND content_sha256=$3 AND size_bytes=$4 AND chunk_count=$5
    AND status='pending_review' AND assembly_reserved`,[part.sessionId,ownerId,part.hash,part.sizeBytes,part.chunkCount]);
  const review=await client.query(`UPDATE resumable_upload_reviews SET status='published',approved_by=$3,approved_at=clock_timestamp()
   WHERE session_id=$1 AND owner_profile_id=$2 AND kind='audiobook' AND status='pending'`,[part.sessionId,ownerId,approvedBy]);
  if(session.rowCount!==1||review.rowCount!==1)throw invalid();
 }
 await client.query(`INSERT INTO admin_audit_events(id,actor_profile_id,action,target_type,target_id,details)
  VALUES($1,$2,'audiobook_upload_group.catalog_committed','audiobook_upload_group',$3,$4)`,
  [randomUUID(),approvedBy,groupId,JSON.stringify({bookId,rootId,manifest,parts:parts.length})]);
 const released=await client.query(`DELETE FROM audiobook_upload_group_reservations
  WHERE group_id=$1 AND root_id=$2 AND manifest_sha256=$3 AND root_generation=$4 AND quarantine_generation=$5 AND directory_inode IS NOT NULL`,
  [groupId,rootId,manifest,rootGeneration,quarantineGeneration]);
 if(released.rowCount!==1)throw invalid();
 return {groupId,state:'catalog_committed' as const,partCount:parts.length,bookId};
}
