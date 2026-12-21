import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { existsSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import type {
  CreateContextRequest,
  CreateMissionRequest,
  CreateProjectRequest,
  DecideApprovalRequest,
  MergeTaskRequest,
  ResolveConflictRequest,
  SendMessageRequest,
  ServerEvent,
  UpdateTaskPlanRequest,
  VerifyConfig,
} from '@forge/protocol';
import { ForgeError, OrchestrationService } from './orchestration/orchestrationService.ts';
import { GitError } from './git/run.ts';
import { PathError } from './fs/pathGuard.ts';
import { OnboardingError, type OnboardingStore } from './verification/onboarding.ts';

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function safeCompare(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export interface ServerOptions {
  orchestration: OrchestrationService;
  ownerToken: string;
  clientDistDir: string;
  devMode?: boolean;
  allowedOrigins?: string[];
  /** Signup/onboarding store (Dev 4). Optional so existing tests/callers keep working. */
  onboarding?: OnboardingStore;
}

export async function createServer(opts: ServerOptions): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 4 * 1024 * 1024 });
  const { orchestration, ownerToken, clientDistDir, devMode = false } = opts;
  const sockets = new Set<{ send: (data: string) => void; readyState: number }>();

  const broadcast = (event: ServerEvent) => {
    const payload = JSON.stringify(event);
    for (const ws of sockets) {
      if (ws.readyState === 1) {
        try { ws.send(payload); } catch {}
      }
    }
  };

  orchestration.on('changed', (projectId, reason) => {
    broadcast({ type: 'state-changed', projectId, reason });
  });
  orchestration.on('output', (sessionId, chunk, seq) => {
    broadcast({ type: 'session-output', sessionId, chunk, seq });
  });
  orchestration.on('verificationProgress', (taskId, checkName, status) => {
    broadcast({ type: 'verification-progress', taskId, checkName, status });
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Content-Security-Policy', CSP);
    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    return payload;
  });

  app.setErrorHandler((err: unknown, _req, reply) => {
    if (err instanceof ForgeError || err instanceof GitError || err instanceof PathError || err instanceof OnboardingError) {
      return reply.code(err.statusCode).send({ error: err.message });
    }
    const message = err instanceof Error ? err.message : 'Internal server error';
    const statusCode = (err as { statusCode?: number })?.statusCode ?? 500;
    return reply.code(statusCode).send({ error: message });
  });

  await app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });

  // Strict origin/token guard
  const isOriginAllowed = (origin?: string): boolean => {
    if (!origin) return true;
    try {
      const u = new URL(origin);
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return true;
      if (devMode && u.hostname === 'localhost') return true;
      return (opts.allowedOrigins ?? []).includes(origin);
    } catch {
      return false;
    }
  };

  const requireOwner = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!isOriginAllowed(req.headers.origin)) {
      return reply.code(403).send({ error: 'Cross-origin request denied' });
    }
    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!token || !safeCompare(token, ownerToken)) {
      return reply.code(401).send({ error: 'Unauthorized — valid FORGE bearer token required' });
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

  // Health endpoint (public, no sensitive data)
  app.get('/api/health', async () => ({ status: 'ok', service: 'forge-hacks' }));

  // ---- Signup & onboarding (Dev 4) ----
  // Status/signup/update require the owner token; login exchanges
  // email+password for the owner token and is origin-checked + rate-limited.
  const onboarding = opts.onboarding;
  if (onboarding) {
    app.get('/api/onboarding/status', { preHandler: requireOwner }, async () => onboarding.status());

    app.post('/api/onboarding/signup', { preHandler: requireOwner }, async (req, reply) => {
      const status = onboarding.signup((req.body as Record<string, unknown> | undefined) ?? {});
      return reply.code(201).send(status);
    });

    app.post('/api/onboarding/login', async (req, reply) => {
      if (!isOriginAllowed(req.headers.origin)) {
        return reply.code(403).send({ error: 'Cross-origin request denied' });
      }
      const body = (req.body as { email?: unknown; password?: unknown } | undefined) ?? {};
      const account = onboarding.login(body.email, body.password, req.ip);
      return { token: ownerToken, account, onboarding: onboarding.status().onboarding };
    });

    app.patch('/api/onboarding', { preHandler: requireOwner }, async (req) => {
      return onboarding.update((req.body as Record<string, unknown> | undefined) ?? {});
    });
  }

  // WebSocket hub — requires first-message auth within 5s
  app.get('/ws', { websocket: true }, (socket) => {
    let authed = false;
    const timer = setTimeout(() => {
      if (!authed) socket.close(4001, 'Authentication timeout');
    }, 5000);

    socket.on('message', (raw: Buffer | string) => {
      let msg: { type?: string; token?: string; sessionId?: string; input?: string };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!authed) {
        if (msg.type === 'auth' && typeof msg.token === 'string' && safeCompare(msg.token, ownerToken)) {
          authed = true;
          clearTimeout(timer);
          sockets.add(socket);
          socket.send(JSON.stringify({ type: 'ready', serverTime: Date.now() } satisfies ServerEvent));
        } else {
          socket.close(4003, 'Invalid token');
        }
        return;
      }
      if (msg.type === 'stdin' && msg.sessionId && typeof msg.input === 'string') {
        orchestration.sessions.writeInput(msg.sessionId, msg.input);
      }
    });

    socket.on('close', () => {
      clearTimeout(timer);
      sockets.delete(socket);
    });
  });

  // ---- Authenticated Human API (/api/*) ----
  app.get('/api/snapshot', { preHandler: requireOwner }, async (req) => {
    const q = req.query as { projectId?: string };
    return orchestration.snapshot(q.projectId ?? null);
  });

  app.post('/api/projects', { preHandler: requireOwner }, async (req) => {
    return orchestration.addProject(req.body as CreateProjectRequest);
  });

  app.patch('/api/projects/:id/verify-config', { preHandler: requireOwner }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.updateProjectVerifyConfig(id, req.body as Partial<VerifyConfig>);
  });

  app.post('/api/missions', { preHandler: requireOwner }, async (req) => {
    return orchestration.createMission(req.body as CreateMissionRequest);
  });

  app.post('/api/missions/:id/approve', { preHandler: requireOwner }, async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body as { note?: string } | undefined) ?? {};
    return orchestration.approveMission(id, 'human', body.note);
  });

  app.post('/api/missions/:id/tasks', { preHandler: requireOwner }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.addManualTask(id, req.body as { title: string; description?: string; providerId?: string; ownedPaths?: string[]; dependsOn?: string[] });
  });

  app.patch('/api/tasks/:id', { preHandler: requireOwner }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.updateTask(id, req.body as UpdateTaskPlanRequest);
  });

  app.post('/api/tasks/:id/verify', { preHandler: requireOwner }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.triggerVerification(id, 'human');
  });

  app.post('/api/tasks/:id/stop', { preHandler: requireOwner }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.stopTask(id, 'human');
  });

  app.post('/api/tasks/:id/retry', { preHandler: requireOwner }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.retryTask(id, 'human');
  });

  app.get('/api/tasks/:id/review', { preHandler: requireOwner }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.reviewTask(id);
  });

  app.get('/api/tasks/:id/diff', { preHandler: requireOwner }, async (req) => {
    const { id } = req.params as { id: string };
    const q = req.query as { path?: string };
    if (!q.path) throw new ForgeError(400, 'Query parameter "path" is required');
    return orchestration.diffTaskFile(id, q.path);
  });

  app.post('/api/tasks/:id/merge', { preHandler: requireOwner }, async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body as MergeTaskRequest | undefined) ?? { confirm: false as unknown as true };
    return orchestration.mergeTask(id, body.confirm === true, body.commitMessage, 'human');
  });

  app.post('/api/conflicts/scan', { preHandler: requireOwner }, async (req) => {
    const body = (req.body as { projectId?: string } | undefined) ?? {};
    if (body.projectId) await orchestration.scanConflicts(body.projectId);
    return { ok: true };
  });

  app.post('/api/conflicts/:id/resolve', { preHandler: requireOwner }, async (req) => {
    const { id } = req.params as { id: string };
    await orchestration.resolveConflict(id, req.body as ResolveConflictRequest, 'human');
    return { ok: true };
  });

  app.post('/api/approvals/:id/decide', { preHandler: requireOwner }, async (req) => {
    const { id } = req.params as { id: string };
    return orchestration.decideApproval(id, req.body as DecideApprovalRequest, 'human');
  });

  app.post('/api/messages', { preHandler: requireOwner }, async (req) => {
    return orchestration.sendMessage(req.body as SendMessageRequest, { kind: 'human', id: 'owner', name: 'Human Lead' });
  });

  app.post('/api/context', { preHandler: requireOwner }, async (req) => {
    return orchestration.addContext(req.body as CreateContextRequest, 'human');
  });

  app.delete('/api/context/:id', { preHandler: requireOwner }, async (req) => {
    const { id } = req.params as { id: string };
    orchestration.deleteContext(id, 'human');
    return { ok: true };
  });

  app.post('/api/sessions/:id/stop', { preHandler: requireOwner }, async (req) => {
    const { id } = req.params as { id: string };
    return { stopped: orchestration.sessions.stop(id) };
  });

  // ---- Scoped Agent API (/api/agent/*) ----
  // Owner bearer tokens are intentionally rejected here; only per-session fa_ tokens work.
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
    return orchestration.db
      .listMessages(id.projectId)
      .filter((m) => m.toTarget === 'all' || m.toTarget === id.sessionId || (id.taskId && m.taskId === id.taskId));
  });

  app.post('/api/agent/send', async (req, reply) => {
    const id = requireAgent(req, reply);
    if (!id) return;
    const body = req.body as { to?: string; kind?: SendMessageRequest['kind']; body?: string };
    const session = orchestration.sessions.get(id.sessionId);
    return orchestration.sendMessage(
      {
        projectId: id.projectId,
        missionId: session?.missionId ?? null,
        taskId: id.taskId,
        toTarget: body.to ?? 'all',
        kind: body.kind ?? 'message',
        body: body.body ?? '',
      },
      { kind: 'agent', id: id.sessionId, name: session?.name ?? 'agent' },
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
  if (existsSync(clientDistDir)) {
    await app.register(fastifyStatic, { root: clientDistDir, prefix: '/' });
    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/api/')) {
        return reply.code(404).send({ error: `Route not found: ${req.method} ${req.url}` });
      }
      return reply.sendFile('index.html');
    });
  }

  return app;
}
