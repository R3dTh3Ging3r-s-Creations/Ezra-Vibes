import {lstatSync} from 'node:fs';

export function catalogFileStamp(path:string):string{
 const stat=lstatSync(path,{bigint:true});
 if(!stat.isFile()||stat.nlink!==1n)throw Error('Catalog file was not verified');
 return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
}
