import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  BudgetEvaluationResult,
  MissionBudget,
  MissionBudgetUsage,
  ProviderCapabilityTag,
  RecordUsageRequest,
  RegisteredProvider,
  RouteTaskRequest,
  RoutingCandidate,
  RoutingDecision,
  RoutingPolicy,
  UpdateMissionBudgetRequest,
  UsageLedgerEntry,
  UsageStatus,
} from '../../../../packages/protocol/src/agentsAuto.ts';
import { redactText } from '../runtime/redact.ts';
import { AgentsAutoError, type ProviderRegistry } from './providerRegistry.ts';

export interface RoutingBudgetOptions {
  /** Optional hook returning live active run count for a mission (for concurrency limits). */
  getActiveRunCount?: (missionId: string) => number;
}

export function initRoutingBudgetTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS routing_policies (
      project_id TEXT PRIMARY KEY,
      preferred_provider_id TEXT,
      allow_simulator INTEGER NOT NULL DEFAULT 0,
      default_model_by_provider_json TEXT NOT NULL DEFAULT '{}',
      default_effort_by_provider_json TEXT NOT NULL DEFAULT '{}',
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS routing_decisions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      mission_id TEXT,
      task_id TEXT,
      selected_provider_id TEXT NOT NULL,
      selected_model TEXT,
      selected_effort TEXT,
      required_tags_json TEXT NOT NULL,
      override_flag INTEGER NOT NULL DEFAULT 0,
      allow_simulator INTEGER NOT NULL DEFAULT 0,
      fallback_used INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL,
      candidates_json TEXT NOT NULL,
      decided_by TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS usage_ledger (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      mission_id TEXT,
      task_id TEXT,
      session_id TEXT,
      provider_id TEXT NOT NULL,
      model TEXT,
      status TEXT NOT NULL,
      input_tokens INTEGER,
      output_tokens INTEGER,
      total_tokens INTEGER,
      cost_usd REAL,
      note TEXT,
      recorded_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mission_budgets (
      mission_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      max_cost_usd REAL,
      max_tokens INTEGER,
      max_concurrent_runs INTEGER,
      paused INTEGER NOT NULL DEFAULT 0,
      pause_reason TEXT,
      paused_at INTEGER,
      approval_required_to_resume INTEGER NOT NULL DEFAULT 1,
      approved_by TEXT,
      approved_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_routing_decisions_project ON routing_decisions (project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_usage_ledger_mission ON usage_ledger (mission_id, recorded_at DESC);
  `);
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function validNonNegativeNumber(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  return v;
}

function validPositiveLimit(v: unknown, label: string): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
    throw new AgentsAutoError(400, `${label} must be a positive number or null.`);
  }
  return v;
}

export class RoutingBudgetService {
  private readonly db: DatabaseSync;
  private readonly registry: ProviderRegistry;
  private readonly getActiveRunCount: (missionId: string) => number;

  constructor(db: DatabaseSync, registry: ProviderRegistry, opts: RoutingBudgetOptions = {}) {
    this.db = db;
    this.registry = registry;
    this.getActiveRunCount = opts.getActiveRunCount ?? (() => 0);
  }

  // ---- Routing Policy ----

  getPolicy(projectId: string): RoutingPolicy {
    const row = this.db.prepare('SELECT * FROM routing_policies WHERE project_id = ?').get(projectId) as Record<string, unknown> | undefined;
    if (!row) {
      return {
        projectId,
        preferredProviderId: null,
        allowSimulator: false,
        defaultModelByProvider: {},
        defaultEffortByProvider: {},
        updatedAt: 0,
      };
    }
    return {
      projectId: String(row.project_id),
      preferredProviderId: row.preferred_provider_id ? String(row.preferred_provider_id) : null,
      allowSimulator: Boolean(row.allow_simulator),
      defaultModelByProvider: parseJson<Record<string, string>>(row.default_model_by_provider_json, {}),
      defaultEffortByProvider: parseJson<Record<string, string>>(row.default_effort_by_provider_json, {}),
      updatedAt: Number(row.updated_at),
    };
  }

  setPolicy(projectId: string, patch: Partial<Omit<RoutingPolicy, 'projectId' | 'updatedAt'>>): RoutingPolicy {
    const current = this.getPolicy(projectId);
    const updated: RoutingPolicy = {
      projectId,
      preferredProviderId: patch.preferredProviderId !== undefined ? (patch.preferredProviderId?.trim() || null) : current.preferredProviderId,
      allowSimulator: patch.allowSimulator !== undefined ? Boolean(patch.allowSimulator) : current.allowSimulator,
      defaultModelByProvider: patch.defaultModelByProvider ?? current.defaultModelByProvider,
      defaultEffortByProvider: patch.defaultEffortByProvider ?? current.defaultEffortByProvider,
      updatedAt: Date.now(),
    };
    this.db.prepare(`
      INSERT INTO routing_policies (
        project_id, preferred_provider_id, allow_simulator,
        default_model_by_provider_json, default_effort_by_provider_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        preferred_provider_id=excluded.preferred_provider_id,
        allow_simulator=excluded.allow_simulator,
        default_model_by_provider_json=excluded.default_model_by_provider_json,
        default_effort_by_provider_json=excluded.default_effort_by_provider_json,
        updated_at=excluded.updated_at
    `).run(
      updated.projectId,
      updated.preferredProviderId,
      updated.allowSimulator ? 1 : 0,
      JSON.stringify(updated.defaultModelByProvider),
      JSON.stringify(updated.defaultEffortByProvider),
      updated.updatedAt,
    );
    return updated;
  }

  // ---- Capability Routing ----

  private evaluateCandidate(
    provider: RegisteredProvider,
    requiredTags: ProviderCapabilityTag[],
    allowSimulator: boolean,
    preferredProviderId: string | null,
  ): RoutingCandidate {
    const matchedTags = requiredTags.filter((tag) => provider.capabilities.includes(tag));
    const missingTags = requiredTags.filter((tag) => !provider.capabilities.includes(tag));

    if (!provider.enabled) {
      return {
        providerId: provider.id,
        name: provider.name,
        status: provider.status,
        eligible: false,
        score: -1,
        matchedTags,
        missingTags,
        reason: 'Disabled in registry.',
      };
    }

    if (provider.isSimulator && !allowSimulator) {
      return {
        providerId: provider.id,
        name: provider.name,
        status: provider.status,
        eligible: false,
        score: -1,
        matchedTags,
        missingTags,
        reason: 'Simulator excluded because allowSimulator is false.',
      };
    }

    const isReadyReal = !provider.isSimulator && (provider.status === 'ready' || provider.status === 'authenticated');
    const isOptedInSim = provider.isSimulator && allowSimulator;
    if (!isReadyReal && !isOptedInSim) {
      return {
        providerId: provider.id,
        name: provider.name,
        status: provider.status,
        eligible: false,
        score: -1,
        matchedTags,
        missingTags,
        reason: `Not ready (${provider.status}): ${provider.statusDetail}`,
      };
    }

    if (missingTags.length > 0) {
      return {
        providerId: provider.id,
        name: provider.name,
        status: provider.status,
        eligible: false,
        score: matchedTags.length * 10,
        matchedTags,
        missingTags,
        reason: `Missing required capability tags: ${missingTags.join(', ')}.`,
      };
    }

    let score = matchedTags.length * 20;
    if (provider.status === 'ready') score += 15;
    if (provider.status === 'authenticated') score += 10;
    if (!provider.isSimulator) score += 25;
    if (preferredProviderId && provider.id === preferredProviderId) score += 30;
    if (requiredTags.includes('resume') && provider.resume.supported) score += 10;

    return {
      providerId: provider.id,
      name: provider.name,
      status: provider.status,
      eligible: true,
      score,
      matchedTags,
      missingTags,
      reason: provider.isSimulator
        ? 'Eligible via explicit allowSimulator opt-in.'
        : `Ready (${provider.status}); matched ${matchedTags.join(', ') || 'default'}.`,
    };
  }

  private persistDecision(decision: RoutingDecision): RoutingDecision {
    this.db.prepare(`
      INSERT INTO routing_decisions (
        id, project_id, mission_id, task_id, selected_provider_id, selected_model,
        selected_effort, required_tags_json, override_flag, allow_simulator,
        fallback_used, reason, candidates_json, decided_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      decision.id,
      decision.projectId,
      decision.missionId,
      decision.taskId,
      decision.selectedProviderId,
      decision.selectedModel,
      decision.selectedEffort,
      JSON.stringify(decision.requiredTags),
      decision.override ? 1 : 0,
      decision.allowSimulator ? 1 : 0,
      decision.fallbackUsed ? 1 : 0,
      decision.reason,
      JSON.stringify(decision.candidates),
      decision.decidedBy,
      decision.createdAt,
    );
    return decision;
  }

  async routeTask(req: RouteTaskRequest, decidedBy = 'system'): Promise<RoutingDecision> {
    const policy = this.getPolicy(req.projectId);
    const allowSimulator = req.allowSimulator !== undefined ? Boolean(req.allowSimulator) : policy.allowSimulator;
    const requiredTags = req.requiredTags ?? [];
    const providers = await this.registry.listProviders({ includeSimulator: true });
    const candidates = providers.map((p) =>
      this.evaluateCandidate(p, requiredTags, allowSimulator, policy.preferredProviderId),
    );

    const overrideId = req.overrideProviderId?.trim() || null;
    if (overrideId) {
      // Explicit manual override: validate usability and never silently substitute simulator.
      const provider = await this.registry.assertProviderUsable(overrideId, { allowSimulator });
      const selectedModel = req.requestedModel ?? policy.defaultModelByProvider[provider.id] ?? null;
      const selectedEffort = req.requestedEffort ?? policy.defaultEffortByProvider[provider.id] ?? null;
      const decision: RoutingDecision = {
        id: randomUUID(),
        projectId: req.projectId,
        missionId: req.missionId ?? null,
        taskId: req.taskId ?? null,
        selectedProviderId: provider.id,
        selectedModel,
        selectedEffort,
        requiredTags,
        override: true,
        allowSimulator,
        fallbackUsed: false,
        reason: req.reason?.trim() || `Manual override selected "${provider.id}" (${provider.status}).`,
        candidates,
        decidedBy,
        createdAt: Date.now(),
      };
      return this.persistDecision(decision);
    }

    const eligible = candidates.filter((c) => c.eligible).sort((a, b) => b.score - a.score);
    if (!eligible.length) {
      throw new AgentsAutoError(
        409,
        `No ready provider satisfies required tags [${requiredTags.join(', ')}]${allowSimulator ? '' : ' (silent simulator fallback is disabled)'}.`,
      );
    }

    const picked = eligible[0]!;
    const pickedProvider = providers.find((p) => p.id === picked.providerId)!;
    const fallbackUsed = Boolean(policy.preferredProviderId && picked.providerId !== policy.preferredProviderId);
    const selectedModel = req.requestedModel ?? policy.defaultModelByProvider[pickedProvider.id] ?? null;
    const selectedEffort = req.requestedEffort ?? policy.defaultEffortByProvider[pickedProvider.id] ?? null;

    const decision: RoutingDecision = {
      id: randomUUID(),
      projectId: req.projectId,
      missionId: req.missionId ?? null,
      taskId: req.taskId ?? null,
      selectedProviderId: pickedProvider.id,
      selectedModel,
      selectedEffort,
      requiredTags,
      override: false,
      allowSimulator,
      fallbackUsed,
      reason: fallbackUsed
        ? `Preferred provider "${policy.preferredProviderId}" was ineligible; routed to "${pickedProvider.id}" (${picked.reason})`
        : picked.reason,
      candidates,
      decidedBy,
      createdAt: Date.now(),
    };
    return this.persistDecision(decision);
  }

  listDecisions(projectId?: string, limit = 100): RoutingDecision[] {
    const safeLimit = Math.min(Math.max(1, limit), 500);
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM routing_decisions WHERE project_id = ? ORDER BY created_at DESC LIMIT ?').all(projectId, safeLimit)
      : this.db.prepare('SELECT * FROM routing_decisions ORDER BY created_at DESC LIMIT ?').all(safeLimit)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      missionId: r.mission_id ? String(r.mission_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      selectedProviderId: String(r.selected_provider_id),
      selectedModel: r.selected_model ? String(r.selected_model) : null,
      selectedEffort: r.selected_effort ? String(r.selected_effort) : null,
      requiredTags: parseJson<ProviderCapabilityTag[]>(r.required_tags_json, []),
      override: Boolean(r.override_flag),
      allowSimulator: Boolean(r.allow_simulator),
      fallbackUsed: Boolean(r.fallback_used),
      reason: String(r.reason),
      candidates: parseJson<RoutingCandidate[]>(r.candidates_json, []),
      decidedBy: String(r.decided_by),
      createdAt: Number(r.created_at),
    }));
  }

  // ---- Usage / Cost Ledger (honest `unknown` when unavailable) ----

  recordUsage(req: RecordUsageRequest): UsageLedgerEntry {
    const inputTokens = validNonNegativeNumber(req.inputTokens);
    const outputTokens = validNonNegativeNumber(req.outputTokens);
    let totalTokens = validNonNegativeNumber(req.totalTokens);
    if (totalTokens === null && inputTokens !== null && outputTokens !== null) {
      totalTokens = inputTokens + outputTokens;
    }
    const costUsd = validNonNegativeNumber(req.costUsd);
    const hasReportedMetric = totalTokens !== null || inputTokens !== null || outputTokens !== null || costUsd !== null;
    const status: UsageStatus = req.status === 'unknown' || !hasReportedMetric ? 'unknown' : 'reported';

    const entry: UsageLedgerEntry = {
      id: randomUUID(),
      projectId: req.projectId,
      missionId: req.missionId ?? null,
      taskId: req.taskId ?? null,
      sessionId: req.sessionId ?? null,
      providerId: req.providerId,
      model: req.model?.trim() || null,
      status,
      inputTokens: status === 'unknown' ? null : inputTokens,
      outputTokens: status === 'unknown' ? null : outputTokens,
      totalTokens: status === 'unknown' ? null : totalTokens,
      costUsd: status === 'unknown' ? null : costUsd,
      note: req.note ? redactText(req.note) : (status === 'unknown' ? 'Provider did not report token/cost usage.' : null),
      recordedAt: Date.now(),
    };

    this.db.prepare(`
      INSERT INTO usage_ledger (
        id, project_id, mission_id, task_id, session_id, provider_id, model,
        status, input_tokens, output_tokens, total_tokens, cost_usd, note, recorded_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.id,
      entry.projectId,
      entry.missionId,
      entry.taskId,
      entry.sessionId,
      entry.providerId,
      entry.model,
      entry.status,
      entry.inputTokens,
      entry.outputTokens,
      entry.totalTokens,
      entry.costUsd,
      entry.note,
      entry.recordedAt,
    );

    if (entry.missionId) {
      this.evaluateBudget(entry.missionId);
    }
    return entry;
  }

  listUsage(filter: { projectId?: string; missionId?: string; limit?: number } = {}): UsageLedgerEntry[] {
    const safeLimit = Math.min(Math.max(1, filter.limit ?? 200), 1000);
    let sql = 'SELECT * FROM usage_ledger';
    const params: Array<string | number> = [];
    const clauses: string[] = [];
    if (filter.projectId) {
      clauses.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.missionId) {
      clauses.push('mission_id = ?');
      params.push(filter.missionId);
    }
    if (clauses.length) sql += ` WHERE ${clauses.join(' AND ')}`;
    sql += ' ORDER BY recorded_at DESC LIMIT ?';
    params.push(safeLimit);

    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      missionId: r.mission_id ? String(r.mission_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      sessionId: r.session_id ? String(r.session_id) : null,
      providerId: String(r.provider_id),
      model: r.model ? String(r.model) : null,
      status: (r.status === 'reported' ? 'reported' : 'unknown') as UsageStatus,
      inputTokens: r.input_tokens !== null && r.input_tokens !== undefined ? Number(r.input_tokens) : null,
      outputTokens: r.output_tokens !== null && r.output_tokens !== undefined ? Number(r.output_tokens) : null,
      totalTokens: r.total_tokens !== null && r.total_tokens !== undefined ? Number(r.total_tokens) : null,
      costUsd: r.cost_usd !== null && r.cost_usd !== undefined ? Number(r.cost_usd) : null,
      note: r.note ? String(r.note) : null,
      recordedAt: Number(r.recorded_at),
    }));
  }

  // ---- Per-Mission Budgets ----

  getBudget(missionId: string, projectId = ''): MissionBudget {
    const row = this.db.prepare('SELECT * FROM mission_budgets WHERE mission_id = ?').get(missionId) as Record<string, unknown> | undefined;
    if (!row) {
      return {
        missionId,
        projectId,
        maxCostUsd: null,
        maxTokens: null,
        maxConcurrentRuns: null,
        paused: false,
        pauseReason: null,
        pausedAt: null,
        approvalRequiredToResume: true,
        approvedBy: null,
        approvedAt: null,
        updatedAt: 0,
      };
    }
    return {
      missionId: String(row.mission_id),
      projectId: String(row.project_id),
      maxCostUsd: row.max_cost_usd !== null && row.max_cost_usd !== undefined ? Number(row.max_cost_usd) : null,
      maxTokens: row.max_tokens !== null && row.max_tokens !== undefined ? Number(row.max_tokens) : null,
      maxConcurrentRuns: row.max_concurrent_runs !== null && row.max_concurrent_runs !== undefined ? Number(row.max_concurrent_runs) : null,
      paused: Boolean(row.paused),
      pauseReason: row.pause_reason ? String(row.pause_reason) : null,
      pausedAt: row.paused_at !== null && row.paused_at !== undefined ? Number(row.paused_at) : null,
      approvalRequiredToResume: Boolean(row.approval_required_to_resume),
      approvedBy: row.approved_by ? String(row.approved_by) : null,
      approvedAt: row.approved_at !== null && row.approved_at !== undefined ? Number(row.approved_at) : null,
      updatedAt: Number(row.updated_at),
    };
  }

  upsertBudget(missionId: string, req: UpdateMissionBudgetRequest): MissionBudget {
    const existing = this.getBudget(missionId, req.projectId);
    const maxCostUsd = req.maxCostUsd !== undefined ? validPositiveLimit(req.maxCostUsd, 'maxCostUsd') : existing.maxCostUsd;
    const maxTokens = req.maxTokens !== undefined ? validPositiveLimit(req.maxTokens, 'maxTokens') : existing.maxTokens;
    const maxConcurrentRuns = req.maxConcurrentRuns !== undefined
      ? validPositiveLimit(req.maxConcurrentRuns, 'maxConcurrentRuns')
      : existing.maxConcurrentRuns;

    const budget: MissionBudget = {
      ...existing,
      projectId: req.projectId || existing.projectId,
      maxCostUsd,
      maxTokens: maxTokens !== null ? Math.floor(maxTokens) : null,
      maxConcurrentRuns: maxConcurrentRuns !== null ? Math.floor(maxConcurrentRuns) : null,
      updatedAt: Date.now(),
    };

    this.db.prepare(`
      INSERT INTO mission_budgets (
        mission_id, project_id, max_cost_usd, max_tokens, max_concurrent_runs,
        paused, pause_reason, paused_at, approval_required_to_resume,
        approved_by, approved_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(mission_id) DO UPDATE SET
        project_id=excluded.project_id,
        max_cost_usd=excluded.max_cost_usd,
        max_tokens=excluded.max_tokens,
        max_concurrent_runs=excluded.max_concurrent_runs,
        updated_at=excluded.updated_at
    `).run(
      budget.missionId,
      budget.projectId,
      budget.maxCostUsd,
      budget.maxTokens,
      budget.maxConcurrentRuns,
      budget.paused ? 1 : 0,
      budget.pauseReason,
      budget.pausedAt,
      budget.approvalRequiredToResume ? 1 : 0,
      budget.approvedBy,
      budget.approvedAt,
      budget.updatedAt,
    );

    return this.evaluateBudget(missionId).budget;
  }

  computeBudgetUsage(missionId: string, activeRunsOverride?: number): MissionBudgetUsage {
    const budget = this.getBudget(missionId);
    const agg = this.db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'reported' AND cost_usd IS NOT NULL THEN cost_usd ELSE NULL END) AS cost_sum,
        SUM(CASE WHEN status = 'reported' AND total_tokens IS NOT NULL THEN total_tokens ELSE NULL END) AS token_sum,
        SUM(CASE WHEN status = 'reported' THEN 1 ELSE 0 END) AS reported_count,
        SUM(CASE WHEN status = 'unknown' THEN 1 ELSE 0 END) AS unknown_count
      FROM usage_ledger
      WHERE mission_id = ?
    `).get(missionId) as Record<string, unknown> | undefined;

    const reportedCostUsd = agg && agg.cost_sum !== null && agg.cost_sum !== undefined ? Number(agg.cost_sum) : null;
    const reportedTotalTokens = agg && agg.token_sum !== null && agg.token_sum !== undefined ? Number(agg.token_sum) : null;
    const reportedEntriesCount = Number(agg?.reported_count ?? 0);
    const unknownEntriesCount = Number(agg?.unknown_count ?? 0);
    const activeRuns = activeRunsOverride ?? this.getActiveRunCount(missionId);

    const costExceeded = budget.maxCostUsd !== null && reportedCostUsd !== null && reportedCostUsd > budget.maxCostUsd;
    const tokensExceeded = budget.maxTokens !== null && reportedTotalTokens !== null && reportedTotalTokens > budget.maxTokens;
    const concurrencyExceeded = budget.maxConcurrentRuns !== null && activeRuns >= budget.maxConcurrentRuns;

    return {
      missionId,
      reportedCostUsd,
      reportedTotalTokens,
      reportedEntriesCount,
      unknownEntriesCount,
      activeRuns,
      costExceeded,
      tokensExceeded,
      concurrencyExceeded,
      paused: budget.paused,
      pauseReason: budget.pauseReason,
    };
  }

  evaluateBudget(missionId: string, activeRunsOverride?: number): BudgetEvaluationResult {
    const budget = this.getBudget(missionId);
    const usage = this.computeBudgetUsage(missionId, activeRunsOverride);
    const reasons: string[] = [];

    if (usage.costExceeded) {
      reasons.push(`Reported cost $${usage.reportedCostUsd?.toFixed(4)} exceeded maxCostUsd $${budget.maxCostUsd?.toFixed(4)}.`);
    }
    if (usage.tokensExceeded) {
      reasons.push(`Reported tokens ${usage.reportedTotalTokens} exceeded maxTokens ${budget.maxTokens}.`);
    }
    if (usage.concurrencyExceeded) {
      reasons.push(`Active runs (${usage.activeRuns}) reached maxConcurrentRuns (${budget.maxConcurrentRuns}).`);
    }

    if (reasons.length > 0 && !budget.paused) {
      const now = Date.now();
      const pauseReason = reasons.join(' ');
      this.db.prepare(`
        UPDATE mission_budgets
        SET paused = 1, pause_reason = ?, paused_at = ?, approval_required_to_resume = 1, updated_at = ?
        WHERE mission_id = ?
      `).run(pauseReason, now, now, missionId);
      budget.paused = true;
      budget.pauseReason = pauseReason;
      budget.pausedAt = now;
      budget.approvalRequiredToResume = true;
      budget.updatedAt = now;
      usage.paused = true;
      usage.pauseReason = pauseReason;
    }

    if (budget.paused && reasons.length === 0 && budget.pauseReason) {
      reasons.push(budget.pauseReason);
    }

    return {
      allowed: !budget.paused && reasons.length === 0,
      paused: budget.paused,
      reasons,
      budget,
      usage,
    };
  }

  resumeBudget(missionId: string, approvedBy: string): MissionBudget {
    const approver = approvedBy.trim();
    if (!approver) {
      throw new AgentsAutoError(400, 'Explicit approver identity is required to resume a paused mission budget.');
    }
    const existing = this.getBudget(missionId);
    if (!existing.projectId && existing.updatedAt === 0) {
      throw new AgentsAutoError(404, `No budget configured for mission "${missionId}".`);
    }
    const now = Date.now();
    this.db.prepare(`
      UPDATE mission_budgets
      SET paused = 0, pause_reason = NULL, paused_at = NULL, approved_by = ?, approved_at = ?, updated_at = ?
      WHERE mission_id = ?
    `).run(approver, now, now, missionId);
    return this.getBudget(missionId);
  }
}
