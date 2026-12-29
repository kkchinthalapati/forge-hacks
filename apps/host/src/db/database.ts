import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentMessage,
  AgentSession,
  AnchoredComment,
  ApprovalRequest,
  AuditEntry,
  CommentTargetType,
  ConflictRecord,
  ContextEntry,
  HandoffRecord,
  HookEvent,
  HookPolicy,
  Mission,
  Project,
  RoomInviteSummary,
  RoomRole,
  Task,
  UpdateHookPolicyRequest,
  VerificationReport,
} from '@forge/protocol';
import { initAgentsAutoTables } from '../automation/agentsAutoRoutes.ts';
import { initCollabIdeTables } from '../collab/collabIdeStore.ts';
import { initPreviewDesignTables } from '../preview/designFeedbackStore.ts';
import { initPluginTables } from '../plugins/pluginManager.ts';
import { initSshTables } from '../ssh/sshWorkspaceService.ts';
import { initWorkbenchTables } from '../workbench/workbenchRoutes.ts';

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function generateToken(prefix: string): string {
  return `${prefix}_${randomBytes(24).toString('base64url')}`;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface StoredRoomInvite {
  id: string;
  roomCode: string;
  tokenHash: string;
  role: Exclude<RoomRole, 'host'>;
  expiresAt: number;
  revoked: boolean;
  usedCount: number;
  createdAt: number;
}

const DEFAULT_HOOK_POLICIES: ReadonlyArray<{
  id: string;
  ruleKey: string;
  name: string;
  description: string;
  eventType: HookPolicy['eventType'];
  action: HookPolicy['action'];
  enabled: boolean;
}> = [
  {
    id: 'policy:enforce-owned-paths',
    ruleKey: 'enforce-owned-paths',
    name: 'Block edits outside owned paths',
    description: 'Deny PreToolUse file edits when the target path falls outside the task’s declared ownedPaths.',
    eventType: 'PreToolUse',
    action: 'deny',
    enabled: true,
  },
  {
    id: 'policy:approve-shell-commands',
    ruleKey: 'approve-shell-commands',
    name: 'Require approval for shell commands',
    description: 'Pause PreToolUse guarded/dangerous shell commands (install, delete, push, network, sudo) until a host or editor approves them.',
    eventType: 'PreToolUse',
    action: 'ask',
    enabled: true,
  },
  {
    id: 'policy:auto-verify-on-stop',
    ruleKey: 'auto-verify-on-stop',
    name: 'Auto-verify on Stop',
    description: 'Automatically trigger independent worktree verification when an agent fires a Stop hook.',
    eventType: 'Stop',
    action: 'allow',
    enabled: true,
  },
  {
    id: 'policy:block-leaked-secrets',
    ruleKey: 'block-leaked-secrets',
    name: 'Block leaked secrets',
    description: 'Scan PostToolUse outputs and payloads for API keys, tokens, and private keys and block leaks.',
    eventType: 'PostToolUse',
    action: 'deny',
    enabled: true,
  },
  {
    id: 'policy:warn-overlapping-edits',
    ruleKey: 'warn-overlapping-edits',
    name: 'Warn on overlapping edits',
    description: 'Flag and ask for review when an agent targets paths owned by another active task.',
    eventType: 'PreToolUse',
    action: 'ask',
    enabled: true,
  },
];

export class ForgeDb {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(filePath: string) {
    if (filePath !== ':memory:') {
      mkdirSync(path.dirname(filePath), { recursive: true });
    }
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /** Exposes the underlying SQLite handle for modular feature table initialization and stores. */
  rawDb(): DatabaseSync {
    return this.db;
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        default_branch TEXT NOT NULL,
        is_git_repo INTEGER NOT NULL,
        verify_config_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS missions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        objective TEXT NOT NULL,
        acceptance_criteria_json TEXT NOT NULL,
        status TEXT NOT NULL,
        planner_source TEXT NOT NULL,
        max_concurrent INTEGER NOT NULL,
        approved_by TEXT,
        approved_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        priority TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        depends_on_json TEXT NOT NULL,
        owned_paths_json TEXT NOT NULL,
        acceptance_criteria_json TEXT NOT NULL,
        worktree_name TEXT,
        worktree_path TEXT,
        branch_name TEXT,
        session_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        summary TEXT,
        error TEXT,
        latest_verification_id TEXT,
        merged_at INTEGER,
        merged_commit TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        mission_id TEXT,
        task_id TEXT,
        name TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        worktree_name TEXT,
        branch_name TEXT,
        state TEXT NOT NULL,
        brief_path TEXT,
        brief_delivery TEXT NOT NULL,
        pid INTEGER,
        exit_code INTEGER,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        last_output_at INTEGER,
        output_tail TEXT NOT NULL DEFAULT '',
        log_count INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS agent_tokens (
        token_hash TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        task_id TEXT,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        mission_id TEXT,
        task_id TEXT,
        from_kind TEXT NOT NULL,
        from_id TEXT NOT NULL,
        from_name TEXT NOT NULL,
        to_target TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        mission_id TEXT,
        task_id TEXT,
        session_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        decided_by TEXT,
        decision_note TEXT,
        tool_name TEXT,
        target_path TEXT,
        command TEXT,
        hook_event_id TEXT,
        created_at INTEGER NOT NULL,
        decided_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS conflicts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        mission_id TEXT,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        status TEXT NOT NULL,
        task_ids_json TEXT NOT NULL,
        paths_json TEXT NOT NULL,
        summary TEXT NOT NULL,
        suggestion TEXT NOT NULL,
        resolution TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS verifications (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        mission_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        worktree_name TEXT,
        attempt INTEGER NOT NULL,
        overall_status TEXT NOT NULL,
        checks_json TEXT NOT NULL,
        changed_files_json TEXT NOT NULL,
        scope_violations_json TEXT NOT NULL,
        secret_findings_json TEXT NOT NULL,
        insertions INTEGER NOT NULL,
        deletions INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        completed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS context_entries (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        mission_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        scope_paths_json TEXT NOT NULL,
        author_name TEXT NOT NULL,
        include_in_brief INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hook_events (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        mission_id TEXT,
        task_id TEXT,
        session_id TEXT,
        agent_name TEXT,
        event_type TEXT NOT NULL,
        tool_name TEXT,
        target_path TEXT,
        command TEXT,
        summary TEXT NOT NULL,
        decision TEXT NOT NULL,
        approval_id TEXT,
        payload_json TEXT,
        duration_ms INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hook_policies (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        action TEXT NOT NULL,
        rule_key TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS anchored_comments (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        mission_id TEXT,
        task_id TEXT,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        line_number INTEGER,
        file_path TEXT,
        author_id TEXT NOT NULL,
        author_name TEXT NOT NULL,
        author_role TEXT NOT NULL,
        body TEXT NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        mission_id TEXT,
        task_id TEXT,
        from_name TEXT NOT NULL,
        from_kind TEXT NOT NULL,
        to_name TEXT NOT NULL,
        to_kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        branch_name TEXT,
        worktree_path TEXT,
        decisions_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS room_invites (
        id TEXT PRIMARY KEY,
        room_code TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        used_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cloud_outbox (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        table_name TEXT NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        synced_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_messages_project_created ON messages (project_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_hook_events_project_created ON hook_events (project_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_comments_project_target ON anchored_comments (project_id, target_type, target_id);
      CREATE INDEX IF NOT EXISTS idx_handoffs_project_created ON handoffs (project_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_cloud_outbox_due ON cloud_outbox (room_id, status, next_attempt_at, created_at);
    `);

    // Idempotent upgrades for existing approvals tables created before hooks support
    this.ensureColumn('approvals', 'tool_name', 'TEXT');
    this.ensureColumn('approvals', 'target_path', 'TEXT');
    this.ensureColumn('approvals', 'command', 'TEXT');
    this.ensureColumn('approvals', 'hook_event_id', 'TEXT');

    // Idempotent upgrades for trust/verification integrity fields
    this.ensureColumn('tasks', 'prerequisite_commit', 'TEXT');
    this.ensureColumn('tasks', 'verification_stale', 'INTEGER DEFAULT 0');
    this.ensureColumn('tasks', 'manual_approval_required', 'INTEGER DEFAULT 0');
    this.ensureColumn('tasks', 'plan_baseline_json', 'TEXT');

    this.ensureColumn('verifications', 'base_branch', 'TEXT');
    this.ensureColumn('verifications', 'base_commit', 'TEXT');
    this.ensureColumn('verifications', 'head_commit', 'TEXT');
    this.ensureColumn('verifications', 'tree_hash', 'TEXT');
    this.ensureColumn('verifications', 'content_digest', 'TEXT');
    this.ensureColumn('verifications', 'config_digest', 'TEXT');
    this.ensureColumn('verifications', 'stale', 'INTEGER DEFAULT 0');
    this.ensureColumn('verifications', 'stale_reason', 'TEXT');
    this.ensureColumn('verifications', 'manual_sign_off_required', 'INTEGER DEFAULT 0');
    this.ensureColumn('verifications', 'manual_signed_off_by', 'TEXT');
    this.ensureColumn('verifications', 'manual_signed_off_at', 'INTEGER');
    this.ensureColumn('verifications', 'manual_sign_off_note', 'TEXT');
    this.ensureColumn('verifications', 'incomplete_reasons_json', 'TEXT');
    this.ensureColumn('verifications', 'waived_checks_json', 'TEXT');
    this.ensureColumn('verifications', 'mutated_during_verification', 'INTEGER DEFAULT 0');

    // Seed default hook policy rows idempotently
    const now = Date.now();
    const insertPolicy = this.db.prepare(`
      INSERT OR IGNORE INTO hook_policies (id, project_id, name, description, enabled, event_type, action, rule_key, updated_at)
      VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const p of DEFAULT_HOOK_POLICIES) {
      insertPolicy.run(p.id, p.name, p.description, p.enabled ? 1 : 0, p.eventType, p.action, p.ruleKey, now);
    }
    // Idempotent self-heal for existing DBs seeded with block-leaked-secrets on PreToolUse
    this.db.prepare(`
      UPDATE hook_policies
      SET event_type = 'PostToolUse',
          description = 'Scan PostToolUse outputs and payloads for API keys, tokens, and private keys and block leaks.'
      WHERE rule_key = 'block-leaked-secrets' AND event_type != 'PostToolUse'
    `).run();

    // Initialize Wave 1 expansion module tables idempotently
    initCollabIdeTables(this.db);
    initWorkbenchTables(this.db);
    initAgentsAutoTables(this.db);
    initPreviewDesignTables(this.db);

    // Initialize Wave 2 expansion module tables idempotently
    initPluginTables(this.db);
    initSshTables(this.db);
  }

  // ---- Row Mappers ----
  private mapProject(r: Record<string, unknown>): Project {
    return {
      id: String(r.id),
      name: String(r.name),
      rootPath: String(r.root_path),
      defaultBranch: String(r.default_branch),
      isGitRepo: Boolean(r.is_git_repo),
      verifyConfig: parseJson(r.verify_config_json, {
        typecheckCmd: null,
        testCmd: null,
        buildCmd: null,
        regressionCmd: null,
        autoVerify: true,
        autoRepair: true,
        maxRepairAttempts: 2,
      }),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapMission(r: Record<string, unknown>): Mission {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      title: String(r.title),
      objective: String(r.objective),
      acceptanceCriteria: parseJson(r.acceptance_criteria_json, []),
      status: r.status as Mission['status'],
      plannerSource: r.planner_source as Mission['plannerSource'],
      maxConcurrent: Number(r.max_concurrent),
      approvedBy: r.approved_by ? String(r.approved_by) : null,
      approvedAt: r.approved_at ? Number(r.approved_at) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapTask(r: Record<string, unknown>): Task {
    return {
      id: String(r.id),
      missionId: String(r.mission_id),
      projectId: String(r.project_id),
      title: String(r.title),
      description: String(r.description),
      status: r.status as Task['status'],
      priority: r.priority as Task['priority'],
      providerId: String(r.provider_id),
      dependsOn: parseJson(r.depends_on_json, []),
      ownedPaths: parseJson(r.owned_paths_json, []),
      acceptanceCriteria: parseJson(r.acceptance_criteria_json, []),
      worktreeName: r.worktree_name ? String(r.worktree_name) : null,
      worktreePath: r.worktree_path ? String(r.worktree_path) : null,
      branchName: r.branch_name ? String(r.branch_name) : null,
      sessionId: r.session_id ? String(r.session_id) : null,
      attempts: Number(r.attempts),
      maxAttempts: Number(r.max_attempts),
      summary: r.summary ? String(r.summary) : null,
      error: r.error ? String(r.error) : null,
      latestVerificationId: r.latest_verification_id ? String(r.latest_verification_id) : null,
      mergedAt: r.merged_at ? Number(r.merged_at) : null,
      mergedCommit: r.merged_commit ? String(r.merged_commit) : null,
      prerequisiteCommit: r.prerequisite_commit ? String(r.prerequisite_commit) : null,
      verificationStale: Boolean(r.verification_stale),
      manualApprovalRequired: Boolean(r.manual_approval_required),
      planBaseline: parseJson(r.plan_baseline_json, null),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapMessage(r: Record<string, unknown>): AgentMessage {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      missionId: r.mission_id ? String(r.mission_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      fromKind: r.from_kind as AgentMessage['fromKind'],
      fromId: String(r.from_id),
      fromName: String(r.from_name),
      toTarget: String(r.to_target),
      kind: r.kind as AgentMessage['kind'],
      body: String(r.body),
      createdAt: Number(r.created_at),
    };
  }

  private mapApproval(r: Record<string, unknown>): ApprovalRequest {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      missionId: r.mission_id ? String(r.mission_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      sessionId: r.session_id ? String(r.session_id) : null,
      kind: r.kind as ApprovalRequest['kind'],
      title: String(r.title),
      description: String(r.description),
      status: r.status as ApprovalRequest['status'],
      requestedBy: String(r.requested_by),
      decidedBy: r.decided_by ? String(r.decided_by) : null,
      decisionNote: r.decision_note ? String(r.decision_note) : null,
      toolName: r.tool_name ? String(r.tool_name) : null,
      targetPath: r.target_path ? String(r.target_path) : null,
      command: r.command ? String(r.command) : null,
      hookEventId: r.hook_event_id ? String(r.hook_event_id) : null,
      createdAt: Number(r.created_at),
      decidedAt: r.decided_at ? Number(r.decided_at) : null,
    };
  }

  private mapHookEvent(r: Record<string, unknown>): HookEvent {
    return {
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      missionId: r.mission_id ? String(r.mission_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      sessionId: r.session_id ? String(r.session_id) : null,
      agentName: r.agent_name ? String(r.agent_name) : null,
      eventType: r.event_type as HookEvent['eventType'],
      toolName: r.tool_name ? String(r.tool_name) : null,
      targetPath: r.target_path ? String(r.target_path) : null,
      command: r.command ? String(r.command) : null,
      summary: String(r.summary),
      decision: r.decision as HookEvent['decision'],
      approvalId: r.approval_id ? String(r.approval_id) : null,
      payloadJson: r.payload_json ? String(r.payload_json) : null,
      durationMs: r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : null,
      createdAt: Number(r.created_at),
    };
  }

  private mapHookPolicy(r: Record<string, unknown>): HookPolicy {
    return {
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      name: String(r.name),
      description: String(r.description),
      enabled: Boolean(r.enabled),
      eventType: r.event_type as HookPolicy['eventType'],
      action: r.action as HookPolicy['action'],
      ruleKey: String(r.rule_key) as HookPolicy['ruleKey'],
      updatedAt: Number(r.updated_at),
    };
  }

  private mapComment(r: Record<string, unknown>): AnchoredComment {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      missionId: r.mission_id ? String(r.mission_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      targetType: r.target_type as CommentTargetType,
      targetId: String(r.target_id),
      lineNumber: r.line_number !== null && r.line_number !== undefined ? Number(r.line_number) : null,
      filePath: r.file_path ? String(r.file_path) : null,
      authorId: String(r.author_id),
      authorName: String(r.author_name),
      authorRole: r.author_role as AnchoredComment['authorRole'],
      body: String(r.body),
      resolved: Boolean(r.resolved),
      createdAt: Number(r.created_at),
    };
  }

  private mapHandoff(r: Record<string, unknown>): HandoffRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      missionId: r.mission_id ? String(r.mission_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      fromName: String(r.from_name),
      fromKind: r.from_kind as HandoffRecord['fromKind'],
      toName: String(r.to_name),
      toKind: r.to_kind as HandoffRecord['toKind'],
      summary: String(r.summary),
      branchName: r.branch_name ? String(r.branch_name) : null,
      worktreePath: r.worktree_path ? String(r.worktree_path) : null,
      decisions: parseJson(r.decisions_json, []),
      createdAt: Number(r.created_at),
    };
  }

  // ---- Projects ----
  upsertProject(p: Project): void {
    this.db.prepare(`
      INSERT INTO projects (id, name, root_path, default_branch, is_git_repo, verify_config_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name,
        default_branch=excluded.default_branch,
        is_git_repo=excluded.is_git_repo,
        verify_config_json=excluded.verify_config_json,
        updated_at=excluded.updated_at
    `).run(p.id, p.name, p.rootPath, p.defaultBranch, p.isGitRepo ? 1 : 0, JSON.stringify(p.verifyConfig), p.createdAt, p.updatedAt);
  }

  listProjects(): Project[] {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProject(r));
  }

  getProject(id: string): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapProject(row) : null;
  }

  // ---- Missions ----
  upsertMission(m: Mission): void {
    this.db.prepare(`
      INSERT INTO missions (id, project_id, title, objective, acceptance_criteria_json, status, planner_source, max_concurrent, approved_by, approved_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title=excluded.title, objective=excluded.objective, acceptance_criteria_json=excluded.acceptance_criteria_json,
        status=excluded.status, planner_source=excluded.planner_source, max_concurrent=excluded.max_concurrent,
        approved_by=excluded.approved_by, approved_at=excluded.approved_at, updated_at=excluded.updated_at
    `).run(
      m.id, m.projectId, m.title, m.objective, JSON.stringify(m.acceptanceCriteria), m.status,
      m.plannerSource, m.maxConcurrent, m.approvedBy, m.approvedAt, m.createdAt, m.updatedAt,
    );
  }

  listMissions(projectId?: string): Mission[] {
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM missions WHERE project_id = ? ORDER BY created_at DESC').all(projectId)
      : this.db.prepare('SELECT * FROM missions ORDER BY created_at DESC').all()) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMission(r));
  }

  getMission(id: string): Mission | null {
    const row = this.db.prepare('SELECT * FROM missions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapMission(row) : null;
  }

  // ---- Tasks ----
  upsertTask(t: Task): void {
    this.db.prepare(`
      INSERT INTO tasks (
        id, mission_id, project_id, title, description, status, priority, provider_id,
        depends_on_json, owned_paths_json, acceptance_criteria_json, worktree_name,
        worktree_path, branch_name, session_id, attempts, max_attempts, summary, error,
        latest_verification_id, merged_at, merged_commit,
        prerequisite_commit, verification_stale, manual_approval_required, plan_baseline_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title=excluded.title, description=excluded.description, status=excluded.status,
        priority=excluded.priority, provider_id=excluded.provider_id, depends_on_json=excluded.depends_on_json,
        owned_paths_json=excluded.owned_paths_json, acceptance_criteria_json=excluded.acceptance_criteria_json,
        worktree_name=excluded.worktree_name, worktree_path=excluded.worktree_path, branch_name=excluded.branch_name,
        session_id=excluded.session_id, attempts=excluded.attempts, max_attempts=excluded.max_attempts,
        summary=excluded.summary, error=excluded.error, latest_verification_id=excluded.latest_verification_id,
        merged_at=excluded.merged_at, merged_commit=excluded.merged_commit,
        prerequisite_commit=excluded.prerequisite_commit,
        verification_stale=excluded.verification_stale,
        manual_approval_required=excluded.manual_approval_required,
        plan_baseline_json=excluded.plan_baseline_json,
        updated_at=excluded.updated_at
    `).run(
      t.id, t.missionId, t.projectId, t.title, t.description, t.status, t.priority, t.providerId,
      JSON.stringify(t.dependsOn), JSON.stringify(t.ownedPaths), JSON.stringify(t.acceptanceCriteria),
      t.worktreeName, t.worktreePath, t.branchName, t.sessionId, t.attempts, t.maxAttempts,
      t.summary, t.error, t.latestVerificationId, t.mergedAt, t.mergedCommit,
      t.prerequisiteCommit ?? null,
      t.verificationStale ? 1 : 0,
      t.manualApprovalRequired ? 1 : 0,
      t.planBaseline ? JSON.stringify(t.planBaseline) : null,
      t.createdAt, t.updatedAt,
    );
  }

  listTasks(projectId?: string): Task[] {
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC').all(projectId)
      : this.db.prepare('SELECT * FROM tasks ORDER BY created_at ASC').all()) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTask(r));
  }

  getTask(id: string): Task | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : null;
  }

  // ---- Sessions & Tokens ----
  upsertSession(s: AgentSession): void {
    this.db.prepare(`
      INSERT INTO sessions (
        id, project_id, mission_id, task_id, name, provider_id, cwd, worktree_name, branch_name,
        state, brief_path, brief_delivery, pid, exit_code, started_at, ended_at, last_output_at,
        output_tail, log_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        state=excluded.state, pid=excluded.pid, exit_code=excluded.exit_code,
        ended_at=excluded.ended_at, last_output_at=excluded.last_output_at,
        output_tail=excluded.output_tail, log_count=excluded.log_count
    `).run(
      s.id, s.projectId, s.missionId, s.taskId, s.name, s.providerId, s.cwd,
      s.worktreeName, s.branchName, s.state, s.briefPath, s.briefDelivery, s.pid,
      s.exitCode, s.startedAt, s.endedAt, s.lastOutputAt, s.outputTail, s.logCount,
    );
  }

  listSessions(limit = 200): AgentSession[] {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY started_at DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      missionId: r.mission_id ? String(r.mission_id) : null,
      taskId: r.task_id ? String(r.task_id) : null,
      name: String(r.name),
      providerId: String(r.provider_id),
      cwd: String(r.cwd),
      worktreeName: r.worktree_name ? String(r.worktree_name) : null,
      branchName: r.branch_name ? String(r.branch_name) : null,
      state: r.state as AgentSession['state'],
      briefPath: r.brief_path ? String(r.brief_path) : null,
      briefDelivery: r.brief_delivery as AgentSession['briefDelivery'],
      pid: r.pid !== null && r.pid !== undefined ? Number(r.pid) : null,
      exitCode: r.exit_code !== null && r.exit_code !== undefined ? Number(r.exit_code) : null,
      startedAt: Number(r.started_at),
      endedAt: r.ended_at ? Number(r.ended_at) : null,
      lastOutputAt: r.last_output_at ? Number(r.last_output_at) : null,
      outputTail: String(r.output_tail ?? ''),
      logCount: Number(r.log_count ?? 0),
    }));
  }

  saveAgentToken(token: string, sessionId: string, projectId: string, taskId: string | null): void {
    this.db.prepare(
      'INSERT INTO agent_tokens (token_hash, session_id, project_id, task_id, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(hashToken(token), sessionId, projectId, taskId, Date.now());
  }

  verifyAgentToken(token: string): { sessionId: string; projectId: string; taskId: string | null } | null {
    const row = this.db.prepare(
      'SELECT session_id, project_id, task_id FROM agent_tokens WHERE token_hash = ? AND revoked_at IS NULL',
    ).get(hashToken(token)) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      sessionId: String(row.session_id),
      projectId: String(row.project_id),
      taskId: row.task_id ? String(row.task_id) : null,
    };
  }

  revokeSessionTokens(sessionId: string): void {
    this.db.prepare('UPDATE agent_tokens SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL').run(Date.now(), sessionId);
  }

  // ---- Messages ----
  addMessage(m: AgentMessage): void {
    this.db.prepare(`
      INSERT INTO messages (id, project_id, mission_id, task_id, from_kind, from_id, from_name, to_target, kind, body, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(m.id, m.projectId, m.missionId, m.taskId, m.fromKind, m.fromId, m.fromName, m.toTarget, m.kind, m.body, m.createdAt);
  }

  /**
   * Returns the most recent `limit` messages ordered chronologically (oldest -> newest).
   */
  listMessages(projectId?: string, limit = 300): AgentMessage[] {
    const safeLimit = Math.max(1, Math.min(limit, 1000));
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM messages WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(projectId, safeLimit)
      : this.db.prepare('SELECT * FROM messages ORDER BY created_at DESC, rowid DESC LIMIT ?').all(safeLimit)) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => this.mapMessage(r));
  }

  // ---- Approvals ----
  upsertApproval(a: ApprovalRequest): void {
    this.db.prepare(`
      INSERT INTO approvals (
        id, project_id, mission_id, task_id, session_id, kind, title, description, status,
        requested_by, decided_by, decision_note, tool_name, target_path, command, hook_event_id,
        created_at, decided_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status=excluded.status, decided_by=excluded.decided_by,
        decision_note=excluded.decision_note, decided_at=excluded.decided_at,
        tool_name=COALESCE(excluded.tool_name, approvals.tool_name),
        target_path=COALESCE(excluded.target_path, approvals.target_path),
        command=COALESCE(excluded.command, approvals.command),
        hook_event_id=COALESCE(excluded.hook_event_id, approvals.hook_event_id)
    `).run(
      a.id, a.projectId, a.missionId, a.taskId, a.sessionId, a.kind, a.title, a.description,
      a.status, a.requestedBy, a.decidedBy, a.decisionNote,
      a.toolName ?? null, a.targetPath ?? null, a.command ?? null, a.hookEventId ?? null,
      a.createdAt, a.decidedAt,
    );
  }

  getApproval(id: string): ApprovalRequest | null {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapApproval(row) : null;
  }

  listApprovals(projectId?: string, limit = 200): ApprovalRequest[] {
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM approvals WHERE project_id = ? ORDER BY created_at DESC LIMIT ?').all(projectId, limit)
      : this.db.prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT ?').all(limit)) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapApproval(r));
  }

  // ---- Conflicts ----
  upsertConflict(c: ConflictRecord): void {
    this.db.prepare(`
      INSERT INTO conflicts (id, project_id, mission_id, kind, severity, status, task_ids_json, paths_json, summary, suggestion, resolution, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        severity=excluded.severity, status=excluded.status, paths_json=excluded.paths_json,
        summary=excluded.summary, suggestion=excluded.suggestion, resolution=excluded.resolution,
        updated_at=excluded.updated_at
    `).run(
      c.id, c.projectId, c.missionId, c.kind, c.severity, c.status,
      JSON.stringify(c.taskIds), JSON.stringify(c.paths), c.summary, c.suggestion, c.resolution,
      c.createdAt, c.updatedAt,
    );
  }

  listConflicts(projectId?: string): ConflictRecord[] {
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM conflicts WHERE project_id = ? ORDER BY updated_at DESC LIMIT 200').all(projectId)
      : this.db.prepare('SELECT * FROM conflicts ORDER BY updated_at DESC LIMIT 200').all()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      missionId: r.mission_id ? String(r.mission_id) : null,
      kind: r.kind as ConflictRecord['kind'],
      severity: r.severity as ConflictRecord['severity'],
      status: r.status as ConflictRecord['status'],
      taskIds: parseJson(r.task_ids_json, []),
      paths: parseJson(r.paths_json, []),
      summary: String(r.summary),
      suggestion: String(r.suggestion),
      resolution: r.resolution ? String(r.resolution) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  // ---- Verifications ----
  private mapVerification(r: Record<string, unknown>): VerificationReport {
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      missionId: String(r.mission_id),
      projectId: String(r.project_id),
      worktreeName: r.worktree_name ? String(r.worktree_name) : null,
      attempt: Number(r.attempt),
      overallStatus: r.overall_status as VerificationReport['overallStatus'],
      checks: parseJson(r.checks_json, []),
      changedFiles: parseJson(r.changed_files_json, []),
      scopeViolations: parseJson(r.scope_violations_json, []),
      secretFindings: parseJson(r.secret_findings_json, []),
      insertions: Number(r.insertions),
      deletions: Number(r.deletions),
      durationMs: Number(r.duration_ms),
      startedAt: Number(r.started_at),
      completedAt: Number(r.completed_at),
      baseBranch: r.base_branch ? String(r.base_branch) : null,
      baseCommit: r.base_commit ? String(r.base_commit) : null,
      headCommit: r.head_commit ? String(r.head_commit) : null,
      treeHash: r.tree_hash ? String(r.tree_hash) : null,
      contentDigest: r.content_digest ? String(r.content_digest) : null,
      configDigest: r.config_digest ? String(r.config_digest) : null,
      stale: Boolean(r.stale),
      staleReason: r.stale_reason ? String(r.stale_reason) : null,
      manualSignOffRequired: Boolean(r.manual_sign_off_required),
      manualSignedOffBy: r.manual_signed_off_by ? String(r.manual_signed_off_by) : null,
      manualSignedOffAt: r.manual_signed_off_at ? Number(r.manual_signed_off_at) : null,
      manualSignOffNote: r.manual_sign_off_note ? String(r.manual_sign_off_note) : null,
      incompleteReasons: parseJson(r.incomplete_reasons_json, []),
      waivedChecks: parseJson(r.waived_checks_json, []),
      mutatedDuringVerification: Boolean(r.mutated_during_verification),
    };
  }

  saveVerification(v: VerificationReport): void {
    this.db.prepare(`
      INSERT INTO verifications (
        id, task_id, mission_id, project_id, worktree_name, attempt, overall_status,
        checks_json, changed_files_json, scope_violations_json, secret_findings_json,
        insertions, deletions, duration_ms, started_at, completed_at,
        base_branch, base_commit, head_commit, tree_hash, content_digest, config_digest,
        stale, stale_reason, manual_sign_off_required, manual_signed_off_by,
        manual_signed_off_at, manual_sign_off_note, incomplete_reasons_json,
        waived_checks_json, mutated_during_verification
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        overall_status=excluded.overall_status,
        stale=excluded.stale,
        stale_reason=excluded.stale_reason,
        manual_sign_off_required=excluded.manual_sign_off_required,
        manual_signed_off_by=excluded.manual_signed_off_by,
        manual_signed_off_at=excluded.manual_signed_off_at,
        manual_sign_off_note=excluded.manual_sign_off_note,
        incomplete_reasons_json=excluded.incomplete_reasons_json,
        waived_checks_json=excluded.waived_checks_json,
        mutated_during_verification=excluded.mutated_during_verification
    `).run(
      v.id, v.taskId, v.missionId, v.projectId, v.worktreeName, v.attempt, v.overallStatus,
      JSON.stringify(v.checks), JSON.stringify(v.changedFiles), JSON.stringify(v.scopeViolations),
      JSON.stringify(v.secretFindings), v.insertions, v.deletions, v.durationMs, v.startedAt, v.completedAt,
      v.baseBranch ?? null, v.baseCommit ?? null, v.headCommit ?? null, v.treeHash ?? null,
      v.contentDigest ?? null, v.configDigest ?? null,
      v.stale ? 1 : 0, v.staleReason ?? null,
      v.manualSignOffRequired ? 1 : 0, v.manualSignedOffBy ?? null,
      v.manualSignedOffAt ?? null, v.manualSignOffNote ?? null,
      JSON.stringify(v.incompleteReasons ?? []),
      JSON.stringify(v.waivedChecks ?? []),
      v.mutatedDuringVerification ? 1 : 0,
    );
  }

  getVerification(id: string): VerificationReport | null {
    const row = this.db.prepare('SELECT * FROM verifications WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapVerification(row) : null;
  }

  listVerifications(projectId?: string, limit = 200): VerificationReport[] {
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM verifications WHERE project_id = ? ORDER BY completed_at DESC LIMIT ?').all(projectId, limit)
      : this.db.prepare('SELECT * FROM verifications ORDER BY completed_at DESC LIMIT ?').all(limit)) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapVerification(r));
  }

  // ---- Project Context ----
  upsertContext(c: ContextEntry): void {
    this.db.prepare(`
      INSERT INTO context_entries (id, project_id, mission_id, kind, title, body, scope_paths_json, author_name, include_in_brief, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind=excluded.kind, title=excluded.title, body=excluded.body,
        scope_paths_json=excluded.scope_paths_json, include_in_brief=excluded.include_in_brief,
        updated_at=excluded.updated_at
    `).run(
      c.id, c.projectId, c.missionId, c.kind, c.title, c.body,
      JSON.stringify(c.scopePaths), c.authorName, c.includeInBrief ? 1 : 0, c.createdAt, c.updatedAt,
    );
  }

  listContext(projectId?: string): ContextEntry[] {
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM context_entries WHERE project_id = ? ORDER BY updated_at DESC LIMIT 200').all(projectId)
      : this.db.prepare('SELECT * FROM context_entries ORDER BY updated_at DESC LIMIT 200').all()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      missionId: r.mission_id ? String(r.mission_id) : null,
      kind: r.kind as ContextEntry['kind'],
      title: String(r.title),
      body: String(r.body),
      scopePaths: parseJson(r.scope_paths_json, []),
      authorName: String(r.author_name),
      includeInBrief: Boolean(r.include_in_brief),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  deleteContext(id: string): void {
    this.db.prepare('DELETE FROM context_entries WHERE id = ?').run(id);
  }

  // ---- Hook Events ----
  addHookEvent(e: HookEvent): void {
    this.db.prepare(`
      INSERT INTO hook_events (
        id, project_id, mission_id, task_id, session_id, agent_name, event_type,
        tool_name, target_path, command, summary, decision, approval_id,
        payload_json, duration_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      e.id, e.projectId, e.missionId, e.taskId, e.sessionId, e.agentName, e.eventType,
      e.toolName, e.targetPath, e.command, e.summary, e.decision, e.approvalId,
      e.payloadJson, e.durationMs, e.createdAt,
    );
  }

  listHookEvents(projectId?: string, limit = 200): HookEvent[] {
    const safeLimit = Math.max(1, Math.min(limit, 1000));
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM hook_events WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(projectId, safeLimit)
      : this.db.prepare('SELECT * FROM hook_events ORDER BY created_at DESC, rowid DESC LIMIT ?').all(safeLimit)) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapHookEvent(r));
  }

  // ---- Hook Policies ----
  upsertHookPolicy(p: HookPolicy): void {
    this.db.prepare(`
      INSERT INTO hook_policies (id, project_id, name, description, enabled, event_type, action, rule_key, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name,
        description=excluded.description,
        enabled=excluded.enabled,
        event_type=excluded.event_type,
        action=excluded.action,
        updated_at=excluded.updated_at
    `).run(
      p.id, p.projectId ?? null, p.name, p.description, p.enabled ? 1 : 0,
      p.eventType, p.action, p.ruleKey, p.updatedAt ?? Date.now(),
    );
  }

  listHookPolicies(projectId?: string | null): HookPolicy[] {
    const globals = this.db.prepare('SELECT * FROM hook_policies WHERE project_id IS NULL ORDER BY rule_key ASC').all() as Array<Record<string, unknown>>;
    const byKey = new Map<string, HookPolicy>();
    for (const r of globals) {
      const p = this.mapHookPolicy(r);
      byKey.set(p.ruleKey, p);
    }
    if (projectId) {
      const overrides = this.db.prepare('SELECT * FROM hook_policies WHERE project_id = ? ORDER BY rule_key ASC').all(projectId) as Array<Record<string, unknown>>;
      for (const r of overrides) {
        const p = this.mapHookPolicy(r);
        byKey.set(p.ruleKey, p);
      }
    }
    return [...byKey.values()];
  }

  getHookPolicy(ruleKey: string, projectId?: string | null): HookPolicy | null {
    if (projectId) {
      const row = this.db.prepare('SELECT * FROM hook_policies WHERE rule_key = ? AND project_id = ?').get(ruleKey, projectId) as Record<string, unknown> | undefined;
      if (row) return this.mapHookPolicy(row);
    }
    const row = this.db.prepare('SELECT * FROM hook_policies WHERE rule_key = ? AND project_id IS NULL').get(ruleKey) as Record<string, unknown> | undefined;
    return row ? this.mapHookPolicy(row) : null;
  }

  updateHookPolicy(ruleKey: string, patch: UpdateHookPolicyRequest, projectId?: string | null): HookPolicy | null {
    const existing = this.getHookPolicy(ruleKey, projectId);
    if (!existing) return null;
    const updated: HookPolicy = {
      ...existing,
      id: projectId ? `policy:${projectId}:${ruleKey}` : existing.id,
      projectId: projectId ?? existing.projectId ?? null,
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled,
      action: patch.action ?? existing.action,
      name: patch.name?.trim() || existing.name,
      description: patch.description?.trim() || existing.description,
      updatedAt: Date.now(),
    };
    this.upsertHookPolicy(updated);
    return updated;
  }

  // ---- Anchored Comments ----
  addComment(c: AnchoredComment): void {
    this.db.prepare(`
      INSERT INTO anchored_comments (
        id, project_id, mission_id, task_id, target_type, target_id, line_number, file_path,
        author_id, author_name, author_role, body, resolved, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      c.id, c.projectId, c.missionId, c.taskId, c.targetType, c.targetId, c.lineNumber, c.filePath,
      c.authorId, c.authorName, c.authorRole, c.body, c.resolved ? 1 : 0, c.createdAt,
    );
  }

  getComment(id: string): AnchoredComment | null {
    const row = this.db.prepare('SELECT * FROM anchored_comments WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapComment(row) : null;
  }

  updateComment(id: string, patch: { body?: string; resolved?: boolean }): AnchoredComment | null {
    const existing = this.getComment(id);
    if (!existing) return null;
    const updated: AnchoredComment = {
      ...existing,
      body: patch.body !== undefined ? patch.body.slice(0, 4000) : existing.body,
      resolved: patch.resolved !== undefined ? Boolean(patch.resolved) : existing.resolved,
    };
    this.db.prepare('UPDATE anchored_comments SET body = ?, resolved = ? WHERE id = ?')
      .run(updated.body, updated.resolved ? 1 : 0, id);
    return updated;
  }

  listComments(projectId?: string, targetType?: CommentTargetType, targetId?: string): AnchoredComment[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (projectId) {
      clauses.push('project_id = ?');
      params.push(projectId);
    }
    if (targetType) {
      clauses.push('target_type = ?');
      params.push(targetType);
    }
    if (targetId) {
      clauses.push('target_id = ?');
      params.push(targetId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM anchored_comments ${where} ORDER BY created_at ASC LIMIT 500`).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapComment(r));
  }

  // ---- Handoffs ----
  addHandoff(h: HandoffRecord): void {
    this.db.prepare(`
      INSERT INTO handoffs (
        id, project_id, mission_id, task_id, from_name, from_kind, to_name, to_kind,
        summary, branch_name, worktree_path, decisions_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      h.id, h.projectId, h.missionId, h.taskId, h.fromName, h.fromKind, h.toName, h.toKind,
      h.summary, h.branchName, h.worktreePath, JSON.stringify(h.decisions), h.createdAt,
    );
  }

  listHandoffs(projectId?: string, limit = 200): HandoffRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM handoffs WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(projectId, safeLimit)
      : this.db.prepare('SELECT * FROM handoffs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(safeLimit)) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapHandoff(r));
  }

  // ---- Room Invites ----
  createRoomInvite(invite: {
    id: string;
    roomCode: string;
    tokenHash: string;
    role: Exclude<RoomRole, 'host'>;
    expiresAt: number;
    createdAt: number;
  }): void {
    this.db.prepare(`
      INSERT INTO room_invites (id, room_code, token_hash, role, expires_at, revoked, used_count, created_at)
      VALUES (?, ?, ?, ?, ?, 0, 0, ?)
    `).run(invite.id, invite.roomCode, invite.tokenHash, invite.role, invite.expiresAt, invite.createdAt);
  }

  findActiveRoomInviteByToken(token: string): StoredRoomInvite | null {
    const row = this.db.prepare(
      'SELECT * FROM room_invites WHERE token_hash = ? AND revoked = 0 AND expires_at > ?',
    ).get(hashToken(token), Date.now()) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      roomCode: String(row.room_code),
      tokenHash: String(row.token_hash),
      role: row.role as Exclude<RoomRole, 'host'>,
      expiresAt: Number(row.expires_at),
      revoked: Boolean(row.revoked),
      usedCount: Number(row.used_count),
      createdAt: Number(row.created_at),
    };
  }

  incrementRoomInviteUsed(id: string): void {
    this.db.prepare('UPDATE room_invites SET used_count = used_count + 1 WHERE id = ?').run(id);
  }

  revokeRoomInvites(id?: string): number {
    if (id) {
      const res = this.db.prepare('UPDATE room_invites SET revoked = 1 WHERE id = ? AND revoked = 0').run(id);
      return Number(res.changes ?? 0);
    }
    const res = this.db.prepare('UPDATE room_invites SET revoked = 1 WHERE revoked = 0').run();
    return Number(res.changes ?? 0);
  }

  listRoomInvites(): RoomInviteSummary[] {
    const rows = this.db.prepare('SELECT id, room_code, role, expires_at, revoked, used_count FROM room_invites ORDER BY created_at DESC LIMIT 50').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      roomCode: String(r.room_code),
      role: r.role as RoomRole,
      expiresAt: Number(r.expires_at),
      revoked: Boolean(r.revoked),
      usedCount: Number(r.used_count),
    }));
  }

  // ---- Durable Cloud Outbox ----
  enqueueCloudOutbox(entry: {
    id: string;
    roomId: string;
    tableName: string;
    dedupeKey: string;
    payloadJson: string;
    createdAt: number;
  }): { inserted: boolean } {
    const res = this.db.prepare(`
      INSERT OR IGNORE INTO cloud_outbox (
        id, room_id, table_name, dedupe_key, payload_json, status, attempts, next_attempt_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?)
    `).run(entry.id, entry.roomId, entry.tableName, entry.dedupeKey, entry.payloadJson, entry.createdAt, entry.createdAt);
    return { inserted: Number(res.changes ?? 0) > 0 };
  }

  hasCloudOutboxDedupeKey(dedupeKey: string): boolean {
    const row = this.db.prepare('SELECT 1 FROM cloud_outbox WHERE dedupe_key = ?').get(dedupeKey);
    return Boolean(row);
  }

  listDueCloudOutbox(
    roomId: string,
    nowMs: number,
    limit: number,
    ignoreBackoff = false,
  ): Array<{
    id: string;
    roomId: string;
    tableName: string;
    dedupeKey: string;
    payloadJson: string;
    status: 'pending' | 'failed' | 'dead-letter' | 'synced';
    attempts: number;
    nextAttemptAt: number;
    lastError: string | null;
    createdAt: number;
  }> {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const rows = (ignoreBackoff
      ? this.db.prepare(`
          SELECT * FROM cloud_outbox
          WHERE room_id = ? AND status IN ('pending', 'failed')
          ORDER BY created_at ASC, rowid ASC
          LIMIT ?
        `).all(roomId, safeLimit)
      : this.db.prepare(`
          SELECT * FROM cloud_outbox
          WHERE room_id = ? AND status IN ('pending', 'failed') AND next_attempt_at <= ?
          ORDER BY created_at ASC, rowid ASC
          LIMIT ?
        `).all(roomId, nowMs, safeLimit)) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      roomId: String(r.room_id),
      tableName: String(r.table_name),
      dedupeKey: String(r.dedupe_key),
      payloadJson: String(r.payload_json),
      status: r.status as 'pending' | 'failed' | 'dead-letter' | 'synced',
      attempts: Number(r.attempts ?? 0),
      nextAttemptAt: Number(r.next_attempt_at ?? 0),
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: Number(r.created_at),
    }));
  }

  markCloudOutboxSynced(ids: readonly string[], syncedAt: number): void {
    if (!ids.length) return;
    const stmt = this.db.prepare(`
      UPDATE cloud_outbox
      SET status = 'synced', attempts = attempts + 1, last_error = NULL, synced_at = ?, updated_at = ?
      WHERE id = ?
    `);
    for (const id of ids) {
      stmt.run(syncedAt, syncedAt, id);
    }
  }

  markCloudOutboxFailed(
    ids: readonly string[],
    opts: { error: string; baseBackoffMs: number; maxBackoffMs: number; maxRetries: number; nowMs: number },
  ): { nextAttemptAt: number; deadLettered: number } {
    if (!ids.length) return { nextAttemptAt: 0, deadLettered: 0 };
    const selectAttempts = this.db.prepare('SELECT attempts FROM cloud_outbox WHERE id = ?');
    const updateStmt = this.db.prepare(`
      UPDATE cloud_outbox
      SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ?
      WHERE id = ?
    `);
    let maxNext = 0;
    let deadLettered = 0;
    for (const id of ids) {
      const row = selectAttempts.get(id) as { attempts?: number } | undefined;
      const nextAttempts = Number(row?.attempts ?? 0) + 1;
      const deadLetter = nextAttempts >= opts.maxRetries;
      const backoff = Math.min(opts.maxBackoffMs, opts.baseBackoffMs * 2 ** Math.max(0, nextAttempts - 1));
      const nextAt = deadLetter ? 0 : opts.nowMs + backoff;
      if (nextAt > maxNext) maxNext = nextAt;
      if (deadLetter) deadLettered += 1;
      updateStmt.run(
        deadLetter ? 'dead-letter' : 'failed',
        nextAttempts,
        nextAt,
        opts.error.slice(0, 300),
        opts.nowMs,
        id,
      );
    }
    return { nextAttemptAt: maxNext, deadLettered };
  }

  getCloudOutboxStats(roomId: string): {
    pendingCount: number;
    failedCount: number;
    deadLetterCount: number;
    syncedCount: number;
    lastSyncedAt: number | null;
    lastError: string | null;
    nextAttemptAt: number;
  } {
    const counts = this.db.prepare(`
      SELECT
        SUM(CASE WHEN status IN ('pending', 'failed') THEN 1 ELSE 0 END) AS pending_count,
        SUM(CASE WHEN status IN ('failed', 'dead-letter') THEN 1 ELSE 0 END) AS failed_count,
        SUM(CASE WHEN status = 'dead-letter' THEN 1 ELSE 0 END) AS dead_letter_count,
        SUM(CASE WHEN status = 'synced' THEN 1 ELSE 0 END) AS synced_count,
        MAX(synced_at) AS last_synced_at,
        MAX(CASE WHEN status = 'failed' THEN next_attempt_at ELSE 0 END) AS next_attempt_at
      FROM cloud_outbox
      WHERE room_id = ?
    `).get(roomId) as Record<string, unknown> | undefined;
    const errRow = this.db.prepare(`
      SELECT last_error FROM cloud_outbox
      WHERE room_id = ? AND status IN ('failed', 'dead-letter') AND last_error IS NOT NULL
      ORDER BY updated_at DESC LIMIT 1
    `).get(roomId) as { last_error?: string } | undefined;
    return {
      pendingCount: Number(counts?.pending_count ?? 0),
      failedCount: Number(counts?.failed_count ?? 0),
      deadLetterCount: Number(counts?.dead_letter_count ?? 0),
      syncedCount: Number(counts?.synced_count ?? 0),
      lastSyncedAt: counts?.last_synced_at !== null && counts?.last_synced_at !== undefined ? Number(counts.last_synced_at) : null,
      lastError: errRow?.last_error ? String(errRow.last_error) : null,
      nextAttemptAt: Number(counts?.next_attempt_at ?? 0),
    };
  }

  getLastCloudAuditState(roomId: string): { seq: number; headHash: string } | null {
    const rows = this.db.prepare(`
      SELECT payload_json FROM cloud_outbox
      WHERE room_id = ? AND table_name = 'hook_events'
      ORDER BY created_at DESC, rowid DESC
      LIMIT 20
    `).all(roomId) as Array<{ payload_json: string }>;
    let best: { seq: number; headHash: string } | null = null;
    for (const r of rows) {
      const parsed = parseJson<{ seq_num?: number; entry_hash?: string }>(r.payload_json, {});
      if (typeof parsed.seq_num === 'number' && typeof parsed.entry_hash === 'string') {
        if (!best || parsed.seq_num > best.seq) {
          best = { seq: parsed.seq_num, headHash: parsed.entry_hash };
        }
      }
    }
    return best;
  }

  // ---- Audit Log ----
  audit(projectId: string | null, actor: string, action: string, target: string, detail = ''): void {
    if (this.closed) return;
    this.db.prepare(
      'INSERT INTO audit_log (id, project_id, actor, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(randomUUID(), projectId, actor, action, target, detail.slice(0, 600), Date.now());
  }

  listAudit(limit = 100): AuditEntry[] {
    const rows = this.db.prepare('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      actor: String(r.actor),
      action: String(r.action),
      target: String(r.target),
      detail: String(r.detail),
      createdAt: Number(r.created_at),
    }));
  }
}
