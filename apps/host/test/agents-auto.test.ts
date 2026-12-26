import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createAgentsAutoServices,
  registerAgentsAutoRoutes,
  type AgentsAutoServices,
} from '../src/automation/agentsAutoRoutes.ts';
import { computeNextRunAt, verifyWebhookHmac } from '../src/automation/automationService.ts';
import type { ProviderProbeSnapshot } from '../src/automation/providerRegistry.ts';

const FAKE_API_KEY = ['sk', '12345678901234567890123456'].join('-');
const FAKE_SHORT_KEY = ['sk', '123456789012345678901234'].join('-');

function makeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  return db;
}

function sign(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

describe('Workstream 3: Agents, Routing, Budgets, MCP & Automations', () => {
  let db: DatabaseSync;
  let services: AgentsAutoServices;
  let probeMap: Record<string, ProviderProbeSnapshot>;
  let env: NodeJS.ProcessEnv;
  const dispatchedRuns: string[] = [];

  beforeEach(() => {
    db = makeDb();
    dispatchedRuns.length = 0;
    env = {
      WEBHOOK_TEST_SECRET: 'super-secret-hmac-key-for-tests',
      GH_TOKEN: '',
    };
    probeMap = {
      claude: {
        resolvedPath: '/usr/bin/claude',
        version: '1.2.3',
        authProbe: { ok: true, output: JSON.stringify({ loggedIn: true, authMethod: 'oauth' }) },
      },
      codex: {
        resolvedPath: '/usr/bin/codex',
        version: '0.5.0',
        authProbe: { ok: false, output: 'not logged in' },
      },
      gemini: {
        resolvedPath: null,
        version: null,
      },
      agy: {
        resolvedPath: '/usr/bin/agy',
        version: '2.0.0',
        authenticated: true,
        statusOverride: 'authenticated',
        detailOverride: 'Authenticated via local credential store.',
      },
      copilot: {
        resolvedPath: null,
        version: null,
      },
    };

    services = createAgentsAutoServices(db, {
      registry: {
        env,
        probe: async ({ id }) => probeMap[id] ?? { resolvedPath: null, version: null },
      },
      mcp: {
        probeServer: async (server) => ({
          status: 'ready',
          tools: [{ name: `${server.name}_ping`, description: 'Real test probe tool' }],
        }),
      },
      automation: {
        env,
        onDispatchRun: async (run) => {
          dispatchedRuns.push(run.id);
          return { summary: `Dispatched: ${run.summary}` };
        },
        execGh: async () => ({ ok: false, stdout: '', stderr: 'gh not logged in' }),
      },
    });
  });

  afterEach(() => {
    db.close();
  });

  it('reports honest provider readiness states and blocks silent simulator fallback', async () => {
    const providers = await services.providerRegistry.listProviders({ includeSimulator: true });
    const byId = new Map(providers.map((p) => [p.id, p]));

    expect(byId.get('claude')?.status).toBe('ready');
    expect(byId.get('claude')?.authenticated).toBe(true);
    expect(byId.get('codex')?.status).toBe('installed');
    expect(byId.get('codex')?.authenticated).toBe(false);
    expect(byId.get('gemini')?.status).toBe('unavailable');
    expect(byId.get('agy')?.status).toBe('authenticated');
    expect(byId.get('simulator')?.status).toBe('simulator');

    // Explicit opt-in required for simulator.
    await expect(
      services.providerRegistry.assertProviderUsable('simulator', { allowSimulator: false }),
    ).rejects.toThrow(/explicit opt-in/i);

    const sim = await services.providerRegistry.assertProviderUsable('simulator', { allowSimulator: true });
    expect(sim.isSimulator).toBe(true);

    // Unavailable real provider must fail instead of silently substituting simulator.
    await expect(
      services.providerRegistry.assertProviderUsable('gemini', { allowSimulator: false }),
    ).rejects.toThrow(/unavailable/i);

    // Honest resume recovery descriptors.
    expect(services.providerRegistry.describeRecovery('claude', true).mode).toBe('native-resume');
    expect(services.providerRegistry.describeRecovery('claude', false).mode).toBe('fresh-relaunch');
    expect(services.providerRegistry.describeRecovery('gemini', true).mode).toBe('fresh-relaunch');
  });

  it('persists custom CLI adapters with explicit permissions and rejects raw secret env assignments', () => {
    const created = services.providerRegistry.createCustomAdapter({
      id: 'local-coder',
      name: 'Local Coder',
      command: 'local-coder-bin',
      capabilities: ['code', 'fast'],
      allowedEnvKeys: ['LOCAL_CODER_KEY'],
      permissions: {
        allowNetwork: false,
        allowShell: true,
        allowFileWrite: true,
        ownedPathsOnly: true,
      },
      supportsResume: true,
      resumeHint: 'local-coder --resume <session-id>',
    });

    expect(created.permissions.allowNetwork).toBe(false);
    expect(created.permissions.ownedPathsOnly).toBe(true);
    expect(created.capabilities).toContain('resume');

    const fetched = services.providerRegistry.getCustomAdapter('local-coder');
    expect(fetched?.name).toBe('Local Coder');

    expect(() =>
      services.providerRegistry.createCustomAdapter({
        id: 'bad-env',
        name: 'Bad Env',
        command: 'echo',
        allowedEnvKeys: [`API_KEY=${FAKE_API_KEY}`],
        permissions: { allowNetwork: false, allowShell: false, allowFileWrite: false, ownedPathsOnly: true },
      }),
    ).toThrow(/variable names only/i);

    expect(services.providerRegistry.deleteCustomAdapter('local-coder')).toBe(true);
    expect(services.providerRegistry.getCustomAdapter('local-coder')).toBeNull();
  });

  it('routes tasks by capabilities, supports manual overrides, persists decisions, and refuses silent fallback', async () => {
    const d1 = await services.routingBudget.routeTask({
      projectId: 'proj-1',
      missionId: 'mis-1',
      requiredTags: ['code', 'resume'],
    });
    expect(d1.selectedProviderId).toBe('claude');
    expect(d1.override).toBe(false);

    // Override to authenticated real provider.
    const d2 = await services.routingBudget.routeTask(
      {
        projectId: 'proj-1',
        requiredTags: ['code'],
        overrideProviderId: 'agy',
        reason: 'Manual preference',
      },
      'host-user',
    );
    expect(d2.selectedProviderId).toBe('agy');
    expect(d2.override).toBe(true);

    // Make all real providers unavailable -> routing must fail instead of silently picking simulator.
    probeMap.claude = { resolvedPath: null, version: null };
    probeMap.agy = { resolvedPath: null, version: null };
    await expect(
      services.routingBudget.routeTask({
        projectId: 'proj-1',
        requiredTags: ['code'],
        allowSimulator: false,
      }),
    ).rejects.toThrow(/silent simulator fallback is disabled/i);

    const d3 = await services.routingBudget.routeTask({
      projectId: 'proj-1',
      requiredTags: ['code'],
      allowSimulator: true,
    });
    expect(d3.selectedProviderId).toBe('simulator');

    const decisions = services.routingBudget.listDecisions('proj-1');
    expect(decisions.length).toBe(3);
  });

  it('marks unavailable usage as unknown (never 0) and auto-pauses missions when budgets are exceeded', () => {
    services.routingBudget.upsertBudget('mis-budget', {
      projectId: 'proj-1',
      maxCostUsd: 0.5,
      maxTokens: 1000,
      maxConcurrentRuns: 2,
    });

    // Record unknown usage first -> reported sums must remain null, never 0!
    const unknown = services.routingBudget.recordUsage({
      projectId: 'proj-1',
      missionId: 'mis-budget',
      providerId: 'claude',
    });
    expect(unknown.status).toBe('unknown');
    expect(unknown.costUsd).toBeNull();
    expect(unknown.totalTokens).toBeNull();

    const usageBefore = services.routingBudget.computeBudgetUsage('mis-budget');
    expect(usageBefore.reportedCostUsd).toBeNull();
    expect(usageBefore.reportedTotalTokens).toBeNull();
    expect(usageBefore.unknownEntriesCount).toBe(1);

    // Exceed cost limit -> mission auto-pauses and requires explicit approval to resume.
    const reported = services.routingBudget.recordUsage({
      projectId: 'proj-1',
      missionId: 'mis-budget',
      providerId: 'claude',
      inputTokens: 400,
      outputTokens: 300,
      costUsd: 0.75,
    });
    expect(reported.status).toBe('reported');
    expect(reported.totalTokens).toBe(700);

    const evalAfter = services.routingBudget.evaluateBudget('mis-budget');
    expect(evalAfter.allowed).toBe(false);
    expect(evalAfter.paused).toBe(true);
    expect(evalAfter.budget.approvalRequiredToResume).toBe(true);

    const resumed = services.routingBudget.resumeBudget('mis-budget', 'host-owner');
    expect(resumed.paused).toBe(false);
    expect(resumed.approvedBy).toBe('host-owner');
  });

  it('enforces MCP trust gate, secret redaction, probe/enable/disable/remove, and invalidates trust on edit', async () => {
    // Reject raw env secret map.
    expect(() =>
      services.mcpManager.createServer({
        scope: 'project',
        projectId: 'proj-1',
        name: 'Bad',
        transport: 'stdio',
        command: 'node',
        ...({ envValues: { SECRET: FAKE_SHORT_KEY } } as object),
      }),
    ).toThrow(/envValues/i);

    const server = services.mcpManager.createServer({
      scope: 'project',
      projectId: 'proj-1',
      name: 'docs-server',
      transport: 'stdio',
      command: 'node',
      args: [`--token=${FAKE_API_KEY}`],
      envKeys: ['DOCS_API_KEY'],
    });

    expect(server.trustStatus).toBe('pending-trust');
    expect(server.enabled).toBe(false);
    expect(server.args[0]).toContain('[redacted]');
    expect(server.args[0]).not.toContain('sk-1234567890');

    // Cannot enable or probe while pending-trust.
    expect(() => services.mcpManager.enableServer(server.id)).toThrow(/trust approval/i);
    await expect(services.mcpManager.probe(server.id)).rejects.toThrow(/trust approval/i);

    // Explicit host trust approval unlocks enable and probe.
    const approved = services.mcpManager.decideTrust(server.id, 'approved', 'host-owner');
    expect(approved.trustStatus).toBe('approved');
    const enabled = services.mcpManager.enableServer(server.id);
    expect(enabled.enabled).toBe(true);
    const probed = await services.mcpManager.probe(server.id);
    expect(probed.healthStatus).toBe('ready');
    expect(probed.discoveredTools.length).toBe(1);

    // Changing args resets trust back to pending-trust.
    const edited = services.mcpManager.updateServer(server.id, { args: ['server.mjs'] });
    expect(edited.trustStatus).toBe('pending-trust');
    expect(edited.enabled).toBe(false);
    expect(edited.discoveredTools).toEqual([]);

    const disabled = services.mcpManager.disableServer(server.id);
    expect(disabled.healthStatus).toBe('disabled');
    expect(services.mcpManager.removeServer(server.id)).toBe(true);
    expect(services.mcpManager.getServer(server.id)).toBeNull();
  });

  it('stores searchable redacted session history, computes control descriptors, prunes by retention, and records handoffs', () => {
    const oldTs = Date.now() - 40 * 86_400_000;
    const recentTs = Date.now() - 1000;

    services.sessionStore.upsertSession({
      id: 'sess-old',
      projectId: 'proj-1',
      taskId: 'task-1',
      name: 'Old Session',
      providerId: 'gemini',
      state: 'completed',
      startedAt: oldTs,
      endedAt: oldTs + 10_000,
    });
    services.sessionStore.appendEvent({
      sessionId: 'sess-old',
      eventType: 'tool-call',
      role: 'tool',
      toolName: 'read_file',
      text: `Read config with key ${FAKE_API_KEY}`,
      createdAt: oldTs + 100,
    });

    services.sessionStore.upsertSession({
      id: 'sess-claude',
      projectId: 'proj-1',
      taskId: 'task-2',
      name: 'Active Claude Session',
      providerId: 'claude',
      providerSessionId: 'cl-native-99',
      state: 'stopped',
      startedAt: recentTs,
      endedAt: recentTs + 500,
    });
    services.sessionStore.appendEvent({
      sessionId: 'sess-claude',
      eventType: 'tool-result',
      role: 'tool',
      toolName: 'grep_search',
      text: 'Found billing webhook handler',
      createdAt: recentTs + 100,
    });

    const redactedSearch = services.sessionStore.searchHistory({ toolName: 'read_file' });
    expect(redactedSearch.length).toBe(1);
    expect(redactedSearch[0]!.text).toContain('[redacted]');
    expect(redactedSearch[0]!.text).not.toContain('sk-1234567890');

    const byQuery = services.sessionStore.searchHistory({ query: 'webhook', providerId: 'claude' });
    expect(byQuery.length).toBe(1);
    expect(byQuery[0]!.sessionId).toBe('sess-claude');

    const ctrl = services.sessionStore.getControlDescriptor('sess-claude');
    expect(ctrl.mode).toBe('native-resume');
    expect(ctrl.canResume).toBe(true);
    expect(ctrl.resumeCommandHint).toContain('cl-native-99');

    const handoff = services.sessionStore.recordHandoff({
      sessionId: 'sess-claude',
      kind: 'human-takeover',
      fromActor: 'claude-agent',
      toActor: 'owner',
      summary: 'Taking over merge conflict resolution.',
    });
    expect(handoff.kind).toBe('human-takeover');
    expect(services.sessionStore.listHandoffs('proj-1', 'sess-claude').length).toBe(1);

    services.sessionStore.setRetentionPolicy({ maxAgeDays: 30, maxSessions: 10 });
    const pruned = services.sessionStore.pruneSessions();
    expect(pruned.prunedSessions).toBe(1);
    expect(pruned.prunedEvents).toBe(1);
    expect(services.sessionStore.getSession('sess-old')).toBeNull();
    expect(services.sessionStore.getSession('sess-claude')).not.toBeNull();
  });

  it('handles schedule next-run, missed-run policies, webhook HMAC + deduplication, budget & approval gates, and honest intake', async () => {
    // 1. Cron next-run computation (strictly after fromMs in UTC).
    const base = Date.parse('2026-01-01T10:15:30Z');
    const nextCron = computeNextRunAt('cron', '30 * * * *', 'UTC', base);
    expect(new Date(nextCron).toISOString()).toBe('2026-01-01T10:30:00.000Z');

    // 2. Interval schedule with missed-run policy 'skip'.
    const start = Date.parse('2026-01-01T00:00:00Z');
    const sched = services.automationService.createSchedule(
      {
        projectId: 'proj-1',
        name: 'Hourly check',
        kind: 'interval',
        expression: 'every 1h',
        timezone: 'UTC',
        missedRunPolicy: 'skip',
        requiresApproval: false,
        prompt: 'Check CI status',
      },
      'host',
      start,
    );
    expect(sched.nextRunAt).toBe(start + 3_600_000);

    const skipped = await services.automationService.evaluateDueSchedules(start + 4 * 3_600_000);
    expect(skipped[0]?.action).toBe('skipped');

    // 3. Webhook HMAC verification + idempotency deduplication + approval gate.
    const webhook = services.automationService.createWebhook({
      projectId: 'proj-1',
      missionId: 'mis-hook',
      name: 'GitHub Hook',
      secretEnvKey: 'WEBHOOK_TEST_SECRET',
      eventFilter: 'issues',
      requiresApproval: true,
      promptTemplate: 'Triage issue',
    });

    const payload = JSON.stringify({ action: 'opened', number: 42 });
    expect(verifyWebhookHmac(payload, sign(payload, env.WEBHOOK_TEST_SECRET!), env.WEBHOOK_TEST_SECRET!)).toBe(true);
    expect(verifyWebhookHmac(payload, sign(payload, 'wrong-secret'), env.WEBHOOK_TEST_SECRET!)).toBe(false);

    const badSig = await services.automationService.processWebhookDelivery({
      webhookId: webhook.id,
      rawBody: payload,
      signatureHeader: sign(payload, 'wrong-secret'),
      deliveryId: 'del-bad',
      eventType: 'issues',
    });
    expect(badSig.accepted).toBe(false);
    expect(badSig.signatureValid).toBe(false);

    const okDelivery = await services.automationService.processWebhookDelivery({
      webhookId: webhook.id,
      rawBody: payload,
      signatureHeader: sign(payload, env.WEBHOOK_TEST_SECRET!),
      deliveryId: 'del-1',
      eventType: 'issues',
    });
    expect(okDelivery.accepted).toBe(true);
    expect(okDelivery.run?.status).toBe('pending-approval');
    expect(dispatchedRuns.length).toBe(0);

    // Duplicate deliveryId must be ignored idempotently.
    const dup = await services.automationService.processWebhookDelivery({
      webhookId: webhook.id,
      rawBody: payload,
      signatureHeader: sign(payload, env.WEBHOOK_TEST_SECRET!),
      deliveryId: 'del-1',
      eventType: 'issues',
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.accepted).toBe(false);

    // Approving the run dispatches it.
    const approvedRun = await services.automationService.approveRun(okDelivery.run!.id, 'host-owner');
    expect(approvedRun.status).toBe('completed');
    expect(dispatchedRuns).toContain(approvedRun.id);

    // Exceed mission budget -> subsequent webhook delivery is blocked-budget.
    services.routingBudget.upsertBudget('mis-hook', { projectId: 'proj-1', maxCostUsd: 0.1 });
    services.routingBudget.recordUsage({
      projectId: 'proj-1',
      missionId: 'mis-hook',
      providerId: 'claude',
      costUsd: 0.2,
    });
    const blocked = await services.automationService.processWebhookDelivery({
      webhookId: webhook.id,
      rawBody: payload,
      signatureHeader: sign(payload, env.WEBHOOK_TEST_SECRET!),
      deliveryId: 'del-2',
      eventType: 'issues',
    });
    expect(blocked.run?.status).toBe('blocked-budget');
    expect(blocked.run?.budgetBlocked).toBe(true);

    // 4. Unconfigured GitHub intake reports honest unconfigured status with zero fake items.
    const gh = services.automationService.createConnector({
      projectId: 'proj-1',
      kind: 'github',
      name: 'Repo Issues',
      repository: 'org/repo',
      secretEnvKey: 'GH_TOKEN',
    });
    const intake = await services.automationService.fetchGitHubIntake(gh.id);
    expect(intake.configured).toBe(false);
    expect(intake.status).toBe('unconfigured');
    expect(intake.items).toEqual([]);

    // 5. Fastify webhook route integration test with raw-body HMAC verification.
    const app = Fastify({ logger: false });
    registerAgentsAutoRoutes(app, { services });
    const rawBody = JSON.stringify({ ping: true });
    const res = await app.inject({
      method: 'POST',
      url: `/api/agents-auto/webhooks/${webhook.id}/deliver`,
      headers: {
        'content-type': 'application/json',
        'x-forge-signature-256': sign(rawBody, env.WEBHOOK_TEST_SECRET!),
        'x-forge-delivery': 'del-http-1',
        'x-forge-event': 'issues',
      },
      payload: rawBody,
    });
    expect(res.statusCode).toBe(202);
    const body = res.json() as { accepted: boolean; run: { status: string } };
    expect(body.accepted).toBe(true);
    expect(body.run.status).toBe('blocked-budget');

    await app.close();
  });

  it('supports Fastify route RBAC checks (viewer cannot mutate, non-host cannot trust MCP)', async () => {
    const app = Fastify({ logger: false });
    registerAgentsAutoRoutes(app, {
      services,
      requireAuth: async (req) => {
        const r = req.headers['x-test-role'] as 'host' | 'editor' | 'viewer' | undefined;
        return { role: r ?? 'viewer', displayName: 'test-user' };
      },
    });

    const viewerCreate = await app.inject({
      method: 'POST',
      url: '/api/agents-auto/mcp',
      headers: { 'x-test-role': 'viewer' },
      payload: { scope: 'global', name: 'x', transport: 'stdio', command: 'node' },
    });
    expect(viewerCreate.statusCode).toBe(403);

    const editorCreate = await app.inject({
      method: 'POST',
      url: '/api/agents-auto/mcp',
      headers: { 'x-test-role': 'editor' },
      payload: { scope: 'global', name: 'x', transport: 'stdio', command: 'node' },
    });
    expect(editorCreate.statusCode).toBe(201);
    const serverId = (editorCreate.json() as { server: { id: string } }).server.id;

    const editorTrust = await app.inject({
      method: 'POST',
      url: `/api/agents-auto/mcp/${serverId}/trust`,
      headers: { 'x-test-role': 'editor' },
      payload: { decision: 'approved' },
    });
    expect(editorTrust.statusCode).toBe(403);

    const hostTrust = await app.inject({
      method: 'POST',
      url: `/api/agents-auto/mcp/${serverId}/trust`,
      headers: { 'x-test-role': 'host' },
      payload: { decision: 'approved' },
    });
    expect(hostTrust.statusCode).toBe(200);
    await app.close();
  });
});
