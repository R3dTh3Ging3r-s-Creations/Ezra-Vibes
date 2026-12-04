// Match native identifiers from the pinned parser, not the generic original
// fields: e.g. DISCOGS_DATE also maps to common.originaldate, and the generic
// year normalizer can turn a malformed string into an apparently valid year.
const originalTags = {
  'ID3v2.2': { TOR: 'year' },
  'ID3v2.3': { TORY: 'year', 'TXXX:ORIGINALYEAR': 'year' },
  'ID3v2.4': { TORY: 'year', TDOR: 'date', 'TXXX:ORIGINALYEAR': 'year' },
  vorbis: { ORIGINALYEAR: 'year', ORIGINALDATE: 'date' },
  iTunes: { '----:COM.APPLE.ITUNES:ORIGINALYEAR': 'year', '----:COM.APPLE.ITUNES:ORIGINALDATE': 'date' },
};

function parseYear(value, type) {
  if (typeof value !== 'string' || value.length > 32) return undefined;
  const text = value.trim();
  const parts = (type === 'year' ? /^(\d{4})$/ : /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/).exec(text);
  if (!parts) return undefined;
  const [, year, month, day] = parts;
  const y = Number(year), m = Number(month), d = Number(day);
  if (y === 0 || (month && (m < 1 || m > 12))) return undefined;
  if (day) {
    const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
    const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (d < 1 || d > monthDays[m - 1]) return undefined;
  }
  return y;
}

/** Extract only an explicitly tagged original year; do not infer one from a
 * release, recording, import or remaster date. Conflicts and malformed
 * explicit values remain unknown rather than choosing a tag arbitrarily. */
export function originalReleaseYear(native) {
  let found;
  for (const [format, allowlist] of Object.entries(originalTags)) {
    const tags = native?.[format];
    if (!Array.isArray(tags)) continue;
    for (const tag of tags) {
      if (typeof tag?.id !== 'string' || tag.id.length > 64) continue;
      const id = tag.id.toUpperCase();
      if (!Object.hasOwn(allowlist, id)) continue;
      const year = parseYear(tag.value, allowlist[id]);
      if (year === undefined || (found !== undefined && year !== found)) return undefined;
      found = year;
    }
  }
  return found;
}
