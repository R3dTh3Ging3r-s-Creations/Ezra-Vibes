import type {BookSummary} from './audiobook-api';

// Presentation only. Keep catalog values intact for search, edits and review.
// Only split a numbered anthology row with explicit title, author and year.
export function bookLabel({id,title,author}: Pick<BookSummary,'id'|'title'|'author'>) {
  if (author && /^Top \d+ .+ Books$/i.test(author)) {
    const collection = /^(\d{1,3}) - (.+) - ([^-]+) - (\d{4})$/.exec(title);
    if (collection) return {id, title:collection[2]!, author:collection[3]!,
      collection:author+' · '+Number(collection[1])};
  }
  const numbered = /^(DW\d{2})-(.+)$/.exec(title);
  if (numbered && author==='Terry Pratchett') {
    return {id, title:numbered[2]!, author, collection:numbered[1]};
  }
  return {id,title,author,collection:null};
}
