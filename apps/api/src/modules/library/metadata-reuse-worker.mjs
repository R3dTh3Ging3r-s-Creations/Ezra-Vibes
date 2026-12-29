import { createHash } from 'node:crypto';
import { read } from 'node:fs';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { promisify } from 'node:util';
import { parentPort, workerData } from 'node:worker_threads';
import { CouldNotDetermineFileTypeError, UnsupportedFileTypeError, UnexpectedFileContentError, FieldDecodingError, parseStream, TrackType } from 'music-metadata';

const readChunk = promisify(read);
// PostgreSQL text and jsonb reject U+0000, including inside imported tags.
const clean = value => value.replace(/\0/g, ' ');
const text = value => value ? clean(value).trim().slice(0, 1024) || undefined : undefined;
const maxMetadataEntries = 60_000;

// Some MP3s have non-frame bytes after their ID3 tag, beyond the parser's
// short sniffing window. Only hint MPEG when two consecutive Layer III frame
// headers agree on version and sample rate; never trust the filename.
async function audioHint(fd, size) {
  if (size < 10) return undefined;
  const readBounded = async (buffer, position) => {
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await readChunk(fd, buffer, offset, buffer.length - offset, position + offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return offset;
  };
  const header = Buffer.alloc(10);
  if (await readBounded(header, 0) !== 10) return undefined;
  const tagged = header.toString('latin1', 0, 3) === 'ID3';
  let start = 0;
  if (tagged) {
    if (header[3] < 2 || header[3] > 4 || [...header.subarray(6, 10)].some(byte => byte >= 128)) return undefined;
    const tagSize = header.subarray(6, 10).reduce((value, byte) => value * 128 + byte, 0);
    if (tagSize > 16 * 1024 * 1024) return undefined;
    start = 10 + tagSize + (header[3] === 4 && (header[5] & 0x10) ? 10 : 0);
    if (start >= size) return undefined;
  } else if (header[0] !== 0 && header[0] !== 0xff) return undefined;
  const bytes = Buffer.alloc(Math.min(size - start, (tagged ? 16 * 1024 : 2048) + 2048));
  const actual = await readBounded(bytes, start);
  // An ID3 prefix can hide a FLAC stream. Its mandatory 34-byte STREAMINFO
  // block takes precedence over coincidental MPEG sync words in the payload.
  if (bytes.toString('latin1', 0, 4) === 'fLaC') {
    return actual >= 42 && (bytes[4] & 0x7f) === 0 && bytes.readUIntBE(5, 3) === 34
      ? 'audio/flac' : undefined;
  }
  // Converted MP3s may start with zero padding instead of an ID3 tag.
  // Never scan arbitrary bytes inside other containers for possible frames.
  const firstByte = tagged ? 0 : bytes.findIndex(byte => byte !== 0);
  if (firstByte < 0 || firstByte > 2048) return undefined;
  const frame = offset => {
    if (offset + 4 > actual || bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe0) !== 0xe0) return null;
    const version = (bytes[offset + 1] >> 3) & 3, layer = (bytes[offset + 1] >> 1) & 3;
    const bitrateIndex = (bytes[offset + 2] >> 4) & 15, sampleIndex = (bytes[offset + 2] >> 2) & 3;
    if (version === 1 || layer !== 1 || bitrateIndex === 0 || bitrateIndex === 15 || sampleIndex === 3) return null;
    const bitrate = (version === 3 ? [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320] : [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160])[bitrateIndex];
    const rate = [44100,48000,32000][sampleIndex] / (version === 3 ? 1 : version === 2 ? 2 : 4);
    return { version, rate, length: Math.floor((version === 3 ? 144 : 72) * bitrate * 1000 / rate) + ((bytes[offset + 2] >> 1) & 1) };
  };
  for (let offset = firstByte; offset < Math.min(tagged ? 16 * 1024 : firstByte + 1, actual - 4); offset++) {
    const first = frame(offset); if (!first) continue;
    const second = frame(offset + first.length);
    if (second && second.version === first.version && second.rate === first.rate) return 'audio/mpeg';
  }
  return undefined;
}

// music-metadata can silently return a partial Nero chapter list when the
// declared count or a title extends beyond the atom. Walk only the MP4 boxes
// that can contain chpl, and read at most the maximum possible Nero list.
// Positional reads skip media payloads and do not affect the parsing stream.
async function malformedNeroChapters(fd, size) {
  const readAt = async (length, position) => {
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await readChunk(fd, buffer, offset, length - offset, position + offset);
      if (!bytesRead) throw new Error('Incomplete MP4 atom');
      offset += bytesRead;
    }
    return buffer;
  };
  let boxes = 0;
  const walk = async (start, end, depth) => {
    for (let position = start; position < end;) {
      if (++boxes > 4096 || end - position < 8) return true;
      const header = await readAt(8, position);
      let length = header.readUInt32BE(0);
      const type = header.toString('latin1', 4, 8);
      let headerSize = 8;
      if (length === 1) {
        if (end - position < 16) return true;
        const extended = (await readAt(8, position + 8)).readBigUInt64BE();
        if (extended > BigInt(Number.MAX_SAFE_INTEGER)) return true;
        length = Number(extended);
        headerSize = 16;
      } else if (length === 0) length = end - position;
      if (length < headerSize || length > end - position) return true;
      const body = position + headerSize;
      const boxEnd = position + length;
      if (type === 'chpl') {
        // A version-1 header plus 255 entries of 8-byte time, one-byte title
        // length, and a 255-byte title is the largest representable list.
        const data = await readAt(Math.min(boxEnd - body, 9 + 255 * 264), body);
        if (!data.length || data[0] > 1) return true;
        const countOffset = data[0] === 1 ? 8 : 4;
        if (countOffset >= data.length) return true;
        let cursor = countOffset + 1;
        for (let index = 0; index < data[countOffset]; index++) {
          if (cursor + 9 > data.length) return true;
          const titleLength = data[cursor + 8];
          cursor += 9 + titleLength;
          if (cursor > data.length) return true;
        }
      } else if (type === 'moov' || type === 'udta') {
        if (depth >= 4) return true;
        if (await walk(body, boxEnd, depth + 1)) return true;
      }
      position = boxEnd;
    }
    return false;
  };
  try { return await walk(0, size, 0); }
  catch { return true; }
}

async function parseDescriptor(fd, size, legacyEmit) {
const emit = value => {
  legacyEmit?.(value);
  return value;
};
let activeRead;
const stream = Readable.from((async function* () {
  for (let offset = 0; offset < size && !stream.destroyed;) {
    const buffer = Buffer.alloc(Math.min(64 * 1024, size - offset));
    const { bytesRead } = await (activeRead=readChunk(fd, buffer, 0, buffer.length, offset)).finally(()=>{activeRead=undefined;});
    if (!bytesRead) throw new Error('Source changed');
    offset += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
})(), { objectMode: false, highWaterMark: 64 * 1024 });

try {
  const mimeType = await audioHint(fd, size);
  // Long audiobooks can legitimately have tens of thousands of MP4 chunk
  // offsets. This remains finite and is coupled to worker heap/time limits.
  const { format, common, quality, native } = await parseStream(stream, { size, ...(mimeType ? { mimeType } : {}) }, { duration: true, includeChapters: true, maxChapterCount: 1000, maxMemoryAllocation: 16 * 1024 * 1024, maxMetadataEntries });
  if (format.hasVideo || format.trackInfo.some(track => track.type === TrackType.video || track.video) || !format.codec || !format.numberOfChannels || !/^(MPEG|ADTS|FLAC|WAVE|Ogg|M4A|isom|mp4|QuickTime)/i.test(format.container ?? '') || /WMA|WMV|Theora|Speex|MPEG-1 Layer 2/i.test(format.codec)) {
    return emit({ error: 'unsupported' });
  } else {
    const metadata = { container: format.container ? clean(format.container) : format.container, codec: clean(format.codec) };
    if (Number.isFinite(format.duration) && format.duration >= 0) metadata.duration = format.duration;
    if (Number.isSafeInteger(format.sampleRate) && format.sampleRate > 0 && format.sampleRate <= 768000) metadata.sampleRate = format.sampleRate;
    if (quality?.warnings?.some(warning => /chapter count exceeds.*chapter limit/i.test(warning.message))) metadata.chapterMarkersTruncated = true;
    if (/^(M4A|isom|mp4|QuickTime)/i.test(format.container ?? '') && await malformedNeroChapters(fd, size)) metadata.chapterMarkersTruncated = true;
    for (const key of ['artist', 'album', 'albumartist']) { const value = text(common[key]); if (value) metadata[key] = value; }
    if (common.genre?.length) metadata.genres = common.genre.slice(0, 32).map(value => clean(value).slice(0, 256));
    if (common.track.no) metadata.trackNumber = common.track.no;
    if (common.disk.no) metadata.discNumber = common.disk.no;
    if (common.year) metadata.year = common.year;
    const id3Frames = Object.entries(native ?? {}).flatMap(([name, tags]) => /^ID3v2\./.test(name) && Array.isArray(tags) ? tags : []);
    const chapterFrames = id3Frames.filter(tag => tag.id === 'CHAP');
    const tocFrames = id3Frames.filter(tag => tag.id === 'CTOC');
    const id3Chapters = chapterFrames.length > 0;
    if (id3Chapters || tocFrames.length) {
      // The parser may silently omit untitled or unreferenced CHAP frames.
      // Comparing the native IDs prevents a partial list from becoming a book.
      const declared = chapterFrames.map(tag => tag.value?.label);
      const parsed = (format.chapters ?? []).map(chapter => chapter.id);
      const unique = new Set(declared);
      if (declared.some(id => typeof id !== 'string' || !id) || unique.size !== declared.length ||
          parsed.length !== declared.length || new Set(parsed).size !== parsed.length ||
          parsed.some(id => !unique.has(id))) metadata.chapterMarkersTruncated = true;
      for (const toc of tocFrames.filter(tag => tag.value?.flags?.topLevel)) {
        const children = toc.value?.childElementIds;
        if (!Array.isArray(children) || children.length !== declared.length ||
            new Set(children).size !== children.length || children.some(id => !unique.has(id)))
          metadata.chapterMarkersTruncated = true;
      }
    }
    if (format.chapters?.length) metadata.chapters = format.chapters.slice(0, 1000).map(chapter => {
      // MP4 chapter-track sampleOffset may describe a containing chunk, not the
      // precise timestamp. Prefer the explicit clock when its timescale exists.
      const hasScale = chapter.timeScale !== undefined;
      const validClock = metadata.sampleRate && Number.isFinite(chapter.start) && chapter.start >= 0;
      let rawOffset = null;
      if (hasScale) {
        if (validClock && Number.isSafeInteger(chapter.start) && Number.isSafeInteger(chapter.timeScale) && chapter.timeScale > 0)
          rawOffset = Math.round(chapter.start / chapter.timeScale * metadata.sampleRate);
      } else if (validClock && id3Chapters) rawOffset = Math.round(chapter.start * metadata.sampleRate);
      else if (Number.isSafeInteger(chapter.sampleOffset) && chapter.sampleOffset >= 0) rawOffset = chapter.sampleOffset;
      return { title: text(chapter.title) ?? 'Chapter', sampleOffset: Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : null };
    });
    if (common.picture?.length) metadata.artwork = common.picture.slice(0, 8).filter(picture => ['image/jpeg', 'image/png', 'image/webp'].includes(picture.format)).map(picture => ({ reference: `embedded-sha256:${createHash('sha256').update(picture.data).digest('hex')}`, mimeType: picture.format, bytes: picture.data.byteLength }));
    return emit({ result: { title: text(common.title) ?? 'Untitled audio', metadata } });
  }
} catch (error) {
  // music-metadata 12.3.0 exposes this bound as an UnexpectedFileContentError,
  // not a dedicated limit type. Recognize only its exact known MP4 table error;
  // other content failures retain their original classification.
  const tableLimit = error instanceof UnexpectedFileContentError && typeof error.message === 'string'
    ? /^MP4 table entry count (\d+) exceeds entry limit (\d+)$/.exec(error.message) : null;
  const hitLimit = tableLimit && Number(tableLimit[1]) > maxMetadataEntries && Number(tableLimit[2]) === maxMetadataEntries;
  return emit({ error: hitLimit ? 'metadata_limit' : error instanceof CouldNotDetermineFileTypeError || error instanceof UnsupportedFileTypeError ? 'unsupported'
    : error instanceof UnexpectedFileContentError || error instanceof FieldDecodingError ? 'invalid_audio' : 'metadata_failed' });
}
finally {
  // Do not report a reusable slot until its immutable descriptor has no
  // pending positional read and the parse stream has been torn down.
  stream.destroy();
  if(!legacyEmit){
    await activeRead?.catch(()=>{});
    await finished(stream,{cleanup:true}).catch(()=>{});
  }
}
}

async function complete({fd,size,requestId}){
 const start=performance.now();
 const post=answer=>parentPort.postMessage({...answer,...(requestId!==undefined?{requestId}:{}),
  ...(workerData.profile?{parserMs:performance.now()-start}:{})});
 if(workerData.reuse===true)post(await parseDescriptor(fd,size));
 else await parseDescriptor(fd,size,post);
}
if(workerData.reuse===true){
 let active=false;
 parentPort.on('message',task=>{
  if(active||!task||!Number.isSafeInteger(task.requestId)||!Number.isSafeInteger(task.fd)||task.fd<0||
     !Number.isSafeInteger(task.size)||task.size<0)process.exit(1);
  active=true;
  void complete(task).then(()=>{active=false;},()=>process.exit(1));
 });
}else await complete(workerData);
