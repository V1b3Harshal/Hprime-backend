import { getDb } from '../config/database';
import { logger } from '../utils/logger';

// ─────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────

export interface Playlist {
  id: string;
  userId: string;
  name: string;
  description?: string | undefined;
  isSystem: boolean;
  systemType?: string | undefined;
  itemCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface PlaylistItem {
  id: string;
  playlistId: string;
  contentId: string;
  contentType: 'movie' | 'tv';
  title?: string | undefined;
  posterPath?: string | undefined;
  addedAt: Date;
  position: number;
}

export interface AddItemData {
  contentId: string;
  contentType: 'movie' | 'tv';
  title?: string | undefined;
  posterPath?: string | undefined;
}

// ─────────────────────────────────────────────────────────
// Service
// ─────────────────────────────────────────────────────────

class PlaylistService {
  private db() {
    return getDb();
  }

  // ── Private helpers ─────────────────────────────────────

  private mapPlaylist(row: any, itemCount = 0): Playlist {
    return {
      id: row.id,
      userId: row.user_id,
      name: row.name,
      description: row.description ?? undefined,
      isSystem: row.is_system ?? false,
      systemType: row.system_type ?? undefined,
      itemCount,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    };
  }

  private mapItem(row: any): PlaylistItem {
    return {
      id: row.id,
      playlistId: row.playlist_id,
      contentId: row.content_id,
      contentType: row.content_type,
      title: row.title ?? undefined,
      posterPath: row.poster_path ?? undefined,
      addedAt: new Date(row.added_at),
      position: row.position ?? 0,
    };
  }

  // ── Favourites playlist auto-management ─────────────────

  /**
   * Get or create a system playlist for a user.
   */
  async getOrCreateSystemPlaylist(userId: string, systemType: string, name: string, description?: string): Promise<Playlist> {
    const { data: existing, error: findErr } = await this.db()
      .from('user_playlists')
      .select('*')
      .eq('user_id', userId)
      .eq('system_type', systemType)
      .single();

    if (!findErr && existing) {
      return this.mapPlaylist(existing);
    }

    const { data: created, error: createErr } = await this.db()
      .from('user_playlists')
      .insert({
        user_id: userId,
        name,
        description,
        is_system: true,
        system_type: systemType,
      })
      .select()
      .single();

    if (createErr) {
      throw new Error(`Failed to create ${name} playlist: ${createErr.message}`);
    }

    logger.info(`Created ${name} playlist`, { userId });
    return this.mapPlaylist(created);
  }

  /**
   * Get or create the system "Favourites" playlist for a user.
   * Called automatically by toggleFavorite.
   */
  async getOrCreateFavouritesPlaylist(userId: string): Promise<Playlist> {
    return this.getOrCreateWatchlistPlaylist(userId);
  }

  /**
   * Get or create the system "Watchlist" playlist for a user.
   */
  async getOrCreateWatchlistPlaylist(userId: string): Promise<Playlist> {
    return this.getOrCreateSystemPlaylist(userId, 'watchlist', 'My List', 'Movies and shows you want to watch');
  }

  /**
   * Sync a content item into (or out of) the Favourites playlist.
   * Called by watchHistoryService.toggleFavorite after DB write.
   */
  async syncFavourite(
    userId: string,
    contentId: string,
    contentType: 'movie' | 'tv',
    isFavourite: boolean,
    meta?: { title?: string; posterPath?: string },
  ): Promise<void> {
    try {
      const playlist = await this.getOrCreateFavouritesPlaylist(userId);

      if (isFavourite) {
        // Upsert — ignore conflict so toggling twice is safe
        await this.db()
          .from('user_playlist_items')
          .upsert(
            {
              playlist_id: playlist.id,
              content_id: contentId,
              content_type: contentType,
              title: meta?.title,
              poster_path: meta?.posterPath,
            },
            { onConflict: 'playlist_id,content_id' },
          );
      } else {
        await this.db()
          .from('user_playlist_items')
          .delete()
          .eq('playlist_id', playlist.id)
          .eq('content_id', contentId);
      }
    } catch (err) {
      // Non-fatal — log and continue. Fav toggle itself already succeeded.
      logger.warn('syncFavourite failed (non-fatal):', err);
    }
  }

  // ── CRUD ─────────────────────────────────────────────────

  /** List all playlists for a user, with item counts. */
  async getPlaylists(userId: string): Promise<Playlist[]> {
    const { data, error } = await this.db()
      .from('user_playlists')
      .select('*, user_playlist_items(count)')
      .eq('user_id', userId)
      .order('created_at', { ascending: true });

    if (error) throw new Error(`Failed to list playlists: ${error.message}`);

    return (data ?? []).map((row: any) => {
      const count = row.user_playlist_items?.[0]?.count ?? 0;
      return this.mapPlaylist(row, Number(count));
    });
  }

  /** Get a single playlist (ownership enforced). */
  async getPlaylist(userId: string, playlistId: string): Promise<Playlist> {
    const { data, error } = await this.db()
      .from('user_playlists')
      .select('*')
      .eq('id', playlistId)
      .eq('user_id', userId)
      .single();

    if (error || !data) {
      throw new Error('Playlist not found');
    }

    // Count items
    const { count } = await this.db()
      .from('user_playlist_items')
      .select('*', { count: 'exact', head: true })
      .eq('playlist_id', playlistId);

    return this.mapPlaylist(data, count ?? 0);
  }

  /** Create a user-named playlist. Max 10 playlists per user (excl. system). */
  async createPlaylist(
    userId: string,
    name: string,
    description?: string,
  ): Promise<Playlist> {
    // Enforce limit
    const { count } = await this.db()
      .from('user_playlists')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('is_system', false);

    if ((count ?? 0) >= 10) {
      throw new Error('PLAYLIST_LIMIT: You can have a maximum of 10 playlists.');
    }

    const { data, error } = await this.db()
      .from('user_playlists')
      .insert({ user_id: userId, name: name.trim(), description })
      .select()
      .single();

    if (error) {
      if (error.code === '23505') {
        throw new Error('DUPLICATE_NAME: A playlist with this name already exists.');
      }
      throw new Error(`Failed to create playlist: ${error.message}`);
    }

    logger.info('Playlist created', { userId, name });
    return this.mapPlaylist(data, 0);
  }

  /** Rename or update description of a playlist (not system). */
  async updatePlaylist(
    userId: string,
    playlistId: string,
    updates: { name?: string; description?: string },
  ): Promise<Playlist> {
    // Validate ownership and that it is not a system playlist
    const { data: existing, error: findErr } = await this.db()
      .from('user_playlists')
      .select('*')
      .eq('id', playlistId)
      .eq('user_id', userId)
      .single();

    if (findErr || !existing) throw new Error('Playlist not found');
    if (existing.is_system) throw new Error('SYSTEM_PLAYLIST: Cannot rename a system playlist.');

    const { data, error } = await this.db()
      .from('user_playlists')
      .update({
        ...(updates.name ? { name: updates.name.trim() } : {}),
        ...(updates.description !== undefined ? { description: updates.description } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq('id', playlistId)
      .select()
      .single();

    if (error) throw new Error(`Failed to update playlist: ${error.message}`);
    return this.mapPlaylist(data);
  }

  /** Delete a playlist. System playlists cannot be deleted. */
  async deletePlaylist(userId: string, playlistId: string): Promise<void> {
    const { data: existing, error: findErr } = await this.db()
      .from('user_playlists')
      .select('is_system')
      .eq('id', playlistId)
      .eq('user_id', userId)
      .single();

    if (findErr || !existing) throw new Error('Playlist not found');
    if (existing.is_system) throw new Error('SYSTEM_PLAYLIST: Cannot delete the Favourites playlist.');

    // Items cascade-delete via FK
    const { error } = await this.db()
      .from('user_playlists')
      .delete()
      .eq('id', playlistId)
      .eq('user_id', userId);

    if (error) throw new Error(`Failed to delete playlist: ${error.message}`);
    logger.info('Playlist deleted', { userId, playlistId });
  }

  // ── Items ─────────────────────────────────────────────────

  /** Get all items in a playlist (ownership enforced). Max 10 items returned. */
  async getItems(userId: string, playlistId: string, limit = 50): Promise<PlaylistItem[]> {
    // Verify ownership
    const { data: pl } = await this.db()
      .from('user_playlists')
      .select('id')
      .eq('id', playlistId)
      .eq('user_id', userId)
      .single();

    if (!pl) throw new Error('Playlist not found');

    const { data, error } = await this.db()
      .from('user_playlist_items')
      .select('*')
      .eq('playlist_id', playlistId)
      .order('position', { ascending: true })
      .limit(limit);

    if (error) throw new Error(`Failed to get items: ${error.message}`);
    return (data ?? []).map(this.mapItem);
  }

  /** Add an item to a playlist. Max 10 items per playlist. */
  async addItem(
    userId: string,
    playlistId: string,
    item: AddItemData,
  ): Promise<PlaylistItem> {
    // Verify ownership
    const { data: pl } = await this.db()
      .from('user_playlists')
      .select('id, is_system')
      .eq('id', playlistId)
      .eq('user_id', userId)
      .single();

    if (!pl) throw new Error('Playlist not found');

    // Enforce 10-item limit only for non-system playlists
    if (!pl.is_system) {
      const { count } = await this.db()
        .from('user_playlist_items')
        .select('*', { count: 'exact', head: true })
        .eq('playlist_id', playlistId);

      if ((count ?? 0) >= 10) {
        throw new Error('ITEM_LIMIT: Playlists can hold a maximum of 10 items.');
      }
    }

    // Position = end of list
    const { data: posRow } = await this.db()
      .from('user_playlist_items')
      .select('position')
      .eq('playlist_id', playlistId)
      .order('position', { ascending: false })
      .limit(1)
      .single();

    const nextPos = posRow ? (posRow.position ?? 0) + 1 : 0;

    const { data, error } = await this.db()
      .from('user_playlist_items')
      .insert({
        playlist_id: playlistId,
        content_id: item.contentId,
        content_type: item.contentType,
        title: item.title,
        poster_path: item.posterPath,
        position: nextPos,
      })
      .select()
      .single();

    if (error) {
      if (error.code === '23505') {
        throw new Error('DUPLICATE_ITEM: This item is already in the playlist.');
      }
      throw new Error(`Failed to add item: ${error.message}`);
    }

    return this.mapItem(data);
  }

  /** Remove an item from a playlist. */
  async removeItem(
    userId: string,
    playlistId: string,
    contentId: string,
  ): Promise<void> {
    const { data: pl } = await this.db()
      .from('user_playlists')
      .select('id')
      .eq('id', playlistId)
      .eq('user_id', userId)
      .single();

    if (!pl) throw new Error('Playlist not found');

    const { error } = await this.db()
      .from('user_playlist_items')
      .delete()
      .eq('playlist_id', playlistId)
      .eq('content_id', contentId);

    if (error) throw new Error(`Failed to remove item: ${error.message}`);
  }

  /** Toggle an item in a playlist. */
  async toggleItem(
    userId: string,
    playlistId: string,
    item: AddItemData,
  ): Promise<{ added: boolean }> {
    // Check if exists
    const { data: existing } = await this.db()
      .from('user_playlist_items')
      .select('id')
      .eq('playlist_id', playlistId)
      .eq('content_id', item.contentId)
      .single();

    if (existing) {
      await this.removeItem(userId, playlistId, item.contentId);
      return { added: false };
    } else {
      await this.addItem(userId, playlistId, item);
      return { added: true };
    }
  }
}

export const playlistService = new PlaylistService();
export default playlistService;
