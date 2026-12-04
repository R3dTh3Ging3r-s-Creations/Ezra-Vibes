/** Stable catalog identifiers are UUIDs, independent of physical source paths. */
export type UUID = string;
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export interface MediaItem {
  id: UUID;
  kind: 'track' | 'audiobook';
  title: string;
  metadata: JsonValue;
  availability: 'ready' | 'missing' | 'quarantined';
}
