import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';

export const MAX_AUDIOBOOK_BOOKMARKS_PER_BOOK=10_000;
/** No eviction: only new keyed creates stop at this durable per-profile cap. */
export const MAX_AUDIOBOOK_BOOKMARK_CREATE_RECEIPTS=100_000;
export class AudiobookStateError extends Error {
  constructor(readonly code:'INVALID_INPUT'|'CHAPTER_UNAVAILABLE'|'PROFILE_UNAVAILABLE'|'INVALID_BOOKMARK_ORDER'|'BOOKMARK_LIMIT_REACHED'|'STALE_PROGRESS'|'BOOKMARK_CREATE_CONFLICT'|'BOOKMARK_RECEIPT_LIMIT_REACHED') {
    super(code);
  }
}
export interface AudiobookProgress {
  bookId:string;
  chapterId:string;
  positionMs:number;
  completed:boolean;
  updatedAt:Date;
  revision:number;
}
export interface AudiobookBookmark {
  id:string;
  bookId:string;
  chapterId:string;
  positionMs:number;
  label:string;
  sortOrder:number;
  createdAt:Date;
}
type ProgressRow=Omit<AudiobookProgress,'positionMs'|'revision'> & {positionMs:string;revision:string};
type BookmarkRow=Omit<AudiobookBookmark,'positionMs'|'sortOrder'> & {positionMs:string;sortOrder:string};

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function id(value:string):void {if(typeof value!=='string'||!uuid.test(value))throw new AudiobookStateError('INVALID_INPUT');}
function position(value:number):void {if(!Number.isSafeInteger(value)||value<0)throw new AudiobookStateError('INVALID_INPUT');}
function labelValue(value:string):void {
  if(typeof value!=='string'||value.includes('\0')||Array.from(value).length>1024)throw new AudiobookStateError('INVALID_INPUT');
}
function safeNumber(value:string):number {
  const number=Number(value);
  if(!Number.isSafeInteger(number)||number<0)throw new AudiobookStateError('INVALID_INPUT');
  return number;
}
function progress(row:ProgressRow):AudiobookProgress {return {...row,positionMs:safeNumber(row.positionMs),revision:safeNumber(row.revision)};}
function bookmark(row:BookmarkRow):AudiobookBookmark {return {...row,positionMs:safeNumber(row.positionMs),sortOrder:safeNumber(row.sortOrder)};}
const progressColumns='book_id AS "bookId",chapter_id AS "chapterId",position_ms::text AS "positionMs",completed,updated_at AS "updatedAt",revision::text AS revision';
const bookmarkColumns='id,book_id AS "bookId",chapter_id AS "chapterId",position_ms::text AS "positionMs",label,sort_order::text AS "sortOrder",created_at AS "createdAt"';

/** The caller supplies the profile from the verified Members identity, never
 * from a request body. All personal-state queries constrain that profile. */
export class AudiobookProgressRepository {
  constructor(private readonly database:Pool){}

  async loadProgress(owner:string,bookId:string):Promise<AudiobookProgress|null> {
    id(owner);id(bookId);
    const result=await this.database.query<ProgressRow>(`SELECT ${progressColumns} FROM audiobook_progress WHERE profile_id=$1 AND book_id=$2`,[owner,bookId]);
    return result.rows[0]?progress(result.rows[0]):null;
  }

  async saveProgress(owner:string,bookId:string,chapterId:string,positionMs:number,completed:boolean):Promise<AudiobookProgress> {
    id(owner);id(bookId);id(chapterId);position(positionMs);
    if(typeof completed!=='boolean')throw new AudiobookStateError('INVALID_INPUT');
    // Selecting the (book, chapter) pair prevents cross-book references; the
    // composite FK remains the final protection against concurrent deletion.
    const result=await this.database.query<ProgressRow>(`INSERT INTO audiobook_progress(profile_id,book_id,chapter_id,position_ms,completed,revision)
      SELECT $1,$2,c.id,$4,$5,1 FROM audiobook_chapters c WHERE c.book_id=$2 AND c.id=$3
      ON CONFLICT(profile_id,book_id) DO UPDATE SET chapter_id=EXCLUDED.chapter_id,position_ms=EXCLUDED.position_ms,completed=EXCLUDED.completed,updated_at=CURRENT_TIMESTAMP,revision=audiobook_progress.revision+1
      WHERE NOT audiobook_progress.versioned AND audiobook_progress.revision<9007199254740991
      RETURNING ${progressColumns}`,[owner,bookId,chapterId,positionMs,completed]);
    if(!result.rows[0])await this.progressWriteFailure(bookId,chapterId);
    return progress(result.rows[0]);
  }

  private async progressWriteFailure(bookId:string,chapterId:string):Promise<never> {
    const chapter=await this.database.query('SELECT 1 FROM audiobook_chapters WHERE book_id=$1 AND id=$2',[bookId,chapterId]);
    throw new AudiobookStateError(chapter.rowCount?'STALE_PROGRESS':'CHAPTER_UNAVAILABLE');
  }

  /** Compare server revisions, never client timestamps or playback position.
   * A successful versioned write fences legacy clients for this profile/book. */
  async saveVersionedProgress(owner:string,bookId:string,chapterId:string,positionMs:number,completed:boolean,expectedRevision:number):Promise<AudiobookProgress> {
    id(owner);id(bookId);id(chapterId);position(positionMs);position(expectedRevision);
    if(typeof completed!=='boolean')throw new AudiobookStateError('INVALID_INPUT');
    if(expectedRevision===0){
      const inserted=await this.database.query<ProgressRow>(`INSERT INTO audiobook_progress(profile_id,book_id,chapter_id,position_ms,completed,revision,versioned)
        SELECT $1,$2,c.id,$4,$5,1,TRUE FROM audiobook_chapters c WHERE c.book_id=$2 AND c.id=$3
        ON CONFLICT(profile_id,book_id) DO NOTHING RETURNING ${progressColumns}`,[owner,bookId,chapterId,positionMs,completed]);
      if(inserted.rows[0])return progress(inserted.rows[0]);
    }
    const updated=await this.database.query<ProgressRow>(`UPDATE audiobook_progress AS p SET chapter_id=$3,position_ms=$4,completed=$5,
      updated_at=CURRENT_TIMESTAMP,revision=p.revision+1,versioned=TRUE
      WHERE p.profile_id=$1 AND p.book_id=$2 AND p.revision=$6 AND p.revision<9007199254740991
      AND EXISTS (SELECT 1 FROM audiobook_chapters c WHERE c.book_id=$2 AND c.id=$3)
      RETURNING ${progressColumns}`,[owner,bookId,chapterId,positionMs,completed,expectedRevision]);
    if(!updated.rows[0])await this.progressWriteFailure(bookId,chapterId);
    return progress(updated.rows[0]);
  }

  async listBookmarks(owner:string,bookId:string):Promise<AudiobookBookmark[]> {
    id(owner);id(bookId);
    const result=await this.database.query<BookmarkRow>(`SELECT ${bookmarkColumns} FROM audiobook_bookmarks
      WHERE profile_id=$1 AND book_id=$2 ORDER BY sort_order,created_at,id`,[owner,bookId]);
    return result.rows.map(bookmark);
  }

  /** Lock the profile while editing bookmarks so add, delete and reorder cannot
   * observe or publish conflicting positions. This does not lock other users. */
  private async editBookmarks<T>(owner:string,work:(client:PoolClient)=>Promise<T>):Promise<T> {
    const client=await this.database.connect();
    try {
      await client.query('BEGIN');
      const profile=await client.query('SELECT id FROM profiles WHERE id=$1 FOR UPDATE',[owner]);
      if(!profile.rowCount)throw new AudiobookStateError('PROFILE_UNAVAILABLE');
      const result=await work(client);
      await client.query('COMMIT');return result;
    } catch(error) {await client.query('ROLLBACK');throw error;}
    finally {client.release();}
  }

  async createBookmark(owner:string,bookId:string,chapterId:string,positionMs:number,label='',createId?:string):Promise<AudiobookBookmark> {
    id(owner);id(bookId);id(chapterId);position(positionMs);labelValue(label);
    if(createId!==undefined)id(createId);
    // PostgreSQL UUIDs are case-insensitive and -0 is stored as 0. Hash the same
    // typed values we store; preserve label text exactly (including Unicode).
    const payloadHash=createId===undefined?undefined:createHash('sha256').update(JSON.stringify(['bookmark-create-v1',bookId.toLowerCase(),chapterId.toLowerCase(),positionMs===0?0:positionMs,label]),'utf8').digest('hex');
    return this.editBookmarks(owner,async client=>{
      if(createId!==undefined){
        const receipt=await client.query<{bookmark_id:string;payload_sha256:string}>('SELECT bookmark_id,payload_sha256 FROM audiobook_bookmark_create_receipts WHERE profile_id=$1 AND create_id=$2',[owner,createId]);
        if(receipt.rows[0]){
          if(receipt.rows[0].payload_sha256!==payloadHash)throw new AudiobookStateError('BOOKMARK_CREATE_CONFLICT');
          const existing=await client.query<BookmarkRow>(`SELECT ${bookmarkColumns} FROM audiobook_bookmarks WHERE profile_id=$1 AND book_id=$2 AND id=$3`,[owner,bookId,receipt.rows[0].bookmark_id]);
          if(!existing.rows[0])throw new AudiobookStateError('BOOKMARK_CREATE_CONFLICT');
          return bookmark(existing.rows[0]);
        }
        const receipts=await client.query<{full:boolean}>('SELECT COUNT(*) >= $2 AS full FROM audiobook_bookmark_create_receipts WHERE profile_id=$1',[owner,MAX_AUDIOBOOK_BOOKMARK_CREATE_RECEIPTS]);
        if(receipts.rows[0].full)throw new AudiobookStateError('BOOKMARK_RECEIPT_LIMIT_REACHED');
      }
      // The profile row lock serializes both capacity checks and creation with
      // add/delete/reorder. Existing keys return before either capacity check.
      const count=await client.query<{full:boolean}>('SELECT COUNT(*) >= $3 AS full FROM audiobook_bookmarks WHERE profile_id=$1 AND book_id=$2',[owner,bookId,MAX_AUDIOBOOK_BOOKMARKS_PER_BOOK]);
      if(count.rows[0].full)throw new AudiobookStateError('BOOKMARK_LIMIT_REACHED');
      const result=await client.query<BookmarkRow>(`INSERT INTO audiobook_bookmarks(id,profile_id,book_id,chapter_id,position_ms,label,sort_order)
        SELECT $1,$2,$3,c.id,$5,$6,COALESCE((SELECT MAX(sort_order)+1 FROM audiobook_bookmarks WHERE profile_id=$2 AND book_id=$3),0)
        FROM audiobook_chapters c WHERE c.book_id=$3 AND c.id=$4 RETURNING ${bookmarkColumns}`,
      [randomUUID(),owner,bookId,chapterId,positionMs,label]);
      if(!result.rows[0])throw new AudiobookStateError('CHAPTER_UNAVAILABLE');
      if(createId!==undefined)await client.query('INSERT INTO audiobook_bookmark_create_receipts(profile_id,create_id,book_id,bookmark_id,payload_sha256) VALUES($1,$2,$3,$4,$5)',[owner,createId,bookId,result.rows[0].id,payloadHash]);
      return bookmark(result.rows[0]);
    });
  }

  async deleteBookmark(owner:string,bookId:string,bookmarkId:string):Promise<boolean> {
    id(owner);id(bookId);id(bookmarkId);
    return this.editBookmarks(owner,async client=>{
      const result=await client.query('DELETE FROM audiobook_bookmarks WHERE profile_id=$1 AND book_id=$2 AND id=$3',[owner,bookId,bookmarkId]);
      return result.rowCount===1;
    });
  }

  async reorderBookmarks(owner:string,bookId:string,bookmarkIds:readonly string[]):Promise<void> {
    id(owner);id(bookId);
    if(!Array.isArray(bookmarkIds)||bookmarkIds.some(value=>typeof value!=='string'||!uuid.test(value))||new Set(bookmarkIds).size!==bookmarkIds.length)throw new AudiobookStateError('INVALID_BOOKMARK_ORDER');
    await this.editBookmarks(owner,async client=>{
      const existing=await client.query<{id:string}>('SELECT id FROM audiobook_bookmarks WHERE profile_id=$1 AND book_id=$2',[owner,bookId]);
      const expected=new Set(existing.rows.map(row=>row.id));
      if(expected.size!==bookmarkIds.length||bookmarkIds.some(value=>!expected.has(value)))throw new AudiobookStateError('INVALID_BOOKMARK_ORDER');
      if(bookmarkIds.length)await client.query(`UPDATE audiobook_bookmarks AS b SET sort_order=ordered.position
        FROM UNNEST($1::uuid[],$2::bigint[]) AS ordered(id,position)
        WHERE b.id=ordered.id AND b.profile_id=$3 AND b.book_id=$4`,[bookmarkIds,bookmarkIds.map((_,index)=>index),owner,bookId]);
    });
  }
}
