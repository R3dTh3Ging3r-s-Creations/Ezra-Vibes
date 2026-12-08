import { useState } from 'react';
import { canAdminOperation, type Principal } from '../app/local-account-api';
import ScanLibrary from './ScanLibrary';
import { ManagedLibraryStatus } from './ManagedLibraryStatus';
import { ProfileAudiobookReviewQueue } from './AudiobookReviewQueue';
import { ProfileUploadReviewQueue } from './UploadReviewQueue';
import { ProfilePendingUploads } from './PendingUploads';
import { PendingBooks } from './PendingBooks';
import { ApprovedPublicationQueue } from './ApprovedPublicationQueue';
import {
  PublicationRequestControls,
  usePublicationRequests,
} from './PublicationRequestControls';
import './library-workflows.css';
function PublicationLookup({ user }: { user: Principal }) {
  const controls = usePublicationRequests(user.profileId, false, true);
  return (
    <PublicationRequestControls
      controls={controls}
      onCancel={controls.cancel}
    />
  );
}

const stages = {
  files: 'Individual files',
  groups: 'Whole audiobooks',
  approved: 'Approved for publication',
} as const;
function Resumable({ user }: { user: Principal }) {
  const choices = Object.keys(stages) as (keyof typeof stages)[];
  const supported = (id: keyof typeof stages) =>
    canAdminOperation(user, 'resumable.' + id + '.read');
  const [stage, setStage] = useState<keyof typeof stages>(
    () =>
      choices.find(supported) ??
      (canAdminOperation(user, 'publication.lookup') ? 'approved' : 'files'),
  );
  const available = supported(stage);
  return (
    <section>
      <h2>Resumable uploads</h2>
      <p>
        Review staged submissions and follow approved items through publication.
      </p>
      <nav aria-label="Review stages" className="library-stages">
        {(Object.keys(stages) as (keyof typeof stages)[]).map((id) => (
          <button
            key={id}
            aria-pressed={stage === id}
            onClick={() => setStage(id)}
          >
            {stages[id]}
          </button>
        ))}
      </nav>
      {!available ? (
        <>
          <p>
            The {stages[stage].toLowerCase()} queue is unavailable on this
            server.
          </p>
          {stage === 'approved' &&
            canAdminOperation(user, 'publication.lookup') && (
              <PublicationLookup user={user} />
            )}
        </>
      ) : stage === 'files' ? (
        <ProfilePendingUploads profile={user.profileId} user={user} />
      ) : stage === 'groups' ? (
        <PendingBooks profile={user.profileId} user={user} />
      ) : (
        <ApprovedPublicationQueue profile={user.profileId} user={user} />
      )}
    </section>
  );
}
function SavedHistory({ user }: { user: Principal }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Earlier operator scans</summary>
    {open && <ManagedLibraryStatus profileId={user.profileId} supported local />}
  </details>;
}

export default function LibraryAdminSection({
  user,
  section,
}: {
  user: Principal;
  section: string;
}) {
  return (
    <div
      className="vibes-library"
      key={[
        section,
        user.profileId,
        user.contextTag,
        user.contextRevision,
        user.adminOperations?.join(','),
      ].join(':')}
    >
      {section === 'upload-review' ? (
        <ProfileUploadReviewQueue profileId={user.profileId} user={user} />
      ) : section === 'resumable-uploads' ? (
        <Resumable user={user} />
      ) : section === 'audiobook-reviews' ? (
        <ProfileAudiobookReviewQueue profileId={user.profileId} user={user} />
      ) : canAdminOperation(user, 'library.scan') ? (
        <>
          <ScanLibrary user={user} />
          {canAdminOperation(user, 'library.history') && <SavedHistory user={user} />}
        </>
      ) : (
        <ManagedLibraryStatus profileId={user.profileId} supported local />
      )}
    </div>
  );
}
