import type { Duplex } from 'node:stream';
import { closeSync, fstatSync, lstatSync } from 'node:fs';
import { createConnection } from 'node:net';
import { posix } from 'node:path';
import { openBrokerDirectory, requireBrokerPlatform } from './broker-files.js';

export interface SupervisorSession { readonly signal: AbortSignal; close(): void }

/** Connect only to a root-owned control socket in a root-owned, non-writable
 * directory. This protects the channel path, not the host firewall: the
 * supervisor must separately verify the broker/container identity and guards.
 * The production launcher remains blocked until that supervisor exists. */
export async function connectTrustedSupervisor(path: string, group: number, signal?: AbortSignal): Promise<SupervisorSession> {
  let directory: number | undefined;
  try {
    if (!path.startsWith('/') || posix.normalize(path) !== path || posix.basename(path) !== 'supervisor.sock' || Buffer.byteLength(path) > 100 || !Number.isSafeInteger(group) || group < 1) throw Error();
    requireBrokerPlatform();
    if (![process.getgid!(), ...process.getgroups!()].includes(group)) throw Error();
    directory = openBrokerDirectory(posix.dirname(path), 0);
    const parent = fstatSync(directory);
    if (parent.uid !== 0 || parent.gid !== group || (parent.mode & 0o7777) !== 0o750) throw Error();
    const pinnedPath = `/proc/self/fd/${directory}/supervisor.sock`;
    const socket = lstatSync(pinnedPath);
    if (!socket.isSocket() || socket.uid !== 0 || socket.gid !== group || (socket.mode & 0o7777) !== 0o660) throw Error();
    return await waitForSupervisor(createConnection({ path: pinnedPath }), signal);
  } catch { throw new Error('SUPERVISOR_UNAVAILABLE'); }
  finally { if (directory !== undefined) closeSync(directory); }
}

/**
 * Parse a supervisor lifetime channel that has already been authenticated.
 * This helper does not authenticate a socket, install a firewall, or authorize
 * production launch. A root-owned, identity-checked socket opener and a real
 * host supervisor are required before the launcher can use it.
 */
export function waitForSupervisor(stream: Duplex, signal?: AbortSignal, timeoutMs = 5_000): Promise<SupervisorSession> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5_000) {
    stream.destroy();
    return Promise.reject(new Error('SUPERVISOR_UNAVAILABLE'));
  }
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const expected = Buffer.from('READY\n');
    let received = Buffer.alloc(0);
    let state: 'pending' | 'ready' | 'closed' = 'pending';
    const timer = setTimeout(close, timeoutMs);

    function close() {
      if (state === 'closed') return;
      const pending = state === 'pending';
      state = 'closed'; clearTimeout(timer);
      signal?.removeEventListener('abort', close);
      stream.removeListener('data', onData);
      stream.removeListener('end', close);
      controller.abort();
      if (pending) reject(new Error('SUPERVISOR_UNAVAILABLE'));
      stream.destroy();
    }
    function onData(chunk: Buffer | string) {
      if (state !== 'pending') { close(); return; }
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (received.length + bytes.length > expected.length) { close(); return; }
      received = Buffer.concat([received, bytes]);
      if (!expected.subarray(0, received.length).equals(received)) { close(); return; }
      if (received.length === expected.length) {
        state = 'ready'; clearTimeout(timer);
        resolve(Object.freeze({ signal: controller.signal, close }));
      }
    }
    function onClose() { close(); stream.removeListener('error', close); }
    stream.on('data', onData);
    stream.once('end', close);
    stream.once('close', onClose);
    stream.on('error', close);
    signal?.addEventListener('abort', close, { once: true });
    if (signal?.aborted || stream.destroyed || !stream.readable) close();
  });
}
