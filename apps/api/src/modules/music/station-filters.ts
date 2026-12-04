import { normalizedGenres } from './moods.js';

const minDecade = 1800;
const maxDecade = 2090;
const maxAlternatives = 12;
const maxGenreLength = 80;

export type StationFilter = Readonly<{ decades: readonly number[]; genres: readonly string[] }>;
type EzraPickId = 'christmas-classics' | 'friday-throwbacks' | 'sunday-slowdown';
export type EzraPick = Readonly<{ id: EzraPickId; version:1; label: string; filter: StationFilter }>;

function isDecade(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= minDecade && value <= maxDecade && value % 10 === 0;
}

export function decadeLabel(decade: unknown): string | undefined {
  return isDecade(decade) ? String(decade) + 's' : undefined;
}

function record(value: unknown): Record<string,unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string,unknown> : undefined;
}

/** Alternatives within a dimension are ORed. Decade and genre are ANDed.
 * An omitted dimension does not limit selection; no dimensions is invalid. */
export function createStationFilter(input: unknown): StationFilter | undefined {
  const filter = record(input);
  if (!filter || Object.keys(filter).some(key => key !== 'decades' && key !== 'genres')) return undefined;
  const decades = new Set<number>(), genres = new Set<string>();
  if (Object.hasOwn(filter, 'decades')) {
    const values = filter.decades as unknown;
    if (!Array.isArray(values) || values.length > maxAlternatives) return undefined;
    for (const value of values) {
      if (!isDecade(value)) return undefined;
      decades.add(value);
    }
  }
  if (Object.hasOwn(filter, 'genres')) {
    const values = filter.genres as unknown;
    if (!Array.isArray(values) || values.length > maxAlternatives) return undefined;
    for (const value of values) {
      if (typeof value !== 'string' || value.length > maxGenreLength || /\p{Cc}/u.test(value)) return undefined;
      const label = normalizedGenres({genres:[value]}).values().next().value;
      if (!label || label.length > maxGenreLength) return undefined;
      genres.add(label);
    }
  }
  if (!decades.size && !genres.size) return undefined;
  return Object.freeze({decades:Object.freeze([...decades].sort((a,b)=>a-b)),genres:Object.freeze([...genres].sort())});
}

/** Only published source-bound, reviewed recording facts can supply an era.
 * Edition dates and unreviewed originalReleaseYear metadata never qualify. */
export function matchesStationFilter(filter: StationFilter, metadata: unknown): boolean {
  const track = record(metadata);
  if (!track || (!filter.decades.length && !filter.genres.length)) return false;
  if (filter.decades.length) {
    const year = track.recording_year;
    if (track.evidence_state !== 'verified' || typeof track.recording_id !== 'string' || typeof track.source_id !== 'string' ||
        typeof track.content_hash !== 'string' || !/^[a-f0-9]{64}$/.test(track.content_hash) ||
        typeof track.evidence_revision !== 'string' || !/^[a-f0-9]{64}$/.test(track.evidence_revision) ||
        !Array.isArray(track.recording_provenance) || !track.recording_provenance.length) return false;
    if (typeof year !== 'number' || !Number.isInteger(year) ||
        !filter.decades.some(decade => year >= decade && year < decade + 10)) return false;
  }
  if (!filter.genres.length) return true;
  const genres = normalizedGenres(track);
  return filter.genres.some(genre => genres.has(genre));
}

function preset(id: EzraPickId, label: string, input: unknown): EzraPick {
  const filter = createStationFilter(input);
  if (!filter) throw new Error('Invalid built-in station filter');
  return Object.freeze({id,version:1,label,filter});
}

const christmas = preset('christmas-classics','Christmas Classics',{genres:['christmas','christmas music']});
const friday = preset('friday-throwbacks','Friday Throwbacks',{decades:[1970,1980,1990]});
const sunday = preset('sunday-slowdown','Sunday Slowdown',{genres:['ambient','acoustic','new age']});

/** Returns the offers for one configured calendar. It does not inspect the
 * catalog or start a station. The caller can hide offers with no ready tracks.
 * Pass an explicit valid time zone; do not inherit the API host's zone. */
export function ezraPicksFor(now: Date, timeZone: string): readonly EzraPick[] {
  if (typeof timeZone !== 'string' || !timeZone || /^[+-]/.test(timeZone)) throw new RangeError('Station calendar requires a time zone');
  const calendar = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn',{
    timeZone,weekday:'short',month:'numeric',day:'numeric',
  }).formatToParts(now);
  const local = Object.fromEntries(calendar.map(({type,value})=>[type,value]));
  const picks: EzraPick[] = [];
  if (local.month === '12' && Number(local.day) <= 25) picks.push(christmas);
  if (local.weekday === 'Fri') picks.push(friday);
  if (local.weekday === 'Sun') picks.push(sunday);
  return picks;
}
