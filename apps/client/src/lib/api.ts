import type {
  AnchoredComment,
  ApprovalRequest,
  CommentTargetType,
  CreateCommentRequest,
  CreateContextRequest,
  CreateHandoffRequest,
  CreateMissionRequest,
  CreateProjectRequest,
  DecideApprovalRequest,
  GitDiffResult,
  GitReview,
  HandoffRecord,
  HookDecision,
  HookDecisionRequest,
  HookDecisionResponse,
  HookEvent,
  HookEventType,
  HookPolicy,
  InvalidateTaskRequest,
  JoinRoomResponse,
  MergeTaskRequest,
  Mission,
  MissionRecord,
  ParticipantStatus,
  PlanPreview,
  PreviewCommandDiscovery,
  PreviewFeedbackRequest,
  PreviewFeedbackResponse,
  PreviewSession,
  Project,
  ProviderConfigView,
  ProviderInfo,
  ProviderTestResult,
  RecoverSessionResponse,
  RepoProfile,
  ResolveConflictRequest,
  RoomInvite,
  RoomParticipant,
  RoomRole,
  RoomState,
  ScopedFileContent,
  ScopedFileEntry,
  SendMessageRequest,
  SignOffVerificationRequest,
  StartPreviewRequest,
  Task,
  UpdateCommentRequest,
  UpdateProviderConfigRequest,
  UpdateTaskPlanRequest,
  VerificationReport,
  VerifyConfig,
  WorkspaceSnapshot,
} from '@forge/protocol';

/** Body accepted by POST /api/missions/:id/tasks (host addManualTask). */
export type AddTaskRequest = { title: string } & Omit<UpdateTaskPlanRequest, 'title'>;

const OWNER_TOKEN_KEY = 'forge_hacks_token';
const GUEST_TOKEN_KEY = 'forge_guest_token';
const GUEST_NAME_KEY = 'forge_guest_name';
const GUEST_ROLE_KEY = 'forge_guest_role';

export function isJoinRoute(): boolean {
  return window.location.pathname === '/join' || window.location.pathname === '/join/';
}

export function captureTokenFromHash(): string | null {
  const hash = window.location.hash;
  if (hash && hash.includes('token=')) {
    const params = new URLSearchParams(hash.slice(1));
    const token = params.get('token');
    if (token) {
      localStorage.setItem(OWNER_TOKEN_KEY, token);
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      return token;
    }
  }
  return localStorage.getItem(OWNER_TOKEN_KEY);
}

export function setStoredToken(token: string): void {
  localStorage.setItem(OWNER_TOKEN_KEY, token.trim());
}

export function clearStoredToken(): void {
  localStorage.removeItem(OWNER_TOKEN_KEY);
}

export function getStoredToken(): string | null {
  return localStorage.getItem(OWNER_TOKEN_KEY);
}

/* ---- Guest session storage (separate from host owner token) ---- */

export interface GuestSession {
  token: string;
  displayName: string;
  role: RoomRole;
}

export function getGuestSession(): GuestSession | null {
  const token = sessionStorage.getItem(GUEST_TOKEN_KEY);
  const displayName = sessionStorage.getItem(GUEST_NAME_KEY);
  const role = (sessionStorage.getItem(GUEST_ROLE_KEY) as RoomRole | null) ?? 'editor';
  if (!token || !displayName) return null;
  return { token, displayName, role };
}

export function setGuestSession(session: GuestSession): void {
  sessionStorage.setItem(GUEST_TOKEN_KEY, session.token.trim());
  sessionStorage.setItem(GUEST_NAME_KEY, session.displayName.trim());
  sessionStorage.setItem(GUEST_ROLE_KEY, session.role);
}

export function clearGuestSession(): void {
  sessionStorage.removeItem(GUEST_TOKEN_KEY);
  sessionStorage.removeItem(GUEST_NAME_KEY);
  sessionStorage.removeItem(GUEST_ROLE_KEY);
}

/** Resolve the active auth token: guest session on /join or when no owner token is stored. */
export function getActiveAuth(): { token: string | null; isGuest: boolean; displayName: string | null; role: RoomRole | null } {
  const owner = getStoredToken();
  const guest = getGuestSession();
  if (isJoinRoute() && guest) {
    return { token: guest.token, isGuest: true, displayName: guest.displayName, role: guest.role };
  }
  if (owner) {
    return { token: owner, isGuest: false, displayName: null, role: 'host' };
  }
  if (guest) {
    return { token: guest.token, isGuest: true, displayName: guest.displayName, role: guest.role };
  }
  return { token: null, isGuest: false, displayName: null, role: null };
}

/** Render a raw SVG string safely as a data URL for <img> tags (never dangerouslySetInnerHTML). */
export function svgToDataUrl(svg: string): string {
  const trimmed = svg.trim();
  if (!trimmed.startsWith('<svg')) return '';
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(trimmed)}`;
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function req<T>(method: string, path: string, body?: unknown, options?: { authToken?: string | null; skipAuth?: boolean }): Promise<T> {
  const token = options?.skipAuth ? null : options?.authToken !== undefined ? options.authToken : getActiveAuth().token;
  const res = await fetch(path, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = (data as { error?: string } | null)?.error ?? `Request failed (${res.status})`;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

function queryString(params: Record<string, string | number | null | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export interface ClaudeHookConfigResponse {
  projectId?: string | null;
  settings?: Record<string, unknown>;
  snippet?: string;
  config?: Record<string, unknown>;
  hookUrl?: string;
}

export interface AuditVerifyResponse {
  valid: boolean;
  total: number;
  headHash: string;
  algorithm: 'SHA-256';
  brokenAtSeq?: number;
  reason?: string;
}

export interface CloudBrainStatusResponse {
  mode: 'local' | 'lan' | 'cloud';
  configured: boolean;
  connected: boolean;
  e2eeEnabled: boolean;
  zeroCodeRetention: boolean;
  queuedCount: number;
  syncedCount: number;
  redactedCount: number;
  auditHeadHash: string;
  lastSyncedAt: number | null;
  lastError?: string;
}

/* ---- Signup & onboarding (contract: docs/ONBOARDING.md) ---- */

export type OnboardingStep = 'account' | 'preferences' | 'connect-project' | 'first-mission';
export type OnboardingRole = 'solo-builder' | 'team-lead' | 'reviewer' | 'evaluator';

export interface OnboardingAccount {
  id: string;
  name: string;
  email: string;
  createdAt: number;
}

export type ExperienceLevel = 'new' | 'intermediate' | 'advanced';
export type OnboardingGoal = 'ship-faster'|'review-quality'|'learn'|'team-coordination'|'automate'|'evaluate';
export interface OnboardingPreferences {
  role: OnboardingRole | null;
  providers: string[];
  experience: ExperienceLevel | null;
  goals: OnboardingGoal[];
  stack: string[];
  autonomy: 'ask-first'|'balanced'|'fast';
  reviewStrictness: 'light'|'standard'|'strict';
  verbosity: 'brief'|'balanced'|'detailed';
  density: 'comfortable'|'compact';
  reduceMotion: boolean;
  notifications: 'all'|'needs-you'|'off';
  privacy: { shareUsageStats: boolean; agentMemory: boolean };
}

export interface OnboardingState {
  completedSteps: OnboardingStep[];
  skippedSteps: OnboardingStep[];
  preferences: OnboardingPreferences;
  completedAt: number | null;
  nextStep: OnboardingStep | null;
}

export interface OnboardingStatus {
  needsSignup: boolean;
  account: OnboardingAccount | null;
  onboarding: OnboardingState;
}

export interface SignupRequest {
  name: string;
  email: string;
  password: string;
  confirmPassword: string;
}

export const api = {
  // Signup & onboarding
  onboardingStatus: () => req<OnboardingStatus>('GET', '/api/onboarding/status'),
  signup: (body: SignupRequest) => req<OnboardingStatus>('POST', '/api/onboarding/signup', body),
  login: (body: { email: string; password: string }) =>
    req<{ token: string; account: OnboardingAccount; onboarding: OnboardingState }>('POST', '/api/onboarding/login', body, { skipAuth: true }),
  updateOnboarding: (body: { completeStep?: OnboardingStep; skipStep?: OnboardingStep; preferences?: Partial<OnboardingPreferences> }) =>
    req<OnboardingStatus>('PATCH', '/api/onboarding', body),

  // Core workspace
  snapshot: (projectId?: string | null) =>
    req<WorkspaceSnapshot>('GET', `/api/snapshot${queryString({ projectId })}`),
  addProject: (body: CreateProjectRequest) => req<Project>('POST', '/api/projects', body),
  updateVerifyConfig: (projectId: string, body: Partial<VerifyConfig>) =>
    req('PATCH', `/api/projects/${projectId}/verify-config`, body),
  createMission: (body: CreateMissionRequest) => req<{ mission: Mission; tasks: Task[] }>('POST', '/api/missions', body),
  approveMission: (missionId: string, note?: string) => req('POST', `/api/missions/${missionId}/approve`, { note }),
  addTask: (missionId: string, body: AddTaskRequest) => req<Task>('POST', `/api/missions/${missionId}/tasks`, body),
  updateTask: (taskId: string, body: UpdateTaskPlanRequest) => req<Task>('PATCH', `/api/tasks/${taskId}`, body),
  verifyTask: (taskId: string) => req<VerificationReport>('POST', `/api/tasks/${taskId}/verify`),
  signOffVerification: (taskId: string, body: SignOffVerificationRequest) =>
    req<VerificationReport>('POST', `/api/tasks/${taskId}/verify/sign-off`, body),
  invalidateTask: (taskId: string, body?: InvalidateTaskRequest) =>
    req<{ task: Task; verification: VerificationReport | null }>('POST', `/api/tasks/${taskId}/invalidate`, body ?? {}),
  planPreview: (missionId: string) => req<PlanPreview>('GET', `/api/missions/${missionId}/plan-preview`),
  repoProfile: (projectId: string) => req<RepoProfile>('GET', `/api/projects/${projectId}/repo-profile`),
  listTaskFiles: (taskId: string) => req<ScopedFileEntry[]>('GET', `/api/tasks/${taskId}/files`),
  listProjectFiles: (projectId: string) => req<ScopedFileEntry[]>('GET', `/api/projects/${projectId}/files`),
  readTaskFile: (taskId: string, filePath: string) =>
    req<ScopedFileContent>('GET', `/api/tasks/${taskId}/file${queryString({ path: filePath })}`),
  stopTask: (taskId: string) => req('POST', `/api/tasks/${taskId}/stop`),
  retryTask: (taskId: string) => req('POST', `/api/tasks/${taskId}/retry`),
  reviewTask: (taskId: string) => req<GitReview>('GET', `/api/tasks/${taskId}/review`),
  diffTaskFile: (taskId: string, filePath: string) =>
    req<GitDiffResult>('GET', `/api/tasks/${taskId}/diff${queryString({ path: filePath })}`),
  mergeTask: (taskId: string, options?: string | Partial<Omit<MergeTaskRequest, 'confirm'>>) => {
    const body: MergeTaskRequest =
      typeof options === 'string'
        ? { confirm: true, commitMessage: options }
        : { confirm: true, ...(options ?? {}) };
    return req<{ task: unknown; commitHash: string }>('POST', `/api/tasks/${taskId}/merge`, body);
  },
  scanConflicts: (projectId: string) => req('POST', '/api/conflicts/scan', { projectId }),
  resolveConflict: (conflictId: string, body: ResolveConflictRequest) =>
    req('POST', `/api/conflicts/${conflictId}/resolve`, body),
  decideApproval: (approvalId: string, body: DecideApprovalRequest) =>
    req<ApprovalRequest>('POST', `/api/approvals/${approvalId}/decide`, body),
  sendMessage: (body: SendMessageRequest) => req('POST', '/api/messages', body),
  addContext: (body: CreateContextRequest) => req('POST', '/api/context', body),
  deleteContext: (id: string) => req('DELETE', `/api/context/${id}`),
  stopSession: (sessionId: string) => req('POST', `/api/sessions/${sessionId}/stop`),
  recoverSession: (sessionId: string) => req<RecoverSessionResponse>('POST', `/api/sessions/${sessionId}/recover`),

  // Local App Preview (guarded loopback-only)
  previewCommands: (taskId: string) => req<PreviewCommandDiscovery>('GET', `/api/tasks/${taskId}/preview/commands`),
  getPreview: (taskId: string) => req<PreviewSession | null>('GET', `/api/tasks/${taskId}/preview`),
  listPreviews: () => req<PreviewSession[]>('GET', '/api/previews'),
  startPreview: (taskId: string, body: StartPreviewRequest) =>
    req<PreviewSession>('POST', `/api/tasks/${taskId}/preview/start`, body),
  stopPreview: (taskId: string) => req<PreviewSession | null>('POST', `/api/tasks/${taskId}/preview/stop`),
  restartPreview: (taskId: string) => req<PreviewSession>('POST', `/api/tasks/${taskId}/preview/restart`),
  submitPreviewFeedback: (taskId: string, body: PreviewFeedbackRequest) =>
    req<PreviewFeedbackResponse>('POST', `/api/tasks/${taskId}/preview/feedback`, body),

  // Hooks & Guardrails
  postHookEvent: (eventType: HookEventType, body: HookDecisionRequest) =>
    req<HookDecisionResponse>('POST', `/api/hooks/${encodeURIComponent(eventType)}`, body),
  listHookEvents: (params?: { projectId?: string | null; eventType?: HookEventType; taskId?: string; limit?: number }) =>
    req<HookEvent[]>('GET', `/api/hooks/events${queryString(params ?? {})}`),
  listHookPolicies: (projectId?: string | null) =>
    req<HookPolicy[]>('GET', `/api/hooks/policies${queryString({ projectId })}`),
  updateHookPolicy: (ruleKey: string, body: { enabled?: boolean; action?: HookDecision; projectId?: string | null }) =>
    req<HookPolicy>('PATCH', `/api/hooks/policies/${encodeURIComponent(ruleKey)}`, body),
  getClaudeHookConfig: (projectId?: string | null) =>
    req<ClaudeHookConfigResponse>('GET', `/api/hooks/claude-config${queryString({ projectId })}`),
  verifyAuditChain: (projectId?: string | null) =>
    req<AuditVerifyResponse>('GET', `/api/hooks/audit/verify${queryString({ projectId })}`),
  getCloudStatus: () => req<CloudBrainStatusResponse>('GET', '/api/cloud/status'),
  flushCloud: () => req<{ flushed: number; remaining: number; skipped: boolean; error?: string }>('POST', '/api/cloud/flush'),

  getMissionRecord: (id: string) => req<MissionRecord>('GET', `/api/missions/${encodeURIComponent(id)}/record`),

  // Multiplayer Room & Presence
  getRoom: () => req<RoomState>('GET', '/api/room'),
  createInvite: (body: { role: 'editor' | 'viewer'; ttlMinutes?: number }) =>
    req<RoomInvite>('POST', '/api/room/invite', body),
  revokeInvite: (tokenId: string) => req<{ ok?: boolean }>('POST', '/api/room/revoke', { tokenId }),
  joinRoom: (body: { roomCode?: string; joinToken?: string; displayName: string }) =>
    req<JoinRoomResponse>('POST', '/api/room/join', body, { skipAuth: true }),
  listParticipants: () => req<RoomParticipant[]>('GET', '/api/room/participants'),
  kickParticipant: (id: string) => req<{ ok?: boolean }>('POST', `/api/room/participants/${encodeURIComponent(id)}/kick`),
  updatePresence: (body: { activeView?: string | null; activeTaskId?: string | null; status?: ParticipantStatus }) =>
    req<RoomParticipant>('PATCH', '/api/room/presence', body),

  // Anchored Comments
  listComments: (params?: { projectId?: string | null; targetType?: CommentTargetType; targetId?: string; taskId?: string }) =>
    req<AnchoredComment[]>('GET', `/api/comments${queryString(params ?? {})}`),
  createComment: (body: CreateCommentRequest) => req<AnchoredComment>('POST', '/api/comments', body),
  updateComment: (id: string, body: UpdateCommentRequest) =>
    req<AnchoredComment>('PATCH', `/api/comments/${encodeURIComponent(id)}`, body),

  // Handoffs ("Pass the Baton")
  listHandoffs: (params?: { projectId?: string | null; taskId?: string }) =>
    req<HandoffRecord[]>('GET', `/api/handoffs${queryString(params ?? {})}`),
  createHandoff: (body: CreateHandoffRequest) => req<HandoffRecord>('POST', '/api/handoffs', body),

  // Providers, Encrypted Configs & Connectivity Tests
  listProviderConfigs: () => req<{ configs: ProviderConfigView[] }>('GET', '/api/providers/configs'),
  saveProviderConfig: (providerId: string, body: UpdateProviderConfigRequest) =>
    req<{ config: ProviderConfigView }>('PUT', `/api/providers/${encodeURIComponent(providerId)}/config`, body),
  deleteProviderConfig: (providerId: string) =>
    req<{ deleted: boolean }>('DELETE', `/api/providers/${encodeURIComponent(providerId)}/config`),
  testProvider: (providerId: string) =>
    req<ProviderTestResult>('POST', `/api/providers/${encodeURIComponent(providerId)}/test`, {}),
  refreshProviders: () => req<{ providers: ProviderInfo[] }>('POST', '/api/providers/refresh', {}),
};
