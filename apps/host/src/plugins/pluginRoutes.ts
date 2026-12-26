import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  ApprovePluginPermissionsRequest,
  InstallPluginRequest,
  InvokePluginRequest,
  PluginRole,
  RevokePluginPermissionsRequest,
} from '../../../../packages/protocol/src/plugins.ts';
import { PluginError, PluginManager } from './pluginManager.ts';

export interface PluginRoutesDeps {
  manager: PluginManager;
  /** Resolves caller role from request; return null if unauthenticated. */
  resolveAuth?: (req: FastifyRequest) => { role: PluginRole; actor: string } | null;
}

function handleError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof PluginError) {
    return reply.code(err.statusCode).send({
      error: err.message,
      code: err.code,
      ...(err.details !== undefined ? { details: err.details } : {}),
    });
  }
  return reply.code(500).send({
    error: err instanceof Error ? err.message : 'Plugin subsystem error',
    code: 'INTERNAL_ERROR',
  });
}

export function registerPluginRoutes(app: FastifyInstance, deps: PluginRoutesDeps): void {
  const { manager, resolveAuth } = deps;

  const requireAuth = (req: FastifyRequest, reply: FastifyReply): { role: PluginRole; actor: string } | null => {
    if (!resolveAuth) {
      return { role: 'host', actor: 'host' };
    }
    const identity = resolveAuth(req);
    if (!identity) {
      reply.code(401).send({ error: 'Authentication required', code: 'UNAUTHORIZED' });
      return null;
    }
    return identity;
  };

  const requireHost = (req: FastifyRequest, reply: FastifyReply): { role: PluginRole; actor: string } | null => {
    const identity = requireAuth(req, reply);
    if (!identity) return null;
    if (identity.role !== 'host') {
      reply.code(403).send({
        error: `Role "${identity.role}" cannot manage or execute plugins; host role required`,
        code: 'ROLE_FORBIDDEN',
      });
      return null;
    }
    return identity;
  };

  app.get('/api/plugins/meta', async (_req, reply) => {
    return reply.send(manager.getMeta());
  });

  app.get<{ Querystring: { projectId?: string } }>('/api/plugins', async (req, reply) => {
    const identity = requireAuth(req, reply);
    if (!identity) return;
    try {
      return reply.send(manager.listPlugins(req.query.projectId ?? null));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.get<{ Querystring: { pluginId?: string; limit?: string } }>('/api/plugins/audit', async (req, reply) => {
    const identity = requireAuth(req, reply);
    if (!identity) return;
    try {
      const limit = Number(req.query.limit ?? 100);
      return reply.send(
        manager.listAudit({
          pluginId: req.query.pluginId,
          limit: Number.isFinite(limit) ? limit : 100,
        }),
      );
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/api/plugins/:id', async (req, reply) => {
    const identity = requireAuth(req, reply);
    if (!identity) return;
    try {
      return reply.send(manager.getPlugin(req.params.id));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>('/api/plugins/:id/audit', async (req, reply) => {
    const identity = requireAuth(req, reply);
    if (!identity) return;
    try {
      manager.getPlugin(req.params.id);
      const limit = Number(req.query.limit ?? 100);
      return reply.send(manager.listAudit({ pluginId: req.params.id, limit: Number.isFinite(limit) ? limit : 100 }));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.post<{ Body: InstallPluginRequest }>('/api/plugins/install', async (req, reply) => {
    const identity = requireHost(req, reply);
    if (!identity) return;
    try {
      const plugin = manager.installPlugin(req.body ?? ({} as InstallPluginRequest), identity.actor);
      return reply.code(201).send(plugin);
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.post<{ Params: { id: string }; Body: ApprovePluginPermissionsRequest }>(
    '/api/plugins/:id/approve',
    async (req, reply) => {
      const identity = requireHost(req, reply);
      if (!identity) return;
      try {
        return reply.send(
          manager.approvePermissions(req.params.id, req.body ?? ({} as ApprovePluginPermissionsRequest), identity.actor),
        );
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string }; Body: RevokePluginPermissionsRequest }>(
    '/api/plugins/:id/revoke',
    async (req, reply) => {
      const identity = requireHost(req, reply);
      if (!identity) return;
      try {
        return reply.send(manager.revokePermissions(req.params.id, req.body ?? {}, identity.actor));
      } catch (err) {
        return handleError(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>('/api/plugins/:id/enable', async (req, reply) => {
    const identity = requireHost(req, reply);
    if (!identity) return;
    try {
      return reply.send(manager.enablePlugin(req.params.id, identity.actor));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>('/api/plugins/:id/disable', async (req, reply) => {
    const identity = requireHost(req, reply);
    if (!identity) return;
    try {
      return reply.send(manager.disablePlugin(req.params.id, identity.actor));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>('/api/plugins/:id', async (req, reply) => {
    const identity = requireHost(req, reply);
    if (!identity) return;
    try {
      return reply.send(manager.removePlugin(req.params.id, identity.actor));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  app.post<{ Params: { id: string }; Body: InvokePluginRequest }>('/api/plugins/:id/invoke', async (req, reply) => {
    const identity = requireHost(req, reply);
    if (!identity) return;
    try {
      const res = await manager.invokePlugin(req.params.id, req.body ?? ({} as InvokePluginRequest), identity.actor);
      return reply.code(res.ok ? 200 : res.timedOut ? 504 : 422).send(res);
    } catch (err) {
      return handleError(reply, err);
    }
  });
}
