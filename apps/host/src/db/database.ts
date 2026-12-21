import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentMessage,
  AgentSession,
  ApprovalRequest,
  AuditEntry,
  ConflictRecord,
  ContextEntry,
  Mission,
  Project,
  Task,
  VerificationReport,
} from '@forge/protocol';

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
    `);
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
    return rows.map((r) => ({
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
    }));
  }

  getProject(id: string): Project | null {
    return this.listProjects().find((p) => p.id === id) ?? null;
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
    return rows.map((r) => ({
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
    }));
  }

  getMission(id: string): Mission | null {
    return this.listMissions().find((m) => m.id === id) ?? null;
  }

  // ---- Tasks ----
  upsertTask(t: Task): void {
    this.db.prepare(`
      INSERT INTO tasks (
        id, mission_id, project_id, title, description, status, priority, provider_id,
        depends_on_json, owned_paths_json, acceptance_criteria_json, worktree_name,
        worktree_path, branch_name, session_id, attempts, max_attempts, summary, error,
        latest_verification_id, merged_at, merged_commit, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title=excluded.title, description=excluded.description, status=excluded.status,
        priority=excluded.priority, provider_id=excluded.provider_id, depends_on_json=excluded.depends_on_json,
        owned_paths_json=excluded.owned_paths_json, acceptance_criteria_json=excluded.acceptance_criteria_json,
        worktree_name=excluded.worktree_name, worktree_path=excluded.worktree_path, branch_name=excluded.branch_name,
        session_id=excluded.session_id, attempts=excluded.attempts, max_attempts=excluded.max_attempts,
        summary=excluded.summary, error=excluded.error, latest_verification_id=excluded.latest_verification_id,
        merged_at=excluded.merged_at, merged_commit=excluded.merged_commit, updated_at=excluded.updated_at
    `).run(
      t.id, t.missionId, t.projectId, t.title, t.description, t.status, t.priority, t.providerId,
      JSON.stringify(t.dependsOn), JSON.stringify(t.ownedPaths), JSON.stringify(t.acceptanceCriteria),
      t.worktreeName, t.worktreePath, t.branchName, t.sessionId, t.attempts, t.maxAttempts,
      t.summary, t.error, t.latestVerificationId, t.mergedAt, t.mergedCommit, t.createdAt, t.updatedAt,
    );
  }

  listTasks(projectId?: string): Task[] {
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at ASC').all(projectId)
      : this.db.prepare('SELECT * FROM tasks ORDER BY created_at ASC').all()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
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
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }));
  }

  getTask(id: string): Task | null {
    return this.listTasks().find((t) => t.id === id) ?? null;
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

  listSessions(): AgentSession[] {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY started_at DESC LIMIT 200').all() as Array<Record<string, unknown>>;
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

  listMessages(projectId?: string): AgentMessage[] {
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM messages WHERE project_id = ? ORDER BY created_at ASC LIMIT 300').all(projectId)
      : this.db.prepare('SELECT * FROM messages ORDER BY created_at ASC LIMIT 300').all()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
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
    }));
  }

  // ---- Approvals ----
  upsertApproval(a: ApprovalRequest): void {
    this.db.prepare(`
      INSERT INTO approvals (id, project_id, mission_id, task_id, session_id, kind, title, description, status, requested_by, decided_by, decision_note, created_at, decided_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status=excluded.status, decided_by=excluded.decided_by,
        decision_note=excluded.decision_note, decided_at=excluded.decided_at
    `).run(
      a.id, a.projectId, a.missionId, a.taskId, a.sessionId, a.kind, a.title, a.description,
      a.status, a.requestedBy, a.decidedBy, a.decisionNote, a.createdAt, a.decidedAt,
    );
  }

  listApprovals(projectId?: string): ApprovalRequest[] {
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM approvals WHERE project_id = ? ORDER BY created_at DESC LIMIT 200').all(projectId)
      : this.db.prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT 200').all()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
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
      createdAt: Number(r.created_at),
      decidedAt: r.decided_at ? Number(r.decided_at) : null,
    }));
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
  saveVerification(v: VerificationReport): void {
    this.db.prepare(`
      INSERT INTO verifications (
        id, task_id, mission_id, project_id, worktree_name, attempt, overall_status,
        checks_json, changed_files_json, scope_violations_json, secret_findings_json,
        insertions, deletions, duration_ms, started_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      v.id, v.taskId, v.missionId, v.projectId, v.worktreeName, v.attempt, v.overallStatus,
      JSON.stringify(v.checks), JSON.stringify(v.changedFiles), JSON.stringify(v.scopeViolations),
      JSON.stringify(v.secretFindings), v.insertions, v.deletions, v.durationMs, v.startedAt, v.completedAt,
    );
  }

  listVerifications(projectId?: string): VerificationReport[] {
    const rows = (projectId
      ? this.db.prepare('SELECT * FROM verifications WHERE project_id = ? ORDER BY completed_at DESC LIMIT 200').all(projectId)
      : this.db.prepare('SELECT * FROM verifications ORDER BY completed_at DESC LIMIT 200').all()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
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
    }));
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
