import { createHash } from 'node:crypto';
import { read } from 'node:fs';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { parentPort, workerData } from 'node:worker_threads';
import { parseStream } from 'music-metadata';
import sharp from 'sharp';

const readAt = promisify(read);
const maxRead = 32 * 1024 * 1024;
const maxImage = 10 * 1024 * 1024;
const stream = Readable.from((async function* () {
  for (let offset = 0; offset < workerData.size;) {
    if (offset >= maxRead) throw new Error('Metadata read limit');
    const buffer = Buffer.alloc(Math.min(64 * 1024, workerData.size - offset, maxRead - offset));
    const { bytesRead } = await readAt(workerData.fd, buffer, 0, buffer.length, offset);
    if (!bytesRead) throw new Error('Source changed');
    offset += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
})(), { objectMode: false, highWaterMark: 64 * 1024 });

try {
  if (workerData.size > maxRead) throw new Error('Source exceeds artwork verification limit');
  const sourceHash = createHash('sha256');
  for (let offset = 0; offset < workerData.size;) {
    const buffer = Buffer.alloc(Math.min(64 * 1024, workerData.size - offset));
    const { bytesRead } = await readAt(workerData.fd, buffer, 0, buffer.length, offset);
    if (!bytesRead) throw new Error('Source changed');
    sourceHash.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
  }
  if (sourceHash.digest('hex') !== workerData.expectedContentHash) throw new Error('Source changed');
  const tags = await parseStream(stream, { size: workerData.size }, { maxMemoryAllocation: 16 * 1024 * 1024, maxMetadataEntries: 10000 });
  const image = tags.common.picture?.slice(0, 8).find(p =>
    ['image/jpeg', 'image/png', 'image/webp'].includes(p.format) && p.data.byteLength <= maxImage &&
    createHash('sha256').update(p.data).digest('hex') === workerData.expectedHash);
  if (!image) throw new Error('No matching artwork');
  const decoder = sharp(image.data, { limitInputPixels: 2048 * 2048, failOn: 'warning', animated: false });
  const info = await decoder.metadata();
  if (!['jpeg', 'png', 'webp'].includes(info.format) || !info.width || !info.height || info.width > 2048 || info.height > 2048 || (info.pages ?? 1) !== 1) throw new Error('Invalid artwork');
  const output = await decoder.png().toBuffer();
  if (!output.length || output.length > maxImage) throw new Error('Artwork output limit');
  parentPort.postMessage({ bytes: output });
} catch {
  parentPort.postMessage({ error: 'unavailable' });
} finally {
  stream.destroy();
}
