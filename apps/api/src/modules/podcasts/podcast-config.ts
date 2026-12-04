import type { Pool } from 'pg';
import { PodcastBrokerClient } from './podcast-broker.js';
import { PodcastRepository } from './podcast-repository.js';
import { PodcastService } from './podcast-catalog.js';
import { PodcastDirectoryService } from './directory-service.js';
import { FeedFetcher } from './feed-fetcher.js';
import { canonicalFeedUrl } from './feed-identity.js';
import { assertBrokerSocket, brokerId, readBrokerSecret } from './broker-files.js';
import { IndexSocketClient } from './index-socket.js';
import { podcastsWithIndex } from './index-only.js';

/** All network capabilities come from this Unix IPC client. No direct fallback. */
export function podcastsWithBroker(repository: PodcastRepository, broker: PodcastBrokerClient) {
  const podcasts = new PodcastService(repository, broker.feed, broker.policy, broker.audio, broker.image);
  const podcastDirectory = new PodcastDirectoryService(broker, {
    async fetchParsed(input, options) {
      const original = canonicalFeedUrl(input);
      await repository.assertSaveEnabled(original);
      const preview = new FeedFetcher(broker.policy, async (target, signal, headers) => {
        await repository.assertSaveEnabled(original);
        await repository.assertSaveEnabled(canonicalFeedUrl(target.url.href));
        return broker.feed(target, signal, headers);
      });
      return preview.fetchParsed(original, options);
    },
  });
  return { podcasts, podcastDirectory };
}
/** Opt-in client wiring only; this neither launches nor qualifies a broker.
 * Invalid configuration keeps routes in their existing typed unavailable state. */
export function podcastsFromEnvironment(database: Pool, environment: NodeJS.ProcessEnv) {
  if (environment.PODCASTS_ENABLED !== 'true') return undefined;
  try {
    const owner = brokerId(environment.PODCAST_BROKER_UID);
    const group = brokerId(environment.PODCAST_BROKER_GID);
    const socket = environment.PODCAST_BROKER_SOCKET;
    const secret = environment.PODCAST_IPC_CAPABILITY_FILE;
    if (!socket || !secret) return undefined;
    assertBrokerSocket(socket, owner, group);
    const token = readBrokerSecret(secret, group);
    if (token.length < 32) return undefined;
    if (environment.PODCAST_INDEX_ONLY === 'true') return podcastsWithIndex(new PodcastRepository(database), new IndexSocketClient(socket, token));
    return podcastsWithBroker(new PodcastRepository(database), new PodcastBrokerClient(socket, token));
  } catch { return undefined; }
}
