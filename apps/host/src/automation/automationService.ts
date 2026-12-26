import { execFile } from 'node:child_process';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AutomationRun,
  AutomationRunStatus,
  AutomationSchedule,
  ConnectorConfig,
  ConnectorKind,
  ConnectorStatus,
  CreateConnectorRequest,
  CreateScheduleRequest,
  CreateWebhookRequest,
  IntakeItem,
  IntakeResult,
  MissedRunPolicy,
  ScheduleKind,
  WebhookProcessResult,
  WebhookTrigger,
} from '../../../../packages/protocol/src/agentsAuto.ts';
import { redactText, redactValue } from '../runtime/redact.ts';
import { resolveExecutable } from '../runtime/resolveExecutable.ts';
import { AgentsAutoError, type ProviderRegistry } from './providerRegistry.ts';
import type { RoutingBudgetService } from './routingBudgetService.ts';

const VALID_ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;
const VALID_CONNECTOR_KINDS = new Set<ConnectorKind>(['github', 'linear', 'jira', 'slack', 'discord', 'email']);

export interface AutomationServiceOptions {
  env?: NodeJS.ProcessEnv;
  /** Optional runner invoked when a triggered run passes budget & approval gates. */
  onDispatchRun?: (run: AutomationRun) => Promise<{ summary?: string } | void>;
  /** Optional injectable `gh` CLI executor for deterministic tests. */
  execGh?: (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  /** Optional injectable fetch function for deterministic tests. */
  fetchFn?: typeof fetch;
}

export function initAutomationTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS aa_schedules (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      mission_id TEXT,
      name TEXT NOT NULL,
      expression TEXT NOT NULL,
      kind TEXT NOT NULL,
      timezone TEXT NOT NULL,
      missed_run_policy TEXT NOT NULL DEFAULT 'skip',
      enabled INTEGER NOT NULL DEFAULT 1,
      allow_simulator INTEGER NOT NULL DEFAULT 0,
      requires_approval INTEGER NOT NULL DEFAULT 1,
      provider_id TEXT,
      prompt TEXT NOT NULL,
      next_run_at INTEGER,
      last_run_at INTEGER,
      last_run_status TEXT,
      last_error TEXT,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS aa_webhooks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      mission_id TEXT,
      name TEXT NOT NULL,
      event_filter TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      secret_env_key TEXT NOT NULL,
      requires_approval INTEGER NOT NULL DEFAULT 1,
      allow_simulator INTEGER NOT NULL DEFAULT 0,
      provider_id TEXT,
      prompt_template TEXT NOT NULL,
      last_delivery_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS aa_webhook_deliveries (
      webhook_id TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      run_id TEXT,
      received_at INTEGER NOT NULL,
      PRIMARY KEY (webhook_id, delivery_id)
    );

    CREATE TABLE IF NOT EXISTS aa_connectors (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      base_url TEXT,
      repository TEXT,
      channel_or_target TEXT,
      secret_env_key TEXT,
      status TEXT NOT NULL DEFAULT 'unconfigured',
      status_detail TEXT NOT NULL DEFAULT '',
      last_checked_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS aa_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      mission_id TEXT,
      source_type TEXT NOT NULL,
      source_id TEXT,
      delivery_id TEXT,
      status TEXT NOT NULL,
      approval_required INTEGER NOT NULL DEFAULT 1,
      approved_by TEXT,
      approved_at INTEGER,
      budget_blocked INTEGER NOT NULL DEFAULT 0,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      provider_id TEXT,
      summary TEXT NOT NULL,
      error TEXT,
      payload_json TEXT,
      started_at INTEGER,
      completed_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_aa_runs_project ON aa_runs (project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_aa_runs_mission ON aa_runs (mission_id, status);
  `);
}

function assertEnvKeyName(raw: string, label: string): string {
  const clean = raw.trim();
  if (!clean) throw new AgentsAutoError(400, `${label} is required.`);
  if (clean.includes('=')) {
    throw new AgentsAutoError(400, `${label} must be an environment variable name only, not a raw secret.`);
  }
  if (!VALID_ENV_KEY_RE.test(clean)) {
    throw new AgentsAutoError(400, `Invalid ${label}: "${clean}"`);
  }
  return clean;
}

function validateTimezone(tz: string): string {
  const clean = tz.trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: clean });
    return clean;
  } catch {
    throw new AgentsAutoError(400, `Invalid IANA timezone: "${clean}"`);
  }
}

export function parseIntervalMs(expression: string): number {
  const expr = expression.trim().toLowerCase();
  const everyMatch = /^every\s+(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)$/.exec(expr);
  if (everyMatch) {
    const qty = Number(everyMatch[1]);
    const unit = everyMatch[2]!;
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new AgentsAutoError(400, `Interval must be positive: "${expression}"`);
    }
    if (unit.startsWith('s')) return qty * 1000;
    if (unit.startsWith('m')) return qty * 60_000;
    if (unit.startsWith('h')) return qty * 3_600_000;
    return qty * 86_400_000;
  }
  const secMatch = /^interval:(\d+)$/.exec(expr);
  if (secMatch) {
    const qty = Number(secMatch[1]);
    if (qty > 0) return qty * 1000;
  }
  throw new AgentsAutoError(400, `Invalid interval expression "${expression}". Use e.g. "every 15m", "every 2h", or "interval:900".`);
}

function parseCronField(field: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const token = part.trim();
    if (!token) continue;
    const stepSplit = token.split('/');
    if (stepSplit.length > 2) {
      throw new AgentsAutoError(400, `Invalid cron field token: "${token}"`);
    }
    const rangeStr = stepSplit[0]!;
    const step = stepSplit[1] ? Number(stepSplit[1]) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new AgentsAutoError(400, `Invalid cron step: "${token}"`);
    }
    let start = min;
    let end = max;
    if (rangeStr !== '*') {
      const bounds = rangeStr.split('-');
      if (bounds.length === 1) {
        start = Number(bounds[0]);
        end = stepSplit[1] ? max : start;
      } else if (bounds.length === 2) {
        start = Number(bounds[0]);
        end = Number(bounds[1]);
      } else {
        throw new AgentsAutoError(400, `Invalid cron range: "${token}"`);
      }
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new AgentsAutoError(400, `Cron value out of range [${min}-${max}]: "${token}"`);
    }
    for (let v = start; v <= end; v += step) {
      out.add(v);
    }
  }
  if (!out.size) throw new AgentsAutoError(400, `Empty cron field: "${field}"`);
  return out;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getZonedParts(ts: number, dtf: Intl.DateTimeFormat): { minute: number; hour: number; dom: number; month: number; dow: number } {
  const parts = dtf.formatToParts(new Date(ts));
  let minute = 0;
  let hour = 0;
  let dom = 1;
  let month = 1;
  let dow = 0;
  for (const p of parts) {
    if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'day') dom = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'weekday') dow = WEEKDAY_MAP[p.value] ?? 0;
  }
  return { minute, hour, dom, month, dow };
}

/**
 * Computes the next run timestamp strictly after `fromMs` for a cron or interval schedule
 * evaluated in the given IANA timezone.
 */
export function computeNextRunAt(kind: ScheduleKind, expression: string, timezone: string, fromMs: number): number {
  const tz = validateTimezone(timezone);
  if (kind === 'interval') {
    const intervalMs = parseIntervalMs(expression);
    return fromMs + intervalMs;
  }

  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new AgentsAutoError(400, `Cron expression must have 5 fields (min hour dom month dow): "${expression}"`);
  }
  const minutes = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const doms = parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12);
  const dows = parseCronField(fields[4]!, 0, 6);

  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour12: false,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  });

  // Start at the next whole minute strictly after fromMs.
  let cursor = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  // Scan up to 1 year (527,040 minutes).
  const maxCursor = cursor + 366 * 24 * 60 * 60_000;
  while (cursor <= maxCursor) {
    const p = getZonedParts(cursor, dtf);
    if (!months.has(p.month)) {
      cursor += 60 * 60_000;
      continue;
    }
    if (!doms.has(p.dom) || !dows.has(p.dow)) {
      cursor += 60 * 60_000;
      continue;
    }
    if (!hours.has(p.hour)) {
      cursor += (60 - p.minute) * 60_000;
      continue;
    }
    if (minutes.has(p.minute)) {
      return cursor;
    }
    cursor += 60_000;
  }
  throw new AgentsAutoError(400, `Cron expression "${expression}" has no matching run within 1 year.`);
}

export function verifyWebhookHmac(rawBody: Buffer | string, signatureHeader: string | undefined, secret: string): boolean {
  if (!signatureHeader || !secret) return false;
  const normalized = signatureHeader.trim().replace(/^sha256=/i, '');
  if (!/^[a-f0-9]{64}$/i.test(normalized)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(normalized.toLowerCase(), 'hex');
  const b = Buffer.from(expected.toLowerCase(), 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function defaultExecGh(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const gh = resolveExecutable('gh');
  if (!gh) return Promise.resolve({ ok: false, stdout: '', stderr: 'gh CLI not found on PATH.' });
  return new Promise((resolve) => {
    execFile(gh, args, { timeout: 6000, windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      });
    });
  });
}

export class AutomationService {
  private readonly db: DatabaseSync;
  private readonly registry: ProviderRegistry;
  private readonly routingBudget: RoutingBudgetService;
  private readonly env: NodeJS.ProcessEnv;
  private readonly onDispatchRun?: AutomationServiceOptions['onDispatchRun'];
  private readonly execGh: (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  private readonly fetchFn: typeof fetch;

  constructor(
    db: DatabaseSync,
    registry: ProviderRegistry,
    routingBudget: RoutingBudgetService,
    opts: AutomationServiceOptions = {},
  ) {
    this.db = db;
    this.registry = registry;
    this.routingBudget = routingBudget;
    this.env = opts.env ?? process.env;
    this.onDispatchRun = opts.onDispatchRun;
    this.execGh = opts.execGh ?? defaultExecGh;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private mapSchedule(r: Record<string, unknown>): AutomationSchedule {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      missionId: r.mission_id ? String(r.mission_id) : null,
      name: String(r.name),
      expression: String(r.expression),
      kind: (r.kind === 'interval' ? 'interval' : 'cron') as ScheduleKind,
      timezone: String(r.timezone),
      missedRunPolicy: (r.missed_run_policy === 'run-once' ? 'run-once' : 'skip') as MissedRunPolicy,
      enabled: Boolean(r.enabled),
      allowSimulator: Boolean(r.allow_simulator),
      requiresApproval: Boolean(r.requires_approval),
      providerId: r.provider_id ? String(r.provider_id) : null,
      prompt: String(r.prompt),
      nextRunAt: r.next_run_at !== null && r.next_run_at !== undefined ? Number(r.next_run_at) : null,
      lastRunAt: r.last_run_at !== null && r.last_run_at !== undefined ? Number(r.last_run_at) : null,
      lastRunStatus: r.last_run_status ? String(r.last_run_status) : null,
      lastError: r.last_error ? String(r.last_error) : null,
      createdBy: String(r.created_by),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapWebhook(r: Record<string, unknown>): WebhookTrigger {
    const secretEnvKey = String(r.secret_env_key);
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      missionId: r.mission_id ? String(r.mission_id) : null,
      name: String(r.name),
      eventFilter: r.event_filter ? String(r.event_filter) : null,
      enabled: Boolean(r.enabled),
      secretEnvKey,
      requiresApproval: Boolean(r.requires_approval),
      allowSimulator: Boolean(r.allow_simulator),
      providerId: r.provider_id ? String(r.provider_id) : null,
      promptTemplate: String(r.prompt_template),
      hasSecret: Boolean(this.env[secretEnvKey]?.trim()),
      lastDeliveryAt: r.last_delivery_at !== null && r.last_delivery_at !== undefined ? Number(r.last_delivery_at) : null,
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapRun(r: Record<string, unknown>): AutomationRun {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      missionId: r.mission_id ? String(r.mission_id) : null,
      sourceType: r.source_type as AutomationRun['sourceType'],
      sourceId: r.source_id ? String(r.source_id) : null,
      deliveryId: r.delivery_id ? String(r.delivery_id) : null,
      status: r.status as AutomationRunStatus,
      approvalRequired: Boolean(r.approval_required),
      approvedBy: r.approved_by ? String(r.approved_by) : null,
      approvedAt: r.approved_at !== null && r.approved_at !== undefined ? Number(r.approved_at) : null,
      budgetBlocked: Boolean(r.budget_blocked),
      cancelRequested: Boolean(r.cancel_requested),
      providerId: r.provider_id ? String(r.provider_id) : null,
      summary: String(r.summary),
      error: r.error ? String(r.error) : null,
      payloadJson: r.payload_json ? String(r.payload_json) : null,
      startedAt: r.started_at !== null && r.started_at !== undefined ? Number(r.started_at) : null,
      completedAt: r.completed_at !== null && r.completed_at !== undefined ? Number(r.completed_at) : null,
      createdAt: Number(r.created_at),
    };
  }

  private assessConnectorStatus(kind: ConnectorKind, baseUrl: string | null, repository: string | null, channelOrTarget: string | null, secretEnvKey: string | null): { status: ConnectorStatus; detail: string } {
    const hasSecret = secretEnvKey ? Boolean(this.env[secretEnvKey]?.trim()) : false;
    if (kind === 'github') {
      if (!repository) {
        return { status: 'unconfigured', detail: 'Repository (owner/repo) is required.' };
      }
      if (hasSecret) {
        return { status: 'configured', detail: `Configured for ${repository} via ${secretEnvKey}.` };
      }
      if (resolveExecutable('gh')) {
        return { status: 'configured', detail: `Repository ${repository} set; will attempt local gh CLI auth on intake.` };
      }
      return { status: 'unconfigured', detail: `No ${secretEnvKey ?? 'token env key'} set and gh CLI not found on PATH.` };
    }
    if (kind === 'linear' || kind === 'jira') {
      if (!secretEnvKey || !hasSecret) {
        return { status: 'unconfigured', detail: `Missing configured env var ${secretEnvKey ?? '(not set)'}.` };
      }
      if (kind === 'jira' && !baseUrl) {
        return { status: 'unconfigured', detail: 'Jira baseUrl is required.' };
      }
      return { status: 'configured', detail: `Configured via ${secretEnvKey}; live sync not run yet.` };
    }
    // slack / discord / email
    if (!channelOrTarget) {
      return { status: 'unconfigured', detail: 'Channel or recipient target is required.' };
    }
    if (!secretEnvKey || !hasSecret) {
      return { status: 'unconfigured', detail: `Missing configured env var ${secretEnvKey ?? '(not set)'}.` };
    }
    return { status: 'configured', detail: `Configured for ${channelOrTarget} via ${secretEnvKey}.` };
  }

  private mapConnector(r: Record<string, unknown>): ConnectorConfig {
    const kind = r.kind as ConnectorKind;
    const baseUrl = r.base_url ? String(r.base_url) : null;
    const repository = r.repository ? String(r.repository) : null;
    const channelOrTarget = r.channel_or_target ? String(r.channel_or_target) : null;
    const secretEnvKey = r.secret_env_key ? String(r.secret_env_key) : null;
    const assessed = this.assessConnectorStatus(kind, baseUrl, repository, channelOrTarget, secretEnvKey);
    const storedStatus = String(r.status);
    const status: ConnectorStatus = storedStatus === 'error' ? 'error' : assessed.status;
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      kind,
      name: String(r.name),
      enabled: Boolean(r.enabled),
      baseUrl,
      repository,
      channelOrTarget,
      secretEnvKey,
      status,
      statusDetail: storedStatus === 'error' && r.last_error ? redactText(String(r.last_error)) : assessed.detail,
      lastCheckedAt: r.last_checked_at !== null && r.last_checked_at !== undefined ? Number(r.last_checked_at) : null,
      lastError: r.last_error ? redactText(String(r.last_error)) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  countActiveRuns(missionId: string): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS cnt FROM aa_runs WHERE mission_id = ? AND status IN ('queued', 'running')`,
    ).get(missionId) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  // ---- Schedules ----

  listSchedules(projectId?: string): AutomationSchedule[] {
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM aa_schedules WHERE project_id = ? ORDER BY created_at DESC').all(projectId)
      : this.db.prepare('SELECT * FROM aa_schedules ORDER BY created_at DESC').all()) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSchedule(r));
  }

  getSchedule(id: string): AutomationSchedule | null {
    const row = this.db.prepare('SELECT * FROM aa_schedules WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSchedule(row) : null;
  }

  createSchedule(req: CreateScheduleRequest, createdBy = 'host', nowMs = Date.now()): AutomationSchedule {
    const name = req.name.trim();
    const prompt = req.prompt.trim();
    if (!name || !prompt) throw new AgentsAutoError(400, 'Schedule name and prompt are required.');
    const kind: ScheduleKind = req.kind === 'interval' ? 'interval' : 'cron';
    const timezone = validateTimezone(req.timezone ?? 'UTC');
    const nextRunAt = computeNextRunAt(kind, req.expression, timezone, nowMs);
    const id = randomUUID();
    const enabled = req.enabled !== false;
    const missedRunPolicy: MissedRunPolicy = req.missedRunPolicy === 'run-once' ? 'run-once' : 'skip';
    const requiresApproval = req.requiresApproval !== false;
    const allowSimulator = Boolean(req.allowSimulator);

    this.db.prepare(`
      INSERT INTO aa_schedules (
        id, project_id, mission_id, name, expression, kind, timezone, missed_run_policy,
        enabled, allow_simulator, requires_approval, provider_id, prompt,
        next_run_at, last_run_at, last_run_status, last_error, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)
    `).run(
      id,
      req.projectId,
      req.missionId ?? null,
      redactText(name),
      req.expression.trim(),
      kind,
      timezone,
      missedRunPolicy,
      enabled ? 1 : 0,
      allowSimulator ? 1 : 0,
      requiresApproval ? 1 : 0,
      req.providerId?.trim() || null,
      redactText(prompt),
      nextRunAt,
      createdBy,
      nowMs,
      nowMs,
    );
    return this.getSchedule(id)!;
  }

  updateSchedule(id: string, patch: Partial<CreateScheduleRequest>, nowMs = Date.now()): AutomationSchedule {
    const existing = this.getSchedule(id);
    if (!existing) throw new AgentsAutoError(404, `Schedule not found: ${id}`);
    const kind = patch.kind ?? existing.kind;
    const expression = patch.expression !== undefined ? patch.expression.trim() : existing.expression;
    const timezone = patch.timezone !== undefined ? validateTimezone(patch.timezone) : existing.timezone;
    const nextRunAt = computeNextRunAt(kind, expression, timezone, nowMs);

    this.db.prepare(`
      UPDATE aa_schedules
      SET name=?, expression=?, kind=?, timezone=?, missed_run_policy=?, enabled=?,
          allow_simulator=?, requires_approval=?, provider_id=?, prompt=?, next_run_at=?, updated_at=?
      WHERE id=?
    `).run(
      patch.name !== undefined ? redactText(patch.name.trim() || existing.name) : existing.name,
      expression,
      kind,
      timezone,
      patch.missedRunPolicy ?? existing.missedRunPolicy,
      patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (existing.enabled ? 1 : 0),
      patch.allowSimulator !== undefined ? (patch.allowSimulator ? 1 : 0) : (existing.allowSimulator ? 1 : 0),
      patch.requiresApproval !== undefined ? (patch.requiresApproval ? 1 : 0) : (existing.requiresApproval ? 1 : 0),
      patch.providerId !== undefined ? (patch.providerId?.trim() || null) : existing.providerId,
      patch.prompt !== undefined ? redactText(patch.prompt.trim() || existing.prompt) : existing.prompt,
      nextRunAt,
      nowMs,
      id,
    );
    return this.getSchedule(id)!;
  }

  deleteSchedule(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM aa_schedules WHERE id = ?').run(id).changes ?? 0) > 0;
  }

  async evaluateDueSchedules(nowMs = Date.now()): Promise<Array<{ scheduleId: string; action: 'skipped' | 'triggered'; run: AutomationRun | null }>> {
    const due = this.db.prepare(
      'SELECT * FROM aa_schedules WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?',
    ).all(nowMs) as Array<Record<string, unknown>>;
    const results: Array<{ scheduleId: string; action: 'skipped' | 'triggered'; run: AutomationRun | null }> = [];

    for (const row of due) {
      const s = this.mapSchedule(row);
      const nextAfterThis = computeNextRunAt(s.kind, s.expression, s.timezone, s.nextRunAt ?? nowMs);
      const futureNext = computeNextRunAt(s.kind, s.expression, s.timezone, nowMs);
      const missedMultiple = s.nextRunAt !== null && nextAfterThis <= nowMs;

      if (missedMultiple && s.missedRunPolicy === 'skip') {
        this.db.prepare(`
          UPDATE aa_schedules
          SET next_run_at = ?, last_run_status = 'skipped', last_error = ?, updated_at = ?
          WHERE id = ?
        `).run(futureNext, 'Missed run skipped by missedRunPolicy=skip.', nowMs, s.id);
        results.push({ scheduleId: s.id, action: 'skipped', run: null });
        continue;
      }

      const run = await this.triggerRun({
        projectId: s.projectId,
        missionId: s.missionId,
        sourceType: 'schedule',
        sourceId: s.id,
        deliveryId: null,
        providerId: s.providerId,
        allowSimulator: s.allowSimulator,
        requiresApproval: s.requiresApproval,
        summary: `Scheduled run: ${s.name}`,
        payload: { scheduleId: s.id, prompt: s.prompt, expression: s.expression },
        nowMs,
      });

      this.db.prepare(`
        UPDATE aa_schedules
        SET next_run_at = ?, last_run_at = ?, last_run_status = ?, last_error = ?, updated_at = ?
        WHERE id = ?
      `).run(futureNext, nowMs, run.status, run.error, nowMs, s.id);
      results.push({ scheduleId: s.id, action: 'triggered', run });
    }
    return results;
  }

  // ---- Webhooks (HMAC-SHA256 + Idempotency) ----

  listWebhooks(projectId?: string): WebhookTrigger[] {
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM aa_webhooks WHERE project_id = ? ORDER BY created_at DESC').all(projectId)
      : this.db.prepare('SELECT * FROM aa_webhooks ORDER BY created_at DESC').all()) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWebhook(r));
  }

  getWebhook(id: string): WebhookTrigger | null {
    const row = this.db.prepare('SELECT * FROM aa_webhooks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapWebhook(row) : null;
  }

  createWebhook(req: CreateWebhookRequest): WebhookTrigger {
    const name = req.name.trim();
    const promptTemplate = req.promptTemplate.trim();
    if (!name || !promptTemplate) throw new AgentsAutoError(400, 'Webhook name and promptTemplate are required.');
    const secretEnvKey = assertEnvKeyName(req.secretEnvKey, 'secretEnvKey');
    const id = randomUUID();
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO aa_webhooks (
        id, project_id, mission_id, name, event_filter, enabled, secret_env_key,
        requires_approval, allow_simulator, provider_id, prompt_template,
        last_delivery_at, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
    `).run(
      id,
      req.projectId,
      req.missionId ?? null,
      redactText(name),
      req.eventFilter?.trim() || null,
      req.enabled !== false ? 1 : 0,
      secretEnvKey,
      req.requiresApproval !== false ? 1 : 0,
      req.allowSimulator ? 1 : 0,
      req.providerId?.trim() || null,
      redactText(promptTemplate),
      now,
      now,
    );
    return this.getWebhook(id)!;
  }

  deleteWebhook(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM aa_webhooks WHERE id = ?').run(id).changes ?? 0) > 0;
  }

  async processWebhookDelivery(input: {
    webhookId: string;
    rawBody: Buffer | string;
    signatureHeader: string | undefined;
    deliveryId: string | undefined;
    eventType?: string | undefined;
  }): Promise<WebhookProcessResult> {
    const webhook = this.getWebhook(input.webhookId);
    if (!webhook) throw new AgentsAutoError(404, `Webhook trigger not found: ${input.webhookId}`);
    if (!webhook.enabled) {
      return { accepted: false, duplicate: false, signatureValid: false, run: null, reason: 'Webhook trigger is disabled.' };
    }

    const secret = this.env[webhook.secretEnvKey]?.trim();
    if (!secret) {
      const msg = `Webhook signing secret env var "${webhook.secretEnvKey}" is not configured (failing closed).`;
      this.db.prepare('UPDATE aa_webhooks SET last_error = ?, updated_at = ? WHERE id = ?').run(msg, Date.now(), webhook.id);
      throw new AgentsAutoError(503, msg);
    }

    const valid = verifyWebhookHmac(input.rawBody, input.signatureHeader, secret);
    if (!valid) {
      const msg = 'Invalid HMAC-SHA256 webhook signature.';
      this.db.prepare('UPDATE aa_webhooks SET last_error = ?, updated_at = ? WHERE id = ?').run(msg, Date.now(), webhook.id);
      return { accepted: false, duplicate: false, signatureValid: false, run: null, reason: msg };
    }

    if (webhook.eventFilter && input.eventType && webhook.eventFilter !== input.eventType) {
      return {
        accepted: false,
        duplicate: false,
        signatureValid: true,
        run: null,
        reason: `Event "${input.eventType}" did not match filter "${webhook.eventFilter}".`,
      };
    }

    const deliveryId = input.deliveryId?.trim();
    if (!deliveryId) {
      throw new AgentsAutoError(400, 'deliveryId header or field is required for idempotency deduplication.');
    }

    const existingDelivery = this.db.prepare(
      'SELECT run_id FROM aa_webhook_deliveries WHERE webhook_id = ? AND delivery_id = ?',
    ).get(webhook.id, deliveryId) as { run_id: string | null } | undefined;

    if (existingDelivery) {
      const existingRun = existingDelivery.run_id ? this.getRun(existingDelivery.run_id) : null;
      return {
        accepted: false,
        duplicate: true,
        signatureValid: true,
        run: existingRun,
        reason: `Duplicate deliveryId "${deliveryId}" ignored.`,
      };
    }

    let parsedPayload: Record<string, unknown> = {};
    try {
      const text = Buffer.isBuffer(input.rawBody) ? input.rawBody.toString('utf8') : input.rawBody;
      const val = JSON.parse(text);
      if (val && typeof val === 'object') parsedPayload = val as Record<string, unknown>;
    } catch {
      parsedPayload = { rawPreview: 'non-json payload' };
    }

    const now = Date.now();
    this.db.prepare(
      'INSERT INTO aa_webhook_deliveries (webhook_id, delivery_id, run_id, received_at) VALUES (?, ?, NULL, ?)',
    ).run(webhook.id, deliveryId, now);

    const run = await this.triggerRun({
      projectId: webhook.projectId,
      missionId: webhook.missionId,
      sourceType: 'webhook',
      sourceId: webhook.id,
      deliveryId,
      providerId: webhook.providerId,
      allowSimulator: webhook.allowSimulator,
      requiresApproval: webhook.requiresApproval,
      summary: `Webhook "${webhook.name}" (${input.eventType ?? 'event'})`,
      payload: parsedPayload,
      nowMs: now,
    });

    this.db.prepare('UPDATE aa_webhook_deliveries SET run_id = ? WHERE webhook_id = ? AND delivery_id = ?').run(
      run.id,
      webhook.id,
      deliveryId,
    );
    this.db.prepare('UPDATE aa_webhooks SET last_delivery_at = ?, last_error = NULL, updated_at = ? WHERE id = ?').run(
      now,
      now,
      webhook.id,
    );

    return {
      accepted: true,
      duplicate: false,
      signatureValid: true,
      run,
      reason: run.status === 'blocked-budget'
        ? `Webhook accepted, but run blocked by budget: ${run.error}`
        : run.status === 'pending-approval'
          ? 'Webhook accepted; awaiting explicit approval before dispatch.'
          : `Webhook accepted (run status: ${run.status}).`,
    };
  }

  // ---- Connectors & GitHub Intake ----

  listConnectors(projectId?: string): ConnectorConfig[] {
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM aa_connectors WHERE project_id = ? ORDER BY kind ASC, name ASC').all(projectId)
      : this.db.prepare('SELECT * FROM aa_connectors ORDER BY kind ASC, name ASC').all()) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapConnector(r));
  }

  getConnector(id: string): ConnectorConfig | null {
    const row = this.db.prepare('SELECT * FROM aa_connectors WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapConnector(row) : null;
  }

  createConnector(req: CreateConnectorRequest): ConnectorConfig {
    if (!VALID_CONNECTOR_KINDS.has(req.kind)) {
      throw new AgentsAutoError(400, `Unsupported connector kind: "${req.kind}"`);
    }
    const name = req.name.trim();
    if (!name) throw new AgentsAutoError(400, 'Connector name is required.');
    const secretEnvKey = req.secretEnvKey?.trim() ? assertEnvKeyName(req.secretEnvKey, 'secretEnvKey') : null;
    const baseUrl = req.baseUrl?.trim() ? redactText(req.baseUrl.trim()) : null;
    const repository = req.repository?.trim() || null;
    const channelOrTarget = req.channelOrTarget?.trim() || null;
    const assessed = this.assessConnectorStatus(req.kind, baseUrl, repository, channelOrTarget, secretEnvKey);
    const id = randomUUID();
    const now = Date.now();

    this.db.prepare(`
      INSERT INTO aa_connectors (
        id, project_id, kind, name, enabled, base_url, repository, channel_or_target,
        secret_env_key, status, status_detail, last_checked_at, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
    `).run(
      id,
      req.projectId,
      req.kind,
      redactText(name),
      req.enabled !== false ? 1 : 0,
      baseUrl,
      repository,
      channelOrTarget,
      secretEnvKey,
      assessed.status,
      assessed.detail,
      now,
      now,
    );
    return this.getConnector(id)!;
  }

  updateConnector(id: string, patch: Partial<CreateConnectorRequest>): ConnectorConfig {
    const existing = this.getConnector(id);
    if (!existing) throw new AgentsAutoError(404, `Connector not found: ${id}`);
    const secretEnvKey = patch.secretEnvKey !== undefined
      ? (patch.secretEnvKey?.trim() ? assertEnvKeyName(patch.secretEnvKey, 'secretEnvKey') : null)
      : existing.secretEnvKey;
    const baseUrl = patch.baseUrl !== undefined ? (patch.baseUrl?.trim() || null) : existing.baseUrl;
    const repository = patch.repository !== undefined ? (patch.repository?.trim() || null) : existing.repository;
    const channelOrTarget = patch.channelOrTarget !== undefined ? (patch.channelOrTarget?.trim() || null) : existing.channelOrTarget;
    const assessed = this.assessConnectorStatus(existing.kind, baseUrl, repository, channelOrTarget, secretEnvKey);

    this.db.prepare(`
      UPDATE aa_connectors
      SET name=?, enabled=?, base_url=?, repository=?, channel_or_target=?, secret_env_key=?,
          status=?, status_detail=?, last_error=NULL, updated_at=?
      WHERE id=?
    `).run(
      patch.name !== undefined ? redactText(patch.name.trim() || existing.name) : existing.name,
      patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (existing.enabled ? 1 : 0),
      baseUrl,
      repository,
      channelOrTarget,
      secretEnvKey,
      assessed.status,
      assessed.detail,
      Date.now(),
      id,
    );
    return this.getConnector(id)!;
  }

  deleteConnector(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM aa_connectors WHERE id = ?').run(id).changes ?? 0) > 0;
  }

  async fetchGitHubIntake(connectorId: string): Promise<IntakeResult> {
    const connector = this.getConnector(connectorId);
    if (!connector) throw new AgentsAutoError(404, `Connector not found: ${connectorId}`);
    if (connector.kind !== 'github') {
      throw new AgentsAutoError(400, `Connector "${connector.name}" is kind "${connector.kind}", not "github".`);
    }
    if (!connector.enabled || !connector.repository) {
      return {
        connectorId,
        status: 'unconfigured',
        configured: false,
        items: [],
        source: 'none',
        message: 'GitHub connector is disabled or missing repository (owner/repo).',
      };
    }

    const token = connector.secretEnvKey ? this.env[connector.secretEnvKey]?.trim() : undefined;
    const now = Date.now();

    if (token) {
      try {
        const res = await this.fetchFn(
          `https://api.github.com/repos/${connector.repository}/issues?state=open&per_page=15`,
          {
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: 'application/vnd.github+json',
              'User-Agent': 'forge-automation',
            },
            signal: AbortSignal.timeout(6000),
          },
        );
        if (!res.ok) {
          const errMsg = `GitHub API returned HTTP ${res.status}.`;
          this.db.prepare('UPDATE aa_connectors SET status=?, last_checked_at=?, last_error=?, updated_at=? WHERE id=?')
            .run('error', now, errMsg, now, connectorId);
          return { connectorId, status: 'error', configured: true, items: [], source: 'github-api', message: errMsg };
        }
        const rawItems = (await res.json()) as Array<Record<string, unknown>>;
        const items: IntakeItem[] = rawItems.map((it) => ({
          externalId: String(it.number ?? it.id),
          source: 'github',
          kind: it.pull_request ? 'pr' : 'issue',
          title: redactText(String(it.title ?? '')),
          url: String(it.html_url ?? ''),
          author: (it.user as { login?: string } | null)?.login ?? null,
          state: String(it.state ?? 'open'),
          labels: Array.isArray(it.labels)
            ? it.labels.map((l) => String((l as { name?: string })?.name ?? l)).filter(Boolean)
            : [],
          bodyPreview: redactText(String(it.body ?? '').slice(0, 280)),
        }));
        this.db.prepare('UPDATE aa_connectors SET status=?, last_checked_at=?, last_error=NULL, updated_at=? WHERE id=?')
          .run('configured', now, now, connectorId);
        return { connectorId, status: 'configured', configured: true, items, source: 'github-api', message: `Fetched ${items.length} open item(s).` };
      } catch (err) {
        const errMsg = redactText(err instanceof Error ? err.message : 'GitHub API intake failed.');
        this.db.prepare('UPDATE aa_connectors SET status=?, last_checked_at=?, last_error=?, updated_at=? WHERE id=?')
          .run('error', now, errMsg, now, connectorId);
        return { connectorId, status: 'error', configured: true, items: [], source: 'github-api', message: errMsg };
      }
    }

    const ghRes = await this.execGh([
      'issue',
      'list',
      '--repo',
      connector.repository,
      '--limit',
      '15',
      '--json',
      'number,title,url,author,state,labels,body',
    ]);
    if (!ghRes.ok) {
      this.db.prepare('UPDATE aa_connectors SET status=?, last_checked_at=?, last_error=?, updated_at=? WHERE id=?')
        .run('unconfigured', now, redactText(ghRes.stderr || 'gh CLI unavailable or unauthenticated.'), now, connectorId);
      return {
        connectorId,
        status: 'unconfigured',
        configured: false,
        items: [],
        source: 'none',
        message: redactText(ghRes.stderr.trim() || 'Neither token env var nor authenticated gh CLI is available.'),
      };
    }

    try {
      const parsed = JSON.parse(ghRes.stdout) as Array<Record<string, unknown>>;
      const items: IntakeItem[] = parsed.map((it) => ({
        externalId: String(it.number ?? ''),
        source: 'github',
        kind: 'issue',
        title: redactText(String(it.title ?? '')),
        url: String(it.url ?? ''),
        author: (it.author as { login?: string } | null)?.login ?? null,
        state: String(it.state ?? 'OPEN').toLowerCase(),
        labels: Array.isArray(it.labels)
          ? it.labels.map((l) => String((l as { name?: string })?.name ?? l)).filter(Boolean)
          : [],
        bodyPreview: redactText(String(it.body ?? '').slice(0, 280)),
      }));
      this.db.prepare('UPDATE aa_connectors SET status=?, last_checked_at=?, last_error=NULL, updated_at=? WHERE id=?')
        .run('configured', now, now, connectorId);
      return { connectorId, status: 'configured', configured: true, items, source: 'gh-cli', message: `Fetched ${items.length} open issue(s) via gh CLI.` };
    } catch {
      return {
        connectorId,
        status: 'error',
        configured: true,
        items: [],
        source: 'gh-cli',
        message: 'Failed to parse gh CLI JSON output.',
      };
    }
  }

  // ---- Triggered Run Lifecycle, Gates & History ----

  listRuns(filter: { projectId?: string; missionId?: string; limit?: number } = {}): AutomationRun[] {
    const safeLimit = Math.min(Math.max(1, filter.limit ?? 100), 500);
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.projectId) {
      clauses.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.missionId) {
      clauses.push('mission_id = ?');
      params.push(filter.missionId);
    }
    let sql = 'SELECT * FROM aa_runs';
    if (clauses.length) sql += ` WHERE ${clauses.join(' AND ')}`;
    sql += ' ORDER BY created_at DESC LIMIT ?';
    params.push(safeLimit);
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRun(r));
  }

  getRun(id: string): AutomationRun | null {
    const row = this.db.prepare('SELECT * FROM aa_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRun(row) : null;
  }

  async triggerRun(input: {
    projectId: string;
    missionId?: string | null;
    sourceType: AutomationRun['sourceType'];
    sourceId?: string | null;
    deliveryId?: string | null;
    providerId?: string | null;
    allowSimulator?: boolean;
    requiresApproval?: boolean;
    summary: string;
    payload?: Record<string, unknown> | null;
    nowMs?: number;
  }): Promise<AutomationRun> {
    const id = randomUUID();
    const now = input.nowMs ?? Date.now();
    const missionId = input.missionId ?? null;
    const requiresApproval = input.requiresApproval !== false;
    const payloadJson = input.payload ? JSON.stringify(redactValue(input.payload)) : null;

    // 1. Enforce mission budget gate before dispatching or queuing.
    if (missionId) {
      const budgetCheck = this.routingBudget.evaluateBudget(missionId, this.countActiveRuns(missionId));
      if (!budgetCheck.allowed) {
        const err = budgetCheck.reasons.join(' ') || 'Mission budget paused.';
        return this.insertRun({
          id,
          projectId: input.projectId,
          missionId,
          sourceType: input.sourceType,
          sourceId: input.sourceId ?? null,
          deliveryId: input.deliveryId ?? null,
          status: 'blocked-budget',
          approvalRequired: requiresApproval,
          approvedBy: null,
          approvedAt: null,
          budgetBlocked: true,
          cancelRequested: false,
          providerId: input.providerId ?? null,
          summary: redactText(input.summary),
          error: redactText(err),
          payloadJson,
          startedAt: null,
          completedAt: now,
          createdAt: now,
        });
      }
    }

    // 2. Enforce provider usability & explicit simulator opt-in gate when a provider is specified.
    if (input.providerId) {
      try {
        await this.registry.assertProviderUsable(input.providerId, { allowSimulator: Boolean(input.allowSimulator) });
      } catch (err) {
        return this.insertRun({
          id,
          projectId: input.projectId,
          missionId,
          sourceType: input.sourceType,
          sourceId: input.sourceId ?? null,
          deliveryId: input.deliveryId ?? null,
          status: 'failed',
          approvalRequired: requiresApproval,
          approvedBy: null,
          approvedAt: null,
          budgetBlocked: false,
          cancelRequested: false,
          providerId: input.providerId,
          summary: redactText(input.summary),
          error: redactText(err instanceof Error ? err.message : 'Provider rejected.'),
          payloadJson,
          startedAt: null,
          completedAt: now,
          createdAt: now,
        });
      }
    }

    // 3. Enforce explicit approval gate.
    if (requiresApproval) {
      return this.insertRun({
        id,
        projectId: input.projectId,
        missionId,
        sourceType: input.sourceType,
        sourceId: input.sourceId ?? null,
        deliveryId: input.deliveryId ?? null,
        status: 'pending-approval',
        approvalRequired: true,
        approvedBy: null,
        approvedAt: null,
        budgetBlocked: false,
        cancelRequested: false,
        providerId: input.providerId ?? null,
        summary: redactText(input.summary),
        error: null,
        payloadJson,
        startedAt: null,
        completedAt: null,
        createdAt: now,
      });
    }

    // 4. Dispatch immediately when auto-approved and within budget.
    const run = this.insertRun({
      id,
      projectId: input.projectId,
      missionId,
      sourceType: input.sourceType,
      sourceId: input.sourceId ?? null,
      deliveryId: input.deliveryId ?? null,
      status: 'queued',
      approvalRequired: false,
      approvedBy: 'policy:auto-approved',
      approvedAt: now,
      budgetBlocked: false,
      cancelRequested: false,
      providerId: input.providerId ?? null,
      summary: redactText(input.summary),
      error: null,
      payloadJson,
      startedAt: now,
      completedAt: null,
      createdAt: now,
    });
    return this.executeRun(run);
  }

  private insertRun(run: AutomationRun): AutomationRun {
    this.db.prepare(`
      INSERT INTO aa_runs (
        id, project_id, mission_id, source_type, source_id, delivery_id,
        status, approval_required, approved_by, approved_at, budget_blocked,
        cancel_requested, provider_id, summary, error, payload_json,
        started_at, completed_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      run.id,
      run.projectId,
      run.missionId,
      run.sourceType,
      run.sourceId,
      run.deliveryId,
      run.status,
      run.approvalRequired ? 1 : 0,
      run.approvedBy,
      run.approvedAt,
      run.budgetBlocked ? 1 : 0,
      run.cancelRequested ? 1 : 0,
      run.providerId,
      run.summary,
      run.error,
      run.payloadJson,
      run.startedAt,
      run.completedAt,
      run.createdAt,
    );
    return run;
  }

  private async executeRun(run: AutomationRun): Promise<AutomationRun> {
    if (!this.onDispatchRun) {
      return run;
    }
    this.db.prepare("UPDATE aa_runs SET status='running', started_at=? WHERE id=?").run(Date.now(), run.id);
    try {
      const outcome = await this.onDispatchRun(this.getRun(run.id)!);
      const current = this.getRun(run.id)!;
      if (current.cancelRequested) {
        this.db.prepare("UPDATE aa_runs SET status='cancelled', completed_at=? WHERE id=?").run(Date.now(), run.id);
      } else {
        this.db.prepare("UPDATE aa_runs SET status='completed', summary=?, completed_at=? WHERE id=?").run(
          redactText(outcome?.summary ?? current.summary),
          Date.now(),
          run.id,
        );
      }
    } catch (err) {
      this.db.prepare("UPDATE aa_runs SET status='failed', error=?, completed_at=? WHERE id=?").run(
        redactText(err instanceof Error ? err.message : 'Run dispatch failed.'),
        Date.now(),
        run.id,
      );
    }
    return this.getRun(run.id)!;
  }

  async approveRun(runId: string, approvedBy: string): Promise<AutomationRun> {
    const run = this.getRun(runId);
    if (!run) throw new AgentsAutoError(404, `Automation run not found: ${runId}`);
    if (run.status !== 'pending-approval') {
      throw new AgentsAutoError(409, `Run "${runId}" is "${run.status}" and cannot be approved.`);
    }
    if (run.missionId) {
      const budgetCheck = this.routingBudget.evaluateBudget(run.missionId, this.countActiveRuns(run.missionId));
      if (!budgetCheck.allowed) {
        const err = budgetCheck.reasons.join(' ');
        this.db.prepare("UPDATE aa_runs SET status='blocked-budget', budget_blocked=1, error=?, completed_at=? WHERE id=?")
          .run(redactText(err), Date.now(), runId);
        throw new AgentsAutoError(409, err);
      }
    }
    const now = Date.now();
    this.db.prepare("UPDATE aa_runs SET status='queued', approved_by=?, approved_at=?, started_at=? WHERE id=?")
      .run(approvedBy, now, now, runId);
    return this.executeRun(this.getRun(runId)!);
  }

  cancelRun(runId: string): AutomationRun {
    const run = this.getRun(runId);
    if (!run) throw new AgentsAutoError(404, `Automation run not found: ${runId}`);
    if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') {
      return run;
    }
    this.db.prepare("UPDATE aa_runs SET status='cancelled', cancel_requested=1, completed_at=? WHERE id=?")
      .run(Date.now(), runId);
    return this.getRun(runId)!;
  }
}
