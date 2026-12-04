import {lstat,realpath} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {preflightSignedBackupReceipt,publishSignedBackupReceipt} from './atomic-backup-receipt.js';

try{
 const [, , directory,install,...additional]=process.argv,uid=process.getuid?.();
 if(process.platform!=='linux'||uid===undefined||!directory||additional.length||
    (install!==undefined&&install!=='--install-fixture'))throw Error();
 const temporaryRoot=await realpath('/tmp');
 if(resolve(directory)!==directory||dirname(directory)!==temporaryRoot||
    !/^ezra-receipt-fixture-[a-zA-Z0-9_-]+$/.test(basename(directory))||await realpath(directory)!==directory)throw Error();
 const fixture=await lstat(directory);
 if(!fixture.isDirectory()||fixture.uid!==uid||(fixture.mode&0o077)!==0)throw Error();
 const trust=join(directory,'trust'),inputs=join(directory,'inputs');
 const receipt=install==='--install-fixture'
  ?await publishSignedBackupReceipt(trust,inputs,join(directory,'output'),uid)
  :await preflightSignedBackupReceipt(trust,inputs,uid);
 process.stdout.write(JSON.stringify(receipt)+'\n');
}catch{
 process.stderr.write('Isolated backup evidence fixture refused.\n');
 process.exitCode=1;
}
