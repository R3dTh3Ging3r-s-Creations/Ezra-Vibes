import type {ReadMetadataResult} from './metadata-reader.js';
import type {MediaItem} from './media-types.js';

/** Ephemeral, per-scan optimization; parsed values never authorize publication. */
export class MetadataParseCache {
 private readonly values=new Map<string,{json:string;bytes:number}>();
 private bytes=0;
 constructor(private readonly policy:string){if(!/^[a-zA-Z0-9._-]{1,128}$/.test(policy))throw new Error('Invalid parser policy');}
 private key(hash:string,kind:MediaItem['kind']){if(!/^[a-f0-9]{64}$/.test(hash)||!['track','audiobook'].includes(kind))throw new Error('Invalid metadata cache key');return `${this.policy}:${kind}:${hash}`;}
 get(hash:string,kind:MediaItem['kind']):ReadMetadataResult|undefined{
  const key=this.key(hash,kind),value=this.values.get(key);if(!value)return undefined;
  this.values.delete(key);this.values.set(key,value);return JSON.parse(value.json) as ReadMetadataResult;
 }
 put(hash:string,kind:MediaItem['kind'],value:ReadMetadataResult):void{
  const key=this.key(hash,kind),maxItem=256*1024;let budget=maxItem,nodes=0;const active=new Set<object>();
  const inspect=(item:unknown,depth:number):boolean=>{
   if(++nodes>8192||depth>32)return false;
   if(item===null||typeof item==='boolean')budget-=5;
   else if(typeof item==='number'){if(!Number.isFinite(item))return false;budget-=32;}
   else if(typeof item==='string')budget-=item.length*6+2;
   else if(typeof item==='object'){
    if(active.has(item)||!(Array.isArray(item)||Object.getPrototypeOf(item)===Object.prototype||Object.getPrototypeOf(item)===null))return false;
    if(Object.getOwnPropertySymbols(item).length||Object.getOwnPropertyNames(item).length>8192-nodes+(Array.isArray(item)?1:0))return false;
    if(Array.isArray(item)&&(Object.keys(item).length!==item.length||Object.keys(item).some((name,index)=>name!==String(index))))return false;
    active.add(item);for(const [name,descriptor] of Object.entries(Object.getOwnPropertyDescriptors(item))){if(Array.isArray(item)&&name==='length')continue;if(!descriptor.enumerable||!('value' in descriptor)){active.delete(item);return false;}budget-=name.length*6+4;if(budget<0||!inspect(descriptor.value,depth+1)){active.delete(item);return false;}}active.delete(item);budget-=2;
   }else return false;
   return budget>=0;
  };
  try{
   if(!value||typeof value!=='object'||Object.keys(value).sort().join()!=='metadata,title'||typeof value.title!=='string'||!value.title.trim()||value.title.length>1024||typeof value.metadata==='object'&&value.metadata!==null&&!Array.isArray(value.metadata)&&value.metadata.chapterMarkersTruncated===true||!inspect(value,0))return;
   const json=JSON.stringify(value),bytes=Buffer.byteLength(json,'utf8')+Buffer.byteLength(key,'utf8');if(bytes>maxItem)return;
   const old=this.values.get(key);if(old){this.bytes-=old.bytes;this.values.delete(key);}
   while(this.values.size>=128||this.bytes+bytes>8*1024*1024){const first=this.values.entries().next().value;if(!first)break;this.values.delete(first[0]);this.bytes-=first[1].bytes;}
   this.values.set(key,{json,bytes});this.bytes+=bytes;
  }catch{/* An uncacheable result is still handled by the normal scan path. */}
 }
}
