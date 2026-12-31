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
  PlanPreview,
  PreviewCommandDiscovery,
  PreviewFeedbackRequest,
  PreviewFeedbackResponse,
  PreviewSession,
  Project,
  ProviderInfo,
  RecoverSessionResponse,
  RepoProfile,
  ResolveConflictRequest,
  RoomRole,
  ScopedFileContent,
  ScopedFileEntry,
  SendMessageRequest,
  SignOffVerificationRequest,
  StartPreviewRequest,
  Task,
  UpdateCommentRequest,
  UpdateTaskPlanRequest,
  VerificationReport,
  VerifyConfig,
  WorkspaceSnapshot,
} from '@forge/protocol';
import { buildAgentBrief, buildOneLinePrompt, sessionBriefFileName } from '../agents/brief.ts';
import { ForgeDb, generateToken } from '../db/database.ts';
import { listScopedFiles, readScopedFile } from '../fs/pathGuard.ts';
import { BaseConflictError, GitService, pathMatchesScope, StaleVerificationError, type WorktreeSnapshot } from '../git/gitService.ts';
import { discoverProviders, findProvider } from '../runtime/providers.ts';
import type { ProviderCredentialStore } from '../runtime/providerCredentials.ts';
import type { ProviderRegistry } from '../automation/providerRegistry.ts';
import type { RoutingBudgetService } from '../automation/routingBudgetService.ts';
import { redactText } from '../runtime/redact.ts';
import { SessionManager } from '../runtime/sessionManager.ts';
import { computeConfigDigest, VerificationEngine } from '../verification/verificationEngine.ts';
import { detectConflicts, reconcileConflicts } from './conflictDetector.ts';
import { planMission } from './planner.ts';
import { buildPlanPreview } from './planPreview.ts';
import { inspectRepository } from './repoInspector.ts';
import { checkDependencies } from './scheduler.ts';
import { PreviewError, PreviewManager } from '../preview/previewManager.ts';

const PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 } as const;
const EDITABLE_TASK_STATUSES = new Set<Task['status']>([
  'draft',
  'pending-approval',
  'queued',
  'blocked',
  'failed',
  'repair',
  'review',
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

export interface RecordHandoffInput extends CreateHandoffRequest {
  switchHarness?: boolean;
  toProvider?: string | null;
  toAgent?: string | null;
}

function detectVerifyConfig(rootPath: string): VerifyConfig {
  const profile = inspectRepository(rootPath);
  return {
    typecheckCmd: profile.detectedCommands.typecheckCmd,
    testCmd: profile.detectedCommands.testCmd,
    buildCmd: profile.detectedCommands.buildCmd,
    regressionCmd: profile.detectedCommands.regressionCmd,
    autoVerify: true,
    autoRepair: true,
    maxRepairAttempts: 2,
  };
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'task';
}

/** How often a verification restarts because the base branch moved under it. */
const MAX_BASE_MOVE_RERUNS = 3;

export class OrchestrationService extends EventEmitter<{
  changed: [projectId: string | null, reason: string];
  output: [sessionId: string, chunk: string, seq: number];
  verificationProgress: [taskId: string, checkName: string, status: 'passed' | 'failed' | 'incomplete' | 'skipped' | 'warning' | 'running'];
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
  readonly previews: PreviewManager;
  private readonly binDir: string;
  private readonly apiUrl: string;
  private readonly enableSimulator: boolean;
  private credentials: ProviderCredentialStore | null = null;
  private providerRegistry: ProviderRegistry | null = null;
  private routingBudget: RoutingBudgetService | null = null;
  private recordedUsageSessionIds = new Set<string>();
  private providersCache: ProviderInfo[] = [];
  private scheduling = false;
  private pendingTickProjects = new Set<string>();
  private activeTickPromise: Promise<void> | null = null;
  private verifyingTasks = new Set<string>();
  private recoveryContextsByTask = new Map<string, string>();
  /** Tasks whose branch conflicts with the base, so a retried agent is told what to resolve. */
  private baseConflictsByTask = new Map<string, string>();
  private previewFeedbackByTask = new Map<string, Array<{
    note: string;
    route?: string | null;
    selector?: string | null;
    contentDigest?: string | null;
    previewUrl?: string | null;
    createdAt?: number;
  }>>();
  private closed = false;

  constructor(opts: {
    db: ForgeDb;
    git: GitService;
    sessions: SessionManager;
    verifier: VerificationEngine;
    previews?: PreviewManager;
    binDir: string;
    apiUrl: string;
    enableSimulator: boolean;
    credentials?: ProviderCredentialStore | null;
    providerRegistry?: ProviderRegistry | null;
    routingBudget?: RoutingBudgetService | null;
  }) {
    super();
    this.db = opts.db;
    this.git = opts.git;
    this.sessions = opts.sessions;
    this.verifier = opts.verifier;
    this.previews = opts.previews ?? new PreviewManager(this.git, {
      onChange: (projectId, reason) => this.notify(projectId, reason),
    });
    this.binDir = opts.binDir;
    this.apiUrl = opts.apiUrl;
    this.enableSimulator = opts.enableSimulator;
    if (opts.credentials || opts.providerRegistry || opts.routingBudget) {
      this.attachAutomationServices({
        credentials: opts.credentials ?? null,
        providerRegistry: opts.providerRegistry ?? null,
        routingBudget: opts.routingBudget ?? null,
      });
    }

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
    this.sessions.on('usage', (session, usage) => {
      if (this.closed || !this.routingBudget) return;
      this.recordedUsageSessionIds.add(session.id);
      try {
        this.routingBudget.recordUsage({
          projectId: session.projectId,
          missionId: session.missionId,
          taskId: session.taskId,
          sessionId: session.id,
          providerId: session.providerId,
          model: usage.model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          totalTokens: usage.totalTokens,
        });
      } catch {
        // Never disrupt session lifecycle on ledger recording errors.
      }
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
    this.pendingTickProjects.clear();
    this.previews.stopAll();
    this.sessions.stopAll();
  }

  async closeAndWait(timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + Math.max(100, timeoutMs);
    this.closed = true;
    this.pendingTickProjects.clear();
    this.previews.stopAll();
    await this.sessions.stopAllAndWait(timeoutMs);
    const activeTick = this.activeTickPromise;
    if (activeTick) {
      const remainingMs = Math.max(100, deadline - Date.now());
      await Promise.race([
        activeTick.catch(() => {}),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, remainingMs);
          timer.unref?.();
        }),
      ]);
    }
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

  attachAutomationServices(deps: {
    credentials?: ProviderCredentialStore | null;
    providerRegistry?: ProviderRegistry | null;
    routingBudget?: RoutingBudgetService | null;
  }): void {
    if (deps.credentials !== undefined) {
      this.credentials = deps.credentials;
      this.sessions.setCredentialStore(deps.credentials);
    }
    if (deps.providerRegistry !== undefined) {
      this.providerRegistry = deps.providerRegistry;
      const reg = deps.providerRegistry;
      this.sessions.setCustomAdapterResolver(reg ? (id) => reg.getCustomAdapter(id) : null);
    }
    if (deps.routingBudget !== undefined) {
      this.routingBudget = deps.routingBudget;
    }
  }

  private resolveTargetProvider(providerId: string): { id: string; isSimulator: boolean } | null {
    const clean = providerId.trim();
    if (!clean) return null;
    const builtin = findProvider(clean);
    if (builtin) return { id: builtin.id, isSimulator: builtin.kind === 'simulator' };
    const custom = this.providerRegistry?.getCustomAdapter(clean);
    if (custom && custom.enabled) return { id: custom.id, isSimulator: false };
    return null;
  }

  async refreshProviders(broadcast = true): Promise<ProviderInfo[]> {
    this.providersCache = await discoverProviders(this.enableSimulator, {
      credentials: this.credentials,
      customAdapters: this.providerRegistry?.listCustomAdapters() ?? [],
    });
    if (broadcast) {
      this.notify(null, 'providers-refreshed');
    }
    return this.providersCache;
  }

  async getProviders(refresh = false): Promise<ProviderInfo[]> {
    if (refresh || !this.providersCache.length) {
      return this.refreshProviders(refresh);
    }
    return this.providersCache;
  }

  async snapshot(activeProjectId?: string | null): Promise<WorkspaceSnapshot> {
    if (!this.providersCache.length) {
      await this.refreshProviders(false);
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
    if (input.useSimulator === true && !this.enableSimulator) {
      throw new ForgeError(400, 'Simulator provider is disabled');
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

    const repoProfile = inspectRepository(project.rootPath);
    const planResult = input.autoPropose === false
      ? null
      : planMission(mission, this.providersCache, {
          preferSimulator: input.useSimulator === true,
          repoProfile,
          rootPath: project.rootPath,
        });
    const tasks = planResult ? planResult.tasks : [];
    for (const t of tasks) this.db.upsertTask(t);

    if (tasks.length) {
      const simNote = planResult?.providerSelection.isSimulator
        ? ' Note: simulator provider selected — simulated output only.'
        : '';
      const warningNote = planResult?.warnings.length
        ? ` Warnings: ${planResult.warnings.join(' ')}`
        : '';
      const approval: ApprovalRequest = {
        id: randomUUID(),
        projectId: project.id,
        missionId: mission.id,
        taskId: null,
        sessionId: null,
        kind: 'plan',
        title: `Approve mission plan: ${mission.title}`,
        description: `${tasks.length} task(s) proposed across isolated Git worktrees. Review file ownership and dependencies before execution begins.${simNote}${warningNote}`,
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
      providerId: input.providerId
        || this.providersCache.find((p) => p.installed && (p.kind === 'cli' || p.kind === 'api') && !p.isSimulator && p.readiness === 'ready')?.id
        || this.providersCache.find((p) => p.installed && (p.kind === 'cli' || p.kind === 'api') && !p.isSimulator)?.id
        || 'unassigned',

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
    const scopeOrPlanChanged =
      (patch.title !== undefined && patch.title.trim() !== task.title) ||
      (patch.description !== undefined && patch.description !== task.description) ||
      (patch.providerId !== undefined && patch.providerId !== task.providerId) ||
      (patch.dependsOn !== undefined && JSON.stringify([...patch.dependsOn].sort()) !== JSON.stringify([...task.dependsOn].sort())) ||
      (patch.ownedPaths !== undefined &&
        JSON.stringify(patch.ownedPaths.map((p) => p.trim()).filter(Boolean).sort()) !== JSON.stringify([...task.ownedPaths].sort())) ||
      patch.acceptanceCriteria !== undefined;

    const now = Date.now();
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
      updatedAt: now,
    };

    // Editing scope/criteria/plan after approval or verification invalidates prior evidence
    if (scopeOrPlanChanged && task.latestVerificationId) {
      const reason = 'Task scope, criteria, or plan was edited after verification.';
      this.markVerificationStale(task.latestVerificationId, reason);
      updated.verificationStale = true;
      updated.manualApprovalRequired = false;
      if (task.status === 'review') {
        updated.status = 'blocked';
        updated.error = `${reason} Re-verify before merging.`;
      }
    }

    this.db.upsertTask(updated);
    await this.scanConflicts(task.projectId, task.missionId);
    this.db.audit(task.projectId, actor, 'task.update', updated.title, scopeOrPlanChanged && task.latestVerificationId ? 'verification invalidated' : '');
    this.notify(task.projectId, 'task-updated');
    return updated;
  }

  private markVerificationStale(verificationId: string, reason: string): VerificationReport | null {
    const report = this.db.getVerification(verificationId);
    if (!report) return null;
    report.stale = true;
    report.staleReason = reason;
    report.manualSignedOffBy = null;
    report.manualSignedOffAt = null;
    report.manualSignOffNote = null;
    report.waivedChecks = [];
    this.db.saveVerification(report);
    return report;
  }

  invalidateTask(taskId: string, reason = 'Task invalidated manually — re-verification required.', actor = 'human'): { task: Task; verification: VerificationReport | null } {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    const verification = task.latestVerificationId
      ? this.markVerificationStale(task.latestVerificationId, reason)
      : null;
    task.verificationStale = Boolean(verification);
    task.manualApprovalRequired = false;
    if (task.status === 'review') {
      task.status = 'blocked';
      task.error = reason;
    }
    task.updatedAt = Date.now();
    this.db.upsertTask(task);
    this.db.audit(task.projectId, actor, 'task.invalidate', task.title, reason.slice(0, 200));
    this.notify(task.projectId, 'task-invalidated');
    return { task, verification };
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

    // Move pending tasks to queued and capture planBaseline on first approval
    for (const t of this.db.listTasks(mission.projectId)) {
      if (t.missionId === missionId && (t.status === 'pending-approval' || t.status === 'draft')) {
        if (!t.planBaseline) {
          t.planBaseline = {
            title: t.title,
            description: t.description,
            ownedPaths: [...t.ownedPaths],
            dependsOn: [...t.dependsOn],
            providerId: t.providerId,
          };
        }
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

  // ---- Repository Profile, Plan Preview & Session Recovery ----
  getRepoProfile(projectId: string): RepoProfile {
    const project = this.db.getProject(projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    return inspectRepository(project.rootPath);
  }

  async getMissionPlanPreview(missionId: string): Promise<PlanPreview> {
    const mission = this.db.getMission(missionId);
    if (!mission) throw new ForgeError(404, 'Mission not found');
    const project = this.db.getProject(mission.projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    if (!this.providersCache.length) await this.refreshProviders();
    const tasks = this.db.listTasks(project.id).filter((t) => t.missionId === mission.id);
    const repoProfile = inspectRepository(project.rootPath);
    return buildPlanPreview({
      mission,
      tasks,
      providers: this.providersCache,
      repoProfile,
      verifyConfig: project.verifyConfig,
    });
  }

  async recoverSession(sessionId: string, actor = 'human', relaunch = false): Promise<RecoverSessionResponse> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new ForgeError(404, 'Session not found');
    }
    if (this.sessions.isRunning(sessionId)) {
      return {
        recovered: false,
        session,
        reason: 'Session is already running.',
        recoveryContext: null,
      };
    }
    const ctx = this.sessions.prepareRecoveryContext(sessionId);
    if (!ctx) {
      return {
        recovered: false,
        session,
        reason: 'Unable to prepare recovery context for this session.',
        recoveryContext: null,
      };
    }

    if (ctx.taskId) {
      this.recoveryContextsByTask.set(ctx.taskId, ctx.summaryMarkdown);
      const task = this.db.getTask(ctx.taskId);
      if (task) {
        this.db.addMessage({
          id: randomUUID(),
          projectId: task.projectId,
          missionId: task.missionId,
          taskId: task.id,
          fromKind: 'forge',
          fromId: 'session-recovery',
          fromName: 'Session Recovery',
          toTarget: 'human',
          kind: 'discovery',
          body: `Prepared honest recovery context for stopped session ${sessionId.slice(0, 8)} (${ctx.interruptedReason}). Process is not running; relaunch to continue.`,
          createdAt: Date.now(),
        });
        this.db.audit(task.projectId, actor, 'session.recover', sessionId, ctx.interruptedReason.slice(0, 200));
        this.notify(task.projectId, 'session-recovered');
        if (relaunch && (task.status === 'blocked' || task.status === 'failed' || task.status === 'cancelled')) {
          const project = this.db.getProject(task.projectId);
          const mission = this.db.getMission(task.missionId);
          if (project) {
            const newSession = await this.startTaskExecution(project, mission, task);
            return {
              recovered: true,
              session: newSession,
              reason: `Relaunched task in new session ${newSession.id.slice(0, 8)} with recovery context.`,
              recoveryContext: ctx.summaryMarkdown,
            };
          }
        }
      }
    }

    return {
      recovered: true,
      session,
      reason: ctx.interruptedReason,
      recoveryContext: ctx.summaryMarkdown,
    };
  }

  // ---- Conflict Detection & Resolution ----
  async scanConflicts(projectId: string, missionId: string | null = null): Promise<void> {
    if (this.closed) return;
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
    if (this.closed) return;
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
    if (this.closed) return;
    if (this.scheduling) {
      this.pendingTickProjects.add(projectId);
      return;
    }
    this.scheduling = true;
    const run = (async () => {
      try {
        const project = this.db.getProject(projectId);
        if (!project) return;
        const missions = this.db.listMissions(projectId).filter((m) => m.status === 'active');
        const allTasks = this.db.listTasks(projectId);
        const taskById = new Map(allTasks.map((t) => [t.id, t]));

        for (const mission of missions) {
          if (this.closed) return;
          const missionTasks = allTasks.filter((t) => t.missionId === mission.id);
          const activeCount = missionTasks.filter((t) => t.status === 'running' || t.status === 'verifying').length;
          if (this.routingBudget) {
            const configuredBudget = this.routingBudget.getBudget(mission.id, projectId);
            if (configuredBudget.updatedAt > 0 || configuredBudget.paused) {
              const budgetCheck = this.routingBudget.evaluateBudget(mission.id, activeCount);
              if (!budgetCheck.allowed) {
                const reason = budgetCheck.reasons.join(' ') || 'Mission budget limit reached; explicit host approval required to resume.';
                this.db.audit(projectId, 'forge-budget', 'mission.budget-blocked', mission.title, reason.slice(0, 200));
                this.notify(projectId, 'mission-budget-blocked');
                continue;
              }
            }
          }
          let availableSlots = Math.max(0, mission.maxConcurrent - activeCount);

          // Dependency integrity: a parent MUST be merged ('done' with mergedCommit) before a child starts
          // so the child's worktree receives the parent's changes from defaultBranch.
          const ready = missionTasks
            .filter((t) => t.status === 'queued' || t.status === 'repair')
            .filter((t) => checkDependencies(t, taskById).satisfied)
            .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.createdAt - b.createdAt);

          for (const task of ready) {
            if (this.closed) return;
            if (availableSlots <= 0) break;
            // Refuse to auto-start a task with an open high-severity ownership conflict against a running task
            const openConflicts = this.db.listConflicts(projectId).filter(
              (c) => c.status === 'open' && c.kind === 'file-ownership' && c.taskIds.includes(task.id),
            );
            const runningOverlap = openConflicts.some((c) =>
              c.taskIds.some((id) => id !== task.id && taskById.get(id)?.status === 'running'),
            );
            if (runningOverlap) continue;

            // Record latest merged prerequisite commit if this task depends on parent tasks
            const depCheck = checkDependencies(task, taskById);
            if (depCheck.prerequisiteCommit) {
              task.prerequisiteCommit = depCheck.prerequisiteCommit;
            }

            availableSlots -= 1;
            try {
              await this.startTaskExecution(project, mission, task);
              if (this.closed) return;
            } catch (err) {
              if (this.closed) return;
              task.status = 'blocked';
              task.error = err instanceof Error ? err.message : 'Failed to start task execution.';
              task.updatedAt = Date.now();
              this.db.upsertTask(task);
              this.notify(project.id, 'task-blocked');
            }
          }

          if (this.closed) return;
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
        if (this.activeTickPromise) {
          this.activeTickPromise = null;
        }
        if (!this.closed && this.pendingTickProjects.size > 0) {
          const nextProjectId = this.pendingTickProjects.values().next().value;
          if (nextProjectId) {
            this.pendingTickProjects.delete(nextProjectId);
            void this.tick(nextProjectId).catch(() => {});
          }
        }
      }
    })();
    this.activeTickPromise = run;
    await run;
  }

  async startTaskExecution(project: Project, mission: Mission | null, task: Task): Promise<AgentSession> {
    let selectedModel: string | null = null;
    let selectedEffort: string | null = null;
    if (this.routingBudget) {
      if (!task.providerId || task.providerId === 'unassigned') {
        try {
          const decision = await this.routingBudget.routeTask(
            {
              projectId: project.id,
              missionId: task.missionId,
              taskId: task.id,
              requiredTags: ['code'],
            },
            'forge-scheduler',
          );
          task.providerId = decision.selectedProviderId;
          selectedModel = decision.selectedModel;
          selectedEffort = decision.selectedEffort;
        } catch {
          // Keep unassigned so the explicit error below fires cleanly.
        }
      } else {
        const policy = this.routingBudget.getPolicy(project.id);
        selectedModel = policy.defaultModelByProvider[task.providerId] ?? null;
        selectedEffort = policy.defaultEffortByProvider[task.providerId] ?? null;
      }
    }
    if (!task.providerId || task.providerId === 'unassigned') {
      throw new ForgeError(409, 'Task has no assigned provider. Choose an installed CLI provider or explicitly opt into the simulator before launching.');
    }
    const repair = task.status === 'repair';
    const wtName = task.worktreeName ?? `${slugify(task.title)}-${task.id.slice(0, 6)}`;
    const branchName = task.branchName ?? `forge/${wtName}`;
    const wt = await this.git.createWorktree(project.rootPath, wtName, branchName, project.defaultBranch);
    if (this.closed) {
      throw new Error('Orchestration service is closed');
    }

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

    const missionTasks = this.db.listTasks(project.id).filter((t) => t.missionId === task.missionId);
    const prerequisiteCommits = task.dependsOn
      .map((depId) => missionTasks.find((t) => t.id === depId))
      .filter((dep): dep is Task => Boolean(dep && dep.mergedCommit))
      .map((dep) => ({
        taskId: dep.id,
        title: dep.title,
        mergedCommit: dep.mergedCommit!,
        summary: dep.summary,
      }));
    const recoveryContextMarkdown = this.recoveryContextsByTask.get(task.id) ?? null;
    if (recoveryContextMarkdown) this.recoveryContextsByTask.delete(task.id);
    const baseConflict = this.baseConflictsByTask.get(task.id);

    const sessionId = randomUUID();
    const briefRelPath = `.forge/agents/${sessionBriefFileName(sessionId)}`;
    const hookUrl = `${this.apiUrl.replace(/\/+$/, '')}/api/hooks`;

    const briefMarkdown = buildAgentBrief({
      project,
      mission,
      task,
      allTasks: missionTasks,
      context: this.db.listContext(project.id),
      messages: this.db.listMessages(project.id).filter((m) => !m.taskId || m.taskId === task.id),
      lastVerification,
      prerequisiteCommits,
      recoveryContextMarkdown: [recoveryContextMarkdown, baseConflict && `## Merge conflict to resolve\n${baseConflict}`]
        .filter(Boolean).join('\n\n') || null,
      previewFeedback: this.previewFeedbackByTask.get(task.id) ?? [],
      sessionId,
      hookUrl,
    });

    const token = generateToken('fa');
    const session = this.sessions.start({
      sessionId,
      projectId: project.id,
      missionId: task.missionId,
      taskId: task.id,
      name: `${task.providerId}: ${task.title.slice(0, 32)}`,
      providerId: task.providerId,
      cwd: wt.worktreePath,
      worktreeName: wt.worktreeName,
      branchName: wt.branchName,
      briefMarkdown,
      oneLinePrompt: buildOneLinePrompt(task, briefRelPath, repair),
      allowedCommands: Object.values(project.verifyConfig).filter((cmd): cmd is string => typeof cmd === 'string' && Boolean(cmd.trim())),
      agentToken: token,
      apiUrl: this.apiUrl,
      binDir: this.binDir,
      model: selectedModel,
      effort: selectedEffort,
      customAdapter: this.providerRegistry?.getCustomAdapter(task.providerId) ?? null,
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
    if (this.routingBudget) {
      const alreadyRecorded = this.recordedUsageSessionIds.delete(session.id);
      if (!alreadyRecorded) {
        try {
          this.routingBudget.recordUsage({
            projectId: session.projectId,
            missionId: session.missionId,
            taskId: session.taskId,
            sessionId: session.id,
            providerId: session.providerId,
            status: 'unknown',
          });
        } catch {
          // Ignore usage ledger errors on exit.
        }
      }
    }
    if (!session.taskId) return;
    const task = this.db.getTask(session.taskId);
    if (!task) return;
    if (task.status === 'running') {
      if (code === 0) {
        await this.triggerVerification(task.id, 'agent-exit').catch(() => {});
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
    task.status = 'cancelled';
    task.updatedAt = Date.now();
    this.db.upsertTask(task);
    if (task.sessionId) {
      await this.sessions.stopAndWait(task.sessionId, 3000);
    }
    task.status = 'cancelled';
    task.updatedAt = Date.now();
    this.db.upsertTask(task);
    this.db.audit(task.projectId, actor, 'task.stop', task.title);
    this.notify(task.projectId, 'task-stopped');
    return task;
  }

  async retryTask(taskId: string, providerId?: string, actor = 'human'): Promise<Task> {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');

    let switchedDetail = '';
    if (providerId !== undefined) {
      const trimmed = providerId.trim();
      const target = trimmed ? this.resolveTargetProvider(trimmed) : null;
      if (!target) {
        throw new ForgeError(400, `Unknown provider: ${providerId}`);
      }
      if (target.id === 'simulator' && !this.enableSimulator) {
        throw new ForgeError(400, 'Simulator provider is disabled');
      }
      if (target.id !== task.providerId) {
        const prevProvider = task.providerId;
        task.providerId = target.id;
        switchedDetail = `${prevProvider} -> ${target.id}`;
        this.db.addMessage({
          id: randomUUID(),
          projectId: task.projectId,
          missionId: task.missionId,
          taskId: task.id,
          fromKind: 'forge',
          fromId: 'orchestrator',
          fromName: 'FORGE',
          toTarget: 'all',
          kind: 'message',
          body: `Switched harness for "${task.title}": ${prevProvider} -> ${target.id} (by ${actor})`,
          createdAt: Date.now(),
        });
      }
    }

    task.status = task.latestVerificationId ? 'repair' : 'queued';
    task.error = null;
    task.updatedAt = Date.now();
    this.db.upsertTask(task);
    this.db.audit(task.projectId, actor, 'task.retry', task.title, switchedDetail);
    this.notify(task.projectId, 'task-retried');
    void this.tick(task.projectId);
    return task;
  }

  // ---- Independent Verification ----
  /** A check that could not run is a failure a person can see and retry, never a task stuck on "verifying". */
  private failUnverifiableTask(taskId: string, err: unknown): void {
    if (this.closed) return;
    const task = this.db.getTask(taskId);
    if (!task || task.status !== 'verifying') return;
    task.status = 'failed';
    task.error = `Verification could not run: ${redactText(err instanceof Error ? err.message : String(err))}`;
    task.updatedAt = Date.now();
    this.db.upsertTask(task);
    if (task.sessionId) this.sessions.setState(task.sessionId, 'failed');
    this.db.audit(task.projectId, 'forge-verifier', 'verify.error', task.title, task.error);
    this.notify(task.projectId, 'verification-failed-to-run');
  }

  private reportBaseConflict(task: Task, err: BaseConflictError): void {
    if (this.closed) return;
    this.baseConflictsByTask.set(task.id, err.message);
    this.db.addMessage({
      id: randomUUID(),
      projectId: task.projectId,
      missionId: task.missionId,
      taskId: task.id,
      fromKind: 'forge',
      fromId: 'verifier',
      fromName: 'Independent Verifier',
      toTarget: 'human',
      kind: 'verification',
      body: `"${task.title}": ${err.message}`,
      createdAt: Date.now(),
    });
  }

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

      const worktreePath = task.worktreePath;
      const runChecks = () => this.verifier.verifyTask({
        project,
        task,
        worktreePath,
        onProgress: (checkName, status) => {
          this.emit('verificationProgress', task.id, checkName, status);
        },
      });
      // Merging publishes exactly the tree checked here, so a base moved by a sibling
      // task has to be in the branch first. A conflict stops here for a person.
      const integrateBase = async () => {
        const commit = await this.git.integrateBase(worktreePath, task.branchName ?? '', project.defaultBranch);
        this.baseConflictsByTask.delete(task.id);
        return commit;
      };
      let integrated = await integrateBase();
      let report = await runChecks();
      // Another task merging mid-check is normal in parallel work and not this task's
      // fault: check again on the new base. Changed files are still an invalidation.
      for (let rerun = 0; rerun < MAX_BASE_MOVE_RERUNS && (report.mutatedDuringVerification || report.baseCommit !== integrated) && !this.closed; rerun += 1) {
        const now = await this.git.computeWorktreeSnapshot(worktreePath, project.defaultBranch);
        if (now.contentDigest !== report.contentDigest) break;
        this.db.audit(project.id, 'forge-verifier', 'verify.rerun', task.title, `${project.defaultBranch} moved during verification`);
        integrated = await integrateBase();
        report = await runChecks();
      }

      if (this.closed) return report;
      // A task edit during the checks must not be overwritten by the old
      // in-memory task when saving the review.
      const latest = this.db.getTask(taskId);
      const active = this.db.getProject(project.id);
      if (!latest || !active || latest.status !== 'verifying' ||
          latest.branchName !== task.branchName || latest.worktreePath !== task.worktreePath ||
          latest.attempts !== task.attempts || active.defaultBranch !== report.baseBranch ||
          active.rootPath !== project.rootPath || computeConfigDigest(active, latest) !== report.configDigest) {
        const reason = 'Task or verification configuration changed during verification. Re-verify.';
        if (latest?.status === 'verifying' && latest.attempts === task.attempts) {
          this.db.upsertTask({ ...latest, status: 'blocked', verificationStale: true, error: reason, updatedAt: Date.now() });
          this.notify(project.id, 'verification-stale');
        }
        throw new ForgeError(409, reason);
      }
      this.db.saveVerification(report);
      task.latestVerificationId = report.id;

      // Record verification message in task feed
      const failedChecks = report.checks.filter((c) => c.status === 'failed');
      const incompleteReasons = report.incompleteReasons ?? [];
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
          : report.overallStatus === 'incomplete'
            ? `Verification INCOMPLETE (attempt ${report.attempt}): ${incompleteReasons.join(' ') || 'Requires manual sign-off.'} Explicit human sign-off tied to content digest ${report.contentDigest?.slice(0, 12) ?? 'n/a'} is required before merging.`
            : `Verification FAILED (attempt ${report.attempt}): ${failedChecks.map((c) => c.name).join(', ')}.`,
        createdAt: Date.now(),
      });

      if (report.overallStatus === 'passed') {
        task.status = 'review';
        task.verificationStale = false;
        task.manualApprovalRequired = false;
        task.error = null;
        if (task.sessionId) this.sessions.setState(task.sessionId, 'completed');
      } else if (report.overallStatus === 'incomplete') {
        task.status = 'review';
        task.verificationStale = Boolean(report.stale);
        task.manualApprovalRequired = true;
        task.error = null;
        if (task.sessionId) this.sessions.setState(task.sessionId, 'completed');
      } else if (report.mutatedDuringVerification) {
        task.status = 'failed';
        task.verificationStale = true;
        task.manualApprovalRequired = false;
        task.error = report.staleReason ?? 'Worktree mutated during verification.';
        if (task.sessionId) this.sessions.setState(task.sessionId, 'failed');
      } else if (project.verifyConfig.autoRepair && task.attempts < Math.min(task.maxAttempts, project.verifyConfig.maxRepairAttempts)) {
        task.status = 'repair';
        task.verificationStale = false;
        task.manualApprovalRequired = false;
        task.error = `Verification failed: ${failedChecks.map((c) => c.name).join(', ')}. Returning to agent for repair.`;
      } else {
        task.status = 'failed';
        task.verificationStale = false;
        task.manualApprovalRequired = false;
        task.error = `Verification failed after ${task.attempts} attempt(s): ${failedChecks.map((c) => c.name).join(', ')}.`;
        if (task.sessionId) this.sessions.setState(task.sessionId, 'failed');
      }

      task.updatedAt = Date.now();
      this.db.upsertTask(task);
      await this.scanConflicts(project.id, task.missionId);
      if (this.closed) return report;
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
        decision: report.overallStatus === 'passed' ? 'allow' : report.overallStatus === 'incomplete' ? 'ask' : 'deny',
        approvalId: null,
        payloadJson: JSON.stringify({
          verificationId: report.id,
          overallStatus: report.overallStatus,
          contentDigest: report.contentDigest,
          baseCommit: report.baseCommit,
          incompleteReasons: report.incompleteReasons,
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
    } catch (err) {
      if (err instanceof BaseConflictError) this.reportBaseConflict(task, err);
      this.failUnverifiableTask(taskId, err);
      throw err;
    } finally {
      this.verifyingTasks.delete(taskId);
    }
  }

  // Re-read database state after Git awaits. Never write a stale task object
  // over a newer review, invalidation, or concurrent change to task scope.
  private rejectEvidence(task: Task, report: VerificationReport, reason: string): never {
    const current = this.db.getTask(task.id);
    if (current?.latestVerificationId === report.id && current.status === 'review' &&
        report.taskId === current.id && report.projectId === current.projectId) {
      this.markVerificationStale(report.id, reason);
      current.verificationStale = true;
      current.manualApprovalRequired = false;
      current.updatedAt = Date.now();
      this.db.upsertTask(current);
      this.notify(current.projectId, 'verification-stale');
    }
    throw new ForgeError(409, reason);
  }

  private async reviewSnapshot(task: Task, project: Project, report: VerificationReport): Promise<WorktreeSnapshot> {
    if (!task.worktreePath) throw new ForgeError(409, 'Task has no worktree to validate.');
    try {
      return await this.git.computeWorktreeSnapshot(task.worktreePath, project.defaultBranch);
    } catch (error) {
      return this.rejectEvidence(task, report, `Cannot validate verification snapshot: ${String(error)}. Re-verify.`);
    }
  }

  private checkReview(task: Task, project: Project, report: VerificationReport, live: WorktreeSnapshot, merging = false): Task {
    const current = this.db.getTask(task.id);
    const active = this.db.getProject(project.id);
    const evidence = this.db.getVerification(report.id);
    if (!current || !active || !evidence || current.latestVerificationId !== report.id ||
        current.status !== 'review' || current.verificationStale || evidence.stale ||
        evidence.overallStatus !== report.overallStatus || evidence.mutatedDuringVerification ||
        evidence.taskId !== current.id || evidence.projectId !== current.projectId ||
        evidence.missionId !== current.missionId || evidence.worktreeName !== current.worktreeName ||
        evidence.attempt !== current.attempts || evidence.contentDigest !== report.contentDigest) {
      throw new ForgeError(409, 'Verification evidence is stale or no longer belongs to this review. Re-verify.');
    }
    const reject = (reason: string) => this.rejectEvidence(current, evidence, reason + ' Re-verify before proceeding.');
    if (active.rootPath !== project.rootPath || current.worktreePath !== task.worktreePath ||
        current.branchName !== task.branchName || !current.branchName || live.headBranch !== current.branchName) {
      reject('Task branch or checkout changed since verification.');
    }
    if (evidence.baseBranch !== active.defaultBranch || live.baseBranch !== active.defaultBranch ||
        evidence.baseCommit !== live.baseCommit) {
      reject(`Base branch '${active.defaultBranch}' moved since verification.`);
    }
    if (evidence.headCommit !== live.headCommit || evidence.treeHash !== live.treeHash ||
        evidence.contentDigest !== live.contentDigest || !live.cleanWorkingTree) {
      reject('Worktree content changed since verification or is not fully committed.');
    }
    if (evidence.configDigest !== computeConfigDigest(active, current) || evidence.scopeViolations.length ||
        evidence.checks.some(c => c.status === 'failed') ||
        JSON.stringify(evidence.changedFiles) !== JSON.stringify(live.changedFiles)) {
      reject('Task scope, criteria, or verification config changed since verification.');
    }
    if (merging) this.requireSignOff(evidence);
    return current;
  }

  private requireSignOff(report: VerificationReport): void {
    if (report.overallStatus === 'passed' && !report.manualSignOffRequired &&
        !report.checks.some(c => c.status === 'incomplete')) return;
    const signed = report.manualSignedOffBy && report.manualSignedOffAt &&
      report.checks.every(c => c.status !== 'incomplete' || report.waivedChecks?.some(w =>
        w.checkId === c.id && w.waivedBy === report.manualSignedOffBy && w.waivedAt === report.manualSignedOffAt));
    if (report.overallStatus !== 'incomplete' || !signed) {
      throw new ForgeError(409, 'Verification requires explicit manual sign-off for all incomplete checks.');
    }
  }

  async signOffVerification(
    taskId: string,
    req: SignOffVerificationRequest,
    actor = 'human',
  ): Promise<VerificationReport> {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    const project = this.db.getProject(task.projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    if (!task.latestVerificationId) {
      throw new ForgeError(409, 'Task has no verification report to sign off.');
    }
    const report = this.db.getVerification(task.latestVerificationId);
    if (!report) throw new ForgeError(409, 'Latest verification report not found.');
    if (report.stale || task.verificationStale) {
      throw new ForgeError(409, `Verification evidence is stale (${report.staleReason ?? 're-verify required'}). Cannot sign off stale evidence.`);
    }
    if (report.overallStatus === 'failed') {
      throw new ForgeError(409, 'Failed verification cannot be manually signed off. Fix failures and re-verify.');
    }
    if (!req.contentDigest || !report.contentDigest || req.contentDigest !== report.contentDigest) {
      throw new ForgeError(400, 'Sign-off must specify the exact contentDigest of the verification report.');
    }
    const live = await this.reviewSnapshot(task, project, report);
    const reviewed = this.checkReview(task, project, report, live);

    const now = Date.now();
    const note = req.note?.trim() || 'Explicit manual sign-off for incomplete verification checks.';
    const incomplete = report.checks.filter(c => c.status === 'incomplete');
    const waivedIds = new Set(req.waivedCheckIds?.length ? req.waivedCheckIds : incomplete.map(c => c.id));
    if (report.overallStatus !== 'incomplete' || !actor.trim() ||
        waivedIds.size !== incomplete.length || incomplete.some(c => !waivedIds.has(c.id))) {
      throw new ForgeError(400, 'Sign-off must cover exactly the incomplete checks of an incomplete report.');
    }
    report.manualSignedOffBy = actor;
    report.manualSignedOffAt = now;
    report.manualSignOffNote = note;
    report.waivedChecks = incomplete.map(c => ({ checkId: c.id, waivedBy: actor, waivedAt: now, reason: note }));
    this.db.saveVerification(report);

    reviewed.manualApprovalRequired = false;
    reviewed.updatedAt = now;
    this.db.upsertTask(reviewed);
    this.db.audit(project.id, actor, 'verify.sign-off', task.title, `digest=${report.contentDigest.slice(0, 12)}`);
    this.notify(project.id, 'verification-signed-off');
    return report;
  }

  // ---- Scoped Read-Only File Browsing ----
  async listProjectFiles(projectId: string): Promise<ScopedFileEntry[]> {
    const project = this.db.getProject(projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    const modified = project.isGitRepo
      ? new Set(await this.git.workspaceDirtyFiles(project.rootPath).catch(() => []))
      : undefined;
    return listScopedFiles(project.rootPath, { modifiedPaths: modified });
  }

  async listTaskFiles(taskId: string): Promise<ScopedFileEntry[]> {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    const project = this.db.getProject(task.projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    const root = task.worktreePath ?? project.rootPath;
    const modified = task.worktreePath && project.isGitRepo
      ? new Set(await this.git.changedFiles(task.worktreePath, project.defaultBranch).catch(() => []))
      : undefined;
    return listScopedFiles(root, {
      isInScope: (rel) => pathMatchesScope(rel, task.ownedPaths),
      modifiedPaths: modified,
    });
  }

  async readTaskFile(taskId: string, relPath: string): Promise<ScopedFileContent> {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    const project = this.db.getProject(task.projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    const root = task.worktreePath ?? project.rootPath;
    return readScopedFile(root, relPath, {
      isInScope: (rel) => pathMatchesScope(rel, task.ownedPaths),
    });
  }

  // ---- Mission-Aware Guarded Localhost Preview ----
  detectTaskPreviewCommands(taskId: string): PreviewCommandDiscovery {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    const project = this.db.getProject(task.projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    const root = task.worktreePath ?? project.rootPath;
    return this.previews.detectCommands(root);
  }

  async getTaskPreview(taskId: string): Promise<PreviewSession | null> {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    return this.previews.getPreview(taskId);
  }

  async listPreviews(): Promise<PreviewSession[]> {
    return this.previews.listPreviews();
  }

  async startTaskPreview(taskId: string, req: StartPreviewRequest, actor = 'human'): Promise<PreviewSession> {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    const project = this.db.getProject(task.projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    const root = task.worktreePath ?? project.rootPath;
    const session = await this.previews.startPreview(task, root, project.defaultBranch, req);
    this.db.audit(project.id, actor, 'preview.start', task.title, `${session.command} ${session.args.join(' ')} @ ${session.url ?? 'unknown'}`.slice(0, 200));
    return session;
  }

  async stopTaskPreview(taskId: string, actor = 'human'): Promise<PreviewSession | null> {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    const stopped = await this.previews.stopPreview(taskId);
    if (stopped) {
      this.db.audit(task.projectId, actor, 'preview.stop', task.title, stopped.id);
    }
    return stopped;
  }

  async restartTaskPreview(taskId: string, actor = 'human'): Promise<PreviewSession> {
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    const project = this.db.getProject(task.projectId);
    if (!project) throw new ForgeError(404, 'Project not found');
    const root = task.worktreePath ?? project.rootPath;
    const restarted = await this.previews.restartPreview(task, root, project.defaultBranch);
    this.db.audit(project.id, actor, 'preview.restart', task.title, restarted.url ?? '');
    return restarted;
  }

  async submitPreviewFeedback(
    taskId: string,
    req: PreviewFeedbackRequest,
    author: { id: string; name: string; role: RoomRole },
  ): Promise<PreviewFeedbackResponse> {
    const note = req.note?.trim();
    if (!note) throw new ForgeError(400, 'Preview feedback note is required.');
    const task = this.db.getTask(taskId);
    if (!task) throw new ForgeError(404, 'Task not found');
    if (req.triggerRepair && (task.status === 'running' || task.status === 'verifying')) {
      throw new ForgeError(409, 'An agent or the verifier is still working on this task. Wait for it to finish, or save the feedback without a repair.');
    }
    if (req.triggerRepair && task.status === 'done') {
      throw new ForgeError(409, 'This task is already merged. Create a new task for further changes.');
    }
    const preview = await this.previews.getPreview(taskId);
    const now = Date.now();
    const digest = preview?.contentDigest ?? null;
    const previewUrl = preview?.url ?? null;

    const metaParts: string[] = [];
    if (req.route?.trim()) metaParts.push(`route=${req.route.trim()}`);
    if (req.selector?.trim()) metaParts.push(`selector=${req.selector.trim()}`);
    if (previewUrl) metaParts.push(`url=${previewUrl}`);
    if (digest) metaParts.push(`digest=${digest.slice(0, 12)}`);
    const fullBody = metaParts.length
      ? `[Preview Feedback · ${metaParts.join(' · ')}] ${note}`
      : `[Preview Feedback] ${note}`;

    const comment = this.addComment(
      {
        projectId: task.projectId,
        missionId: task.missionId,
        taskId: task.id,
        targetType: 'task',
        targetId: task.id,
        filePath: req.route?.trim() || null,
        body: fullBody,
        sendToAgent: false,
      },
      { id: author.id, name: author.name, role: author.role },
    );

    const msg = this.sendMessage(
      {
        projectId: task.projectId,
        missionId: task.missionId,
        taskId: task.id,
        toTarget: task.sessionId ?? task.id,
        kind: 'message',
        body: fullBody,
      },
      { kind: 'human', id: author.id, name: author.name },
    );

    const existingList = this.previewFeedbackByTask.get(task.id) ?? [];
    existingList.push({
      note,
      route: req.route?.trim() || null,
      selector: req.selector?.trim() || null,
      contentDigest: digest,
      previewUrl,
      createdAt: now,
    });
    this.previewFeedbackByTask.set(task.id, existingList.slice(-20));

    let verificationInvalidated = false;
    let repairTriggered = false;
    if (req.triggerRepair) {
      if (task.latestVerificationId) {
        this.markVerificationStale(task.latestVerificationId, `Invalidated by preview feedback from ${author.name}: ${note.slice(0, 160)}`);
        verificationInvalidated = true;
      }
      task.verificationStale = verificationInvalidated || Boolean(task.verificationStale);
      task.manualApprovalRequired = false;
      task.status = 'repair';
      task.error = `Preview feedback repair requested: ${note.slice(0, 300)}${req.route?.trim() ? ` (route: ${req.route.trim()})` : ''}${req.selector?.trim() ? ` (selector: ${req.selector.trim()})` : ''}`;
      task.updatedAt = now;
      this.db.upsertTask(task);
      repairTriggered = true;
      this.db.audit(task.projectId, author.name, 'preview.feedback-repair', task.title, fullBody.slice(0, 200));
    } else {
      this.db.audit(task.projectId, author.name, 'preview.feedback', task.title, fullBody.slice(0, 200));
    }

    this.notify(task.projectId, repairTriggered ? 'preview-feedback-repair' : 'preview-feedback');
    if (repairTriggered) void this.tick(task.projectId);
    return {
      commentId: comment.id,
      messageId: msg.id,
      preview,
      verificationInvalidated,
      repairTriggered,
      taskStatus: task.status,
    };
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

  async mergeTask(
    taskId: string,
    confirm: boolean,
    commitMessage?: string,
    actor = 'human',
    opts?: {
      expectedContentDigest?: string;
      expectedBaseCommit?: string;
      manualSignOff?: boolean;
      signOffNote?: string;
    },
  ): Promise<{ task: Task; commitHash: string }> {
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
    if (!task.latestVerificationId) {
      throw new ForgeError(409, 'Task has no verification report. Run verification before merging.');
    }
    const report = this.db.getVerification(task.latestVerificationId);
    if (!report) {
      throw new ForgeError(409, 'Latest verification report not found. Re-verify before merging.');
    }
    if (report.stale || task.verificationStale) {
      throw new ForgeError(409, `Verification evidence is stale: ${report.staleReason ?? 're-verify required before merging.'}`);
    }
    if (report.overallStatus === 'failed') {
      throw new ForgeError(409, 'Verification failed; fix issues and re-verify before merging.');
    }
    if (!report.contentDigest) {
      throw new ForgeError(409, 'Verification report is missing contentDigest binding. Re-verify before merging.');
    }

    // Recompute exact live snapshot of the worktree & base branch BEFORE merging (never commit unverified files!)
    const live = await this.reviewSnapshot(task, project, report);
    this.checkReview(task, project, report, live);
    if (opts?.expectedContentDigest && opts.expectedContentDigest !== live.contentDigest) {
      throw new ForgeError(409, 'expectedContentDigest does not match the current worktree snapshot.');
    }
    if (opts?.expectedBaseCommit && opts.expectedBaseCommit !== live.baseCommit) {
      throw new ForgeError(409, 'expectedBaseCommit does not match the current base branch commit.');
    }

    if (report.overallStatus === 'incomplete') {
      const signedOff = Boolean(report.manualSignedOffBy && report.manualSignedOffAt);
      if (!signedOff) {
        if (opts?.manualSignOff === true && opts?.expectedContentDigest === live.contentDigest) {
          await this.signOffVerification(
            taskId,
            { contentDigest: live.contentDigest, note: opts.signOffNote },
            actor,
          );
        } else {
          throw new ForgeError(
            409,
            `Verification is incomplete and requires explicit manual sign-off for contentDigest ${report.contentDigest.slice(0, 12)} before merging.`,
          );
        }
      }
    }

    const message = commitMessage?.trim() || `merge(forge): ${task.title} [${task.id.slice(0, 8)}]`;
    let reviewed = task;
    const assertCurrent = () => {
      reviewed = this.checkReview(task, project, report, live, true);
    };
    const res = await this.git.mergeBranch(project.rootPath, task.branchName, project.defaultBranch, message, {
      worktreePath: task.worktreePath, snapshot: live, ownedPaths: task.ownedPaths, assertCurrent,
    }).catch((error: unknown) => {
      if (error instanceof StaleVerificationError) this.rejectEvidence(task, report, error.message);
      throw error;
    });
    if (!res.merged || !res.commitHash) {
      throw new ForgeError(409, res.error ?? 'Merge failed.');
    }

    const now = Date.now();
    reviewed.status = 'done';
    reviewed.mergedAt = now;
    reviewed.mergedCommit = res.commitHash;
    reviewed.verificationStale = false;
    reviewed.manualApprovalRequired = false;
    reviewed.updatedAt = now;
    this.db.upsertTask(reviewed);
    this.db.audit(project.id, actor, 'task.merge', reviewed.title,
      `commit=${res.commitHash} report=${report.id} base=${live.baseCommit} head=${live.headCommit} tree=${live.headTree} digest=${live.contentDigest}`);
    await this.scanConflicts(project.id, task.missionId);
    this.notify(project.id, 'task-merged');
    void this.tick(project.id);
    return { task: reviewed, commitHash: res.commitHash };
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

  async recordHandoff(
    input: RecordHandoffInput,
    from: { name: string; kind: ParticipantKind; sessionId?: string | null },
  ): Promise<HandoffRecord> {
    const task = input.taskId ? this.db.getTask(input.taskId) : null;
    const shouldSwitch = input.switchHarness === true;

    let targetProviderId: string | null = null;
    if (shouldSwitch) {
      if (!input.taskId) {
        throw new ForgeError(400, 'taskId is required when switchHarness is true');
      }
      if (!task) {
        throw new ForgeError(404, 'Task not found');
      }
      const explicitCandidate = (input.toProvider ?? input.toAgent ?? '').trim();
      const rawCandidate = (explicitCandidate || input.toName.trim()).toLowerCase();
      const targetProvider = rawCandidate ? this.resolveTargetProvider(rawCandidate) : null;
      if (!targetProvider) {
        throw new ForgeError(400, `Unknown target provider for harness switch: ${explicitCandidate || input.toName}`);
      }
      if (targetProvider.id === 'simulator' && !this.enableSimulator) {
        throw new ForgeError(400, 'Simulator provider is disabled');
      }
      targetProviderId = targetProvider.id;
    }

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

    const decisionsSuffix = handoff.decisions.length ? ` Decisions: ${handoff.decisions.join('; ')}` : '';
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
      body: `Handoff ${handoff.fromName} → ${handoff.toName}: ${handoff.summary}${decisionsSuffix}${handoff.branchName ? ` (branch: ${handoff.branchName})` : ''}`.slice(0, 4000),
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
      payloadJson: JSON.stringify({
        handoffId: handoff.id,
        toName: handoff.toName,
        toKind: handoff.toKind,
        branchName: handoff.branchName,
        switchHarness: shouldSwitch,
        targetProviderId,
      }),
      durationMs: 0,
      createdAt: now,
    });

    this.db.audit(handoff.projectId, from.name, 'handoff.create', handoff.toName, handoff.summary.slice(0, 160));
    if (!this.closed) {
      this.emit('handoffCreated', handoff);
    }
    this.notify(handoff.projectId, 'handoff-created');

    if (shouldSwitch && task && targetProviderId) {
      const prevProvider = task.providerId;
      const activeSessionId = task.sessionId ?? from.sessionId ?? null;
      // Transition to queued before stopping the previous session so handleSessionExit does not mark the task failed.
      task.providerId = targetProviderId;
      task.status = 'queued';
      task.error = null;
      task.updatedAt = Date.now();
      this.db.upsertTask(task);

      if (activeSessionId && this.sessions.isRunning(activeSessionId)) {
        await this.sessions.stopAndWait(activeSessionId, 3000);
      }

      this.db.audit(task.projectId, from.name, 'task.switch-harness', task.title, `${prevProvider} -> ${targetProviderId}`);
      this.notify(task.projectId, 'harness-switched');
      void this.tick(task.projectId);
    }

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
      // The task itself records why a verification could not run.
      void this.triggerVerification(task.id, session?.name ?? 'agent').catch(() => {});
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
