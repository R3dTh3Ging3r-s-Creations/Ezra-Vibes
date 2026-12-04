import {catalogFileStamp} from './audiobook-match-catalog-file.js';
import {parentPort,workerData} from 'node:worker_threads';
import {lookupAudioSiloRecordingEvidence} from './audiosilo-recording-lookup.js';
import type {AudiobookMatchSubject} from './audiobook-match-decision.js';

if(parentPort){
 const {path,stamp,subject}=workerData as {path:string;stamp:string;subject:AudiobookMatchSubject};
 if(catalogFileStamp(path)!==stamp)throw Error('Catalog changed');
 const evidence=lookupAudioSiloRecordingEvidence(path,subject);
 if(catalogFileStamp(path)!==stamp)throw Error('Catalog changed');
 parentPort.postMessage(evidence);
}
