import { closeSync, lstatSync, chmodSync, chownSync } from 'node:fs';
import { createPodcastBroker } from './podcast-broker.js';
import { BrokerConfigurationError, brokerId, openSocketDirectory, readBrokerSecret, requireBrokerPlatform } from './broker-files.js';

export function assertSocketVacant(directoryFd: number) {
  try { lstatSync(`/proc/self/fd/${directoryFd}/broker.sock`); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw new BrokerConfigurationError(); }
  // Never probe-and-unlink: even an apparently stale socket may have an owner.
  throw new BrokerConfigurationError();
}

/** Deliberately no CLI, package script, environment bypass or manifest proof.
 * Replace this blocker only after the host supervisor and stop-before-rule-removal
 * lifecycle have been implemented, reviewed and qualified on the actual host. */
function requireHostEnforcement(): void {
  throw new Error('PODCAST_HOST_ENFORCEMENT_NOT_INTEGRATED');
}

/** Inactive launcher preparation. It cannot start in this revision. The code
 * below the enforcement boundary is reviewable Unix-only startup machinery. */
export async function launchPodcastBroker(environment: NodeJS.ProcessEnv = process.env) {
  requireBrokerPlatform();
  requireHostEnforcement();
  const owner = brokerId(environment.PODCAST_BROKER_UID);
  const group = brokerId(environment.PODCAST_BROKER_GID);
  if (process.getuid!() !== owner || ![process.getgid!(), ...process.getgroups!()].includes(group)) throw new BrokerConfigurationError();
  const path = environment.PODCAST_BROKER_SOCKET;
  const capability = environment.PODCAST_IPC_CAPABILITY_FILE;
  if (!path || !capability) throw new BrokerConfigurationError();
  const token = readBrokerSecret(capability, group);
  if (token.length < 32) throw new BrokerConfigurationError();
  const keyFile = environment.PODCAST_INDEX_KEY_FILE;
  const secretFile = environment.PODCAST_INDEX_SECRET_FILE;
  if (Boolean(keyFile) !== Boolean(secretFile)) throw new BrokerConfigurationError();
  const credentials = keyFile && secretFile ? { key: readBrokerSecret(keyFile, group), secret: readBrokerSecret(secretFile, group) } : undefined;
  const directory = openSocketDirectory(path, owner, group);
  let server: ReturnType<typeof createPodcastBroker> | undefined;
  try {
    assertSocketVacant(directory);
    const dnsServers = environment.PODCAST_DNS_SERVERS?.split(',').map(value => value.trim());
    server = createPodcastBroker({ token, credentials, dnsServers });
    const socket = `/proc/self/fd/${directory}/broker.sock`;
    // Startup only, before any concurrent application work: umask is process-wide.
    // Initially owner-only; grant the dedicated API group only after ownership set.
    const oldMask = process.umask(0o177);
    try {
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(socket, () => { server!.removeListener('error', reject); resolve(); });
      });
    } finally { process.umask(oldMask); }
    chownSync(socket, owner, group);
    chmodSync(socket, 0o660);
    server.once('close', () => closeSync(directory));
    return server;
  } catch {
    if (server?.listening) await new Promise<void>(resolve => server!.close(() => resolve()));
    closeSync(directory);
    throw new BrokerConfigurationError();
  }
}
