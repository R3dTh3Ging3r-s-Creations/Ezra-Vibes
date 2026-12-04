import type { StationTrack } from '../../db/repositories/media-repository.js';
import { normalizedGenres, type MoodKey } from './moods.js';
import type { StationSeed } from './stations.js';

export const STATION_SHORTLIST_LIMIT = 25;

export interface StationFeedback { mediaItemId: string; vote: 'up' | 'down'; updatedAt: Date }
export const positiveVoteWeight=(now:Date,updatedAt:Date)=>2 ** (-Math.max(0, now.getTime() - updatedAt.getTime()) / (90 * 86400000));
export interface RankedCandidate { track: StationTrack; score: number }
export function rankCandidates({ tracks, seed, playlistTracks, moods, feedback, now, recent = new Set<string>(), random = Math.random }: {
  tracks: StationTrack[]; seed: StationSeed; playlistTracks: StationTrack[]; moods: Map<string, MoodKey>;
  feedback: StationFeedback[]; now: Date; recent?: ReadonlySet<string>; random?: () => number;
}): RankedCandidate[] {
  const isReady = (track: StationTrack) => track.kind === 'track' && track.availability === 'ready';
  const references = seed.kind === 'playlist' ? playlistTracks : seed.kind === 'mood'
    ? tracks.filter(track => isReady(track) && moods.get(track.id) === seed.moodKey) : [];
  // Only reference tags can be used twice. Do not retain a second genre
  // collection for every eligible track in a large catalog.
  const referenceGenres = new Map<StationTrack, Set<string>>();
  const ids = new Set(references.map(track => track.id));
  const artists = new Set(references.map(track => track.artistId).filter(Boolean));
  const genres = new Set<string>();
  for (const track of references) {
    const values = referenceGenres.get(track) ?? normalizedGenres(track.metadata);
    referenceGenres.set(track, values);
    for (const genre of values) genres.add(genre);
  }
  const votes = new Map(feedback.map(vote => [vote.mediaItemId, vote]));
  // Reference affinity uses the full eligible library, even if its tracks were served recently.
  // A downvote is a durable exclusion for this listener and seed, including
  // when all tracks have appeared recently; it must never decay into eligibility.
  // Recent candidates are needed only when no fresh eligible track exists.
  const fresh: StationTrack[] = [];
  const fallback: StationTrack[] = [];
  for (const track of tracks) {
    if (!isReady(track) || votes.get(track.id)?.vote === 'down') continue;
    if (!recent.has(track.id)) fresh.push(track);
    else if (!fresh.length) fallback.push(track);
  }
  const eligible = fresh.length ? fresh : fallback;
  // The empty reference set cannot overlap, regardless of candidate tags.
  const hasGenreReferences = genres.size > 0;
  const scoreFor = (track: StationTrack): number => {
    let genrePoints = 0;
    if (hasGenreReferences) {
      for (const genre of referenceGenres.get(track) ?? normalizedGenres(track.metadata)) {
        if (!genres.has(genre)) continue;
        genrePoints += 2;
        if (genrePoints === 4) break;
      }
    }
    let score = 0;
    if (seed.kind === 'artist') score = track.artistId === seed.artistId ? 4 : 0;
    if (seed.kind === 'playlist') score = (ids.has(track.id) ? 6 : 0) + Math.min(6, track.artistId && artists.has(track.artistId) ? 3 : 0) + genrePoints;
    if (seed.kind === 'mood') score = (moods.get(track.id) === seed.moodKey ? 4 : 0) + genrePoints;
    const vote = votes.get(track.id);
    if (vote?.vote === 'up') score += positiveVoteWeight(now,vote.updatedAt);
    return score;
  };
  const compareTrackId = (a: RankedCandidate, b: RankedCandidate) => a.track.id < b.track.id ? -1 : a.track.id > b.track.id ? 1 : 0;
  if (eligible.length <= STATION_SHORTLIST_LIMIT) {
    return eligible.map(track => ({ track, score: scoreFor(track) })).sort((a, b) => b.score - a.score || compareTrackId(a, b));
  }

  // Only the top groups and the entire tie that crosses the cutoff matter.
  // Each lower group is permanently out once at least 25 higher tracks exist.
  const groups: { score: number; candidates: RankedCandidate[] }[] = [];
  let retained = 0;
  for (const track of eligible) {
    const score = scoreFor(track);
    const floor = groups.at(-1);
    if (floor && retained >= STATION_SHORTLIST_LIMIT && score < floor.score) continue;
    if (floor && score === floor.score) {
      floor.candidates.push({ track, score });
      retained++;
      continue;
    }
    const index = groups.findIndex(group => group.score <= score);
    const group = index < 0 ? undefined : groups[index];
    if (group?.score === score) group.candidates.push({ track, score });
    else groups.splice(index < 0 ? groups.length : index, 0, { score, candidates: [{ track, score }] });
    retained++;
    let lowest = groups.at(-1);
    while (lowest && retained - lowest.candidates.length >= STATION_SHORTLIST_LIMIT) {
      retained -= lowest.candidates.length;
      groups.pop();
      lowest = groups.at(-1);
    }
  }
  const tied = groups.pop()!.candidates;
  const stronger = groups.flatMap(group => group.candidates.sort(compareTrackId));
  const sample = sampleCutoffTie(tied, STATION_SHORTLIST_LIMIT - stronger.length, random, compareTrackId);
  return [...stronger, ...sample].sort((a, b) => b.score - a.score || a.track.id.localeCompare(b.track.id));
}

// Sample the same sorted tie ranks as partial Fisher-Yates. Keep the cheap
// built-in sort for small ties; for larger ties, partition only the ranks
// that were drawn. Track IDs are unique canonical UUIDs in the media catalog.
function sampleCutoffTie(
  tied: RankedCandidate[],
  slots: number,
  random: () => number,
  compare: (a: RankedCandidate, b: RankedCandidate) => number,
): RankedCandidate[] {
  if (tied.length <= slots) return tied;
  if (tied.length < 512) {
    tied.sort(compare);
    for (let i = 0; i < slots; i++) {
      const j = i + Math.floor(random() * (tied.length - i));
      [tied[i], tied[j]] = [tied[j]!, tied[i]!];
    }
    return tied.slice(0, slots);
  }

  const swaps = new Map<number, number>();
  const selected: number[] = [];
  for (let i = 0; i < slots; i++) {
    const j = i + Math.floor(random() * (tied.length - i));
    selected.push(swaps.get(j) ?? j);
    swaps.set(j, swaps.get(i) ?? i);
  }
  selected.sort((a, b) => a - b);

  // Built-in sort is adaptive to a small number of ordered runs, which
  // can occur when the database combines individually ordered ranges.
  let direction = 0, turns = 0;
  for (let i = 1; i < tied.length; i++) {
    const next = Math.sign(compare(tied[i - 1]!, tied[i]!));
    if (!next) continue;
    if (direction && next !== direction && ++turns > 4) break;
    direction = next;
  }
  if (turns === 0) return selected.map(rank => tied[direction <= 0 ? rank : tied.length - 1 - rank]!);
  if (turns <= 4) {
    tied.sort(compare);
    return selected.map(rank => tied[rank]!);
  }

  function exchange(a: number, b: number) {
    if (a !== b) [tied[a], tied[b]] = [tied[b]!, tied[a]!];
  }

  function select(rank: number, left: number, right: number): void {
    // Cap partition passes before falling back to a sort of just this range.
    let budget = 2 * Math.ceil(Math.log2(right - left + 1));
    while (left < right) {
      if (right - left < 32 || budget-- === 0) {
        const ordered = tied.slice(left, right + 1).sort(compare);
        for (let i = 0; i < ordered.length; i++) tied[left + i] = ordered[i]!;
        return;
      }
      const middle = left + Math.floor((right - left) / 2);
      if (compare(tied[middle]!, tied[left]!) < 0) exchange(middle, left);
      if (compare(tied[right]!, tied[middle]!) < 0) exchange(right, middle);
      if (compare(tied[middle]!, tied[left]!) < 0) exchange(middle, left);
      exchange(middle, right);
      const pivot = tied[right]!;
      let cut = left;
      for (let i = left; i < right; i++) if (compare(tied[i]!, pivot) < 0) exchange(i, cut++);
      exchange(cut, right);
      if (rank === cut) return;
      if (rank < cut) right = cut - 1;
      else left = cut + 1;
    }
  }

  function partition(left: number, right: number, first: number, end: number): void {
    if (first === end) return;
    const middle = first + Math.floor((end - first) / 2);
    const rank = selected[middle]!;
    select(rank, left, right);
    partition(left, rank - 1, first, middle);
    partition(rank + 1, right, middle + 1, end);
  }
  partition(0, tied.length - 1, 0, selected.length);
  return selected.map(rank => tied[rank]!);
}

export function chooseCandidate(candidates: RankedCandidate[], random: () => number): StationTrack {
  const weights = candidates.map(candidate => Math.exp(candidate.score / 2));
  let draw = random() * weights.reduce((sum, weight) => sum + weight, 0);
  for (let i = 0; i < candidates.length; i++) {
    draw -= weights[i]!;
    if (draw < 0) return candidates[i]!.track;
  }
  return candidates[candidates.length - 1]!.track;
}
