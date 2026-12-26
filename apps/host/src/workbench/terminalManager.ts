import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type {
  CreateTerminalRequest,
  TerminalChunkDTO,
  TerminalMode,
  TerminalOrigin,
  TerminalOutputResponse,
  TerminalSessionDTO,
  TerminalStatus,
} from '../../../../packages/protocol/src/workbench.ts';
import { isInside, PathError } from '../fs/pathGuard.ts';
import { buildAgentEnv, redactText } from '../runtime/redact.ts';

interface PtyProcessLike {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): { dispose(): void } | void;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } | void;
}

interface NodePtyModuleLike {
  spawn(
    file: string,
    args: string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string>;
    },
  ): PtyProcessLike;
}

export class TerminalError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'TerminalError';
    this.statusCode = statusCode;
  }
}

interface ManagedTerminal {
  dto: TerminalSessionDTO;
  chunks: TerminalChunkDTO[];
  bufferBytes: number;
  truncated: boolean;
  seq: number;
  child: ChildProcess | null;
  pty: PtyProcessLike | null;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  finalized: boolean;
  stopPromise: Promise<void> | null;
}

const DEFAULT_MAX_SESSIONS = 20;
const DEFAULT_MAX_BUFFER_BYTES = 512 * 1024;
const DEFAULT_MAX_CHUNKS = 2000;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 28;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

async function tryLoadNodePty(): Promise<NodePtyModuleLike | null> {
  try {
    // Dynamic runtime specifier keeps TypeScript and CI free of optional native dependency failures.
    const moduleName = 'node-pty';
    const loaded = (await import(moduleName)) as unknown as {
      spawn?: NodePtyModuleLike['spawn'];
      default?: { spawn?: NodePtyModuleLike['spawn'] };
    };
    if (typeof loaded?.spawn === 'function') {
      return loaded as NodePtyModuleLike;
    }
    if (typeof loaded?.default?.spawn === 'function') {
      return loaded.default as NodePtyModuleLike;
    }
    return null;
  } catch {
    return null;
  }
}

function defaultShellSpec(): { file: string; ptyArgs: string[]; pipeArgs: string[]; label: string } {
  if (process.platform === 'win32') {
    const file = 'powershell.exe';
    return {
      file,
      ptyArgs: ['-NoLogo', '-NoProfile'],
      pipeArgs: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '-'],
      label: file,
    };
  }
  const file = process.env.SHELL && process.env.SHELL.trim() ? process.env.SHELL.trim() : '/bin/sh';
  return {
    file,
    ptyArgs: ['-l'],
    pipeArgs: [],
    label: file,
  };
}

function killWindowsTree(pid: number | null, fallbackKill: () => void, timeoutMs = 3000): Promise<void> {
  if (!pid) {
    fallbackKill();
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      fallbackKill();
      finish();
    }, timeoutMs);
    timer.unref?.();

    let killer: ChildProcess;
    try {
      killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      fallbackKill();
      finish();
      return;
    }
    killer.on('error', () => {
      fallbackKill();
      finish();
    });
    killer.on('close', () => finish());
  });
}

async function resolveSafeCwd(allowedRoots: readonly string[], requestedCwd?: string | null): Promise<string> {
  if (allowedRoots.length === 0) {
    throw new TerminalError(400, 'No project root provided for terminal session');
  }
  const realRoots = await Promise.all(allowedRoots.map((r) => realpath(r)));
  const primaryRoot = realRoots[0]!;
  let candidate: string;
  if (!requestedCwd || !requestedCwd.trim()) {
    candidate = primaryRoot;
  } else if (path.isAbsolute(requestedCwd)) {
    candidate = requestedCwd;
  } else {
    candidate = path.resolve(primaryRoot, requestedCwd);
  }
  let realCandidate: string;
  try {
    realCandidate = await realpath(candidate);
  } catch {
    throw new PathError('Terminal cwd does not exist');
  }
  if (!realRoots.some((root) => isInside(root, realCandidate))) {
    throw new PathError('Terminal cwd escapes the allowed project/worktree root');
  }
  const st = await stat(realCandidate);
  if (!st.isDirectory()) {
    throw new PathError('Terminal cwd must be a directory');
  }
  return realCandidate;
}

export interface TerminalManagerOptions {
  maxSessions?: number;
  maxBufferBytes?: number;
  maxChunks?: number;
  disablePty?: boolean;
}

export class TerminalManager extends EventEmitter<{
  output: [sessionId: string, chunk: TerminalChunkDTO];
  status: [session: TerminalSessionDTO];
}> {
  private readonly sessions = new Map<string, ManagedTerminal>();
  private readonly maxSessions: number;
  private readonly maxBufferBytes: number;
  private readonly maxChunks: number;
  private readonly disablePty: boolean;
  private ptyLoader: Promise<NodePtyModuleLike | null> | null = null;

  constructor(opts: TerminalManagerOptions = {}) {
    super();
    this.maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.maxBufferBytes = opts.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    this.maxChunks = opts.maxChunks ?? DEFAULT_MAX_CHUNKS;
    this.disablePty = opts.disablePty ?? false;
  }

  private getPtyModule(): Promise<NodePtyModuleLike | null> {
    if (this.disablePty) return Promise.resolve(null);
    if (!this.ptyLoader) {
      this.ptyLoader = tryLoadNodePty();
    }
    return this.ptyLoader;
  }

  private countActiveSessions(): number {
    let active = 0;
    for (const s of this.sessions.values()) {
      if (s.dto.status === 'running') active++;
    }
    return active;
  }

  private appendChunk(managed: ManagedTerminal, stream: TerminalChunkDTO['stream'], rawData: string): void {
    if (!rawData) return;
    const redacted = redactText(rawData);
    managed.seq += 1;
    const chunk: TerminalChunkDTO = {
      seq: managed.seq,
      stream,
      data: redacted,
      ts: Date.now(),
    };
    const bytes = Buffer.byteLength(redacted, 'utf8');
    managed.chunks.push(chunk);
    managed.bufferBytes += bytes;
    managed.dto.lastSeq = managed.seq;

    while (
      managed.chunks.length > this.maxChunks ||
      (managed.bufferBytes > this.maxBufferBytes && managed.chunks.length > 1)
    ) {
      const removed = managed.chunks.shift();
      if (removed) {
        managed.bufferBytes -= Buffer.byteLength(removed.data, 'utf8');
        managed.truncated = true;
      }
    }

    this.emit('output', managed.dto.id, chunk);
  }

  private finalize(
    managed: ManagedTerminal,
    status: TerminalStatus,
    exitCode: number | null,
    signal: string | null,
  ): void {
    if (managed.finalized) return;
    managed.finalized = true;
    managed.dto.status = status;
    managed.dto.exitCode = exitCode;
    managed.dto.signal = signal;
    managed.dto.endedAt = Date.now();
    managed.resolveExit();
    this.emit('status', { ...managed.dto });
  }

  async createSession(
    input: CreateTerminalRequest,
    allowedRoots: readonly string[],
    actor: { createdBy: string; allowShell?: boolean } = { createdBy: 'host', allowShell: true },
  ): Promise<TerminalSessionDTO> {
    if (actor.allowShell === false) {
      throw new TerminalError(403, 'Your role is not permitted to open terminal sessions');
    }
    if (!input.shellAccessConsent) {
      throw new TerminalError(403, 'Explicit shell access consent (shellAccessConsent: true) is required');
    }
    if (this.countActiveSessions() >= this.maxSessions) {
      throw new TerminalError(429, `Maximum concurrent terminal sessions (${this.maxSessions}) reached`);
    }

    const origin: TerminalOrigin = input.origin === 'agent' ? 'agent' : 'human';
    const cwd = await resolveSafeCwd(allowedRoots, input.cwd ?? input.worktreePath ?? allowedRoots[0]);
    const cols = clampInt(input.cols, 10, 500, DEFAULT_COLS);
    const rows = clampInt(input.rows, 5, 200, DEFAULT_ROWS);
    const shellSpec = defaultShellSpec();
    const id = `term_${randomUUID().slice(0, 12)}`;
    const title = (input.title?.trim() || `${origin === 'agent' ? 'Agent' : 'Shell'} ${this.sessions.size + 1}`).slice(0, 80);

    const extraEnv: Record<string, string> = {
      TERM: 'xterm-256color',
      FORGE_TERMINAL_ORIGIN: origin,
    };
    if (input.env) {
      for (const [k, v] of Object.entries(input.env)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
        if (k.toUpperCase().startsWith('FORGE_')) continue;
        extraEnv[k] = String(v);
      }
    }
    const env = buildAgentEnv(process.env, extraEnv);

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((res) => {
      resolveExit = res;
    });

    const ptyMod = await this.getPtyModule();
    let mode: TerminalMode = 'shell-pipe';
    let child: ChildProcess | null = null;
    let pty: PtyProcessLike | null = null;
    let pid: number | null = null;

    if (ptyMod) {
      try {
        pty = ptyMod.spawn(shellSpec.file, shellSpec.ptyArgs, {
          name: 'xterm-256color',
          cols,
          rows,
          cwd,
          env,
        });
        mode = 'pty';
        pid = pty.pid;
      } catch {
        pty = null;
        mode = 'shell-pipe';
      }
    }

    const dto: TerminalSessionDTO = {
      id,
      projectId: input.projectId,
      worktreePath: input.worktreePath ?? null,
      title,
      cwd,
      shell: shellSpec.label,
      origin,
      mode,
      status: 'running',
      pid,
      cols,
      rows,
      createdAt: Date.now(),
      endedAt: null,
      exitCode: null,
      signal: null,
      createdBy: actor.createdBy,
      lastSeq: 0,
      redacted: true,
    };

    const managed: ManagedTerminal = {
      dto,
      chunks: [],
      bufferBytes: 0,
      truncated: false,
      seq: 0,
      child: null,
      pty,
      exitPromise,
      resolveExit,
      finalized: false,
      stopPromise: null,
    };

    this.sessions.set(id, managed);

    if (pty) {
      pty.onData((data) => {
        this.appendChunk(managed, 'stdout', data);
      });
      pty.onExit(({ exitCode, signal }) => {
        const status: TerminalStatus = managed.stopPromise ? 'killed' : 'exited';
        this.finalize(managed, status, exitCode, signal !== undefined ? String(signal) : null);
      });
    } else {
      try {
        child = spawn(shellSpec.file, shellSpec.pipeArgs, {
          cwd,
          env,
          windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        this.appendChunk(managed, 'system', `Failed to start shell '${shellSpec.file}': ${(err as Error).message}\n`);
        this.finalize(managed, 'error', -1, null);
        return { ...managed.dto };
      }

      managed.child = child;
      managed.dto.pid = child.pid ?? null;

      child.stdout?.on('data', (buf: Buffer) => {
        this.appendChunk(managed, 'stdout', buf.toString('utf8'));
      });
      child.stderr?.on('data', (buf: Buffer) => {
        this.appendChunk(managed, 'stderr', buf.toString('utf8'));
      });
      child.stdin?.on('error', () => {
        // Ignore broken pipe when process exits concurrently with input write.
      });
      child.on('error', (err) => {
        this.appendChunk(managed, 'system', `Terminal error: ${err.message}\n`);
        this.finalize(managed, 'error', -1, null);
      });
      child.on('close', (code, signal) => {
        const status: TerminalStatus = managed.stopPromise ? 'killed' : 'exited';
        this.finalize(managed, status, code, signal);
      });
    }

    this.appendChunk(
      managed,
      'system',
      `[${origin}] Started ${shellSpec.label} in ${cwd} (mode: ${mode}${mode === 'shell-pipe' ? ', interactive pipe fallback' : ''})\n`,
    );
    this.emit('status', { ...managed.dto });
    return { ...managed.dto };
  }

  listSessions(projectId?: string): TerminalSessionDTO[] {
    const out: TerminalSessionDTO[] = [];
    for (const s of this.sessions.values()) {
      if (projectId && s.dto.projectId !== projectId) continue;
      out.push({ ...s.dto });
    }
    out.sort((a, b) => a.createdAt - b.createdAt);
    return out;
  }

  getSession(sessionId: string): TerminalSessionDTO | null {
    const managed = this.sessions.get(sessionId);
    return managed ? { ...managed.dto } : null;
  }

  readOutput(sessionId: string, sinceSeq = 0): TerminalOutputResponse {
    const managed = this.sessions.get(sessionId);
    if (!managed) throw new TerminalError(404, `Terminal session not found: ${sessionId}`);
    const cursor = Number.isFinite(sinceSeq) ? sinceSeq : 0;
    const chunks = managed.chunks.filter((c) => c.seq > cursor);
    return {
      sessionId: managed.dto.id,
      status: managed.dto.status,
      exitCode: managed.dto.exitCode,
      signal: managed.dto.signal,
      mode: managed.dto.mode,
      origin: managed.dto.origin,
      lastSeq: managed.seq,
      truncated: managed.truncated,
      chunks,
    };
  }

  writeInput(sessionId: string, data: string): void {
    const managed = this.sessions.get(sessionId);
    if (!managed) throw new TerminalError(404, `Terminal session not found: ${sessionId}`);
    if (managed.dto.status !== 'running') {
      throw new TerminalError(409, `Terminal session '${sessionId}' is not running (${managed.dto.status})`);
    }
    if (typeof data !== 'string') {
      throw new TerminalError(400, 'Terminal input must be a string');
    }
    if (data.length > 64_000) {
      throw new TerminalError(413, 'Terminal input chunk exceeds 64 KB limit');
    }
    if (managed.pty) {
      managed.pty.write(data);
    } else if (managed.child?.stdin && !managed.child.stdin.destroyed) {
      managed.child.stdin.write(data);
    } else {
      throw new TerminalError(409, 'Terminal stdin is closed');
    }
  }

  resize(sessionId: string, cols: number, rows: number): TerminalSessionDTO {
    const managed = this.sessions.get(sessionId);
    if (!managed) throw new TerminalError(404, `Terminal session not found: ${sessionId}`);
    const safeCols = clampInt(cols, 10, 500, managed.dto.cols);
    const safeRows = clampInt(rows, 5, 200, managed.dto.rows);
    managed.dto.cols = safeCols;
    managed.dto.rows = safeRows;
    if (managed.pty && managed.dto.status === 'running') {
      try {
        managed.pty.resize(safeCols, safeRows);
      } catch {
        // Ignore resize race on exiting PTY
      }
    }
    return { ...managed.dto };
  }

  async interrupt(sessionId: string): Promise<TerminalSessionDTO> {
    const managed = this.sessions.get(sessionId);
    if (!managed) throw new TerminalError(404, `Terminal session not found: ${sessionId}`);
    if (managed.dto.status !== 'running') return { ...managed.dto };

    if (managed.pty) {
      managed.pty.write('\x03');
      this.appendChunk(managed, 'system', '^C\n');
      return { ...managed.dto };
    }

    const child = managed.child;
    if (!child) return { ...managed.dto };
    this.appendChunk(managed, 'system', '^C (interrupt requested)\n');

    if (process.platform === 'win32') {
      // Pipe-backed shells on Windows cannot receive POSIX SIGINT cleanly; stop the process tree on interrupt if needed.
      await this.stopSession(sessionId);
      return { ...managed.dto };
    }

    if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGINT');
      } catch {
        try {
          child.kill('SIGINT');
        } catch {
          // ignore
        }
      }
    }
    return { ...managed.dto };
  }

  async stopSession(sessionId: string): Promise<TerminalSessionDTO> {
    const managed = this.sessions.get(sessionId);
    if (!managed) throw new TerminalError(404, `Terminal session not found: ${sessionId}`);
    if (managed.dto.status !== 'running') return { ...managed.dto };
    if (managed.stopPromise) {
      await managed.stopPromise;
      return { ...managed.dto };
    }

    const runStop = async () => {
      if (managed.pty) {
        try {
          managed.pty.kill();
        } catch {
          // ignore
        }
        await Promise.race([
          managed.exitPromise,
          new Promise<void>((res) => {
            const t = setTimeout(res, 2000);
            t.unref?.();
          }),
        ]);
        this.finalize(managed, 'killed', managed.dto.exitCode, 'SIGKILL');
        return;
      }

      const child = managed.child;
      if (!child) {
        this.finalize(managed, 'killed', null, 'SIGTERM');
        return;
      }

      try {
        child.stdin?.end();
      } catch {
        // ignore
      }

      if (process.platform === 'win32') {
        await killWindowsTree(child.pid ?? null, () => {
          try {
            child.kill();
          } catch {
            // ignore
          }
        });
      } else {
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch {
            try {
              child.kill('SIGTERM');
            } catch {
              // ignore
            }
          }
        }
        const exitedGracefully = await Promise.race([
          managed.exitPromise.then(() => true),
          new Promise<boolean>((res) => {
            const t = setTimeout(() => res(false), 1500);
            t.unref?.();
          }),
        ]);
        if (!exitedGracefully && child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }
      }

      await Promise.race([
        managed.exitPromise,
        new Promise<void>((res) => {
          const t = setTimeout(res, 2000);
          t.unref?.();
        }),
      ]);
      this.finalize(managed, 'killed', managed.dto.exitCode, managed.dto.signal ?? 'SIGTERM');
    };

    managed.stopPromise = runStop();
    await managed.stopPromise;
    return { ...managed.dto };
  }

  async removeSession(sessionId: string): Promise<boolean> {
    const managed = this.sessions.get(sessionId);
    if (!managed) return false;
    if (managed.dto.status === 'running') {
      await this.stopSession(sessionId);
    }
    return this.sessions.delete(sessionId);
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.allSettled(ids.map((id) => this.stopSession(id)));
    this.sessions.clear();
  }
}
