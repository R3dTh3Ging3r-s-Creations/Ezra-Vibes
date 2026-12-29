import {useCatalogRevision} from '../api/useCatalogRevision';
import {useId,useEffect,useRef,useState} from 'react';
import {Link,useLocation,useSearchParams} from 'react-router-dom';
import {AudiobookHttpError,audiobookRequest,type BookSummary} from './audiobook-api';
import {usePlayback} from '../music/PlaybackProvider';
import './audiobooks.css';
import {downloadShelf} from '../offline/BookDownloadAction';
import {BookCover} from './BookCover';
import {bookLabel} from './book-label';

function BookCard({book,featured=false,inSeries=false}:{book:BookSummary;featured?:boolean;inSeries?:boolean}){
 const titleId=useId(),infoId=useId(),label=bookLabel(book);
 return <li className={featured?"audiobook-card audiobook-card-featured":"audiobook-card"}>
  <Link to={`/audiobooks/${encodeURIComponent(book.id)}`} aria-labelledby={titleId} aria-describedby={infoId}>
   <BookCover book={label}/>
   <div className="audiobook-card-body"><h3 id={titleId}>{label.title}</h3>
    <div id={infoId}>{label.author&&<p>{label.author}</p>}
     {inSeries
       ? book.seriesPosition&&<span className="jacket-series">Book {book.seriesPosition}</span>
       : book.series&&<span className="jacket-series">{book.series}{book.seriesPosition&&' · #'+book.seriesPosition}</span>}
     {(book.narrator||book.edition)&&<small>{book.narrator?'Read by '+book.narrator:book.edition}</small>}
     <small>{label.collection?.startsWith('DW') && label.collection+' · '}{book.chapterCount} {book.chapterCount===1?'chapter':'chapters'}</small>
    {book.progress&&<p className="audiobook-book-progress">{book.progress.completed?'Finished':'In progress'}</p>}</div>
   </div>
  </Link>
 </li>;
}
type GenreFacet={key:string;label:string;count:number};
type Facets={categories:{fiction:number;nonfiction:number};genres:GenreFacet[]};
type ShelfHome={recent?:BookSummary[];resume:BookSummary[];suggestions:{personalized:boolean;items:BookSummary[]};genres:(GenreFacet&{items:BookSummary[]})[]};
type SeriesOption={name:string;count:number};
type ShelfBrowse={items:BookSummary[];series?:SeriesOption[];nextCursor:string|null;total:number;facets:Facets};
function BookRow({items,lead=false,inSeries=false}:{items:BookSummary[];lead?:boolean;inSeries?:boolean}){
 return items.length>0?<ul className={lead?"audiobook-grid audiobook-resume-grid":inSeries?"audiobook-grid series-grid":"audiobook-grid"}>{items.map((book,index)=><BookCard key={book.id} book={book} inSeries={inSeries} featured={lead&&index===0}/>)}</ul>:null;
}
function catalogHref(genre:string){return '/audiobooks?'+new URLSearchParams({view:'browse',genre});}

type PageState={key:string;status:'ready'|'error';items:BookSummary[];next:string|null;indexing:boolean;error?:string;statusCode?:number;home?:ShelfHome;total?:number;series?:SeriesOption[];facets?:Facets};
const browseUrl='/audiobooks?view=browse';

export function AudiobookLibrary(){
 const {memberAccess}=usePlayback();
 const verified=memberAccess?.path==='/audiobooks'?memberAccess.session:undefined;
 const profileId=verified?.profileId,version=verified?.audiobookBookshelfVersion;
 return <Bookshelf key={JSON.stringify([profileId,version])} profileId={profileId} version={version}/>;
}

function Bookshelf({profileId,version}:{profileId?:string;version?:1}){
 const inputRef=useRef<HTMLInputElement>(null),heading=useRef<HTMLHeadingElement>(null);
 const [params,setParams]=useSearchParams(),location=useLocation();
 const query=(params.get('q')??'').trim().slice(0,200);
 const [unsupported,setUnsupported]=useState(false),[personalize,setPersonalize]=useState(false);
 const supported=version===1&&!unsupported;
 const [savedFacets,setSavedFacets]=useState<{q:string;value:Facets}>();
 const sort=supported&&params.get('sort')==='author'?'author':'title';
 const requestedCategory=params.get('category');
 const category=supported&&(requestedCategory==='fiction'||requestedCategory==='nonfiction')?requestedCategory:'';
 const genre=supported?(params.get('genre')??'').trim().slice(0,160):'';
 const legacyLocation=location.state?.audiobookMode==='legacy';
 const incompatibleCursor=!supported&&!legacyLocation&&(unsupported||params.has('genre')||params.has('category')||params.has('sort'));
 const cursor=incompatibleCursor?null:params.get('cursor');
 const browse=params.get('view')==='browse'||!!query||!!cursor||!!category||!!genre||sort==='author';
 const series=query.startsWith('series:')?query.slice(7):'';
 const [input,setInput]=useState(series?'':query),[refresh,setRefresh]=useState(0),[result,setResult]=useState<PageState>();
 const focusAfterPage=useRef(false);
 const catalogRevision=useCatalogRevision(profileId,'audiobooks');
 // Older APIs have neither verified personalization nor full-catalog facets.
 // The Home preview is a labeled subset of the ordinary shared catalog only.
 const key=JSON.stringify([profileId,query,cursor,refresh,supported,supported?browse:null,sort,category,genre,supported&&!browse?personalize:null]);
 const current=result?.key===key?result:undefined;
 const history: (string|null)[]=Array.isArray(location.state?.audiobookCursors)?location.state.audiobookCursors:[];
 useEffect(()=>{setInput(series?'':query);},[query,series]);
 useEffect(()=>{
  if(!profileId)return;
  const controller=new AbortController(),request=new URLSearchParams({limit:'24'});
  if(query)request.set('q',query); if(cursor)request.set('cursor',cursor);
  const options={signal:controller.signal,headers:{'X-Expected-Profile-Id':profileId}};
  function fail(reason:unknown){
   if(controller.signal.aborted)return;
   if(supported&&reason instanceof AudiobookHttpError&&reason.status===404){
    const legacy=new URLSearchParams();
    if(browse)legacy.set('view','browse');if(query)legacy.set('q',query);
    setParams(legacy,{replace:true});setUnsupported(true);return;
   }
   setResult({key,status:'error',items:[],next:null,indexing:false,error:(reason as Error).message,
     statusCode:reason instanceof AudiobookHttpError?reason.status:undefined});
  }
  if(supported&&!browse){
   void audiobookRequest<ShelfHome>('/api/audiobooks/bookshelf/v1/home?personalize='+personalize,options)
    .then(home=>{if(!controller.signal.aborted)setResult({key,status:'ready',items:[],next:null,indexing:false,home});}).catch(fail);
  }else if(supported){
   request.set('sort',sort); if(category)request.set('category',category);if(genre)request.set('genre',genre);
   void audiobookRequest<ShelfBrowse>('/api/audiobooks/bookshelf/v1/browse?'+request,options)
    .then(value=>{if(!controller.signal.aborted){setSavedFacets({q:query,value:value.facets});setResult({key,status:'ready',items:value.items,next:value.nextCursor,indexing:false,total:value.total,series:value.series,facets:value.facets});}}).catch(fail);
  }else{
   void audiobookRequest<{items:BookSummary[];nextCursor:string|null;catalogState?:unknown}>('/api/audiobooks?'+request,options)
    .then(value=>{if(!controller.signal.aborted)setResult({key,status:'ready',items:value.items,next:value.nextCursor,indexing:value.catalogState==='indexing'});}).catch(fail);
  }
  return()=>controller.abort();
 },[key,profileId,query,cursor,supported,browse,sort,category,genre,personalize,setParams,catalogRevision]);
 useEffect(()=>{if(current&&focusAfterPage.current){focusAfterPage.current=false;const active=document.activeElement;if(active===document.body||active instanceof HTMLElement&&active.closest('.audiobook-pages'))heading.current?.focus();}},[current]);
 function openBrowse(nextQuery:string,page:string|null,nextHistory:(string|null)[]=[],filters={sort,category,genre}){
  const nextParams=new URLSearchParams({view:'browse'});
  if(nextQuery)nextParams.set('q',nextQuery);if(page)nextParams.set('cursor',page);
  if(supported){if(filters.sort!=='title')nextParams.set('sort',filters.sort);if(filters.category)nextParams.set('category',filters.category);if(filters.genre)nextParams.set('genre',filters.genre);}
  setParams(nextParams,{state:{audiobookCursors:nextHistory,audiobookMode:supported?'v1':'legacy'}});
 }
 const noBooks=current?.status==='ready'&&!current.home&&!current.items.length;
 const home=current?.home,facets=current?.facets??(savedFacets?.q===query?savedFacets.value:undefined);
 const scanning=noBooks&&!query&&!cursor&&!!current?.indexing;
 const summary=!current?'Finding your books...':noBooks?(query?`No audiobooks match “${series||query}”. Try a different title or author.`:supported&&(category||genre)?'No audiobooks match these filters.':scanning?'An audiobook scan is in progress. Refresh the library to check again.':cursor?'No audiobooks on this page. Try the previous page.':'The audiobook library is empty. An administrator can scan it to add books.'):'';
 const shown=current?.status==='ready'?(browse?current.items:current.items.slice(0,6)):[];
 return <section className="audiobook-library audiobook-bookshelf">
  <header className="audiobook-hero bookshelf-hero">
   <h1>Audiobooks</h1>
  <nav className="bookshelf-nav" aria-label="Audiobooks sections">
   <Link to="/audiobooks" aria-current={browse?undefined:'page'}>Home</Link>
   <Link to={browseUrl} aria-current={browse?'page':undefined}>Browse all</Link>
   {import.meta.env.MODE !== 'guest' && <Link className="bookshelf-downloads" to={downloadShelf}>Downloads</Link>}
  </nav>
  </header>
  <form className="audiobook-search" onSubmit={event=>{event.preventDefault();openBrowse(input.trim(),null);}}>
   <label><span>Search audiobooks</span><input ref={inputRef} type="search" value={input} maxLength={200} onChange={event=>setInput(event.target.value)} placeholder="Title, author, series or narrator" /></label><button type="submit">Search</button>
  </form>
  {supported&&browse&&<div className="bookshelf-filters">
   {!!current?.series?.length&&<label className="series-filter">Series<select aria-label="Series" value={series} onChange={event=>openBrowse(event.target.value?'series:'+event.target.value:'',null,[],{sort:'title',category:'',genre:''})}>
    <option value="">All series</option>
    {current.series.map(s=><option key={s.name} value={s.name}>{s.name} ({s.count})</option>)}
   </select></label>}
   <label>Sort by<select value={sort} onChange={event=>openBrowse(query,null,[],{sort:event.target.value==='author'?'author':'title',category,genre})}><option value="title">{series?'Book number':'Title'}</option><option value="author">Author</option></select></label>
   <label>Category<select value={category} onChange={event=>openBrowse(query,null,[],{sort,category:event.target.value===''?'':event.target.value==='fiction'?'fiction':'nonfiction',genre})}><option value="">All categories</option><option value="fiction">Fiction{facets?` (${facets.categories.fiction})`:''}</option><option value="nonfiction">Nonfiction{facets?` (${facets.categories.nonfiction})`:''}</option></select></label>
   <label>Genre<select value={genre} onChange={event=>openBrowse(query,null,[],{sort,category,genre:event.target.value})}><option value="">All genres</option>{genre&&!facets?.genres.some(entry=>entry.key===genre)&&<option value={genre}>{genre}</option>}{facets?.genres.map(entry=><option key={entry.key} value={entry.key}>{entry.label} ({entry.count})</option>)}</select></label>
   {(category||genre||sort!=='title'||query)&&<button type="button" onClick={()=>{setInput('');openBrowse('',null,[],{sort:'title',category:'',genre:''});}}>Clear filters</button>}
  </div>}
  {supported&&!browse&&<label className="bookshelf-personalize"><input type="checkbox" checked={personalize} onChange={event=>setPersonalize(event.target.checked)} /> Use listening history for suggestions</label>}
  {home&&<>
   {home.resume.length>0&&<section className="bookshelf-shelf" aria-label="Continue listening">
    <h2>Continue listening</h2><p>Open a book to pick up at your saved place. It won’t start playing until you press Play.</p>
    <BookRow items={home.resume} lead/>
   </section>}
   {!!home.recent?.length && <section className="bookshelf-shelf" aria-label="Recently added">
    <h2>Recently added</h2>
    <BookRow items={home.recent}/>
   </section>}
   <section className="bookshelf-shelf" aria-label={home.suggestions.personalized?'For you':'Explore the library'}>
    <div className="bookshelf-section-heading"><h2>{home.suggestions.personalized?'For you':'Explore the library'}</h2><Link to={browseUrl}>See all audiobooks</Link></div>
    {home.suggestions.personalized&&<p>Suggestions based on your listening history.</p>}
    {!home.suggestions.items.length&&<p>No audiobooks are available yet.</p>}
    <BookRow items={home.suggestions.items}/>
   </section>
   {home.genres.filter(genreShelf=>genreShelf.items.length).map(genreShelf=><section key={genreShelf.key} className="bookshelf-shelf" aria-label={genreShelf.label}>
    <div className="bookshelf-section-heading"><h2>{genreShelf.label}</h2><Link to={catalogHref(genreShelf.key)}>Browse {genreShelf.label}</Link></div>
    <BookRow items={genreShelf.items}/>
   </section>)}
  </>}
  {!home&&  <div className="audiobook-section-heading bookshelf-section-heading">
   <div><p className="eyebrow">{series?'SERIES':browse?'CATALOG':'SHARED SHELF'}</p><h2 ref={heading} tabIndex={-1}>{series || (query?'Search results':browse?'Browse audiobooks':'Explore the library')}</h2></div>
   {!browse&&<Link to={browseUrl}>See all audiobooks</Link>}
  </div>}
  <p role="status" aria-atomic="true">{summary}</p>
  {current?.total!==undefined&&<p className="bookshelf-count">{current.total} {current.total===1?'audiobook':'audiobooks'}</p>}
  {scanning&&<button type="button" onClick={()=>setRefresh(value=>value+1)}>Refresh library</button>}
  {current?.status==='error'&&<p role="alert">{current.error} <button type="button" onClick={()=>setRefresh(value=>value+1)}>Retry library</button>{cursor&&current.statusCode===400&&<button type="button" onClick={()=>openBrowse(query,null)}>Start from first page</button>}</p>}
  {noBooks&&query&&<button type="button" onClick={()=>{setInput('');openBrowse('',null);inputRef.current?.focus();}}>Clear search</button>}
  <BookRow items={shown} inSeries={!!series}/>
  {browse&&(cursor||current?.next)&&<nav className="audiobook-pages" aria-label="Audiobook pages">
     <button type="button" disabled={!current||!cursor} onClick={()=>{focusAfterPage.current=true;openBrowse(query,history.at(-1)??null,history.slice(0,-1));}}>Previous page</button>
     <button type="button" disabled={!current?.next} onClick={()=>{if(current?.next){focusAfterPage.current=true;openBrowse(query,current.next,[...history,cursor]);}}}>Next page</button>
  </nav>}
 </section>;
}
