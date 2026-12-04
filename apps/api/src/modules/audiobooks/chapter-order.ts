export interface ChapterOrderInput {
  /** Stable source/chapter identity. Unique keys make ties independent of input order. */
  stableKey: string;
  /** Source-relative path or filename, used only for ordering and never modified. */
  fileName: string;
  discNumber?: number | null;
  trackNumber?: number | null;
  /** Source-relative position for multiple chapters embedded in the same file. */
  chapterOffset?: number | null;
}

function ordinal(value: unknown, minimum: number): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum ? value : undefined;
}

/** Only unambiguous, explicitly named parent folders are considered disc markers. */
export function inferDiscFromPath(path: string): {kind:'none'} | {kind:'disc';number:number} | {kind:'ambiguous'} {
  const folders = path.split(/[\\/]/).slice(0,-1);
  const discs = new Set<number>();
  for (const folder of folders) {
    const marker = /^(?:disc|disk|cd)[\s._-]*(\d+)$/i.exec(folder);
    if (!marker) continue;
    const number = ordinal(Number(marker[1]),1);
    if (number === undefined) return {kind:'ambiguous'};
    discs.add(number);
    if (discs.size > 1) return {kind:'ambiguous'};
  }
  const first = discs.values().next().value as number | undefined;
  return first === undefined ? {kind:'none'} : {kind:'disc',number:first};
}

/** Explicit Part folders are ordered independently of Disc folders. */
export function inferPartFromPath(path:string):{kind:'none'}|{kind:'part';number:number}|{kind:'ambiguous'} {
  const folders=path.split(/[\\/]/).slice(0,-1),parts=new Set<number>();
  for(const folder of folders){
    const marker=/^(?:part|pt)[\s._-]*(\d+)$/i.exec(folder);if(!marker)continue;
    const number=ordinal(Number(marker[1]),1);if(number===undefined)return {kind:'ambiguous'};
    parts.add(number);if(parts.size>1)return {kind:'ambiguous'};
  }
  const number=parts.values().next().value as number|undefined;
  return number===undefined?{kind:'none'}:{kind:'part',number};
}

export function inferTrackFromFilename(fileName: string): number | undefined {
  const name = fileName.split(/[\\/]/).at(-1) ?? '';
  const stem = name.replace(/\.[^.]*$/, '');
  const marker = /(?:^|[^\p{L}\p{N}])(?:chapter|chap|ch|track|part|pt)[\s._-]*(\d+)(?=$|[^\p{L}\p{N}])/iu.exec(stem);
  const leading = /^\s*(\d+)(?=$|[^\p{L}\p{N}])/u.exec(stem);
  const raw = (marker ?? leading)?.[1];
  return raw === undefined ? undefined : ordinal(Number(raw), 0);
}

function compare<T extends number | string>(a: T, b: T): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * Metadata wins over a conflicting filename for each file. When metadata is
 * missing, explicit filename numbers share the same numeric order. Numbered
 * chapters precede unnumbered ones in each disc. Missing/invalid disc tags use
 * an unambiguous explicitly named parent disc folder, then disc 1. Conflicting
 * folder markers are provisional and should be surfaced by the caller using
 * inferDiscFromPath. Remaining ties use source path, chapter offset, then a
 * stable key. No array, object, or source file is changed by this operation.
 */
export function orderChapters<T extends ChapterOrderInput>(chapters: readonly T[]): T[] {
  return chapters.map(chapter => {
    const folder = inferDiscFromPath(chapter.fileName);
    const part = inferPartFromPath(chapter.fileName);
    return {
      chapter,
      part: part.kind === 'part' ? part.number : 1,
      disc: ordinal(chapter.discNumber, 1) ?? (folder.kind === 'disc' ? folder.number : 1),
      number: ordinal(chapter.trackNumber, 0) ?? inferTrackFromFilename(chapter.fileName) ?? Infinity,
      offset: typeof chapter.chapterOffset === 'number' && Number.isFinite(chapter.chapterOffset) && chapter.chapterOffset >= 0 ? chapter.chapterOffset : Infinity,
    };
  }).sort((a,b) =>
    compare(a.part,b.part) || compare(a.disc,b.disc) || compare(a.number,b.number) ||
    compare(a.chapter.fileName,b.chapter.fileName) || compare(a.offset,b.offset) ||
    compare(a.chapter.stableKey,b.chapter.stableKey)
  ).map(item => item.chapter);
}
