import {audiobookRequest} from './audiobook-api';
import type {GuardedPosition,GuardedProgressTransport} from './guarded-progress-coordinator';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const revision=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<Number.MAX_SAFE_INTEGER;
function identity(owner:string,signal:AbortSignal){signal.throwIfAborted();if(typeof owner!=='string'||!uuid.test(owner))throw new Error('Invalid audiobook profile');return {'X-Expected-Profile-Id':owner};}
function readRevision(value:unknown):number{
 if(!value||typeof value!=='object'||Array.isArray(value)||!('revision' in value)||!revision(value.revision))throw new Error('Audiobook revision unavailable');return value.revision;
}
/** Unwired adapter: the existing server still authenticates the request. The
 * captured profile is a precondition, never evidence of authorization. */
export function createGuardedAudiobookTransport(bookId:string):GuardedProgressTransport {
 if(typeof bookId!=='string'||!uuid.test(bookId))throw new Error('Invalid audiobook');const path=`/api/audiobooks/${encodeURIComponent(bookId)}/progress`;
 return {
  async readRevision(owner,signal){const headers=identity(owner,signal),value=await audiobookRequest<unknown>(path,{headers,signal});return value===null?0:readRevision(value);},
  async save(owner,expectedRevision,value:GuardedPosition,signal){
   const headers=identity(owner,signal);if(!revision(expectedRevision)||!value||typeof value.chapterId!=='string'||!uuid.test(value.chapterId)||!Number.isSafeInteger(value.positionMs)||value.positionMs<0||typeof value.completed!=='boolean')throw new Error('Invalid audiobook progress');
   const response=await audiobookRequest<unknown>(path,{method:'PUT',headers,signal,body:JSON.stringify({chapterId:value.chapterId,positionMs:value.positionMs,completed:value.completed,expectedRevision})});return {revision:readRevision(response)};
  },
 };
}
