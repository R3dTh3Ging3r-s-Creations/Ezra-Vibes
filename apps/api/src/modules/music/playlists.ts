import type { MediaItem, UUID } from '../library/media-types.js';
import type { PlaylistRepository } from './playlist-repository.js';
export interface PlaylistSummary { id: UUID; name: string }
export interface PlaylistItem { id: UUID; mediaItemId: UUID; title: string; availability: MediaItem['availability']; artistId: UUID | null; albumId: UUID | null; artist: string | null; album: string | null; durationSeconds: number | null }
export interface Playlist extends PlaylistSummary { items: PlaylistItem[] }
export class MusicError extends Error { constructor(readonly statusCode: number, message: string) { super(message); } }
export const isUuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
/** Owner comes exclusively from verified Members authorization at the route boundary. */
export class Playlists {
  constructor(private readonly repository: PlaylistRepository, private readonly profileId: UUID) {}
  list() { return this.repository.list(this.profileId); }
  get(id: UUID) { return this.repository.get(this.profileId, id); }
  create(name: string) { return this.repository.create(this.profileId, name); }
  rename(id: UUID, name: string) { return this.repository.rename(this.profileId, id, name); }
  delete(id: UUID) { return this.repository.delete(this.profileId, id); }
  add(id: UUID, mediaItemId: UUID) { return this.repository.add(this.profileId, id, mediaItemId); }
  remove(id: UUID, itemId: UUID) { return this.repository.remove(this.profileId, id, itemId); }
  reorder(id: UUID, itemIds: UUID[], expectedItemIds?: UUID[]) { return this.repository.reorder(this.profileId, id, itemIds, expectedItemIds); }
}
