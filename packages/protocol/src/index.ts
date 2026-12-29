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

export type CheckStatus = 'passed' | 'failed' | 'incomplete' | 'skipped' | 'warning';

export type VerificationOverallStatus = 'passed' | 'incomplete' | 'failed';

export type ProviderReadiness = 'ready' | 'needs-auth' | 'missing' | 'simulator' | 'unknown';

export type ProviderKind = 'cli' | 'api' | 'simulator';

export type ApiWireFormat = 'openai' | 'anthropic' | 'gemini';

export interface ProviderConfigView {
  providerId: string;
  hasApiKey: boolean;
  keyPreview: string | null;
  baseUrl: string | null;
  defaultModel: string | null;
  extraEnvKeys: string[];
  updatedAt: number;
}

export interface UpdateProviderConfigRequest {
  apiKey?: string | null;
  clearApiKey?: boolean;
  baseUrl?: string | null;
  defaultModel?: string | null;
  extraEnv?: Record<string, string> | null;
}

export interface ProviderTestResult {
  providerId: string;
  ok: boolean;
  kind: ProviderKind;
  status: ProviderReadiness;
  detail: string;
  latencyMs: number;
  version?: string | null;
  modelsCount?: number | null;
}

export interface VerificationWaiver {
  checkId: string;
  waivedBy: string;
  waivedAt: number;
  reason: string;
}

export interface TaskPlanBaseline {
  title: string;
  description: string;
  ownedPaths: string[];
  dependsOn: string[];
  providerId: string;
}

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
  /** Merged commit hash from prerequisite dependency tasks when available. */
  prerequisiteCommit?: string | null;
  /** True when task scope/plan/base changed after latest verification. */
  verificationStale?: boolean;
  /** True when latest verification requires explicit human sign-off before merge. */
  manualApprovalRequired?: boolean;
  /** Snapshot of the task as first approved, for Mission Review plan-vs-actual comparison. */
  planBaseline?: TaskPlanBaseline | null;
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
  kind: 'cli' | 'api' | 'simulator';
  installHint: string;
  supportsBriefArg: boolean;
  readiness?: ProviderReadiness;
  readinessDetail?: string | null;
  isSimulator?: boolean;
  source?: 'builtin' | 'custom';
  defaultBaseUrl?: string | null;
  defaultModel?: string | null;
  apiWireFormat?: 'openai' | 'anthropic' | 'gemini' | null;
  hasApiKey?: boolean;
  keyPreview?: string | null;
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
  /** Optional hook/tool context when triggered by PreToolUse or agent-action hooks. */
  toolName?: string | null;
  targetPath?: string | null;
  command?: string | null;
  hookEventId?: string | null;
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
  overallStatus: VerificationOverallStatus;
  checks: VerificationCheck[];
  changedFiles: string[];
  scopeViolations: string[];
  secretFindings: string[];
  insertions: number;
  deletions: number;
  durationMs: number;
  startedAt: number;
  completedAt: number;
  // Snapshot-binding & approval integrity fields
  baseBranch?: string | null;
  baseCommit?: string | null;
  headCommit?: string | null;
  treeHash?: string | null;
  contentDigest?: string | null;
  configDigest?: string | null;
  stale?: boolean;
  staleReason?: string | null;
  manualSignOffRequired?: boolean;
  manualSignedOffBy?: string | null;
  manualSignedOffAt?: number | null;
  manualSignOffNote?: string | null;
  incompleteReasons?: string[];
  waivedChecks?: VerificationWaiver[];
  mutatedDuringVerification?: boolean;
}

// ---- Repository Profile & Safe Plan Preview ----

export interface RepoProfile {
  rootPath: string;
  ecosystems: string[];
  languages: string[];
  topLevelDirs: string[];
  sourceDirs: string[];
  testDirs: string[];
  entryFiles: string[];
  candidatePaths: string[];
  scripts: Record<string, string>;
  detectedCommands: {
    typecheckCmd: string | null;
    testCmd: string | null;
    buildCmd: string | null;
    regressionCmd: string | null;
  };
  fileCount: number;
  truncated: boolean;
}

export interface PlanPreviewIssue {
  id: string;
  kind:
    | 'ownership-overlap'
    | 'broad-scope'
    | 'empty-scope'
    | 'duplicate-assignment'
    | 'dependency-cycle'
    | 'missing-dependency'
    | 'simulator-provider'
    | 'unconfigured-checks'
    | 'manual-criteria'
    | 'missing-repo-path'
    | 'unmerged-parent';
  severity: ConflictSeverity;
  taskIds: string[];
  paths: string[];
  summary: string;
  suggestion: string;
}

export interface PlanPreviewWave {
  wave: number;
  taskIds: string[];
}

export interface PlanPreview {
  missionId: string;
  projectId: string;
  waves: PlanPreviewWave[];
  criticalPath: string[];
  hasCycles: boolean;
  issues: PlanPreviewIssue[];
  simulatorTaskIds: string[];
  unconfiguredVerifySteps: string[];
  repoProfile?: RepoProfile | null;
  generatedAt: number;
}

// ---- Scoped Read-Only File Browsing ----

export interface ScopedFileEntry {
  path: string;
  name: string;
  kind: 'file' | 'dir';
  size: number;
  inOwnedScope: boolean;
  modified?: boolean;
}

export interface ScopedFileContent {
  path: string;
  content: string;
  size: number;
  truncated: boolean;
  binary: boolean;
  inOwnedScope: boolean;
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

// ---- Hooks & Policy Guardrails ----

export type HookEventType =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Stop'
  | 'Verification'
  | 'Approval'
  | 'Overlap'
  | 'Handoff';

export type HookDecision = 'allow' | 'deny' | 'ask';

export type HookRecipeKey =
  | 'enforce-owned-paths'
  | 'approve-shell-commands'
  | 'auto-verify-on-stop'
  | 'block-leaked-secrets'
  | 'warn-overlapping-edits';

export interface HookPolicy {
  id: string;
  projectId?: string | null;
  name: string;
  description: string;
  enabled: boolean;
  eventType: HookEventType;
  action: HookDecision;
  ruleKey: HookRecipeKey | (string & {});
  updatedAt?: number;
}

export interface HookEvent {
  id: string;
  projectId: string | null;
  missionId: string | null;
  taskId: string | null;
  sessionId: string | null;
  agentName: string | null;
  eventType: HookEventType;
  toolName: string | null;
  targetPath: string | null;
  command: string | null;
  summary: string;
  decision: HookDecision;
  approvalId: string | null;
  payloadJson: string | null;
  durationMs: number | null;
  createdAt: number;
}

export interface HookDecisionRequest {
  projectId?: string | null;
  missionId?: string | null;
  taskId?: string | null;
  sessionId?: string | null;
  agentName?: string | null;
  eventType: HookEventType;
  toolName?: string | null;
  targetPath?: string | null;
  command?: string | null;
  content?: string | null;
  summary?: string | null;
  payload?: Record<string, unknown> | null;
  /** Optional long-poll timeout (ms) when a hook returns decision: 'ask'. */
  waitForApprovalMs?: number;
}

export interface HookDecisionResponse {
  decision: HookDecision;
  reason: string;
  event: HookEvent;
  approvalId: string | null;
  matchedRuleKeys: string[];
  overlappingTaskIds?: string[];
}

export interface UpdateHookPolicyRequest {
  enabled?: boolean;
  action?: HookDecision;
  name?: string;
  description?: string;
}

// ---- Multiplayer Room & Presence ----

/** Canonical room role. Maps cleanly to legacy Role ('owner' -> 'host', 'member' -> 'editor', 'viewer' -> 'viewer'). */
export type RoomRole = 'host' | 'editor' | 'viewer';

export type ParticipantKind = 'human' | 'agent';

export type ParticipantStatus = 'active' | 'idle' | 'working' | 'waiting' | 'offline';

export interface RoomParticipant {
  id: string;
  displayName: string;
  role: RoomRole;
  kind: ParticipantKind;
  color: string;
  activeView: string | null;
  activeTaskId: string | null;
  status: ParticipantStatus;
  connectedAt: number;
  lastSeenAt: number;
}

export interface RoomInvite {
  roomCode: string;
  joinToken: string;
  role: RoomRole;
  lanUrls: string[];
  localUrl: string;
  publicUrl?: string;
  expiresAt: number;
  qrSvg: string;
}

export interface RoomInviteSummary {
  id: string;
  roomCode: string;
  role: RoomRole;
  expiresAt: number;
  revoked: boolean;
  usedCount: number;
}

export interface RoomState {
  roomCode: string;
  lanEnabled: boolean;
  publicOrigin?: string;
  participants: RoomParticipant[];
  invitesSummary: RoomInviteSummary[];
}

export interface CreateRoomInviteRequest {
  role?: Exclude<RoomRole, 'host'>;
  ttlMinutes?: number;
}

export interface JoinRoomRequest {
  joinToken: string;
  displayName: string;
}

export interface JoinRoomResponse {
  token: string;
  participant: RoomParticipant;
  room: RoomState;
}

// ---- Collaboration Primitives (Comments & Handoffs) ----

export type CommentTargetType = 'diff-line' | 'hook-event' | 'task' | 'message';

export interface AnchoredComment {
  id: string;
  projectId: string;
  missionId: string | null;
  taskId: string | null;
  targetType: CommentTargetType;
  targetId: string;
  lineNumber: number | null;
  filePath: string | null;
  authorId: string;
  authorName: string;
  authorRole: RoomRole | 'agent';
  body: string;
  resolved: boolean;
  createdAt: number;
}

export interface CreateCommentRequest {
  projectId: string;
  missionId?: string | null;
  taskId?: string | null;
  targetType: CommentTargetType;
  targetId: string;
  lineNumber?: number | null;
  filePath?: string | null;
  body: string;
  sendToAgent?: boolean;
}

export interface UpdateCommentRequest {
  body?: string;
  resolved?: boolean;
}

export interface HandoffRecord {
  id: string;
  projectId: string;
  missionId: string | null;
  taskId: string | null;
  fromName: string;
  fromKind: ParticipantKind;
  toName: string;
  toKind: ParticipantKind;
  summary: string;
  branchName: string | null;
  worktreePath: string | null;
  decisions: string[];
  createdAt: number;
}

export interface CreateHandoffRequest {
  projectId: string;
  missionId?: string | null;
  taskId?: string | null;
  toName: string;
  toKind: ParticipantKind;
  summary: string;
  branchName?: string | null;
  worktreePath?: string | null;
  decisions?: string[];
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
  // Multiplayer & hooks extensions (optional for backwards compatibility)
  hooks?: HookEvent[];
  hookPolicies?: HookPolicy[];
  participants?: RoomParticipant[];
  comments?: AnchoredComment[];
  handoffs?: HandoffRecord[];
  room?: RoomState;
}

/** Alias for WorkspaceSnapshot. */
export type AppSnapshot = WorkspaceSnapshot;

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
  /** Explicit opt-in: assign every proposed task to the Local Simulator (scripted demo, no AI model). */
  useSimulator?: boolean;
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
  expectedContentDigest?: string;
  expectedBaseCommit?: string;
  manualSignOff?: boolean;
  signOffNote?: string;
}

export interface SignOffVerificationRequest {
  contentDigest: string;
  note?: string;
  waivedCheckIds?: string[];
}

export interface InvalidateTaskRequest {
  reason?: string;
}

export interface RecoverSessionResponse {
  recovered: boolean;
  session: AgentSession | null;
  reason?: string;
  recoveryContext?: string | null;
}

export interface CloudSyncStatus {
  mode: 'local' | 'lan' | 'cloud';
  configured: boolean;
  connected: boolean;
  durable: boolean;
  e2eeEnabled: boolean;
  zeroCodeRetention: true;
  backgroundEnabled: boolean;
  pendingCount: number;
  failedCount: number;
  deadLetterCount?: number;
  syncedCount: number;
  droppedCount?: number;
  redactedCount: number;
  lastFlushedAt: number | null;
  lastSyncedAt: number | null;
  lastError: string | null;
  auditHeadHash: string;
}

// ---- Mission-Aware Guarded Localhost Preview ----

export type PreviewStatus = 'starting' | 'running' | 'stopped' | 'failed';

export interface PreviewCommandCandidate {
  id: string;
  label: string;
  command: string;
  args: string[];
  source: 'package-json' | 'python' | 'static-html' | 'custom';
  defaultPort?: number | null;
  kind: 'web' | 'non-web';
  description: string;
}

export interface PreviewCommandDiscovery {
  projectKind: 'web' | 'non-web' | 'unknown';
  candidates: PreviewCommandCandidate[];
  fallbackMessage: string | null;
}

export interface PreviewSession {
  id: string;
  taskId: string;
  missionId: string;
  projectId: string;
  worktreePath: string;
  branchName: string | null;
  baseCommit: string | null;
  headCommit: string | null;
  contentDigest: string | null;
  currentContentDigest?: string | null;
  stale: boolean;
  staleReason: string | null;
  status: PreviewStatus;
  command: string;
  args: string[];
  url: string | null;
  port: number | null;
  pid: number | null;
  logs: string;
  error: string | null;
  exitCode: number | null;
  startedAt: number;
  stoppedAt: number | null;
}

export interface StartPreviewRequest {
  commandId?: string;
  command?: string;
  args?: string[];
  customCommand?: string;
  port?: number;
  confirmed: true;
}

export interface PreviewFeedbackRequest {
  note: string;
  route?: string | null;
  selector?: string | null;
  triggerRepair?: boolean;
}

export interface PreviewFeedbackResponse {
  commentId: string;
  messageId: string;
  preview: PreviewSession | null;
  verificationInvalidated: boolean;
  repairTriggered: boolean;
  taskStatus: TaskStatus;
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
  | { type: 'ready'; serverTime: number; participant?: RoomParticipant; room?: RoomState }
  | { type: 'state-changed'; projectId: string | null; reason: string }
  | { type: 'session-output'; sessionId: string; chunk: string; seq: number }
  | { type: 'verification-progress'; taskId: string; checkName: string; status: CheckStatus | 'running' }
  | { type: 'hook-event'; event: HookEvent }
  | { type: 'hook-policy-updated'; policy: HookPolicy }
  | { type: 'presence-updated'; participants: RoomParticipant[] }
  | { type: 'comment-added'; comment: AnchoredComment }
  | { type: 'comment-updated'; comment: AnchoredComment }
  | { type: 'handoff-created'; handoff: HandoffRecord }
  | { type: 'room-updated'; room: RoomState }
  | { type: 'error'; message: string };

/** Alias for ServerEvent. */
export type HostEvent = ServerEvent;

// WebSocket Messages (Client -> Host)
export type ClientMessage =
  | { type: 'auth'; token: string; displayName?: string }
  | { type: 'stdin'; sessionId: string; input: string }
  | { type: 'presence-update'; activeView: string | null; activeTaskId?: string | null; status?: ParticipantStatus };

export * from './collabIde.ts';
export * from './collabIdeLive.ts';
export * from './workbench.ts';
export * from './agentsAuto.ts';
export * from './previewDesign.ts';
export * from './plugins.ts';
export * from './sshWorkspaces.ts';
export * from './missionRecord.ts';
