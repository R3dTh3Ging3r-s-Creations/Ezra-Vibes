/** Shared transaction boundary for keys, access generations and downloaded
 * content. Prior prototype data is retained; unsigned manifests fail closed. */
export function openOfflineDatabase():Promise<IDBDatabase>{
 return new Promise((resolve,reject)=>{
  const open=indexedDB.open('ezra-offline-v1',3);
  open.onupgradeneeded=event=>{
   const db=open.result;
   if(event.oldVersion<1){db.createObjectStore('manifests',{keyPath:'key'});db.createObjectStore('chunks',{keyPath:'key'});db.createObjectStore('usage',{keyPath:'key'});}
   if(event.oldVersion<2)open.transaction!.objectStore('manifests').createIndex('device','device');
   if(event.oldVersion<3){db.createObjectStore('keys',{keyPath:'id'});db.createObjectStore('access',{keyPath:'device'});}
  };
  open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);
 });
}
