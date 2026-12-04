import { DiscoveryPage } from '../podcasts/DiscoveryPage';
import { ShowPage } from '../podcasts/ShowPage';
import { PodcastSourcesQueue } from '../admin/PodcastSourcesQueue';
import { PodcastsComingLater } from '../podcasts/ComingLater';
import { podcastsEnabled } from '../podcasts/feature';
import { LibraryPage } from '../music/LibraryPage';
import { PlaylistPage } from '../music/PlaylistPage';
import { StationPage } from '../music/StationPage';
import { Navigate, Route, Routes } from 'react-router-dom';
import { OfflineBookRoute } from '../offline/OfflineBookRoute';
import { DownloadsRoute } from '../offline/DownloadsRoute';
import { MemberRoute, UploadMemberRoute } from './MemberRoute';
import { AdminRoute } from './AdminRoute';
import { AdminLayout } from '../admin/AdminLayout';
import { UploadReviewQueue } from '../admin/UploadReviewQueue';
import { LibraryStatus } from '../admin/LibraryStatus';
import {OperatorStatusPage} from '../admin/OperatorStatus';
import { AccountAccess } from '../admin/AccountAccess';
import { AudiobookReviewQueue } from '../admin/AudiobookReviewQueue';
import { usePlayback } from '../music/PlaybackProvider';
import { AudiobookLibrary } from '../audiobooks/AudiobookLibrary';
import { RetainedBookPlayer } from './RetainedBookPlayer';
import { ListeningHistoryPage } from '../listening/ListeningHistoryPage';
import { SuggestionDiscoveryPage } from '../discovery/SuggestionDiscoveryPage';
import { SuggestionCatalog } from '../admin/SuggestionCatalog';
import { MetadataReview } from '../admin/MetadataReview';
import { ArtworkReviewQueue } from '../admin/ArtworkReviewQueue';
import { PendingUploads } from '../admin/PendingUploads';
import { MemberUploadPage } from '../uploads/MemberUploadPage';
import { memberUploadsEnabled } from '../uploads/member-upload-feature';

function MusicLibraryPage() { const { playTrack } = usePlayback(); return <LibraryPage onPlayTrack={playTrack} />; }

export function AppRoutes() {
  return (<>
    <Routes>
      <Route path="/" element={<Navigate to="/music" replace />} />
      <Route path="/music" element={<MemberRoute><MusicLibraryPage /></MemberRoute>} />
      <Route path="/music/history" element={<MemberRoute><ListeningHistoryPage /></MemberRoute>} />
      <Route path="/music/discovery" element={<SuggestionDiscoveryPage />} />
      <Route path="/music/stations" element={<MemberRoute><StationPage /></MemberRoute>} />
      <Route path="/music/playlists/:id" element={<MemberRoute><PlaylistPage /></MemberRoute>} />
      <Route path="/music/stations/:id" element={<MemberRoute><StationPage /></MemberRoute>} />
      <Route path="/podcasts" element={<MemberRoute>{podcastsEnabled?<DiscoveryPage />:<PodcastsComingLater />}</MemberRoute>} />
      <Route path="/podcasts/shows/:id" element={<MemberRoute>{podcastsEnabled?<ShowPage />:<PodcastsComingLater />}</MemberRoute>} />
      <Route path="/audiobooks" element={<MemberRoute><AudiobookLibrary /></MemberRoute>} />
      <Route path="/audiobooks/downloads" element={<MemberRoute><DownloadsRoute /></MemberRoute>} />
      <Route path="/audiobooks/:id/offline" element={<MemberRoute><OfflineBookRoute /></MemberRoute>} />
      <Route path="/audiobooks/:id" element={<MemberRoute><></></MemberRoute>} />
      {memberUploadsEnabled && <Route path="/uploads" element={<UploadMemberRoute><MemberUploadPage /></UploadMemberRoute>} />}
      <Route path="/admin" element={<AdminRoute><AdminLayout /></AdminRoute>}>
        <Route index element={<UploadReviewQueue />} />
        <Route path="library" element={<LibraryStatus />} />
        <Route path="service-status" element={<OperatorStatusPage />} />
        <Route path="podcasts" element={podcastsEnabled?<PodcastSourcesQueue />:<PodcastsComingLater />} />
        <Route path="accounts" element={<AccountAccess />} />
        <Route path="audiobook-reviews" element={<AudiobookReviewQueue />} />
        <Route path="suggestions" element={<SuggestionCatalog />} />
        <Route path="metadata" element={<MetadataReview />} />
        <Route path="artwork" element={<ArtworkReviewQueue />} />
        <Route path="resumable-uploads" element={<PendingUploads />} />
      </Route>
      <Route path="*" element={<section><h1>Page not found</h1><p>Choose a section from the navigation.</p></section>} />
    </Routes>
    <RetainedBookPlayer />
    </>
  );
}
