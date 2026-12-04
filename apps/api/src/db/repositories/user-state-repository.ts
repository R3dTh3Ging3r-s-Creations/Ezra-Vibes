import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { AuthenticatedMember } from '../../modules/members/member-repository.js';
import type { JsonValue, UUID } from '../../modules/library/media-types.js';

export interface UserPreference { id: UUID; ownerProfileId: UUID; key: string; value: JsonValue }
export interface UserMediaState { ownerProfileId: UUID; mediaItemId: UUID; state: JsonValue }
const preferenceColumns = 'id, owner_profile_id AS "ownerProfileId", key, value';
const stateColumns = 'owner_profile_id AS "ownerProfileId", media_item_id AS "mediaItemId", state';

/** Instantiate per authenticated request with requireMember's result. Never use
 * a body, path, query parameter or cached process-wide member as this context.
 * Administrators have the same owner-only boundary as ordinary members.
 */
export class UserStateRepository {
  private readonly ownerProfileId: UUID;
  constructor(private readonly database: Pool, authenticatedMember: AuthenticatedMember) {
    this.ownerProfileId = authenticatedMember.profileId;
  }
  async createPreference(key: string, value: JsonValue): Promise<UserPreference> {
    const result = await this.database.query<UserPreference>(`INSERT INTO user_preferences (id, owner_profile_id, key, value) VALUES ($1, $2, $3, $4) RETURNING ${preferenceColumns}`, [randomUUID(), this.ownerProfileId, key, JSON.stringify(value)]);
    return result.rows[0]!;
  }
  async listPreferences(): Promise<UserPreference[]> {
    const result = await this.database.query<UserPreference>(`SELECT ${preferenceColumns} FROM user_preferences WHERE owner_profile_id = $1 ORDER BY key, id`, [this.ownerProfileId]);
    return result.rows;
  }
  async getPreference(id: UUID): Promise<UserPreference | null> {
    const result = await this.database.query<UserPreference>(`SELECT ${preferenceColumns} FROM user_preferences WHERE id = $1 AND owner_profile_id = $2`, [id, this.ownerProfileId]);
    return result.rows[0] ?? null;
  }
  async updatePreference(id: UUID, value: JsonValue): Promise<UserPreference | null> {
    const result = await this.database.query<UserPreference>(`UPDATE user_preferences SET value = $1 WHERE id = $2 AND owner_profile_id = $3 RETURNING ${preferenceColumns}`, [JSON.stringify(value), id, this.ownerProfileId]);
    return result.rows[0] ?? null;
  }
  async deletePreference(id: UUID): Promise<boolean> {
    const result = await this.database.query('DELETE FROM user_preferences WHERE id = $1 AND owner_profile_id = $2', [id, this.ownerProfileId]);
    return result.rowCount === 1;
  }
  async getMediaState(mediaItemId: UUID): Promise<UserMediaState | null> {
    const result = await this.database.query<UserMediaState>(`SELECT ${stateColumns} FROM user_media_state WHERE media_item_id = $1 AND owner_profile_id = $2`, [mediaItemId, this.ownerProfileId]);
    return result.rows[0] ?? null;
  }
  async setMediaState(mediaItemId: UUID, state: JsonValue): Promise<UserMediaState> {
    const result = await this.database.query<UserMediaState>(`INSERT INTO user_media_state (owner_profile_id, media_item_id, state) VALUES ($1, $2, $3)
      ON CONFLICT (owner_profile_id, media_item_id) DO UPDATE SET state = EXCLUDED.state, updated_at = CURRENT_TIMESTAMP
      WHERE user_media_state.owner_profile_id = $1 RETURNING ${stateColumns}`, [this.ownerProfileId, mediaItemId, JSON.stringify(state)]);
    return result.rows[0]!;
  }
  async deleteMediaState(mediaItemId: UUID): Promise<boolean> {
    const result = await this.database.query('DELETE FROM user_media_state WHERE media_item_id = $1 AND owner_profile_id = $2', [mediaItemId, this.ownerProfileId]);
    return result.rowCount === 1;
  }
}
