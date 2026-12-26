import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  SessionControlDescriptor,
  SessionHandoffRecord,
  SessionPruneResult,
  SessionRetentionPolicy,
  SessionSearchQuery,
  StructuredSessionEvent,
  StructuredSessionEventType,
  StructuredSessionRecord,
} from '../../../../packages/protocol/src/agentsAuto.ts';
import { redactText, redactValue } from '../runtime/redact.ts';
import { AgentsAutoError, type ProviderRegistry } from './providerRegistry.ts';

const ACTIVE_STATES = new Set(['starting', 'running', 'waiting-input', 'waiting-approval', 'verifying']);
const DEFAULT_MAX_AGE_DAYS = 30;
const DEFAULT_MAX_SESSIONS = 200;

export function initSessionStoreTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS aa_sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      mission_id TEXT,
      task_id TEXT,
      name TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      provider_session_id TEXT,
      state TEXT NOT NULL,
      worktree_name TEXT,
      branch_name TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      event_count INTEGER NOT NULL DEFAULT 0,
      last_event_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS aa_session_events (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      mission_id TEXT,
      task_id TEXT,
      provider_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      tool_name TEXT,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      payload_json TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES aa_sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS aa_session_handoffs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      mission_id TEXT,
      task_id TEXT,
      kind TEXT NOT NULL,
      from_actor TEXT NOT NULL,
      to_actor TEXT NOT NULL,
      summary TEXT NOT NULL,
      reason TEXT,
      branch_name TEXT,
      resume_mode TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS aa_retention_policy (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      max_age_days INTEGER NOT NULL DEFAULT 30,
      max_sessions INTEGER NOT NULL DEFAULT 200,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_aa_session_events_session ON aa_session_events (session_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_aa_session_events_search ON aa_session_events (project_id, provider_id, tool_name, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_aa_handoffs_project ON aa_session_handoffs (project_id, created_at DESC);
  `);
}

export interface UpsertStructuredSessionInput {
  id: string;
  projectId: string;
  missionId?: string | null;
  taskId?: string | null;
  name: string;
  providerId: string;
  providerSessionId?: string | null;
  state: string;
  worktreeName?: string | null;
  branchName?: string | null;
  startedAt?: number;
  endedAt?: number | null;
}

export interface AppendSessionEventInput {
  sessionId: string;
  eventType: StructuredSessionEventType;
  role: 'human' | 'agent' | 'tool' | 'system';
  text: string;
  toolName?: string | null;
  payload?: Record<string, unknown> | null;
  createdAt?: number;
}

export interface RecordHandoffInput {
  sessionId: string;
  kind: 'agent-handoff' | 'human-takeover';
  fromActor: string;
  toActor: string;
  summary: string;
  reason?: string | null;
}

export class StructuredSessionStore {
  private readonly db: DatabaseSync;
  private readonly registry: ProviderRegistry;

  constructor(db: DatabaseSync, registry: ProviderRegistry) {
    this.db = db;
    this.registry = registry;
  }

  private mapSession(row: Record<string, unknown>): StructuredSessionRecord {
    const providerId = String(row.provider_id);
    const providerSessionId = row.provider_session_id ? String(row.provider_session_id) : null;
    const resume = this.registry.describeRecovery(providerId, Boolean(providerSessionId));
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      missionId: row.mission_id ? String(row.mission_id) : null,
      taskId: row.task_id ? String(row.task_id) : null,
      name: String(row.name),
      providerId,
      providerSessionId,
      state: String(row.state),
      worktreeName: row.worktree_name ? String(row.worktree_name) : null,
      branchName: row.branch_name ? String(row.branch_name) : null,
      supportsNativeResume: resume.supported,
      relaunchMode: resume.mode,
      resumeHint: resume.hint,
      startedAt: Number(row.started_at),
      endedAt: row.ended_at !== null && row.ended_at !== undefined ? Number(row.ended_at) : null,
      eventCount: Number(row.event_count ?? 0),
      lastEventAt: row.last_event_at !== null && row.last_event_at !== undefined ? Number(row.last_event_at) : null,
    };
  }

  private mapEvent(row: Record<string, unknown>): StructuredSessionEvent {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      projectId: String(row.project_id),
      missionId: row.mission_id ? String(row.mission_id) : null,
      taskId: row.task_id ? String(row.task_id) : null,
      providerId: String(row.provider_id),
      eventType: row.event_type as StructuredSessionEventType,
      toolName: row.tool_name ? String(row.tool_name) : null,
      role: row.role as StructuredSessionEvent['role'],
      text: String(row.text),
      payloadJson: row.payload_json ? String(row.payload_json) : null,
      createdAt: Number(row.created_at),
    };
  }

  upsertSession(input: UpsertStructuredSessionInput): StructuredSessionRecord {
    const id = input.id.trim();
    if (!id) throw new AgentsAutoError(400, 'Session id is required.');
    const existing = this.getSession(id);
    const startedAt = input.startedAt ?? existing?.startedAt ?? Date.now();
    const endedAt = input.endedAt !== undefined ? input.endedAt : (existing?.endedAt ?? null);
    const providerSessionId = input.providerSessionId !== undefined
      ? (input.providerSessionId?.trim() || null)
      : (existing?.providerSessionId ?? null);

    this.db.prepare(`
      INSERT INTO aa_sessions (
        id, project_id, mission_id, task_id, name, provider_id, provider_session_id,
        state, worktree_name, branch_name, started_at, ended_at, event_count, last_event_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        mission_id = excluded.mission_id,
        task_id = excluded.task_id,
        name = excluded.name,
        provider_id = excluded.provider_id,
        provider_session_id = excluded.provider_session_id,
        state = excluded.state,
        worktree_name = excluded.worktree_name,
        branch_name = excluded.branch_name,
        ended_at = excluded.ended_at
    `).run(
      id,
      input.projectId,
      input.missionId ?? existing?.missionId ?? null,
      input.taskId ?? existing?.taskId ?? null,
      redactText(input.name),
      input.providerId,
      providerSessionId,
      input.state,
      input.worktreeName ?? existing?.worktreeName ?? null,
      input.branchName ?? existing?.branchName ?? null,
      startedAt,
      endedAt,
      existing?.eventCount ?? 0,
      existing?.lastEventAt ?? null,
    );
    return this.getSession(id)!;
  }

  getSession(id: string): StructuredSessionRecord | null {
    const row = this.db.prepare('SELECT * FROM aa_sessions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSession(row) : null;
  }

  listSessions(projectId?: string, limit = 100): StructuredSessionRecord[] {
    const safeLimit = Math.min(Math.max(1, limit), 500);
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM aa_sessions WHERE project_id = ? ORDER BY started_at DESC LIMIT ?').all(projectId, safeLimit)
      : this.db.prepare('SELECT * FROM aa_sessions ORDER BY started_at DESC LIMIT ?').all(safeLimit)) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSession(r));
  }

  appendEvent(input: AppendSessionEventInput): StructuredSessionEvent {
    const session = this.getSession(input.sessionId);
    if (!session) throw new AgentsAutoError(404, `Session not found: ${input.sessionId}`);
    const id = randomUUID();
    const createdAt = input.createdAt ?? Date.now();
    const redactedText = redactText(input.text ?? '');
    const redactedPayload = input.payload ? JSON.stringify(redactValue(input.payload)) : null;

    this.db.prepare(`
      INSERT INTO aa_session_events (
        id, session_id, project_id, mission_id, task_id, provider_id,
        event_type, tool_name, role, text, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      session.id,
      session.projectId,
      session.missionId,
      session.taskId,
      session.providerId,
      input.eventType,
      input.toolName?.trim() || null,
      input.role,
      redactedText,
      redactedPayload,
      createdAt,
    );

    this.db.prepare(`
      UPDATE aa_sessions
      SET event_count = event_count + 1,
          last_event_at = CASE WHEN last_event_at IS NULL OR ? > last_event_at THEN ? ELSE last_event_at END
      WHERE id = ?
    `).run(createdAt, createdAt, session.id);

    const row = this.db.prepare('SELECT * FROM aa_session_events WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapEvent(row);
  }

  listEvents(sessionId: string, limit = 200): StructuredSessionEvent[] {
    const safeLimit = Math.min(Math.max(1, limit), 1000);
    const rows = this.db.prepare(
      'SELECT * FROM aa_session_events WHERE session_id = ? ORDER BY created_at ASC LIMIT ?',
    ).all(sessionId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEvent(r));
  }

  searchHistory(filter: SessionSearchQuery = {}): StructuredSessionEvent[] {
    const safeLimit = Math.min(Math.max(1, filter.limit ?? 100), 500);
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.projectId) {
      clauses.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.providerId) {
      clauses.push('provider_id = ?');
      params.push(filter.providerId);
    }
    if (filter.toolName) {
      clauses.push('LOWER(COALESCE(tool_name, \'\')) = LOWER(?)');
      params.push(filter.toolName.trim());
    }
    if (filter.taskId) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (typeof filter.fromTs === 'number' && Number.isFinite(filter.fromTs)) {
      clauses.push('created_at >= ?');
      params.push(filter.fromTs);
    }
    if (typeof filter.toTs === 'number' && Number.isFinite(filter.toTs)) {
      clauses.push('created_at <= ?');
      params.push(filter.toTs);
    }
    if (filter.query?.trim()) {
      const like = `%${filter.query.trim().toLowerCase()}%`;
      clauses.push(
        '(LOWER(text) LIKE ? OR LOWER(COALESCE(tool_name, \'\')) LIKE ? OR LOWER(provider_id) LIKE ? OR LOWER(COALESCE(task_id, \'\')) LIKE ? OR LOWER(COALESCE(payload_json, \'\')) LIKE ?)',
      );
      params.push(like, like, like, like, like);
    }

    let sql = 'SELECT * FROM aa_session_events';
    if (clauses.length) sql += ` WHERE ${clauses.join(' AND ')}`;
    sql += ' ORDER BY created_at DESC LIMIT ?';
    params.push(safeLimit);

    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEvent(r));
  }

  getControlDescriptor(sessionId: string): SessionControlDescriptor {
    const session = this.getSession(sessionId);
    if (!session) throw new AgentsAutoError(404, `Session not found: ${sessionId}`);
    const isActive = ACTIVE_STATES.has(session.state);
    const resume = this.registry.describeRecovery(session.providerId, Boolean(session.providerSessionId));
    const canResume = !isActive && resume.mode === 'native-resume';
    const canRelaunch = !isActive;

    return {
      sessionId: session.id,
      state: session.state,
      canStop: isActive,
      canResume,
      canRelaunch,
      mode: resume.mode,
      reason: isActive
        ? 'Session is currently active; stop before resuming or relaunching.'
        : resume.recoverySummary,
      resumeCommandHint: canResume && resume.hint && session.providerSessionId
        ? resume.hint.replace('<session-id>', session.providerSessionId)
        : resume.hint,
    };
  }

  // ---- Retention Policy & Pruning ----

  getRetentionPolicy(): SessionRetentionPolicy {
    const row = this.db.prepare('SELECT * FROM aa_retention_policy WHERE id = 1').get() as Record<string, unknown> | undefined;
    if (!row) {
      return {
        maxAgeDays: DEFAULT_MAX_AGE_DAYS,
        maxSessions: DEFAULT_MAX_SESSIONS,
        updatedAt: 0,
      };
    }
    return {
      maxAgeDays: Number(row.max_age_days),
      maxSessions: Number(row.max_sessions),
      updatedAt: Number(row.updated_at),
    };
  }

  setRetentionPolicy(patch: { maxAgeDays?: number; maxSessions?: number }): SessionRetentionPolicy {
    const current = this.getRetentionPolicy();
    const maxAgeDays = patch.maxAgeDays !== undefined ? Math.floor(Number(patch.maxAgeDays)) : current.maxAgeDays;
    const maxSessions = patch.maxSessions !== undefined ? Math.floor(Number(patch.maxSessions)) : current.maxSessions;
    if (!Number.isFinite(maxAgeDays) || maxAgeDays < 1 || maxAgeDays > 3650) {
      throw new AgentsAutoError(400, 'maxAgeDays must be between 1 and 3650.');
    }
    if (!Number.isFinite(maxSessions) || maxSessions < 1 || maxSessions > 10000) {
      throw new AgentsAutoError(400, 'maxSessions must be between 1 and 10000.');
    }
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO aa_retention_policy (id, max_age_days, max_sessions, updated_at)
      VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        max_age_days = excluded.max_age_days,
        max_sessions = excluded.max_sessions,
        updated_at = excluded.updated_at
    `).run(maxAgeDays, maxSessions, now);
    return this.getRetentionPolicy();
  }

  pruneSessions(nowMs = Date.now()): SessionPruneResult {
    const policy = this.getRetentionPolicy();
    const cutoffTs = nowMs - policy.maxAgeDays * 86_400_000;

    // Select non-active sessions that exceed age cutoff OR exceed maxSessions limit.
    const ended = this.db.prepare(`
      SELECT id, ended_at, started_at, event_count, state
      FROM aa_sessions
      ORDER BY COALESCE(ended_at, started_at) DESC
    `).all() as Array<{ id: string; ended_at: number | null; started_at: number; event_count: number; state: string }>;

    const toPrune = new Set<string>();
    let keptCount = 0;
    for (const s of ended) {
      if (ACTIVE_STATES.has(s.state)) {
        keptCount += 1;
        continue;
      }
      const refTs = s.ended_at ?? s.started_at;
      if (refTs < cutoffTs) {
        toPrune.add(s.id);
        continue;
      }
      keptCount += 1;
      if (keptCount > policy.maxSessions) {
        toPrune.add(s.id);
      }
    }

    let prunedEvents = 0;
    const deleteEventsStmt = this.db.prepare('DELETE FROM aa_session_events WHERE session_id = ?');
    const deleteSessionStmt = this.db.prepare('DELETE FROM aa_sessions WHERE id = ?');
    for (const id of toPrune) {
      const evRes = deleteEventsStmt.run(id);
      prunedEvents += Number(evRes.changes ?? 0);
      deleteSessionStmt.run(id);
    }

    return {
      prunedSessions: toPrune.size,
      prunedEvents,
      cutoffTs,
      maxSessions: policy.maxSessions,
    };
  }

  // ---- Agent Handoffs & Human Takeovers ----

  recordHandoff(input: RecordHandoffInput): SessionHandoffRecord {
    const session = this.getSession(input.sessionId);
    if (!session) throw new AgentsAutoError(404, `Session not found: ${input.sessionId}`);
    const fromActor = input.fromActor.trim();
    const toActor = input.toActor.trim();
    const summary = redactText(input.summary.trim());
    if (!fromActor || !toActor || !summary) {
      throw new AgentsAutoError(400, 'fromActor, toActor, and summary are required for handoff/takeover records.');
    }

    const id = randomUUID();
    const createdAt = Date.now();
    const reason = input.reason ? redactText(input.reason.trim()) : null;
    const record: SessionHandoffRecord = {
      id,
      sessionId: session.id,
      projectId: session.projectId,
      missionId: session.missionId,
      taskId: session.taskId,
      kind: input.kind === 'human-takeover' ? 'human-takeover' : 'agent-handoff',
      fromActor,
      toActor,
      summary,
      reason,
      branchName: session.branchName,
      resumeMode: session.relaunchMode,
      createdAt,
    };

    this.db.prepare(`
      INSERT INTO aa_session_handoffs (
        id, session_id, project_id, mission_id, task_id, kind,
        from_actor, to_actor, summary, reason, branch_name, resume_mode, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      record.sessionId,
      record.projectId,
      record.missionId,
      record.taskId,
      record.kind,
      record.fromActor,
      record.toActor,
      record.summary,
      record.reason,
      record.branchName,
      record.resumeMode,
      record.createdAt,
    );

    // Also record as a structured event inside the session timeline.
    this.appendEvent({
      sessionId: session.id,
      eventType: record.kind === 'human-takeover' ? 'takeover' : 'handoff',
      role: record.kind === 'human-takeover' ? 'human' : 'system',
      text: `${record.kind}: ${fromActor} -> ${toActor}. ${summary}`,
      payload: { handoffId: record.id, fromActor, toActor, reason, resumeMode: record.resumeMode },
      createdAt,
    });

    return record;
  }

  listHandoffs(projectId?: string, sessionId?: string): SessionHandoffRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (projectId) {
      clauses.push('project_id = ?');
      params.push(projectId);
    }
    if (sessionId) {
      clauses.push('session_id = ?');
      params.push(sessionId);
    }
    let sql = 'SELECT * FROM aa_session_handoffs';
    if (clauses.length) sql += ` WHERE ${clauses.join(' AND ')}`;
    sql += ' ORDER BY created_at DESC LIMIT 200';
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      projectId: String(r.project_id),
      missionId: r.mission_id ? String(r.mission_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      kind: (r.kind === 'human-takeover' ? 'human-takeover' : 'agent-handoff') as SessionHandoffRecord['kind'],
      fromActor: String(r.from_actor),
      toActor: String(r.to_actor),
      summary: String(r.summary),
      reason: r.reason ? String(r.reason) : null,
      branchName: r.branch_name ? String(r.branch_name) : null,
      resumeMode: (r.resume_mode === 'native-resume' ? 'native-resume' : 'fresh-relaunch'),
      createdAt: Number(r.created_at),
    }));
  }
}
