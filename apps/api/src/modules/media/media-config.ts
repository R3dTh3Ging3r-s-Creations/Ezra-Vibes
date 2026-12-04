import {parseRootConfig} from '../library/root-config.js';
import { readFileSync } from 'node:fs';
import { isAbsolute,relative,resolve,sep } from 'node:path';
import type { Pool } from 'pg';
import type { LibraryRoot } from '../library/scanner.js';
import { PostgresMediaSourceRepository, MediaDeliveryService } from './media-delivery.js';
import { ConversionCache } from './conversion-cache.js';
import { UnixSocketConversionClient } from './conversion-client.js';
import { PostgresUploadStore, UploadReviewService } from '../uploads/review-service.js';
import { UploadService } from '../uploads/upload-service.js';
import type { VerifiedSnapshotPool } from './verified-snapshot.js';
import type { VerifiedConversionClient } from './verified-conversion-client.js';

export function verifiedSnapshotOptions(environment:NodeJS.ProcessEnv):{directory:string;maxFileBytes:number;maxTotalBytes:number;maxConcurrent:number;timeoutMs:number}|undefined {
  const enabled=environment.MEDIA_VERIFIED_SNAPSHOTS;
  if(enabled===undefined||enabled==='false')return undefined;
  if(enabled!=='true')throw new Error('Invalid verified snapshot configuration');
  const directory=environment.MEDIA_VERIFIED_SNAPSHOT_DIR;
  const number=(key:string,max:number)=>{
    const raw=environment[key];if(!raw||!/^[1-9][0-9]*$/.test(raw))throw new Error('Invalid verified snapshot configuration');
    const value=Number(raw);if(!Number.isSafeInteger(value)||value>max)throw new Error('Invalid verified snapshot configuration');return value;
  };
  if(!directory||!isAbsolute(directory))throw new Error('Invalid verified snapshot configuration');
  const maxFileBytes=number('MEDIA_VERIFIED_SNAPSHOT_MAX_FILE_BYTES',1024**4);
  const maxTotalBytes=number('MEDIA_VERIFIED_SNAPSHOT_MAX_TOTAL_BYTES',1024**4);
  const maxConcurrent=number('MEDIA_VERIFIED_SNAPSHOT_MAX_CONCURRENT',32);
  const timeoutMs=number('MEDIA_VERIFIED_SNAPSHOT_TIMEOUT_MS',30*60_000);
  if(maxFileBytes>maxTotalBytes)throw new Error('Invalid verified snapshot configuration');
  return {directory,maxFileBytes,maxTotalBytes,maxConcurrent,timeoutMs};
}

export function verifiedConversionOptions(environment:NodeJS.ProcessEnv):{directory:string;socketPath:string;secretPath:string;maxInputBytes:number;maxOutputBytes:number;timeoutMs:number}|undefined {
  const enabled=environment.MEDIA_VERIFIED_CONVERSION;
  if(enabled===undefined||enabled==='false')return undefined;
  if(enabled!=='true')throw new Error('Invalid verified conversion configuration');
  const directory=environment.MEDIA_VERIFIED_CONVERSION_OUTPUT_DIR,socketPath=environment.MEDIA_VERIFIED_CONVERSION_SOCKET,secretPath=environment.MEDIA_VERIFIED_CONVERSION_SECRET_FILE;
  if([directory,socketPath,secretPath].some(value=>!value||!isAbsolute(value)||resolve(value)!==value))throw new Error('Invalid verified conversion configuration');
  const number=(key:string,max:number)=>{const raw=environment[key];if(!raw||!/^[1-9][0-9]*$/.test(raw))throw new Error('Invalid verified conversion configuration');const value=Number(raw);if(!Number.isSafeInteger(value)||value>max)throw new Error('Invalid verified conversion configuration');return value;};
  return {directory:directory!,socketPath:socketPath!,secretPath:secretPath!,maxInputBytes:number('MEDIA_VERIFIED_CONVERSION_MAX_INPUT_BYTES',1024**4),maxOutputBytes:number('MEDIA_VERIFIED_CONVERSION_MAX_OUTPUT_BYTES',1024**4),timeoutMs:number('MEDIA_VERIFIED_CONVERSION_TIMEOUT_MS',30*60_000)};
}

export function snapshotStorageIsSeparate(directory:string,otherPaths:readonly string[]):boolean {
  const normalize=(path:string)=>process.platform==='win32'?resolve(path).toLowerCase():resolve(path);
  const inside=(path:string)=>!path||(!isAbsolute(path)&&path!=='..'&&!path.startsWith(`..${sep}`));
  const related=(a:string,b:string)=>inside(relative(a,b))||inside(relative(b,a));
  return otherPaths.every(path=>!related(normalize(directory),normalize(path)));
}

export function rootsFromEnvironment(environment: NodeJS.ProcessEnv): LibraryRoot[] | undefined {
  const file = environment.MEDIA_LIBRARY_ROOTS_FILE;
  if (!file || !isAbsolute(file)) return undefined;
  try {
    return parseMediaLibraryRoots(readFileSync(file));
  } catch { return undefined; }
}

export const parseMediaLibraryRoots=parseRootConfig;

export function mediaDeliveryFromEnvironment(database: Pool, environment: NodeJS.ProcessEnv,verifiedSnapshots?:VerifiedSnapshotPool,verifiedConversion?:VerifiedConversionClient): MediaDeliveryService | undefined {
  if(Boolean(verifiedSnapshotOptions(environment))!==Boolean(verifiedSnapshots))throw new Error('Verified snapshot pool is not configured');
  if(Boolean(verifiedConversionOptions(environment))!==Boolean(verifiedConversion))throw new Error('Verified conversion client is not configured');
  const roots = rootsFromEnvironment(environment);
  if (!roots) return undefined;
  const socketPath = environment.MEDIA_CONVERSION_SOCKET;
  const cacheDirectory = environment.MEDIA_CONVERSION_CACHE_DIR;
  let conversionCache: ConversionCache | undefined;
  let conversionClient: UnixSocketConversionClient | undefined;
  if (socketPath || cacheDirectory) {
    if (!socketPath || !isAbsolute(socketPath) || !cacheDirectory || !isAbsolute(cacheDirectory)) return undefined;
    try { conversionCache = new ConversionCache(cacheDirectory); conversionClient = new UnixSocketConversionClient({ socketPath }); }
    catch { return undefined; }
  }
  return new MediaDeliveryService({ roots, repository: new PostgresMediaSourceRepository(database, roots.map(root => root.id)), conversionCache, conversionClient,verifiedSnapshots,verifiedConversion });
}

export function uploadsFromEnvironment(database: Pool, environment: NodeJS.ProcessEnv,sharedAdmission?:import('../library/media-admission.js').MediaAdmission): { uploads: UploadService; uploadReview: UploadReviewService } | undefined {
  const roots = rootsFromEnvironment(environment);
  const quarantineDirectory = environment.MEDIA_UPLOAD_QUARANTINE_DIR;
  const approvedRootId = environment.MEDIA_UPLOAD_APPROVED_ROOT_ID;
  if (!roots || !quarantineDirectory || !isAbsolute(quarantineDirectory) || !approvedRootId) return undefined;
  const store = new PostgresUploadStore(database,sharedAdmission);
  try {
    const uploads = new UploadService({ quarantineDirectory, roots, approvedRootId, store });
    return { uploads, uploadReview: new UploadReviewService({ store, uploads }) };
  } catch { return undefined; }
}
