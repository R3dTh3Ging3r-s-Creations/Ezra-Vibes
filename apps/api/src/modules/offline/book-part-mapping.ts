import type {Pool} from 'pg';

/** Internal catalog lookup only. Embedded chapters need a separate byte contract. */
export interface OfflineBookPartMapping {
  resolveWholeFilePart(bookId:string,chapterId:string):Promise<string|null>;
}
// Most chapters need one chunk; total bytes and signed manifest size remain bounded separately.
export const maxOfflineBookParts=256;
export interface WholeFileBookPart {chapterId:string;mediaId:string}
export interface OfflineBookManifestMapping {
 resolveWholeFileBook(bookId:string):Promise<WholeFileBookPart[]|null>;
}
export class PostgresOfflineBookPartMapping implements OfflineBookPartMapping,OfflineBookManifestMapping {
  constructor(private readonly database:Pool) {}
  /** Keep all chapters, including unmapped ones, so incomplete books fail. */
  async resolveWholeFileBook(bookId:string):Promise<WholeFileBookPart[]|null>{
    const result=await this.database.query<{chapter_id:string;media_ids:Array<string|null>}>(`
      SELECT c.id AS chapter_id,ARRAY(SELECT CASE WHEN s.segment_kind='whole_file' AND
            m.kind='audiobook' AND m.availability='ready' THEN m.id ELSE NULL END
        FROM audiobook_chapter_sources s JOIN media_items m ON m.id=s.media_item_id
        WHERE s.book_id=c.book_id AND s.chapter_id=c.id LIMIT 2) AS media_ids
      FROM audiobook_chapters c WHERE c.book_id=$1
      ORDER BY c.sort_order,c.id LIMIT $2`,[bookId,maxOfflineBookParts+1]);
    if(result.rows.length<1||result.rows.length>maxOfflineBookParts)return null;
    const parts:WholeFileBookPart[]=[];
    for(const row of result.rows){
      const mediaId=row.media_ids[0];
      if(row.media_ids.length!==1||!mediaId)return null;
      parts.push({chapterId:row.chapter_id,mediaId});
    }
    return parts;
  }
  async resolveWholeFilePart(bookId:string,chapterId:string):Promise<string|null>{
    const result=await this.database.query<{media_id:string;segment_kind:string;kind:string;availability:string}>(`
      SELECT s.media_item_id AS media_id,s.segment_kind,m.kind,m.availability
      FROM audiobook_chapter_sources s JOIN media_items m ON m.id=s.media_item_id
      WHERE s.book_id=$1 AND s.chapter_id=$2 LIMIT 2`,[bookId,chapterId]);
    const row=result.rows[0];
    return result.rows.length===1&&row?.segment_kind==='whole_file'&&row.kind==='audiobook'&&row.availability==='ready'?row.media_id:null;
  }
}
