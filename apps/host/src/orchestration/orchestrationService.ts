import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type {
  AgentMessage,
  AgentSession,
  AnchoredComment,
  ApprovalRequest,
  ContextEntry,
  CreateCommentRequest,
  CreateContextRequest,
  CreateHandoffRequest,
  CreateMissionRequest,
  CreateProjectRequest,
  DecideApprovalRequest,
  GitDiffResult,
  GitReview,
  HandoffRecord,
  HookEvent,
  Mission,
  ParticipantKind,
  Project,
  ProviderInfo,
  ResolveConflictRequest,
  RoomRole,
  SendMessageRequest,
  Task,
  UpdateCommentRequest,
  UpdateTaskPlanRequest,
  VerificationReport,
  VerifyConfig,
  WorkspaceSnapshot,
} from '@forge/protocol';
import { buildAgentBrief, buildOneLinePrompt } from '../agents/brief.ts';
import { ForgeDb, generateToken } from '../db/database.ts';
import { GitService } from '../git/gitService.ts';
import { discoverProviders } from '../runtime/providers.ts';
import { SessionManager } from '../runtime/sessionManager.ts';
import { VerificationEngine } from '../verification/verificationEngine.ts';
import { detectConflicts, reconcileConflicts } from './conflictDetector.ts';
import { proposeTaskPlan } from './planner.ts';

const PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 } as const;
const DEP_SATISFIED = new Set<Task['status']>(['review', 'done']);
const EDITABLE_TASK_STATUSES = new Set<Task['status']>([
  'draft',
  'pending-approval',
  'queued',
  'blocked',
  'failed',
  'repair',
  'cancelled',
]);

function hasDependencyCycle(taskId: string, nextDependsOn: string[], allTasks: Task[]): boolean {
  if (nextDependsOn.includes(taskId)) return true;
  const adj = new Map<string, string[]>();
  for (const t of allTasks) {
    adj.set(t.id, t.id === taskId ? nextDependsOn : t.dependsOn);
  }
  const visited = new Set<string>();
  const stack = [...nextDependsOn];
  while (stack.length) {
    const curr = stack.pop()!;
    if (curr === taskId) return true;
    if (visited.has(curr)) continue;
    visited.add(curr);
    const deps = adj.get(curr) ?? [];
    for (const d of deps) {
      if (!visited.has(d)) stack.push(d);
    }
  }
  return false;
}

export class ForgeError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function detectVerifyConfig(rootPath: string): VerifyConfig {
  const pkgPath = path.join(rootPath, 'package.json');
  let typecheckCmd: string | null = null;
  let testCmd: string | null = null;
  let buildCmd: string | null = null;
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
      const scripts = pkg.scripts ?? {};
      if (scripts.typecheck) typecheckCmd = 'npm run typecheck';
      if (scripts.test) testCmd = 'npm test';
      if (scripts.build) buildCmd = 'npm run build';
    } catch {
      // ignore invalid package.json
    }
  }
  return {
    typecheckCmd,
    testCmd,
    buildCmd,
    regressionCmd: null,
    autoVerify: true,
    autoRepair: true,
    maxRepairAttempts: 2,
  };
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'task';
}

export class OrchestrationService extends EventEmitter<{
  changed: [projectId: string | null, reason: string];
  output: [sessionId: string, chunk: string, seq: number];
  verificationProgress: [taskId: string, checkName: string, status: 'passed' | 'failed' | 'skipped' | 'warning' | 'running'];
  hookEvent: [event: HookEvent];
  commentAdded: [comment: AnchoredComment];
  commentUpdated: [comment: AnchoredComment];
  handoffCreated: [handoff: HandoffRecord];
  approvalCreated: [approval: ApprovalRequest];
  approvalResolved: [approvalId: string, decision: 'approved' | 'denied', note: string | null, decidedBy: string];
}> {
  readonly db: ForgeDb;
  readonly git: GitService;
  readonly sessions: SessionManager;
  readonly verifier: VerificationEngine;
  private readonly binDir: string;
  private readonly apiUrl: string;
  private readonly enableSimulator: boolean;
  private providersCache: ProviderInfo[] = [];
  private scheduling = false;
  private verifyingTasks = new Set<string>();
  private closed = false;

  constructor(opts: {
    db: ForgeDb;
    git: GitService;
    sessions: SessionManager;
    verifier: VerificationEngine;
    binDir: string;
    apiUrl: string;
    enableSimulator: boolean;
  }) {
    super();
    this.db = opts.db;
    this.git = opts.git;
    this.sessions = opts.sessions;
    this.verifier = opts.verifier;
    this.binDir = opts.binDir;
    this.apiUrl = opts.apiUrl;
    this.enableSimulator = opts.enableSimulator;

    this.sessions.hydrate(this.db.listSessions());
    this.reconcileAfterRestart();

    this.sessions.on('output', (sessionId, chunk, seq) => {
      if (this.closed) return;
      this.emit('output', sessionId, chunk, seq);
    });
    this.sessions.on('state', (session) => {
      if (this.closed) return;
      this.db.upsertSession(session);
      this.notify(session.projectId, 'session-state');
    });
    this.sessions.on('exit', (session, code) => {
      if (this.closed) return;
      this.handleSessionExit(session, code).catch((err) => {
        console.error('[forge] session exit handler error:', err);
      });
    });
  }

  close(): void {
    this.closed = true;
    this.sessions.stopAll();
  }

  private notify(projectId: string | null, reason: string): void {
    if (this.closed) return;
    this.emit('changed', projectId, reason);
  }

  private reconcileAfterRestart(): void {
    const now = Date.now();
    for (const t of this.db.listTasks()) {
      if (t.status === 'running' || t.status === 'verifying') {
        t.status = 'blocked';
        t.error = 'Host restarted while task was active. Review worktree and retry or verify.';
        t.updatedAt = now;
        this.db.upsertTask(t);
      }
    }
  }

  async refreshProviders(): Promise<ProviderInfo[]> {
    this.providersCache = await discoverProviders(this.enableSimulator);
    return this.providersCache;
  }

  async snapshot(activeProjectId?: string | null): Promise<WorkspaceSnapshot> {
    if (!this.providersCache.length) {
      await this.refreshProviders();
    }
    const projects = this.db.listProjects();
    const resolvedProjectId = activeProjectId && projects.some((p) => p.id === activeProjectId)
      ? activeProjectId
      : projects[0]?.id ?? null;

    return {
      projects,
      activeProjectId: resolvedProjectId,
      missions: this.db.listMissions(resolvedProjectId ?? undefined),
      tasks: this.db.listTasks(resolvedProjectId ?? undefined),
      sessions: this.sessions.list().filter((s) => !resolvedProjectId || s.projectId === resolvedProjectId),
      messages: this.db.listMessages(resolvedProjectId ?? undefined),
      approvals: this.db.listApprovals(resolvedProjectId ?? undefined),
      conflicts: this.db.listConflicts(resolvedProjectId ?? undefined),
      verifications: this.db.listVerifications(resolvedProjectId ?? undefined),
      context: this.db.listContext(resolvedProjectId ?? undefined),
      providers: this.providersCache,
      audit: this.db.listAudit(80),
      hooks: this.db.listHookEvents(resolvedProjectId ?? undefined, 200),
      hookPolicies: this.db.listHookPolicies(resolvedProjectId ?? null),
      comments: this.db.listComments(resolvedProjectId ?? undefined),
      handoffs: this.db.listHandoffs(resolvedProjectId ?? undefined, 100),
      serverTime: Date.now(),
    };
  }

  // ---- Projects ----
  async addProject(input: CreateProjectRequest, actor = 'human'): Promise<Project> {
    const rootPath = path.resolve(input.rootPath.trim());
    if (!existsSync(rootPath) || !statSync(rootPath).isDirectory()) {
      throw new ForgeError(400, `Directory does not exist: ${rootPath}`);
    }
    const existing = this.db.listProjects().find((p) => p.rootPath.toLowerCase() === rootPath.toLowerCase());
    if (existing) return existing;

    const repo = await this.git.inspectRepo(rootPath);
    if (repo.isRepo) {
      await this.git.ensureForgeExcluded(rootPath);
    }
    const detected = detectVerifyConfig(rootPath);
    const now = Date.now();
    const project: Project = {
      id: randomUUID(),
      name: input.name?.trim() || path.basename(rootPath),
      rootPath,
      defaultBranch: repo.branch,
      isGitRepo: repo.isRepo,
      verifyConfig: { ...detected, ...input.verifyConfig },
      createdAt: now,
      updatedAt: now,
    };
    this.db.upsertProject(project);
    this.db.audit(project.id, actor, 'project.add', project.name, project.rootPath);
    this.notify(project.id, 'project-added');
    return project;
  }

  updateProjectVerifyConfig(projectId: string, config: Partial<VerifyConfig>, actor = 'human'): Project {
    const project = this.db.getProject(projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    const updated: Project = {
      ...project,
      verifyConfig: { ...project.verifyConfig, ...config },
      updatedAt: Date.now(),
    };
    this.db.upsertProject(updated);
    this.db.audit(projectId, actor, 'project.verify-config', project.name);
    this.notify(projectId, 'project-updated');
    return updated;
  }

  // ---- Missions & Planning ----
  async createMission(input: CreateMissionRequest, actor = 'human'): Promise<{ mission: Mission; tasks: Task[] }> {
    const project = this.db.getProject(input.projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    if (!input.title.trim() || !input.objective.trim()) {
      throw new ForgeError(400, 'Mission title and objective are required');
    }
    if (!this.providersCache.length) await this.refreshProviders();

    const now = Date.now();
    const mission: Mission = {
      id: randomUUID(),
      projectId: project.id,
      title: input.title.trim(),
      objective: input.objective.trim(),
      acceptanceCriteria: (input.acceptanceCriteria ?? [])
        .map((t) => t.trim())
        .filter(Boolean)
        .map((text) => ({ id: randomUUID(), text, status: 'pending', command: null, expectFile: null, evidence: null })),
      status: input.autoPropose === false ? 'planning' : 'awaiting-approval',
      plannerSource: input.autoPropose === false ? 'manual' : 'local-heuristic',
      maxConcurrent: Math.max(1, Math.min(8, input.maxConcurrent ?? 2)),
      approvedBy: null,
      approvedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.db.upsertMission(mission);

    const tasks = input.autoPropose === false ? [] : proposeTaskPlan(mission, this.providersCache, this.enableSimulator);
    for (const t of tasks) this.db.upsertTask(t);

    if (tasks.length) {
      const approval: ApprovalRequest = {
        id: randomUUID(),
        projectId: project.id,
        missionId: mission.id,
        taskId: null,
        sessionId: null,
        kind: 'plan',
        title: `Approve mission plan: ${mission.title}`,
        description: `${tasks.length} task(s) proposed across isolated Git worktrees. Review file ownership and dependencies before execution begins.`,
        status: 'pending',
        requestedBy: 'FORGE Planner',
        decidedBy: null,
        decisionNote: null,
        createdAt: now,
        decidedAt: null,
      };
      this.db.upsertApproval(approval);
    }

    await this.scanConflicts(project.id, mission.id);
    this.db.audit(project.id, actor, 'mission.create', mission.title, `${tasks.length} task(s) proposed`);
    this.notify(project.id, 'mission-created');
    return { mission, tasks };
  }

  async addManualTask(missionId: string, input: {
    title: string;
    description?: string;
    providerId?: string;
    priority?: Task['priority'];
    dependsOn?: string[];
    ownedPaths?: string[];
    acceptanceCriteria?: Array<{ text: string; command?: string | null; expectFile?: string | null }>;
  }, actor = 'human'): Promise<Task> {
    const mission = this.db.getMission(missionId);
    if (!mission) throw new ForgeError(404, 'Mission not found');
    const now = Date.now();
    const task: Task = {
      id: randomUUID(),
      missionId: mission.id,
      projectId: mission.projectId,
      title: input.title.trim(),
      description: input.description?.trim() || input.title.trim(),
      status: mission.status === 'active' ? 'queued' : 'pending-approval',
      priority: input.priority ?? 'normal',
      providerId: input.providerId || (this.enableSimulator ? 'simulator' : 'claude'),
      dependsOn: input.dependsOn ?? [],
      ownedPaths: (input.ownedPaths ?? []).map((p) => p.trim()).filter(Boolean),
      acceptanceCriteria: (input.acceptanceCriteria ?? []).map((c) => ({
        id: randomUUID(),
        text: c.text,
        command: c.command ?? null,
        expectFile: c.expectFile ?? null,
        status: 'pending',
        evidence: null,
      })),
      worktreeName: null,
      worktreePath: null,
      branchName: null,
      sessionId: null,
      attempts: 0,
      maxAttempts: 3,
      summary: null,
      error: null,
      latestVerificationId: null,
      mergedAt: null,
      mergedCommit: null,
      createdAt: now,
      updatedAt: now,
    };
    this.db.upsertTask(task);
    await this.scanConflicts(mission.projectId, mission.id);
    this.db.audit(mission.projectId, actor, 'task.create', task.title);
    this.notify(mission.projectId, 'task-created');
    if (mission.status === 'active') void this.tick(mission.projectId);
    return task;
  }

  async updateTask(taskId: string, patch: UpdateTaskPlanRequest, actor = 'human'): Promise<Task> {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    if (!EDITABLE_TASK_STATUSES.has(task.status)) {
      throw new ForgeError(409, `Task cannot be edited while in "${task.status}" status.`);
    }
    if (patch.dependsOn !== undefined) {
      const uniqueDeps = [...new Set(patch.dependsOn.map((d) => d.trim()).filter(Boolean))];
      const projectTasks = this.db.listTasks(task.projectId);
      if (hasDependencyCycle(taskId, uniqueDeps, projectTasks)) {
        throw new ForgeError(400, 'Dependency update would create a cycle.');
      }
      patch = { ...patch, dependsOn: uniqueDeps };
    }
    const updated: Task = {
      ...task,
      title: patch.title !== undefined ? patch.title.trim() : task.title,
      description: patch.description !== undefined ? patch.description : task.description,
      providerId: patch.providerId ?? task.providerId,
      priority: patch.priority ?? task.priority,
      dependsOn: patch.dependsOn ?? task.dependsOn,
      ownedPaths: patch.ownedPaths !== undefined ? patch.ownedPaths.map((p) => p.trim()).filter(Boolean) : task.ownedPaths,
      acceptanceCriteria: patch.acceptanceCriteria
        ? patch.acceptanceCriteria.map((c) => ({
            id: randomUUID(),
            text: c.text,
            command: c.command ?? null,
            expectFile: c.expectFile ?? null,
            status: 'pending',
            evidence: null,
          }))
        : task.acceptanceCriteria,
      updatedAt: Date.now(),
    };
    this.db.upsertTask(updated);
    await this.scanConflicts(task.projectId, task.missionId);
    this.db.audit(task.projectId, actor, 'task.update', updated.title);
    this.notify(task.projectId, 'task-updated');
    return updated;
  }

  async approveMission(missionId: string, actor = 'human', note?: string): Promise<Mission> {
    const mission = this.db.getMission(missionId);
    if (!mission) throw new ForgeError(404, 'Mission not found');
    const project = this.db.getProject(mission.projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    if (!project.isGitRepo) {
      throw new ForgeError(409, 'Project folder must be a Git repository for isolated worktree execution.');
    }

    const now = Date.now();
    mission.status = 'active';
    mission.approvedBy = actor;
    mission.approvedAt = now;
    mission.updatedAt = now;
    this.db.upsertMission(mission);

    // Resolve any pending plan approval
    for (const a of this.db.listApprovals(mission.projectId)) {
      if (a.missionId === missionId && a.kind === 'plan' && a.status === 'pending') {
        a.status = 'approved';
        a.decidedBy = actor;
        a.decisionNote = note ?? 'Plan approved by human';
        a.decidedAt = now;
        this.db.upsertApproval(a);
      }
    }

    // Move pending tasks to queued
    for (const t of this.db.listTasks(mission.projectId)) {
      if (t.missionId === missionId && (t.status === 'pending-approval' || t.status === 'draft')) {
        t.status = 'queued';
        t.updatedAt = now;
        this.db.upsertTask(t);
      }
    }

    this.db.audit(mission.projectId, actor, 'mission.approve', mission.title, note ?? '');
    this.notify(mission.projectId, 'mission-approved');
    void this.tick(mission.projectId);
    return mission;
  }

  // ---- Conflict Detection & Resolution ----
  async scanConflicts(projectId: string, missionId: string | null = null): Promise<void> {
    const project = this.db.getProject(projectId);
    if (!project) return;
    const tasks = this.db.listTasks(projectId);
    const liveChanges = new Map<string, string[]>();

    for (const t of tasks) {
      if (t.worktreePath && existsSync(t.worktreePath) && project.isGitRepo) {
        const files = await this.git.changedFiles(t.worktreePath, project.defaultBranch).catch(() => []);
        liveChanges.set(t.id, files);
      }
    }
    const mainDirty = project.isGitRepo ? await this.git.workspaceDirtyFiles(project.rootPath).catch(() => []) : [];
    const existing = this.db.listConflicts(projectId);
    const existingOpenIds = new Set(existing.filter((c) => c.status === 'open').map((c) => c.id));
    const detected = detectConflicts(tasks, liveChanges, mainDirty);
    const reconciled = reconcileConflicts(projectId, missionId, existing, detected);
    for (const c of reconciled) {
      this.db.upsertConflict(c);
      // Surface newly opened overlap conflicts as 'Overlap' hook events
      if (
        c.status === 'open'
        && !existingOpenIds.has(c.id)
        && (c.kind === 'file-ownership' || c.kind === 'live-diff')
      ) {
        this.recordHookEvent({
          id: randomUUID(),
          projectId,
          missionId: c.missionId,
          taskId: c.taskIds[0] ?? null,
          sessionId: null,
          agentName: 'conflict-detector',
          eventType: 'Overlap',
          toolName: null,
          targetPath: c.paths[0] ?? null,
          command: null,
          summary: c.summary.slice(0, 500),
          decision: c.severity === 'high' ? 'ask' : 'allow',
          approvalId: null,
          payloadJson: JSON.stringify({ conflictId: c.id, kind: c.kind, taskIds: c.taskIds, paths: c.paths }),
          durationMs: 0,
          createdAt: Date.now(),
        });
      }
    }
  }

  async resolveConflict(conflictId: string, req: ResolveConflictRequest, actor = 'human'): Promise<void> {
    const conflict = this.db.listConflicts().find((c) => c.id === conflictId);
    if (!conflict) throw new ForgeError(404, 'Conflict not found');
    const now = Date.now();

    if (req.action === 'serialize') {
      const [primaryId, secondaryId] = [
        req.primaryTaskId ?? conflict.taskIds[0],
        req.secondaryTaskId ?? conflict.taskIds[1],
      ];
      if (!primaryId || !secondaryId || primaryId === secondaryId) {
        throw new ForgeError(400, 'Two distinct tasks are required to serialize');
      }
      const secondary = this.db.getTask(secondaryId);
      if (!secondary) throw new ForgeError(404, 'Secondary task not found');
      if (!secondary.dependsOn.includes(primaryId)) {
        secondary.dependsOn = [...secondary.dependsOn, primaryId];
        secondary.updatedAt = now;
        this.db.upsertTask(secondary);
      }
      conflict.status = 'resolved';
      conflict.resolution = `Serialized: ${secondary.title} now waits for ${primaryId.slice(0, 8)}.`;
    } else if (req.action === 'reassign' && req.secondaryTaskId && req.newProviderId) {
      const target = this.db.getTask(req.secondaryTaskId);
      if (!target) throw new ForgeError(404, 'Task not found');
      target.providerId = req.newProviderId;
      target.updatedAt = now;
      this.db.upsertTask(target);
      conflict.status = 'resolved';
      conflict.resolution = `Reassigned ${target.title} to provider ${req.newProviderId}.`;
    } else {
      conflict.status = 'dismissed';
      conflict.resolution = req.note?.trim() || 'Acknowledged by human.';
    }

    conflict.updatedAt = now;
    this.db.upsertConflict(conflict);
    this.db.audit(conflict.projectId, actor, `conflict.${req.action}`, conflict.id, conflict.resolution ?? '');
    await this.scanConflicts(conflict.projectId, conflict.missionId);
    this.notify(conflict.projectId, 'conflict-resolved');
    void this.tick(conflict.projectId);
  }

  // ---- Scheduler & Execution ----
  async tick(projectId: string): Promise<void> {
    if (this.closed || this.scheduling) return;
    this.scheduling = true;
    try {
      const project = this.db.getProject(projectId);
      if (!project) return;
      const missions = this.db.listMissions(projectId).filter((m) => m.status === 'active');
      const allTasks = this.db.listTasks(projectId);
      const taskById = new Map(allTasks.map((t) => [t.id, t]));

      for (const mission of missions) {
        const missionTasks = allTasks.filter((t) => t.missionId === mission.id);
        const activeCount = missionTasks.filter((t) => t.status === 'running' || t.status === 'verifying').length;
        let availableSlots = Math.max(0, mission.maxConcurrent - activeCount);

        const ready = missionTasks
          .filter((t) => t.status === 'queued' || t.status === 'repair')
          .filter((t) => t.dependsOn.every((depId) => {
            const dep = taskById.get(depId);
            return dep && DEP_SATISFIED.has(dep.status);
          }))
          .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.createdAt - b.createdAt);

        for (const task of ready) {
          if (availableSlots <= 0) break;
          // Refuse to auto-start a task with an open high-severity ownership conflict against a running task
          const openConflicts = this.db.listConflicts(projectId).filter(
            (c) => c.status === 'open' && c.kind === 'file-ownership' && c.taskIds.includes(task.id),
          );
          const runningOverlap = openConflicts.some((c) =>
            c.taskIds.some((id) => id !== task.id && taskById.get(id)?.status === 'running'),
          );
          if (runningOverlap) continue;

          availableSlots -= 1;
          await this.startTaskExecution(project, mission, task);
        }

        // Check mission completion
        const refreshed = this.db.listTasks(projectId).filter((t) => t.missionId === mission.id);
        if (refreshed.length > 0 && refreshed.every((t) => t.status === 'done' || t.status === 'cancelled')) {
          mission.status = 'completed';
          mission.updatedAt = Date.now();
          this.db.upsertMission(mission);
        }
      }
    } finally {
      this.scheduling = false;
    }
  }

  async startTaskExecution(project: Project, mission: Mission | null, task: Task): Promise<AgentSession> {
    const repair = task.status === 'repair';
    const wtName = task.worktreeName ?? `${slugify(task.title)}-${task.id.slice(0, 6)}`;
    const branchName = task.branchName ?? `forge/${wtName}`;
    const wt = await this.git.createWorktree(project.rootPath, wtName, branchName, project.defaultBranch);

    task.worktreeName = wt.worktreeName;
    task.worktreePath = wt.worktreePath;
    task.branchName = wt.branchName;
    task.attempts += 1;
    task.status = 'running';
    task.error = null;
    task.updatedAt = Date.now();
    this.db.upsertTask(task);

    const lastVerification = task.latestVerificationId
      ? this.db.listVerifications(project.id).find((v) => v.id === task.latestVerificationId) ?? null
      : null;

    const briefMarkdown = buildAgentBrief({
      project,
      mission,
      task,
      allTasks: this.db.listTasks(project.id).filter((t) => t.missionId === task.missionId),
      context: this.db.listContext(project.id),
      messages: this.db.listMessages(project.id).filter((m) => !m.taskId || m.taskId === task.id),
      lastVerification,
    });

    const token = generateToken('fa');
    const session = this.sessions.start({
      projectId: project.id,
      missionId: task.missionId,
      taskId: task.id,
      name: `${task.providerId}: ${task.title.slice(0, 32)}`,
      providerId: task.providerId,
      cwd: wt.worktreePath,
      worktreeName: wt.worktreeName,
      branchName: wt.branchName,
      briefMarkdown,
      oneLinePrompt: buildOneLinePrompt(task, `.forge/agents/brief.md`, repair),
      agentToken: token,
      apiUrl: this.apiUrl,
      binDir: this.binDir,
    });

    this.db.saveAgentToken(token, session.id, project.id, task.id);
    task.sessionId = session.id;
    this.db.upsertTask(task);
    this.db.upsertSession(session);
    this.db.audit(project.id, 'forge-scheduler', repair ? 'task.repair-start' : 'task.start', task.title, `branch=${wt.branchName}`);
    await this.scanConflicts(project.id, task.missionId);
    this.notify(project.id, 'task-started');
    return session;
  }

  private async handleSessionExit(session: AgentSession, code: number | null): Promise<void> {
    this.db.revokeSessionTokens(session.id);
    if (!session.taskId) return;
    const task = this.db.getTask(session.taskId);
    if (!task) return;
    if (task.status === 'running') {
      if (code === 0) {
        await this.triggerVerification(task.id, 'agent-exit');
      } else {
        task.status = 'failed';
        task.error = `Agent session exited with code ${code ?? 'unknown'}.`;
        task.updatedAt = Date.now();
        this.db.upsertTask(task);
        this.notify(task.projectId, 'task-failed');
        void this.tick(task.projectId);
      }
    }
  }

  async stopTask(taskId: string, actor = 'human'): Promise<Task> {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    if (task.sessionId) this.sessions.stop(task.sessionId);
    task.status = 'cancelled';
    task.updatedAt = Date.now();
    this.db.upsertTask(task);
    this.db.audit(task.projectId, actor, 'task.stop', task.title);
    this.notify(task.projectId, 'task-stopped');
    return task;
  }

  async retryTask(taskId: string, actor = 'human'): Promise<Task> {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    task.status = task.latestVerificationId ? 'repair' : 'queued';
    task.error = null;
    task.updatedAt = Date.now();
    this.db.upsertTask(task);
    this.db.audit(task.projectId, actor, 'task.retry', task.title);
    this.notify(task.projectId, 'task-retried');
    void this.tick(task.projectId);
    return task;
  }

  // ---- Independent Verification ----
  async triggerVerification(taskId: string, actor = 'forge-verifier'): Promise<VerificationReport> {
    if (this.verifyingTasks.has(taskId)) {
      throw new ForgeError(409, 'Verification is already running for this task');
    }
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    const project = this.db.getProject(task.projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    if (!task.worktreePath) throw new ForgeError(409, 'Task has no isolated worktree to verify');

    this.verifyingTasks.add(taskId);
    try {
      task.status = 'verifying';
      task.updatedAt = Date.now();
      this.db.upsertTask(task);
      if (task.sessionId) this.sessions.setState(task.sessionId, 'verifying');
      this.notify(project.id, 'verification-started');

      // Commit agent worktree changes so diffs/reviews are reproducible and inspectable
      await this.git.commitAllInWorktree(task.worktreePath, `forge(${task.id.slice(0, 8)}): ${task.title}`);

      const report = await this.verifier.verifyTask({
        project,
        task,
        worktreePath: task.worktreePath,
        onProgress: (checkName, status) => {
          this.emit('verificationProgress', task.id, checkName, status);
        },
      });

      this.db.saveVerification(report);
      task.latestVerificationId = report.id;

      // Record verification message in task feed
      const failedChecks = report.checks.filter((c) => c.status === 'failed');
      this.db.addMessage({
        id: randomUUID(),
        projectId: project.id,
        missionId: task.missionId,
        taskId: task.id,
        fromKind: 'forge',
        fromId: 'verifier',
        fromName: 'Independent Verifier',
        toTarget: 'all',
        kind: 'verification',
        body: report.overallStatus === 'passed'
          ? `Verification PASSED (attempt ${report.attempt}): ${report.changedFiles.length} file(s), +${report.insertions}/-${report.deletions}. Ready for human diff review.`
          : `Verification FAILED (attempt ${report.attempt}): ${failedChecks.map((c) => c.name).join(', ')}.`,
        createdAt: Date.now(),
      });

      if (report.overallStatus === 'passed') {
        task.status = 'review';
        task.error = null;
        if (task.sessionId) this.sessions.setState(task.sessionId, 'completed');
      } else if (project.verifyConfig.autoRepair && task.attempts < Math.min(task.maxAttempts, project.verifyConfig.maxRepairAttempts)) {
        task.status = 'repair';
        task.error = `Verification failed: ${failedChecks.map((c) => c.name).join(', ')}. Returning to agent for repair.`;
      } else {
        task.status = 'failed';
        task.error = `Verification failed after ${task.attempts} attempt(s): ${failedChecks.map((c) => c.name).join(', ')}.`;
        if (task.sessionId) this.sessions.setState(task.sessionId, 'failed');
      }

      task.updatedAt = Date.now();
      this.db.upsertTask(task);
      await this.scanConflicts(project.id, task.missionId);
      this.recordHookEvent({
        id: randomUUID(),
        projectId: project.id,
        missionId: task.missionId,
        taskId: task.id,
        sessionId: task.sessionId,
        agentName: actor,
        eventType: 'Verification',
        toolName: 'verifyTask',
        targetPath: task.ownedPaths[0] ?? null,
        command: null,
        summary: `Verification ${report.overallStatus.toUpperCase()} (attempt ${report.attempt}): ${report.changedFiles.length} file(s), +${report.insertions}/-${report.deletions}`,
        decision: report.overallStatus === 'passed' ? 'allow' : 'deny',
        approvalId: null,
        payloadJson: JSON.stringify({
          verificationId: report.id,
          overallStatus: report.overallStatus,
          scopeViolations: report.scopeViolations,
          secretFindings: report.secretFindings,
        }),
        durationMs: report.durationMs,
        createdAt: Date.now(),
      });
      this.db.audit(project.id, actor, `verify.${report.overallStatus}`, task.title, `attempt=${report.attempt}`);
      this.notify(project.id, 'verification-completed');
      void this.tick(project.id);
      return report;
    } finally {
      this.verifyingTasks.delete(taskId);
    }
  }

  // ---- Review & Explicit Human Merge ----
  async reviewTask(taskId: string): Promise<GitReview> {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    const project = this.db.getProject(task.projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    if (!task.worktreeName) throw new ForgeError(409, 'Task has no worktree yet');
    return this.git.reviewWorktree(project.rootPath, task.worktreeName, project.defaultBranch, task.ownedPaths, task.mergedCommit);
  }

  async diffTaskFile(taskId: string, filePath: string): Promise<GitDiffResult> {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    const project = this.db.getProject(task.projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    if (!task.worktreeName) throw new ForgeError(409, 'Task has no worktree yet');
    return this.git.diffWorktreeFile(project.rootPath, task.worktreeName, project.defaultBranch, filePath, task.mergedCommit);
  }

  async mergeTask(taskId: string, confirm: boolean, commitMessage?: string, actor = 'human'): Promise<{ task: Task; commitHash: string }> {
    if (confirm !== true) {
      throw new ForgeError(400, 'Explicit human confirmation (confirm: true) is required before merging.');
    }
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    const project = this.db.getProject(task.projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    if (!task.branchName || !task.worktreePath) {
      throw new ForgeError(409, 'Task has no isolated branch to merge');
    }
    if (task.status !== 'review') {
      throw new ForgeError(409, `Task must pass verification and be in "review" state before merging (current: ${task.status}).`);
    }

    await this.git.commitAllInWorktree(task.worktreePath, `forge(${task.id.slice(0, 8)}): ${task.title}`);
    const message = commitMessage?.trim() || `merge(forge): ${task.title} [${task.id.slice(0, 8)}]`;
    const res = await this.git.mergeBranch(project.rootPath, task.branchName, project.defaultBranch, message);
    if (!res.merged || !res.commitHash) {
      throw new ForgeError(409, res.error ?? 'Merge failed and was aborted cleanly.');
    }

    const now = Date.now();
    task.status = 'done';
    task.mergedAt = now;
    task.mergedCommit = res.commitHash;
    task.updatedAt = now;
    this.db.upsertTask(task);
    this.db.audit(project.id, actor, 'task.merge', task.title, `commit=${res.commitHash}`);
    await this.scanConflicts(project.id, task.missionId);
    this.notify(project.id, 'task-merged');
    void this.tick(project.id);
    return { task, commitHash: res.commitHash };
  }

  // ---- Approvals, Hooks, Comments, Handoffs, Messages & Context ----
  recordHookEvent(event: HookEvent): HookEvent {
    this.db.addHookEvent(event);
    if (!this.closed) {
      this.emit('hookEvent', event);
    }
    return event;
  }

  createHookApproval(approval: ApprovalRequest): ApprovalRequest {
    this.db.upsertApproval(approval);
    this.db.audit(approval.projectId, approval.requestedBy, 'approval.request', approval.title, approval.description.slice(0, 200));
    if (!this.closed) {
      this.emit('approvalCreated', approval);
    }
    this.notify(approval.projectId, 'approval-requested');
    return approval;
  }

  async decideApproval(approvalId: string, req: DecideApprovalRequest, actor = 'human'): Promise<ApprovalRequest> {
    const approval = this.db.getApproval(approvalId);
    if (!approval) throw new ForgeError(404, 'Approval not found');
    approval.status = req.decision;
    approval.decidedBy = actor;
    approval.decisionNote = req.note ?? null;
    approval.decidedAt = Date.now();
    this.db.upsertApproval(approval);
    this.db.audit(approval.projectId, actor, `approval.${req.decision}`, approval.title, req.note ?? '');

    if (approval.kind === 'agent-action' || approval.hookEventId) {
      this.recordHookEvent({
        id: randomUUID(),
        projectId: approval.projectId,
        missionId: approval.missionId,
        taskId: approval.taskId,
        sessionId: approval.sessionId,
        agentName: actor,
        eventType: 'Approval',
        toolName: approval.toolName ?? null,
        targetPath: approval.targetPath ?? null,
        command: approval.command ?? null,
        summary: `${req.decision === 'approved' ? 'Approved' : 'Denied'} "${approval.title}" by ${actor}${req.note ? `: ${req.note}` : ''}`.slice(0, 500),
        decision: req.decision === 'approved' ? 'allow' : 'deny',
        approvalId: approval.id,
        payloadJson: JSON.stringify({ approvalId: approval.id, decision: req.decision, note: req.note ?? null, hookEventId: approval.hookEventId ?? null }),
        durationMs: approval.decidedAt - approval.createdAt,
        createdAt: approval.decidedAt,
      });
    }

    if (!this.closed) {
      this.emit('approvalResolved', approval.id, req.decision, req.note ?? null, actor);
    }

    if (approval.kind === 'plan' && approval.missionId && req.decision === 'approved') {
      await this.approveMission(approval.missionId, actor, req.note);
    }
    this.notify(approval.projectId, 'approval-decided');
    return approval;
  }

  getTaskContext(taskId: string): {
    task: Task;
    ownedPaths: string[];
    siblingTasks: Array<{ id: string; title: string; status: Task['status']; ownedPaths: string[] }>;
  } | null {
    const task = this.db.getTask(taskId);
    if (!task) return null;
    const activeStatuses = new Set<Task['status']>(['queued', 'running', 'verifying', 'repair', 'review']);
    const siblingTasks = this.db
      .listTasks(task.projectId)
      .filter((t) => t.id !== task.id && t.missionId === task.missionId && activeStatuses.has(t.status))
      .map((t) => ({ id: t.id, title: t.title, status: t.status, ownedPaths: t.ownedPaths }));
    return { task, ownedPaths: task.ownedPaths, siblingTasks };
  }

  recordHandoff(
    input: CreateHandoffRequest,
    from: { name: string; kind: ParticipantKind; sessionId?: string | null },
  ): HandoffRecord {
    const task = input.taskId ? this.db.getTask(input.taskId) : null;
    const now = Date.now();
    const handoff: HandoffRecord = {
      id: randomUUID(),
      projectId: input.projectId,
      missionId: input.missionId ?? task?.missionId ?? null,
      taskId: input.taskId ?? null,
      fromName: from.name,
      fromKind: from.kind,
      toName: input.toName.trim().slice(0, 80),
      toKind: input.toKind,
      summary: input.summary.trim().slice(0, 2000),
      branchName: input.branchName ?? task?.branchName ?? null,
      worktreePath: input.worktreePath ?? task?.worktreePath ?? null,
      decisions: (input.decisions ?? []).map((d) => d.trim()).filter(Boolean).slice(0, 20),
      createdAt: now,
    };
    this.db.addHandoff(handoff);

    // Emit handoff message in room feed
    this.db.addMessage({
      id: randomUUID(),
      projectId: handoff.projectId,
      missionId: handoff.missionId,
      taskId: handoff.taskId,
      fromKind: from.kind === 'agent' ? 'agent' : 'human',
      fromId: from.sessionId ?? from.name,
      fromName: from.name,
      toTarget: 'all',
      kind: 'handoff',
      body: `Handoff ${handoff.fromName} → ${handoff.toName}: ${handoff.summary}${handoff.branchName ? ` (branch: ${handoff.branchName})` : ''}`.slice(0, 4000),
      createdAt: now,
    });

    this.recordHookEvent({
      id: randomUUID(),
      projectId: handoff.projectId,
      missionId: handoff.missionId,
      taskId: handoff.taskId,
      sessionId: from.sessionId ?? null,
      agentName: from.name,
      eventType: 'Handoff',
      toolName: null,
      targetPath: handoff.worktreePath,
      command: null,
      summary: `Handoff ${handoff.fromName} → ${handoff.toName}: ${handoff.summary}`.slice(0, 500),
      decision: 'allow',
      approvalId: null,
      payloadJson: JSON.stringify({ handoffId: handoff.id, toName: handoff.toName, toKind: handoff.toKind, branchName: handoff.branchName }),
      durationMs: 0,
      createdAt: now,
    });

    this.db.audit(handoff.projectId, from.name, 'handoff.create', handoff.toName, handoff.summary.slice(0, 160));
    if (!this.closed) {
      this.emit('handoffCreated', handoff);
    }
    this.notify(handoff.projectId, 'handoff-created');
    return handoff;
  }

  addComment(
    input: CreateCommentRequest,
    author: { id: string; name: string; role: RoomRole | 'agent' },
  ): AnchoredComment {
    const now = Date.now();
    const body = input.body.trim().slice(0, 4000);
    if (!body) throw new ForgeError(400, 'Comment body is required');
    const comment: AnchoredComment = {
      id: randomUUID(),
      projectId: input.projectId,
      missionId: input.missionId ?? null,
      taskId: input.taskId ?? null,
      targetType: input.targetType,
      targetId: input.targetId,
      lineNumber: input.lineNumber ?? null,
      filePath: input.filePath ?? null,
      authorId: author.id,
      authorName: author.name,
      authorRole: author.role,
      body,
      resolved: false,
      createdAt: now,
    };
    this.db.addComment(comment);

    // Route @agent mentions (or explicit sendToAgent) straight into matching agent inbox(es)
    const mentions = [...body.matchAll(/@([A-Za-z0-9_.:-]+)/g)].map((m) => m[1]!.toLowerCase());
    const projectSessions = this.sessions.list().filter((s) => s.projectId === input.projectId);
    const targets = new Set<string>();
    for (const s of projectSessions) {
      const slug = s.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const idPrefix = s.id.slice(0, 8).toLowerCase();
      if (
        mentions.includes(s.id.toLowerCase())
        || mentions.includes(idPrefix)
        || mentions.includes(s.providerId.toLowerCase())
        || mentions.includes(slug)
        || mentions.some((m) => s.name.toLowerCase().includes(m))
        || (input.sendToAgent && input.taskId && s.taskId === input.taskId)
      ) {
        targets.add(s.id);
      }
    }
    if (targets.size === 0 && input.sendToAgent) {
      targets.add(input.taskId ?? 'all');
    }
    for (const toTarget of targets) {
      this.db.addMessage({
        id: randomUUID(),
        projectId: comment.projectId,
        missionId: comment.missionId,
        taskId: comment.taskId,
        fromKind: author.role === 'agent' ? 'agent' : 'human',
        fromId: author.id,
        fromName: author.name,
        toTarget,
        kind: 'message',
        body: `[Comment on ${comment.targetType}:${comment.filePath ?? comment.targetId}${comment.lineNumber ? `:${comment.lineNumber}` : ''}] ${body}`.slice(0, 4000),
        createdAt: now,
      });
    }

    this.db.audit(comment.projectId, author.name, 'comment.add', `${comment.targetType}:${comment.targetId}`, body.slice(0, 120));
    if (!this.closed) {
      this.emit('commentAdded', comment);
    }
    this.notify(comment.projectId, 'comment-added');
    return comment;
  }

  updateComment(id: string, patch: UpdateCommentRequest, actor = 'human'): AnchoredComment {
    const updated = this.db.updateComment(id, patch);
    if (!updated) throw new ForgeError(404, 'Comment not found');
    this.db.audit(updated.projectId, actor, 'comment.update', id, patch.resolved !== undefined ? `resolved=${patch.resolved}` : 'body edited');
    if (!this.closed) {
      this.emit('commentUpdated', updated);
    }
    this.notify(updated.projectId, 'comment-updated');
    return updated;
  }

  sendMessage(input: SendMessageRequest, from: { kind: AgentMessage['fromKind']; id: string; name: string }): AgentMessage {
    const msg: AgentMessage = {
      id: randomUUID(),
      projectId: input.projectId,
      missionId: input.missionId ?? null,
      taskId: input.taskId ?? null,
      fromKind: from.kind,
      fromId: from.id,
      fromName: from.name,
      toTarget: input.toTarget,
      kind: input.kind ?? 'message',
      body: input.body.slice(0, 4000),
      createdAt: Date.now(),
    };
    this.db.addMessage(msg);
    this.notify(input.projectId, 'message-added');
    return msg;
  }

  addContext(input: CreateContextRequest, authorName = 'human'): ContextEntry {
    const now = Date.now();
    const entry: ContextEntry = {
      id: randomUUID(),
      projectId: input.projectId,
      missionId: input.missionId ?? null,
      kind: input.kind,
      title: input.title.trim().slice(0, 140),
      body: input.body.trim().slice(0, 4000),
      scopePaths: input.scopePaths ?? [],
      authorName,
      includeInBrief: input.includeInBrief ?? true,
      createdAt: now,
      updatedAt: now,
    };
    this.db.upsertContext(entry);
    this.db.audit(input.projectId, authorName, 'context.add', entry.title);
    this.notify(input.projectId, 'context-added');
    return entry;
  }

  deleteContext(id: string, actor = 'human'): void {
    const entry = this.db.listContext().find((c) => c.id === id);
    if (!entry) throw new ForgeError(404, 'Context entry not found');
    this.db.deleteContext(id);
    this.db.audit(entry.projectId, actor, 'context.delete', entry.title);
    this.notify(entry.projectId, 'context-deleted');
  }

  // ---- Scoped Agent API Handlers ----
  agentContext(sessionId: string): string {
    const s = this.sessions.get(sessionId);
    if (!s?.briefPath || !existsSync(s.briefPath)) return 'No brief available.';
    return readFileSync(s.briefPath, 'utf8');
  }

  agentReportDone(identity: { sessionId: string; projectId: string; taskId: string | null }, summary: string): { task: Task | null } {
    const session = this.sessions.get(identity.sessionId);
    this.sendMessage(
      {
        projectId: identity.projectId,
        missionId: session?.missionId ?? null,
        taskId: identity.taskId,
        toTarget: 'human',
        kind: 'report',
        body: summary,
      },
      { kind: 'agent', id: identity.sessionId, name: session?.name ?? 'agent' },
    );
    if (!identity.taskId) return { task: null };
    const task = this.db.getTask(identity.taskId);
    if (task) {
      task.summary = summary.slice(0, 2000);
      task.updatedAt = Date.now();
      this.db.upsertTask(task);
      void this.triggerVerification(task.id, session?.name ?? 'agent');
    }
    return { task };
  }

  agentReportBlocked(identity: { sessionId: string; projectId: string; taskId: string | null }, reason: string): void {
    const session = this.sessions.get(identity.sessionId);
    this.sendMessage(
      {
        projectId: identity.projectId,
        missionId: session?.missionId ?? null,
        taskId: identity.taskId,
        toTarget: 'human',
        kind: 'blocker',
        body: reason,
      },
      { kind: 'agent', id: identity.sessionId, name: session?.name ?? 'agent' },
    );
    if (identity.taskId) {
      const task = this.db.getTask(identity.taskId);
      if (task) {
        task.status = 'blocked';
        task.error = reason;
        task.updatedAt = Date.now();
        this.db.upsertTask(task);
        this.notify(identity.projectId, 'task-blocked');
      }
    }
  }
}
