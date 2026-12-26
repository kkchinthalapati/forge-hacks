import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  CreateSshProfileRequest,
  PinHostKeyRequest,
  SshConnectRequest,
  SshExecRequest,
  UpdateSshProfileRequest,
} from '../../../../packages/protocol/src/sshWorkspaces.ts';
import { SshWorkspaceError, SshWorkspaceService } from './sshWorkspaceService.ts';

export interface SshRoutesDeps {
  service: SshWorkspaceService;
  requireRead?: (req: FastifyRequest, reply: FastifyReply) => Promise<void> | void;
  requireEditor?: (req: FastifyRequest, reply: FastifyReply) => Promise<void> | void;
  getActor?: (req: FastifyRequest) => string;
}

async function handleSshError(reply: FastifyReply, fn: () => Promise<unknown> | unknown): Promise<unknown> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SshWorkspaceError) {
      return reply.code(err.statusCode).send({
        error: err.message,
        code: err.code,
      });
    }
    throw err;
  }
}

export function registerSshRoutes(app: FastifyInstance, deps: SshRoutesDeps): void {
  const { service } = deps;
  const readHooks = deps.requireRead ? [deps.requireRead] : [];
  const editorHooks = deps.requireEditor ? [deps.requireEditor] : [];
  const actorOf = (req: FastifyRequest): string => (deps.getActor ? deps.getActor(req) : 'system');

  app.get('/api/ssh/status', { preHandler: readHooks }, async () => {
    const ssh = service.checkSshBinary();
    const profiles = service.listProfiles();
    return {
      ssh,
      profileCount: profiles.length,
      connectedCount: profiles.filter((p) => p.connectionState === 'connected').length,
      hostKeyErrorCount: profiles.filter((p) => p.connectionState === 'host-key-error').length,
    };
  });

  app.get('/api/ssh/profiles', { preHandler: readHooks }, async (req) => {
    const q = (req.query ?? {}) as { projectId?: string };
    return { profiles: service.listProfiles(q.projectId) };
  });

  app.get('/api/ssh/profiles/:id', { preHandler: readHooks }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const profile = service.getProfile(id);
    if (!profile) {
      return reply.code(404).send({ error: `SSH workspace profile not found: ${id}` });
    }
    return profile;
  });

  app.post('/api/ssh/profiles', { preHandler: editorHooks }, async (req, reply) => {
    return handleSshError(reply, () => {
      const body = (req.body ?? {}) as CreateSshProfileRequest;
      const profile = service.createProfile(body, actorOf(req));
      return reply.code(201).send(profile);
    });
  });

  app.patch('/api/ssh/profiles/:id', { preHandler: editorHooks }, async (req, reply) => {
    return handleSshError(reply, () => {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as UpdateSshProfileRequest;
      return service.updateProfile(id, body, actorOf(req));
    });
  });

  app.delete('/api/ssh/profiles/:id', { preHandler: editorHooks }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = service.deleteProfile(id, actorOf(req));
    if (!result.deleted) {
      return reply.code(404).send({ error: `SSH workspace profile not found: ${id}` });
    }
    return result;
  });

  app.post('/api/ssh/profiles/:id/pin-host-key', { preHandler: editorHooks }, async (req, reply) => {
    return handleSshError(reply, () => {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as PinHostKeyRequest;
      return service.pinHostKey(id, body.fingerprint, actorOf(req));
    });
  });

  app.post('/api/ssh/profiles/:id/connect', { preHandler: editorHooks }, async (req, reply) => {
    return handleSshError(reply, async () => {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as SshConnectRequest;
      return service.connect(id, {
        observedFingerprint: body.observedFingerprint,
        timeoutMs: body.timeoutMs,
        actor: actorOf(req),
      });
    });
  });

  app.post('/api/ssh/profiles/:id/reconnect', { preHandler: editorHooks }, async (req, reply) => {
    return handleSshError(reply, async () => {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as SshConnectRequest;
      return service.connect(id, {
        observedFingerprint: body.observedFingerprint,
        timeoutMs: body.timeoutMs,
        actor: actorOf(req),
      });
    });
  });

  app.post('/api/ssh/profiles/:id/disconnect', { preHandler: editorHooks }, async (req, reply) => {
    return handleSshError(reply, () => {
      const { id } = req.params as { id: string };
      return service.disconnect(id, actorOf(req));
    });
  });

  app.post('/api/ssh/profiles/:id/exec', { preHandler: editorHooks }, async (req, reply) => {
    return handleSshError(reply, async () => {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as SshExecRequest;
      return service.execCommand(id, body, actorOf(req));
    });
  });

  app.post('/api/ssh/exec/:execId/cancel', { preHandler: editorHooks }, async (req) => {
    const { execId } = req.params as { execId: string };
    return service.cancelExec(execId, actorOf(req));
  });

  app.get('/api/ssh/profiles/:id/history', { preHandler: readHooks }, async (req) => {
    const { id } = req.params as { id: string };
    const q = (req.query ?? {}) as { limit?: string };
    return { history: service.listExecHistory(id, q.limit ? Number(q.limit) : 50) };
  });

  app.get('/api/ssh/profiles/:id/audit', { preHandler: readHooks }, async (req) => {
    const { id } = req.params as { id: string };
    const q = (req.query ?? {}) as { limit?: string };
    return { entries: service.listAudit(id, q.limit ? Number(q.limit) : 100) };
  });
}
