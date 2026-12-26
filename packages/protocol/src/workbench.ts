// Shared DTOs and API contracts for the FORGE Developer Workbench (Workstream 2).
// Runtime-free: both host (Node 24) and client (Vite/React) import types only.

export type WorkbenchRole = 'host' | 'editor' | 'viewer';

/* ---------- Editor & Files ---------- */

export interface WorkbenchFileEntry {
  path: string;
  name: string;
  kind: 'file' | 'dir';
  size: number;
  inOwnedScope: boolean;
  readonly: boolean;
  extension: string;
  modified?: boolean;
}

export interface WorkbenchFileTreeResponse {
  projectId: string;
  rootPath: string;
  worktreePath: string | null;
  entries: WorkbenchFileEntry[];
  truncated: boolean;
  totalEntries: number;
  ignoredDirs: string[];
}

export interface WorkbenchQuickOpenItem {
  path: string;
  name: string;
  size: number;
  score: number;
  inOwnedScope: boolean;
  readonly: boolean;
  extension: string;
}

export interface WorkbenchQuickOpenResponse {
  query: string;
  items: WorkbenchQuickOpenItem[];
  totalMatches: number;
}

export interface WorkbenchFileReadResponse {
  path: string;
  name: string;
  content: string;
  digest: string;
  size: number;
  lineCount: number;
  language: string;
  mimeType: string;
  encoding: 'utf8' | 'base64';
  binary: boolean;
  truncated: boolean;
  inOwnedScope: boolean;
  readonly: boolean;
  readOnlyReason: string | null;
  revision: string | null;
  mtimeMs: number;
}

export interface WorkbenchFileWriteRequest {
  projectId?: string;
  worktreePath?: string | null;
  path: string;
  content: string;
  expectedDigest?: string | null;
  ownedPaths?: string[];
  createDirs?: boolean;
}

export interface WorkbenchFileWriteResponse {
  path: string;
  digest: string;
  size: number;
  lineCount: number;
  savedAt: number;
  mtimeMs: number;
}

export interface WorkbenchFileConflictPayload {
  code: 'FILE_CONFLICT';
  error: string;
  path: string;
  expectedDigest: string;
  currentDigest: string;
  currentContentPreview: string;
  currentSize: number;
  currentMtimeMs: number;
}

export type WorkbenchPreviewKind = 'markdown' | 'image' | 'json' | 'csv' | 'html' | 'text' | 'binary';

export interface WorkbenchPreviewResponse {
  path: string;
  kind: WorkbenchPreviewKind;
  language: string;
  mimeType: string;
  digest: string;
  revision: string | null;
  size: number;
  truncated: boolean;
  content: string;
  dataUrl?: string;
  jsonValue?: unknown;
  jsonError?: string | null;
  csvHeaders?: string[];
  csvRows?: string[][];
  readOnlyReason?: string | null;
}

/* ---------- Interactive Terminal ---------- */

export type TerminalOrigin = 'human' | 'agent';
export type TerminalMode = 'pty' | 'shell-pipe';
export type TerminalStatus = 'running' | 'exited' | 'killed' | 'error';

export interface TerminalSessionDTO {
  id: string;
  projectId: string;
  worktreePath: string | null;
  title: string;
  cwd: string;
  shell: string;
  origin: TerminalOrigin;
  mode: TerminalMode;
  status: TerminalStatus;
  pid: number | null;
  cols: number;
  rows: number;
  createdAt: number;
  endedAt: number | null;
  exitCode: number | null;
  signal: string | null;
  createdBy: string;
  lastSeq: number;
  redacted: boolean;
}

export interface TerminalChunkDTO {
  seq: number;
  stream: 'stdout' | 'stderr' | 'system';
  data: string;
  ts: number;
}

export interface CreateTerminalRequest {
  projectId: string;
  worktreePath?: string | null;
  cwd?: string | null;
  title?: string;
  origin?: TerminalOrigin;
  cols?: number;
  rows?: number;
  shellAccessConsent: boolean;
  env?: Record<string, string>;
}

export interface TerminalInputRequest {
  data: string;
}

export interface TerminalResizeRequest {
  cols: number;
  rows: number;
}

export interface TerminalOutputResponse {
  sessionId: string;
  status: TerminalStatus;
  exitCode: number | null;
  signal: string | null;
  mode: TerminalMode;
  origin: TerminalOrigin;
  lastSeq: number;
  truncated: boolean;
  chunks: TerminalChunkDTO[];
}

/* ---------- Workspace Layout Persistence ---------- */

export type WorkbenchPaneId = 'editor' | 'terminal' | 'preview' | 'review' | 'agent';

export interface WorkbenchLayoutConfig {
  projectId: string;
  splitRatio: number;
  bottomRatio: number;
  sidebarWidth: number;
  activePane: WorkbenchPaneId;
  panes: Record<WorkbenchPaneId, boolean>;
  openTabs: string[];
  activeTab: string | null;
  updatedAt: number;
  updatedBy: string | null;
}

export interface UpdateWorkbenchLayoutRequest {
  projectId: string;
  splitRatio?: number;
  bottomRatio?: number;
  sidebarWidth?: number;
  activePane?: WorkbenchPaneId;
  panes?: Partial<Record<WorkbenchPaneId, boolean>>;
  openTabs?: string[];
  activeTab?: string | null;
}

/* ---------- Git Workflows & PR Integration ---------- */

export interface GhAvailability {
  installed: boolean;
  authenticated: boolean;
  version: string | null;
  account: string | null;
  reason: string | null;
}

export interface GitBranchInfo {
  name: string;
  shortName: string;
  isCurrent: boolean;
  isRemote: boolean;
  commit: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  subject: string;
}

export interface GitBranchesResponse {
  rootPath: string;
  currentBranch: string | null;
  baseRef: string | null;
  branches: GitBranchInfo[];
  remotes: string[];
}

export interface GitWorktreeInfo {
  name: string;
  path: string;
  branch: string | null;
  commit: string | null;
  isMain: boolean;
  isBare: boolean;
  isDetached: boolean;
  dirty: boolean;
  prunable: boolean;
}

export interface GitWorktreeCreateRequest {
  projectId: string;
  name: string;
  branch: string;
  baseRef?: string;
}

export interface GitWorktreeCleanupRequest {
  projectId: string;
  name: string;
  deleteBranch?: boolean;
  confirmed: boolean;
}

export interface GitCompareCommit {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  date: string;
}

export interface GitCompareResponse {
  baseRef: string;
  targetRef: string;
  remote: string | null;
  hasRemote: boolean;
  ahead: number;
  behind: number;
  commits: GitCompareCommit[];
  error: string | null;
}

export interface GitConflictFileDTO {
  path: string;
  status: string;
  markersCount: number;
}

export interface GitConflictsResponse {
  merging: boolean;
  rebasing: boolean;
  files: GitConflictFileDTO[];
}

export interface GitWorkflowStatusResponse {
  rootPath: string;
  branch: string | null;
  baseRef: string | null;
  detached: boolean;
  clean: boolean;
  staged: string[];
  unstaged: string[];
  untracked: string[];
  conflicts: string[];
  merging: boolean;
  rebasing: boolean;
  ahead: number;
  behind: number;
  upstream: string | null;
  remotes: string[];
  gh: GhAvailability;
}

export interface GitStageRequest {
  projectId: string;
  worktreePath?: string | null;
  paths?: string[];
  all?: boolean;
  unstage?: boolean;
}

export interface GitCommitRequest {
  projectId: string;
  worktreePath?: string | null;
  message: string;
  stageAll?: boolean;
  confirmed: boolean;
  authorName?: string;
  authorEmail?: string;
}

export interface GitPushRequest {
  projectId: string;
  worktreePath?: string | null;
  remote?: string;
  branch?: string;
  setUpstream?: boolean;
  force?: boolean;
  confirmed: boolean;
}

export interface GitFetchRequest {
  projectId: string;
  worktreePath?: string | null;
  remote?: string;
  prune?: boolean;
}

export interface GitBaseRefRequest {
  projectId: string;
  baseRef: string;
}

export interface GitAbortMergeRequest {
  projectId: string;
  worktreePath?: string | null;
  confirmed: boolean;
}

export interface GitCreatePrRequest {
  projectId: string;
  worktreePath?: string | null;
  title: string;
  body?: string;
  base?: string;
  head?: string;
  draft?: boolean;
  confirmed: boolean;
}

export interface GitPrCheckDTO {
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
}

export interface GitPrCommentDTO {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  path: string | null;
  line: number | null;
}

export interface GitPrStatusDTO {
  number: number;
  title: string;
  state: string;
  url: string;
  baseRefName: string;
  headRefName: string;
  isDraft: boolean;
  mergeable: string | null;
  reviewDecision: string | null;
  checks: GitPrCheckDTO[];
  comments: GitPrCommentDTO[];
}

export interface GitPrResponse {
  available: boolean;
  gh: GhAvailability;
  pr: GitPrStatusDTO | null;
  reason: string | null;
}
