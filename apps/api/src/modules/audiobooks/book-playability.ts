import {playableAudioExtensions} from '../media/format-policy.js';

// A book stays discoverable while any of its chapters has a ready file in a
// configured root. This is a read filter: recorded book/chapter identity and
// saved reader state remain available through direct detail and state routes.
export function bookHasPlayableChapter(bookIdSql:string,rootsSql:string):string{
 return `EXISTS (
   SELECT 1 FROM audiobook_chapter_sources cs
   JOIN media_items m ON m.id=cs.media_item_id AND m.kind='audiobook' AND m.availability='ready'
   JOIN source_files f ON f.media_item_id=m.id AND f.present AND f.root_id=ANY(${rootsSql}::text[])
   WHERE cs.book_id=${bookIdSql} AND ${playableSourceExtensionSql('f.relative_path')}
 )`;
}

export function playableSourceExtensionSql(pathSql:string):string{
 return `lower(substring(${pathSql} from '[.][^./]+$'))=ANY(ARRAY[${playableAudioExtensions.map(extension=>"'"+extension+"'").join(',')}])`;
}
