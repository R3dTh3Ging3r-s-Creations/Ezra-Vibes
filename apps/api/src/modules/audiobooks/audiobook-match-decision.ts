import {isCanonicalIsbn13} from './audiobook-match-identifier.js';

/** Adapter input only: IDs are scoped to a recording, never to a print edition. */
export type AudiobookMatchIdentifiers = {asin?:string; audiobookIsbn13?:string};
export type AudiobookMatchMetadata = {language?:string; runtimeSeconds?:number; narrator?:string};
export type AudiobookMatchSubject = {
  catalogRevision:string;
  identifiers:AudiobookMatchIdentifiers;
  reviewTitleAuthor?:{title:string;author:string};
  metadata?:AudiobookMatchMetadata;
};
export type AudiobookMatchCandidate = {
  recordingId:string;
  kind:'audiobook-recording'|'other';
  display?:{title:string;publisher?:string};
  identifiers?:AudiobookMatchIdentifiers;
  metadata?:AudiobookMatchMetadata & {runtimeToleranceSeconds?:number};
};
export type AudiobookMatchEvidence = {
  catalogRevision:string;
  observedAtMs:number;
  complete:boolean;
  candidates:AudiobookMatchCandidate[];
  reviewCandidates?:AudiobookMatchCandidate[];
};
export const AUDIOBOOK_MATCH_MAX_CANDIDATES=32;
export const AUDIOBOOK_MATCH_MAX_EVIDENCE_AGE_MS=15*60*1000;
type ReviewReason='invalid-local'|'invalid-evidence'|'stale-evidence'|'incomplete-evidence'|'duplicate-result'|'multiple-recordings'|'identifier-conflict'|'metadata-conflict';
export type AudiobookMatchDecision =
  | {status:'exact-ready'; recordingId:string; matchedBy:('asin'|'audiobook-isbn13')[]}
  | {status:'needs-review'; reason:ReviewReason}
  | {status:'no-match'; reason:'no-explicit-local-id'|'no-exact-recording'};

type Fields=Record<string,unknown>;
const object=(value:unknown):value is Fields=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const token=(value:unknown):value is string=>typeof value==='string'&&value.length<=128&&value.trim()===value&&/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value);
const asin=(value:unknown):value is string=>typeof value==='string'&&value.length===10&&/^[A-Z0-9]{10}$/.test(value);
const review=(reason:ReviewReason):AudiobookMatchDecision=>({status:'needs-review',reason});

function identifiers(raw:unknown):AudiobookMatchIdentifiers|null {
  if(!object(raw))return null;
  const {asin:amazon,audiobookIsbn13:isbn}=raw;
  if(amazon!==undefined&&!asin(amazon))return null;
  if(isbn!==undefined&&(typeof isbn!=='string'||!isCanonicalIsbn13(isbn)))return null;
  return {...(amazon===undefined?{}:{asin:amazon}),...(isbn===undefined?{}:{audiobookIsbn13:isbn})};
}

function metadata(raw:unknown,fromAdapter=false):(AudiobookMatchMetadata & {runtimeToleranceSeconds?:number})|null {
  if(raw===undefined)return {};
  if(!object(raw))return null;
  const {language,runtimeSeconds,narrator,runtimeToleranceSeconds}=raw;
  let canonicalLanguage:string|undefined;
  if(language!==undefined){
    if(typeof language!=='string'||language.length>63||!/[A-Za-z]/.test(language))return null;
    try{canonicalLanguage=Intl.getCanonicalLocales(language)[0];}catch{return null;}
    if(!canonicalLanguage)return null;
  }
  if(runtimeSeconds!==undefined&&(typeof runtimeSeconds!=='number'||!Number.isSafeInteger(runtimeSeconds)||runtimeSeconds<=0))return null;
  // Allowed only from the trusted adapter's declared rounding policy,
  // never inferred from a generic provider confidence score.
  if(runtimeToleranceSeconds!==undefined&&(!fromAdapter||runtimeSeconds===undefined||
    typeof runtimeToleranceSeconds!=='number'||!Number.isInteger(runtimeToleranceSeconds)||
    runtimeToleranceSeconds<0||runtimeToleranceSeconds>60))return null;
  let normalizedNarrator:string|undefined;
  if(narrator!==undefined){
    if(typeof narrator!=='string'||narrator.length>512||Array.from(narrator).length>256||/[\p{Cc}\p{Cf}\p{Cs}]/u.test(narrator))return null;
    normalizedNarrator=narrator.normalize('NFC').trim().replace(/\s+/gu,' ').toLowerCase();
    if(!normalizedNarrator)return null;
  }
  return {
    ...(canonicalLanguage===undefined?{}:{language:canonicalLanguage}),
    ...(runtimeSeconds===undefined?{}:{runtimeSeconds}),
    ...(runtimeToleranceSeconds===undefined?{}:{runtimeToleranceSeconds}),
    ...(normalizedNarrator===undefined?{}:{narrator:normalizedNarrator}),
  };
}

/** A decision is a proposal, not permission to apply metadata. Callers supply
 * current catalog revision and clock at decision time, not values from the
 * provider. Adapter must establish recording kind, audiobook scope, and batch
 * completeness. This helper never retrieves metadata or applies overrides. */
export function decideAudiobookMatch(subject:unknown, evidence:unknown, nowMs:number):AudiobookMatchDecision {
  if(!object(subject)||!token(subject.catalogRevision))return review('invalid-local');
  const localId=identifiers(subject.identifiers),localMetadata=metadata(subject.metadata);
  if(!localId||!localMetadata)return review('invalid-local');
  if(!localId.asin&&!localId.audiobookIsbn13)return {status:'no-match',reason:'no-explicit-local-id'};
  if(!object(evidence)||!token(evidence.catalogRevision)||!Number.isSafeInteger(evidence.observedAtMs)||!Number.isSafeInteger(nowMs)||
    nowMs<0||typeof evidence.observedAtMs!=='number'||evidence.observedAtMs<0||typeof evidence.complete!=='boolean'||!Array.isArray(evidence.candidates))return review('invalid-evidence');
  if(evidence.catalogRevision!==subject.catalogRevision||evidence.observedAtMs>nowMs||
    nowMs-evidence.observedAtMs>AUDIOBOOK_MATCH_MAX_EVIDENCE_AGE_MS)return review('stale-evidence');
  if(!evidence.complete||evidence.candidates.length>AUDIOBOOK_MATCH_MAX_CANDIDATES)return review('incomplete-evidence');

  const seen=new Set<string>();
  const exact:{recordingId:string;matchedBy:('asin'|'audiobook-isbn13')[];idConflict:boolean;metadataConflict:boolean}[]=[];
  for(const candidate of evidence.candidates){
    if(!object(candidate)||!token(candidate.recordingId)||(candidate.kind!=='audiobook-recording'&&candidate.kind!=='other'))return review('invalid-evidence');
    if(seen.has(candidate.recordingId))return review('duplicate-result');
    seen.add(candidate.recordingId);
    if(candidate.kind==='other')continue;
    const remoteId=identifiers(candidate.identifiers===undefined?{}:candidate.identifiers),remoteMetadata=metadata(candidate.metadata,true);
    if(!remoteId||!remoteMetadata)return review('invalid-evidence');
    const matchedBy:('asin'|'audiobook-isbn13')[]=[];
    if(localId.asin&&localId.asin===remoteId.asin)matchedBy.push('asin');
    if(localId.audiobookIsbn13&&localId.audiobookIsbn13===remoteId.audiobookIsbn13)matchedBy.push('audiobook-isbn13');
    if(!matchedBy.length)continue;
    const idConflict=(['asin','audiobookIsbn13'] as const).some(k=>localId[k]!==undefined&&remoteId[k]!==undefined&&localId[k]!==remoteId[k]);
    const sameText=(['language','narrator'] as const).every(k=>localMetadata[k]===undefined||remoteMetadata[k]===undefined||localMetadata[k]===remoteMetadata[k]);
    const sameRuntime=localMetadata.runtimeSeconds===undefined||remoteMetadata.runtimeSeconds===undefined||
      Math.abs(localMetadata.runtimeSeconds-remoteMetadata.runtimeSeconds)<=(remoteMetadata.runtimeToleranceSeconds??0);
    const metadataConflict=!sameText||!sameRuntime;
    exact.push({recordingId:candidate.recordingId,matchedBy,idConflict,metadataConflict});
  }
  if(exact.length>1)return review('multiple-recordings');
  const match=exact[0];
  if(!match)return {status:'no-match',reason:'no-exact-recording'};
  if(match.idConflict)return review('identifier-conflict');
  if(match.metadataConflict)return review('metadata-conflict');
  return {status:'exact-ready',recordingId:match.recordingId,matchedBy:match.matchedBy};
}
