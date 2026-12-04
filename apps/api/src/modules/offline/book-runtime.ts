import type {KeyObject} from 'node:crypto';
import type {Pool} from 'pg';
import type {LibraryRoot} from '../library/scanner.js';
import {PostgresMediaSourceRepository,type SecureSourceOpener} from '../media/media-delivery.js';
import type {VerifiedSnapshotPool} from '../media/verified-snapshot.js';
import {isMediaOrigin} from '../members/registry-file-grants.js';
import {OfflineBookManifestBuilder} from './book-manifest-builder.js';
import {PostgresOfflineBookPartMapping} from './book-part-mapping.js';
import {OfflineDevices} from './devices.js';
import {EmbeddedBookCatalog} from './embedded-book-catalog.js';
import {EmbeddedBookPreparation} from './embedded-book-preparation.js';
import {unixChapterGroupWorker,unixChapterWorker,type RenderOfflineChapter} from './chapter-worker-client.js';
import {OfflineRangeService} from './range-service.js';

export interface OfflineBookRuntimeOptions {
 database:Pool;
 origin:string;
 signingKey:KeyObject;
 roots:readonly LibraryRoot[];
 snapshots:VerifiedSnapshotPool;
 pilotProfileId?:string;
 audience?:'owner'|'members';
 pilotSnapshotsOnly?:boolean;
 embedded?:{directory:string;socketPath:string;groupThresholdBytes?:number;render?:RenderOfflineChapter};
 /** Explicitly injected test/host opener. Defaults to mount-guarded open. */
 openSource?:SecureSourceOpener;
}

/** All book operations must share the same instance and protected signer. */
export function createOfflineBookRuntime(options:OfflineBookRuntimeOptions){
 const {database,origin,signingKey,snapshots,openSource}=options;
 const roots=options.roots.filter(root=>root.kind==='audiobook'&&root.purpose==='library');
 if(!isMediaOrigin(origin)||signingKey.type!=='private'||signingKey.asymmetricKeyType!=='ec'||signingKey.asymmetricKeyDetails?.namedCurve!=='prime256v1'||!roots.length||new Set(roots.map(root=>root.id)).size!==roots.length)throw Error('Invalid offline book configuration');
 const devices=new OfflineDevices(database,signingKey),parts=new PostgresOfflineBookPartMapping(database);
 const shared={devices,roots,snapshots,openSource,repository:new PostgresMediaSourceRepository(database,roots.map(root=>root.id))};
 if(options.audience==='members'&&options.pilotProfileId||options.audience==='owner'&&!options.pilotProfileId)
  throw Error('Conflicting offline audiobook audience');
 if(options.embedded&&!options.pilotProfileId&&options.audience!=='members')throw Error('Embedded audiobooks require an explicit audience');
 const prepared=options.embedded?new EmbeddedBookPreparation({db:database,catalog:new EmbeddedBookCatalog(database,roots.map(root=>root.id)),
  directory:options.embedded.directory,groupThresholdBytes:options.embedded.groupThresholdBytes,render:options.embedded.render??unixChapterWorker(options.embedded.socketPath),
  renderGroup:options.embedded.render?undefined:unixChapterGroupWorker(options.embedded.socketPath),...shared}):undefined;
 return {devices,origin,prepared,manifest:new OfflineBookManifestBuilder({...shared,parts,prepared}),ranges:new OfflineRangeService({...shared,bookParts:parts,prepared})};
}
