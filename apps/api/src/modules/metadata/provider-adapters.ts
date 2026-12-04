/** Fixed request builders and bounded response parsers. No request is sent here. */
type Query={title:string;artist:string};
type CandidateFields={title:string;artist:string;album?:string;durationMs?:number;requiresReview:true};
export type MetadataCandidate=CandidateFields&({provider:'musicbrainz';recordingId:string;releaseId?:string}|{provider:'apple';trackId:string});
export type FingerprintEvidence={provider:'acoustid';recordingId:string;score:number;requiresReview:true};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
class ProviderInputError extends Error {constructor(){super('Metadata provider input unavailable');}}
const invalid=():never=>{throw new ProviderInputError();};
function text(value:unknown,max=256):string|undefined{
 if(typeof value!=='string'||!value.trim()||value.length>max||/[\u0000-\u001f\u007f]/.test(value))return undefined;
 return value.trim();
}
function terms(query:Query){const title=text(query?.title),artist=text(query?.artist);if(!title||!artist)throw new ProviderInputError();return {title,artist};}
function object(value:unknown):Record<string,unknown>|undefined{return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined;}
function array(value:unknown,max:number):unknown[]{if(!Array.isArray(value)||value.length>max)throw new ProviderInputError();return value;}
export function decodeProviderJson(bytes:Buffer):Record<string,unknown>{
 if(!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>256*1024)invalid();
 try{return object(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)))??invalid();}catch{return invalid();}
}
const recordingId=(value:unknown)=>typeof value==='string'&&uuid.test(value)?value.toLowerCase():undefined;
const duration=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0&&value<=24*60*60*1000?value:undefined;

export function musicBrainzSearchRequest(query:Query,userAgent:string){
 const {title,artist}=terms(query),agent=text(userAgent,256);if(!agent)return invalid();
 const escape=(value:string)=>value.replace(/\\/g,'\\\\').replace(/"/g,'\\"');
 const url=new URL('https://musicbrainz.org/ws/2/recording');url.searchParams.set('query',`recording:"${escape(title)}" AND artist:"${escape(artist)}"`);url.searchParams.set('fmt','json');url.searchParams.set('limit','10');
 return {url:url.toString(),headers:{'user-agent':agent,'accept':'application/json'}};
}
export function appleSearchRequest(query:Query){
 const {title,artist}=terms(query),url=new URL('https://itunes.apple.com/search');
 url.searchParams.set('term',`${artist} ${title}`);url.searchParams.set('country','US');url.searchParams.set('media','music');url.searchParams.set('entity','song');url.searchParams.set('limit','10');
 return {url:url.toString(),headers:{accept:'application/json'}};
}
export function parseMusicBrainzResults(bytes:Buffer):MetadataCandidate[]{
 const data=decodeProviderJson(bytes),rows=array(data.recordings,100),out:MetadataCandidate[]=[];
 for(const value of rows){
  const row=object(value),id=recordingId(row?.id),title=text(row?.title);if(!row||!id||!title)continue;
  const credits=array(row['artist-credit']??[],20).map(credit=>text(object(credit)?.name)).filter((name):name is string=>!!name);
  const artist=credits.join(' / ');if(!artist||artist.length>512)continue;
  const releases=array(row.releases??[],20);
  const base={provider:'musicbrainz' as const,recordingId:id,title,artist,...(duration(row.length)?{durationMs:duration(row.length)}:{}),requiresReview:true as const};
  const valid=releases.map(value=>object(value)).map(release=>({id:recordingId(release?.id),title:text(release?.title)})).filter(release=>release.id&&release.title);
  if(!valid.length)out.push(base);else for(const release of valid)out.push({...base,releaseId:release.id!,album:release.title!});
  if(out.length>100)invalid();
 }
 return out;
}
export function parseAppleResults(bytes:Buffer):MetadataCandidate[]{
 const data=decodeProviderJson(bytes),rows=array(data.results,100),out:MetadataCandidate[]=[];
 for(const value of rows){
  const row=object(value);if(!row||row.wrapperType!=='track'||row.kind!=='song'||typeof row.trackId!=='number'||!Number.isSafeInteger(row.trackId)||row.trackId<1)continue;
  const title=text(row.trackName),artist=text(row.artistName),album=text(row.collectionName);if(!title||!artist)continue;
  const ms=duration(row.trackTimeMillis);out.push({provider:'apple',trackId:String(row.trackId),title,artist,...(album?{album}:{}),...(ms?{durationMs:ms}:{}),requiresReview:true});
 }
 return out;
}
export function parseAcoustId(bytes:Buffer):FingerprintEvidence[]{
 const data=decodeProviderJson(bytes);if(data.status!=='ok')invalid();const rows=array(data.results,100),out:FingerprintEvidence[]=[];
 for(const value of rows){
  const row=object(value),score=row?.score;if(!row||typeof score!=='number'||!Number.isFinite(score)||score<0||score>1)continue;
  for(const value of array(row.recordings??[],100)){const id=recordingId(object(value)?.id);if(id)out.push({provider:'acoustid',recordingId:id,score,requiresReview:true});if(out.length>100)invalid();}
 }
 return out;
}

/** Key-bearing form is POST-only and must be cleared by its transport owner. */
export function acoustIdIdentifyRequest(input:{fingerprint:string;durationSeconds:number},key:Buffer){
 if(typeof input.fingerprint!=='string'||input.fingerprint.length<1||input.fingerprint.length>64*1024||
  !/^[A-Za-z0-9_-]+$/.test(input.fingerprint)||!Number.isFinite(input.durationSeconds)||input.durationSeconds<=0||input.durationSeconds>86400||
  !Buffer.isBuffer(key)||key.length<8||key.length>128||!key.every(byte=>byte>=48&&byte<=57||byte>=65&&byte<=90||byte>=97&&byte<=122))invalid();
 const form=new URLSearchParams({client:key.toString('ascii'),duration:String(Math.round(input.durationSeconds)),fingerprint:input.fingerprint,meta:'recordings',format:'json'});
 const body=Buffer.from(form.toString(),'ascii');
 return {url:'https://api.acoustid.org/v2/lookup',headers:{accept:'application/json','content-type':'application/x-www-form-urlencoded','content-length':String(body.length)},body};
}

export type RecordingReleaseFact={recordingId:string;releaseId:string;releaseYear:number;datePrecision:'year'|'month'|'day';verified:true;isCompilation:boolean};
export function validRecordingReleaseFact(value:unknown):value is RecordingReleaseFact{
 if(!value||typeof value!=='object'||!('recordingId' in value)||typeof value.recordingId!=='string'||!recordingId(value.recordingId)||!('releaseId' in value)||typeof value.releaseId!=='string'||!recordingId(value.releaseId)||!('releaseYear' in value)||typeof value.releaseYear!=='number'||!Number.isInteger(value.releaseYear)||value.releaseYear<1||value.releaseYear>9999||!('datePrecision' in value)||typeof value.datePrecision!=='string'||!['year','month','day'].includes(value.datePrecision)||!('verified' in value)||value.verified!==true||!('isCompilation' in value)||typeof value.isCompilation!=='boolean')return false;
 return Object.keys(value).sort().join(',')==='datePrecision,isCompilation,recordingId,releaseId,releaseYear,verified';
}
export function musicBrainzEntityRequest(kind:'recording'|'release',id:string,userAgent:string){
 if(!recordingId(id)||!text(userAgent,256))return invalid();
 const url=new URL(`https://musicbrainz.org/ws/2/${kind}/${id.toLowerCase()}`);
 url.searchParams.set('fmt','json');url.searchParams.set('inc',kind==='recording'?'artists+releases':'recordings+release-groups');
 return {url:url.toString(),headers:{'user-agent':userAgent,accept:'application/json'}};
}
export function parseMusicBrainzRecording(bytes:Buffer,id:string):MetadataCandidate[]{
 const row=decodeProviderJson(bytes);if(recordingId(row.id)!==id)return invalid();
 return parseMusicBrainzResults(Buffer.from(JSON.stringify({recordings:[row]}))).slice(0,10);
}
/** A release date is admitted only after the exact recording occurs in its
 * track list. Partial/unknown classification and malformed dates yield no fact. */
export function parseMusicBrainzReleaseFact(bytes:Buffer,input:{recordingId:string;releaseId:string}):RecordingReleaseFact|null{
 const row=decodeProviderJson(bytes);if(recordingId(row.id)!==input.releaseId)return null;
 const group=object(row['release-group']),secondary=group?.['secondary-types'];
 if(!Array.isArray(secondary)||secondary.length>20||secondary.some(value=>typeof value!=='string'))return null;
 const media=array(row.media??[],100);let found=false;
 for(const medium of media)for(const track of array(object(medium)?.tracks??[],1000))if(recordingId(object(object(track)?.recording)?.id)===input.recordingId)found=true;
 if(!found||typeof row.date!=='string'||!/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(row.date))return null;
 const [year,month,day]=row.date.split('-').map(Number);if(!year||year>9999||month!==undefined&&(month<1||month>12)||day!==undefined&&(day<1||day>new Date(Date.UTC(year,month!,0)).getUTCDate()))return null;
 return {...input,releaseYear:year,datePrecision:day!==undefined?'day':month!==undefined?'month':'year',verified:true,isCompilation:secondary.includes('Compilation')};
}
