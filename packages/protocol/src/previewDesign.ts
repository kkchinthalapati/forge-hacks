// DTOs and types for Mission Browser, Design Feedback, Diagnostics, and Release Manifests.

export interface SafeLocalUrlResult {
  valid: boolean;
  normalizedUrl?: string;
  hostname?: string;
  port?: number;
  error?: string;
}

export interface PreviewBrowserTab {
  id: string;
  projectId: string;
  missionId: string;
  taskId: string;
  worktreePath: string;
  title: string;
  url: string;
  isActive: boolean;
  orderIndex: number;
  createdAt: number;
  updatedAt: number;
}

export interface CreateBrowserTabRequest {
  projectId: string;
  missionId: string;
  taskId: string;
  worktreePath: string;
  title?: string;
  url: string;
  activate?: boolean;
}

export interface UpdateBrowserTabRequest {
  title?: string;
  url?: string;
  isActive?: boolean;
  orderIndex?: number;
}

export type PreviewLogStream = 'stdout' | 'stderr' | 'system';

export interface RedactedLogEntry {
  seq: number;
  timestamp: number;
  stream: PreviewLogStream;
  line: string;
  redacted: boolean;
}

export interface PreviewLogsPollResponse {
  taskId: string;
  entries: RedactedLogEntry[];
  nextSeq: number;
  truncated: boolean;
  bufferSize: number;
  maxBufferSize: number;
}

export interface AppendPreviewLogRequest {
  stream?: PreviewLogStream;
  chunk: string;
}

export interface ReadinessProbeRequest {
  url: string;
  timeoutMs?: number;
}

export interface ReadinessProbeResult {
  url: string;
  reachable: boolean;
  ready: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  contentType: string | null;
  checkedAt: number;
  error: string | null;
}

export interface PreviewStalenessInfo {
  stale: boolean;
  previewDigest: string | null;
  currentDigest: string | null;
  branchName: string | null;
  commitHash: string | null;
  reason: string | null;
  checkedAt: number;
}

export interface ElementBoundingRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type AllowedScreenshotMime = 'image/png' | 'image/jpeg' | 'image/webp';

export type DesignFeedbackStatus = 'open' | 'sent-to-repair' | 'resolved' | 'superseded';

export interface DesignFeedbackAnnotation {
  id: string;
  projectId: string;
  missionId: string;
  taskId: string;
  worktreePath: string;
  route: string | null;
  selector: string;
  tagName: string | null;
  boundingRect: ElementBoundingRect | null;
  domSnippet: string | null;
  note: string;
  screenshotDataUrl: string | null;
  screenshotMime: AllowedScreenshotMime | null;
  screenshotBytes: number | null;
  screenshotConsent: boolean;
  revisionDigest: string | null;
  currentDigest: string | null;
  stale: boolean;
  branchName: string | null;
  commitHash: string | null;
  status: DesignFeedbackStatus;
  verificationInvalidated: boolean;
  repairTriggered: boolean;
  repairResultSummary: string | null;
  authorId: string | null;
  authorName: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateDesignFeedbackRequest {
  projectId: string;
  missionId: string;
  taskId: string;
  worktreePath: string;
  route?: string | null;
  selector: string;
  tagName?: string | null;
  boundingRect?: ElementBoundingRect | null;
  domSnippet?: string | null;
  note: string;
  screenshotDataUrl?: string | null;
  screenshotConsent?: boolean;
  revisionDigest?: string | null;
  currentDigest?: string | null;
  branchName?: string | null;
  commitHash?: string | null;
}

export interface UpdateDesignFeedbackRequest {
  status: DesignFeedbackStatus;
}

export interface TriggerRepairRequest {
  requestedBy?: string;
  note?: string;
}

export interface TriggerRepairResponse {
  feedback: DesignFeedbackAnnotation;
  verificationInvalidated: boolean;
  repairTriggered: boolean;
  callbackInvoked: boolean;
  message: string;
}

export interface PreviewActionRequest {
  taskId: string;
  confirmed?: boolean;
  commandId?: string;
  customCommand?: string;
  port?: number;
}

export interface PreviewActionResponse {
  ok: boolean;
  action: 'stop' | 'restart';
  taskId: string;
  callbackInvoked: boolean;
  previewStatus: string;
  message: string;
}

export type DiagnosticCheckStatus = 'ok' | 'warn' | 'fail';

export interface DiagnosticCheck {
  name: string;
  status: DiagnosticCheckStatus;
  detail: string;
  value?: string | null;
}

export interface StartupRecoveryStatus {
  recovered: boolean;
  mode: 'clean' | 'recovered' | 'degraded' | 'unknown';
  lastRecoveryAt: number | null;
  detail: string;
}

export interface DesktopDiagnosticsReport {
  checkedAt: number;
  platform: string;
  arch: string;
  nodeVersion: string;
  nodeSupported: boolean;
  gitAvailable: boolean;
  gitVersion: string | null;
  dataDir: string | null;
  dataDirWritable: boolean;
  checks: DiagnosticCheck[];
  startupRecovery: StartupRecoveryStatus;
  summary: DiagnosticCheckStatus;
}

export interface ReleaseManifestEntry {
  filename: string;
  platform: string;
  arch: string;
  format: string;
  sizeBytes: number;
  sha256: string;
  url: string;
  published: boolean;
  verifiedAt: string | null;
  status: 'verified' | 'local-only' | 'unverified' | 'missing';
  note: string;
}

export interface ReleaseManifest {
  schemaVersion: number;
  version: string;
  generatedAt: string;
  signed: boolean;
  verifyUrlsRan: boolean;
  artifacts: ReleaseManifestEntry[];
}
