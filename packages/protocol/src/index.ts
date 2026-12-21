// Shared wire types and API contracts for FORGE (Verified Parallel Development).
// Runtime-free: both host (Node 24) and client (Vite/React) import types only.

export type Role = 'owner' | 'member' | 'viewer';

export type TaskStatus =
  | 'draft'
  | 'pending-approval'
  | 'queued'
  | 'running'
  | 'verifying'
  | 'repair'
  | 'review'
  | 'done'
  | 'failed'
  | 'blocked'
  | 'cancelled';

export type TaskPriority = 'urgent' | 'high' | 'normal' | 'low';

export type MissionStatus = 'planning' | 'awaiting-approval' | 'active' | 'verifying' | 'completed' | 'cancelled';

export type AgentState =
  | 'idle'
  | 'starting'
  | 'running'
  | 'waiting-input'
  | 'waiting-approval'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'stopped';

export type MessageKind = 'message' | 'discovery' | 'blocker' | 'handoff' | 'report' | 'verification' | 'approval';

export type ApprovalStatus = 'pending' | 'approved' | 'denied';

export type ConflictKind = 'file-ownership' | 'live-diff' | 'duplicate-assignment' | 'dependency-unsatisfied';

export type ConflictSeverity = 'high' | 'medium' | 'low';

export type ConflictStatus = 'open' | 'resolved' | 'dismissed';

export type CheckStatus = 'passed' | 'failed' | 'skipped' | 'warning';

export interface Project {
  id: string;
  name: string;
  rootPath: string;
  defaultBranch: string;
  isGitRepo: boolean;
  verifyConfig: VerifyConfig;
  createdAt: number;
  updatedAt: number;
}

export interface VerifyConfig {
  typecheckCmd: string | null;
  testCmd: string | null;
  buildCmd: string | null;
  regressionCmd: string | null;
  autoVerify: boolean;
  autoRepair: boolean;
  maxRepairAttempts: number;
}

export interface AcceptanceCriterion {
  id: string;
  text: string;
  /** Optional command executed inside the worktree to objectively verify this criterion. */
  command?: string | null;
  /** Optional file path relative to the repo expected to exist or be changed. */
  expectFile?: string | null;
  status: CheckStatus | 'pending';
  evidence?: string | null;
}

export interface Mission {
  id: string;
  projectId: string;
  title: string;
  objective: string;
  acceptanceCriteria: AcceptanceCriterion[];
  status: MissionStatus;
  plannerSource: 'local-heuristic' | 'manual' | 'llm';
  maxConcurrent: number;
  approvedBy: string | null;
  approvedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface Task {
  id: string;
  missionId: string;
  projectId: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  providerId: string;
  /** Optional task IDs that must reach review or done before this task starts. */
  dependsOn: string[];
  /** Relative file/directory prefixes this task owns (used for conflict detection & scope verification). */
  ownedPaths: string[];
  acceptanceCriteria: AcceptanceCriterion[];
  worktreeName: string | null;
  worktreePath: string | null;
  branchName: string | null;
  sessionId: string | null;
  attempts: number;
  maxAttempts: number;
  summary: string | null;
  error: string | null;
  latestVerificationId: string | null;
  mergedAt: number | null;
  mergedCommit: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProviderInfo {
  id: string;
  name: string;
  command: string;
  installed: boolean;
  resolvedPath: string | null;
  version: string | null;
  kind: 'cli' | 'simulator';
  installHint: string;
  supportsBriefArg: boolean;
}

export interface AgentSession {
  id: string;
  projectId: string;
  missionId: string | null;
  taskId: string | null;
  name: string;
  providerId: string;
  cwd: string;
  worktreeName: string | null;
  branchName: string | null;
  state: AgentState;
  briefPath: string | null;
  briefDelivery: 'argument' | 'stdin' | 'file-only';
  pid: number | null;
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  lastOutputAt: number | null;
  outputTail: string;
  logCount: number;
}

export interface AgentMessage {
  id: string;
  projectId: string;
  missionId: string | null;
  taskId: string | null;
  fromKind: 'human' | 'agent' | 'forge';
  fromId: string;
  fromName: string;
  toTarget: string; // sessionId | 'human' | 'all' | taskId
  kind: MessageKind;
  body: string;
  createdAt: number;
}

export interface ApprovalRequest {
  id: string;
  projectId: string;
  missionId: string | null;
  taskId: string | null;
  sessionId: string | null;
  kind: 'plan' | 'task-launch' | 'agent-action' | 'merge';
  title: string;
  description: string;
  status: ApprovalStatus;
  requestedBy: string;
  decidedBy: string | null;
  decisionNote: string | null;
  createdAt: number;
  decidedAt: number | null;
}

export interface ConflictRecord {
  id: string;
  projectId: string;
  missionId: string | null;
  kind: ConflictKind;
  severity: ConflictSeverity;
  status: ConflictStatus;
  taskIds: string[];
  paths: string[];
  summary: string;
  suggestion: string;
  resolution: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface VerificationCheck {
  id: string;
  name: string;
  category: 'diff' | 'scope' | 'security' | 'criterion' | 'typecheck' | 'test' | 'build' | 'regression';
  status: CheckStatus;
  command: string | null;
  exitCode: number | null;
  durationMs: number;
  output: string;
  summary: string;
}

export interface VerificationReport {
  id: string;
  taskId: string;
  missionId: string;
  projectId: string;
  worktreeName: string | null;
  attempt: number;
  overallStatus: 'passed' | 'failed';
  checks: VerificationCheck[];
  changedFiles: string[];
  scopeViolations: string[];
  secretFindings: string[];
  insertions: number;
  deletions: number;
  durationMs: number;
  startedAt: number;
  completedAt: number;
}

export interface ContextEntry {
  id: string;
  projectId: string;
  missionId: string | null;
  kind: 'decision' | 'convention' | 'discovery' | 'task-note';
  title: string;
  body: string;
  scopePaths: string[];
  authorName: string;
  includeInBrief: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface GitFileChange {
  path: string;
  from: string | null;
  status: string;
  untracked: boolean;
  conflicted: boolean;
  insertions: number;
  deletions: number;
  outsideScope: boolean;
}

export interface GitReview {
  worktreeName: string;
  branchName: string;
  baseBranch: string;
  aheadCount: number;
  files: GitFileChange[];
  commits: Array<{ hash: string; subject: string; author: string; date: string }>;
  totalInsertions: number;
  totalDeletions: number;
  cleanWorkingTree: boolean;
}

export interface GitDiffResult {
  path: string;
  mode: 'worktree' | 'branch';
  patch: string;
  truncated: boolean;
}

export interface AuditEntry {
  id: string;
  projectId: string | null;
  actor: string;
  action: string;
  target: string;
  detail: string;
  createdAt: number;
}

export interface WorkspaceSnapshot {
  projects: Project[];
  activeProjectId: string | null;
  missions: Mission[];
  tasks: Task[];
  sessions: AgentSession[];
  messages: AgentMessage[];
  approvals: ApprovalRequest[];
  conflicts: ConflictRecord[];
  verifications: VerificationReport[];
  context: ContextEntry[];
  providers: ProviderInfo[];
  audit: AuditEntry[];
  serverTime: number;
}

// REST Request DTOs
export interface CreateProjectRequest {
  name?: string;
  rootPath: string;
  verifyConfig?: Partial<VerifyConfig>;
}

export interface CreateMissionRequest {
  projectId: string;
  title: string;
  objective: string;
  acceptanceCriteria: string[];
  maxConcurrent?: number;
  autoPropose?: boolean;
}

export interface UpdateTaskPlanRequest {
  title?: string;
  description?: string;
  providerId?: string;
  priority?: TaskPriority;
  dependsOn?: string[];
  ownedPaths?: string[];
  acceptanceCriteria?: Array<{ text: string; command?: string | null; expectFile?: string | null }>;
}

export interface ApproveMissionRequest {
  note?: string;
}

export interface ResolveConflictRequest {
  action: 'serialize' | 'dismiss' | 'reassign';
  primaryTaskId?: string;
  secondaryTaskId?: string;
  newProviderId?: string;
  note?: string;
}

export interface DecideApprovalRequest {
  decision: 'approved' | 'denied';
  note?: string;
}

export interface MergeTaskRequest {
  confirm: true;
  commitMessage?: string;
}

export interface CreateContextRequest {
  projectId: string;
  missionId?: string | null;
  kind: ContextEntry['kind'];
  title: string;
  body: string;
  scopePaths?: string[];
  includeInBrief?: boolean;
}

export interface SendMessageRequest {
  projectId: string;
  missionId?: string | null;
  taskId?: string | null;
  toTarget: string;
  kind?: MessageKind;
  body: string;
}

// WebSocket Events (Host -> Client)
export type ServerEvent =
  | { type: 'ready'; serverTime: number }
  | { type: 'state-changed'; projectId: string | null; reason: string }
  | { type: 'session-output'; sessionId: string; chunk: string; seq: number }
  | { type: 'verification-progress'; taskId: string; checkName: string; status: CheckStatus | 'running' }
  | { type: 'error'; message: string };
