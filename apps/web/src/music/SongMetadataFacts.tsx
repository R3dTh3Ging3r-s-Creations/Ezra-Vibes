import {useEffect,useState} from 'react';
import {useLocation} from 'react-router-dom';
import {usePlayback} from './PlaybackProvider';
import {profileMusicRequest} from './music-api';

type Facts={genres:string[];taggedYear:number|null;trackNumber:number|null;discNumber:number|null};
const positiveInteger=(value:unknown,max:number):number|null=>typeof value==='number'&&Number.isInteger(value)&&value>0&&value<=max?value:null;
function facts(value:unknown,trackId:string):Facts|null{
 if(!value||typeof value!=='object'||!('id' in value)||value.id!==trackId)return null;
 const data=value as Record<string,unknown>;
 const genres=Array.isArray(data.genres)?[...new Set(data.genres.slice(0,16).filter((genre):genre is string=>typeof genre==='string'&&genre.length<=100).map(genre=>genre.trim()).filter(Boolean))]:[];
 return {genres,taggedYear:positiveInteger(data.taggedYear,9999),trackNumber:positiveInteger(data.trackNumber,9999),discNumber:positiveInteger(data.discNumber,9999)};
}
export function SongMetadataFacts({trackId}:{trackId:string}){
 const {memberAccess}=usePlayback(),{pathname}=useLocation();
 const session=memberAccess?.path===pathname&&!memberAccess.status?memberAccess.session:null;
 return session?.songDetailsMetadataVersion===1&&trackId
  ? <ProfileFacts key={JSON.stringify([session.profileId,trackId])} profileId={session.profileId} trackId={trackId} />
  : null;
}
function ProfileFacts({profileId,trackId}:{profileId:string;trackId:string}){
 const [details,setDetails]=useState<Facts|null>(null);
 useEffect(()=>{
  const abort=new AbortController();
  // A nonessential enrichment failure must not interrupt the player or the
  // normal Members verification. Requests still use its server-side fence.
  void profileMusicRequest<unknown>(profileId,`/api/music/tracks/${encodeURIComponent(trackId)}/details`,{signal:abort.signal},()=>!abort.signal.aborted,()=>false)
   .then(value=>{if(!abort.signal.aborted)setDetails(facts(value,trackId));})
   .catch(()=>{});
  return()=>abort.abort();
 },[profileId,trackId]);
 if(!details)return null;
 return <>
  {details.genres.length>0&&<div><dt>Genre</dt><dd>{details.genres.join(', ')}</dd></div>}
  {details.taggedYear!==null&&<div><dt>Tagged year</dt><dd>{details.taggedYear}</dd></div>}
  {details.trackNumber!==null&&<div><dt>Track number</dt><dd>{details.trackNumber}</dd></div>}
  {details.discNumber!==null&&<div><dt>Disc number</dt><dd>{details.discNumber}</dd></div>}
 </>;
}
