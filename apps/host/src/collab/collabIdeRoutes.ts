import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  AcceptCollabInviteRequest,
  ApproveCollabCommentRequest,
  CollabAuthContext,
  CollabContextNoteKind,
  CreateCollabBufferRequest,
  CreateCollabCommentRequest,
  CreateCollabContextNoteRequest,
  CreateCollabInviteRequest,
  CreateCollabPinnedFileRequest,
  CreateCollabRoomRequest,
  PatchCollabBufferRequest,
  UpdateCollabBufferConsentRequest,
  UpdateCollabBufferPermissionsRequest,
  UpdateCollabCommentRequest,
  UpdateCollabMemberRequest,
  UpdateCollabPresenceRequest,
} from '../../../../packages/protocol/src/collabIde.ts';
import { CollabIdeError, CollabIdeService } from './collabIdeStore.ts';

export interface CollabIdeRoutesDeps {
  service: CollabIdeService;
  /** Optional hook allowing the host server to recognize its owner bearer token. */
  resolveOwner?: (req: FastifyRequest) => boolean;
  /** Optional default room ID returned by GET /api/collab/context for owner requests. */
  defaultRoomId?: string;
}

function extractCollabToken(req: FastifyRequest): string | null {
  const headerToken = req.headers['x-collab-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]?.trim().startsWith('fcs_')) {
      return match[1].trim();
    }
  }
  return null;
}

function handleError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof CollabIdeError) {
    return reply.code(err.statusCode).send({
      error: err.message,
      code: err.code,
      ...(err.details !== undefined ? { details: err.details } : {}),
    });
  }
  const message = err instanceof Error ? err.message : 'Internal collaboration error';
  return reply.code(500).send({ error: message, code: 'INTERNAL_ERROR' });
}

function parseIntParam(raw: unknown, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.floor(n) : fallback;
}

export function registerCollabIdeRoutes(app: FastifyInstance, deps: CollabIdeRoutesDeps): void {
  const { service, resolveOwner } = deps;
  let cachedDefaultRoomId = deps.defaultRoomId ?? null;

  const ensureOwnerDefaultRoom = (projectId?: string | null): string => {
    if (cachedDefaultRoomId && service.getRoomById(cachedDefaultRoomId)) {
      return cachedDefaultRoomId;
    }
    const existing = service.listRoomsForTenant('local');
    if (existing[0]) {
      cachedDefaultRoomId = existing[0].id;
      return existing[0].id;
    }
    const created = service.createRoom({
      name: 'FORGE Local Room',
      tenantId: 'local',
      projectId: projectId ?? null,
      hostUserId: 'host',
      hostDisplayName: 'Host',
    });
    cachedDefaultRoomId = created.room.id;
    return created.room.id;
  };

  const resolveAuth = (req: FastifyRequest, reply: FastifyReply, targetRoomId?: string): CollabAuthContext | null => {
    const token = extractCollabToken(req);
    if (token) {
      const ctx = service.resolveSessionToken(token);
      if (!ctx) {
        reply.code(401).send({ error: 'Invalid, expired, or revoked collaboration session', code: 'SESSION_INVALID' });
        return null;
      }
      if (targetRoomId && ctx.roomId !== targetRoomId) {
        reply.code(403).send({ error: 'Access to another room is forbidden', code: 'CROSS_ROOM_ACCESS' });
        return null;
      }
      return ctx;
    }

    if (resolveOwner?.(req)) {
      const roomId = targetRoomId ?? ensureOwnerDefaultRoom();
      try {
        return service.ensureHostAuthForRoom(roomId, { userId: 'host', displayName: 'Host' });
      } catch (err) {
        handleError(reply, err);
        return null;
      }
    }

    reply.code(401).send({ error: 'Authentication required', code: 'UNAUTHORIZED' });
    return null;
  };

  // ---- Posture (Local-First Guarantee) ----
  app.get('/api/collab/posture', async (_req, reply) => {
    return reply.send(service.getPosture());
  });

  // ---- Bootstrap / Active Room Context ----
  app.get<{ Querystring: { projectId?: string; roomId?: string } }>('/api/collab/context', async (req, reply) => {
    const requestedRoomId = req.query.roomId?.trim() || undefined;
    const token = extractCollabToken(req);
    if (token) {
      const auth = resolveAuth(req, reply, requestedRoomId);
      if (!auth) return;
      try {
        return reply.send(service.getRoomSnapshot(auth, auth.roomId));
      } catch (err) {
        return handleError(reply, err);
      }
    }
    if (resolveOwner?.(req)) {
      const roomId = requestedRoomId ?? ensureOwnerDefaultRoom(req.query.projectId ?? null);
      try {
        const auth = service.ensureHostAuthForRoom(roomId, { userId: 'host', displayName: 'Host' });
        return reply.send(service.getRoomSnapshot(auth, roomId));
      } catch (err) {
        return handleError(reply, err);
      }
    }
    return reply.code(401).send({ error: 'Authentication required', code: 'UNAUTHORIZED' });
  });

  // ---- Rooms ----
  app.get('/api/collab/rooms', async (req, reply) => {
    const token = extractCollabToken(req);
    if (token) {
      const auth = resolveAuth(req, reply);
      if (!auth) return;
      const room = service.getRoomById(auth.roomId);
      return reply.send({ posture: service.getPosture(), rooms: room ? [room] : [] });
    }
    if (resolveOwner?.(req)) {
      return reply.send({ posture: service.getPosture(), rooms: service.listRoomsForTenant() });
    }
    return reply.code(401).send({ error: 'Authentication required', code: 'UNAUTHORIZED' });
  });

  app.post<{ Body: CreateCollabRoomRequest }>('/api/collab/rooms', async (req, reply) => {
    const isOwner = Boolean(resolveOwner?.(req));
    const token = extractCollabToken(req);
    const sessionAuth = token ? service.resolveSessionToken(token) : null;
    if (!isOwner && (!sessionAuth || sessionAuth.role !== 'host')) {
      return reply.code(sessionAuth ? 403 : 401).send({
        error: sessionAuth ? 'Only host can create rooms' : 'Authentication required',
        code: sessionAuth ? 'ROLE_FORBIDDEN' : 'UNAUTHORIZED',
      });
    }
    try {
      const created = service.createRoom({
        name: req.body?.name ?? '',
        tenantId: req.body?.tenantId ?? sessionAuth?.tenantId ?? 'local',
        projectId: req.body?.projectId ?? null,
        hostUserId: sessionAuth?.userId ?? 'host',
        hostDisplayName: sessionAuth?.displayName ?? 'Host',
      });
      if (!cachedDefaultRoomId) cachedDefaultRoomId = created.room.id;
      return reply.code(201).send(created);
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.get<{ Params: { roomId: string } }>('/api/collab/rooms/:roomId/snapshot', async (req, reply) => {
    const auth = resolveAuth(req, reply, req.params.roomId);
    if (!auth) return;
    try {
      return reply.send(service.getRoomSnapshot(auth, req.params.roomId));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  // ---- Members ----
  app.get<{ Params: { roomId: string } }>('/api/collab/rooms/:roomId/members', async (req, reply) => {
    const auth = resolveAuth(req, reply, req.params.roomId);
    if (!auth) return;
    try {
      return reply.send(service.listMembers(auth, req.params.roomId));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.patch<{ Params: { roomId: string; memberId: string }; Body: UpdateCollabMemberRequest }>(
    '/api/collab/rooms/:roomId/members/:memberId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.updateMember(auth, req.params.roomId, req.params.memberId, req.body ?? {}));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.delete<{ Params: { roomId: string; memberId: string } }>(
    '/api/collab/rooms/:roomId/members/:memberId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.removeMember(auth, req.params.roomId, req.params.memberId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // ---- Invitations ----
  app.get<{ Params: { roomId: string } }>('/api/collab/rooms/:roomId/invites', async (req, reply) => {
    const auth = resolveAuth(req, reply, req.params.roomId);
    if (!auth) return;
    try {
      return reply.send(service.listInvites(auth, req.params.roomId));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.post<{ Params: { roomId: string }; Body: CreateCollabInviteRequest }>(
    '/api/collab/rooms/:roomId/invites',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.code(201).send(service.createInvite(auth, req.params.roomId, req.body ?? {}));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string; inviteId: string }; Body: { revokeSessions?: boolean } }>(
    '/api/collab/rooms/:roomId/invites/:inviteId/revoke',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.revokeInvite(auth, req.params.roomId, req.params.inviteId, req.body?.revokeSessions ?? true),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // Public invite redemption endpoint (validates SHA-256 token hash, TTL, usage, revocation)
  app.post<{ Body: AcceptCollabInviteRequest }>('/api/collab/invites/accept', async (req, reply) => {
    try {
      const result = service.acceptInvite(req.body ?? ({} as AcceptCollabInviteRequest));
      return reply.code(201).send(result);
    } catch (err) {
      return handleError(reply, err);
    }
  });

  // ---- Sessions ----
  app.get<{ Params: { roomId: string } }>('/api/collab/rooms/:roomId/sessions', async (req, reply) => {
    const auth = resolveAuth(req, reply, req.params.roomId);
    if (!auth) return;
    try {
      return reply.send(service.listSessions(auth, req.params.roomId));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.post<{ Params: { roomId: string; sessionId: string } }>(
    '/api/collab/rooms/:roomId/sessions/:sessionId/revoke',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.revokeSession(auth, req.params.roomId, req.params.sessionId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // ---- Event Replay Log ----
  app.get<{ Params: { roomId: string }; Querystring: { sinceSeq?: string; limit?: string } }>(
    '/api/collab/rooms/:roomId/events',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.replayEvents(auth, req.params.roomId, {
            sinceSeq: parseIntParam(req.query.sinceSeq, 0),
            limit: parseIntParam(req.query.limit, 100),
          }),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // ---- Collaborative Buffers ----
  app.get<{ Params: { roomId: string } }>('/api/collab/rooms/:roomId/buffers', async (req, reply) => {
    const auth = resolveAuth(req, reply, req.params.roomId);
    if (!auth) return;
    try {
      return reply.send(service.listBuffers(auth, req.params.roomId));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.post<{ Params: { roomId: string }; Body: CreateCollabBufferRequest }>(
    '/api/collab/rooms/:roomId/buffers',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.code(201).send(service.createBuffer(auth, req.params.roomId, req.body ?? ({} as CreateCollabBufferRequest)));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.get<{ Params: { roomId: string; bufferId: string } }>(
    '/api/collab/rooms/:roomId/buffers/:bufferId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.getBuffer(auth, req.params.roomId, req.params.bufferId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string; bufferId: string }; Body: PatchCollabBufferRequest }>(
    '/api/collab/rooms/:roomId/buffers/:bufferId/patch',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        const result = service.patchBuffer(
          auth,
          req.params.roomId,
          req.params.bufferId,
          req.body ?? ({} as PatchCollabBufferRequest),
        );
        return reply.code(result.status === 'conflict' ? 409 : 200).send(result);
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string; bufferId: string }; Body: { clientId?: string } }>(
    '/api/collab/rooms/:roomId/buffers/:bufferId/undo',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        const result = service.undoBuffer(auth, req.params.roomId, req.params.bufferId, req.body?.clientId);
        return reply.code(result.status === 'conflict' ? 409 : 200).send(result);
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string; bufferId: string }; Body: { clientId?: string } }>(
    '/api/collab/rooms/:roomId/buffers/:bufferId/redo',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        const result = service.redoBuffer(auth, req.params.roomId, req.params.bufferId, req.body?.clientId);
        return reply.code(result.status === 'conflict' ? 409 : 200).send(result);
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.patch<{ Params: { roomId: string; bufferId: string }; Body: UpdateCollabBufferConsentRequest }>(
    '/api/collab/rooms/:roomId/buffers/:bufferId/consent',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.setBufferConsent(auth, req.params.roomId, req.params.bufferId, Boolean(req.body?.shareConsent)),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.patch<{ Params: { roomId: string; bufferId: string }; Body: UpdateCollabBufferPermissionsRequest }>(
    '/api/collab/rooms/:roomId/buffers/:bufferId/permissions',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.updateBufferPermissions(auth, req.params.roomId, req.params.bufferId, req.body ?? {}),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.delete<{ Params: { roomId: string; bufferId: string } }>(
    '/api/collab/rooms/:roomId/buffers/:bufferId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.deleteBuffer(auth, req.params.roomId, req.params.bufferId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // ---- Presence & Cursors ----
  app.get<{ Params: { roomId: string } }>('/api/collab/rooms/:roomId/presence', async (req, reply) => {
    const auth = resolveAuth(req, reply, req.params.roomId);
    if (!auth) return;
    try {
      return reply.send(service.listPresence(auth, req.params.roomId));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.post<{ Params: { roomId: string }; Body: UpdateCollabPresenceRequest }>(
    '/api/collab/rooms/:roomId/presence',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.updatePresence(auth, req.params.roomId, req.body ?? {}));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // ---- Revision-Aware Comments & Digest-Checked Approvals ----
  app.get<{ Params: { roomId: string }; Querystring: { filePath?: string; taskId?: string; includeStale?: string } }>(
    '/api/collab/rooms/:roomId/comments',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.listComments(auth, req.params.roomId, {
            filePath: req.query.filePath,
            taskId: req.query.taskId,
            includeStale: req.query.includeStale === 'false' ? false : true,
          }),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string }; Body: CreateCollabCommentRequest }>(
    '/api/collab/rooms/:roomId/comments',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.code(201).send(service.createComment(auth, req.params.roomId, req.body ?? ({} as CreateCollabCommentRequest)));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.patch<{ Params: { roomId: string; commentId: string }; Body: UpdateCollabCommentRequest }>(
    '/api/collab/rooms/:roomId/comments/:commentId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.updateComment(auth, req.params.roomId, req.params.commentId, req.body ?? {}));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string; commentId: string }; Body: ApproveCollabCommentRequest }>(
    '/api/collab/rooms/:roomId/comments/:commentId/approve',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.approveComment(auth, req.params.roomId, req.params.commentId, req.body ?? ({} as ApproveCollabCommentRequest)),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.delete<{ Params: { roomId: string; commentId: string } }>(
    '/api/collab/rooms/:roomId/comments/:commentId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.deleteComment(auth, req.params.roomId, req.params.commentId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // ---- Shared Project Context ----
  app.get<{ Params: { roomId: string }; Querystring: { missionId?: string } }>(
    '/api/collab/rooms/:roomId/context/pins',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.listPinnedFiles(auth, req.params.roomId, req.query.missionId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string }; Body: CreateCollabPinnedFileRequest }>(
    '/api/collab/rooms/:roomId/context/pins',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.code(201).send(service.pinFile(auth, req.params.roomId, req.body ?? ({} as CreateCollabPinnedFileRequest)));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.patch<{ Params: { roomId: string; pinId: string }; Body: { shareConsent: boolean } }>(
    '/api/collab/rooms/:roomId/context/pins/:pinId/consent',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.setPinnedFileConsent(auth, req.params.roomId, req.params.pinId, Boolean(req.body?.shareConsent)),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.delete<{ Params: { roomId: string; pinId: string } }>(
    '/api/collab/rooms/:roomId/context/pins/:pinId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.deletePinnedFile(auth, req.params.roomId, req.params.pinId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.get<{ Params: { roomId: string }; Querystring: { kind?: string; missionId?: string; taskId?: string } }>(
    '/api/collab/rooms/:roomId/context/notes',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        const k = req.query.kind;
        const kind: CollabContextNoteKind | undefined =
          k === 'decision' || k === 'handoff' || k === 'note' ? k : undefined;
        return reply.send(
          service.listContextNotes(auth, req.params.roomId, {
            kind,
            missionId: req.query.missionId,
            taskId: req.query.taskId,
          }),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { roomId: string }; Body: CreateCollabContextNoteRequest }>(
    '/api/collab/rooms/:roomId/context/notes',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.code(201).send(
          service.createContextNote(auth, req.params.roomId, req.body ?? ({} as CreateCollabContextNoteRequest)),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.patch<{ Params: { roomId: string; noteId: string }; Body: { shareConsent: boolean } }>(
    '/api/collab/rooms/:roomId/context/notes/:noteId/consent',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.setContextNoteConsent(auth, req.params.roomId, req.params.noteId, Boolean(req.body?.shareConsent)),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.delete<{ Params: { roomId: string; noteId: string } }>(
    '/api/collab/rooms/:roomId/context/notes/:noteId',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.deleteContextNote(auth, req.params.roomId, req.params.noteId));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.get<{ Params: { roomId: string }; Querystring: { q?: string; missionId?: string; taskId?: string; limit?: string } }>(
    '/api/collab/rooms/:roomId/context/search',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(
          service.searchContext(auth, req.params.roomId, req.query.q ?? '', {
            missionId: req.query.missionId,
            taskId: req.query.taskId,
            limit: parseIntParam(req.query.limit, 25),
          }),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  // ---- Immutable Audit Log ----
  app.get<{ Params: { roomId: string }; Querystring: { limit?: string } }>(
    '/api/collab/rooms/:roomId/audit',
    async (req, reply) => {
      const auth = resolveAuth(req, reply, req.params.roomId);
      if (!auth) return;
      try {
        return reply.send(service.listAudit(auth, req.params.roomId, parseIntParam(req.query.limit, 100)));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.get<{ Params: { roomId: string } }>('/api/collab/rooms/:roomId/audit/verify', async (req, reply) => {
    const auth = resolveAuth(req, reply, req.params.roomId);
    if (!auth) return;
    try {
      return reply.send(service.verifyAuditIntegrity(auth, req.params.roomId));
    } catch (err) {
      return handleError(reply, err);
    }
  });
}
