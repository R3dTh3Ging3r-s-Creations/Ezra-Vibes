import {lstatSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isCanonicalIsbn13} from './audiobook-match-identifier.js';
import {AUDIOBOOK_MATCH_MAX_CANDIDATES,type AudiobookMatchCandidate,type AudiobookMatchEvidence,type AudiobookMatchIdentifiers,type AudiobookMatchSubject} from './audiobook-match-decision.js';

const rawLimit=256;
const narratorLimit=8;
const localToken=/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const component=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const exactAsin=/^[A-Z0-9]{10}$/;
const lookup=[
 ['asin','SELECT work_id,recording_id FROM recording_asins INDEXED BY idx_recording_asins_asin WHERE asin=? LIMIT ?'],
 ['audiobookIsbn13','SELECT work_id,recording_id FROM recording_isbns INDEXED BY idx_recording_isbns_isbn WHERE isbn=? LIMIT ?'],
] as const;

type Pair={work:string;rid:string;ids:AudiobookMatchIdentifiers};
function language(raw:unknown):string|undefined {
 if(typeof raw!=='string'||raw.length>63||!/[A-Za-z]/.test(raw))return;
 try{return Intl.getCanonicalLocales(raw)[0];}catch{return;}
}
function runtime(raw:unknown):number|undefined {
 return typeof raw==='number'&&Number.isSafeInteger(raw)&&raw>0&&raw<=100_000?raw*60:undefined;
}
function name(raw:unknown):string|undefined {
 if(typeof raw!=='string'||raw.length>512||/[\p{Cc}\p{Cf}\p{Cs}]/u.test(raw))return;
 const value=raw.normalize('NFC').trim().replace(/\s+/gu,' ');
 return value&&Array.from(value).length<=256?value:undefined;
}

/** Trusted local snapshot adapter; never takes a request-supplied database
 * path. The caller must select and verify the pinned public snapshot before
 * using the adapter and must not run synchronous SQLite on a hot API path
 * without a bounded worker. The return value is match evidence, not approval. */
export function lookupAudioSiloRecordingEvidence(path:string,subject:AudiobookMatchSubject,observedAtMs=Date.now()):AudiobookMatchEvidence {
 const incomplete: AudiobookMatchEvidence={catalogRevision:subject.catalogRevision,observedAtMs,complete:false,candidates:[]};
 const {asin,audiobookIsbn13}=subject.identifiers;
 if(!localToken.test(subject.catalogRevision)||!Number.isSafeInteger(observedAtMs)||observedAtMs<0||
  (asin!==undefined&&(typeof asin!=='string'||!exactAsin.test(asin)||asin==='0000000000'))||
  (audiobookIsbn13!==undefined&&(typeof audiobookIsbn13!=='string'||!isCanonicalIsbn13(audiobookIsbn13))))return incomplete;
 if(asin===undefined&&audiobookIsbn13===undefined&&!subject.reviewTitleAuthor)return {...incomplete,complete:true};
 if(!isAbsolute(path)||path.includes('\0'))return incomplete;
 let db:DatabaseSync|undefined;
 try{
  if(!lstatSync(path).isFile())return incomplete;
  db=new DatabaseSync(path,{readOnly:true,allowExtension:false,enableDoubleQuotedStringLiterals:false,timeout:250});
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN;');
  let complete=true;
  const pairs=new Map<string,Pair>(),hitTypes=new Set<string>();
  for(const [kind,sql] of lookup){
   const value=subject.identifiers[kind];
   if(value===undefined)continue;
   const rows=db.prepare(sql).all(value,rawLimit+1);
   if(rows.length>rawLimit)complete=false;
   for(const {work_id:work,recording_id:rid} of rows.slice(0,rawLimit)){
    if(typeof work!=='string'||typeof rid!=='string'||!component.test(work)||!component.test(rid)){
     complete=false;continue;
    }
    const recordingId='audiosilo:'+work+'/'+rid;
    if(!localToken.test(recordingId)){complete=false;continue;}
    const existing=pairs.get(recordingId);
    if(existing)existing.ids[kind]=value;
    else if(pairs.size<AUDIOBOOK_MATCH_MAX_CANDIDATES)pairs.set(recordingId,{work,rid,ids:{[kind]:value}});
    else complete=false;
    hitTypes.add(kind);
   }
  }
  // One matched field cannot silently cancel an additional explicit local ID
  // when the selected snapshot doesn't corroborate it anywhere.
  if(asin!==undefined&&audiobookIsbn13!==undefined&&hitTypes.size===1)complete=false;
  const row=db.prepare('SELECT r.language,r.runtime_min,r.publisher,w.title FROM recordings r JOIN works w ON w.id=r.work_id WHERE r.work_id=? AND r.id=?');
  const narrators=db.prepare(`SELECT p.name FROM recording_narrators n INDEXED BY idx_recording_narrators_recording
    LEFT JOIN people p ON p.id=n.person_id WHERE n.work_id=? AND n.recording_id=? LIMIT ?`);
  const candidate=(recordingId:string,{work,rid,ids}:Pair):AudiobookMatchCandidate|undefined=>{
   const recording=row.get(work,rid);
   if(!recording)return;
   const title=name(recording.title),publisher=name(recording.publisher);
   if(title===undefined)return;
   const spoken=language(recording.language),seconds=runtime(recording.runtime_min);
   const credited=narrators.all(work,rid,narratorLimit+1);
   const names=new Set(credited.map(person=>name(person.name)));
   const narrator=credited.length<=narratorLimit&&names.size===1?[...names][0]:undefined;
   return {recordingId,kind:'audiobook-recording',identifiers:ids,display:{title,...(publisher===undefined?{}:{publisher})},metadata:{
    ...(spoken===undefined?{}:{language:spoken}),
    ...(seconds===undefined?{}:{runtimeSeconds:seconds,runtimeToleranceSeconds:60}),
    ...(narrator===undefined?{}:{narrator}),
   }};
  };
  const candidates:AudiobookMatchCandidate[]=[];
  for(const [recordingId,pair] of pairs){
   const found=candidate(recordingId,pair);
   if(found)candidates.push(found);else complete=false;
  }
  const reviewCandidates:AudiobookMatchCandidate[]=[];
  const reviewTitle=name(subject.reviewTitleAuthor?.title),reviewAuthor=name(subject.reviewTitleAuthor?.author)?.toLowerCase();
  if(complete&&!candidates.length&&reviewTitle&&reviewAuthor){
   // Exact title index, bounded work/author lookups. No guess, full-table sweep,
   // FTS expressions, work ISBNs, or confidence extrapolation.
   const works=db.prepare('SELECT id FROM works INDEXED BY idx_works_title_nocase WHERE title = ? COLLATE NOCASE ORDER BY id LIMIT 13').all(reviewTitle);
   const authors=db.prepare(`SELECT p.name FROM work_authors a INDEXED BY idx_work_authors_work
    JOIN people p ON p.id=a.person_id WHERE a.work_id=? LIMIT 9`);
   const recordings=db.prepare('SELECT id FROM recordings WHERE work_id=? ORDER BY id LIMIT 7');
   for(const w of works.slice(0,12)){
    if(typeof w.id!=='string'||!component.test(w.id))continue;
    const credits=authors.all(w.id);
    if(credits.length>8||!credits.some(x=>name(x.name)?.toLowerCase()===reviewAuthor))continue;
    for(const r of recordings.all(w.id)){
     if(typeof r.id!=='string'||!component.test(r.id))continue;
     const id='audiosilo:'+w.id+'/'+r.id;
     if(!localToken.test(id))continue;
     const pick=candidate(id,{work:w.id,rid:r.id,ids:{}});
     if(pick)reviewCandidates.push(pick);
     if(reviewCandidates.length===6)break;
    }
    if(reviewCandidates.length===6)break;
   }
  }
  db.exec('COMMIT');
  return {...incomplete,complete,candidates,...(reviewCandidates.length?{reviewCandidates}:{})};
 }catch{
  // Missing snapshot, invalid schema or unreadable data are incomplete,
  // rather than a negative match. Raw errors may contain filesystem details.
  return incomplete;
 }finally{try{db?.close();}catch{/* never expose SQLite details */}}
}
