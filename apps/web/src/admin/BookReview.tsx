import {useEffect, useRef, useState} from 'react';
import {Link} from 'react-router-dom';
import {adminRequest,AdminRequestError} from './admin-api';
import {BookCover} from '../audiobooks/BookCover';
import './book-review.css';

const url='/api/admin/book-review';
const filters={all:'All audiobooks',missing:'Missing covers',author:'Check author',repeated:'Repeated titles',series:'In a series',changed:'Reviewed',stale:'Recording changed'};
const labels={title:'Title',author:'Author',series:'Series',position:'Book number',narrator:'Narrator',edition:'Edition'};
const limits={title:512,author:320,series:160,position:10,narrator:320,edition:160};
type Credits=Record<keyof typeof labels,string|null>;
type Book={id:string;token:string;credits:Credits;cover:'local'|'custom'|'hidden'|'missing'|'checking';
 source:string|null;original:{title:string;author:string|null};folder:string;filename:string;samples:string[];
 chapters:number;hasHistory:boolean;edited:boolean;reason?:string;stale:boolean};
type Result={page:number;size:number;total:number;counts:Record<keyof typeof filters,number>;items:Book[]};
type Action='save'|'undo'|'reset'|'original'|'hide'|'upload';
const coverLabels={local:'From this recording or folder',custom:'Reviewed cover',hidden:'Title jacket',missing:'No local cover',checking:'Checking local artwork'};
const asBook=(b:Book)=>({id:b.id,title:b.credits.title!,author:b.credits.author});
const explain=(e:unknown)=>e instanceof AdminRequestError?e.message:'Unable to reach the book library.';

// Downsize before upload. Only a rendered, bounded PNG crosses the network.
async function previewFile(file:File) {
 if (file.size>12*1024*1024 || !['image/jpeg','image/png','image/webp'].includes(file.type)) throw Error();
 const bitmap=await createImageBitmap(file);
 try {
   const scale=Math.min(1,600/Math.max(bitmap.width,bitmap.height));
   const canvas=document.createElement('canvas');
   canvas.width=Math.round(bitmap.width*scale);canvas.height=Math.round(bitmap.height*scale);
   if (Math.min(canvas.width,canvas.height)<80) throw Error();
   canvas.getContext('2d')!.drawImage(bitmap,0,0,canvas.width,canvas.height);
   return await new Promise<Blob>((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(),'image/png'));
 } finally {bitmap.close();}
}

function Editor({book,busy,save,lock}:{book:Book;busy:boolean;save:(action:Action,credits:Credits,image?:Blob)=>void;lock:(yes:boolean)=>void}) {
 const [values,setValues]=useState(book.credits), [file,setFile]=useState<Blob>();
 const [error,setError]=useState(''),[url,setUrl]=useState(''),[decoding,setDecoding]=useState(false);
 const dirty=JSON.stringify(values)!==JSON.stringify(book.credits);
 const input=useRef<HTMLInputElement>(null);
 useEffect(()=>{
   if(!file){setUrl('');return;}
   const preview=URL.createObjectURL(file);
   setUrl(preview);return ()=>URL.revokeObjectURL(preview);
 },[file]);
 useEffect(()=>{lock(dirty||!!file||decoding);return ()=>lock(false);},[dirty,file,decoding,lock]);
 return <section className="review-editor" aria-label="Selected recording">
  <div className="review-pair">
   {url?<img src={url} alt="Proposed cover"/>:<BookCover book={asBook(book)} placement="detail"/>}
   <div><h2>{book.credits.title}</h2><p>{book.credits.author||'Unknown author'}</p>
    <p>{book.chapters} {book.chapters===1?'chapter':'chapters'} · <Link to={'/audiobooks/'+book.id}>Listen to book</Link></p>
    <small>{url?'Preview only':book.source||coverLabels[book.cover]}</small>
   </div>
  </div>
  {book.stale&&<p role="alert">The audio changed. Earlier corrections are on hold.</p>}
  <details className="review-evidence"><summary>Compare with original</summary>
   <dl>{[['Catalog',book.original.title+' · '+(book.original.author||'Unknown author')],['Folder',book.folder],
     ['First file',book.filename],['Opening chapters',book.samples.join(' · ')],['Review',book.reason]].map(([term,value])=>
     value?<div key={term}><dt>{term}</dt><dd>{value}</dd></div>:null)}</dl>
  </details>
  <form onSubmit={e=>{e.preventDefault();save('save',values);}}>
   <fieldset className="review-fields" disabled={busy||!!file||decoding}>
    {(Object.keys(labels) as (keyof Credits)[]).map(k=><label key={k}>{labels[k]}
     <input value={values[k]??''} required={k==='title'||(k==='series'&&!!values.position)} maxLength={limits[k]}
       placeholder={k==='position'?'e.g. 2 or 2.5':''}
       onChange={e=>setValues({...values,[k]:e.target.value||null})}/>
    </label>)}
    <div className="review-actions">
     <button className="review-primary" disabled={!values.title?.trim()} type="submit">Save details</button>
     {dirty&&<button type="button" onClick={()=>setValues(book.credits)}>Discard edits</button>}
    </div>
   </fieldset>
  </form>
  <fieldset className="review-actions review-cover" disabled={busy||dirty||decoding}>
   <legend>Cover artwork</legend>
   <input ref={input} type="file" hidden accept="image/png,image/jpeg,image/webp" onChange={async e=>{
     const image=e.currentTarget.files?.[0];e.currentTarget.value='';if(!image)return;
     setDecoding(true);setError('');
     try{setFile(await previewFile(image));}catch{setError('Choose a JPEG, PNG or WebP under 12 MB, at least 80 pixels per side.');}
     finally{setDecoding(false);}
   }}/>
   {file?<><button className="review-primary" onClick={()=>save('upload',values,file)}>Save cover</button>
     <button onClick={()=>setFile(undefined)}>Cancel preview</button></>:<>
    <button onClick={()=>input.current?.click()}>Choose cover</button>
    {['custom','hidden'].includes(book.cover)&&<button onClick={()=>save('original',values)}>Use local artwork</button>}
    {['custom','local'].includes(book.cover)&&<button onClick={()=>save('hide',values)}>Use title jacket</button>}
   </>}
   {error&&<p role="alert">{error}</p>}
  </fieldset>
  {book.hasHistory&&<div className="review-actions">
    <button disabled={busy||dirty||!!file||decoding||book.stale} onClick={()=>save('undo',values)}>Undo last change</button>
    {book.edited&&<button disabled={busy||dirty||!!file||decoding} onClick={()=>save('reset',values)}>Restore original details</button>}
  </div>}
 </section>;
}

export default function BookReview() {
 const [search,setSearch]=useState(''),[q,setQuery]=useState(''),[filter,setFilter]=useState('all');
 const [page,setPage]=useState(0),[refresh,reload]=useState(0),[result,setResult]=useState<Result>();
 const [selected,select]=useState(''),[busy,setBusy]=useState(false),[locked,lock]=useState(false);
 const [issue,setIssue]=useState(''),[notice,setNotice]=useState('');
 const panel=useRef<HTMLDivElement>(null);
 const current=result?.items.find(b=>b.id===selected)??result?.items[0];
 const disabled=busy||locked;
 useEffect(()=>{
   const abort=new AbortController();setIssue('');setResult(undefined);
   adminRequest<Result>(url+'?'+new URLSearchParams({filter,q,page:String(page)}),{signal:abort.signal})
    .then(data=>{if(!abort.signal.aborted)setResult(data);})
    .catch(e=>{if(!abort.signal.aborted)setIssue(explain(e));});
   return ()=>abort.abort();
 },[page,q,filter,refresh]);
 async function save(action:Action,credits:Credits,image?:Blob) {
   if(!current||busy)return;
   const {id,token}=current;
   setBusy(true);setIssue('');setNotice('');
   try{
     if(image)await adminRequest(url+'?'+new URLSearchParams({id,token}),{method:'PUT',headers:{'Content-Type':'image/png'},body:image});
     else await adminRequest(url,{method:'POST',body:JSON.stringify({id,token,action,credits})});
     setNotice('Saved changes to “'+current.credits.title+'”.');reload(n=>n+1);
   }catch(e){setIssue(explain(e));if(e instanceof AdminRequestError&&[401,403].includes(e.status))setResult(undefined);}
   finally{setBusy(false);}
 }
 return <section className="book-review">
  <h1>Audiobook review</h1>
  <p>Check titles, authors, series and covers. Changes apply to the shared library. Your files stay unchanged.</p>
  <form className="review-toolbar" onSubmit={e=>{e.preventDefault();setPage(0);select('');setQuery(search.trim());reload(n=>n+1);setNotice('');}}>
   <select disabled={disabled} aria-label="Review filter" value={filter} onChange={e=>{setFilter(e.target.value);select('');setPage(0);setNotice('');}}>
    {(Object.keys(filters) as (keyof typeof filters)[]).map(k=><option key={k} value={k}>{filters[k]}{result?' ('+result.counts[k]+')':''}</option>)}
   </select>
   <input type="search" maxLength={200} aria-label="Find a book" placeholder="Title, author, narrator or series" value={search} disabled={disabled} onChange={e=>setSearch(e.target.value)}/>
   <button disabled={disabled}>Search</button>
   <button type="button" disabled={disabled} onClick={()=>{setNotice('');reload(n=>n+1);}}>Refresh</button>
  </form>
  {notice&&<p role="status">{notice}</p>}
  {issue&&<p role="alert">{issue}</p>}
  {!result&&!issue&&<p role="status">Checking the library…</p>}
  {result&&!current&&<p>No books match this view.</p>}
  {result&&current&&<div className="review-work">
    <section aria-label="Book results" className="review-results">
     <div className="review-paging">
      <button aria-label="Previous page" disabled={disabled||!result.page} onClick={()=>{select('');setPage(result.page-1);}}>‹</button>
      <span>{result.page*result.size+1}–{result.page*result.size+result.items.length} of {result.total}</span>
      <button aria-label="Next page" disabled={disabled||(result.page+1)*result.size>=result.total} onClick={()=>{select('');setPage(result.page+1);}}>›</button>
     </div>
     <div className="review-list">{result.items.map(b=><button key={b.id} aria-current={current.id===b.id} disabled={disabled} onClick={()=>{
       select(b.id);setIssue('');setNotice('');if(panel.current && panel.current.clientWidth>document.querySelector('.review-work')!.clientWidth*.85)panel.current.scrollIntoView({block:'start'});
     }}><BookCover book={asBook(b)}/><span><strong>{b.credits.title}</strong>
       <small>{b.credits.author||'Unknown author'}</small>
       <small>{[b.credits.series,b.credits.position&&'#'+b.credits.position,b.credits.narrator||b.credits.edition].filter(Boolean).join(' · ')}</small>
     </span></button>)}</div>
    </section>
    <div ref={panel}><Editor key={current.token} book={current} busy={busy} save={save} lock={lock}/></div>
  </div>}
 </section>;
}
