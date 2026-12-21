import type {
  ApprovalRequest,
  CreateContextRequest,
  CreateMissionRequest,
  CreateProjectRequest,
  DecideApprovalRequest,
  GitDiffResult,
  GitReview,
  Mission,
  Project,
  ResolveConflictRequest,
  SendMessageRequest,
  Task,
  UpdateTaskPlanRequest,
  VerificationReport,
  VerifyConfig,
  WorkspaceSnapshot,
} from '@forge/protocol';

/** Body accepted by POST /api/missions/:id/tasks (host addManualTask). */
export type AddTaskRequest = { title: string } & Omit<UpdateTaskPlanRequest, 'title'>;

const TOKEN_KEY = 'forge_hacks_token';

export function captureTokenFromHash(): string | null {
  const hash = window.location.hash;
  if (hash && hash.includes('token=')) {
    const params = new URLSearchParams(hash.slice(1));
    const token = params.get('token');
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      return token;
    }
  }
  return localStorage.getItem(TOKEN_KEY);
}

export function setStoredToken(token: string): void {
  localStorage.setItem(TOKEN_KEY, token.trim());
}

export function clearStoredToken(): void {
  localStorage.removeItem(TOKEN_KEY);
}

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = getStoredToken();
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

export const api = {
  snapshot: (projectId?: string | null) =>
    req<WorkspaceSnapshot>('GET', `/api/snapshot${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  addProject: (body: CreateProjectRequest) => req<Project>('POST', '/api/projects', body),
  updateVerifyConfig: (projectId: string, body: Partial<VerifyConfig>) =>
    req('PATCH', `/api/projects/${projectId}/verify-config`, body),
  createMission: (body: CreateMissionRequest) => req<{ mission: Mission; tasks: Task[] }>('POST', '/api/missions', body),
  approveMission: (missionId: string, note?: string) => req('POST', `/api/missions/${missionId}/approve`, { note }),
  addTask: (missionId: string, body: AddTaskRequest) => req<Task>('POST', `/api/missions/${missionId}/tasks`, body),
  updateTask: (taskId: string, body: UpdateTaskPlanRequest) => req<Task>('PATCH', `/api/tasks/${taskId}`, body),
  verifyTask: (taskId: string) => req<VerificationReport>('POST', `/api/tasks/${taskId}/verify`),
  stopTask: (taskId: string) => req('POST', `/api/tasks/${taskId}/stop`),
  retryTask: (taskId: string) => req('POST', `/api/tasks/${taskId}/retry`),
  reviewTask: (taskId: string) => req<GitReview>('GET', `/api/tasks/${taskId}/review`),
  diffTaskFile: (taskId: string, filePath: string) =>
    req<GitDiffResult>('GET', `/api/tasks/${taskId}/diff?path=${encodeURIComponent(filePath)}`),
  mergeTask: (taskId: string, commitMessage?: string) =>
    req<{ task: unknown; commitHash: string }>('POST', `/api/tasks/${taskId}/merge`, { confirm: true, commitMessage }),
  scanConflicts: (projectId: string) => req('POST', '/api/conflicts/scan', { projectId }),
  resolveConflict: (conflictId: string, body: ResolveConflictRequest) =>
    req('POST', `/api/conflicts/${conflictId}/resolve`, body),
  decideApproval: (approvalId: string, body: DecideApprovalRequest) =>
    req<ApprovalRequest>('POST', `/api/approvals/${approvalId}/decide`, body),
  sendMessage: (body: SendMessageRequest) => req('POST', '/api/messages', body),
  addContext: (body: CreateContextRequest) => req('POST', '/api/context', body),
  deleteContext: (id: string) => req('DELETE', `/api/context/${id}`),
  stopSession: (sessionId: string) => req('POST', `/api/sessions/${sessionId}/stop`),
};
