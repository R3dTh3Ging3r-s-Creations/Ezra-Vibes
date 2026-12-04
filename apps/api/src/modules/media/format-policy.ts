import { extname } from 'node:path';

const mediaTypes: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.m4b': 'audio/mp4', '.aac': 'audio/aac',
  '.flac': 'audio/flac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
};

export const playableAudioExtensions: readonly string[] = Object.freeze(Object.keys(mediaTypes));

export function normalizedAudioExtension(filename: string): string | null {
  const extension = extname(filename).toLowerCase();
  return Object.hasOwn(mediaTypes, extension) ? extension : null;
}

export function mediaTypeForExtension(extension: string): string {
  const mime = mediaTypes[extension.toLowerCase()];
  if (!mime) throw new Error('Unsupported audio format');
  return mime;
}

/** Match the parser's detected container to the submitted filename. Content type
 * headers from a client are deliberately not consulted.
 */
export function containerMatchesExtension(extension: string, container: string): boolean {
  const name = container.trim().toLowerCase();
  switch (extension.toLowerCase()) {
    case '.mp3': return /^(mpeg|mp3)/.test(name);
    case '.m4a': case '.m4b': return /^(m4a|mpeg-?4|mp4|isom|quicktime)/.test(name);
    case '.aac': return /^(adts|aac)/.test(name);
    case '.flac': return name === 'flac';
    case '.wav': return /^(wave|wav)/.test(name);
    case '.ogg': case '.oga': case '.opus': return /^(ogg|opus)/.test(name);
    default: return false;
  }
}

/** The client asks for the MP3 representation only after its audio element
 * reports that it cannot play the source's audio type. */
export function isMp3FallbackRequest(value: unknown): boolean {
  return value === 'mp3';
}
