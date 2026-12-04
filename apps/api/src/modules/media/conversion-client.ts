import { InvalidLegacyConversionCache } from './conversion-cache.js';
import { request as httpRequest } from 'node:http';
import type { Readable } from 'node:stream';

const keyPattern = /^[a-f0-9]{64}$/;
// Must fit the legacy worker's existing 64 MiB private input tmpfs.
const maxSeekableM4bBytes = 48 * 1024 ** 2;

type SeekableInput = { kind: 'm4b'; size: number };

export interface ConversionClient { convert(contentHash: string, source: Readable, input?: SeekableInput, signal?: AbortSignal): Promise<void> }

/** Talks to the isolated FFmpeg container over a shared Unix socket. No TCP
 * listener or user-selected worker URL is accepted by this client.
 */
export class UnixSocketConversionClient implements ConversionClient {
  constructor(private readonly options: { socketPath: string; timeoutMs?: number }) {
    if (!options.socketPath.startsWith('/')) throw new Error('Worker socket must be an absolute Unix path');
  }
  async convert(contentHash: string, source: Readable, input?: SeekableInput, signal?: AbortSignal): Promise<void> {
    if (!keyPattern.test(contentHash)) throw new Error('Invalid conversion key');
    if (signal?.aborted) { source.destroy(); throw new Error('Conversion request cancelled'); }
    const seekable = input && Number.isSafeInteger(input.size) && input.size > 0 && input.size <= maxSeekableM4bBytes ? input : undefined;
    try { await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onSourceError = () => request.destroy(new Error('Media source read failed'));
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        source.off('error', onSourceError); source.unpipe(request); request.destroy();
        error ? reject(error) : resolve();
      };
      const request = httpRequest({ socketPath: this.options.socketPath, method: 'POST', path: `/v1/convert/${contentHash}`, signal, headers: { 'content-type': 'application/octet-stream', connection: 'close', ...(seekable ? { 'x-ezra-conversion-input': seekable.kind, 'content-length': String(seekable.size) } : {}) } }, response => {
        let bytes = 0;
        response.on('data', chunk => { bytes += Buffer.byteLength(chunk); if (bytes > 4096) response.destroy(new Error('Invalid conversion worker response')); });
        response.on('end', () => response.statusCode === 200 || response.statusCode === 201 ? finish() : finish(response.statusCode === 409 ? new InvalidLegacyConversionCache() : new Error('Conversion worker unavailable')));
        response.on('error', () => finish(new Error('Conversion worker unavailable')));
      });
      request.setTimeout(this.options.timeoutMs ?? 30 * 60_000, () => request.destroy(new Error('Conversion worker deadline reached')));
      request.on('error', () => finish(new Error('Conversion worker unavailable')));
      source.on('error', onSourceError);
      source.pipe(request);
    }); } finally { source.destroy(); }
  }
}
