import {registerManagedLibraryStatus,type ManagedLibraryStatusOptions} from './modules/library/managed-library-status.js';
import {nativeLibraryRoots} from './modules/library/root-config.js';
import {prepareExactArtistStartup,type ExactArtistStartupDependency} from './modules/music/station-artist-exact-startup.js';
import {isAbsolute} from 'node:path';
import type {MediaUpsertFailure} from './modules/library/media-upsert-diagnostic.js';
import {registerPublicationRequestRoutes,type PublicationRequestRoutes} from './modules/uploads/publication-request-routes.js';
import { registerPodcastDirectoryRoutes } from './modules/podcasts/directory-routes.js';
import { podcastsFromEnvironment } from './modules/podcasts/podcast-config.js';
import { registerPodcastRoutes } from './modules/podcasts/podcast-routes.js';
import type { PodcastService } from './modules/podcasts/podcast-catalog.js';
import type { PodcastDirectoryService } from './modules/podcasts/directory-service.js';
import { AudiobookBrowseRepository } from './modules/audiobooks/audiobook-browse.js';
import {AudiobookBookshelf} from './modules/audiobooks/bookshelf-repository.js';
import {registerAudiobookBookshelfRoutes} from './modules/audiobooks/bookshelf-routes.js';
import { registerAudiobookRoutes } from './modules/audiobooks/audiobook-routes.js';
import { AudiobookEditionCredits } from './modules/audiobooks/edition-credits.js';
import {pinnedAudiobookCatalog} from './modules/audiobooks/audiobook-match-catalog.js';
import {createAudiobookMatchPreview} from './modules/audiobooks/audiobook-match-preview.js';
import {registerAudiobookMatchPreviewRoutes,type FindAudiobookMatchPreview} from './modules/audiobooks/audiobook-match-preview-routes.js';
import { registerAudiobookEditionCreditRoutes } from './modules/audiobooks/edition-credit-routes.js';
import { AudiobookProgressRepository } from './modules/audiobooks/progress-repository.js';
import { registerAudiobookStateRoutes } from './modules/audiobooks/state-routes.js';
import { AudiobookArtworkService } from './modules/audiobooks/audiobook-artwork.js';
import { AudiobookReviewService } from './modules/audiobooks/review-service.js';
import {oversizedOperatorConfigured,openOversizedOperatorRuntime} from './modules/audiobooks/oversized-operator-runtime.js';
import {registerOversizedReviewDraftRoutes,oversizedReviewOffer,type OversizedReviewOperatorOptions} from './modules/audiobooks/oversized-review-draft-routes.js';
import { registerAudiobookReviewRoutes } from './modules/audiobooks/review-routes.js';
import { MediaRepository } from './db/repositories/media-repository.js';
import { PlaylistRepository } from './modules/music/playlist-repository.js';
import { registerPlaylistRoutes } from './modules/music/playlist-routes.js';
import { makeAlbumCollections,type AlbumCollections } from './modules/music/album-collections.js';
import { cacheCatalogCompilations, discoverCatalogCompilations } from './modules/music/catalog-compilations.js';
import { registerMusicLibraryRoutes,type TrackCoverHints } from './modules/music/library-routes.js';
import {moodScore8Configured,prepareOptionalMoodScore8Runtime,type MoodScore8Dependencies} from './modules/music/mood-score8-optional-runtime.js';
import type {prepareOwnedMoodScore8Runtime} from './modules/music/mood-score8-owned-pool.js';
import type {rankAndLockStationBounded} from './modules/music/station-bounded-ranking.js';
import { StationService } from './modules/music/stations.js';
import { qualifyRuntimeArtistForward, type QualifiedArtistForwardBootstrap } from './modules/music/station-artist-runtime.js';
import { sparseArtistPolicyFromEnvironment } from './modules/music/station-sparse-artist-packet.js';
import { registerSavedStationRoutes } from './modules/music/saved-station-routes.js';
import { SavedStations } from './modules/music/saved-stations.js';
import { assertStationFiltersReady,assertSavedStationsReady,savedStationsCapability,savedStationsEnabled } from './modules/music/saved-station-runtime.js';
import { registerStationRoutes } from './modules/music/station-routes.js';
import {StationFilters,registerStationFilterRoutes} from './modules/music/station-filter-routes.js';
import { MoodService } from './modules/music/moods.js';
import { registerMoodRoutes } from './modules/music/mood-routes.js';
import Fastify, { LogController } from 'fastify';
import type { Pool } from 'pg';
import { authenticationFromEnvironment } from './plugins/authentication-config.js';
import { registerAuthentication, type AuthenticationOptions } from './plugins/authorization.js';
import { durableLibraryFromEnvironment, libraryFromEnvironment, selectedScanCapPolicy } from './modules/library/library-config.js';
import {scanCacheEnabled,createScanCachePool} from './modules/library/scan-cache-runtime.js';
import {resolveScanMetadataProfile} from './modules/library/scan-metadata-profile.js';
import {PersistentMetadataCache} from './modules/library/persistent-metadata-cache.js';
import {catalogRevisionReader,registerCatalogRevisionRoutes,type CatalogRevisions} from './modules/library/catalog-revisions.js';
import { registerLibraryRoutes } from './modules/library/library-routes.js';
import type { ScanJobs } from './modules/library/scan-jobs.js';
import {ScanAdmissionGate,scanMaintenanceTokenFromEnvironment} from './modules/library/scan-maintenance.js';
import {LibraryMediaAdmission} from './modules/library/media-admission.js';
import type {DurableScanLifecycle} from './modules/library/durable-scan-lifecycle.js';
import {registerDurableScanRoutes} from './modules/library/durable-scan-routes.js';
import { mediaDeliveryFromEnvironment, rootsFromEnvironment, uploadsFromEnvironment,verifiedSnapshotOptions,verifiedConversionOptions,snapshotStorageIsSeparate } from './modules/media/media-config.js';
import { VerifiedSnapshotPool } from './modules/media/verified-snapshot.js';
import { VerifiedConversionClient } from './modules/media/verified-conversion-client.js';
import {readVerifiedConversionSecret,validateVerifiedConversionSocket} from './modules/media/verified-conversion-secrets.js';
import { registerMediaRoutes } from './modules/media/media-routes.js';
import { albumGridCoverRuntime, type AlbumGridCoverRuntime } from './modules/media/album-cover-runtime.js';
import { registerDormantAlbumCoverRoute } from './modules/media/album-cover-route.js';
import { makeTrackDetailsReader, registerTrackDetailsRoute } from './modules/music/track-details-routes.js';
import type { MediaDeliveryService } from './modules/media/media-delivery.js';
import { MusicArtworkService, PostgresMusicArtworkRepository } from './modules/media/music-artwork.js';
import { registerUploadRoutes } from './modules/uploads/upload-routes.js';
import { registerResumableFinalize } from './modules/uploads/resumable-finalize-route.js';
import type { ResumableFinalizer } from './modules/uploads/resumable-finalizer.js';
import { registerResumableChunkWrite } from './modules/uploads/resumable-chunk-route.js';
import type { ResumableChunkWriter } from './modules/uploads/resumable-chunk-writer.js';
import { registerResumableUploadCreate } from './modules/uploads/resumable-create-route.js';
import {registerAudiobookUploadGroups,registerAudiobookGroupDecision,type AudiobookGroupDecision,type AudiobookUploadGroups} from './modules/uploads/audiobook-upload-group-routes.js';
import { registerResumableUploadStatus } from './modules/uploads/resumable-status-route.js';
import {openResumableRuntime,resumableRuntimeEnabled} from './modules/uploads/resumable-runtime.js';
import type { ResumableSessionStore } from './modules/uploads/resumable-session-store.js';
import type { UploadService } from './modules/uploads/upload-service.js';
import type { UploadReviewService } from './modules/uploads/review-service.js';
import { registerPendingReviewRoutes,type PendingReviewDecisions } from './modules/uploads/pending-review-routes.js';
import type { PendingReviewQueue } from './modules/uploads/pending-review-queue.js';
import { createMembersSnapshotObservation } from './modules/admin/members-snapshot-observation.js';
import { createLibraryConditions } from './modules/admin/library-conditions.js';
import { AdminAccounts, registerAdminRoutes } from './modules/admin/admin-routes.js';
import { ListeningRepository } from './modules/listening/listening-repository.js';
import { registerListeningRoutes } from './modules/listening/listening-routes.js';
import { SuggestionRepository } from './modules/suggestions/suggestion-repository.js';
import { registerSuggestionRoutes } from './modules/suggestions/suggestion-routes.js';
import { MetadataOverrides } from './modules/metadata/manual-overrides.js';
import {changeAppliedTitleSelection,inspectAppliedTitleSelection} from './modules/metadata/applied-title-selection-proposal.js';
import { registerMetadataRoutes } from './modules/metadata/metadata-routes.js';
import { MetadataCandidateQueue } from './modules/metadata/provider-queue.js';
import {createProviderSourceAccess} from './modules/metadata/provider-source.js';
import { registerCandidateQueueRoutes } from './modules/metadata/provider-queue-routes.js';
import {readProviderPolicy} from './modules/metadata/provider-policy.js';
import {openProviderConfiguration,type ProviderConfiguration} from './modules/metadata/provider-config.js';
import type {ProviderJobs} from './modules/metadata/provider-jobs.js';
import {registerProviderRoutes} from './modules/metadata/provider-routes.js';
import { ArtworkReviewQueue } from './modules/artwork/review-queue.js';
import { registerArtworkReviewRoutes } from './modules/artwork/review-routes.js';
import { registerArtworkPreviewRoutes } from './modules/artwork/review-preview-routes.js';
import { artworkPreviewEnabled,openArtworkPreviewRuntime,type ArtworkPreviewRuntime,type ArtworkPreviewRuntimeDependencies } from './modules/artwork/review-runtime.js';
import { registerOfflineDeviceRoutes } from './modules/offline/routes.js';
import { registerOfflineRangeRoutes } from './modules/offline/range-routes.js';
import {embeddedOfflineBookSettings,offlineAudiobooksEnabled,offlineBookAudience,offlinePilotProfile,readOfflineBookSigner,validateEmbeddedOfflineStorage} from './modules/offline/book-startup.js';
import { createOfflineBookRuntime,type OfflineBookRuntimeOptions } from './modules/offline/book-runtime.js';
import type { OfflineDevices } from './modules/offline/devices.js';
import type { OfflineTrackManifestBuilder } from './modules/offline/manifest-builder.js';

export interface DatabaseProbe {
  query(sql: string): Promise<unknown>;
}

type ConfiguredMood=ReturnType<typeof prepareOptionalMoodScore8Runtime>|ReturnType<typeof prepareOwnedMoodScore8Runtime>;
type OwnedMoodFactory=(environment:NodeJS.ProcessEnv)=>ReturnType<typeof prepareOwnedMoodScore8Runtime>;

async function closeConfiguredMood(mood:ConfiguredMood){
 const result=await mood?.close();
 if(result&&result.outcome!=='drained')throw Error('Mood artifact pool shutdown: '+result.outcome);
}

function withConfiguredMoodShutdown(database:undefined|(()=>Promise<void>),mood:ConfiguredMood){
 if(!mood)return database;
 return async()=>{
  const failures:unknown[]=[];
  try{await closeConfiguredMood(mood);}catch(error){failures.push(error);}
  try{await database?.();}catch(error){failures.push(error);}
  if(failures.length>1)throw new AggregateError(failures,'Mood and application database shutdown failed');
  if(failures.length)throw failures[0];
 };
}

type ConfiguredOptions={database:Pool;stationFilterCalendar?:{timeZone:string;timeZoneSource:string};rankStationBounded?:typeof rankAndLockStationBounded;logger?:boolean;environment?:NodeJS.ProcessEnv;closeDatabase?:()=>Promise<void>;moodScore8Dependencies?:MoodScore8Dependencies;prepareOwnedMood?:OwnedMoodFactory; registerSparseArtistObservation?:(read:()=>ReturnType<StationService['readSparseArtistObservation']>)=>void};

const musicTitleEditorSetting=(environment:NodeJS.ProcessEnv):true|undefined=>{
 const setting=environment.MEDIA_MUSIC_TITLE_EDITOR;
 if(setting!==undefined&&setting!=='true'&&setting!=='false')throw Error('Invalid music title editor setting');
 return setting==='true'?true:undefined;
};

const providerTitleApplicationSetting=(environment:NodeJS.ProcessEnv):true|undefined=>{
 const setting=environment.MEDIA_PROVIDER_TITLE_APPLICATION;
 if(setting!==undefined&&setting!=='true'&&setting!=='false')throw Error('Invalid provider title application setting');
 return setting==='true'?true:undefined;
};

export function buildConfiguredApp(options:ConfiguredOptions) {
  if(options.stationFilterCalendar)throw Error('Rule stations require guarded startup');
  if(readProviderPolicy(options.environment??process.env).enabled)throw Error('Metadata providers require guarded startup');
  if(providerTitleApplicationSetting(options.environment??process.env))throw Error('Provider title application requires guarded startup');
  if(musicTitleEditorSetting(options.environment??process.env))throw Error('Music title editor requires guarded startup');
  if(oversizedOperatorConfigured(options.environment??process.env)||savedStationsEnabled(options.environment??process.env)||moodScore8Configured(options.environment??process.env)||artworkPreviewEnabled(options.environment??process.env)||resumableRuntimeEnabled(options.environment??process.env)||verifiedSnapshotOptions(options.environment??process.env)||verifiedConversionOptions(options.environment??process.env)||scanCacheEnabled(options.environment??process.env)||offlineAudiobooksEnabled(options.environment??process.env)||embeddedOfflineBookSettings(options.environment??process.env))throw new Error('Configured features require guarded startup');
  return configuredApp(options);
}

/** Acquire exclusive snapshot storage before an enabled server can listen. */
export async function buildRuntimeApp(options:ConfiguredOptions,artworkDependencies?:ArtworkPreviewRuntimeDependencies, artistBootstrap?:QualifiedArtistForwardBootstrap,exactArtistStartup?:ExactArtistStartupDependency){
  const operator=await openOversizedOperatorRuntime(options.database,options.environment??process.env);
  try{
    const app=await buildRuntimeWithOperator(options,operator?.options,artworkDependencies,artistBootstrap,exactArtistStartup);
    if(operator)app.addHook('onClose',operator.close);
    return app;
  }catch(error){await operator?.close().catch(()=>{});throw error;}
}

async function buildRuntimeWithOperator(options:ConfiguredOptions,oversizedReviewOperator:OversizedReviewOperatorOptions|undefined,artworkDependencies?:ArtworkPreviewRuntimeDependencies,artistBootstrap?:QualifiedArtistForwardBootstrap,exactArtistStartup?:ExactArtistStartupDependency){
  const rankArtistCursor=qualifyRuntimeArtistForward(options.database,artistBootstrap);
  const environment=options.environment??process.env,settings=verifiedSnapshotOptions(environment),conversionSettings=verifiedConversionOptions(environment),cacheEnabled=scanCacheEnabled(environment),offlineEnabled=offlineAudiobooksEnabled(environment);
  const metadataProfile=resolveScanMetadataProfile(environment);
  const providerPolicy=readProviderPolicy(environment);
  if(providerPolicy.enabled&&(environment.MEDIA_REQUIRE_PERSONAL_PROFILE!=='true'||!authenticationFromEnvironment(options.database,environment)))
    throw Error('Metadata providers require configured personal Members profiles');
  if(exactArtistStartup!==undefined&&(artistBootstrap!==undefined||sparseArtistPolicyFromEnvironment(environment)||environment.MEDIA_REQUIRE_PERSONAL_PROFILE!=='true'||!authenticationFromEnvironment(options.database,environment)))throw Error('Artist exact startup admission unavailable');
  const artistStationOptions=exactArtistStartup!==undefined?await prepareExactArtistStartup(options.database,exactArtistStartup):{rankArtistCursor};
  const musicTitleEditor=musicTitleEditorSetting(environment);
  const providerTitleApplication=providerTitleApplicationSetting(environment);
  if(providerTitleApplication){
    if(!musicTitleEditor||!settings||environment.MEDIA_OFFLINE_AUDIOBOOK_PILOT_SNAPSHOTS_ONLY==='true'||
      !rootsFromEnvironment(environment)?.some(root=>root.kind==='track'&&root.purpose==='library'))
      throw Error('Provider title application requires verified playback and protected track roots');
    try{
      await options.database.query(`SELECT candidate_id,source_file_id,media_item_id,content_hash,provider,recording_id,
        recording_identity_confirmed,recording_year_review_state,recording_year_revision,recording_releases
        FROM metadata_provider_evidence LIMIT 0`);
    }catch{throw Error('Provider title evidence admission is not ready');}
  }
  if(musicTitleEditor){
    if(environment.MEDIA_REQUIRE_PERSONAL_PROFILE!=='true'||!authenticationFromEnvironment(options.database,environment))
      throw Error('Music title editor requires configured personal Members profiles');
    try{
      await options.database.query('SELECT media_item_id,content_hash,receipt_id,revision FROM applied_music_title_selections LIMIT 0');
      const mixed=await options.database.query(`SELECT EXISTS(SELECT 1 FROM manual_metadata_overrides
        WHERE kind='music_track' AND field='title' AND provider_candidate_id IS NOT NULL) AS blocked`);
      if(mixed.rows[0]?.blocked!==false)throw Error('Ambiguous legacy provider correction');
    }catch{throw Error('Music title editor admission is not ready');}
  }
  const savedStations=savedStationsEnabled(environment)?new SavedStations(options.database,{filterWrites:!!options.stationFilterCalendar}):undefined;
  if(savedStations){
    if(environment.MEDIA_REQUIRE_PERSONAL_PROFILE!=='true'||!authenticationFromEnvironment(options.database,environment))
      throw Error('Saved stations require configured personal Members profiles');
    await assertSavedStationsReady(options.database);
  }
  if(options.stationFilterCalendar){
    if(!savedStations||!options.rankStationBounded)throw Error('Rule stations require saved stations and bounded selection');
    await assertStationFiltersReady(options.database);
  }
  const embedded=embeddedOfflineBookSettings(environment);
  const resumableEnabled=resumableRuntimeEnabled(environment);
  const audience=offlineEnabled?offlineBookAudience(environment):undefined;
  if(embedded&&(!offlineEnabled||!audience))throw new Error('Embedded audiobooks require an explicit offline audience');
  if(!settings&&offlineEnabled)throw new Error('Offline audiobooks require verified snapshots');
  if(!settings&&conversionSettings)throw new Error('Verified conversion requires verified snapshots');
  if(environment.MEDIA_OFFLINE_AUDIOBOOK_PILOT_SNAPSHOTS_ONLY==='true'&&!offlineEnabled)throw new Error('Offline pilot is not configured');
  let moodScore8:ConfiguredMood;
  let providerConfiguration:ProviderConfiguration|undefined;
  let snapshots:VerifiedSnapshotPool|undefined,converter:VerifiedConversionClient|undefined,scanCache:PersistentMetadataCache|undefined,parserPolicy:string|undefined,artworkPreview:ArtworkPreviewRuntime|undefined;
  try{
    providerConfiguration=providerPolicy.enabled?await openProviderConfiguration(providerPolicy):undefined;
    const runtimeOptions={...options,...artistStationOptions,savedStations,musicTitleEditor,providerTitleApplication,oversizedReviewOperator,providerConfiguration};
    const pin=environment.MEDIA_STATION_MOOD_GENERATION_FILE;
    if(moodScore8Configured(environment)&&pin&&isAbsolute(pin)){
      if(options.prepareOwnedMood&&options.moodScore8Dependencies)throw Error('Only one Mood artifact owner may be provided');
      moodScore8=options.prepareOwnedMood?options.prepareOwnedMood(environment):prepareOptionalMoodScore8Runtime(environment,options.moodScore8Dependencies);
    }
    if(!settings&&!cacheEnabled&&!resumableEnabled&&!artworkPreviewEnabled(environment))return configuredApp(runtimeOptions,undefined,undefined,undefined,undefined,undefined,undefined,undefined,moodScore8);
    artworkPreview=await openArtworkPreviewRuntime(options.database,environment,artworkDependencies);
    const resumable=resumableEnabled?await openResumableRuntime(options.database,environment):undefined;
    if(cacheEnabled){parserPolicy=metadataProfile.plainPolicy;scanCache=new PersistentMetadataCache(createScanCachePool(options.database));}
    if(!settings)return configuredApp(runtimeOptions,undefined,undefined,scanCache,parserPolicy,resumable,undefined,artworkPreview,moodScore8);
    const roots=rootsFromEnvironment(environment),cache=environment.MEDIA_CONVERSION_CACHE_DIR,quarantine=environment.MEDIA_UPLOAD_QUARANTINE_DIR;
    if(!roots?.length||!snapshotStorageIsSeparate(settings.directory,[...roots.flatMap(nativeLibraryRoots).map(root=>root.canonicalPath),...(cache?[cache]:[]),...(quarantine?[quarantine]:[])]))throw new Error('Invalid verified snapshot storage');
    const protectedPaths=[...roots.flatMap(nativeLibraryRoots).map(root=>root.canonicalPath),...(cache?[cache]:[]),...(quarantine?[quarantine]:[])];
    if(conversionSettings&&(!snapshotStorageIsSeparate(conversionSettings.directory,[...protectedPaths,settings.directory,conversionSettings.socketPath,conversionSettings.secretPath])||!snapshotStorageIsSeparate(conversionSettings.socketPath,[...protectedPaths,settings.directory,conversionSettings.secretPath])||!snapshotStorageIsSeparate(conversionSettings.secretPath,[...protectedPaths,settings.directory])))throw new Error('Invalid verified conversion storage');
    const origin=environment.MEMBERS_MEDIA_ORIGIN,signerFile=environment.MEDIA_OFFLINE_AUDIOBOOK_SIGNER_FILE;
    const pilotProfileId=offlineEnabled?offlinePilotProfile(environment):undefined;
    const pilotSnapshotsFlag=environment.MEDIA_OFFLINE_AUDIOBOOK_PILOT_SNAPSHOTS_ONLY;
    if(pilotSnapshotsFlag!==undefined&&pilotSnapshotsFlag!=='true'&&pilotSnapshotsFlag!=='false')throw new Error('Invalid offline snapshot pilot configuration');
    const pilotSnapshotsOnly=pilotSnapshotsFlag==='true';
    if(pilotSnapshotsOnly&&(!offlineEnabled||!audience||conversionSettings))throw new Error('Offline-only snapshots require an explicit audience and no conversion');
    let signer;
    if(offlineEnabled){
      if(!roots.some(root=>root.kind==='audiobook')||!origin||!authenticationFromEnvironment(options.database,environment)||
        environment.MEDIA_REQUIRE_PERSONAL_PROFILE!=='true'||!signerFile||
        !snapshotStorageIsSeparate(signerFile,[...protectedPaths,...roots.flatMap(nativeLibraryRoots).map(root=>root.mountPath),settings.directory,
         ...(conversionSettings?[conversionSettings.directory,conversionSettings.socketPath,conversionSettings.secretPath]:[])])){
        throw new Error('Invalid offline audiobook startup configuration');
      }
      signer=await readOfflineBookSigner(signerFile);
      if(embedded){
       const excluded=[...protectedPaths,...roots.flatMap(nativeLibraryRoots).map(root=>root.mountPath),settings.directory,signerFile,
        ...(conversionSettings?[conversionSettings.directory,conversionSettings.socketPath,conversionSettings.secretPath]:[])];
       if(!snapshotStorageIsSeparate(embedded.directory,[...excluded,embedded.socketPath])||
          !snapshotStorageIsSeparate(embedded.socketPath,[...excluded,embedded.directory]))throw new Error('Invalid embedded offline audiobook storage');
       await validateEmbeddedOfflineStorage(embedded);
      }
    }
    snapshots=await VerifiedSnapshotPool.openExclusive(settings);
    if(conversionSettings){
      await validateVerifiedConversionSocket(conversionSettings.socketPath);
      const secret=await readVerifiedConversionSecret(conversionSettings.secretPath);
      try{converter=await VerifiedConversionClient.open({...conversionSettings,secret});}finally{secret.fill(0);}
      await converter.verifyWorker();
    }
    return configuredApp(runtimeOptions,snapshots,converter,scanCache,parserPolicy,resumable,signer&&origin?{database:options.database,origin,signingKey:signer,roots,snapshots,pilotProfileId,pilotSnapshotsOnly,audience,embedded}:undefined,artworkPreview,moodScore8);
  }catch(error){
    const moodFailure=await closeConfiguredMood(moodScore8).then(()=>[],failure=>[failure]);
    if(artworkPreview)await artworkPreview.close().catch(()=>{});
    if(converter)await converter.close().catch(()=>{});
    if(snapshots)await snapshots.close().catch(()=>{});
    if(scanCache)await scanCache.close().catch(()=>{});
    await providerConfiguration?.close().catch(()=>{});
    if(moodFailure.length)throw new AggregateError([error,...moodFailure],'Configured startup failed and Mood did not drain');
    throw error;
  }
}

function configuredApp({ stationFilterCalendar,rankStationBounded,database, logger = false, environment = process.env,closeDatabase,registerSparseArtistObservation,rankArtistCursor,rankArtistCursorOnRetry,rankArtistFeedbackLimit,savedStations,musicTitleEditor,providerTitleApplication,oversizedReviewOperator,providerConfiguration }:ConfiguredOptions & {rankArtistCursor?: ReturnType<typeof qualifyRuntimeArtistForward>;rankArtistCursorOnRetry?:true;rankArtistFeedbackLimit?:128;savedStations?:SavedStations;musicTitleEditor?:true;providerTitleApplication?:true;oversizedReviewOperator?:OversizedReviewOperatorOptions;providerConfiguration?:ProviderConfiguration},snapshots?:VerifiedSnapshotPool,converter?:VerifiedConversionClient,scanCache?:PersistentMetadataCache,parserPolicy?:string,resumable?:Awaited<ReturnType<typeof openResumableRuntime>>,offlineBooks?:OfflineBookRuntimeOptions,artworkPreview?:ArtworkPreviewRuntime,moodScore8?:ConfiguredMood) {
  const sparseArtistPolicy=sparseArtistPolicyFromEnvironment(environment);
  const stations=rankStationBounded||sparseArtistPolicy||rankArtistCursor||moodScore8?new StationService(database,{filterPlayback:stationFilterCalendar?true:undefined,rankBounded:rankStationBounded,sparseArtistPolicy,rankArtistCursor,rankArtistCursorOnRetry,rankArtistFeedbackLimit,moodScore8:moodScore8?.candidate}):undefined;
  const stationFilters=stationFilterCalendar?new StationFilters(database,stationFilterCalendar):undefined;
  const personalProfileSetting = environment.MEDIA_REQUIRE_PERSONAL_PROFILE;
  if (personalProfileSetting !== undefined && personalProfileSetting !== 'true' && personalProfileSetting !== 'false') throw new Error('Invalid personal profile setting');
  const requirePersonalProfile = personalProfileSetting === 'true';
  const scanMaintenanceToken=scanMaintenanceTokenFromEnvironment(environment);
  const scanAdmissionGate=resumable?.scanAdmissionGate??new ScanAdmissionGate(scanMaintenanceToken);
  const sharedMediaAdmission=resumable?.sharedMediaAdmission??scanAdmissionGate.fence(new LibraryMediaAdmission(database));
  const capPolicy=selectedScanCapPolicy(environment);
  const uploads = uploadsFromEnvironment(database,environment,sharedMediaAdmission);
  const membersSnapshots = createMembersSnapshotObservation();
  const authentication = authenticationFromEnvironment(database, environment,membersSnapshots.markValidated);
  const bookFieldSetting=environment.MEDIA_AUDIOBOOK_FIELD_EDITOR;
  if(bookFieldSetting!==undefined&&bookFieldSetting!=='true'&&bookFieldSetting!=='false')
    throw Error('Invalid audiobook field editor setting');
  const bookFieldEditor=bookFieldSetting==='true'?true:undefined;
  if(bookFieldEditor&&(!requirePersonalProfile||!authentication))
    throw Error('Audiobook field editor requires configured personal Members profiles');
  const podcasts = podcastsFromEnvironment(database, environment);
  const mediaRoots = rootsFromEnvironment(environment);
  const songDetailsSetting=environment.MEDIA_SONG_DETAILS_METADATA;
  if(songDetailsSetting!==undefined&&songDetailsSetting!=='true'&&songDetailsSetting!=='false')
    throw Error('Invalid Song Details metadata setting');
  if(songDetailsSetting==='true'&&(!requirePersonalProfile||!authentication||!mediaRoots?.some(root=>root.kind==='track'&&root.purpose==='library')))
    throw Error('Song Details needs configured personal Members and track roots');
  const songDetailsReader=songDetailsSetting==='true'?makeTrackDetailsReader(database,mediaRoots!):undefined;
  const audiobookRootIds = mediaRoots?.filter(root=>root.kind==='audiobook').map(root=>root.id);
  const bookshelfSetting=environment.MEDIA_AUDIOBOOK_BOOKSHELF;
  if(bookshelfSetting!==undefined&&bookshelfSetting!=='true'&&bookshelfSetting!=='false')
    throw Error('Invalid audiobook bookshelf setting');
  if(bookshelfSetting==='true'&&(!requirePersonalProfile||!authentication||!audiobookRootIds?.length))
    throw Error('Audiobook bookshelf requires configured personal Members and audiobook roots');
  const audiobookBookshelf=bookshelfSetting==='true'&&audiobookRootIds?new AudiobookBookshelf(database,audiobookRootIds):undefined;
  const bookCreditsSetting=environment.MEDIA_AUDIOBOOK_BOOK_CREDITS;
  if(bookCreditsSetting!==undefined&&bookCreditsSetting!=='true'&&bookCreditsSetting!=='false')
    throw Error('Invalid audiobook book credits setting');
  const creditsRootIds=mediaRoots?.filter(root=>root.kind==='audiobook'&&root.purpose==='library').map(root=>root.id);
  if(bookCreditsSetting==='true'&&(!requirePersonalProfile||!authentication||!creditsRootIds?.length))
    throw Error('Audiobook book credits require configured personal Members and audiobook roots');
  const editionCredits=bookCreditsSetting==='true'&&creditsRootIds?new AudiobookEditionCredits(database,creditsRootIds):undefined;
  const matchingSetting=environment.MEDIA_AUDIOBOOK_MATCH_PREVIEW;
  if(matchingSetting!==undefined&&matchingSetting!=='true'&&matchingSetting!=='false')
    throw Error('Invalid audiobook matching setting');
  const catalogPath=environment.MEDIA_AUDIOBOOK_MATCH_CATALOG_PATH,catalogSha=environment.MEDIA_AUDIOBOOK_MATCH_CATALOG_SHA256;
  if(matchingSetting==='true'&&(!editionCredits||!catalogPath||!catalogSha||
    !snapshotStorageIsSeparate(catalogPath,(mediaRoots??[]).flatMap(nativeLibraryRoots).flatMap(root=>[root.canonicalPath,root.mountPath]))))
    throw Error('Audiobook matching requires Book Details and a separate pinned catalog');
  let catalogLookup:Awaited<ReturnType<typeof pinnedAudiobookCatalog>>|undefined;
  const audiobookMatchPreview=matchingSetting==='true'&&editionCredits?createAudiobookMatchPreview(editionCredits,subject=>{
    if(!catalogLookup)throw Error('Audiobook catalog not ready');
    return catalogLookup(subject);
  }):undefined;
  const audiobookBrowse = audiobookRootIds ? new AudiobookBrowseRepository(database, audiobookRootIds,bookCreditsSetting==='true',editionCredits) : undefined;
  const audiobookArtwork = mediaRoots ? new AudiobookArtworkService(database,mediaRoots) : undefined;
  const musicArtwork = mediaRoots ? new MusicArtworkService({ roots: mediaRoots, repository: new PostgresMusicArtworkRepository(database, mediaRoots.filter(root => root.kind === 'track').map(root => root.id)) }) : undefined;
  const albumGridCovers=albumGridCoverRuntime(database,environment,!!authentication,mediaRoots,musicArtwork);
  const audiobookReviews = audiobookRootIds ? new AudiobookReviewService(database,audiobookRootIds) : undefined;
  const pilotOnly=offlineBooks?.pilotSnapshotsOnly;
  const streamingEnvironment=pilotOnly?{...environment,MEDIA_VERIFIED_SNAPSHOTS:'false'}:environment;
  const mediaDelivery=mediaDeliveryFromEnvironment(database, streamingEnvironment,pilotOnly?undefined:snapshots,converter);
  if(snapshots&&!mediaDelivery)throw new Error('Verified media delivery is not configured');
  if(providerTitleApplication&&(!snapshots||!mediaDelivery||pilotOnly||!mediaRoots||!musicTitleEditor||!authentication||!requirePersonalProfile))
    throw Error('Provider title application requires authenticated verified playback');
  const providerSourceAccess=providerTitleApplication&&snapshots&&mediaRoots
    ?createProviderSourceAccess({db:database,roots:mediaRoots,snapshots}):undefined;
  const providerOptions=providerConfiguration?{configuration:providerConfiguration,origin:environment.MEMBERS_MEDIA_ORIGIN??''}:undefined;
  const persistentMetadataCache=scanCache&&parserPolicy?{cache:scanCache,parserPolicy}:undefined;
  let reportUpsertWait:((notice:MediaUpsertFailure)=>void)|undefined;
  const musicRootIds=mediaRoots?.filter(root=>root.kind==='track').map(root=>root.id)??[];
  const discoveredCompilations=environment.MEDIA_DISCOVER_COMPILATIONS==='true'&&musicRootIds.length
    ?cacheCatalogCompilations(()=>discoverCatalogCompilations(database,musicRootIds)):undefined;
  const app=buildApp({ database, logger, authentication,stations,savedStations,stationFilters,readCatalogRevisions:mediaRoots?catalogRevisionReader(database,mediaRoots):undefined,closeDatabase:withConfiguredMoodShutdown(closeDatabase,moodScore8),closeScanCache:scanCache?()=>scanCache.close():undefined,closeSnapshots:snapshots?()=>snapshots.close():undefined,closeVerifiedConversion:converter?()=>converter.close():undefined, admin: new AdminAccounts(database, authentication?.accountStatuses, offlineBooks?.embedded?.socketPath, createLibraryConditions({rootsConfigured:environment.MEDIA_LIBRARY_ROOTS_FILE!==undefined,roots:mediaRoots,metadataCacheConfigured:!!persistentMetadataCache,snapshotStorage:snapshots?verifiedSnapshotOptions(environment):undefined}),authentication?membersSnapshots.status:undefined), library: libraryFromEnvironment(database,environment,persistentMetadataCache,sharedMediaAdmission), durableLibrary:durableLibraryFromEnvironment(database,environment,persistentMetadataCache,sharedMediaAdmission,logger?notice=>reportUpsertWait?.(notice):undefined,capPolicy), mediaDelivery, providerSourceAccess, providerOptions, musicArtwork, albumGridCovers, albumCollections:makeAlbumCollections(database,environment.MEDIA_VERIFIED_ALBUM_COLLECTIONS,discoveredCompilations), songDetailsReader, uploads: uploads?.uploads, uploadReview: uploads?.uploadReview, ...resumable, audiobookBrowse, editionCredits, audiobookMatchPreview, audiobookBookshelf, audiobookArtwork, audiobookReviews, offlineBooks, artworkPreview, requirePersonalProfile, bookFieldEditor, musicTitleEditor, oversizedReviewOperator, scanMaintenanceToken, scanAdmissionGate, ...podcasts });
  if(audiobookMatchPreview&&catalogPath&&catalogSha)app.addHook('onReady',async()=>{
    catalogLookup=await pinnedAudiobookCatalog(catalogPath,catalogSha);
  });
  if(logger) reportUpsertWait=notice=>app.log.warn(notice,'Durable scan media upsert did not return normally');
  if((sparseArtistPolicy||rankArtistCursor)&&stations&&registerSparseArtistObservation)registerSparseArtistObservation(()=>stations.readSparseArtistObservation());
  return app;
}

export function buildApp({ database, logger = false, authentication, library, durableLibrary, managedLibraryStatus, readCatalogRevisions, closeDatabase,closeScanCache,closeSnapshots,closeVerifiedConversion, mediaDelivery, providerSourceAccess, providerOptions, musicArtwork, managedArtwork, albumGridCovers, albumCollections, songDetailsReader, uploads, uploadReview, resumableUploadStatus, resumableUploadCreate, resumableChunkWriter, resumableUploadFinalizer, pendingReviewQueue,pendingReviewDecisions,approvedPublicationQueue,publicationRequestRoutes,audiobookUploadGroups,audiobookUploadGroupDecision, admin, stations, savedStations, stationFilters,podcastDirectory, podcasts, audiobookBrowse, editionCredits, audiobookMatchPreview, audiobookBookshelf, audiobookState, audiobookArtwork, audiobookReviews, offlineDevices, offlineOrigin, offlineManifestBuilder, offlineBooks, artworkPreview, oversizedReviewOperator, requirePersonalProfile = false,scanMaintenanceToken,scanAdmissionGate,bookFieldEditor,musicTitleEditor }: { database: DatabaseProbe; logger?: boolean; authentication?: AuthenticationOptions; library?: ScanJobs; durableLibrary?:DurableScanLifecycle; managedLibraryStatus?:ManagedLibraryStatusOptions; readCatalogRevisions?:()=>Promise<CatalogRevisions>; closeDatabase?:()=>Promise<void>;closeScanCache?:()=>Promise<void>;closeSnapshots?:()=>Promise<void>;closeVerifiedConversion?:()=>Promise<void>; mediaDelivery?: MediaDeliveryService; providerSourceAccess?:ReturnType<typeof createProviderSourceAccess>; providerOptions?:{configuration:ProviderConfiguration;origin:string;jobs?:ProviderJobs}; musicArtwork?: MusicArtworkService; albumGridCovers?:AlbumGridCoverRuntime; albumCollections?:AlbumCollections; songDetailsReader?:ReturnType<typeof makeTrackDetailsReader>; managedArtwork?:Pick<MusicArtworkService,'get'>&{coverHints?:TrackCoverHints}; uploads?: UploadService; uploadReview?: UploadReviewService; resumableUploadStatus?: Pick<ResumableSessionStore,'getMemberProgress'>; resumableUploadCreate?: Pick<ResumableSessionStore,'create'>; resumableChunkWriter?: Pick<ResumableChunkWriter,'write'>; resumableUploadFinalizer?: ResumableFinalizer; pendingReviewQueue?:PendingReviewQueue;approvedPublicationQueue?:Pick<PendingReviewQueue,'listApprovedPublications'>;publicationRequestRoutes?:PublicationRequestRoutes;pendingReviewDecisions?:PendingReviewDecisions;audiobookUploadGroups?:AudiobookUploadGroups;audiobookUploadGroupDecision?:AudiobookGroupDecision; admin?: AdminAccounts; stations?: StationService; savedStations?:SavedStations; stationFilters?:StationFilters;podcastDirectory?: PodcastDirectoryService; podcasts?: PodcastService; audiobookBrowse?: AudiobookBrowseRepository; editionCredits?:AudiobookEditionCredits; audiobookMatchPreview?:FindAudiobookMatchPreview; audiobookBookshelf?:AudiobookBookshelf; audiobookState?: AudiobookProgressRepository; audiobookArtwork?: AudiobookArtworkService; audiobookReviews?: AudiobookReviewService; offlineDevices?:OfflineDevices; offlineOrigin?:string; offlineManifestBuilder?:OfflineTrackManifestBuilder; offlineBooks?:OfflineBookRuntimeOptions; artworkPreview?:ArtworkPreviewRuntime; oversizedReviewOperator?:OversizedReviewOperatorOptions; requirePersonalProfile?:boolean;scanMaintenanceToken?:string;scanAdmissionGate?:ScanAdmissionGate;bookFieldEditor?:true;musicTitleEditor?:true }) {
  const app = Fastify({
    // Operational events stay structured. Requests, listening paths, tokens and
    // raw errors must never enter logs (including Fastify's error handler).
    logController: new LogController({ disableRequestLogging: true }),
    logger: logger ? { serializers: {
      req: () => ({}),
      res: () => ({}),
      err: () => ({ type: 'Error', message: 'Request failed', stack: '' }),
    } } : false,
  });
  // Fastify runs onClose hooks in reverse order. Register pool shutdown first
  // so later worker cleanup releases checked-out clients before pool.end().
  if(closeDatabase)app.addHook('onClose',async()=>{await closeDatabase();});
  if(closeScanCache)app.addHook('onClose',async()=>{await closeScanCache();});
  if(closeSnapshots)app.addHook('onClose',async()=>{await closeSnapshots();});
  if(closeVerifiedConversion)app.addHook('onClose',async()=>{await closeVerifiedConversion();});
  if(providerOptions){
    if(!authentication||!requirePersonalProfile||!providerOptions.configuration.status().enabled)throw Error('Metadata providers require authenticated personal profiles');
    app.addHook('onClose',async()=>{await providerOptions.configuration.close();});
  }
  const musicDatabase = 'connect' in database ? database as Pool : undefined;
  const metadata = musicDatabase ? new MetadataOverrides(musicDatabase) : undefined;
  if(bookFieldEditor!==undefined&&(bookFieldEditor!==true||!metadata||!authentication))
    throw Error('Audiobook field editor requires authenticated database operations');
  const bookFields = bookFieldEditor===true ? metadata : undefined;
  if(musicTitleEditor!==undefined&&(musicTitleEditor!==true||!musicDatabase||!authentication||!requirePersonalProfile))
    throw Error('Music title editor requires authenticated personal database operations');
  if(providerSourceAccess){
    if(!musicTitleEditor||!musicDatabase||!authentication||!requirePersonalProfile||!mediaDelivery)throw Error('Provider source access requires authenticated verified playback');
    app.decorate('providerSourceAccess',providerSourceAccess);
  }
  if(providerOptions?.jobs&&!providerSourceAccess)throw Error('Provider jobs require authenticated verified source access');
  const musicTitles=musicTitleEditor===true&&musicDatabase?{
    inspect:(actor:string,id:string)=>inspectAppliedTitleSelection(musicDatabase,actor,id),
    change:(actor:string,id:string,revision:string,command:Parameters<typeof changeAppliedTitleSelection>[4])=>changeAppliedTitleSelection(musicDatabase,actor,id,revision,command),
  }:undefined;
  if(audiobookBookshelf&&(!requirePersonalProfile||!authentication))throw Error('Audiobook bookshelf needs authenticated personal profiles');
  const albumCovers=authentication&&musicDatabase?albumGridCovers:undefined;
  if(songDetailsReader&&(!authentication||!requirePersonalProfile))
    throw Error('Song Details requires authenticated personal Members');
  const stationRuntime=stations??(musicDatabase?new StationService(musicDatabase):undefined);
  if(savedStations&&(!musicDatabase||!authentication||!requirePersonalProfile||!stationRuntime))
    throw Error('Saved stations require configured personal Members profiles');
  if(stationFilters&&(!musicDatabase||!authentication||!requirePersonalProfile||!savedStations||!stationRuntime))throw Error('Rule stations require saved stations and configured personal Members profiles');
  if(managedLibraryStatus&&(!authentication||!requirePersonalProfile||!musicDatabase||library||durableLibrary))throw Error('Managed library status requires authenticated read-only composition');
  registerAuthentication(app, authentication,bookFields?1:undefined,audiobookBookshelf?1:undefined,albumCovers?true:undefined,songDetailsReader?1:undefined,savedStations?savedStationsCapability:undefined,musicTitles?1:undefined,managedLibraryStatus?'managed-library-read-only':undefined);
  if(managedLibraryStatus&&musicDatabase)registerManagedLibraryStatus(app,musicDatabase,managedLibraryStatus);
  registerAudiobookBookshelfRoutes(app,audiobookBookshelf);
  if(offlineBooks){
    if(offlineBooks.database!==database||offlineDevices||offlineOrigin||offlineManifestBuilder)throw Error('Conflicting offline book configuration');
    const book=createOfflineBookRuntime(offlineBooks);
    if(book.prepared){app.addHook('onReady',async()=>{book.prepared?.kick();});app.addHook('onClose',async()=>{await book.prepared?.close();});}
    registerOfflineDeviceRoutes(app,book.devices,book.origin,undefined,{bookManifestBuilder:book.manifest,pilotProfileId:offlineBooks.pilotProfileId,prepared:book.prepared});
    registerOfflineRangeRoutes(app,book.ranges,book.devices,book.origin,{bookParts:true,trackParts:false,pilotProfileId:offlineBooks.pilotProfileId});
  }else registerOfflineDeviceRoutes(app, offlineDevices, offlineOrigin,offlineManifestBuilder);
  registerPodcastDirectoryRoutes(app, podcastDirectory);
  registerPodcastRoutes(app, podcasts, podcastDirectory);
  const scanMaintenance=scanAdmissionGate??new ScanAdmissionGate(scanMaintenanceToken);
  registerCatalogRevisionRoutes(app,readCatalogRevisions);
  registerLibraryRoutes(app, library, !!durableLibrary,scanMaintenance,durableLibrary,requirePersonalProfile);
  if(durableLibrary){registerDurableScanRoutes(app,durableLibrary,scanMaintenance);app.addHook('onClose',async()=>{await durableLibrary.close();});}
  registerMediaRoutes(app, mediaDelivery, musicArtwork,managedArtwork);
  if(albumCovers)registerDormantAlbumCoverRoute(app,albumCovers.read);
  registerUploadRoutes(app, uploads, uploadReview,requirePersonalProfile);
  if(resumableUploadStatus)registerResumableUploadStatus(app,resumableUploadStatus);
  if(resumableUploadCreate)registerResumableUploadCreate(app,resumableUploadCreate);
  if(resumableChunkWriter)registerResumableChunkWrite(app,resumableChunkWriter);
  if(resumableUploadFinalizer)registerResumableFinalize(app,resumableUploadFinalizer);
  registerPendingReviewRoutes(app,pendingReviewQueue,pendingReviewDecisions,approvedPublicationQueue);
  if(publicationRequestRoutes)registerPublicationRequestRoutes(app,publicationRequestRoutes);
  if(audiobookUploadGroups)registerAudiobookUploadGroups(app,audiobookUploadGroups);
  if(audiobookUploadGroupDecision)registerAudiobookGroupDecision(app,audiobookUploadGroupDecision);
  registerAdminRoutes(app, admin,requirePersonalProfile);
  registerProviderRoutes(app,providerOptions);
  registerCandidateQueueRoutes(app,musicDatabase?new MetadataCandidateQueue(musicDatabase):undefined,musicTitles!==undefined,musicDatabase);
  registerArtworkReviewRoutes(app,musicDatabase?new ArtworkReviewQueue(musicDatabase):undefined,artworkPreview?.routes.enabled===true);
  registerArtworkPreviewRoutes(app,artworkPreview?.routes);
  if(artworkPreview)app.addHook('onClose',async()=>{await artworkPreview.close();});
  registerSuggestionRoutes(app,musicDatabase?new SuggestionRepository(musicDatabase):undefined,admin);
  registerMetadataRoutes(app,metadata,bookFields,musicTitles,musicDatabase);
  const listening = musicDatabase ? new ListeningRepository(musicDatabase) : undefined;
  registerListeningRoutes(app, listening);
  if (listening) {
    let timer: ReturnType<typeof setInterval> | undefined;
    app.addHook('onReady', async () => {
      timer = setInterval(() => { void listening.pruneExpired().catch(() => {}); }, 60 * 60 * 1000);
      timer.unref();
    });
    app.addHook('onClose', async () => { if (timer) clearInterval(timer); });
  }
  registerAudiobookRoutes(app, audiobookBrowse, audiobookArtwork, requirePersonalProfile,
    ()=>durableLibrary?durableLibrary.isAudiobookIndexing():library?.isAudiobookIndexing()??false,!!(authentication&&requirePersonalProfile&&editionCredits),!!(authentication&&requirePersonalProfile&&editionCredits&&audiobookMatchPreview));
  registerAudiobookStateRoutes(app, audiobookState ?? (musicDatabase ? new AudiobookProgressRepository(musicDatabase) : undefined), requirePersonalProfile);
  registerAudiobookEditionCreditRoutes(app,authentication&&requirePersonalProfile?editionCredits:undefined);
  registerAudiobookMatchPreviewRoutes(app,authentication&&requirePersonalProfile&&editionCredits?audiobookMatchPreview:undefined);
  registerAudiobookReviewRoutes(app, audiobookReviews, requirePersonalProfile, authentication&&oversizedReviewOperator?oversizedReviewOffer(oversizedReviewOperator):undefined);
  if(authentication&&oversizedReviewOperator)registerOversizedReviewDraftRoutes(app,oversizedReviewOperator);
  registerPlaylistRoutes(app, musicDatabase ? new PlaylistRepository(musicDatabase) : undefined, requirePersonalProfile);
  registerMusicLibraryRoutes(app, musicDatabase ? new MediaRepository(musicDatabase) : undefined,managedArtwork?.coverHints,albumCovers?.hints,albumCollections);
  if(songDetailsReader)registerTrackDetailsRoute(app,songDetailsReader);
  registerStationRoutes(app, stationRuntime, requirePersonalProfile);
  registerStationFilterRoutes(app,stationFilters);
  if(savedStations&&stationRuntime)registerSavedStationRoutes(app,savedStations,stationRuntime);
  registerMoodRoutes(app, musicDatabase ? new MoodService(musicDatabase, musicDatabase) : undefined, requirePersonalProfile);

  app.get('/health/live', async () => ({ status: 'ok' }));
  app.get('/health/ready', async (_request, reply) => {
    try {
      await database.query('SELECT 1');
      return { status: 'ready', dependencies: { database: true } };
    } catch {
      reply.code(503);
      return { status: 'not_ready', dependencies: { database: false } };
    }
  });

  return app;
}
