import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import {
  ALL_PLUGIN_CAPABILITIES,
  PLUGIN_API_VERSION,
  type ApprovePluginPermissionsRequest,
  type InstallPluginRequest,
  type InvokePluginRequest,
  type InvokePluginResponse,
  type PluginAuditEntry,
  type PluginCapability,
  type PluginHealth,
  type PluginManifest,
  type PluginMetaResponse,
  type PluginPermissionScope,
  type PluginRecord,
  type PluginStatus,
  type RevokePluginPermissionsRequest,
} from '../../../../packages/protocol/src/plugins.ts';
import { normalizeRelPath, parseRelative } from '../fs/pathGuard.ts';
import { redactText, redactValue } from '../runtime/redact.ts';

const DEFAULT_TIMEOUT_MS = 3_000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_MEMORY_MB = 64;
const MAX_MEMORY_MB = 128;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_CODE_BYTES = 256 * 1024;

const CAPABILITY_SET = new Set<string>(ALL_PLUGIN_CAPABILITIES);
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

export class PluginError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'PluginError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
}

function parseSemver(raw: string): ParsedSemver | null {
  const m = raw.trim().match(SEMVER_RE);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function cmpSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/**
 * Checks whether a declared plugin `apiVersion` range matches the host `PLUGIN_API_VERSION`.
 * Supports exact (`1.0.0`), caret (`^1.0.0`), tilde (`~1.0.0`), wildcard (`1.x`, `1.*`, `*`),
 * and space-separated comparator ranges (`>=1.0.0 <2.0.0`).
 */
export function isApiVersionCompatible(range: string, hostVersion: string = PLUGIN_API_VERSION): boolean {
  const host = parseSemver(hostVersion);
  if (!host || typeof range !== 'string') return false;
  const trimmed = range.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;

  // Wildcard major/minor e.g. "1.x", "1.*", "1.0.x"
  const wildMatch = trimmed.match(/^(\d+)\.(x|\*|(\d+)\.(x|\*))$/i);
  if (wildMatch) {
    const maj = Number(wildMatch[1]);
    if (maj !== host.major) return false;
    if (wildMatch[3] !== undefined) {
      return Number(wildMatch[3]) === host.minor;
    }
    return true;
  }

  // Caret range: ^1.2.3
  if (trimmed.startsWith('^')) {
    const v = parseSemver(trimmed.slice(1));
    if (!v) return false;
    if (v.major !== host.major) return false;
    return cmpSemver(host, v) >= 0;
  }

  // Tilde range: ~1.2.3
  if (trimmed.startsWith('~')) {
    const v = parseSemver(trimmed.slice(1));
    if (!v) return false;
    return host.major === v.major && host.minor === v.minor && host.patch >= v.patch;
  }

  // Comparator list: ">=1.0.0 <2.0.0"
  if (/^[<>]=?/.test(trimmed)) {
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    for (const tok of tokens) {
      const m = tok.match(/^(>=|<=|>|<|=)?(.+)$/);
      if (!m) return false;
      const op = m[1] ?? '=';
      const v = parseSemver(m[2]!);
      if (!v) return false;
      const c = cmpSemver(host, v);
      if (op === '>=' && c < 0) return false;
      if (op === '<=' && c > 0) return false;
      if (op === '>' && c <= 0) return false;
      if (op === '<' && c >= 0) return false;
      if (op === '=' && c !== 0) return false;
    }
    return true;
  }

  // Exact semver
  const exact = parseSemver(trimmed);
  if (!exact) return false;
  return cmpSemver(host, exact) === 0;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function pathMatchesAllowed(filePath: string, allowedPaths: readonly string[] | undefined): boolean {
  let clean: string;
  try {
    const segs = parseRelative(filePath);
    if (segs.length === 0) return false;
    clean = normalizeRelPath(segs.join('/'));
  } catch {
    return false;
  }
  if (!allowedPaths || allowedPaths.length === 0) return false;
  return allowedPaths.some((raw) => {
    const prefix = normalizeRelPath(raw.trim());
    if (!prefix) return false;
    if (prefix === '.' || prefix === '*') return true;
    return clean === prefix || clean.startsWith(`${prefix}/`);
  });
}

function hostMatchesAllowed(rawUrl: string, allowedHosts: readonly string[] | undefined): boolean {
  if (!allowedHosts || allowedHosts.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const target = parsed.hostname.toLowerCase();
  return allowedHosts.some((h) => h.trim().toLowerCase() === target);
}

function commandMatchesAllowed(command: string, allowedCommands: readonly string[] | undefined): boolean {
  if (!allowedCommands || allowedCommands.length === 0) return false;
  const base = command.trim();
  if (!base) return false;
  return allowedCommands.some((c) => c.trim() === base);
}

function normalizeManifest(raw: PluginManifest): PluginManifest {
  if (!raw || typeof raw !== 'object') {
    throw new PluginError(400, 'INVALID_MANIFEST', 'Plugin manifest must be an object');
  }
  const id = String(raw.id ?? '').trim();
  if (!PLUGIN_ID_RE.test(id)) {
    throw new PluginError(400, 'INVALID_MANIFEST', 'Plugin id must be 2–64 lowercase alphanumeric/._- characters');
  }
  const name = redactText(String(raw.name ?? '').trim()).slice(0, 80);
  if (!name) throw new PluginError(400, 'INVALID_MANIFEST', 'Plugin name is required');
  const version = String(raw.version ?? '').trim();
  if (!parseSemver(version)) {
    throw new PluginError(400, 'INVALID_MANIFEST', 'Plugin version must be valid semver (e.g. 1.0.0)');
  }
  const apiVersion = String(raw.apiVersion ?? '').trim();
  if (!isApiVersionCompatible(apiVersion)) {
    throw new PluginError(
      400,
      'INCOMPATIBLE_API_VERSION',
      `Plugin apiVersion "${apiVersion}" is incompatible with host PLUGIN_API_VERSION ${PLUGIN_API_VERSION}`,
      { declaredApiVersion: apiVersion, hostApiVersion: PLUGIN_API_VERSION },
    );
  }
  const rawCaps = Array.isArray(raw.capabilities) ? raw.capabilities : [];
  const capabilities: PluginCapability[] = [];
  for (const c of rawCaps) {
    if (typeof c !== 'string' || !CAPABILITY_SET.has(c)) {
      throw new PluginError(400, 'INVALID_CAPABILITY', `Unknown plugin capability: ${String(c)}`);
    }
    if (!capabilities.includes(c as PluginCapability)) capabilities.push(c as PluginCapability);
  }

  const scope: PluginPermissionScope = {};
  if (raw.scope?.allowedPaths) {
    scope.allowedPaths = raw.scope.allowedPaths.map((p) => normalizeRelPath(String(p).trim())).filter(Boolean);
  }
  if (raw.scope?.allowedHosts) {
    scope.allowedHosts = raw.scope.allowedHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean);
  }
  if (raw.scope?.allowedCommands) {
    scope.allowedCommands = raw.scope.allowedCommands.map((c) => String(c).trim()).filter(Boolean);
  }

  return {
    id,
    name,
    version,
    description: redactText(String(raw.description ?? '').trim()).slice(0, 500),
    author: raw.author ? redactText(String(raw.author).trim()).slice(0, 80) : null,
    apiVersion,
    capabilities,
    scope,
    handlers: Array.isArray(raw.handlers) ? raw.handlers.map((h) => String(h).trim()).filter(Boolean) : [],
    timeoutMs: Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(raw.timeoutMs ?? DEFAULT_TIMEOUT_MS))),
    maxMemoryMb: Math.max(16, Math.min(MAX_MEMORY_MB, Math.round(raw.maxMemoryMb ?? DEFAULT_MEMORY_MB))),
    uiPanelTitle: raw.uiPanelTitle ? redactText(String(raw.uiPanelTitle).trim()).slice(0, 60) : null,
    hookEvents: Array.isArray(raw.hookEvents) ? raw.hookEvents.map((e) => String(e).trim()).filter(Boolean) : [],
  };
}

/**
 * Isolated worker_threads bootstrap script.
 * Runs untrusted plugin source inside a locked-down node:vm context with NO access to
 * process, require, fs, child_process, net, or environment secrets. All external actions
 * MUST go through the frozen `forge.call(capability, method, args)` host bridge.
 */
const WORKER_BOOTSTRAP = `
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');

let nextCallId = 1;
const pending = new Map();

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'bridge-response') {
    const entry = pending.get(msg.callId);
    if (!entry) return;
    pending.delete(msg.callId);
    if (msg.ok) entry.resolve(msg.value);
    else entry.reject(new Error(msg.error || 'Bridge call denied'));
  }
});

function bridgeCall(capability, method, args) {
  return new Promise((resolve, reject) => {
    const callId = nextCallId++;
    pending.set(callId, { resolve, reject });
    parentPort.postMessage({
      type: 'bridge-request',
      callId,
      capability: String(capability || ''),
      method: String(method || ''),
      args: args === undefined ? null : args,
    });
  });
}

(async () => {
  try {
    const exportsObj = {};
    const moduleObj = { exports: exportsObj };
    const forgeApi = Object.freeze({
      apiVersion: workerData.apiVersion,
      pluginId: workerData.pluginId,
      call: (capability, method, args) => bridgeCall(capability, method, args),
      readFile: (path) => bridgeCall('read-files', 'read', { path }),
      writeFile: (path, content) => bridgeCall('write-files', 'write', { path, content }),
      runCommand: (command, args) => bridgeCall('run-commands', 'exec', { command, args: args || [] }),
      httpGet: (url) => bridgeCall('network', 'fetch', { url, method: 'GET' }),
      mcpCall: (server, tool, params) => bridgeCall('mcp-proxy', 'call', { server, tool, params }),
    });

    const sandbox = Object.create(null);
    sandbox.module = moduleObj;
    sandbox.exports = exportsObj;
    sandbox.forge = forgeApi;
    sandbox.console = Object.freeze({
      log: () => {},
      warn: () => {},
      error: () => {},
      info: () => {},
    });
    sandbox.JSON = JSON;
    sandbox.Math = Math;
    sandbox.Date = Date;
    sandbox.Array = Array;
    sandbox.Object = Object;
    sandbox.String = String;
    sandbox.Number = Number;
    sandbox.Boolean = Boolean;
    sandbox.RegExp = RegExp;
    sandbox.Error = Error;
    sandbox.TypeError = TypeError;
    sandbox.Promise = Promise;
    sandbox.Map = Map;
    sandbox.Set = Set;

    const context = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    });

    const script = new vm.Script(workerData.code, {
      filename: 'plugin:' + workerData.pluginId,
    });
    script.runInContext(context, { timeout: workerData.timeoutMs });

    const mod = moduleObj.exports;
    const handler =
      mod && typeof mod[workerData.handler] === 'function'
        ? mod[workerData.handler]
        : typeof mod === 'function' && workerData.handler === 'default'
          ? mod
          : null;

    if (!handler) {
      parentPort.postMessage({
        type: 'result',
        ok: false,
        code: 'HANDLER_NOT_FOUND',
        error: 'Handler "' + workerData.handler + '" not exported by plugin',
      });
      return;
    }

    const result = await handler(workerData.input, forgeApi);
    let serialized = null;
    try {
      serialized = JSON.stringify(result === undefined ? null : result);
    } catch {
      parentPort.postMessage({
        type: 'result',
        ok: false,
        code: 'SERIALIZATION_ERROR',
        error: 'Plugin result must be JSON-serializable',
      });
      return;
    }

    if (Buffer.byteLength(serialized, 'utf8') > workerData.maxOutputBytes) {
      parentPort.postMessage({
        type: 'result',
        ok: false,
        code: 'OUTPUT_LIMIT_EXCEEDED',
        error: 'Plugin output exceeded limit of ' + workerData.maxOutputBytes + ' bytes',
      });
      return;
    }

    parentPort.postMessage({
      type: 'result',
      ok: true,
      value: JSON.parse(serialized),
    });
  } catch (err) {
    parentPort.postMessage({
      type: 'result',
      ok: false,
      code: 'PLUGIN_RUNTIME_ERROR',
      error: err && err.message ? String(err.message) : String(err),
    });
  }
})();
`;

export function initPluginTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS plugins (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      manifest_json TEXT NOT NULL,
      entrypoint_code TEXT NOT NULL,
      code_digest TEXT NOT NULL,
      status TEXT NOT NULL,
      health TEXT NOT NULL DEFAULT 'unknown',
      requested_capabilities_json TEXT NOT NULL,
      approved_capabilities_json TEXT NOT NULL DEFAULT '[]',
      approved_scope_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 0,
      installed_by TEXT NOT NULL,
      approved_by TEXT,
      approved_at INTEGER,
      decision_note TEXT,
      last_error TEXT,
      last_invoked_at INTEGER,
      last_duration_ms INTEGER,
      invocation_count INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      timeout_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS plugin_audit_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      plugin_id TEXT NOT NULL,
      project_id TEXT,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      capability TEXT,
      detail TEXT NOT NULL,
      duration_ms INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_plugins_project ON plugins (project_id);
    CREATE INDEX IF NOT EXISTS idx_plugin_audit_plugin_seq ON plugin_audit_log (plugin_id, seq);
  `);
}

export interface PluginHostBridge {
  readFile?: (filePath: string) => Promise<string> | string;
  writeFile?: (filePath: string, content: string) => Promise<void> | void;
  runCommand?: (command: string, args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  httpRequest?: (url: string, method: string) => Promise<{ status: number; body: string }>;
  mcpCall?: (server: string, tool: string, params: unknown) => Promise<unknown>;
  emitHook?: (event: string, payload: unknown) => Promise<unknown> | unknown;
}

export interface PluginManagerOptions {
  bridge?: PluginHostBridge;
  now?: () => number;
}

export class PluginManager {
  private readonly db: DatabaseSync;
  private readonly bridge: PluginHostBridge;
  private readonly now: () => number;

  constructor(db: DatabaseSync, options: PluginManagerOptions = {}) {
    this.db = db;
    this.bridge = options.bridge ?? {};
    this.now = options.now ?? (() => Date.now());
    initPluginTables(db);
  }

  getMeta(): PluginMetaResponse {
    return {
      apiVersion: PLUGIN_API_VERSION,
      supportedCapabilities: ALL_PLUGIN_CAPABILITIES,
      isolationMode: 'worker-threads-vm',
      defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
      maxTimeoutMs: MAX_TIMEOUT_MS,
      maxMemoryMb: MAX_MEMORY_MB,
      maxOutputBytes: MAX_OUTPUT_BYTES,
    };
  }

  private mapPlugin(r: Record<string, unknown>): PluginRecord {
    return {
      id: String(r.id),
      projectId: r.project_id ? String(r.project_id) : null,
      manifest: parseJson<PluginManifest>(r.manifest_json, {
        id: String(r.id),
        name: String(r.id),
        version: '0.0.0',
        description: '',
        apiVersion: PLUGIN_API_VERSION,
        capabilities: [],
      }),
      codeDigest: String(r.code_digest),
      status: r.status as PluginStatus,
      health: r.health as PluginHealth,
      requestedCapabilities: parseJson<PluginCapability[]>(r.requested_capabilities_json, []),
      approvedCapabilities: parseJson<PluginCapability[]>(r.approved_capabilities_json, []),
      approvedScope: parseJson<PluginPermissionScope>(r.approved_scope_json, {}),
      enabled: Boolean(r.enabled),
      installedBy: String(r.installed_by),
      approvedBy: r.approved_by ? String(r.approved_by) : null,
      approvedAt: r.approved_at !== null && r.approved_at !== undefined ? Number(r.approved_at) : null,
      decisionNote: r.decision_note ? String(r.decision_note) : null,
      lastError: r.last_error ? String(r.last_error) : null,
      lastInvokedAt: r.last_invoked_at !== null && r.last_invoked_at !== undefined ? Number(r.last_invoked_at) : null,
      lastDurationMs: r.last_duration_ms !== null && r.last_duration_ms !== undefined ? Number(r.last_duration_ms) : null,
      invocationCount: Number(r.invocation_count ?? 0),
      errorCount: Number(r.error_count ?? 0),
      timeoutCount: Number(r.timeout_count ?? 0),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  private mapAudit(r: Record<string, unknown>): PluginAuditEntry {
    return {
      seq: Number(r.seq),
      id: String(r.id),
      pluginId: String(r.plugin_id),
      projectId: r.project_id ? String(r.project_id) : null,
      actor: String(r.actor),
      action: String(r.action),
      status: r.status as PluginAuditEntry['status'],
      capability: r.capability ? (String(r.capability) as PluginCapability) : null,
      detail: String(r.detail),
      durationMs: r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : null,
      createdAt: Number(r.created_at),
    };
  }

  private logAudit(entry: {
    pluginId: string;
    projectId: string | null;
    actor: string;
    action: string;
    status: PluginAuditEntry['status'];
    capability?: PluginCapability | null;
    detail: string;
    durationMs?: number | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO plugin_audit_log (id, plugin_id, project_id, actor, action, status, capability, detail, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        entry.pluginId,
        entry.projectId,
        entry.actor,
        entry.action,
        entry.status,
        entry.capability ?? null,
        redactText(entry.detail).slice(0, 1000),
        entry.durationMs ?? null,
        this.now(),
      );
  }

  private getRow(pluginId: string): Record<string, unknown> {
    const row = this.db.prepare('SELECT * FROM plugins WHERE id = ?').get(pluginId) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      throw new PluginError(404, 'PLUGIN_NOT_FOUND', `Plugin not found: ${pluginId}`);
    }
    return row;
  }

  installPlugin(req: InstallPluginRequest, actor = 'host'): PluginRecord {
    const manifest = normalizeManifest(req.manifest);
    const code = typeof req.entrypointCode === 'string' ? req.entrypointCode : '';
    if (!code.trim()) {
      throw new PluginError(400, 'INVALID_ENTRYPOINT', 'Plugin entrypointCode is required');
    }
    if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) {
      throw new PluginError(400, 'CODE_TOO_LARGE', `Entrypoint code exceeds ${MAX_CODE_BYTES} bytes`);
    }

    const exists = this.db.prepare('SELECT id FROM plugins WHERE id = ?').get(manifest.id) as { id?: string } | undefined;
    if (exists) {
      throw new PluginError(409, 'PLUGIN_EXISTS', `Plugin "${manifest.id}" is already installed`);
    }

    const codeDigest = `sha256:${sha256Hex(code)}`;
    const now = this.now();
    this.db
      .prepare(
        `INSERT INTO plugins (
           id, project_id, manifest_json, entrypoint_code, code_digest, status, health,
           requested_capabilities_json, approved_capabilities_json, approved_scope_json,
           enabled, installed_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'pending-approval', 'unknown', ?, '[]', '{}', 0, ?, ?, ?)`,
      )
      .run(
        manifest.id,
        req.projectId ?? null,
        JSON.stringify(manifest),
        code,
        codeDigest,
        JSON.stringify(manifest.capabilities),
        actor,
        now,
        now,
      );

    this.logAudit({
      pluginId: manifest.id,
      projectId: req.projectId ?? null,
      actor,
      action: 'plugin.installed',
      status: 'ok',
      detail: `Installed ${manifest.name}@${manifest.version} (api ${manifest.apiVersion}) in pending-approval; requested=[${manifest.capabilities.join(', ')}]`,
    });

    return this.getPlugin(manifest.id);
  }

  listPlugins(projectId?: string | null): PluginRecord[] {
    const rows = (
      projectId
        ? this.db
            .prepare('SELECT * FROM plugins WHERE project_id = ? OR project_id IS NULL ORDER BY created_at DESC')
            .all(projectId)
        : this.db.prepare('SELECT * FROM plugins ORDER BY created_at DESC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPlugin(r));
  }

  getPlugin(pluginId: string): PluginRecord {
    return this.mapPlugin(this.getRow(pluginId));
  }

  approvePermissions(pluginId: string, req: ApprovePluginPermissionsRequest, actor = 'host'): PluginRecord {
    const row = this.getRow(pluginId);
    const plugin = this.mapPlugin(row);
    const now = this.now();

    if (req.decision === 'deny') {
      this.db
        .prepare(
          `UPDATE plugins
           SET status = 'denied', enabled = 0, approved_capabilities_json = '[]', approved_scope_json = '{}',
               approved_by = ?, approved_at = ?, decision_note = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(actor, now, req.note ? redactText(req.note.trim()).slice(0, 300) : null, now, pluginId);

      this.logAudit({
        pluginId,
        projectId: plugin.projectId,
        actor,
        action: 'permissions.denied',
        status: 'denied',
        detail: req.note ? `Denied: ${req.note}` : 'Host denied plugin permission request',
      });
      return this.getPlugin(pluginId);
    }

    const requestedSet = new Set(plugin.requestedCapabilities);
    const toApprove = req.capabilities ?? plugin.requestedCapabilities;
    const approved: PluginCapability[] = [];
    for (const cap of toApprove) {
      if (!CAPABILITY_SET.has(cap) || !requestedSet.has(cap)) {
        throw new PluginError(
          400,
          'UNREQUESTED_CAPABILITY',
          `Cannot approve capability "${cap}" that was not declared in plugin manifest`,
        );
      }
      if (!approved.includes(cap)) approved.push(cap);
    }

    const scope: PluginPermissionScope = {
      allowedPaths: (req.scope?.allowedPaths ?? plugin.manifest.scope?.allowedPaths ?? [])
        .map((p) => normalizeRelPath(String(p).trim()))
        .filter(Boolean),
      allowedHosts: (req.scope?.allowedHosts ?? plugin.manifest.scope?.allowedHosts ?? [])
        .map((h) => String(h).trim().toLowerCase())
        .filter(Boolean),
      allowedCommands: (req.scope?.allowedCommands ?? plugin.manifest.scope?.allowedCommands ?? [])
        .map((c) => String(c).trim())
        .filter(Boolean),
    };

    const nextStatus: PluginStatus = plugin.enabled ? 'enabled' : 'approved';
    this.db
      .prepare(
        `UPDATE plugins
         SET status = ?, approved_capabilities_json = ?, approved_scope_json = ?,
             approved_by = ?, approved_at = ?, decision_note = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextStatus,
        JSON.stringify(approved),
        JSON.stringify(scope),
        actor,
        now,
        req.note ? redactText(req.note.trim()).slice(0, 300) : null,
        now,
        pluginId,
      );

    this.logAudit({
      pluginId,
      projectId: plugin.projectId,
      actor,
      action: 'permissions.approved',
      status: 'ok',
      detail: `Approved capabilities=[${approved.join(', ')}] (requested=[${plugin.requestedCapabilities.join(', ')}])`,
    });
    return this.getPlugin(pluginId);
  }

  revokePermissions(pluginId: string, req: RevokePluginPermissionsRequest = {}, actor = 'host'): PluginRecord {
    const plugin = this.getPlugin(pluginId);
    const revokeSet = req.capabilities ? new Set(req.capabilities) : new Set(plugin.approvedCapabilities);
    const remaining = plugin.approvedCapabilities.filter((c) => !revokeSet.has(c));
    const shouldDisable = remaining.length === 0 && plugin.requestedCapabilities.length > 0;
    const now = this.now();

    this.db
      .prepare(
        `UPDATE plugins
         SET approved_capabilities_json = ?, enabled = CASE WHEN ? THEN 0 ELSE enabled END,
             status = CASE WHEN ? THEN 'disabled' ELSE status END, updated_at = ?
         WHERE id = ?`,
      )
      .run(JSON.stringify(remaining), shouldDisable ? 1 : 0, shouldDisable ? 1 : 0, now, pluginId);

    this.logAudit({
      pluginId,
      projectId: plugin.projectId,
      actor,
      action: 'permissions.revoked',
      status: 'ok',
      detail: `Revoked=[${[...revokeSet].join(', ')}] remaining=[${remaining.join(', ')}]${req.reason ? ` (${req.reason})` : ''}`,
    });
    return this.getPlugin(pluginId);
  }

  enablePlugin(pluginId: string, actor = 'host'): PluginRecord {
    const plugin = this.getPlugin(pluginId);
    if (plugin.status === 'pending-approval') {
      throw new PluginError(
        403,
        'APPROVAL_REQUIRED',
        'Plugin permissions must be explicitly approved by host before enabling',
      );
    }
    if (plugin.status === 'denied') {
      throw new PluginError(403, 'PLUGIN_DENIED', 'Denied plugin cannot be enabled without re-approval');
    }

    const now = this.now();
    this.db
      .prepare(`UPDATE plugins SET enabled = 1, status = 'enabled', updated_at = ? WHERE id = ?`)
      .run(now, pluginId);
    this.logAudit({
      pluginId,
      projectId: plugin.projectId,
      actor,
      action: 'plugin.enabled',
      status: 'ok',
      detail: `Enabled plugin ${plugin.id}@${plugin.manifest.version}`,
    });
    return this.getPlugin(pluginId);
  }

  disablePlugin(pluginId: string, actor = 'host'): PluginRecord {
    const plugin = this.getPlugin(pluginId);
    const now = this.now();
    this.db
      .prepare(`UPDATE plugins SET enabled = 0, status = 'disabled', updated_at = ? WHERE id = ?`)
      .run(now, pluginId);
    this.logAudit({
      pluginId,
      projectId: plugin.projectId,
      actor,
      action: 'plugin.disabled',
      status: 'ok',
      detail: `Disabled plugin ${plugin.id}`,
    });
    return this.getPlugin(pluginId);
  }

  removePlugin(pluginId: string, actor = 'host'): { removed: true; id: string } {
    const plugin = this.getPlugin(pluginId);
    this.db.prepare('DELETE FROM plugins WHERE id = ?').run(pluginId);
    this.logAudit({
      pluginId,
      projectId: plugin.projectId,
      actor,
      action: 'plugin.removed',
      status: 'ok',
      detail: `Removed plugin ${plugin.id}@${plugin.manifest.version}`,
    });
    return { removed: true, id: pluginId };
  }

  listAudit(opts: { pluginId?: string; limit?: number } = {}): PluginAuditEntry[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)));
    const rows = (
      opts.pluginId
        ? this.db
            .prepare('SELECT * FROM plugin_audit_log WHERE plugin_id = ? ORDER BY seq DESC LIMIT ?')
            .all(opts.pluginId, limit)
        : this.db.prepare('SELECT * FROM plugin_audit_log ORDER BY seq DESC LIMIT ?').all(limit)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAudit(r));
  }

  private async handleBridgeCall(
    plugin: PluginRecord,
    capability: string,
    method: string,
    args: unknown,
    actor: string,
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
    if (!CAPABILITY_SET.has(capability)) {
      this.logAudit({
        pluginId: plugin.id,
        projectId: plugin.projectId,
        actor,
        action: 'bridge.denied',
        status: 'denied',
        detail: `Unknown capability requested: ${capability}.${method}`,
      });
      return { ok: false, error: `Unknown capability: ${capability}` };
    }

    const cap = capability as PluginCapability;
    if (!plugin.approvedCapabilities.includes(cap)) {
      this.logAudit({
        pluginId: plugin.id,
        projectId: plugin.projectId,
        actor,
        action: 'bridge.denied',
        status: 'denied',
        capability: cap,
        detail: `Capability "${cap}" is not approved for plugin "${plugin.id}"`,
      });
      return { ok: false, error: `Permission denied: capability "${cap}" is not approved` };
    }

    const obj = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    try {
      if (cap === 'read-files' && method === 'read') {
        const filePath = String(obj.path ?? '');
        if (!pathMatchesAllowed(filePath, plugin.approvedScope.allowedPaths)) {
          return { ok: false, error: `Path "${filePath}" is outside approved allowedPaths` };
        }
        if (!this.bridge.readFile) {
          return { ok: false, error: 'Host readFile bridge is unavailable' };
        }
        const value = await this.bridge.readFile(filePath);
        return { ok: true, value: redactText(String(value)) };
      }

      if (cap === 'write-files' && method === 'write') {
        const filePath = String(obj.path ?? '');
        if (!pathMatchesAllowed(filePath, plugin.approvedScope.allowedPaths)) {
          return { ok: false, error: `Path "${filePath}" is outside approved allowedPaths` };
        }
        if (!this.bridge.writeFile) {
          return { ok: false, error: 'Host writeFile bridge is unavailable' };
        }
        await this.bridge.writeFile(filePath, String(obj.content ?? ''));
        return { ok: true, value: { written: true, path: filePath } };
      }

      if (cap === 'run-commands' && method === 'exec') {
        const command = String(obj.command ?? '');
        if (!commandMatchesAllowed(command, plugin.approvedScope.allowedCommands)) {
          return { ok: false, error: `Command "${command}" is not in approved allowedCommands` };
        }
        if (!this.bridge.runCommand) {
          return { ok: false, error: 'Host runCommand bridge is unavailable' };
        }
        const cmdArgs = Array.isArray(obj.args) ? obj.args.map((a) => String(a)) : [];
        const res = await this.bridge.runCommand(command, cmdArgs);
        return {
          ok: true,
          value: {
            exitCode: res.exitCode,
            stdout: redactText(res.stdout).slice(0, 16_384),
            stderr: redactText(res.stderr).slice(0, 16_384),
          },
        };
      }

      if (cap === 'network' && method === 'fetch') {
        const url = String(obj.url ?? '');
        if (!hostMatchesAllowed(url, plugin.approvedScope.allowedHosts)) {
          return { ok: false, error: `URL "${url}" is not in approved allowedHosts` };
        }
        if (!this.bridge.httpRequest) {
          return { ok: false, error: 'Host network bridge is unavailable' };
        }
        const res = await this.bridge.httpRequest(url, String(obj.method ?? 'GET'));
        return { ok: true, value: { status: res.status, body: redactText(res.body).slice(0, 16_384) } };
      }

      if (cap === 'mcp-proxy' && method === 'call') {
        if (!this.bridge.mcpCall) {
          return { ok: false, error: 'Host MCP proxy bridge is unavailable' };
        }
        const res = await this.bridge.mcpCall(String(obj.server ?? ''), String(obj.tool ?? ''), obj.params ?? {});
        return { ok: true, value: redactValue(res) };
      }

      if (cap === 'hooks' && method === 'emit') {
        if (!this.bridge.emitHook) {
          return { ok: false, error: 'Host hook bridge is unavailable' };
        }
        const res = await this.bridge.emitHook(String(obj.event ?? ''), obj.payload ?? {});
        return { ok: true, value: redactValue(res) };
      }

      return { ok: false, error: `Unsupported bridge method ${cap}.${method}` };
    } catch (err) {
      return { ok: false, error: redactText(err instanceof Error ? err.message : String(err)) };
    }
  }

  async invokePlugin(pluginId: string, req: InvokePluginRequest, actor = 'host'): Promise<InvokePluginResponse> {
    const row = this.getRow(pluginId);
    const plugin = this.mapPlugin(row);
    const handler = String(req.handler ?? '').trim();
    if (!handler) {
      throw new PluginError(400, 'INVALID_HANDLER', 'handler name is required');
    }

    if (!plugin.enabled || plugin.status !== 'enabled') {
      this.logAudit({
        pluginId,
        projectId: plugin.projectId,
        actor,
        action: 'plugin.invoke',
        status: 'denied',
        detail: `Blocked invocation of "${handler}" while plugin status is "${plugin.status}"`,
      });
      throw new PluginError(
        403,
        'PLUGIN_NOT_ENABLED',
        `Plugin "${pluginId}" must be approved and enabled before invoking (status: ${plugin.status})`,
      );
    }

    if (req.requiredCapability && !plugin.approvedCapabilities.includes(req.requiredCapability)) {
      this.logAudit({
        pluginId,
        projectId: plugin.projectId,
        actor,
        action: 'plugin.invoke',
        status: 'denied',
        capability: req.requiredCapability,
        detail: `Blocked invocation of "${handler}": missing approved capability "${req.requiredCapability}"`,
      });
      throw new PluginError(
        403,
        'CAPABILITY_DENIED',
        `Plugin "${pluginId}" lacks approved capability "${req.requiredCapability}"`,
      );
    }

    const timeoutMs = Math.max(
      MIN_TIMEOUT_MS,
      Math.min(MAX_TIMEOUT_MS, Math.round(req.timeoutMs ?? plugin.manifest.timeoutMs ?? DEFAULT_TIMEOUT_MS)),
    );
    const maxMemoryMb = Math.max(16, Math.min(MAX_MEMORY_MB, Math.round(plugin.manifest.maxMemoryMb ?? DEFAULT_MEMORY_MB)));
    const code = String(row.entrypoint_code);
    const startedAt = this.now();
    const bridgeCalls: InvokePluginResponse['bridgeCalls'] = [];

    const outcome = await new Promise<{
      ok: boolean;
      result?: unknown;
      error?: string;
      code?: string;
      timedOut: boolean;
    }>((resolve) => {
      let settled = false;
      const finish = (res: { ok: boolean; result?: unknown; error?: string; code?: string; timedOut: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };

      const worker = new Worker(WORKER_BOOTSTRAP, {
        eval: true,
        env: {}, // Never leak host process.env secrets to untrusted workers
        workerData: {
          pluginId: plugin.id,
          apiVersion: PLUGIN_API_VERSION,
          code,
          handler,
          input: req.input ?? null,
          timeoutMs,
          maxOutputBytes: MAX_OUTPUT_BYTES,
        },
        resourceLimits: {
          maxOldGenerationSizeMb: maxMemoryMb,
          maxYoungGenerationSizeMb: Math.max(8, Math.floor(maxMemoryMb / 4)),
          stackSizeMb: 4,
        },
      });

      const timer = setTimeout(() => {
        void worker.terminate();
        finish({
          ok: false,
          code: 'PLUGIN_TIMEOUT',
          error: `Plugin execution timed out after ${timeoutMs}ms and worker was terminated`,
          timedOut: true,
        });
      }, timeoutMs);
      timer.unref?.();

      worker.on('message', (msg: Record<string, unknown>) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'bridge-request') {
          const callId = msg.callId;
          const capability = String(msg.capability ?? '');
          const method = String(msg.method ?? '');
          void this.handleBridgeCall(plugin, capability, method, msg.args, actor).then((res) => {
            bridgeCalls.push({
              capability: (CAPABILITY_SET.has(capability) ? capability : 'hooks') as PluginCapability,
              method,
              status: res.ok ? 'allowed' : 'denied',
            });
            try {
              worker.postMessage({
                type: 'bridge-response',
                callId,
                ok: res.ok,
                ...(res.ok ? { value: res.value } : { error: res.error }),
              });
            } catch {
              // Worker already terminated
            }
          });
          return;
        }
        if (msg.type === 'result') {
          void worker.terminate();
          if (msg.ok) {
            finish({ ok: true, result: redactValue(msg.value), timedOut: false });
          } else {
            finish({
              ok: false,
              code: msg.code ? String(msg.code) : 'PLUGIN_RUNTIME_ERROR',
              error: redactText(String(msg.error ?? 'Plugin failed')),
              timedOut: false,
            });
          }
        }
      });

      worker.on('error', (err) => {
        finish({
          ok: false,
          code: 'WORKER_ERROR',
          error: redactText(err.message || 'Plugin worker error'),
          timedOut: false,
        });
      });

      worker.on('exit', (exitCode) => {
        if (!settled) {
          finish({
            ok: false,
            code: 'WORKER_EXITED',
            error: `Plugin worker exited unexpectedly (code ${exitCode})`,
            timedOut: false,
          });
        }
      });
    });

    const durationMs = Math.max(0, this.now() - startedAt);
    const nextHealth: PluginHealth = outcome.ok ? 'healthy' : outcome.timedOut ? 'degraded' : 'error';

    this.db
      .prepare(
        `UPDATE plugins
         SET health = ?, last_error = ?, last_invoked_at = ?, last_duration_ms = ?,
             invocation_count = invocation_count + 1,
             error_count = error_count + ?,
             timeout_count = timeout_count + ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextHealth,
        outcome.ok ? null : outcome.error ?? 'Unknown error',
        this.now(),
        durationMs,
        outcome.ok ? 0 : 1,
        outcome.timedOut ? 1 : 0,
        this.now(),
        pluginId,
      );

    this.logAudit({
      pluginId,
      projectId: plugin.projectId,
      actor,
      action: 'plugin.invoke',
      status: outcome.ok ? 'ok' : outcome.timedOut ? 'timeout' : 'error',
      capability: req.requiredCapability ?? null,
      detail: outcome.ok
        ? `Invoked ${handler} (${durationMs}ms, bridgeCalls=${bridgeCalls.length})`
        : `Failed ${handler}: ${outcome.error ?? outcome.code ?? 'error'}`,
      durationMs,
    });

    return {
      ok: outcome.ok,
      pluginId,
      handler,
      ...(outcome.ok ? { result: outcome.result } : { error: outcome.error, code: outcome.code }),
      durationMs,
      timedOut: outcome.timedOut,
      bridgeCalls,
      health: nextHealth,
    };
  }
}
