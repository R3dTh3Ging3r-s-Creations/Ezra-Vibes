import {adminRequest} from './admin-api';
import type {ManagedLibraryStatusSnapshot} from '../../../api/src/modules/library/managed-library-status';
export type ManagedLibraryStatus=ManagedLibraryStatusSnapshot;
const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const count=(value:unknown,max:number):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<=max;
const timestamp=(value:unknown):value is string=>typeof value==='string'&&value.length<=40&&Number.isFinite(Date.parse(value));
const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
function isSnapshot(value:unknown,maxRoots:number):value is ManagedLibraryStatus{
 if(!record(value)||value.version!==1||value.mode!=='externally-managed'||!timestamp(value.observedAt)||value.limit!==100||typeof value.atLimit!=='boolean'||!Array.isArray(value.roots)||value.roots.length<1||value.roots.length>maxRoots||!Array.isArray(value.items)||value.items.length>100)return false;
 const roots=new Set<string>(),jobs=new Set<string>();
 for(const root of value.roots){if(!record(root)||typeof root.id!=='string'||!/^[a-z0-9][a-z0-9-]{0,63}$/.test(root.id)||typeof root.label!=='string'||!root.label||root.label.length>64||roots.has(root.id))return false;roots.add(root.id);}
 for(const item of value.items){
  if(!record(item)||!uuid(item.id)||jobs.has(item.id)||typeof item.rootId!=='string'||!roots.has(item.rootId)||!count(item.epoch,Number.MAX_SAFE_INTEGER)||item.epoch<1||!timestamp(item.updatedAt)||!count(item.stagedRows,100000)||!count(item.stagedBytes,134217728)||(item.verifiedFiles!==null&&!count(item.verifiedFiles,100000)))return false;
  if(item.status!=='running'&&item.status!=='interrupted'&&item.status!=='completed')return false;
  if(item.status==='running'?(item.lease!=='active'&&item.lease!=='expired'):item.lease!=='none')return false;
  if(item.status==='completed'){
   if(!record(item.completion)||item.completion.verdict!=='catalog-committed'||!timestamp(item.completion.completedAt)||item.completion.verifiedFiles!==item.verifiedFiles)return false;
  }else if(item.completion!==null)return false;
  jobs.add(item.id);
 }
 return true;
}
export async function readManagedLibraryStatus(profileId:string,signal:AbortSignal,maxRoots=2){
 const value=await adminRequest<unknown>('/api/admin/managed-library-status',{signal,headers:{'X-Expected-Profile-Id':profileId}});
 if(!isSnapshot(value,maxRoots))throw Error('Invalid managed library status');
 return value;
}
