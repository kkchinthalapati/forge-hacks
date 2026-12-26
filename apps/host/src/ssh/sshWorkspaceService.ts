import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CreateSshProfileRequest,
  SshAuditEntry,
  SshAuthMode,
  SshBinaryStatus,
  SshConnectionState,
  SshConnectResult,
  SshErrorCode,
  SshExecRecord,
  SshExecRequest,
  SshHostKeyPolicy,
  SshWorkspacePermissions,
  SshWorkspaceProfile,
  UpdateSshProfileRequest,
} from '../../../../packages/protocol/src/sshWorkspaces.ts';
import { redactText } from '../runtime/redact.ts';

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;
const USERNAME_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
const FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}=?$/;
const ENV_KEY_REF_RE = /^env:[A-Za-z_][A-Za-z0-9_]*$/;
const SHELL_META_RE = /[;&|`$()<>\\'"]|\r|\n|\0/;
const RAW_KEY_MATERIAL_RE = /-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----|PRIVATE KEY BLOCK|\b(?:ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp256)\s+[A-Za-z0-9+/=]{40,}|\b(?:password|passphrase)\s*[:=]/i;
const HOST_KEY_MISMATCH_OUTPUT_RE = /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|No ED25519 host key is known|No matching host key|fingerprints do not match/i;
const AUTH_FAILED_OUTPUT_RE = /Permission denied \(|publickey|Authentication failed/i;
const EXTRACT_SHA256_RE = /SHA256:[A-Za-z0-9+/]{43}=?/;

const DEFAULT_MAX_OUTPUT_CHARS = 32_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const MAX_EXEC_TIMEOUT_MS = 120_000;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;

export class SshWorkspaceError extends Error {
  readonly statusCode: number;
  readonly code: SshErrorCode;

  constructor(statusCode: number, message: string, code: SshErrorCode = 'validation-error') {
    super(message);
    this.name = 'SshWorkspaceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface SshExecRunnerInput {
  file: string;
  args: string[];
  timeoutMs: number;
  signal: AbortSignal;
  onCancel?: (kill: () => void) => void;
}

export interface SshExecRunnerResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  error?: string | null;
}

export type SshExecRunner = (input: SshExecRunnerInput) => Promise<SshExecRunnerResult>;

export function validateSshHost(raw: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new SshWorkspaceError(400, 'SSH host is required.');
  }
  const host = raw.trim();
  if (host.startsWith('-')) {
    throw new SshWorkspaceError(400, 'SSH host must not start with "-".');
  }
  if (SHELL_META_RE.test(host) || /\s/.test(host) || host.includes('@') || host.includes('/')) {
    throw new SshWorkspaceError(400, 'SSH host contains invalid characters.');
  }
  if (!HOST_RE.test(host)) {
    throw new SshWorkspaceError(400, 'SSH host must be a valid hostname or IP address.');
  }
  if (host.includes('..')) {
    throw new SshWorkspaceError(400, 'SSH host must not contain consecutive dots.');
  }
  return host;
}

export function validateSshUsername(raw: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new SshWorkspaceError(400, 'SSH username is required.');
  }
  const username = raw.trim();
  if (username.startsWith('-')) {
    throw new SshWorkspaceError(400, 'SSH username must not start with "-".');
  }
  if (!USERNAME_RE.test(username)) {
    throw new SshWorkspaceError(400, 'SSH username contains invalid characters.');
  }
  return username;
}

export function validateSshPort(raw: unknown): number {
  const port = raw === undefined || raw === null ? 22 : Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SshWorkspaceError(400, 'SSH port must be an integer between 1 and 65535.');
  }
  return port;
}

export function validateRemotePath(raw: string, label = 'remoteRepoPath'): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new SshWorkspaceError(400, `${label} is required.`);
  }
  const trimmed = raw.trim();
  if (/[\0\r\n]/.test(trimmed)) {
    throw new SshWorkspaceError(400, `${label} contains control characters.`);
  }
  if (!trimmed.startsWith('/')) {
    throw new SshWorkspaceError(400, `${label} must be an absolute POSIX path starting with "/".`);
  }
  if (trimmed.split('/').some((seg) => seg === '..')) {
    throw new SshWorkspaceError(400, `${label} must not contain ".." traversal segments.`);
  }
  const normalized = path.posix.normalize(trimmed);
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

export function validateKeyEnvOrPathRef(authMode: SshAuthMode, raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw.trim() === '') {
    if (authMode === 'key-ref') {
      throw new SshWorkspaceError(400, 'keyEnvOrPathRef is required when authMode is "key-ref".');
    }
    return null;
  }
  const trimmed = raw.trim();
  if (RAW_KEY_MATERIAL_RE.test(trimmed) || /[\r\n\0]/.test(trimmed)) {
    throw new SshWorkspaceError(
      400,
      'Raw private keys, passphrases, and passwords are forbidden. Provide only an env reference (e.g. env:SSH_KEY_PATH) or key file path.',
    );
  }
  if (trimmed.startsWith('-')) {
    throw new SshWorkspaceError(400, 'keyEnvOrPathRef must not start with "-".');
  }
  if (ENV_KEY_REF_RE.test(trimmed)) {
    return trimmed;
  }
  // Allow reasonable path reference strings (POSIX or Windows drive path or ~/...)
  if (trimmed.length > 512) {
    throw new SshWorkspaceError(400, 'keyEnvOrPathRef is too long (max 512 characters).');
  }
  return trimmed;
}

export function validateFingerprint(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw.trim() === '') {
    return null;
  }
  const fp = raw.trim();
  if (!FINGERPRINT_RE.test(fp)) {
    throw new SshWorkspaceError(
      400,
      'Invalid host key fingerprint. Expected OpenSSH SHA-256 format (e.g. SHA256:<43 base64 chars>).',
    );
  }
  return fp;
}

function normalizePermissions(
  input: Partial<SshWorkspacePermissions> | undefined,
  defaultRepoPath: string,
  existing?: SshWorkspacePermissions,
): SshWorkspacePermissions {
  const allowRead = input?.allowRead ?? existing?.allowRead ?? true;
  const allowWrite = input?.allowWrite ?? existing?.allowWrite ?? false;
  const allowExec = input?.allowExec ?? existing?.allowExec ?? false;
  const rawPaths = input?.allowedRemotePaths ?? existing?.allowedRemotePaths ?? [defaultRepoPath];
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new SshWorkspaceError(400, 'allowedRemotePaths must contain at least one path.');
  }
  const seen = new Set<string>();
  const allowedRemotePaths: string[] = [];
  for (const p of rawPaths) {
    const clean = validateRemotePath(String(p), 'allowedRemotePaths entry');
    if (!seen.has(clean)) {
      seen.add(clean);
      allowedRemotePaths.push(clean);
    }
  }
  return { allowRead, allowWrite, allowExec, allowedRemotePaths };
}

function isPathAllowed(targetPath: string, allowedPaths: readonly string[]): boolean {
  const normalizedTarget = validateRemotePath(targetPath, 'cwd');
  return allowedPaths.some((root) => {
    const normalizedRoot = path.posix.normalize(root);
    if (normalizedRoot === '/') return true;
    return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}/`);
  });
}

function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function safeEqualFingerprint(a: string, b: string): boolean {
  const normA = a.replace(/=+$/, '');
  const normB = b.replace(/=+$/, '');
  const ab = Buffer.from(normA, 'utf8');
  const bb = Buffer.from(normB, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function computeBackoffMs(attempts: number): number {
  if (attempts <= 0) return 0;
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (attempts - 1));
}

function resolveKeyRefForArgv(keyRef: string | null): string | null {
  if (!keyRef) return null;
  if (ENV_KEY_REF_RE.test(keyRef)) {
    const envName = keyRef.slice(4);
    const value = process.env[envName];
    if (!value || !value.trim()) {
      throw new SshWorkspaceError(
        400,
        `Environment variable "${envName}" referenced by keyEnvOrPathRef is not set.`,
        'auth-failed',
      );
    }
    if (RAW_KEY_MATERIAL_RE.test(value)) {
      throw new SshWorkspaceError(
        400,
        `Environment variable "${envName}" appears to contain raw key material instead of a file path.`,
        'auth-failed',
      );
    }
    return value.trim();
  }
  return keyRef;
}

/**
 * Builds strict non-interactive OpenSSH argv. NEVER passes StrictHostKeyChecking=no.
 */
export function buildSshArgv(
  profile: SshWorkspaceProfile,
  opts: { connectTimeoutSec?: number; remoteCommand?: string } = {},
): string[] {
  const timeoutSec = Math.max(1, Math.min(60, Math.floor(opts.connectTimeoutSec ?? 10)));
  const args: string[] = [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'PasswordAuthentication=no',
    '-o', 'NumberOfPasswordPrompts=0',
    '-o', `ConnectTimeout=${timeoutSec}`,
    '-p', String(profile.port),
  ];

  if (profile.authMode === 'key-ref' && profile.keyEnvOrPathRef) {
    const keyPath = resolveKeyRefForArgv(profile.keyEnvOrPathRef);
    if (keyPath) {
      args.push('-i', keyPath);
    }
  }

  args.push('--', `${profile.username}@${profile.host}`);

  if (opts.remoteCommand) {
    args.push(opts.remoteCommand);
  }

  return args;
}

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      killer.on('error', () => {
        try { child.kill('SIGKILL'); } catch {}
      });
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
      const timer = setTimeout(() => {
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, 1500);
      timer.unref?.();
    }
  } catch {
    try { child.kill('SIGKILL'); } catch {}
  }
}

export function defaultSshExecRunner(input: SshExecRunnerInput): Promise<SshExecRunnerResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const child = spawn(input.file, input.args, {
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stopChild = () => {
      if (settled) return;
      killProcessTree(child);
    };

    const onAbort = () => {
      cancelled = true;
      stopChild();
    };

    if (input.signal.aborted) {
      onAbort();
    } else {
      input.signal.addEventListener('abort', onAbort, { once: true });
    }
    input.onCancel?.(onAbort);

    const timer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, input.timeoutMs);
    timer.unref?.();

    const finish = (result: SshExecRunnerResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < DEFAULT_MAX_OUTPUT_CHARS * 2) {
        stdout += String(chunk);
      }
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < DEFAULT_MAX_OUTPUT_CHARS * 2) {
        stderr += String(chunk);
      }
    });

    child.on('error', (err) => {
      finish({
        exitCode: null,
        stdout,
        stderr,
        timedOut,
        cancelled,
        error: err.message,
      });
    });

    child.on('close', (code) => {
      finish({
        exitCode: code ?? null,
        stdout,
        stderr,
        timedOut,
        cancelled,
        error: null,
      });
    });
  });
}

function sanitizeOutput(raw: string, maxChars: number): { text: string; redacted: boolean; truncated: boolean } {
  const truncated = raw.length > maxChars;
  const sliced = truncated ? raw.slice(0, maxChars) : raw;
  const clean = redactText(sliced);
  return {
    text: clean,
    redacted: clean !== sliced,
    truncated,
  };
}

export function initSshTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ssh_workspace_profiles (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 22,
      username TEXT NOT NULL,
      remote_repo_path TEXT NOT NULL,
      auth_mode TEXT NOT NULL DEFAULT 'ssh-agent',
      key_ref TEXT,
      host_key_policy TEXT NOT NULL DEFAULT 'strict-pin',
      host_key_fingerprint TEXT,
      host_key_verified_at INTEGER,
      permissions_json TEXT NOT NULL,
      connection_state TEXT NOT NULL DEFAULT 'disconnected',
      reconnect_attempts INTEGER NOT NULL DEFAULT 0,
      backoff_ms INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER,
      last_connected_at INTEGER,
      last_checked_at INTEGER,
      last_error TEXT,
      last_error_code TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ssh_profiles_project
      ON ssh_workspace_profiles (project_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS ssh_exec_history (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      command TEXT NOT NULL,
      cwd TEXT NOT NULL,
      status TEXT NOT NULL,
      exit_code INTEGER,
      stdout TEXT NOT NULL DEFAULT '',
      stderr TEXT NOT NULL DEFAULT '',
      redacted INTEGER NOT NULL DEFAULT 0,
      truncated INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER,
      executed_by TEXT,
      error TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_ssh_exec_profile
      ON ssh_exec_history (profile_id, started_at DESC);

    CREATE TABLE IF NOT EXISTS ssh_audit_log (
      id TEXT PRIMARY KEY,
      profile_id TEXT,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ssh_audit_profile
      ON ssh_audit_log (profile_id, created_at DESC);
  `);
}

function rowToProfile(row: Record<string, unknown>): SshWorkspaceProfile {
  let perms: SshWorkspacePermissions = {
    allowRead: true,
    allowWrite: false,
    allowExec: false,
    allowedRemotePaths: [String(row.remote_repo_path)],
  };
  try {
    const parsed = JSON.parse(String(row.permissions_json)) as Partial<SshWorkspacePermissions>;
    perms = {
      allowRead: Boolean(parsed.allowRead),
      allowWrite: Boolean(parsed.allowWrite),
      allowExec: Boolean(parsed.allowExec),
      allowedRemotePaths: Array.isArray(parsed.allowedRemotePaths)
        ? parsed.allowedRemotePaths.map(String)
        : [String(row.remote_repo_path)],
    };
  } catch {
    // use safe default
  }
  return {
    id: String(row.id),
    projectId: typeof row.project_id === 'string' ? row.project_id : null,
    name: String(row.name),
    host: String(row.host),
    port: Number(row.port),
    username: String(row.username),
    remoteRepoPath: String(row.remote_repo_path),
    authMode: row.auth_mode === 'key-ref' ? 'key-ref' : 'ssh-agent',
    keyEnvOrPathRef: typeof row.key_ref === 'string' ? row.key_ref : null,
    hostKeyPolicy: row.host_key_policy === 'known-hosts' ? 'known-hosts' : 'strict-pin',
    hostKeyFingerprint: typeof row.host_key_fingerprint === 'string' ? row.host_key_fingerprint : null,
    hostKeyVerifiedAt: typeof row.host_key_verified_at === 'number' ? row.host_key_verified_at : null,
    permissions: perms,
    connectionState: String(row.connection_state) as SshConnectionState,
    reconnectAttempts: Number(row.reconnect_attempts ?? 0),
    backoffMs: Number(row.backoff_ms ?? 0),
    nextRetryAt: typeof row.next_retry_at === 'number' ? row.next_retry_at : null,
    lastConnectedAt: typeof row.last_connected_at === 'number' ? row.last_connected_at : null,
    lastCheckedAt: typeof row.last_checked_at === 'number' ? row.last_checked_at : null,
    lastError: typeof row.last_error === 'string' ? row.last_error : null,
    lastErrorCode: typeof row.last_error_code === 'string' ? (row.last_error_code as SshErrorCode) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToExec(row: Record<string, unknown>): SshExecRecord {
  return {
    id: String(row.id),
    profileId: String(row.profile_id),
    command: String(row.command),
    cwd: String(row.cwd),
    status: String(row.status) as SshExecRecord['status'],
    exitCode: typeof row.exit_code === 'number' ? row.exit_code : null,
    stdout: String(row.stdout ?? ''),
    stderr: String(row.stderr ?? ''),
    redacted: Number(row.redacted) === 1,
    truncated: Number(row.truncated) === 1,
    durationMs: typeof row.duration_ms === 'number' ? row.duration_ms : null,
    executedBy: typeof row.executed_by === 'string' ? row.executed_by : null,
    error: typeof row.error === 'string' ? row.error : null,
    startedAt: Number(row.started_at),
    finishedAt: typeof row.finished_at === 'number' ? row.finished_at : null,
  };
}

export interface SshWorkspaceServiceOptions {
  execRunner?: SshExecRunner;
  sshBinary?: string;
  maxOutputChars?: number;
  connectTimeoutMs?: number;
  execTimeoutMs?: number;
  checkBinary?: () => SshBinaryStatus;
  now?: () => number;
}

export class SshWorkspaceService {
  private readonly db: DatabaseSync;
  private readonly execRunner: SshExecRunner;
  private readonly sshBinary: string;
  private readonly maxOutputChars: number;
  private readonly connectTimeoutMs: number;
  private readonly execTimeoutMs: number;
  private readonly checkBinaryFn?: () => SshBinaryStatus;
  private readonly now: () => number;
  private readonly activeExecs = new Map<string, AbortController>();

  constructor(db: DatabaseSync, opts: SshWorkspaceServiceOptions = {}) {
    this.db = db;
    this.execRunner = opts.execRunner ?? defaultSshExecRunner;
    this.sshBinary = opts.sshBinary ?? 'ssh';
    this.maxOutputChars = opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.execTimeoutMs = opts.execTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    this.checkBinaryFn = opts.checkBinary;
    this.now = opts.now ?? (() => Date.now());
    initSshTables(this.db);
  }

  checkSshBinary(): SshBinaryStatus {
    if (this.checkBinaryFn) return this.checkBinaryFn();
    const checkedAt = this.now();
    try {
      const out = execFileSync(this.sshBinary, ['-V'], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      // OpenSSH writes version to stderr
      const version = out.trim() || null;
      return {
        available: true,
        version,
        checkedAt,
        detail: version ? `Detected ${version}` : 'SSH binary is available on PATH.',
      };
    } catch (err) {
      const stderr = (err as { stderr?: Buffer | string })?.stderr;
      const errStr = stderr ? String(stderr).trim() : '';
      if (errStr && /OpenSSH/i.test(errStr)) {
        return {
          available: true,
          version: errStr,
          checkedAt,
          detail: `Detected ${errStr}`,
        };
      }
      return {
        available: false,
        version: null,
        checkedAt,
        detail: `SSH CLI ("${this.sshBinary}") is unavailable: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private recordAudit(profileId: string | null, actor: string, action: string, detail: string): void {
    this.db
      .prepare(
        `INSERT INTO ssh_audit_log (id, profile_id, actor, action, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), profileId, actor || 'system', action, redactText(detail.slice(0, 2000)), this.now());
  }

  listAudit(profileId: string, limit = 100): SshAuditEntry[] {
    const maxItems = Math.max(1, Math.min(500, Math.floor(limit || 100)));
    const rows = this.db
      .prepare(
        `SELECT * FROM ssh_audit_log
         WHERE profile_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(profileId, maxItems) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      profileId: typeof row.profile_id === 'string' ? row.profile_id : null,
      actor: String(row.actor),
      action: String(row.action),
      detail: String(row.detail),
      createdAt: Number(row.created_at),
    }));
  }

  listExecHistory(profileId: string, limit = 50): SshExecRecord[] {
    const maxItems = Math.max(1, Math.min(200, Math.floor(limit || 50)));
    const rows = this.db
      .prepare(
        `SELECT * FROM ssh_exec_history
         WHERE profile_id = ?
         ORDER BY started_at DESC
         LIMIT ?`,
      )
      .all(profileId, maxItems) as Array<Record<string, unknown>>;
    return rows.map(rowToExec);
  }

  listProfiles(projectId?: string | null): SshWorkspaceProfile[] {
    if (projectId && projectId.trim()) {
      const rows = this.db
        .prepare('SELECT * FROM ssh_workspace_profiles WHERE project_id = ? ORDER BY updated_at DESC')
        .all(projectId.trim()) as Array<Record<string, unknown>>;
      return rows.map(rowToProfile);
    }
    const rows = this.db
      .prepare('SELECT * FROM ssh_workspace_profiles ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToProfile);
  }

  getProfile(id: string): SshWorkspaceProfile | null {
    const row = this.db
      .prepare('SELECT * FROM ssh_workspace_profiles WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? rowToProfile(row) : null;
  }

  private requireProfile(id: string): SshWorkspaceProfile {
    const profile = this.getProfile(id);
    if (!profile) {
      throw new SshWorkspaceError(404, `SSH workspace profile not found: ${id}`);
    }
    return profile;
  }

  createProfile(input: CreateSshProfileRequest, actor = 'system'): SshWorkspaceProfile {
    const name = (input.name ?? '').trim();
    if (!name) throw new SshWorkspaceError(400, 'Profile name is required.');

    const host = validateSshHost(input.host);
    const port = validateSshPort(input.port);
    const username = validateSshUsername(input.username);
    const remoteRepoPath = validateRemotePath(input.remoteRepoPath);
    const authMode: SshAuthMode = input.authMode === 'key-ref' ? 'key-ref' : 'ssh-agent';
    const keyRef = validateKeyEnvOrPathRef(authMode, input.keyEnvOrPathRef);
    const hostKeyPolicy: SshHostKeyPolicy = input.hostKeyPolicy === 'known-hosts' ? 'known-hosts' : 'strict-pin';
    const fingerprint = validateFingerprint(input.hostKeyFingerprint);
    const permissions = normalizePermissions(input.permissions, remoteRepoPath);

    const id = randomUUID();
    const now = this.now();

    this.db
      .prepare(
        `INSERT INTO ssh_workspace_profiles (
          id, project_id, name, host, port, username, remote_repo_path,
          auth_mode, key_ref, host_key_policy, host_key_fingerprint, host_key_verified_at,
          permissions_json, connection_state, reconnect_attempts, backoff_ms, next_retry_at,
          last_connected_at, last_checked_at, last_error, last_error_code, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'disconnected', 0, 0, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .run(
        id,
        input.projectId?.trim() || null,
        name.slice(0, 120),
        host,
        port,
        username,
        remoteRepoPath,
        authMode,
        keyRef,
        hostKeyPolicy,
        fingerprint,
        fingerprint ? now : null,
        JSON.stringify(permissions),
        now,
        now,
      );

    this.recordAudit(id, actor, 'profile.create', `Created SSH profile "${name}" (${username}@${host}:${port}) policy=${hostKeyPolicy}`);
    return this.requireProfile(id);
  }

  updateProfile(id: string, patch: UpdateSshProfileRequest, actor = 'system'): SshWorkspaceProfile {
    const existing = this.requireProfile(id);
    const name = patch.name !== undefined ? patch.name.trim() : existing.name;
    if (!name) throw new SshWorkspaceError(400, 'Profile name cannot be empty.');

    const host = patch.host !== undefined ? validateSshHost(patch.host) : existing.host;
    const port = patch.port !== undefined ? validateSshPort(patch.port) : existing.port;
    const username = patch.username !== undefined ? validateSshUsername(patch.username) : existing.username;
    const remoteRepoPath = patch.remoteRepoPath !== undefined ? validateRemotePath(patch.remoteRepoPath) : existing.remoteRepoPath;
    const authMode: SshAuthMode = patch.authMode !== undefined
      ? (patch.authMode === 'key-ref' ? 'key-ref' : 'ssh-agent')
      : existing.authMode;
    const keyRef = patch.keyEnvOrPathRef !== undefined
      ? validateKeyEnvOrPathRef(authMode, patch.keyEnvOrPathRef)
      : validateKeyEnvOrPathRef(authMode, existing.keyEnvOrPathRef);
    const hostKeyPolicy: SshHostKeyPolicy = patch.hostKeyPolicy !== undefined
      ? (patch.hostKeyPolicy === 'known-hosts' ? 'known-hosts' : 'strict-pin')
      : existing.hostKeyPolicy;
    const fingerprint = patch.hostKeyFingerprint !== undefined
      ? validateFingerprint(patch.hostKeyFingerprint)
      : existing.hostKeyFingerprint;
    const permissions = normalizePermissions(patch.permissions, remoteRepoPath, existing.permissions);
    const now = this.now();

    const fingerprintChanged = fingerprint !== existing.hostKeyFingerprint;
    const hostChanged = host !== existing.host || port !== existing.port;
    const nextState: SshConnectionState = (fingerprintChanged || hostChanged) ? 'disconnected' : existing.connectionState;

    this.db
      .prepare(
        `UPDATE ssh_workspace_profiles
         SET name = ?, host = ?, port = ?, username = ?, remote_repo_path = ?,
             auth_mode = ?, key_ref = ?, host_key_policy = ?, host_key_fingerprint = ?,
             host_key_verified_at = ?, permissions_json = ?, connection_state = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        name.slice(0, 120),
        host,
        port,
        username,
        remoteRepoPath,
        authMode,
        keyRef,
        hostKeyPolicy,
        fingerprint,
        fingerprintChanged ? null : existing.hostKeyVerifiedAt,
        JSON.stringify(permissions),
        nextState,
        now,
        id,
      );

    this.recordAudit(id, actor, 'profile.update', `Updated SSH profile "${name}" (${username}@${host}:${port})`);
    return this.requireProfile(id);
  }

  deleteProfile(id: string, actor = 'system'): { deleted: boolean } {
    const existing = this.getProfile(id);
    if (!existing) return { deleted: false };
    this.db.prepare('DELETE FROM ssh_workspace_profiles WHERE id = ?').run(id);
    this.recordAudit(id, actor, 'profile.delete', `Deleted SSH profile "${existing.name}"`);
    return { deleted: true };
  }

  pinHostKey(id: string, fingerprint: string, actor = 'system'): SshWorkspaceProfile {
    const existing = this.requireProfile(id);
    const clean = validateFingerprint(fingerprint);
    if (!clean) {
      throw new SshWorkspaceError(400, 'Host key fingerprint is required.');
    }
    const now = this.now();
    this.db
      .prepare(
        `UPDATE ssh_workspace_profiles
         SET host_key_fingerprint = ?,
             host_key_verified_at = ?,
             connection_state = CASE WHEN connection_state = 'host-key-error' THEN 'disconnected' ELSE connection_state END,
             last_error = CASE WHEN last_error_code = 'host-key-mismatch' THEN NULL ELSE last_error END,
             last_error_code = CASE WHEN last_error_code = 'host-key-mismatch' THEN NULL ELSE last_error_code END,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(clean, now, now, id);

    this.recordAudit(id, actor, 'host-key.pin', `Pinned SHA-256 host key for ${existing.host}:${existing.port}`);
    return this.requireProfile(id);
  }

  private setState(
    id: string,
    state: SshConnectionState,
    opts: {
      reconnectAttempts?: number;
      backoffMs?: number;
      nextRetryAt?: number | null;
      lastConnectedAt?: number | null;
      lastError?: string | null;
      lastErrorCode?: SshErrorCode | null;
      hostKeyVerifiedAt?: number | null;
    } = {},
  ): SshWorkspaceProfile {
    const existing = this.requireProfile(id);
    const now = this.now();
    this.db
      .prepare(
        `UPDATE ssh_workspace_profiles
         SET connection_state = ?,
             reconnect_attempts = ?,
             backoff_ms = ?,
             next_retry_at = ?,
             last_connected_at = ?,
             last_checked_at = ?,
             last_error = ?,
             last_error_code = ?,
             host_key_verified_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        state,
        opts.reconnectAttempts ?? existing.reconnectAttempts,
        opts.backoffMs ?? existing.backoffMs,
        opts.nextRetryAt !== undefined ? opts.nextRetryAt : existing.nextRetryAt,
        opts.lastConnectedAt !== undefined ? opts.lastConnectedAt : existing.lastConnectedAt,
        now,
        opts.lastError !== undefined ? (opts.lastError ? redactText(opts.lastError.slice(0, 1000)) : null) : existing.lastError,
        opts.lastErrorCode !== undefined ? opts.lastErrorCode : existing.lastErrorCode,
        opts.hostKeyVerifiedAt !== undefined ? opts.hostKeyVerifiedAt : existing.hostKeyVerifiedAt,
        now,
        id,
      );
    return this.requireProfile(id);
  }

  private verifyStrictPin(
    profile: SshWorkspaceProfile,
    observedFingerprint: string | undefined,
    actor: string,
  ): void {
    if (profile.hostKeyPolicy !== 'strict-pin') return;
    if (!profile.hostKeyFingerprint) {
      const msg = 'strict-pin requires a pinned SHA-256 host key fingerprint before connecting.';
      this.setState(profile.id, 'host-key-error', {
        lastError: msg,
        lastErrorCode: 'host-key-mismatch',
        reconnectAttempts: profile.reconnectAttempts + 1,
        backoffMs: computeBackoffMs(profile.reconnectAttempts + 1),
        nextRetryAt: this.now() + computeBackoffMs(profile.reconnectAttempts + 1),
      });
      this.recordAudit(profile.id, actor, 'host-key.error', msg);
      throw new SshWorkspaceError(409, msg, 'host-key-mismatch');
    }

    if (observedFingerprint !== undefined) {
      const cleanObserved = observedFingerprint.trim();
      if (!FINGERPRINT_RE.test(cleanObserved) || !safeEqualFingerprint(cleanObserved, profile.hostKeyFingerprint)) {
        const msg = `host-key-mismatch: expected ${profile.hostKeyFingerprint} but observed ${cleanObserved || 'missing fingerprint'}.`;
        this.setState(profile.id, 'host-key-error', {
          lastError: msg,
          lastErrorCode: 'host-key-mismatch',
          reconnectAttempts: profile.reconnectAttempts + 1,
          backoffMs: computeBackoffMs(profile.reconnectAttempts + 1),
          nextRetryAt: this.now() + computeBackoffMs(profile.reconnectAttempts + 1),
        });
        this.recordAudit(profile.id, actor, 'host-key.mismatch', msg);
        throw new SshWorkspaceError(409, msg, 'host-key-mismatch');
      }
    }
  }

  async connect(
    id: string,
    opts: { observedFingerprint?: string; timeoutMs?: number; actor?: string } = {},
  ): Promise<SshConnectResult> {
    const actor = opts.actor ?? 'system';
    const initial = this.requireProfile(id);

    // Check strict-pin fingerprint before spawning ssh
    this.verifyStrictPin(initial, opts.observedFingerprint, actor);

    const connecting = this.setState(id, 'connecting', {
      lastError: null,
      lastErrorCode: null,
    });

    const timeoutMs = Math.max(500, Math.min(60_000, Math.floor(opts.timeoutMs ?? this.connectTimeoutMs)));
    const argv = buildSshArgv(connecting, {
      connectTimeoutSec: Math.ceil(timeoutMs / 1000),
      remoteCommand: 'printf forge-ssh-ok',
    });

    const controller = new AbortController();
    const res = await this.execRunner({
      file: this.sshBinary,
      args: argv,
      timeoutMs,
      signal: controller.signal,
    });

    const combined = `${res.stderr}\n${res.stdout}`;

    // Inspect SSH output for host-key mismatch or missing key
    if (HOST_KEY_MISMATCH_OUTPUT_RE.test(combined)) {
      const attempts = connecting.reconnectAttempts + 1;
      const backoffMs = computeBackoffMs(attempts);
      const msg = `host-key-mismatch: SSH rejected host key for ${connecting.host}:${connecting.port}.`;
      const updated = this.setState(id, 'host-key-error', {
        reconnectAttempts: attempts,
        backoffMs,
        nextRetryAt: this.now() + backoffMs,
        lastError: msg,
        lastErrorCode: 'host-key-mismatch',
      });
      this.recordAudit(id, actor, 'connect.host-key-error', msg);
      return {
        profile: updated,
        connected: false,
        argv,
        message: msg,
        errorCode: 'host-key-mismatch',
      };
    }

    // Extract observed SHA256 fingerprint from stdout/stderr if present and verify against pin
    if (connecting.hostKeyPolicy === 'strict-pin' && connecting.hostKeyFingerprint) {
      const foundFp = EXTRACT_SHA256_RE.exec(combined)?.[0];
      if (foundFp && !safeEqualFingerprint(foundFp, connecting.hostKeyFingerprint)) {
        const attempts = connecting.reconnectAttempts + 1;
        const backoffMs = computeBackoffMs(attempts);
        const msg = `host-key-mismatch: server presented ${foundFp}, expected ${connecting.hostKeyFingerprint}.`;
        const updated = this.setState(id, 'host-key-error', {
          reconnectAttempts: attempts,
          backoffMs,
          nextRetryAt: this.now() + backoffMs,
          lastError: msg,
          lastErrorCode: 'host-key-mismatch',
        });
        this.recordAudit(id, actor, 'connect.host-key-mismatch', msg);
        return {
          profile: updated,
          connected: false,
          argv,
          message: msg,
          errorCode: 'host-key-mismatch',
        };
      }
    }

    if (res.error && /ENOENT/i.test(res.error)) {
      const attempts = connecting.reconnectAttempts + 1;
      const backoffMs = computeBackoffMs(attempts);
      const msg = `SSH binary "${this.sshBinary}" not found on host PATH.`;
      const updated = this.setState(id, 'degraded', {
        reconnectAttempts: attempts,
        backoffMs,
        nextRetryAt: this.now() + backoffMs,
        lastError: msg,
        lastErrorCode: 'ssh-missing',
      });
      this.recordAudit(id, actor, 'connect.ssh-missing', msg);
      return {
        profile: updated,
        connected: false,
        argv,
        message: msg,
        errorCode: 'ssh-missing',
      };
    }

    if (AUTH_FAILED_OUTPUT_RE.test(combined)) {
      const attempts = connecting.reconnectAttempts + 1;
      const backoffMs = computeBackoffMs(attempts);
      const msg = `SSH authentication failed for ${connecting.username}@${connecting.host}:${connecting.port}.`;
      const updated = this.setState(id, 'auth-failed', {
        reconnectAttempts: attempts,
        backoffMs,
        nextRetryAt: this.now() + backoffMs,
        lastError: msg,
        lastErrorCode: 'auth-failed',
      });
      this.recordAudit(id, actor, 'connect.auth-failed', msg);
      return {
        profile: updated,
        connected: false,
        argv,
        message: msg,
        errorCode: 'auth-failed',
      };
    }

    if (res.timedOut) {
      const attempts = connecting.reconnectAttempts + 1;
      const backoffMs = computeBackoffMs(attempts);
      const msg = `SSH connection timed out after ${timeoutMs}ms.`;
      const updated = this.setState(id, 'degraded', {
        reconnectAttempts: attempts,
        backoffMs,
        nextRetryAt: this.now() + backoffMs,
        lastError: msg,
        lastErrorCode: 'timeout',
      });
      this.recordAudit(id, actor, 'connect.timeout', msg);
      return {
        profile: updated,
        connected: false,
        argv,
        message: msg,
        errorCode: 'timeout',
      };
    }

    if (res.error || res.exitCode !== 0) {
      const attempts = connecting.reconnectAttempts + 1;
      const backoffMs = computeBackoffMs(attempts);
      const detail = (res.error || res.stderr.trim() || `exit code ${res.exitCode ?? 'unknown'}`).slice(0, 300);
      const msg = `Unable to reach ${connecting.host}:${connecting.port}: ${detail}`;
      const updated = this.setState(id, 'degraded', {
        reconnectAttempts: attempts,
        backoffMs,
        nextRetryAt: this.now() + backoffMs,
        lastError: msg,
        lastErrorCode: 'unreachable',
      });
      this.recordAudit(id, actor, 'connect.failed', msg);
      return {
        profile: updated,
        connected: false,
        argv,
        message: msg,
        errorCode: 'unreachable',
      };
    }

    const now = this.now();
    const connected = this.setState(id, 'connected', {
      reconnectAttempts: 0,
      backoffMs: 0,
      nextRetryAt: null,
      lastConnectedAt: now,
      hostKeyVerifiedAt: now,
      lastError: null,
      lastErrorCode: null,
    });
    this.recordAudit(id, actor, 'connect.ok', `Connected to ${connected.username}@${connected.host}:${connected.port}`);
    return {
      profile: connected,
      connected: true,
      argv,
      message: `Connected to ${connected.username}@${connected.host}:${connected.port}.`,
      errorCode: null,
    };
  }

  disconnect(id: string, actor = 'system'): SshWorkspaceProfile {
    const existing = this.requireProfile(id);
    const updated = this.setState(id, 'disconnected', {
      nextRetryAt: null,
      backoffMs: 0,
      reconnectAttempts: 0,
      lastError: null,
      lastErrorCode: null,
    });
    this.recordAudit(id, actor, 'disconnect', `Disconnected SSH profile "${existing.name}"`);
    return updated;
  }

  async execCommand(
    id: string,
    req: SshExecRequest,
    actor = 'system',
  ): Promise<SshExecRecord> {
    if (req.confirmed !== true) {
      throw new SshWorkspaceError(
        400,
        'Explicit human confirmation (confirmed: true) is required before executing a remote command.',
        'validation-error',
      );
    }

    const profile = this.requireProfile(id);
    if (!profile.permissions.allowExec) {
      this.recordAudit(id, actor, 'exec.denied', 'Blocked remote command because allowExec is false.');
      throw new SshWorkspaceError(
        403,
        'Remote command execution is disabled for this workspace profile (allowExec: false).',
        'permission-denied',
      );
    }

    const command = (req.command ?? '').trim();
    if (!command || command.includes('\0')) {
      throw new SshWorkspaceError(400, 'Remote command cannot be empty or contain null bytes.');
    }

    const cwd = req.cwd ? validateRemotePath(req.cwd, 'cwd') : profile.remoteRepoPath;
    if (!isPathAllowed(cwd, profile.permissions.allowedRemotePaths)) {
      this.recordAudit(id, actor, 'exec.scope-denied', `Blocked cwd outside allowedRemotePaths: ${cwd}`);
      throw new SshWorkspaceError(
        403,
        `Requested cwd "${cwd}" is outside allowedRemotePaths for this profile.`,
        'permission-denied',
      );
    }

    // Strict host-key pin check before executing any command
    this.verifyStrictPin(profile, req.observedFingerprint, actor);

    const execId = randomUUID();
    const startedAt = this.now();
    const safeCmd = redactText(command.slice(0, 2000));
    const timeoutMs = Math.max(500, Math.min(MAX_EXEC_TIMEOUT_MS, Math.floor(req.timeoutMs ?? this.execTimeoutMs)));

    this.db
      .prepare(
        `INSERT INTO ssh_exec_history (
          id, profile_id, command, cwd, status, exit_code, stdout, stderr,
          redacted, truncated, duration_ms, executed_by, error, started_at, finished_at
        ) VALUES (?, ?, ?, ?, 'running', NULL, '', '', 0, 0, NULL, ?, NULL, ?, NULL)`,
      )
      .run(execId, id, safeCmd, cwd, actor, startedAt);

    const remoteCommand = `cd ${posixSingleQuote(cwd)} && ${command}`;
    const argv = buildSshArgv(profile, {
      connectTimeoutSec: Math.min(30, Math.ceil(timeoutMs / 1000)),
      remoteCommand,
    });

    const controller = new AbortController();
    this.activeExecs.set(execId, controller);

    try {
      const res = await this.execRunner({
        file: this.sshBinary,
        args: argv,
        timeoutMs,
        signal: controller.signal,
      });

      const finishedAt = this.now();
      const durationMs = Math.max(0, finishedAt - startedAt);
      const out = sanitizeOutput(res.stdout, this.maxOutputChars);
      const err = sanitizeOutput(res.stderr, this.maxOutputChars);
      const combined = `${res.stderr}\n${res.stdout}`;

      let status: SshExecRecord['status'] = 'completed';
      let errorMsg: string | null = res.error ?? null;

      if (res.cancelled) {
        status = 'cancelled';
        errorMsg = errorMsg ?? 'Execution cancelled by user.';
      } else if (res.timedOut) {
        status = 'timed-out';
        errorMsg = errorMsg ?? `Remote command timed out after ${timeoutMs}ms.`;
      } else if (HOST_KEY_MISMATCH_OUTPUT_RE.test(combined)) {
        status = 'failed';
        errorMsg = 'host-key-mismatch: SSH rejected remote host key.';
        this.setState(id, 'host-key-error', {
          lastError: errorMsg,
          lastErrorCode: 'host-key-mismatch',
        });
      } else if (AUTH_FAILED_OUTPUT_RE.test(combined)) {
        status = 'failed';
        errorMsg = 'SSH authentication failed.';
        this.setState(id, 'auth-failed', {
          lastError: errorMsg,
          lastErrorCode: 'auth-failed',
        });
      } else if (res.error || res.exitCode !== 0) {
        status = 'failed';
        if (!errorMsg && res.exitCode !== null) {
          errorMsg = `Command exited with code ${res.exitCode}.`;
        }
      }

      this.db
        .prepare(
          `UPDATE ssh_exec_history
           SET status = ?, exit_code = ?, stdout = ?, stderr = ?, redacted = ?, truncated = ?,
               duration_ms = ?, error = ?, finished_at = ?
           WHERE id = ?`,
        )
        .run(
          status,
          res.exitCode,
          out.text,
          err.text,
          out.redacted || err.redacted ? 1 : 0,
          out.truncated || err.truncated ? 1 : 0,
          durationMs,
          errorMsg ? redactText(errorMsg.slice(0, 1000)) : null,
          finishedAt,
          execId,
        );

      this.recordAudit(id, actor, `exec.${status}`, `cwd=${cwd} exit=${res.exitCode ?? 'null'} cmd=${safeCmd.slice(0, 200)}`);

      const row = this.db.prepare('SELECT * FROM ssh_exec_history WHERE id = ?').get(execId) as Record<string, unknown>;
      return rowToExec(row);
    } finally {
      this.activeExecs.delete(execId);
    }
  }

  cancelExec(execId: string, actor = 'system'): { cancelled: boolean; execId: string } {
    const controller = this.activeExecs.get(execId);
    if (!controller) {
      return { cancelled: false, execId };
    }
    controller.abort();
    this.recordAudit(null, actor, 'exec.cancel', `Requested cancellation for execId=${execId}`);
    return { cancelled: true, execId };
  }
}
