import { FastifyPluginAsync } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type, Static } from '@sinclair/typebox';
import { authMiddleware } from '../middleware/auth';
import { playlistService } from '../services/playlistService';
import { logErrorWithDetails, createSafeErrorResponse } from '../utils/errorHandler';

type AuthProps = {
  user: { id: string; email?: string; [key: string]: unknown };
  sessionId: string;
};

const playlistRoutes: FastifyPluginAsync = async (f) => {
  const fastify = f.withTypeProvider<TypeBoxTypeProvider>();
  fastify.addHook('onRequest', authMiddleware);

  // ──────────────────────────────────────────────────────────
  // GET /playlists
  // List all playlists (incl. system Favourites) with counts
  // ──────────────────────────────────────────────────────────
  fastify.get('/', async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const playlists = await playlistService.getPlaylists(user.id);
      return { success: true, data: playlists };
    } catch (error) {
      logErrorWithDetails(error, { context: 'List playlists' });
      return reply.code(500).send(createSafeErrorResponse(error));
    }
  });

  // ──────────────────────────────────────────────────────────
  // POST /playlists  — create a new named playlist
  // ──────────────────────────────────────────────────────────
  const CreateBodySchema = Type.Object({
    name: Type.String({ minLength: 1, maxLength: 100 }),
    description: Type.Optional(Type.String({ maxLength: 500 })),
  });
  type CreateType = { Body: Static<typeof CreateBodySchema> };

  fastify.post<CreateType>('/', {
    schema: { body: CreateBodySchema }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { name, description } = request.body;
      const playlist = await playlistService.createPlaylist(user.id, name, description);
      return reply.code(201).send({ success: true, data: playlist });
    } catch (error: any) {
      if (error.message?.startsWith('PLAYLIST_LIMIT')) {
        return reply.code(422).send({ success: false, error: error.message });
      }
      if (error.message?.startsWith('DUPLICATE_NAME')) {
        return reply.code(409).send({ success: false, error: error.message });
      }
      logErrorWithDetails(error, { context: 'Create playlist' });
      return reply.code(500).send(createSafeErrorResponse(error));
    }
  });

  // ──────────────────────────────────────────────────────────
  // GET /playlists/:playlistId — single playlist with items
  // ──────────────────────────────────────────────────────────
  const PlaylistParamsSchema = Type.Object({
    playlistId: Type.String(),
  });
  type PlaylistParamsType = { Params: Static<typeof PlaylistParamsSchema> };

  fastify.get<PlaylistParamsType>('/:playlistId', {
    schema: { params: PlaylistParamsSchema }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { playlistId } = request.params;
      const [playlist, items] = await Promise.all([
        playlistService.getPlaylist(user.id, playlistId),
        playlistService.getItems(user.id, playlistId),
      ]);
      return { success: true, data: { ...playlist, items } };
    } catch (error: any) {
      if (error.message === 'Playlist not found') {
        return reply.code(404).send({ success: false, error: 'Playlist not found' });
      }
      logErrorWithDetails(error, { context: 'Get playlist' });
      return reply.code(500).send(createSafeErrorResponse(error));
    }
  });

  // ──────────────────────────────────────────────────────────
  // PUT /playlists/:playlistId — rename / update description
  // ──────────────────────────────────────────────────────────
  const UpdateBodySchema = Type.Object({
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
    description: Type.Optional(Type.String({ maxLength: 500 })),
  });
  type UpdateType = { Params: Static<typeof PlaylistParamsSchema>; Body: Static<typeof UpdateBodySchema> };

  fastify.put<UpdateType>('/:playlistId', {
    schema: { params: PlaylistParamsSchema, body: UpdateBodySchema }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { playlistId } = request.params;
      const playlist = await playlistService.updatePlaylist(user.id, playlistId, request.body);
      return { success: true, data: playlist };
    } catch (error: any) {
      if (error.message === 'Playlist not found') {
        return reply.code(404).send({ success: false, error: 'Playlist not found' });
      }
      if (error.message?.startsWith('SYSTEM_PLAYLIST')) {
        return reply.code(403).send({ success: false, error: error.message });
      }
      logErrorWithDetails(error, { context: 'Update playlist' });
      return reply.code(500).send(createSafeErrorResponse(error));
    }
  });

  // ──────────────────────────────────────────────────────────
  // DELETE /playlists/:playlistId
  // ──────────────────────────────────────────────────────────
  fastify.delete<PlaylistParamsType>('/:playlistId', {
    schema: { params: PlaylistParamsSchema }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      await playlistService.deletePlaylist(user.id, request.params.playlistId);
      return { success: true };
    } catch (error: any) {
      if (error.message === 'Playlist not found') {
        return reply.code(404).send({ success: false, error: 'Playlist not found' });
      }
      if (error.message?.startsWith('SYSTEM_PLAYLIST')) {
        return reply.code(403).send({ success: false, error: error.message });
      }
      logErrorWithDetails(error, { context: 'Delete playlist' });
      return reply.code(500).send(createSafeErrorResponse(error));
    }
  });

  // ──────────────────────────────────────────────────────────
  // POST /playlists/:playlistId/items — add a movie/TV item
  // ──────────────────────────────────────────────────────────
  const AddItemBodySchema = Type.Object({
    contentId: Type.String({ minLength: 1, maxLength: 50 }),
    contentType: Type.Union([Type.Literal('movie'), Type.Literal('tv')]),
    title: Type.Optional(Type.String({ maxLength: 255 })),
    posterPath: Type.Optional(Type.String({ maxLength: 500 })),
  });
  type AddItemType = { Params: Static<typeof PlaylistParamsSchema>; Body: Static<typeof AddItemBodySchema> };

  fastify.post<AddItemType>('/:playlistId/items', {
    schema: { params: PlaylistParamsSchema, body: AddItemBodySchema }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { playlistId } = request.params;
      const item = await playlistService.addItem(user.id, playlistId, request.body);
      return reply.code(201).send({ success: true, data: item });
    } catch (error: any) {
      if (error.message === 'Playlist not found') {
        return reply.code(404).send({ success: false, error: 'Playlist not found' });
      }
      if (error.message?.startsWith('ITEM_LIMIT')) {
        return reply.code(422).send({ success: false, error: error.message });
      }
      if (error.message?.startsWith('DUPLICATE_ITEM')) {
        return reply.code(409).send({ success: false, error: error.message });
      }
      logErrorWithDetails(error, { context: 'Add playlist item' });
      return reply.code(500).send(createSafeErrorResponse(error));
    }
  });

  // ──────────────────────────────────────────────────────────
  // DELETE /playlists/:playlistId/items/:contentId
  // ──────────────────────────────────────────────────────────
  const ItemParamsSchema = Type.Object({
    playlistId: Type.String(),
    contentId: Type.String(),
  });
  type ItemParamsType = { Params: Static<typeof ItemParamsSchema> };

  fastify.delete<ItemParamsType>('/:playlistId/items/:contentId', {
    schema: { params: ItemParamsSchema }
  }, async (request, reply) => {
    try {
      const { user } = request as unknown as AuthProps;
      const { playlistId, contentId } = request.params;
      await playlistService.removeItem(user.id, playlistId, contentId);
      return { success: true };
    } catch (error: any) {
      if (error.message === 'Playlist not found') {
        return reply.code(404).send({ success: false, error: 'Playlist not found' });
      }
      logErrorWithDetails(error, { context: 'Remove playlist item' });
      return reply.code(500).send(createSafeErrorResponse(error));
    }
  });
};

export default playlistRoutes;
