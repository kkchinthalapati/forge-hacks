import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AllowedScreenshotMime,
  CreateBrowserTabRequest,
  CreateDesignFeedbackRequest,
  DesignFeedbackAnnotation,
  DesignFeedbackStatus,
  DesktopDiagnosticsReport,
  DiagnosticCheck,
  ElementBoundingRect,
  PreviewBrowserTab,
  PreviewLogStream,
  PreviewLogsPollResponse,
  PreviewStalenessInfo,
  ReadinessProbeResult,
  RedactedLogEntry,
  SafeLocalUrlResult,
  StartupRecoveryStatus,
  UpdateBrowserTabRequest,
} from '../../../../packages/protocol/src/previewDesign.ts';
import { redactText } from '../runtime/redact.ts';

export const ALLOWED_SCREENSHOT_MIMES: readonly AllowedScreenshotMime[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
];
const ALLOWED_MIME_SET = new Set<string>(ALLOWED_SCREENSHOT_MIMES);
export const MAX_SCREENSHOT_BYTES = 1_500_000;
const MAX_DOM_SNIPPET_CHARS = 4_000;
const MAX_NOTE_CHARS = 4_000;
const MAX_SELECTOR_CHARS = 512;
const DEFAULT_MAX_LOG_ENTRIES = 500;
const DEFAULT_MAX_LINE_LENGTH = 4_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;

export class PreviewDesignError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'PreviewDesignError';
    this.statusCode = statusCode;
  }
}

/**
 * Strictly validates that a preview browser URL uses HTTP on localhost or 127.0.0.1 only.
 * Rejects external hosts, https/file/javascript/data schemes, userinfo tricks, and non-loopback IPs.
 */
export function validateSafeLocalUrl(rawUrl: string): SafeLocalUrlResult {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { valid: false, error: 'URL is required.' };
  }
  const trimmed = rawUrl.trim();
  if (/[\r\n\0]/.test(trimmed)) {
    return { valid: false, error: 'URL contains invalid control characters.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'URL is not a valid absolute URL.' };
  }
  if (parsed.protocol !== 'http:') {
    return {
      valid: false,
      error: `Only http://localhost or http://127.0.0.1 URLs are allowed (got protocol "${parsed.protocol}").`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      valid: false,
      error: 'URLs containing embedded credentials are not allowed.',
    };
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== 'localhost' && hostname !== '127.0.0.1') {
    return {
      valid: false,
      error: `Host "${parsed.hostname}" is blocked. Only localhost and 127.0.0.1 are permitted.`,
    };
  }
  const port = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      valid: false,
      error: `Invalid port number "${parsed.port}".`,
    };
  }
  return {
    valid: true,
    normalizedUrl: parsed.toString(),
    hostname,
    port,
  };
}

function assertSafeLocalUrl(rawUrl: string): string {
  const result = validateSafeLocalUrl(rawUrl);
  if (!result.valid || !result.normalizedUrl) {
    throw new PreviewDesignError(400, result.error ?? 'Invalid localhost URL.');
  }
  return result.normalizedUrl;
}

function validateScreenshot(
  dataUrl: string | null | undefined,
  consent: boolean,
  maxBytes: number,
): { dataUrl: string | null; mime: AllowedScreenshotMime | null; bytes: number | null } {
  if (dataUrl === null || dataUrl === undefined || dataUrl === '') {
    return { dataUrl: null, mime: null, bytes: null };
  }
  if (consent !== true) {
    throw new PreviewDesignError(
      400,
      'Screenshot data URLs are accepted only with explicit screenshotConsent: true.',
    );
  }
  if (typeof dataUrl !== 'string') {
    throw new PreviewDesignError(400, 'Screenshot must be a base64 data URL string.');
  }
  const match = dataUrl.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    throw new PreviewDesignError(
      400,
      'Invalid screenshot format. Expected a base64 data URL (image/png, image/jpeg, or image/webp).',
    );
  }
  const mime = match[1]!.trim().toLowerCase();
  if (!ALLOWED_MIME_SET.has(mime)) {
    throw new PreviewDesignError(
      400,
      `Unsupported screenshot MIME type "${mime}". Allowed types: ${ALLOWED_SCREENSHOT_MIMES.join(', ')}.`,
    );
  }
  const base64Body = match[2]!.replace(/\s+/g, '');
  if (!base64Body) {
    throw new PreviewDesignError(400, 'Screenshot payload is empty.');
  }
  // Quick upper-bound check before allocating buffer
  const estimatedBytes = Math.floor((base64Body.length * 3) / 4);
  if (estimatedBytes > maxBytes + 4) {
    throw new PreviewDesignError(
      400,
      `Screenshot exceeds maximum allowed size of ${maxBytes} bytes.`,
    );
  }
  const decoded = Buffer.from(base64Body, 'base64');
  if (decoded.byteLength === 0) {
    throw new PreviewDesignError(400, 'Screenshot decoded to 0 bytes.');
  }
  if (decoded.byteLength > maxBytes) {
    throw new PreviewDesignError(
      400,
      `Screenshot size (${decoded.byteLength} bytes) exceeds maximum allowed size of ${maxBytes} bytes.`,
    );
  }
  return {
    dataUrl: `data:${mime};base64,${base64Body}`,
    mime: mime as AllowedScreenshotMime,
    bytes: decoded.byteLength,
  };
}

function sanitizeBoundingRect(rect: ElementBoundingRect | null | undefined): ElementBoundingRect | null {
  if (!rect || typeof rect !== 'object') return null;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const width = Number(rect.width);
  const height = Number(rect.height);
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return null;
  if (width < 0 || height < 0) return null;
  return {
    x: Math.round(x * 100) / 100,
    y: Math.round(y * 100) / 100,
    width: Math.round(width * 100) / 100,
    height: Math.round(height * 100) / 100,
  };
}

function parseBoundingRect(raw: unknown): ElementBoundingRect | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return sanitizeBoundingRect(JSON.parse(raw) as ElementBoundingRect);
  } catch {
    return null;
  }
}

export interface BoundedRedactedLogBufferOptions {
  maxEntries?: number;
  maxLineLength?: number;
  extraLiterals?: readonly string[];
}

/**
 * Fixed-capacity live log buffer with automatic secret redaction and monotonic seq cursor polling.
 */
export class BoundedRedactedLogBuffer {
  readonly maxEntries: number;
  private readonly maxLineLength: number;
  private readonly extraLiterals: readonly string[];
  private readonly entries: RedactedLogEntry[] = [];
  private seqCounter = 0;

  constructor(opts: BoundedRedactedLogBufferOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? DEFAULT_MAX_LOG_ENTRIES));
    this.maxLineLength = Math.max(64, Math.floor(opts.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH));
    this.extraLiterals = opts.extraLiterals ?? [];
  }

  get size(): number {
    return this.entries.length;
  }

  get latestSeq(): number {
    return this.seqCounter;
  }

  append(stream: PreviewLogStream, raw: string, timestamp = Date.now()): RedactedLogEntry[] {
    if (!raw) return [];
    const lines = String(raw).replace(/\r\n/g, '\n').split('\n');
    const added: RedactedLogEntry[] = [];
    for (let i = 0; i < lines.length; i++) {
      const part = lines[i]!;
      // Skip trailing empty segment produced by a terminating newline
      if (i === lines.length - 1 && part === '' && lines.length > 1) continue;
      const clipped = part.length > this.maxLineLength ? `${part.slice(0, this.maxLineLength)}…` : part;
      const redactedLine = redactText(clipped, this.extraLiterals);
      const entry: RedactedLogEntry = {
        seq: ++this.seqCounter,
        timestamp,
        stream,
        line: redactedLine,
        redacted: redactedLine !== clipped,
      };
      this.entries.push(entry);
      if (this.entries.length > this.maxEntries) {
        this.entries.splice(0, this.entries.length - this.maxEntries);
      }
      added.push(entry);
    }
    return added;
  }

  poll(sinceSeq = 0, limit = 200): {
    entries: RedactedLogEntry[];
    nextSeq: number;
    truncated: boolean;
    bufferSize: number;
    maxBufferSize: number;
  } {
    const cursor = Number.isFinite(sinceSeq) && sinceSeq > 0 ? Math.floor(sinceSeq) : 0;
    const maxItems = Math.max(1, Math.min(1000, Math.floor(limit || 200)));
    const first = this.entries[0];
    const truncated = Boolean(first && first.seq > cursor + 1);
    const matching = this.entries.filter((entry) => entry.seq > cursor);
    const slice = matching.slice(0, maxItems);
    const nextSeq = slice.length > 0 ? slice[slice.length - 1]!.seq : Math.max(cursor, this.seqCounter);
    return {
      entries: slice,
      nextSeq,
      truncated,
      bufferSize: this.entries.length,
      maxBufferSize: this.maxEntries,
    };
  }

  clear(): void {
    this.entries.length = 0;
  }
}

export interface DesktopDiagnosticsOptions {
  dataDir?: string | null;
  minNodeMajor?: number;
  startupRecovery?: Partial<StartupRecoveryStatus>;
  gitTimeoutMs?: number;
}

/**
 * Checks real host diagnostics: Node version, Git availability, writable data directory,
 * and honest startup recovery status.
 */
export function runDesktopDiagnostics(opts: DesktopDiagnosticsOptions = {}): DesktopDiagnosticsReport {
  const checkedAt = Date.now();
  const minNodeMajor = opts.minNodeMajor ?? 24;
  const nodeVersion = process.versions.node;
  const nodeMajor = Number(nodeVersion.split('.')[0] ?? '0');
  const nodeSupported = Number.isFinite(nodeMajor) && nodeMajor >= minNodeMajor;

  const checks: DiagnosticCheck[] = [
    {
      name: 'Node.js runtime',
      status: nodeSupported ? 'ok' : 'fail',
      detail: nodeSupported
        ? `Node.js ${nodeVersion} meets minimum v${minNodeMajor}+ requirement.`
        : `Node.js ${nodeVersion} is older than required v${minNodeMajor}+.`,
      value: nodeVersion,
    },
  ];

  let gitAvailable = false;
  let gitVersion: string | null = null;
  try {
    const out = execFileSync('git', ['--version'], {
      encoding: 'utf8',
      timeout: opts.gitTimeoutMs ?? 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim();
    gitAvailable = Boolean(out);
    gitVersion = out || null;
    checks.push({
      name: 'Git CLI',
      status: gitAvailable ? 'ok' : 'fail',
      detail: gitAvailable ? `Detected ${out}.` : 'Git returned empty version output.',
      value: gitVersion,
    });
  } catch (err) {
    checks.push({
      name: 'Git CLI',
      status: 'fail',
      detail: `Git is unavailable on PATH: ${err instanceof Error ? err.message : String(err)}`,
      value: null,
    });
  }

  const dataDir = opts.dataDir && opts.dataDir.trim() ? path.resolve(opts.dataDir.trim()) : null;
  let dataDirWritable = false;
  if (!dataDir) {
    checks.push({
      name: 'Data directory',
      status: 'warn',
      detail: 'No data directory configured for diagnostics probe.',
      value: null,
    });
  } else {
    const probeFile = path.join(dataDir, `.forge-diag-probe-${randomUUID()}`);
    try {
      if (!existsSync(dataDir)) {
        mkdirSync(dataDir, { recursive: true });
      }
      writeFileSync(probeFile, `probe:${checkedAt}`, 'utf8');
      unlinkSync(probeFile);
      dataDirWritable = true;
      checks.push({
        name: 'Data directory',
        status: 'ok',
        detail: `Writable probe succeeded at ${dataDir}.`,
        value: dataDir,
      });
    } catch (err) {
      try {
        if (existsSync(probeFile)) unlinkSync(probeFile);
      } catch {
        // ignore cleanup failure
      }
      checks.push({
        name: 'Data directory',
        status: 'fail',
        detail: `Data directory is not writable (${dataDir}): ${err instanceof Error ? err.message : String(err)}`,
        value: dataDir,
      });
    }
  }

  const startupRecovery: StartupRecoveryStatus = {
    recovered: opts.startupRecovery?.recovered ?? false,
    mode: opts.startupRecovery?.mode ?? 'unknown',
    lastRecoveryAt: opts.startupRecovery?.lastRecoveryAt ?? null,
    detail:
      opts.startupRecovery?.detail ??
      'No startup recovery telemetry was supplied by the host process.',
  };

  checks.push({
    name: 'Startup recovery',
    status:
      startupRecovery.mode === 'degraded'
        ? 'warn'
        : startupRecovery.mode === 'clean' || startupRecovery.mode === 'recovered'
          ? 'ok'
          : 'warn',
    detail: startupRecovery.detail,
    value: startupRecovery.mode,
  });

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');

  return {
    checkedAt,
    platform: process.platform,
    arch: process.arch,
    nodeVersion,
    nodeSupported,
    gitAvailable,
    gitVersion,
    dataDir,
    dataDirWritable,
    checks,
    startupRecovery,
    summary: hasFail ? 'fail' : hasWarn ? 'warn' : 'ok',
  };
}

/**
 * Creates idempotent SQLite tables for mission browser tabs and design feedback annotations.
 */
export function initPreviewDesignTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS preview_browser_tabs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      mission_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 0,
      order_index INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_preview_browser_tabs_worktree
      ON preview_browser_tabs (worktree_path, order_index, created_at);

    CREATE TABLE IF NOT EXISTS design_feedback_annotations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      mission_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      route TEXT,
      selector TEXT NOT NULL,
      tag_name TEXT,
      bounding_rect_json TEXT,
      dom_snippet TEXT,
      note TEXT NOT NULL,
      screenshot_data_url TEXT,
      screenshot_mime TEXT,
      screenshot_bytes INTEGER,
      screenshot_consent INTEGER NOT NULL DEFAULT 0,
      revision_digest TEXT,
      current_digest TEXT,
      branch_name TEXT,
      commit_hash TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      verification_invalidated INTEGER NOT NULL DEFAULT 0,
      repair_triggered INTEGER NOT NULL DEFAULT 0,
      repair_result_summary TEXT,
      author_id TEXT,
      author_name TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_design_feedback_task
      ON design_feedback_annotations (task_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_design_feedback_mission
      ON design_feedback_annotations (mission_id, created_at DESC);
  `);
}

function rowToTab(row: Record<string, unknown>): PreviewBrowserTab {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    missionId: String(row.mission_id),
    taskId: String(row.task_id),
    worktreePath: String(row.worktree_path),
    title: String(row.title),
    url: String(row.url),
    isActive: Number(row.is_active) === 1,
    orderIndex: Number(row.order_index),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function computeStaleFlag(revisionDigest: string | null, currentDigest: string | null): boolean {
  return Boolean(revisionDigest && currentDigest && revisionDigest !== currentDigest);
}

function rowToFeedback(row: Record<string, unknown>, liveCurrentDigest?: string | null): DesignFeedbackAnnotation {
  const revisionDigest = typeof row.revision_digest === 'string' && row.revision_digest ? row.revision_digest : null;
  const storedCurrentDigest = typeof row.current_digest === 'string' && row.current_digest ? row.current_digest : null;
  const currentDigest = liveCurrentDigest !== undefined ? (liveCurrentDigest || null) : storedCurrentDigest;
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    missionId: String(row.mission_id),
    taskId: String(row.task_id),
    worktreePath: String(row.worktree_path),
    route: typeof row.route === 'string' ? row.route : null,
    selector: String(row.selector),
    tagName: typeof row.tag_name === 'string' ? row.tag_name : null,
    boundingRect: parseBoundingRect(row.bounding_rect_json),
    domSnippet: typeof row.dom_snippet === 'string' ? row.dom_snippet : null,
    note: String(row.note),
    screenshotDataUrl: typeof row.screenshot_data_url === 'string' ? row.screenshot_data_url : null,
    screenshotMime:
      typeof row.screenshot_mime === 'string' && ALLOWED_MIME_SET.has(row.screenshot_mime)
        ? (row.screenshot_mime as AllowedScreenshotMime)
        : null,
    screenshotBytes: typeof row.screenshot_bytes === 'number' ? row.screenshot_bytes : null,
    screenshotConsent: Number(row.screenshot_consent) === 1,
    revisionDigest,
    currentDigest,
    stale: computeStaleFlag(revisionDigest, currentDigest),
    branchName: typeof row.branch_name === 'string' ? row.branch_name : null,
    commitHash: typeof row.commit_hash === 'string' ? row.commit_hash : null,
    status: String(row.status) as DesignFeedbackStatus,
    verificationInvalidated: Number(row.verification_invalidated) === 1,
    repairTriggered: Number(row.repair_triggered) === 1,
    repairResultSummary: typeof row.repair_result_summary === 'string' ? row.repair_result_summary : null,
    authorId: typeof row.author_id === 'string' ? row.author_id : null,
    authorName: typeof row.author_name === 'string' ? row.author_name : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export interface DesignFeedbackServiceOptions {
  maxLogEntries?: number;
  maxScreenshotBytes?: number;
  extraRedactionLiterals?: readonly string[];
  probeTimeoutMs?: number;
}

export class DesignFeedbackService {
  private readonly db: DatabaseSync;
  private readonly maxLogEntries: number;
  private readonly maxScreenshotBytes: number;
  private readonly extraRedactionLiterals: readonly string[];
  private readonly probeTimeoutMs: number;
  private readonly logBuffers = new Map<string, BoundedRedactedLogBuffer>();

  constructor(db: DatabaseSync, opts: DesignFeedbackServiceOptions = {}) {
    this.db = db;
    this.maxLogEntries = opts.maxLogEntries ?? DEFAULT_MAX_LOG_ENTRIES;
    this.maxScreenshotBytes = opts.maxScreenshotBytes ?? MAX_SCREENSHOT_BYTES;
    this.extraRedactionLiterals = opts.extraRedactionLiterals ?? [];
    this.probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    initPreviewDesignTables(this.db);
  }

  // ---- Browser tabs (persisted per worktree) ----

  listTabs(worktreePath: string): PreviewBrowserTab[] {
    if (!worktreePath || !worktreePath.trim()) {
      throw new PreviewDesignError(400, 'worktreePath is required.');
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM preview_browser_tabs
         WHERE worktree_path = ?
         ORDER BY order_index ASC, created_at ASC`,
      )
      .all(worktreePath.trim()) as Array<Record<string, unknown>>;
    return rows.map(rowToTab);
  }

  getTab(id: string): PreviewBrowserTab | null {
    const row = this.db
      .prepare('SELECT * FROM preview_browser_tabs WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? rowToTab(row) : null;
  }

  createTab(input: CreateBrowserTabRequest): PreviewBrowserTab {
    const normalizedUrl = assertSafeLocalUrl(input.url);
    const worktreePath = (input.worktreePath ?? '').trim();
    if (!worktreePath) throw new PreviewDesignError(400, 'worktreePath is required.');
    if (!input.projectId?.trim()) throw new PreviewDesignError(400, 'projectId is required.');
    if (!input.missionId?.trim()) throw new PreviewDesignError(400, 'missionId is required.');
    if (!input.taskId?.trim()) throw new PreviewDesignError(400, 'taskId is required.');

    const now = Date.now();
    const id = randomUUID();
    const activate = input.activate !== false;
    const countRow = this.db
      .prepare('SELECT COALESCE(MAX(order_index), -1) AS max_idx FROM preview_browser_tabs WHERE worktree_path = ?')
      .get(worktreePath) as { max_idx: number };
    const orderIndex = Number(countRow?.max_idx ?? -1) + 1;

    const u = new URL(normalizedUrl);
    const title = (input.title?.trim() || `${u.hostname}:${u.port || '80'}${u.pathname === '/' ? '' : u.pathname}`).slice(0, 120);

    if (activate) {
      this.db
        .prepare('UPDATE preview_browser_tabs SET is_active = 0, updated_at = ? WHERE worktree_path = ?')
        .run(now, worktreePath);
    }

    this.db
      .prepare(
        `INSERT INTO preview_browser_tabs (
          id, project_id, mission_id, task_id, worktree_path, title, url, is_active, order_index, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId.trim(),
        input.missionId.trim(),
        input.taskId.trim(),
        worktreePath,
        title,
        normalizedUrl,
        activate ? 1 : 0,
        orderIndex,
        now,
        now,
      );

    return this.getTab(id)!;
  }

  updateTab(id: string, patch: UpdateBrowserTabRequest): PreviewBrowserTab {
    const existing = this.getTab(id);
    if (!existing) throw new PreviewDesignError(404, `Browser tab not found: ${id}`);

    const nextUrl = patch.url !== undefined ? assertSafeLocalUrl(patch.url) : existing.url;
    const nextTitle = patch.title !== undefined ? (patch.title.trim() || existing.title).slice(0, 120) : existing.title;
    const nextOrder =
      patch.orderIndex !== undefined && Number.isInteger(patch.orderIndex) && patch.orderIndex >= 0
        ? patch.orderIndex
        : existing.orderIndex;
    const nextActive = patch.isActive !== undefined ? patch.isActive : existing.isActive;
    const now = Date.now();

    if (patch.isActive === true) {
      this.db
        .prepare('UPDATE preview_browser_tabs SET is_active = 0, updated_at = ? WHERE worktree_path = ? AND id != ?')
        .run(now, existing.worktreePath, id);
    }

    this.db
      .prepare(
        `UPDATE preview_browser_tabs
         SET title = ?, url = ?, is_active = ?, order_index = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextTitle, nextUrl, nextActive ? 1 : 0, nextOrder, now, id);

    return this.getTab(id)!;
  }

  deleteTab(id: string): { deleted: boolean } {
    const existing = this.getTab(id);
    if (!existing) return { deleted: false };
    this.db.prepare('DELETE FROM preview_browser_tabs WHERE id = ?').run(id);
    if (existing.isActive) {
      const next = this.db
        .prepare(
          `SELECT id FROM preview_browser_tabs
           WHERE worktree_path = ?
           ORDER BY order_index ASC, created_at ASC
           LIMIT 1`,
        )
        .get(existing.worktreePath) as { id: string } | undefined;
      if (next?.id) {
        this.db
          .prepare('UPDATE preview_browser_tabs SET is_active = 1, updated_at = ? WHERE id = ?')
          .run(Date.now(), next.id);
      }
    }
    return { deleted: true };
  }

  // ---- Live bounded redacted log buffers ----

  private getOrCreateLogBuffer(taskId: string): BoundedRedactedLogBuffer {
    const key = taskId.trim();
    if (!key) throw new PreviewDesignError(400, 'taskId is required.');
    let buf = this.logBuffers.get(key);
    if (!buf) {
      buf = new BoundedRedactedLogBuffer({
        maxEntries: this.maxLogEntries,
        extraLiterals: this.extraRedactionLiterals,
      });
      this.logBuffers.set(key, buf);
    }
    return buf;
  }

  appendLog(taskId: string, stream: PreviewLogStream, chunk: string): RedactedLogEntry[] {
    return this.getOrCreateLogBuffer(taskId).append(stream, chunk);
  }

  pollLogs(taskId: string, sinceSeq = 0, limit = 200): PreviewLogsPollResponse {
    const key = taskId.trim();
    if (!key) throw new PreviewDesignError(400, 'taskId is required.');
    const buf = this.logBuffers.get(key);
    if (!buf) {
      return {
        taskId: key,
        entries: [],
        nextSeq: Math.max(0, Math.floor(sinceSeq || 0)),
        truncated: false,
        bufferSize: 0,
        maxBufferSize: this.maxLogEntries,
      };
    }
    return {
      taskId: key,
      ...buf.poll(sinceSeq, limit),
    };
  }

  clearLogs(taskId: string): void {
    this.logBuffers.get(taskId.trim())?.clear();
  }

  // ---- Real HTTP readiness probe ----

  async probeReadiness(rawUrl: string, timeoutMs?: number): Promise<ReadinessProbeResult> {
    const normalizedUrl = assertSafeLocalUrl(rawUrl);
    const effectiveTimeout = Math.max(200, Math.min(15_000, Math.floor(timeoutMs ?? this.probeTimeoutMs)));
    const checkedAt = Date.now();
    const start = performance.now();
    try {
      const response = await fetch(normalizedUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(effectiveTimeout),
      });
      const latencyMs = Math.round((performance.now() - start) * 10) / 10;
      const contentType = response.headers.get('content-type');
      // Cancel body stream promptly so probe never hangs on streaming responses
      try {
        await response.body?.cancel();
      } catch {
        // ignore cancel errors
      }
      const ready = response.status >= 200 && response.status < 400;
      return {
        url: normalizedUrl,
        reachable: true,
        ready,
        statusCode: response.status,
        latencyMs,
        contentType,
        checkedAt,
        error: ready ? null : `Server responded with HTTP ${response.status}.`,
      };
    } catch (err) {
      return {
        url: normalizedUrl,
        reachable: false,
        ready: false,
        statusCode: null,
        latencyMs: Math.round((performance.now() - start) * 10) / 10,
        contentType: null,
        checkedAt,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // ---- Preview staleness calculation ----

  computeStaleness(input: {
    previewDigest?: string | null;
    currentDigest?: string | null;
    branchName?: string | null;
    commitHash?: string | null;
  }): PreviewStalenessInfo {
    const previewDigest = input.previewDigest?.trim() || null;
    const currentDigest = input.currentDigest?.trim() || null;
    const stale = computeStaleFlag(previewDigest, currentDigest);
    return {
      stale,
      previewDigest,
      currentDigest,
      branchName: input.branchName?.trim() || null,
      commitHash: input.commitHash?.trim() || null,
      reason: stale
        ? `Preview digest (${previewDigest}) differs from current worktree digest (${currentDigest}).`
        : null,
      checkedAt: Date.now(),
    };
  }

  // ---- Design feedback annotations ----

  createFeedback(
    input: CreateDesignFeedbackRequest,
    author?: { id?: string | null; name?: string | null },
  ): DesignFeedbackAnnotation {
    if (!input.projectId?.trim()) throw new PreviewDesignError(400, 'projectId is required.');
    if (!input.missionId?.trim()) throw new PreviewDesignError(400, 'missionId is required.');
    if (!input.taskId?.trim()) throw new PreviewDesignError(400, 'taskId is required.');
    if (!input.worktreePath?.trim()) throw new PreviewDesignError(400, 'worktreePath is required.');
    const selector = (input.selector ?? '').trim();
    if (!selector) throw new PreviewDesignError(400, 'Element CSS selector is required.');
    const note = (input.note ?? '').trim();
    if (!note) throw new PreviewDesignError(400, 'Feedback note is required.');

    const screenshotConsent = input.screenshotConsent === true;
    const screenshot = validateScreenshot(input.screenshotDataUrl, screenshotConsent, this.maxScreenshotBytes);

    const id = randomUUID();
    const now = Date.now();
    const safeSnippet = input.domSnippet
      ? redactText(String(input.domSnippet).slice(0, MAX_DOM_SNIPPET_CHARS), this.extraRedactionLiterals)
      : null;
    const safeNote = redactText(note.slice(0, MAX_NOTE_CHARS), this.extraRedactionLiterals);
    const boundingRect = sanitizeBoundingRect(input.boundingRect);
    const revisionDigest = input.revisionDigest?.trim() || null;
    const currentDigest = input.currentDigest?.trim() || revisionDigest;

    this.db
      .prepare(
        `INSERT INTO design_feedback_annotations (
          id, project_id, mission_id, task_id, worktree_path, route, selector, tag_name,
          bounding_rect_json, dom_snippet, note, screenshot_data_url, screenshot_mime,
          screenshot_bytes, screenshot_consent, revision_digest, current_digest,
          branch_name, commit_hash, status, verification_invalidated, repair_triggered,
          repair_result_summary, author_id, author_name, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId.trim(),
        input.missionId.trim(),
        input.taskId.trim(),
        input.worktreePath.trim(),
        input.route?.trim() || null,
        selector.slice(0, MAX_SELECTOR_CHARS),
        input.tagName?.trim()?.slice(0, 64) || null,
        boundingRect ? JSON.stringify(boundingRect) : null,
        safeSnippet,
        safeNote,
        screenshot.dataUrl,
        screenshot.mime,
        screenshot.bytes,
        screenshotConsent ? 1 : 0,
        revisionDigest,
        currentDigest,
        input.branchName?.trim() || null,
        input.commitHash?.trim() || null,
        'open',
        0,
        0,
        null,
        author?.id ?? null,
        author?.name ?? null,
        now,
        now,
      );

    return this.getFeedback(id, currentDigest)!;
  }

  getFeedback(id: string, liveCurrentDigest?: string | null): DesignFeedbackAnnotation | null {
    const row = this.db
      .prepare('SELECT * FROM design_feedback_annotations WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? rowToFeedback(row, liveCurrentDigest) : null;
  }

  listFeedback(filter: {
    taskId?: string;
    missionId?: string;
    projectId?: string;
    worktreePath?: string;
    currentDigest?: string | null;
  } = {}): DesignFeedbackAnnotation[] {
    const where: string[] = [];
    const params: Array<string> = [];
    if (filter.taskId?.trim()) {
      where.push('task_id = ?');
      params.push(filter.taskId.trim());
    }
    if (filter.missionId?.trim()) {
      where.push('mission_id = ?');
      params.push(filter.missionId.trim());
    }
    if (filter.projectId?.trim()) {
      where.push('project_id = ?');
      params.push(filter.projectId.trim());
    }
    if (filter.worktreePath?.trim()) {
      where.push('worktree_path = ?');
      params.push(filter.worktreePath.trim());
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM design_feedback_annotations ${clause} ORDER BY created_at DESC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => rowToFeedback(row, filter.currentDigest));
  }

  updateFeedbackStatus(id: string, status: DesignFeedbackStatus): DesignFeedbackAnnotation {
    const allowed = new Set<DesignFeedbackStatus>(['open', 'sent-to-repair', 'resolved', 'superseded']);
    if (!allowed.has(status)) {
      throw new PreviewDesignError(400, `Invalid feedback status "${status}".`);
    }
    const existing = this.getFeedback(id);
    if (!existing) throw new PreviewDesignError(404, `Design feedback annotation not found: ${id}`);
    this.db
      .prepare('UPDATE design_feedback_annotations SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, Date.now(), id);
    return this.getFeedback(id)!;
  }

  markRepairTriggered(
    id: string,
    opts: { verificationInvalidated?: boolean; repairTriggered?: boolean; summary?: string | null } = {},
  ): DesignFeedbackAnnotation {
    const existing = this.getFeedback(id);
    if (!existing) throw new PreviewDesignError(404, `Design feedback annotation not found: ${id}`);
    const verificationInvalidated = opts.verificationInvalidated !== false;
    const repairTriggered = opts.repairTriggered !== false;
    const summary = opts.summary
      ? redactText(String(opts.summary).slice(0, 1000), this.extraRedactionLiterals)
      : existing.repairResultSummary;
    this.db
      .prepare(
        `UPDATE design_feedback_annotations
         SET status = 'sent-to-repair',
             verification_invalidated = ?,
             repair_triggered = ?,
             repair_result_summary = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        verificationInvalidated ? 1 : 0,
        repairTriggered ? 1 : 0,
        summary,
        Date.now(),
        id,
      );
    return this.getFeedback(id)!;
  }

  deleteFeedback(id: string): { deleted: boolean } {
    const existing = this.getFeedback(id);
    if (!existing) return { deleted: false };
    this.db.prepare('DELETE FROM design_feedback_annotations WHERE id = ?').run(id);
    return { deleted: true };
  }
}
