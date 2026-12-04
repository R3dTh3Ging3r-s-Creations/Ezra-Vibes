export const sparseArtistProbeOutcomes = [
  'packed-hit', 'fallback-abstained', 'fallback-timeout-or-cancel', 'fallback-error', 'control-failed',
] as const;
export type SparseArtistProbeOutcome = typeof sparseArtistProbeOutcomes[number];

const elapsedUpperBoundsMs = [5, 10, 25, 50, 100, 200, 400, 700, 1_000, 2_000] as const;
const increment = (value: number) => Math.min(Number.MAX_SAFE_INTEGER, value + 1);
const empty = () => ({ count: 0, buckets: Array<number>(elapsedUpperBoundsMs.length + 1).fill(0) });

/** Fixed process-local counters, no identifiers, request data, or event history. */
export function createSparseArtistObservation(clock = () => performance.now()) {
  const rows = new Map(sparseArtistProbeOutcomes.map(key => [key, empty()] as const));
  return {
    begin() {
      const started = clock();
      let finished = false;
      return (outcome: SparseArtistProbeOutcome) => {
        if (finished) return;
        finished = true;
        const row = rows.get(outcome)!;
        row.count = increment(row.count);
        const elapsed = clock() - started;
        const index = Number.isFinite(elapsed) && elapsed >= 0 ? elapsedUpperBoundsMs.findIndex(limit => elapsed <= limit) : -1;
        const bucket = index < 0 ? elapsedUpperBoundsMs.length : index;
        row.buckets[bucket] = increment(row.buckets[bucket]!);
      };
    },
    snapshot() {
      return {
        elapsedUpperBoundsMs: [...elapsedUpperBoundsMs, null],
        outcomes: Object.fromEntries([...rows].map(([key, row]) => [key, { count: row.count, buckets: [...row.buckets] }])),
      };
    },
  };
}
