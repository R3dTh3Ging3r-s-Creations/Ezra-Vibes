import type {BookDetail} from './audiobook-api';

function credit(value:unknown):string|null {
 if(typeof value!=='string')return null;
 const normalized=value.trim();
 return normalized || null;
}

export function BookDetailsPanel({book}:{book:BookDetail}){
 const {bookCredits:verified}=book;
 const author=credit(verified?.author),catalog=author?null:credit(book.author);
 const narrator=credit(verified?.narrator),publisher=credit(verified?.publisher),series=credit(verified?.series);
 const position=series?credit(verified?.seriesPosition):null;
 const chapters=Number.isSafeInteger(book.chapterCount)&&book.chapterCount>0?String(book.chapterCount):null;
 const facts=[['Author',author],['Catalog credit',catalog],['Narrator',narrator],['Publisher',publisher],
  ['Series',series],['Book number',position],['Chapter count',chapters]] as const;
 if(!facts.some(([,value])=>value!==null))return null;
 return <details className="book-info">
  <summary>Book details</summary>
  <dl>{facts.flatMap(([label,value])=>value===null?[]:[<div key={label}><dt>{label}</dt><dd>{value}</dd></div>])}</dl>
 </details>;
}
