import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CreateConnectorRequest,
  CreateCustomAdapterRequest,
  CreateMcpServerRequest,
  CreateScheduleRequest,
  CreateWebhookRequest,
  RecordUsageRequest,
  RouteTaskRequest,
  RoutingPolicy,
  SessionSearchQuery,
  TrustMcpServerRequest,
  UpdateCustomAdapterRequest,
  UpdateMcpServerRequest,
  UpdateMissionBudgetRequest,
} from '../../../../packages/protocol/src/agentsAuto.ts';
import {
  AutomationService,
  initAutomationTables,
  type AutomationServiceOptions,
} from './automationService.ts';
import { initMcpTables, McpManager, type McpManagerOptions } from './mcpManager.ts';
import {
  AgentsAutoError,
  initProviderRegistryTables,
  ProviderRegistry,
  type ProviderRegistryOptions,
} from './providerRegistry.ts';
import {
  initRoutingBudgetTables,
  RoutingBudgetService,
} from './routingBudgetService.ts';
import {
  initSessionStoreTables,
  StructuredSessionStore,
  type AppendSessionEventInput,
  type RecordHandoffInput,
  type UpsertStructuredSessionInput,
} from './sessionStore.ts';

export interface AgentsAutoServices {
  providerRegistry: ProviderRegistry;
  routingBudget: RoutingBudgetService;
  mcpManager: McpManager;
  sessionStore: StructuredSessionStore;
  automationService: AutomationService;
}

export interface AgentsAutoServiceOptions {
  registry?: ProviderRegistryOptions;
  mcp?: McpManagerOptions;
  automation?: AutomationServiceOptions;
}

export function initAgentsAutoTables(db: DatabaseSync): void {
  initProviderRegistryTables(db);
  initRoutingBudgetTables(db);
  initMcpTables(db);
  initSessionStoreTables(db);
  initAutomationTables(db);
}

export function createAgentsAutoServices(
  db: DatabaseSync,
  opts: AgentsAutoServiceOptions = {},
): AgentsAutoServices {
  initAgentsAutoTables(db);
  const providerRegistry = new ProviderRegistry(db, opts.registry);
  let automationRef: AutomationService | null = null;
  const routingBudget = new RoutingBudgetService(db, providerRegistry, {
    getActiveRunCount: (missionId) => automationRef?.countActiveRuns(missionId) ?? 0,
  });
  const mcpManager = new McpManager(db, opts.mcp);
  const sessionStore = new StructuredSessionStore(db, providerRegistry);
  const automationService = new AutomationService(db, providerRegistry, routingBudget, opts.automation);
  automationRef = automationService;

  return {
    providerRegistry,
    routingBudget,
    mcpManager,
    sessionStore,
    automationService,
  };
}

export interface AgentsAutoIdentity {
  role: 'host' | 'editor' | 'viewer' | 'owner' | 'member';
  displayName: string;
}

export interface AgentsAutoRouteDeps {
  services: AgentsAutoServices;
  /** Optional auth resolver matching host server.ts (returns null if unauthorized). */
  requireAuth?: (req: FastifyRequest, reply: FastifyReply) => Promise<AgentsAutoIdentity | null>;
}

function isHost(role: AgentsAutoIdentity['role']): boolean {
  return role === 'host' || role === 'owner';
}

function canMutate(role: AgentsAutoIdentity['role']): boolean {
  return role === 'host' || role === 'owner' || role === 'editor' || role === 'member';
}

export function registerAgentsAutoRoutes(app: FastifyInstance, deps: AgentsAutoRouteDeps): void {
  const { services } = deps;
  const { providerRegistry, routingBudget, mcpManager, sessionStore, automationService } = services;

  const ensureAuth = async (
    req: FastifyRequest,
    reply: FastifyReply,
    level: 'read' | 'edit' | 'host',
  ): Promise<AgentsAutoIdentity | null> => {
    if (!deps.requireAuth) {
      return { role: 'host', displayName: 'local-host' };
    }
    const id = await deps.requireAuth(req, reply);
    if (!id) return null;
    if (level === 'host' && !isHost(id.role)) {
      void reply.code(403).send({ error: 'Host role required for this action.' });
      return null;
    }
    if (level === 'edit' && !canMutate(id.role)) {
      void reply.code(403).send({ error: 'Read-only viewer role cannot modify automation state.' });
      return null;
    }
    return id;
  };

  const handleError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof AgentsAutoError) {
      return reply.code(err.statusCode).send({ error: err.message });
    }
    const message = err instanceof Error ? err.message : 'Internal server error';
    return reply.code(500).send({ error: message });
  };

  const wrap =
    (level: 'read' | 'edit' | 'host', fn: (req: FastifyRequest, reply: FastifyReply, id: AgentsAutoIdentity) => Promise<unknown> | unknown) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const id = await ensureAuth(req, reply, level);
      if (!id) return;
      try {
        return await fn(req, reply, id);
      } catch (err) {
        return handleError(reply, err);
      }
    };

  // ---- Providers & Custom CLI Adapters ----

  app.get('/api/agents-auto/providers', wrap('read', async (req) => {
    const q = req.query as { includeSimulator?: string };
    const includeSimulator = q.includeSimulator !== '0' && q.includeSimulator !== 'false';
    const providers = await providerRegistry.listProviders({ includeSimulator });
    return { providers };
  }));

  app.get('/api/agents-auto/adapters', wrap('read', async () => {
    return { adapters: providerRegistry.listCustomAdapters() };
  }));

  app.post('/api/agents-auto/adapters', wrap('edit', async (req, reply) => {
    const adapter = providerRegistry.createCustomAdapter(req.body as CreateCustomAdapterRequest);
    return reply.code(201).send({ adapter });
  }));

  app.patch('/api/agents-auto/adapters/:id', wrap('edit', async (req) => {
    const { id } = req.params as { id: string };
    const adapter = providerRegistry.updateCustomAdapter(id, req.body as UpdateCustomAdapterRequest);
    return { adapter };
  }));

  app.delete('/api/agents-auto/adapters/:id', wrap('edit', async (req, reply) => {
    const { id } = req.params as { id: string };
    const deleted = providerRegistry.deleteCustomAdapter(id);
    if (!deleted) return reply.code(404).send({ error: `Custom adapter not found: ${id}` });
    return { deleted: true };
  }));

  // ---- Routing, Usage Ledger & Mission Budgets ----

  app.get('/api/agents-auto/routing/policy', wrap('read', async (req, reply) => {
    const { projectId } = req.query as { projectId?: string };
    if (!projectId) return reply.code(400).send({ error: 'projectId is required.' });
    return { policy: routingBudget.getPolicy(projectId) };
  }));

  app.put('/api/agents-auto/routing/policy', wrap('edit', async (req, reply) => {
    const body = req.body as Partial<RoutingPolicy> & { projectId?: string };
    if (!body.projectId) return reply.code(400).send({ error: 'projectId is required.' });
    return { policy: routingBudget.setPolicy(body.projectId, body) };
  }));

  app.post('/api/agents-auto/routing/decide', wrap('edit', async (req, _reply, id) => {
    const decision = await routingBudget.routeTask(req.body as RouteTaskRequest, id.displayName);
    return { decision };
  }));

  app.get('/api/agents-auto/routing/decisions', wrap('read', async (req) => {
    const { projectId, limit } = req.query as { projectId?: string; limit?: string };
    return { decisions: routingBudget.listDecisions(projectId, limit ? Number(limit) : 100) };
  }));

  app.get('/api/agents-auto/usage', wrap('read', async (req) => {
    const { projectId, missionId, limit } = req.query as { projectId?: string; missionId?: string; limit?: string };
    return { entries: routingBudget.listUsage({ projectId, missionId, limit: limit ? Number(limit) : 200 }) };
  }));

  app.post('/api/agents-auto/usage', wrap('edit', async (req, reply) => {
    const entry = routingBudget.recordUsage(req.body as RecordUsageRequest);
    return reply.code(201).send({ entry });
  }));

  app.get('/api/agents-auto/budgets/:missionId', wrap('read', async (req) => {
    const { missionId } = req.params as { missionId: string };
    const { projectId } = req.query as { projectId?: string };
    const budget = routingBudget.getBudget(missionId, projectId ?? '');
    const usage = routingBudget.computeBudgetUsage(missionId, automationService.countActiveRuns(missionId));
    return { budget, usage };
  }));

  app.put('/api/agents-auto/budgets/:missionId', wrap('edit', async (req) => {
    const { missionId } = req.params as { missionId: string };
    const budget = routingBudget.upsertBudget(missionId, req.body as UpdateMissionBudgetRequest);
    const usage = routingBudget.computeBudgetUsage(missionId, automationService.countActiveRuns(missionId));
    return { budget, usage };
  }));

  app.post('/api/agents-auto/budgets/:missionId/resume', wrap('host', async (req, _reply, id) => {
    const { missionId } = req.params as { missionId: string };
    const budget = routingBudget.resumeBudget(missionId, id.displayName);
    const usage = routingBudget.computeBudgetUsage(missionId, automationService.countActiveRuns(missionId));
    return { budget, usage };
  }));

  // ---- MCP Server Management ----

  app.get('/api/agents-auto/mcp', wrap('read', async (req) => {
    const { projectId } = req.query as { projectId?: string };
    return { servers: mcpManager.listServers(projectId) };
  }));

  app.post('/api/agents-auto/mcp', wrap('edit', async (req, reply) => {
    const server = mcpManager.createServer(req.body as CreateMcpServerRequest);
    return reply.code(201).send({ server });
  }));

  app.patch('/api/agents-auto/mcp/:id', wrap('edit', async (req) => {
    const { id } = req.params as { id: string };
    return { server: mcpManager.updateServer(id, req.body as UpdateMcpServerRequest) };
  }));

  app.post('/api/agents-auto/mcp/:id/trust', wrap('host', async (req, _reply, id) => {
    const { id: serverId } = req.params as { id: string };
    const body = req.body as TrustMcpServerRequest;
    const server = mcpManager.decideTrust(serverId, body.decision === 'rejected' ? 'rejected' : 'approved', id.displayName);
    return { server };
  }));

  app.post('/api/agents-auto/mcp/:id/enable', wrap('edit', async (req) => {
    const { id } = req.params as { id: string };
    return { server: mcpManager.enableServer(id) };
  }));

  app.post('/api/agents-auto/mcp/:id/disable', wrap('edit', async (req) => {
    const { id } = req.params as { id: string };
    return { server: mcpManager.disableServer(id) };
  }));

  app.post('/api/agents-auto/mcp/:id/probe', wrap('edit', async (req) => {
    const { id } = req.params as { id: string };
    return { server: await mcpManager.probe(id) };
  }));

  app.delete('/api/agents-auto/mcp/:id', wrap('edit', async (req, reply) => {
    const { id } = req.params as { id: string };
    const deleted = mcpManager.removeServer(id);
    if (!deleted) return reply.code(404).send({ error: `MCP server not found: ${id}` });
    return { deleted: true };
  }));

  // ---- Structured Sessions, Search, Retention & Handoffs ----

  app.get('/api/agents-auto/sessions', wrap('read', async (req) => {
    const { projectId, limit } = req.query as { projectId?: string; limit?: string };
    return { sessions: sessionStore.listSessions(projectId, limit ? Number(limit) : 100) };
  }));

  app.post('/api/agents-auto/sessions', wrap('edit', async (req, reply) => {
    const session = sessionStore.upsertSession(req.body as UpsertStructuredSessionInput);
    return reply.code(201).send({ session });
  }));

  app.get('/api/agents-auto/sessions/search', wrap('read', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const query: SessionSearchQuery = {
      projectId: q.projectId,
      query: q.query,
      toolName: q.toolName,
      providerId: q.providerId,
      taskId: q.taskId,
      fromTs: q.fromTs ? Number(q.fromTs) : undefined,
      toTs: q.toTs ? Number(q.toTs) : undefined,
      limit: q.limit ? Number(q.limit) : undefined,
    };
    return { events: sessionStore.searchHistory(query) };
  }));

  app.get('/api/agents-auto/sessions/retention', wrap('read', async () => {
    return { policy: sessionStore.getRetentionPolicy() };
  }));

  app.put('/api/agents-auto/sessions/retention', wrap('host', async (req) => {
    const body = req.body as { maxAgeDays?: number; maxSessions?: number };
    return { policy: sessionStore.setRetentionPolicy(body) };
  }));

  app.post('/api/agents-auto/sessions/prune', wrap('host', async () => {
    return { result: sessionStore.pruneSessions() };
  }));

  app.get('/api/agents-auto/sessions/handoffs', wrap('read', async (req) => {
    const { projectId, sessionId } = req.query as { projectId?: string; sessionId?: string };
    return { handoffs: sessionStore.listHandoffs(projectId, sessionId) };
  }));

  app.get('/api/agents-auto/sessions/:id/control', wrap('read', async (req) => {
    const { id } = req.params as { id: string };
    return { control: sessionStore.getControlDescriptor(id) };
  }));

  app.get('/api/agents-auto/sessions/:id/events', wrap('read', async (req) => {
    const { id } = req.params as { id: string };
    const { limit } = req.query as { limit?: string };
    return { events: sessionStore.listEvents(id, limit ? Number(limit) : 200) };
  }));

  app.post('/api/agents-auto/sessions/:id/events', wrap('edit', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as Omit<AppendSessionEventInput, 'sessionId'>;
    const event = sessionStore.appendEvent({ ...body, sessionId: id });
    return reply.code(201).send({ event });
  }));

  app.post('/api/agents-auto/sessions/:id/handoffs', wrap('edit', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as Omit<RecordHandoffInput, 'sessionId'>;
    const handoff = sessionStore.recordHandoff({ ...body, sessionId: id });
    return reply.code(201).send({ handoff });
  }));

  // ---- Schedules ----

  app.get('/api/agents-auto/schedules', wrap('read', async (req) => {
    const { projectId } = req.query as { projectId?: string };
    return { schedules: automationService.listSchedules(projectId) };
  }));

  app.post('/api/agents-auto/schedules', wrap('edit', async (req, reply, id) => {
    const schedule = automationService.createSchedule(req.body as CreateScheduleRequest, id.displayName);
    return reply.code(201).send({ schedule });
  }));

  app.patch('/api/agents-auto/schedules/:id', wrap('edit', async (req) => {
    const { id } = req.params as { id: string };
    return { schedule: automationService.updateSchedule(id, req.body as Partial<CreateScheduleRequest>) };
  }));

  app.delete('/api/agents-auto/schedules/:id', wrap('edit', async (req, reply) => {
    const { id } = req.params as { id: string };
    const deleted = automationService.deleteSchedule(id);
    if (!deleted) return reply.code(404).send({ error: `Schedule not found: ${id}` });
    return { deleted: true };
  }));

  app.post('/api/agents-auto/schedules/tick', wrap('edit', async () => {
    const results = await automationService.evaluateDueSchedules();
    return { results };
  }));

  // ---- Webhooks (raw-body HMAC verification inside encapsulated plugin) ----

  app.get('/api/agents-auto/webhooks', wrap('read', async (req) => {
    const { projectId } = req.query as { projectId?: string };
    return { webhooks: automationService.listWebhooks(projectId) };
  }));

  app.post('/api/agents-auto/webhooks', wrap('edit', async (req, reply) => {
    const webhook = automationService.createWebhook(req.body as CreateWebhookRequest);
    return reply.code(201).send({ webhook });
  }));

  app.delete('/api/agents-auto/webhooks/:id', wrap('edit', async (req, reply) => {
    const { id } = req.params as { id: string };
    const deleted = automationService.deleteWebhook(id);
    if (!deleted) return reply.code(404).send({ error: `Webhook not found: ${id}` });
    return { deleted: true };
  }));

  void app.register(async (sub) => {
    sub.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });

    sub.post('/api/agents-auto/webhooks/:id/deliver', async (req, reply) => {
      try {
        const { id } = req.params as { id: string };
        const rawBody = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}), 'utf8');
        const sig = (req.headers['x-forge-signature-256'] ?? req.headers['x-hub-signature-256']) as string | undefined;
        const deliveryId = (req.headers['x-forge-delivery'] ?? req.headers['x-github-delivery']) as string | undefined;
        const eventType = (req.headers['x-forge-event'] ?? req.headers['x-github-event']) as string | undefined;
        const result = await automationService.processWebhookDelivery({
          webhookId: id,
          rawBody,
          signatureHeader: sig,
          deliveryId,
          eventType,
        });
        if (!result.signatureValid && !result.duplicate) {
          return reply.code(401).send(result);
        }
        return reply.code(result.duplicate ? 200 : 202).send(result);
      } catch (err) {
        return handleError(reply, err);
      }
    });
  });

  // ---- Connectors & GitHub Intake ----

  app.get('/api/agents-auto/connectors', wrap('read', async (req) => {
    const { projectId } = req.query as { projectId?: string };
    return { connectors: automationService.listConnectors(projectId) };
  }));

  app.post('/api/agents-auto/connectors', wrap('edit', async (req, reply) => {
    const connector = automationService.createConnector(req.body as CreateConnectorRequest);
    return reply.code(201).send({ connector });
  }));

  app.patch('/api/agents-auto/connectors/:id', wrap('edit', async (req) => {
    const { id } = req.params as { id: string };
    return { connector: automationService.updateConnector(id, req.body as Partial<CreateConnectorRequest>) };
  }));

  app.delete('/api/agents-auto/connectors/:id', wrap('edit', async (req, reply) => {
    const { id } = req.params as { id: string };
    const deleted = automationService.deleteConnector(id);
    if (!deleted) return reply.code(404).send({ error: `Connector not found: ${id}` });
    return { deleted: true };
  }));

  app.post('/api/agents-auto/connectors/:id/intake', wrap('edit', async (req) => {
    const { id } = req.params as { id: string };
    return await automationService.fetchGitHubIntake(id);
  }));

  // ---- Automation Runs ----

  app.get('/api/agents-auto/runs', wrap('read', async (req) => {
    const { projectId, missionId, limit } = req.query as { projectId?: string; missionId?: string; limit?: string };
    return { runs: automationService.listRuns({ projectId, missionId, limit: limit ? Number(limit) : 100 }) };
  }));

  app.post('/api/agents-auto/runs/:id/approve', wrap('host', async (req, _reply, id) => {
    const { id: runId } = req.params as { id: string };
    return { run: await automationService.approveRun(runId, id.displayName) };
  }));

  app.post('/api/agents-auto/runs/:id/cancel', wrap('edit', async (req) => {
    const { id } = req.params as { id: string };
    return { run: automationService.cancelRun(id) };
  }));
}
