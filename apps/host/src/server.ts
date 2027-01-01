import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import type {
  CommentTargetType,
  CreateCommentRequest,
  CreateContextRequest,
  CreateHandoffRequest,
  CreateMissionRequest,
  CreateProjectRequest,
  CreateRoomInviteRequest,
  DecideApprovalRequest,
  InvalidateTaskRequest,
  JoinRoomRequest,
  MergeTaskRequest,
  MessageKind,
  ParticipantStatus,
  PreviewFeedbackRequest,
  ResolveConflictRequest,
  RoomParticipant,
  RoomRole,
  SendMessageRequest,
  ServerEvent,
  SignOffVerificationRequest,
  StartPreviewRequest,
  UpdateCommentRequest,
  UpdateHookPolicyRequest,
  UpdateProviderConfigRequest,
  UpdateTaskPlanRequest,
  VerifyConfig,
} from '@forge/protocol';
import {
  CloudSyncClient,
  buildAuditChain,
  verifyAuditChain,
} from './cloud/index.ts';
import {
  canEditorMutate,
  isHostRole,
  RoomManager,
  type HookEnginePort,
} from './collab/index.ts';
import {
  buildClaudeHookSettings,
  HookEngine,
  normalizeHookPayload,
} from './hooks/index.ts';
import { ForgeError, OrchestrationService, type RecordHandoffInput } from './orchestration/orchestrationService.ts';
import { PreviewError } from './preview/previewManager.ts';
import { GitError } from './git/run.ts';
import { PathError } from './fs/pathGuard.ts';
import { OnboardingError, type OnboardingStore } from './verification/onboarding.ts';
import { createAgentsAutoServices, registerAgentsAutoRoutes } from './automation/agentsAutoRoutes.ts';
import { CredentialStoreError, ProviderCredentialStore } from './runtime/providerCredentials.ts';
import { findProvider, testProviderConnectivity, type ProviderDef } from './runtime/providers.ts';
import { buildMissionRecord } from './record/missionRecord.ts';
import { redactValue } from './runtime/redact.ts';
import { collectTaskDiffs, renderEvidenceReport } from './record/evidenceReport.ts';
import { registerCollabIdeRoutes } from './collab/collabIdeRoutes.ts';
import { CollabIdeService } from './collab/collabIdeStore.ts';
import { DesignFeedbackService } from './preview/designFeedbackStore.ts';
import { registerPreviewDesignRoutes } from './preview/previewDesignRoutes.ts';
import { PluginManager } from './plugins/pluginManager.ts';
import { registerPluginRoutes } from './plugins/pluginRoutes.ts';
import { registerSshRoutes } from './ssh/sshRoutes.ts';
import { SshWorkspaceService } from './ssh/sshWorkspaceService.ts';
import { registerWorkbenchRoutes, type WorkbenchRouteHandle } from './workbench/workbenchRoutes.ts';

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "frame-src 'self' http://127.0.0.1:* http://localhost:*",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const VALID_MESSAGE_KINDS = new Set<MessageKind>([
  'message',
  'discovery',
  'blocker',
  'handoff',
  'report',
  'verification',
  'approval',
]);

const VALID_COMMENT_TARGETS = new Set<CommentTargetType>([
  'diff-line',
  'hook-event',
  'task',
  'message',
]);

/**
 * Canonicalizes a filesystem path for equality / prefix comparison across
 * symlinks, Windows 8.3 short paths (e.g. RUNNER~1 -> runneradmin), slash styles,
 * trailing slashes, and drive/case differences on Windows.
 */
export function canonicalizePathForCompare(inputPath: string): string {
  let resolved: string;
  try {
    resolved = typeof realpathSync.native === 'function'
      ? realpathSync.native(inputPath)
      : realpathSync(inputPath);
  } catch {
    try {
      resolved = realpathSync(inputPath);
    } catch {
      resolved = path.resolve(inputPath);
    }
  }
  const normalized = resolved
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function safeCompare(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

interface AuthIdentity {
  role: RoomRole;
  participant: RoomParticipant;
  displayName: string;
}

interface TrackedSocket {
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  readyState: number;
  participantId: string;
  role: RoomRole;
}

export interface ServerOptions {
  orchestration: OrchestrationService;
  ownerToken: string;
  clientDistDir: string;
  devMode?: boolean;
  allowedOrigins?: string[];
  lanEnabled?: boolean;
  port?: number;
  roomManager?: RoomManager;
  hookEngine?: HookEnginePort;
  /** Optional CloudSyncClient override (defaults to offline-first local/lan mode). */
  cloudSyncClient?: CloudSyncClient;
  /** Signup/onboarding store (Dev 4). Optional so existing tests/callers keep working. */
  /** Signup/onboarding store (Dev 4). Optional so existing tests/callers keep working. */
  onboarding?: OnboardingStore;
  /** Optional Forge data directory for persisting encrypted provider credential master key. */
  dataDir?: string | null;
  /** Optional ProviderCredentialStore override (e.g. for tests). */
  credentialStore?: ProviderCredentialStore;
}

export async function createServer(opts: ServerOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 4 * 1024 * 1024 });
  const { orchestration, ownerToken, clientDistDir, devMode = false, lanEnabled = false } = opts;
  const port = opts.port ?? Number(process.env.FORGE_PORT ?? 4317);

  const ownsRoomManager = !opts.roomManager;
  const roomManager = opts.roomManager ?? new RoomManager({ db: orchestration.db, port, lanEnabled });
  const ownsCloudSync = !opts.cloudSyncClient;
  const cloudSync = opts.cloudSyncClient ?? new CloudSyncClient({
    db: orchestration.db,
    lanEnabled,
    roomId: roomManager.roomCode,
    extraRedactLiterals: [ownerToken],
  });
  const safeEnqueue = (fn: () => unknown) => {
    try {
      const out = fn();
      if (out && typeof (out as Promise<unknown>).catch === 'function') {
        void (out as Promise<unknown>).catch(() => {});
      }
    } catch {
      // Never block or break local execution on cloud sync errors.
    }
  };
  const sockets = new Set<TrackedSocket>();
  const socketsByParticipant = new Map<string, Set<TrackedSocket>>();
  // Per-session inbox read tracker (so GET /api/agent/inbox?peek=1 never consumes unread messages)
  const readMessagesBySession = new Map<string, Set<string>>();

  const broadcast = (event: ServerEvent) => {
    const payload = JSON.stringify(event);
    for (const ws of sockets) {
      if (ws.readyState === 1) {
        try { ws.send(payload); } catch {}
      }
    }
  };

  const broadcastPresence = () => {
    roomManager.syncAgentSessions(orchestration.sessions.list());
    broadcast({ type: 'presence-updated', participants: roomManager.listParticipants() });
  };

  const broadcastRoom = () => {
    roomManager.syncAgentSessions(orchestration.sessions.list());
    broadcast({ type: 'room-updated', room: roomManager.getRoomState() });
  };

  // Immediately revoke live WebSocket connections when a participant is kicked or invite revoked
  const unsubscribeKick = roomManager.onParticipantKicked((participantId) => {
    const set = socketsByParticipant.get(participantId);
    if (set) {
      for (const ws of [...set]) {
        try { ws.close(4003, 'Removed from room'); } catch {}
        sockets.delete(ws);
      }
      socketsByParticipant.delete(participantId);
    }
    broadcastPresence();
    broadcastRoom();
  });

  const createRealHookEnginePort = (): HookEnginePort => {
    // Capture human decision metadata (decidedBy + note) so the returned HookDecisionResponse includes it cleanly.
    const approvalMeta = new Map<string, { decidedBy: string; note: string | null }>();

    const engine = new HookEngine({
      getPolicies: (projectId) => orchestration.db.listHookPolicies(projectId),
      updatePolicy: (ruleKey, patch, projectId) => {
        const updated = orchestration.db.updateHookPolicy(ruleKey, patch, projectId);
        if (!updated) throw new ForgeError(404, `Hook policy not found: ${ruleKey}`);
        return updated;
      },
      getTaskContext: (taskId) => {
        const ctx = orchestration.getTaskContext(taskId);
        if (!ctx) return null;
        return {
          taskId: ctx.task.id,
          missionId: ctx.task.missionId,
          projectId: ctx.task.projectId,
          title: ctx.task.title,
          ownedPaths: ctx.ownedPaths,
          worktreePath: ctx.task.worktreePath,
          activeSiblingTasks: ctx.siblingTasks,
        };
      },
      saveEvent: (event) => {
        orchestration.db.addHookEvent(event);
        return event;
      },
      createApproval: (req) => {
        const approval = {
          id: `${req.hookEventId}-approval`,
          projectId: req.projectId ?? '',
          missionId: req.missionId,
          taskId: req.taskId,
          sessionId: req.sessionId,
          kind: req.kind,
          title: req.title,
          description: req.description,
          status: 'pending' as const,
          requestedBy: req.requestedBy,
          decidedBy: null,
          decisionNote: null,
          toolName: req.toolName,
          targetPath: req.targetPath,
          command: req.command,
          hookEventId: req.hookEventId,
          createdAt: Date.now(),
          decidedAt: null,
        };
        if (req.projectId) {
          return orchestration.createHookApproval(approval);
        }
        return approval;
      },
      waitForApproval: async (approvalId, timeoutMs) => {
        const outcome = await roomManager.waitForApproval(approvalId, timeoutMs);
        if (outcome === 'timeout') return 'timeout';
        approvalMeta.set(approvalId, { decidedBy: outcome.decidedBy, note: outcome.note });
        return outcome.decision;
      },
      // orchestration.decideApproval already emits the human 'Approval' event; HookEngine only emits on timeout.
      emitApprovalOnOutcome: false,
      emitEvent: (event) => {
        safeEnqueue(() => cloudSync.enqueueHookEvent(event));
        broadcast({ type: 'hook-event', event });
      },
      emitPolicyUpdated: (policy) => {
        broadcast({ type: 'hook-policy-updated', policy });
      },
      triggerVerification: (taskId) => {
        void orchestration.triggerVerification(taskId, 'hook:stop').catch(() => {});
      },
      postOverlapNotice: (notice) => {
        if (!notice.projectId) return;
        orchestration.sendMessage(
          {
            projectId: notice.projectId,
            missionId: notice.missionId,
            taskId: notice.taskId,
            toTarget: 'human',
            kind: 'discovery',
            body: notice.summary,
          },
          { kind: 'forge', id: 'hooks', name: 'FORGE Hooks' },
        );
      },
    });

    return {
      async evaluate(req, ctx) {
        const normalized = normalizeHookPayload(
          {
            ...req,
            projectId: req.projectId ?? ctx?.projectId ?? null,
            taskId: req.taskId ?? ctx?.taskId ?? null,
            sessionId: req.sessionId ?? ctx?.sessionId ?? null,
            agentName: req.agentName ?? ctx?.agentName ?? null,
          },
          req.eventType,
        );
        const res = await engine.evaluate(normalized);
        if (res.approvalId) {
          const meta = approvalMeta.get(res.approvalId);
          approvalMeta.delete(res.approvalId);
          if (meta) {
            const verb = res.decision === 'allow' ? 'Approved' : res.decision === 'deny' ? 'Denied' : 'Pending';
            return {
              ...res,
              reason: meta.note ? `${verb} by ${meta.decidedBy}: ${meta.note}` : `${verb} by ${meta.decidedBy}.`,
            };
          }
        }
        return res;
      },
      listEvents(projectId, limit = 200) {
        return orchestration.db.listHookEvents(projectId, limit);
      },
      listPolicies(projectId = null) {
        return engine.listPolicies(projectId);
      },
      updatePolicy(ruleKey, patch, projectId = null) {
        const existing = orchestration.db.getHookPolicy(ruleKey, projectId);
        if (!existing) return null;
        return engine.updatePolicy(ruleKey, patch, projectId);
      },
      getClaudeConfig(baseUrl, projectIdOrPlaceholder) {
        // Second arg is projectId when called from /api/hooks/claude-config, or token placeholder when called by legacy callers.
        const projectId = projectIdOrPlaceholder && !projectIdOrPlaceholder.includes('$') ? projectIdOrPlaceholder : null;
        return buildClaudeHookSettings(baseUrl, projectId) as unknown as Record<string, unknown>;
      },
    };
  };

  const hookEngine: HookEnginePort = opts.hookEngine ?? createRealHookEnginePort();

  const onChanged = (projectId: string | null, reason: string) => {
    broadcast({ type: 'state-changed', projectId, reason });
    if (reason === 'session-state' || reason === 'task-started' || reason === 'verification-completed') {
      broadcastPresence();
    }
  };
  const onOutput = (sessionId: string, chunk: string, seq: number) => {
    broadcast({ type: 'session-output', sessionId, chunk, seq });
  };
  const onVerificationProgress = (taskId: string, checkName: string, status: 'passed' | 'failed' | 'incomplete' | 'skipped' | 'warning' | 'running') => {
    broadcast({ type: 'verification-progress', taskId, checkName, status });
  };
  const onHookEvent = (event: Extract<ServerEvent, { type: 'hook-event' }>['event']) => {
    safeEnqueue(() => cloudSync.enqueueHookEvent(event));
    broadcast({ type: 'hook-event', event });
  };
  const onCommentAdded = (comment: Extract<ServerEvent, { type: 'comment-added' }>['comment']) => {
    safeEnqueue(() => cloudSync.enqueueComment(comment));
    broadcast({ type: 'comment-added', comment });
  };
  const onCommentUpdated = (comment: Extract<ServerEvent, { type: 'comment-updated' }>['comment']) => {
    broadcast({ type: 'comment-updated', comment });
  };
  const onHandoffCreated = (handoff: Extract<ServerEvent, { type: 'handoff-created' }>['handoff']) => {
    safeEnqueue(() => cloudSync.enqueueHandoff(handoff));
    broadcast({ type: 'handoff-created', handoff });
  };
  const onApprovalCreated = (approval: Parameters<CloudSyncClient['enqueueApproval']>[0]) => {
    safeEnqueue(() => cloudSync.enqueueApproval(approval));
  };
  const onApprovalResolved = (approvalId: string, decision: 'approved' | 'denied', note: string | null, decidedBy: string) => {
    roomManager.resolveApprovalWaiter(approvalId, decision, note, decidedBy);
  };

  orchestration.on('changed', onChanged);
  orchestration.on('output', onOutput);
  orchestration.on('verificationProgress', onVerificationProgress);
  orchestration.on('hookEvent', onHookEvent);
  orchestration.on('commentAdded', onCommentAdded);
  orchestration.on('commentUpdated', onCommentUpdated);
  orchestration.on('handoffCreated', onHandoffCreated);
  orchestration.on('approvalCreated', onApprovalCreated);
  orchestration.on('approvalResolved', onApprovalResolved);

  app.addHook('onClose', async () => {
    unsubscribeKick();
    orchestration.off('changed', onChanged);
    orchestration.off('output', onOutput);
    orchestration.off('verificationProgress', onVerificationProgress);
    orchestration.off('hookEvent', onHookEvent);
    orchestration.off('commentAdded', onCommentAdded);
    orchestration.off('commentUpdated', onCommentUpdated);
    orchestration.off('handoffCreated', onHandoffCreated);
    orchestration.off('approvalCreated', onApprovalCreated);
    orchestration.off('approvalResolved', onApprovalResolved);
    if (ownsCloudSync) cloudSync.close();
    if (ownsRoomManager) roomManager.close();
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Content-Security-Policy', CSP);
    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    return payload;
  });

  app.setErrorHandler((err: unknown, _req, reply) => {
    if (err instanceof ForgeError || err instanceof PreviewError || err instanceof GitError || err instanceof PathError || err instanceof OnboardingError || err instanceof CredentialStoreError) {
      return reply.code(err.statusCode).send({ error: err.message });
    }
    // Node's file errors quote absolute host paths.
    const file = err as NodeJS.ErrnoException | null;
    if (typeof file?.syscall === 'string' && typeof file.path === 'string') {
      return file.code === 'ENOENT'
        ? reply.code(404).send({ error: 'File not found' })
        : reply.code(500).send({ error: `File could not be accessed (${file.code ?? 'unknown error'})` });
    }
    const message = err instanceof Error ? err.message : 'Internal server error';
    const statusCode = (err as { statusCode?: number })?.statusCode ?? 500;
    return reply.code(statusCode).send({ error: message });
  });

  await app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });

  // Strict origin/token guard (allows loopback, explicit allowedOrigins, and LAN IPs when --lan is enabled)
  const isOriginAllowed = (origin?: string, requestHost?: string): boolean => {
    if (!origin) return true;
    try {
      const u = new URL(origin);
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return true;
      if (devMode && u.hostname === 'localhost') return true;
      if ((opts.allowedOrigins ?? []).includes(origin)) return true;
      if (lanEnabled) {
        const lanIps = new Set(roomManager.getLanAddresses());
        if (lanIps.has(u.hostname)) return true;
        if (requestHost) {
          const hostName = requestHost.split(':')[0];
          if (hostName && u.hostname === hostName) return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  };

  const resolveBearerIdentity = (token: string): AuthIdentity | null => {
    if (!token) return null;
    if (safeCompare(token, ownerToken)) {
      const participant = roomManager.getHostParticipant();
      return { role: 'host', participant, displayName: participant.displayName };
    }
    const participant = roomManager.resolveParticipantToken(token);
    if (participant) {
      return { role: participant.role, participant, displayName: participant.displayName };
    }
    return null;
  };

  const requireAuth = async (req: FastifyRequest, reply: FastifyReply): Promise<AuthIdentity | null> => {
    if (!isOriginAllowed(req.headers.origin, req.headers.host)) {
      void reply.code(403).send({ error: 'Cross-origin request denied' });
      return null;
    }
    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const identity = resolveBearerIdentity(token);
    if (!identity) {
      void reply.code(401).send({ error: 'Unauthorized — valid FORGE bearer token required' });
      return null;
    }
    (req as FastifyRequest & { authIdentity?: AuthIdentity }).authIdentity = identity;
    return identity;
  };

  const getIdentity = (req: FastifyRequest): AuthIdentity => {
    return (req as FastifyRequest & { authIdentity: AuthIdentity }).authIdentity;
  };

  const requireRead = async (req: FastifyRequest, reply: FastifyReply) => {
    const id = await requireAuth(req, reply);
    if (!id) return;
  };

  const requireEditor = async (req: FastifyRequest, reply: FastifyReply) => {
    const id = await requireAuth(req, reply);
    if (!id) return;
    if (!canEditorMutate(id.role)) {
      return reply.code(403).send({ error: 'Read-only viewer role cannot perform this action' });
    }
  };

  const requireHost = async (req: FastifyRequest, reply: FastifyReply) => {
    const id = await requireAuth(req, reply);
    if (!id) return;
    if (!isHostRole(id.role)) {
      return reply.code(403).send({ error: 'Host role required for this action' });
    }
  };

  const requireAgent = (req: FastifyRequest, reply: FastifyReply): { sessionId: string; projectId: string; taskId: string | null } | null => {
    const raw = req.headers['x-forge-agent-token'];
    const token = typeof raw === 'string' ? raw.trim() : '';
    if (!token) {
      void reply.code(401).send({ error: 'Missing x-forge-agent-token header' });
      return null;
    }
    const id = orchestration.db.verifyAgentToken(token);
    if (!id) {
      void reply.code(401).send({ error: 'Invalid or revoked agent token' });
      return null;
    }
    return id;
  };

  /** An agent token is bound to one project, whatever ids the request body names. */
  const assertAgentScope = (agent: { projectId: string }, body: { projectId?: string | null; taskId?: string | null }): void => {
    const task = body.taskId ? orchestration.db.getTask(body.taskId) : null;
    if ((body.projectId && body.projectId !== agent.projectId) || (task && task.projectId !== agent.projectId)) {
      throw new ForgeError(403, 'This agent token belongs to another project');
    }
  };

  // Health endpoint (public, no sensitive data)
  app.get('/api/health', async () => ({ status: 'ok', service: 'forge-hacks' }));

  // ---- Signup & onboarding (Dev 4) ----
  // Status/signup/update require the owner token strictly (never editor/viewer);
  // login exchanges email+password for the owner token and is loopback-only when LAN is enabled,
  // origin-checked, and rate-limited.
  const isLoopbackIp = (ip: string | undefined): boolean => {
    if (!ip) return false;
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  };
  const onboarding = opts.onboarding;
  if (onboarding) {
    app.get('/api/onboarding/status', { preHandler: requireHost }, async () => onboarding.status());

    app.post('/api/onboarding/signup', { preHandler: requireHost }, async (req, reply) => {
      const status = onboarding.signup((req.body as Record<string, unknown> | undefined) ?? {});
      return reply.code(201).send(status);
    });

    app.post('/api/onboarding/login', async (req, reply) => {
      if (!isOriginAllowed(req.headers.origin, req.headers.host)) {
        return reply.code(403).send({ error: 'Cross-origin request denied' });
      }
      if (lanEnabled && !isLoopbackIp(req.ip)) {
        return reply.code(403).send({ error: 'Owner login is restricted to loopback when LAN mode is enabled' });
      }
      const body = (req.body as { email?: unknown; password?: unknown } | undefined) ?? {};
      const account = onboarding.login(body.email, body.password, req.ip);
      return { token: ownerToken, account, onboarding: onboarding.status().onboarding };
    });

    app.patch('/api/onboarding', { preHandler: requireHost }, async (req) => {
      return onboarding.update((req.body as Record<string, unknown> | undefined) ?? {});
    });
  }

  // WebSocket hub — accepts owner token, fp_ participant token, OR valid fj_ join token
  // via `?token=...&name=...` query string OR first `{ type: 'auth', token, displayName? }` frame.
  app.get('/ws', { websocket: true }, (socket, req) => {
    if (!isOriginAllowed(req.headers.origin, req.headers.host)) {
      socket.close(4003, 'Cross-origin WebSocket denied');
      return;
    }
    let authed = false;
    let tracked: TrackedSocket | null = null;
    let timer: NodeJS.Timeout | null = null;

    const finalizeAuth = (token: string, rawName?: unknown): boolean => {
      const displayName = typeof rawName === 'string' ? rawName : undefined;
      if (safeCompare(token, ownerToken)) {
        const participant = roomManager.getHostParticipant(displayName);
        tracked = { send: (d) => socket.send(d), close: (c, r) => socket.close(c, r), readyState: socket.readyState, participantId: participant.id, role: 'host' };
      } else {
        const existing = roomManager.resolveParticipantToken(token);
        if (existing) {
          if (displayName && displayName.trim()) {
            existing.displayName = displayName.trim().slice(0, 48);
          }
          tracked = { send: (d) => socket.send(d), close: (c, r) => socket.close(c, r), readyState: socket.readyState, participantId: existing.id, role: existing.role };
        } else {
          // Allow direct connection with a valid unrevoked fj_ join token
          const joined = roomManager.joinWithInvite(token, displayName ?? 'Collaborator');
          if (!joined) return false;
          tracked = { send: (d) => socket.send(d), close: (c, r) => socket.close(c, r), readyState: socket.readyState, participantId: joined.participant.id, role: joined.participant.role };
        }
      }

      authed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }

      // Mirror readyState reads live from the underlying ws socket
      Object.defineProperty(tracked, 'readyState', { get: () => socket.readyState });
      sockets.add(tracked);
      let set = socketsByParticipant.get(tracked.participantId);
      if (!set) {
        set = new Set();
        socketsByParticipant.set(tracked.participantId, set);
      }
      set.add(tracked);

      roomManager.syncAgentSessions(orchestration.sessions.list());
      const participant = roomManager.listParticipants().find((p) => p.id === tracked!.participantId);
      socket.send(JSON.stringify({
        type: 'ready',
        serverTime: Date.now(),
        participant,
        room: roomManager.getRoomState(),
      } satisfies ServerEvent));
      broadcastPresence();
      return true;
    };

    // Check query string auth on upgrade
    const query = (req.query as { token?: string; name?: string; displayName?: string } | undefined) ?? {};
    if (typeof query.token === 'string' && query.token.trim()) {
      const ok = finalizeAuth(query.token.trim(), query.name ?? query.displayName);
      if (!ok) {
        socket.close(4003, 'Invalid or revoked token');
        return;
      }
    } else {
      timer = setTimeout(() => {
        if (!authed) socket.close(4001, 'Authentication timeout');
      }, 5000);
    }

    socket.on('message', (raw: Buffer | string) => {
      let msg: {
        type?: string;
        token?: string;
        displayName?: string;
        sessionId?: string;
        input?: string;
        activeView?: string | null;
        activeTaskId?: string | null;
        status?: ParticipantStatus;
      };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      // `null` is valid JSON. A throw in this listener would end the whole process.
      if (!msg || typeof msg !== 'object') msg = {};
      if (!authed || !tracked) {
        if (msg.type === 'auth' && typeof msg.token === 'string' && finalizeAuth(msg.token, msg.displayName)) {
          return;
        }
        socket.close(4003, 'Invalid token');
        return;
      }
      if (msg.type === 'presence-update') {
        roomManager.updatePresence(tracked.participantId, {
          activeView: msg.activeView,
          activeTaskId: msg.activeTaskId,
          status: msg.status,
        });
        broadcastPresence();
        return;
      }
      if (msg.type === 'stdin' && msg.sessionId && typeof msg.input === 'string') {
        if (!canEditorMutate(tracked.role)) {
          socket.send(JSON.stringify({ type: 'error', message: 'Read-only viewer cannot send stdin' } satisfies ServerEvent));
          return;
        }
        orchestration.sessions.writeInput(msg.sessionId, msg.input);
      }
    });

    socket.on('close', () => {
      if (timer) clearTimeout(timer);
      if (tracked) {
        sockets.delete(tracked);
        const set = socketsByParticipant.get(tracked.participantId);
        if (set) {
          set.delete(tracked);
          if (!set.size) {
            socketsByParticipant.delete(tracked.participantId);
            roomManager.updatePresence(tracked.participantId, { status: 'offline' });
            broadcastPresence();
          }
        }
      }
    });
  });

  // ---- Public Room Join Endpoint ----
  app.post('/api/room/join', async (req, reply) => {
    const body = (req.body as (Partial<JoinRoomRequest> & { roomCode?: string }) | undefined) ?? {};
    if (!body.joinToken || typeof body.joinToken !== 'string') {
      return reply.code(400).send({ error: 'joinToken is required' });
    }
    const joined = roomManager.joinWithInvite(body.joinToken, body.displayName ?? '', body.roomCode);
    if (!joined) {
      return reply.code(403).send({ error: 'Invalid, expired, or revoked room invite' });
    }
    broadcastRoom();
    broadcastPresence();
    return joined;
  });

  // ---- Authenticated Room & Presence API ----
  app.get('/api/room', { preHandler: requireRead }, async () => {
    roomManager.syncAgentSessions(orchestration.sessions.list());
    return roomManager.getRoomState();
  });

  app.get('/api/room/reachable', { preHandler: requireRead }, async () => {
    return { lanOrigin: lanEnabled ? (roomManager.buildUrls().lanUrls[0] ?? null) : null };
  });

  app.get('/api/room/invite', { preHandler: requireRead }, async () => {
    return { invites: roomManager.getRoomState().invitesSummary };
  });

  app.post('/api/room/invite', { preHandler: requireHost }, async (req) => {
    const body = (req.body as CreateRoomInviteRequest | undefined) ?? {};
    const role: Exclude<RoomRole, 'host'> = body.role === 'viewer' ? 'viewer' : 'editor';
    const invite = roomManager.createInvite(role, body.ttlMinutes);
    broadcastRoom();
    return invite;
  });

  app.post('/api/room/revoke', { preHandler: requireHost }, async (req) => {
    const body = (req.body as { inviteId?: string; tokenId?: string } | undefined) ?? {};
    const revoked = roomManager.revokeInvites(body.inviteId ?? body.tokenId);
    broadcastRoom();
    return { ok: true, revoked };
  });

  app.get('/api/room/participants', { preHandler: requireRead }, async () => {
    roomManager.syncAgentSessions(orchestration.sessions.list());
    return roomManager.listParticipants();
  });

  app.post('/api/room/participants/:id/kick', { preHandler: requireHost }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const kicked = roomManager.kickParticipant(id);
    if (!kicked) return reply.code(404).send({ error: 'Participant not found or cannot be kicked' });
    return { ok: true };
  });

  app.patch('/api/room/presence', { preHandler: requireRead }, async (req, reply) => {
    const identity = getIdentity(req);
    const body = (req.body as { activeView?: string | null; activeTaskId?: string | null; status?: ParticipantStatus } | undefined) ?? {};
    const updated = roomManager.updatePresence(identity.participant.id, body);
    if (!updated) return reply.code(404).send({ error: 'Participant not found' });
    broadcastPresence();
    return updated;
  });

  // ---- Hooks & Policy Guardrails API ----
  app.post('/api/hooks/:eventType', async (req, reply) => {
    const { eventType } = req.params as { eventType: string };
    let sessionId: string | null = null;
    let projectId: string | null = null;
    let taskId: string | null = null;
    let agentName: string | null = null;

    const rawAgentToken = req.headers['x-forge-agent-token'];
    if (typeof rawAgentToken === 'string' && rawAgentToken.trim()) {
      const agent = orchestration.db.verifyAgentToken(rawAgentToken.trim());
      if (!agent) {
        return reply.code(401).send({ error: 'Invalid or revoked agent token' });
      }
      sessionId = agent.sessionId;
      projectId = agent.projectId;
      taskId = agent.taskId;
      agentName = orchestration.sessions.get(agent.sessionId)?.name ?? null;
    } else {
      const auth = await requireAuth(req, reply);
      if (!auth) return;
      if (!canEditorMutate(auth.role)) {
        return reply.code(403).send({ error: 'Read-only viewer role cannot submit hook events' });
      }
      agentName = auth.displayName;
    }

    const q = (req.query as { projectId?: string } | undefined) ?? {};
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const normalized = normalizeHookPayload(body, (eventType as Parameters<typeof normalizeHookPayload>[1]) || 'PreToolUse');
    const effectiveTaskId = normalized.taskId ?? taskId;
    const taskCtx = effectiveTaskId ? orchestration.getTaskContext(effectiveTaskId) : null;
    const effectiveProjectId = normalized.projectId ?? (q.projectId?.trim() || null) ?? projectId ?? taskCtx?.task.projectId ?? null;

    return hookEngine.evaluate(
      {
        eventType: normalized.eventType,
        projectId: effectiveProjectId,
        missionId: normalized.missionId ?? taskCtx?.task.missionId ?? null,
        taskId: effectiveTaskId,
        sessionId: normalized.sessionId ?? sessionId,
        agentName: normalized.agentName ?? agentName,
        toolName: normalized.toolName,
        targetPath: normalized.targetPath,
        command: normalized.command,
        content: normalized.content,
        summary: normalized.summary,
        payload: normalized.payload,
        waitForApprovalMs: normalized.waitForApprovalMs,
      },
      {
        sessionId: normalized.sessionId ?? sessionId,
        projectId: effectiveProjectId,
        taskId: effectiveTaskId,
        agentName: normalized.agentName ?? agentName,
        ownedPaths: taskCtx?.ownedPaths ?? [],
        siblingTasks: taskCtx?.siblingTasks ?? [],
      },
    );
  });

  app.get('/api/hooks/events', { preHandler: requireRead }, async (req) => {
    const q = req.query as { projectId?: string; limit?: string };
    const limit = q.limit ? Number(q.limit) : 200;
    return hookEngine.listEvents(q.projectId || undefined, Number.isFinite(limit) ? limit : 200);
  });

  app.get('/api/hooks/policies', { preHandler: requireRead }, async (req) => {
    const q = req.query as { projectId?: string };
    return hookEngine.listPolicies(q.projectId ?? null);
  });

  app.patch('/api/hooks/policies/:ruleKey', { preHandler: requireEditor }, async (req, reply) => {
    const { ruleKey } = req.params as { ruleKey: string };
    const body = (req.body as (UpdateHookPolicyRequest & { projectId?: string | null }) | undefined) ?? {};
    const updated = hookEngine.updatePolicy(ruleKey, body, body.projectId ?? null);
    if (!updated) return reply.code(404).send({ error: `Hook policy not found: ${ruleKey}` });
    return updated;
  });

  app.get('/api/hooks/claude-config', { preHandler: requireRead }, async (req) => {
    const q = req.query as { baseUrl?: string; projectId?: string };
    const lanAddrs = lanEnabled ? roomManager.getLanAddresses() : [];
    const fallbackBase = lanAddrs.length > 0 ? `http://${lanAddrs[0]}:${port}` : `http://127.0.0.1:${port}`;
    const baseUrl = q.baseUrl?.trim() || fallbackBase;
    return hookEngine.getClaudeConfig(baseUrl, q.projectId || undefined);
  });

  app.get('/api/hooks/audit/verify', { preHandler: requireRead }, async (req) => {
    const q = req.query as { projectId?: string; limit?: string };
    const limit = q.limit ? Math.max(1, Math.min(1000, Number(q.limit))) : 1000;
    const newestFirst = orchestration.db.listHookEvents(q.projectId || undefined, Number.isFinite(limit) ? limit : 1000);
    const chronological = [...newestFirst].reverse();
    const chain = buildAuditChain(chronological);
    const result = verifyAuditChain(chain);
    return { ...result, algorithm: 'SHA-256' as const };
  });

  // ---- Zero-Code-Retention Cloud Brain Status API (Host-only) ----
  app.get('/api/cloud/status', { preHandler: requireHost }, async () => {
    return cloudSync.getStatus();
  });

  app.post('/api/cloud/flush', { preHandler: requireHost }, async (req) => {
    const body = (req.body as { ignoreBackoff?: boolean } | undefined) ?? {};
    return cloudSync.flush({ ignoreBackoff: body.ignoreBackoff !== false });
  });

  // ---- Anchored Comments API ----
  app.get('/api/comments', { preHandler: requireRead }, async (req) => {
    const q = req.query as { projectId?: string; targetType?: string; targetId?: string };
    const targetType = q.targetType && VALID_COMMENT_TARGETS.has(q.targetType as CommentTargetType)
      ? (q.targetType as CommentTargetType)
      : undefined;
    return orchestration.db.listComments(q.projectId || undefined, targetType, q.targetId || undefined);
  });

  app.post('/api/comments', { preHandler: requireEditor }, async (req) => {
    const identity = getIdentity(req);
    const body = req.body as CreateCommentRequest;
    if (!body?.projectId || !body?.targetType || !body?.targetId || !body?.body) {
      throw new ForgeError(400, 'projectId, targetType, targetId, and body are required');
    }
    if (!VALID_COMMENT_TARGETS.has(body.targetType)) {
      throw new ForgeError(400, `Invalid targetType: ${body.targetType}`);
    }
    return orchestration.addComment(body, {
      id: identity.participant.id,
      name: identity.displayName,
      role: identity.role,
    });
  });

  app.patch('/api/comments/:id', { preHandler: requireEditor }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    return orchestration.updateComment(id, req.body as UpdateCommentRequest, identity.displayName);
  });

  // ---- Handoffs API ----
  app.get('/api/handoffs', { preHandler: requireRead }, async (req) => {
    const q = req.query as { projectId?: string; limit?: string };
    const limit = q.limit ? Number(q.limit) : 100;
    return orchestration.db.listHandoffs(q.projectId || undefined, Number.isFinite(limit) ? limit : 100);
  });

  app.post('/api/handoffs', async (req, reply) => {
    const body = req.body as RecordHandoffInput;
    if (!body?.toName || !body?.summary) {
      throw new ForgeError(400, 'toName and summary are required');
    }

    const rawAgentToken = req.headers['x-forge-agent-token'];
    if (typeof rawAgentToken === 'string' && rawAgentToken.trim()) {
      const agent = orchestration.db.verifyAgentToken(rawAgentToken.trim());
      if (!agent) return reply.code(401).send({ error: 'Invalid or revoked agent token' });
      assertAgentScope(agent, body);
      const session = orchestration.sessions.get(agent.sessionId);
      return orchestration.recordHandoff(
        {
          ...body,
          projectId: body.projectId || agent.projectId,
          missionId: body.missionId ?? session?.missionId ?? null,
          taskId: body.taskId ?? agent.taskId,
        },
        { name: session?.name ?? 'agent', kind: 'agent', sessionId: agent.sessionId },
      );
    }

    const auth = await requireAuth(req, reply);
    if (!auth) return;
    if (!canEditorMutate(auth.role)) {
      return reply.code(403).send({ error: 'Read-only viewer role cannot create handoffs' });
    }
    if (!body.projectId) throw new ForgeError(400, 'projectId is required');
    return orchestration.recordHandoff(body, { name: auth.displayName, kind: 'human' });
  });

  // ---- Authenticated Human Workspace API (/api/*) ----
  app.get('/api/snapshot', { preHandler: requireRead }, async (req) => {
    const q = req.query as { projectId?: string };
    const snap = await orchestration.snapshot(q.projectId ?? null);
    roomManager.syncAgentSessions(orchestration.sessions.list());
    return {
      ...snap,
      participants: roomManager.listParticipants(),
      room: roomManager.getRoomState(),
    };
  });

  app.get('/api/providers', { preHandler: requireRead }, async (req) => {
    const q = (req.query as { refresh?: string } | undefined) ?? {};
    const refresh = q.refresh === '1' || q.refresh === 'true';
    const providers = await orchestration.getProviders(refresh);
    return { providers };
  });

  app.post('/api/providers/refresh', { preHandler: requireEditor }, async () => {
    const providers = await orchestration.refreshProviders();
    return { providers };
  });

  app.post('/api/projects', { preHandler: requireHost }, async (req) => {
    const identity = getIdentity(req);
    return orchestration.addProject(req.body as CreateProjectRequest, identity.displayName);
  });

  app.get('/api/projects/:id/repo-profile', { preHandler: requireRead }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.getRepoProfile(id);
  });

  app.get('/api/missions/:id/plan-preview', { preHandler: requireRead }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.getMissionPlanPreview(id);
  });

  app.get('/api/missions/:id/record', { preHandler: requireRead }, async (req) => {
    const { id } = req.params as { id: string };
    const record = buildMissionRecord(orchestration.db, id);
    if (!record) throw new ForgeError(404, 'Mission not found');
    return redactValue(record);
  });

  app.get('/api/missions/:id/evidence', { preHandler: requireRead }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const record = buildMissionRecord(orchestration.db, id);
    if (!record) throw new ForgeError(404, 'Mission not found');
    const diffs = await collectTaskDiffs(orchestration, record);
    return reply.type('text/html; charset=utf-8').send(renderEvidenceReport(record, diffs));
  });

  app.patch('/api/projects/:id/verify-config', { preHandler: requireHost }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    return orchestration.updateProjectVerifyConfig(id, req.body as Partial<VerifyConfig>, identity.displayName);
  });

  app.post('/api/missions', { preHandler: requireHost }, async (req) => {
    const identity = getIdentity(req);
    return orchestration.createMission(req.body as CreateMissionRequest, identity.displayName);
  });

  app.post('/api/missions/:id/approve', { preHandler: requireHost }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    const body = (req.body as { note?: string } | undefined) ?? {};
    return orchestration.approveMission(id, identity.displayName, body.note);
  });

  app.post('/api/missions/:id/tasks', { preHandler: requireHost }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    return orchestration.addManualTask(
      id,
      req.body as { title: string; description?: string; providerId?: string; ownedPaths?: string[]; dependsOn?: string[] },
      identity.displayName,
    );
  });

  app.patch('/api/tasks/:id', { preHandler: requireHost }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    return orchestration.updateTask(id, req.body as UpdateTaskPlanRequest, identity.displayName);
  });

  app.post('/api/tasks/:id/verify', { preHandler: requireEditor }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    return orchestration.triggerVerification(id, identity.displayName);
  });

  app.post('/api/tasks/:id/verify/sign-off', { preHandler: requireHost }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    const body = (req.body as SignOffVerificationRequest | undefined) ?? { contentDigest: '' };
    return orchestration.signOffVerification(id, body, identity.displayName);
  });

  app.post('/api/tasks/:id/invalidate', { preHandler: requireHost }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    const body = (req.body as InvalidateTaskRequest | undefined) ?? {};
    return orchestration.invalidateTask(id, body.reason, identity.displayName);
  });

  app.get('/api/projects/:id/files', { preHandler: requireRead }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.listProjectFiles(id);
  });

  app.get('/api/tasks/:id/files', { preHandler: requireRead }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.listTaskFiles(id);
  });

  app.get('/api/tasks/:id/file', { preHandler: requireRead }, async (req) => {
    const { id } = req.params as { id: string };
    const q = req.query as { path?: string };
    if (!q.path) throw new ForgeError(400, 'Query parameter "path" is required');
    return orchestration.readTaskFile(id, q.path);
  });

  // ---- Guarded Localhost Preview API ----
  app.get('/api/tasks/:id/preview/commands', { preHandler: requireRead }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.detectTaskPreviewCommands(id);
  });

  app.get('/api/tasks/:id/preview', { preHandler: requireRead }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.getTaskPreview(id);
  });

  app.get('/api/previews', { preHandler: requireRead }, async () => {
    return orchestration.listPreviews();
  });

  app.post('/api/tasks/:id/preview/start', { preHandler: requireEditor }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    const body = (req.body as StartPreviewRequest | undefined) ?? { confirmed: false as unknown as true };
    return orchestration.startTaskPreview(id, body, identity.displayName);
  });

  app.post('/api/tasks/:id/preview/stop', { preHandler: requireEditor }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    return orchestration.stopTaskPreview(id, identity.displayName);
  });

  app.post('/api/tasks/:id/preview/restart', { preHandler: requireEditor }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    return orchestration.restartTaskPreview(id, identity.displayName);
  });

  app.post('/api/tasks/:id/preview/feedback', { preHandler: requireEditor }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    const body = (req.body as PreviewFeedbackRequest | undefined) ?? { note: '' };
    return orchestration.submitPreviewFeedback(id, body, {
      id: identity.participant.id,
      name: identity.displayName,
      role: identity.role,
    });
  });

  app.post('/api/tasks/:id/stop', { preHandler: requireHost }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    return orchestration.stopTask(id, identity.displayName);
  });

  app.post('/api/tasks/:id/retry', { preHandler: requireEditor }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { providerId?: unknown };
    if (body.providerId !== undefined && typeof body.providerId !== 'string') {
      throw new ForgeError(400, 'providerId must be a string');
    }
    return orchestration.retryTask(id, body.providerId, identity.displayName);
  });

  app.get('/api/tasks/:id/review', { preHandler: requireRead }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.reviewTask(id);
  });

  app.get('/api/tasks/:id/diff', { preHandler: requireRead }, async (req) => {
    const { id } = req.params as { id: string };
    const q = req.query as { path?: string };
    if (!q.path) throw new ForgeError(400, 'Query parameter "path" is required');
    return orchestration.diffTaskFile(id, q.path);
  });

  app.post('/api/tasks/:id/merge', { preHandler: requireHost }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    const body = (req.body as MergeTaskRequest | undefined) ?? { confirm: false as unknown as true };
    return orchestration.mergeTask(id, body.confirm === true, body.commitMessage, identity.displayName, {
      expectedContentDigest: body.expectedContentDigest,
      expectedBaseCommit: body.expectedBaseCommit,
      manualSignOff: body.manualSignOff,
      signOffNote: body.signOffNote,
    });
  });

  app.post('/api/conflicts/scan', { preHandler: requireEditor }, async (req) => {
    const body = (req.body as { projectId?: string } | undefined) ?? {};
    if (body.projectId) await orchestration.scanConflicts(body.projectId);
    return { ok: true };
  });

  app.post('/api/conflicts/:id/resolve', { preHandler: requireEditor }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    await orchestration.resolveConflict(id, req.body as ResolveConflictRequest, identity.displayName);
    return { ok: true };
  });

  app.post('/api/approvals/:id/decide', { preHandler: requireEditor }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    // Approving a plan starts the mission, which is a host action everywhere else.
    const kind = orchestration.db.getApproval(id)?.kind;
    if ((kind === 'plan' || kind === 'merge') && !isHostRole(identity.role)) {
      throw new ForgeError(403, 'Host role required for this approval');
    }
    return orchestration.decideApproval(id, req.body as DecideApprovalRequest, identity.displayName);
  });

  app.post('/api/messages', { preHandler: requireEditor }, async (req) => {
    const identity = getIdentity(req);
    return orchestration.sendMessage(
      req.body as SendMessageRequest,
      { kind: 'human', id: identity.participant.id, name: identity.displayName },
    );
  });

  app.post('/api/context', { preHandler: requireEditor }, async (req) => {
    const identity = getIdentity(req);
    return orchestration.addContext(req.body as CreateContextRequest, identity.displayName);
  });

  app.delete('/api/context/:id', { preHandler: requireHost }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    orchestration.deleteContext(id, identity.displayName);
    return { ok: true };
  });

  app.post('/api/sessions/:id/stop', { preHandler: requireHost }, async (req) => {
    const { id } = req.params as { id: string };
    return { stopped: orchestration.sessions.stop(id) };
  });

  app.post('/api/sessions/:id/recover', { preHandler: requireHost }, async (req) => {
    const identity = getIdentity(req);
    const { id } = req.params as { id: string };
    const body = (req.body as { relaunch?: boolean } | undefined) ?? {};
    return orchestration.recoverSession(id, identity.displayName, body.relaunch === true);
  });

  // ---- Scoped Agent API (/api/agent/*) ----
  // Owner/participant bearer tokens are intentionally rejected here; only per-session fa_ tokens work.
  app.get('/api/agent/context', async (req, reply) => {
    const id = requireAgent(req, reply);
    if (!id) return;
    return reply.type('text/plain').send(orchestration.agentContext(id.sessionId));
  });

  app.get('/api/agent/me', async (req, reply) => {
    const id = requireAgent(req, reply);
    if (!id) return;
    return {
      session: orchestration.sessions.get(id.sessionId),
      task: id.taskId ? orchestration.db.getTask(id.taskId) : null,
    };
  });

  app.get('/api/agent/agents', async (req, reply) => {
    const id = requireAgent(req, reply);
    if (!id) return;
    return orchestration.sessions.list().filter((s) => s.projectId === id.projectId);
  });

  app.get('/api/agent/tasks', async (req, reply) => {
    const id = requireAgent(req, reply);
    if (!id) return;
    return orchestration.db.listTasks(id.projectId);
  });

  app.get('/api/agent/inbox', async (req, reply) => {
    const id = requireAgent(req, reply);
    if (!id) return;
    const q = (req.query as { peek?: string } | undefined) ?? {};
    const peek = q.peek === '1' || q.peek === 'true';
    const matching = orchestration.db
      .listMessages(id.projectId)
      .filter((m) => m.toTarget === 'all' || m.toTarget === id.sessionId || (id.taskId && m.taskId === id.taskId));

    let seen = readMessagesBySession.get(id.sessionId);
    if (!seen) {
      seen = new Set<string>();
      readMessagesBySession.set(id.sessionId, seen);
    }
    const unread = matching.filter((m) => !seen!.has(m.id));
    if (!peek) {
      for (const m of unread) seen.add(m.id);
    }
    return unread;
  });

  app.post('/api/agent/send', async (req, reply) => {
    const id = requireAgent(req, reply);
    if (!id) return;
    const body = (req.body as { to?: string; toTarget?: string; kind?: string; body?: string } | undefined) ?? {};
    const toTarget = (body.toTarget ?? body.to ?? '').trim();
    if (!toTarget) {
      return reply.code(400).send({ error: 'toTarget (or to) is required' });
    }
    const kindRaw = body.kind ?? 'message';
    if (!VALID_MESSAGE_KINDS.has(kindRaw as MessageKind)) {
      return reply.code(400).send({ error: `Invalid message kind: ${kindRaw}` });
    }
    const session = orchestration.sessions.get(id.sessionId);
    return orchestration.sendMessage(
      {
        projectId: id.projectId,
        missionId: session?.missionId ?? null,
        taskId: id.taskId,
        toTarget,
        kind: kindRaw as MessageKind,
        body: body.body ?? '',
      },
      { kind: 'agent', id: id.sessionId, name: session?.name ?? 'agent' },
    );
  });

  app.post('/api/agent/handoff', async (req, reply) => {
    const id = requireAgent(req, reply);
    if (!id) return;
    const body = (req.body as Partial<RecordHandoffInput> | undefined) ?? {};
    if (!body.toName || !body.summary) {
      return reply.code(400).send({ error: 'toName and summary are required' });
    }
    assertAgentScope(id, { taskId: body.taskId });
    const session = orchestration.sessions.get(id.sessionId);
    return orchestration.recordHandoff(
      {
        projectId: id.projectId,
        missionId: body.missionId ?? session?.missionId ?? null,
        taskId: body.taskId ?? id.taskId,
        toName: body.toName,
        toKind: body.toKind ?? 'human',
        summary: body.summary,
        branchName: body.branchName ?? session?.branchName ?? null,
        worktreePath: body.worktreePath ?? session?.cwd ?? null,
        decisions: body.decisions ?? [],
        switchHarness: body.switchHarness,
        toProvider: body.toProvider,
        toAgent: body.toAgent,
      },
      { name: session?.name ?? 'agent', kind: 'agent', sessionId: id.sessionId },
    );
  });

  app.post('/api/agent/done', async (req, reply) => {
    const id = requireAgent(req, reply);
    if (!id) return;
    const body = (req.body as { summary?: string } | undefined) ?? {};
    return orchestration.agentReportDone(id, body.summary ?? 'Completed.');
  });

  app.post('/api/agent/blocked', async (req, reply) => {
    const id = requireAgent(req, reply);
    if (!id) return;
    const body = (req.body as { reason?: string } | undefined) ?? {};
    orchestration.agentReportBlocked(id, body.reason ?? 'Blocked.');
    return { ok: true };
  });

  app.post('/api/agent/decide', async (req, reply) => {
    const id = requireAgent(req, reply);
    if (!id) return;
    const body = (req.body as { title?: string; body?: string } | undefined) ?? {};
    const session = orchestration.sessions.get(id.sessionId);
    return orchestration.addContext(
      {
        projectId: id.projectId,
        missionId: session?.missionId ?? null,
        kind: 'decision',
        title: body.title ?? 'Agent decision',
        body: body.body ?? '',
        includeInBrief: true,
      },
      session?.name ?? 'agent',
    );
  });

  // Static client bundle (production)
  // ---- Wave 1 Expansion Modules (Collab IDE, Workbench, Agents/Auto, Design Browser) ----
  const rawDb = orchestration.db.rawDb();

  const collabIdeService = new CollabIdeService(rawDb, {
    onReviewedContentChanged: (taskId, filePath) => {
      try {
        const task = orchestration.db.getTask(taskId);
        if (task && task.status === 'review') {
          orchestration.invalidateTask(taskId, `Reviewed content changed via Collab IDE (${filePath})`, 'collab-ide');
        }
      } catch {
        // Guard cleanly if task was removed or not yet verifiable.
      }
    },
  });
  registerCollabIdeRoutes(app, {
    service: collabIdeService,
    defaultRoomId: roomManager.roomCode,
    resolveOwner: (req) => {
      if (!isOriginAllowed(req.headers.origin, req.headers.host)) return false;
      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      return Boolean(token && safeCompare(token, ownerToken));
    },
    live: {
      isOriginAllowed,
      resolveOwnerToken: (token) => Boolean(token && safeCompare(token, ownerToken)),
    },
  });

  const workbenchHandle: WorkbenchRouteHandle = registerWorkbenchRoutes(app, {
    db: rawDb,
    resolveProject: (projectId) => {
      const p = orchestration.db.getProject(projectId);
      return p ? { id: p.id, rootPath: p.rootPath, defaultBranch: p.defaultBranch } : null;
    },
    authenticate: async (req, reply) => {
      const id = await requireAuth(req, reply);
      if (!id) return null;
      return {
        role: id.role,
        displayName: id.displayName,
        participantId: id.participant.id,
      };
    },
    onFileSaved: ({ projectId, path: filePath, worktreePath, rootPath }) => {
      const targetRoot = worktreePath ?? rootPath ?? null;
      if (!targetRoot) return;

      try {
        const normWt = worktreePath ? canonicalizePathForCompare(worktreePath) : null;
        const normSavedFile = canonicalizePathForCompare(path.join(targetRoot, filePath));
        for (const task of orchestration.db.listTasks(projectId)) {
          if (
            task.worktreePath &&
            (
              (normWt !== null && canonicalizePathForCompare(task.worktreePath) === normWt) ||
              normSavedFile === canonicalizePathForCompare(task.worktreePath) ||
              normSavedFile.startsWith(`${canonicalizePathForCompare(task.worktreePath)}/`)
            ) &&
            (task.latestVerificationId || task.status === 'review')
          ) {
            orchestration.invalidateTask(
              task.id,
              `Worktree file modified via Workbench (${filePath})`,
              'workbench',
            );
          }
        }
      } catch {
        // Guard cleanly if task was removed or not yet verifiable.
      }
    },
  });
  app.addHook('onClose', async () => {
    await workbenchHandle.dispose();
  });

  const credentialStore = opts.credentialStore ?? new ProviderCredentialStore(rawDb, { dataDir: opts.dataDir ?? null });

  const agentsAutoServices = createAgentsAutoServices(rawDb, {
    registry: { credentials: credentialStore },
    automation: {
      onDispatchRun: async (run) => {
        const project = orchestration.db.getProject(run.projectId);
        if (!project) {
          throw new Error(`Project not found for automation run: ${run.projectId}`);
        }
        let promptText = run.summary;
        if (run.payloadJson) {
          try {
            const parsed = JSON.parse(run.payloadJson) as { prompt?: unknown };
            if (typeof parsed.prompt === 'string' && parsed.prompt.trim()) {
              promptText = parsed.prompt.trim();
            }
          } catch {
            // Keep run.summary fallback
          }
        }
        const actor = run.approvedBy ?? 'automation';
        let mission = run.missionId ? orchestration.db.getMission(run.missionId) : null;
        if (!mission) {
          const created = await orchestration.createMission(
            {
              projectId: project.id,
              title: run.summary.slice(0, 80) || 'Automation Run',
              objective: promptText,
              acceptanceCriteria: [],
              autoPropose: false,
            },
            actor,
          );
          mission = created.mission;
          if (project.isGitRepo) {
            await orchestration.approveMission(mission.id, actor, `Approved automation run ${run.id}`);
          }
        }
        const task = await orchestration.addManualTask(
          mission.id,
          {
            title: run.summary.slice(0, 80) || 'Automation Task',
            description: promptText,
            providerId: run.providerId ?? undefined,
          },
          actor,
        );
        return { summary: `Dispatched task ${task.id.slice(0, 8)} in mission ${mission.id.slice(0, 8)} (${task.providerId}).` };
      },
    },
  });

  orchestration.attachAutomationServices({
    credentials: credentialStore,
    providerRegistry: agentsAutoServices.providerRegistry,
    routingBudget: agentsAutoServices.routingBudget,
  });

  // ---- Provider Encrypted Config & Connectivity Test API ----
  app.get('/api/providers/configs', { preHandler: requireRead }, async () => {
    return { configs: credentialStore.listConfigs() };
  });

  app.put('/api/providers/:id/config', { preHandler: requireHost }, async (req) => {
    const { id } = req.params as { id: string };
    const cleanId = id.trim().toLowerCase();
    const exists = Boolean(findProvider(cleanId) || agentsAutoServices.providerRegistry.getCustomAdapter(cleanId));
    if (!exists) {
      throw new ForgeError(404, `Unknown provider: ${id}`);
    }
    const body = (req.body as UpdateProviderConfigRequest | undefined) ?? {};
    const config = credentialStore.upsertConfig(cleanId, body);
    await orchestration.refreshProviders();
    return { config };
  });

  app.delete('/api/providers/:id/config', { preHandler: requireHost }, async (req) => {
    const { id } = req.params as { id: string };
    const deleted = credentialStore.deleteConfig(id);
    await orchestration.refreshProviders();
    return { deleted };
  });

  app.post('/api/providers/:id/test', { preHandler: requireEditor }, async (req) => {
    const { id } = req.params as { id: string };
    const cleanId = id.trim().toLowerCase();
    const builtin = findProvider(cleanId);
    let def: ProviderDef | null = builtin ?? null;
    if (!def) {
      const custom = agentsAutoServices.providerRegistry.getCustomAdapter(cleanId);
      if (custom) {
        def = {
          id: custom.id,
          name: custom.name,
          command: custom.command,
          kind: 'cli',
          installHint: custom.installHint,
          supportsBriefArg: true,
          allowedEnvKeys: custom.allowedEnvKeys,
        };
      }
    }
    if (!def) {
      throw new ForgeError(404, `Unknown provider: ${id}`);
    }
    return testProviderConnectivity(def, { credentials: credentialStore });
  });
  registerAgentsAutoRoutes(app, {
    services: agentsAutoServices,
    requireAuth: async (req, reply) => {
      const id = await requireAuth(req, reply);
      if (!id) return null;
      return { role: id.role, displayName: id.displayName };
    },
  });

  const designFeedbackService = new DesignFeedbackService(rawDb);
  registerPreviewDesignRoutes(app, {
    service: designFeedbackService,
    requireRead,
    requireEditor,
    getAuthor: (req) => {
      const id = (req as FastifyRequest & { authIdentity?: AuthIdentity }).authIdentity;
      return id ? { id: id.participant.id, name: id.displayName } : undefined;
    },
    getPreviewState: async (taskId) => {
      try {
        const preview = await orchestration.getTaskPreview(taskId);
        if (!preview) return null;
        return {
          previewDigest: preview.contentDigest,
          currentDigest: preview.currentContentDigest ?? preview.contentDigest,
          branchName: preview.branchName,
          commitHash: preview.headCommit,
          url: preview.url,
          status: preview.status,
        };
      } catch {
        return null;
      }
    },
    onTriggerRepair: async (feedback, opts) => {
      try {
        const res = await orchestration.submitPreviewFeedback(
          feedback.taskId,
          {
            note: opts.note ? `${feedback.note} — ${opts.note}` : feedback.note,
            route: feedback.route,
            selector: feedback.selector,
            triggerRepair: true,
          },
          { id: 'design-browser', name: opts.requestedBy ?? 'Design Browser', role: 'host' },
        );
        return {
          verificationInvalidated: res.verificationInvalidated,
          repairTriggered: res.repairTriggered,
          summary: `Task moved to ${res.taskStatus}.`,
        };
      } catch (err) {
        return {
          verificationInvalidated: false,
          repairTriggered: false,
          summary: err instanceof Error ? err.message : 'Unable to trigger repair.',
        };
      }
    },
    onStopPreview: async (taskId) => {
      const stopped = await orchestration.stopTaskPreview(taskId, 'design-browser');
      return {
        status: stopped?.status ?? 'stopped',
        message: stopped ? `Stopped preview ${stopped.id}` : 'No active preview for task.',
      };
    },
    onRestartPreview: async (taskId) => {
      const restarted = await orchestration.restartTaskPreview(taskId, 'design-browser');
      return {
        status: restarted.status,
        message: restarted.url ? `Restarted preview at ${restarted.url}` : `Preview status: ${restarted.status}`,
      };
    },
  });

  // ---- Wave 2 Expansion Modules (Plugins & Remote SSH Workspaces) ----
  const pluginManager = new PluginManager(rawDb);
  registerPluginRoutes(app, {
    manager: pluginManager,
    resolveAuth: (req) => {
      if (!isOriginAllowed(req.headers.origin, req.headers.host)) return null;
      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      const identity = resolveBearerIdentity(token);
      if (!identity) return null;
      return { role: identity.role, actor: identity.displayName };
    },
  });

  const sshWorkspaceService = new SshWorkspaceService(rawDb);
  registerSshRoutes(app, {
    service: sshWorkspaceService,
    requireRead,
    requireEditor,
    getActor: (req) => {
      const id = (req as FastifyRequest & { authIdentity?: AuthIdentity }).authIdentity;
      return id?.displayName ?? 'system';
    },
  });

  if (existsSync(clientDistDir)) {
    await app.register(fastifyStatic, { root: clientDistDir, prefix: '/' });
    app.get('/join', async (_req, reply) => reply.sendFile('index.html'));
    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/api/')) {
        return reply.code(404).send({ error: `Route not found: ${req.method} ${req.url}` });
      }
      return reply.sendFile('index.html');
    });
  }

  return app;
}
