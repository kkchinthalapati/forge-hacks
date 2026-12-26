// DTOs and types for Remote SSH Workspaces (Wave 2B).

export type SshAuthMode = 'ssh-agent' | 'key-ref';

export type SshHostKeyPolicy = 'strict-pin' | 'known-hosts';

export type SshConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'degraded'
  | 'host-key-error'
  | 'auth-failed';

export type SshErrorCode =
  | 'host-key-mismatch'
  | 'auth-failed'
  | 'ssh-missing'
  | 'unreachable'
  | 'timeout'
  | 'permission-denied'
  | 'cancelled'
  | 'validation-error';

export interface SshWorkspacePermissions {
  allowRead: boolean;
  allowWrite: boolean;
  allowExec: boolean;
  allowedRemotePaths: string[];
}

export interface SshWorkspaceProfile {
  id: string;
  projectId: string | null;
  name: string;
  host: string;
  port: number;
  username: string;
  remoteRepoPath: string;
  authMode: SshAuthMode;
  /** Reference ONLY (e.g. "env:MY_SSH_KEY" or "~/.ssh/id_ed25519"). Never raw key material. */
  keyEnvOrPathRef: string | null;
  hostKeyPolicy: SshHostKeyPolicy;
  /** Expected OpenSSH SHA-256 fingerprint (e.g. "SHA256:..."). */
  hostKeyFingerprint: string | null;
  hostKeyVerifiedAt: number | null;
  permissions: SshWorkspacePermissions;
  connectionState: SshConnectionState;
  reconnectAttempts: number;
  backoffMs: number;
  nextRetryAt: number | null;
  lastConnectedAt: number | null;
  lastCheckedAt: number | null;
  lastError: string | null;
  lastErrorCode: SshErrorCode | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateSshProfileRequest {
  projectId?: string | null;
  name: string;
  host: string;
  port?: number;
  username: string;
  remoteRepoPath: string;
  authMode?: SshAuthMode;
  keyEnvOrPathRef?: string | null;
  hostKeyPolicy?: SshHostKeyPolicy;
  hostKeyFingerprint?: string | null;
  permissions?: Partial<SshWorkspacePermissions>;
}

export interface UpdateSshProfileRequest {
  name?: string;
  host?: string;
  port?: number;
  username?: string;
  remoteRepoPath?: string;
  authMode?: SshAuthMode;
  keyEnvOrPathRef?: string | null;
  hostKeyPolicy?: SshHostKeyPolicy;
  hostKeyFingerprint?: string | null;
  permissions?: Partial<SshWorkspacePermissions>;
}

export interface PinHostKeyRequest {
  fingerprint: string;
}

export interface SshConnectRequest {
  /** Optional observed fingerprint (used by host probing or tests). */
  observedFingerprint?: string;
  timeoutMs?: number;
}

export interface SshConnectResult {
  profile: SshWorkspaceProfile;
  connected: boolean;
  argv: string[];
  message: string;
  errorCode: SshErrorCode | null;
}

export interface SshExecRequest {
  command: string;
  cwd?: string;
  confirmed: true;
  timeoutMs?: number;
  observedFingerprint?: string;
}

export interface SshExecRecord {
  id: string;
  profileId: string;
  command: string;
  cwd: string;
  status: 'running' | 'completed' | 'failed' | 'timed-out' | 'cancelled';
  exitCode: number | null;
  stdout: string;
  stderr: string;
  redacted: boolean;
  truncated: boolean;
  durationMs: number | null;
  executedBy: string | null;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface SshAuditEntry {
  id: string;
  profileId: string | null;
  actor: string;
  action: string;
  detail: string;
  createdAt: number;
}

export interface SshBinaryStatus {
  available: boolean;
  version: string | null;
  checkedAt: number;
  detail: string;
}
