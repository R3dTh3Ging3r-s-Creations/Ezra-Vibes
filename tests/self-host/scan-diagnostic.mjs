import assert from 'node:assert/strict';
import test from 'node:test';
import {scanDiagnostic} from '../../deploy/self-host/scan-diagnostic.mjs';

test('diagnostics retain an actionable cause, omitting catalog paths, DSNs and raw postgres errors',()=>{
  for (const [code, message, expected] of [
    ['42501','permission denied for private_database','database_grants'],
    ['42P01','relation secret_table does not exist','database_schema'],
    ['55P03','canceled SQL containing a media path','database_timeout'],
    ['ENOENT','cannot open /private/library/author/title','source_unavailable'],
    [undefined,'Scan depth limit reached','depth_limit'],
    [undefined,'Media processing time limit reached','media_time_limit'],
    [undefined,'Mount identity changed','mount_identity'],
    [undefined,'Native union path collision','source_collision'],
    ['entry_limit','Filesystem entry limit reached','entry_limit'],
    ['ENOSPC','/private/database','storage_full'],
    [undefined,'Unknown SQL error on postgresql://private@host/db','scan_failed'],
  ]) {
    const cause=Object.assign(new Error(message),{code});
    cause.stack='Error: '+message+'\n    at open (/private/build/scanner.js:30:5)';
    const error=Object.assign(new Error('Private deployment URL',{cause}),{code:'scan_failed'});
    const result=scanDiagnostic(error);
    assert.equal(result.code,expected);
    assert.equal(result.location,'scanner:30:5');
    assert.doesNotMatch(JSON.stringify(result),/private|postgresql:|secret_table/i);
    assert.equal(scanDiagnostic(error,true).code,'scan_interrupted');
  }
});
test('distinguishes pending upload publication from a failing native mount helper',()=>{
  for(const [module,expected] of [['mount-generation','mount_identity'],['publication-reservations','pending_upload']]){
    const cause=Object.assign(Error('Upload session unavailable'),{code:'unavailable'});
    cause.stack+='\n    at unavailable (/private/source/'+module+'.js:10:5)';
    assert.equal(scanDiagnostic(Error('scan failed',{cause})).code,expected);
  }
});
