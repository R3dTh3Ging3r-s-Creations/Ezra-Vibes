import {AUDIOBOOK_MATCH_MAX_EVIDENCE_AGE_MS,decideAudiobookMatch,type AudiobookMatchEvidence,type AudiobookMatchSubject} from './audiobook-match-decision.js';

const recordingToken=/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const displayText=(value:unknown):value is string=>typeof value==='string'&&value.length<=512&&
 Array.from(value).length<=256&&!!value.trim()&&!/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
type PreviewRow={recordingId:string;title:string;narrator?:string;publisher?:string;language?:string;runtimeSeconds?:number;exact?:true};
export type AudiobookMatchPreview={decision:'exact-ready'|'needs-review'|'no-match';reason?:string;candidates:PreviewRow[]};

/** A strictly factual DTO. The UI never receives identifiers, filesystem
 * authority, provider descriptions, confidence scores or permission to write. */
export function recordingMatchPreview(subject:AudiobookMatchSubject,evidence:AudiobookMatchEvidence,nowMs:number):AudiobookMatchPreview{
 const outcome=decideAudiobookMatch(subject,evidence,nowMs);
 if(outcome.status==='needs-review'&&['invalid-local','invalid-evidence','stale-evidence'].includes(outcome.reason))
  return {decision:outcome.status,reason:outcome.reason,candidates:[]};
 if(outcome.status==='no-match'&&subject.reviewTitleAuthor){
  if(evidence.catalogRevision!==subject.catalogRevision||!Number.isSafeInteger(evidence.observedAtMs)||
   !Number.isSafeInteger(nowMs)||evidence.observedAtMs>nowMs||nowMs-evidence.observedAtMs>AUDIOBOOK_MATCH_MAX_EVIDENCE_AGE_MS)
   return {decision:'needs-review',reason:'stale-evidence',candidates:[]};
  if(!evidence.complete)return {decision:'needs-review',reason:'incomplete-evidence',candidates:[]};
 }
 const suggested=outcome.status==='no-match'&&!!subject.reviewTitleAuthor&&evidence.complete&&evidence.catalogRevision===subject.catalogRevision&&!!evidence.reviewCandidates?.length;
 if(outcome.status==='no-match'&&!suggested)return {decision:outcome.status,reason:outcome.reason,candidates:[]};
 const ids=new Set<string>();
 const candidates:PreviewRow[]=[];
 const exact=outcome.status==='exact-ready'?outcome.recordingId:undefined;
 for(const candidate of suggested?evidence.reviewCandidates!:evidence.candidates){
  if(candidate.kind!=='audiobook-recording'||!recordingToken.test(candidate.recordingId)||ids.has(candidate.recordingId)||!displayText(candidate.display?.title))continue;
  const {narrator,language,runtimeSeconds}=candidate.metadata??{};
  const publisher=candidate.display?.publisher;
  ids.add(candidate.recordingId);
  candidates.push({recordingId:candidate.recordingId,title:candidate.display.title,
   ...(displayText(narrator)?{narrator}:{}),...(displayText(publisher)?{publisher}:{}),
   ...(displayText(language)?{language}:{}),...(runtimeSeconds!==undefined&&Number.isSafeInteger(runtimeSeconds)&&runtimeSeconds>0?{runtimeSeconds}:{}),
   ...(candidate.recordingId===exact?{exact:true}:{})});
 }
 if(exact&&!candidates.some(row=>row.exact))return {decision:'needs-review',reason:'incomplete-evidence',candidates:candidates.slice(0,6)};
 if(exact)candidates.sort((a,b)=>Number(!!b.exact)-Number(!!a.exact));
 if(suggested&&candidates.length)return {decision:'needs-review',reason:'title-author-suggestions',candidates:candidates.slice(0,6)};
 return {decision:outcome.status,...('reason' in outcome?{reason:outcome.reason}:{}),candidates:candidates.slice(0,6)};
}

/** Volatile preview: re-read the current edition after the external-to-Postgres
 * lookup so a changed source or manual credit cannot reuse the old result. */
export function createAudiobookMatchPreview(
 source:{matchSubject(id:string):Promise<AudiobookMatchSubject>},
 lookup:(subject:AudiobookMatchSubject)=>Promise<AudiobookMatchEvidence>,
 now=Date.now,
){
 return async(id:string):Promise<AudiobookMatchPreview>=>{
  const local=await source.matchSubject(id);
  if(!local.identifiers.asin&&!local.identifiers.audiobookIsbn13&&!local.reviewTitleAuthor)
   return {decision:'no-match',reason:'no-explicit-local-id',candidates:[]};
  const evidence=await lookup(local);
  const latest=await source.matchSubject(id);
  if(latest.catalogRevision!==local.catalogRevision)
   return {decision:'needs-review',reason:'stale-evidence',candidates:[]};
  return recordingMatchPreview(latest,evidence,now());
 };
}
