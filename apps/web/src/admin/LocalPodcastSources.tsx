import { useEffect, useRef, useState } from 'react';
import {
  canAdminOperation,
  fenceAdminRequest,
  type Principal,
} from '../app/local-account-api';

type Show = {
  id: string;
  title: string;
  enabled: boolean;
  removed: boolean;
  description: string;
};
type Episode = {
  id?: string;
  title: string;
  description?: string;
  publishedAt?: string;
  durationSeconds?: number;
  enclosureMatches?: boolean;
  guidMatches?: boolean;
};
type Review = {
  id: string;
  show_id: string | null;
  incoming: Episode | null;
  candidates: Episode[];
};
type Action = { path: string; data: object; title: string; detail: string };
async function request<T>(
  path: string,
  signal: AbortSignal,
  body?: object,
): Promise<T> {
  const method = body ? 'PUT' : 'GET',
    headers = new Headers();
  fenceAdminRequest(headers, method);
  if (body) headers.set('Content-Type', 'application/json');
  const result = await fetch(path, {
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal,
    method,
    headers,
    body: body && JSON.stringify(body),
  });
  if (!result.ok)
    throw Error('The podcast service could not confirm this request.');
  return result.json();
}
function Evidence({ episode }: { episode: Episode }) {
  return (
    <dl>
      <dt>Title</dt>
      <dd>{episode.title}</dd>
      <dt>Description</dt>
      <dd>{episode.description || 'Unreported'}</dd>
      <dt>Published</dt>
      <dd>{episode.publishedAt || 'Unreported'}</dd>
      <dt>Duration</dt>
      <dd>
        {episode.durationSeconds != null
          ? episode.durationSeconds + ' seconds'
          : 'Unreported'}
      </dd>
    </dl>
  );
}
export function LocalPodcastSources({ user }: { user: Principal }) {
  const [shows, setShows] = useState<Show[] | null>(null),
    [reviews, setReviews] = useState<Review[] | null>(null);
  const [errors, setErrors] = useState({ shows: '', reviews: '' }),
    [refresh, setRefresh] = useState(0);
  const [tab, setTab] = useState<'shows' | 'reviews'>('shows'),
    [detail, setDetail] = useState<string | null>(null);
  const [action, setAction] = useState<Action | null>(null),
    [message, setMessage] = useState(''),
    [busy, setBusy] = useState(false);
  const life = useRef<AbortController | null>(null),
    detailHeading = useRef<HTMLHeadingElement>(null),
    opener = useRef<HTMLButtonElement | null>(null);
  const can = (op: string) => canAdminOperation(user, 'podcasts.' + op);
  useEffect(() => {
    const ctl = new AbortController();
    life.current = ctl;
    setErrors({ shows: '', reviews: '' });
    setShows(null);
    setReviews(null);
    request<Show[]>('/api/podcasts/shows', ctl.signal)
      .then((v) => {
        if (!ctl.signal.aborted) setShows(v);
      })
      .catch(() => {
        if (!ctl.signal.aborted)
          setErrors((e) => ({ ...e, shows: 'Shows could not be loaded.' }));
      });
    request<Review[]>('/api/podcasts/identity-reviews', ctl.signal)
      .then((v) => {
        if (!ctl.signal.aborted) setReviews(v);
      })
      .catch(() => {
        if (!ctl.signal.aborted)
          setErrors((e) => ({
            ...e,
            reviews: 'Identity reviews could not be loaded.',
          }));
      });
    return () => ctl.abort();
  }, [refresh]);
  useEffect(() => {
    if (detail) detailHeading.current?.focus();
  }, [detail]);
  function closeDetail() {
    const target = opener.current?.id;
    setDetail(null);
    setAction(null);
    requestAnimationFrame(() => {
      if (target) document.getElementById(target)?.focus();
    });
  }
  async function commit() {
    const ctl = life.current;
    if (!ctl || !action || busy) return;
    setBusy(true);
    try {
      await request(action.path, ctl.signal, action.data);
      if (!ctl.signal.aborted)
        setMessage(
          'Decision saved. Reviewing the current source and episode states.',
        );
    } catch {
      if (!ctl.signal.aborted)
        setMessage(
          'Outcome unconfirmed. Check the current source and episode states before trying again.',
        );
    } finally {
      if (!ctl.signal.aborted) {
        setBusy(false);
        setAction(null);
        setRefresh((v) => v + 1);
      }
    }
  }
  const show = shows?.find((s) => s.id === detail),
    review = reviews?.find((r) => r.id === detail);
  const list = tab === 'shows' ? shows : reviews;
  return (
    <section>
      <h2>Podcast sources</h2>
      <p>Manage shared shows and resolve episodes a publisher has reissued.</p>
      <nav aria-label="Podcast workspaces">
        {(['shows', 'reviews'] as const).map((v) => (
          <button
            key={v}
            aria-pressed={tab === v}
            disabled={busy}
            onClick={() => {
              setTab(v);
              setDetail(null);
              setAction(null);
              setMessage('');
            }}
          >
            {v === 'shows' ? 'Shows' : 'Episode identity review'}
          </button>
        ))}
      </nav>
      {message && <p role="status">{message}</p>}
      {errors[tab] ? (
        <p role="alert">
          {errors[tab]}{' '}
          <button onClick={() => setRefresh((v) => v + 1)}>Try again</button>
        </p>
      ) : !list ? (
        <p role="status">Loading…</p>
      ) : detail ? (
        <article>
          <button disabled={busy} onClick={closeDetail}>
            Back to {tab === 'shows' ? 'shows' : 'episode reviews'}
          </button>
          <h3 ref={detailHeading} tabIndex={-1}>
            {show?.title ||
              review?.incoming?.title ||
              'Episode identity review'}
          </h3>
          {show ? (
            <>
              <p>{show.description}</p>
              <p>
                <strong>
                  {show.removed
                    ? 'Removed'
                    : show.enabled
                      ? 'Enabled'
                      : 'Disabled'}
                </strong>{' '}
                · Show {show.id}
              </p>
              {can('source') && !show.removed && (
                <button
                  disabled={busy}
                  onClick={() =>
                    setAction({
                      path: '/api/podcasts/shows/' + show.id + '/source',
                      data: { enabled: !show.enabled },
                      title: show.enabled ? 'Disable source' : 'Enable source',
                      detail:
                        'This changes future refreshes and new playback starts. Current publisher links may continue playing. Listening history is preserved.',
                    })
                  }
                >
                  {show.enabled ? 'Disable source' : 'Enable source'}
                </button>
              )}
              {can('remove') && (
                <button
                  disabled={busy}
                  onClick={() =>
                    setAction({
                      path: '/api/podcasts/shows/' + show.id + '/removal',
                      data: { removed: !show.removed },
                      title: show.removed ? 'Restore show' : 'Remove show',
                      detail: show.removed
                        ? 'Restoring retains its previous enabled state.'
                        : 'Removing hides the show and blocks future refresh and playback starts. Follows and progress remain.',
                    })
                  }
                >
                  {show.removed ? 'Restore show' : 'Remove show'}
                </button>
              )}
            </>
          ) : review ? (
            <>
              <h4>Incoming episode</h4>
              {review.incoming && <Evidence episode={review.incoming} />}
              {review.show_id && review.incoming ? (
                <>
                  {can('resolve') && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        setAction({
                          path: '/api/podcasts/identity-reviews/' + review.id,
                          data: { choice: 'new' },
                          title: 'Keep as separate episode',
                          detail:
                            'This creates a separate episode for the reviewed feed snapshot. Existing listening history is retained.',
                        })
                      }
                    >
                      Keep as separate episode
                    </button>
                  )}
                  <h4>Possible matches</h4>
                  {review.candidates.map((candidate) => (
                    <div className="catalog-comparison" key={candidate.id}>
                      <Evidence episode={candidate} />
                      <p>
                        {candidate.enclosureMatches
                          ? 'Same enclosure'
                          : 'Different enclosure'}{' '}
                        ·{' '}
                        {candidate.guidMatches
                          ? 'Same publisher ID'
                          : 'Different publisher ID'}
                      </p>
                      <p>Episode {candidate.id}</p>
                      {can('resolve') && candidate.id && (
                        <button
                          disabled={busy}
                          onClick={() =>
                            setAction({
                              path:
                                '/api/podcasts/identity-reviews/' + review.id,
                              data: { choice: candidate.id },
                              title: 'Match existing episode',
                              detail:
                                candidate.title +
                                ' · ' +
                                candidate.id +
                                '. On the next refresh, this feed snapshot uses the existing episode and its history.',
                            })
                          }
                        >
                          Match {candidate.title}
                        </button>
                      )}
                    </div>
                  ))}
                </>
              ) : (
                <p>This feed conflict requires operator investigation.</p>
              )}
            </>
          ) : (
            <p>This item is no longer in the current list.</p>
          )}
          {action && (
            <fieldset>
              <legend>{action.title}?</legend>
              <p>
                {show?.title ?? review?.incoming?.title} · {detail}
              </p>
              <p>{action.detail}</p>
              <button disabled={busy} onClick={() => void commit()}>
                Confirm {action.title.toLowerCase()}
              </button>{' '}
              <button disabled={busy} onClick={() => setAction(null)}>
                Cancel
              </button>
            </fieldset>
          )}
        </article>
      ) : !list.length ? (
        <p>
          {tab === 'shows'
            ? 'No shared podcast shows.'
            : 'No pending episode reviews.'}
        </p>
      ) : (
        <ul className="catalog-cards">
          {list.map((item) => (
            <li key={item.id}>
              <h3>
                {'title' in item
                  ? item.title
                  : item.incoming?.title || 'Feed identity conflict'}
              </h3>
              <p>
                {'title' in item
                  ? item.removed
                    ? 'Removed'
                    : item.enabled
                      ? 'Enabled'
                      : 'Disabled'
                  : item.candidates.length + ' possible matches'}
              </p>
              <button
                id={'podcast-' + item.id}
                onClick={(e) => {
                  opener.current = e.currentTarget;
                  setDetail(item.id);
                }}
              >
                {tab === 'shows' ? 'Manage source' : 'Compare episodes'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
