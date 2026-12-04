import type { Principal } from '../app/local-account-api';
import { LocalPodcastSources } from './LocalPodcastSources';
import { SuggestionCatalogView } from './SuggestionCatalog';
import { MetadataReviewView } from './MetadataReview';
import { ArtworkReviewView } from './ArtworkReviewQueue';
import './catalog-admin.css';

export default function CatalogAdminSection({
  user,
  section,
}: {
  user: Principal;
  section: string;
}) {
  const props = { user, profile: user.profileId };
  return (
    <div
      className={'owner-catalog owner-' + section}
      key={
        user.contextTag +
        '.' +
        user.contextRevision +
        '.' +
        section +
        '.' +
        [...(user.adminOperations ?? [])].sort().join(',')
      }
    >
      {section === 'podcasts' && <LocalPodcastSources user={user} />}
      {section === 'suggestions' && <SuggestionCatalogView {...props} />}
      {section === 'metadata' && <MetadataReviewView {...props} />}
      {section === 'artwork' && <ArtworkReviewView {...props} />}
    </div>
  );
}
