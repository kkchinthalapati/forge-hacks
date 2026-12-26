import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type {
  PreviewCommandCandidate,
  PreviewCommandDiscovery,
  PreviewSession,
  StartPreviewRequest,
  Task,
} from '@forge/protocol';
import { GitService } from '../git/gitService.ts';
import { buildAgentEnv, redactText } from '../runtime/redact.ts';
import { planSpawn, resolveExecutable } from '../runtime/resolveExecutable.ts';

const MAX_LOGS = 24_000;
const SHELL_META_RE = /[;&|`<>]|\$\(|\r|\n/;
const PUBLIC_BIND_TOKEN_RE = /^(?:0\.0\.0\.0|::|\[::\]|0\.0\.0\.0:\d+|\*:?\d*)$/;
const LOOPBACK_URL_RE = /https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)(?:\/[^\s'"]*)?/i;

export class PreviewError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'PreviewError';
    this.statusCode = statusCode;
  }
}

// Inline zero-dependency Node static server bound strictly to 127.0.0.1.
const STATIC_SERVER_SCRIPT = [
  "const http = require('node:http');",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const root = path.resolve(process.argv[1] || '.');",
  "const port = Number(process.env.PORT || 4173);",
  "const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };",
  "const srv = http.createServer((req, res) => {",
  "  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);",
  "  const rel = path.normalize(urlPath).replace(/^([/\\\\]|\\.\\.[/\\\\])+/, '');",
  "  let file = path.join(root, rel === '' || rel === '.' ? 'index.html' : rel);",
  "  if (!file.startsWith(root)) { res.statusCode = 403; return res.end('Forbidden'); }",
  "  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');",
  "  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {",
  "    const fallback = path.join(root, 'index.html');",
  "    if (fs.existsSync(fallback)) file = fallback; else { res.statusCode = 404; return res.end('Not found'); }",
  "  }",
  "  res.setHeader('content-type', mime[path.extname(file).toLowerCase()] || 'application/octet-stream');",
  "  fs.createReadStream(file).pipe(res);",
  "});",
  "srv.listen(port, '127.0.0.1', () => console.log('[forge-preview] static server listening on http://127.0.0.1:' + port));",
].join(' ');

function tokenizeCommand(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote) {
    throw new PreviewError(400, 'Custom command has an unclosed quote.');
  }
  if (current) tokens.push(current);
  return tokens;
}

function assertLoopbackOnly(tokens: readonly string[]): void {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!.trim();
    const lower = tok.toLowerCase();
    if (PUBLIC_BIND_TOKEN_RE.test(lower)) {
      throw new PreviewError(400, `Public network binding "${tok}" is blocked; previews must bind strictly to 127.0.0.1 or localhost.`);
    }
    const eqHost = lower.match(/^--(?:host|bind|hostname|listen)=(.+)$/);
    if (eqHost) {
      const val = eqHost[1]!.trim();
      if (val !== '127.0.0.1' && val !== 'localhost' && !val.startsWith('127.0.0.1:') && !val.startsWith('localhost:')) {
        throw new PreviewError(400, `Non-loopback host binding "${tok}" is blocked; use 127.0.0.1 or localhost.`);
      }
    }
    if (lower === '--host' || lower === '--bind' || lower === '--hostname' || tok === '-H') {
      const next = (tokens[i + 1] ?? '').trim().toLowerCase();
      if (!next || (next !== '127.0.0.1' && next !== 'localhost' && !next.startsWith('127.0.0.1:') && !next.startsWith('localhost:'))) {
        throw new PreviewError(400, `Flag "${tok}" must specify 127.0.0.1 or localhost (public binds are blocked).`);
      }
    }
  }
}

export function validateCustomCommand(raw: string): { command: string; args: string[] } {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new PreviewError(400, 'Custom preview command cannot be empty.');
  }
  const trimmed = raw.trim();
  if (SHELL_META_RE.test(trimmed)) {
    throw new PreviewError(400, 'Shell metacharacters (;, &&, ||, |, backticks, $(, >, <) are not allowed in preview commands.');
  }
  const tokens = tokenizeCommand(trimmed);
  if (!tokens.length) {
    throw new PreviewError(400, 'Custom preview command cannot be empty.');
  }
  assertLoopbackOnly(tokens);
  const [command, ...args] = tokens;
  if (!command || command.includes('\0')) {
    throw new PreviewError(400, 'Invalid preview command executable.');
  }
  return { command, args };
}

function validateCommandAndArgs(command: string, args: readonly string[]): { command: string; args: string[] } {
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) {
    throw new PreviewError(400, 'Preview command executable is required.');
  }
  if (SHELL_META_RE.test(command)) {
    throw new PreviewError(400, 'Shell metacharacters are not allowed in preview command.');
  }
  const cleanArgs = args.map((a) => String(a));
  for (const a of cleanArgs) {
    if (a.includes('\0')) {
      throw new PreviewError(400, 'Preview command arguments cannot contain null bytes.');
    }
    if (SHELL_META_RE.test(a) && command !== process.execPath) {
      throw new PreviewError(400, 'Shell metacharacters are not allowed in preview arguments.');
    }
  }
  if (command !== process.execPath) {
    assertLoopbackOnly([command, ...cleanArgs]);
  }
  return { command: command.trim(), args: cleanArgs };
}

function isWebScript(name: string, script: string): boolean {
  const s = script.toLowerCase();
  if (name === 'dev' || name === 'preview' || name === 'serve') return true;
  if (/\b(?:vite|next|nuxt|astro|react-scripts|webpack-dev-server|parcel|http-server|serve|live-server|express|fastify|koa|hapi|server\.(?:js|mjs|cjs|ts))\b/.test(s)) {
    return true;
  }
  return false;
}

export function detectPreviewCommands(worktreePath: string): PreviewCommandDiscovery {
  if (!existsSync(worktreePath) || !statSync(worktreePath).isDirectory()) {
    return {
      projectKind: 'unknown',
      candidates: [],
      fallbackMessage: 'Worktree directory does not exist yet. Start or verify the task to create a worktree.',
    };
  }

  const candidates: PreviewCommandCandidate[] = [];
  const pkgPath = path.join(worktreePath, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
      const scripts = pkg.scripts ?? {};
      const order: Array<{ key: string; label: string; defaultPort: number }> = [
        { key: 'dev', label: 'npm run dev', defaultPort: 5173 },
        { key: 'start', label: 'npm start', defaultPort: 3000 },
        { key: 'preview', label: 'npm run preview', defaultPort: 4173 },
        { key: 'serve', label: 'npm run serve', defaultPort: 4173 },
      ];
      for (const spec of order) {
        const value = scripts[spec.key];
        if (!value || typeof value !== 'string') continue;
        if (!isWebScript(spec.key, value)) continue;
        candidates.push({
          id: `pkg:${spec.key}`,
          label: spec.label,
          command: 'npm',
          args: spec.key === 'start' ? ['start'] : ['run', spec.key],
          source: 'package-json',
          defaultPort: spec.defaultPort,
          kind: 'web',
          description: `package.json script "${spec.key}": ${value.slice(0, 120)}`,
        });
      }
    } catch {
      // ignore invalid package.json
    }
  }

  // Python web frameworks
  const managePy = path.join(worktreePath, 'manage.py');
  if (existsSync(managePy)) {
    candidates.push({
      id: 'python:django',
      label: 'python manage.py runserver',
      command: 'python',
      args: ['manage.py', 'runserver', '127.0.0.1:8000', '--noreload'],
      source: 'python',
      defaultPort: 8000,
      kind: 'web',
      description: 'Django development server bound to 127.0.0.1:8000',
    });
  }

  for (const pyEntry of ['main.py', 'app.py']) {
    const full = path.join(worktreePath, pyEntry);
    if (!existsSync(full)) continue;
    try {
      const content = readFileSync(full, 'utf8').slice(0, 8192);
      if (/\b(?:FastAPI|Starlette)\b/.test(content)) {
        const mod = pyEntry.replace(/\.py$/, '');
        candidates.push({
          id: `python:uvicorn:${mod}`,
          label: `uvicorn ${mod}:app`,
          command: 'uvicorn',
          args: [`${mod}:app`, '--host', '127.0.0.1'],
          source: 'python',
          defaultPort: 8000,
          kind: 'web',
          description: `FastAPI/ASGI app detected in ${pyEntry} (loopback only)`,
        });
      } else if (/\bFlask\b/.test(content)) {
        candidates.push({
          id: `python:flask:${pyEntry}`,
          label: `python ${pyEntry}`,
          command: 'python',
          args: [pyEntry],
          source: 'python',
          defaultPort: 5000,
          kind: 'web',
          description: `Flask app detected in ${pyEntry}`,
        });
      }
    } catch {
      // ignore unreadable file
    }
  }

  // Static HTML directories
  for (const dirRel of ['.', 'public', 'dist']) {
    const htmlPath = path.join(worktreePath, dirRel, 'index.html');
    if (existsSync(htmlPath) && statSync(htmlPath).isFile()) {
      const labelDir = dirRel === '.' ? 'root' : dirRel;
      candidates.push({
        id: `static:${labelDir}`,
        label: `Static server (${dirRel === '.' ? './' : `${dirRel}/`}index.html)`,
        command: process.execPath,
        args: ['-e', STATIC_SERVER_SCRIPT, dirRel],
        source: 'static-html',
        defaultPort: 4173,
        kind: 'web',
        description: `Built-in Node static server serving ${dirRel === '.' ? 'index.html' : `${dirRel}/index.html`} on 127.0.0.1`,
      });
    }
  }

  if (candidates.length > 0) {
    return {
      projectKind: 'web',
      candidates,
      fallbackMessage: null,
    };
  }

  let hasFiles = false;
  try {
    hasFiles = readdirSync(worktreePath).some((name) => name !== '.git' && name !== '.forge');
  } catch {
    hasFiles = false;
  }

  return {
    projectKind: hasFiles ? 'non-web' : 'unknown',
    candidates: [],
    fallbackMessage: hasFiles
      ? 'No web server script or index.html detected in this worktree. This looks like a library, CLI, or non-web task — use diff review and verification checks, or enter a custom loopback command.'
      : 'Worktree appears empty. Run or inspect the task before starting a preview.',
  };
}

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, '127.0.0.1');
  });
}

function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function acceptsConnections(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1000, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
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

interface ActivePreviewHandle {
  session: PreviewSession;
  baseBranch: string;
  child: ChildProcess | null;
  lastRequest: StartPreviewRequest;
}

export class PreviewManager {
  private readonly git: GitService;
  private readonly previews = new Map<string, ActivePreviewHandle>();
  private readonly onChange?: (projectId: string, reason: string) => void;

  constructor(git: GitService, opts?: { onChange?: (projectId: string, reason: string) => void }) {
    this.git = git;
    this.onChange = opts?.onChange;
  }

  detectCommands(worktreePath: string): PreviewCommandDiscovery {
    return detectPreviewCommands(worktreePath);
  }

  private async refreshStale(handle: ActivePreviewHandle): Promise<PreviewSession> {
    const s = handle.session;
    if (existsSync(s.worktreePath) && s.contentDigest) {
      try {
        const current = await this.git.computeWorktreeSnapshot(s.worktreePath, handle.baseBranch);
        s.currentContentDigest = current.contentDigest;
        if (current.contentDigest !== s.contentDigest || (s.baseCommit && current.baseCommit !== s.baseCommit)) {
          s.stale = true;
          s.staleReason = 'Underlying worktree code changed after preview started.';
        }
      } catch {
        // leave previous stale state if git snapshot fails temporarily
      }
    }
    return { ...s };
  }

  async getPreview(taskId: string): Promise<PreviewSession | null> {
    const handle = this.previews.get(taskId);
    if (!handle) return null;
    return this.refreshStale(handle);
  }

  async listPreviews(): Promise<PreviewSession[]> {
    const out: PreviewSession[] = [];
    for (const handle of this.previews.values()) {
      out.push(await this.refreshStale(handle));
    }
    return out.sort((a, b) => b.startedAt - a.startedAt);
  }

  async startPreview(
    task: Task,
    worktreePath: string,
    baseBranch: string,
    req: StartPreviewRequest,
  ): Promise<PreviewSession> {
    if (req.confirmed !== true) {
      throw new PreviewError(400, 'Explicit human confirmation (confirmed: true) is required before starting a preview server.');
    }
    if (!existsSync(worktreePath) || !statSync(worktreePath).isDirectory()) {
      throw new PreviewError(409, 'Task worktree directory does not exist.');
    }

    // Stop any previous preview running for this task
    await this.stopPreview(task.id);

    let command: string;
    let args: string[];
    if (req.customCommand !== undefined && req.customCommand.trim() !== '') {
      ({ command, args } = validateCustomCommand(req.customCommand));
    } else if (req.commandId) {
      const discovery = detectPreviewCommands(worktreePath);
      const match = discovery.candidates.find((c) => c.id === req.commandId);
      if (!match) {
        throw new PreviewError(404, `Unknown preview commandId: ${req.commandId}`);
      }
      ({ command, args } = validateCommandAndArgs(match.command, match.args));
    } else if (req.command) {
      ({ command, args } = validateCommandAndArgs(req.command, req.args ?? []));
    } else {
      const discovery = detectPreviewCommands(worktreePath);
      const first = discovery.candidates[0];
      if (!first) {
        throw new PreviewError(400, discovery.fallbackMessage ?? 'No preview command detected for this worktree.');
      }
      ({ command, args } = validateCommandAndArgs(first.command, first.args));
    }

    // Determine and validate strictly loopback port
    let port: number;
    if (req.port !== undefined && req.port !== null) {
      const requested = Number(req.port);
      if (!Number.isInteger(requested) || requested < 1 || requested > 65535) {
        throw new PreviewError(400, `Invalid port number: ${String(req.port)}`);
      }
      const available = await isPortAvailable(requested);
      if (!available) {
        throw new PreviewError(409, `Port ${requested} is already in use on 127.0.0.1. Choose another port or stop the conflicting process.`);
      }
      port = requested;
    } else {
      port = await findFreeLoopbackPort();
    }

    // Resolve executable strictly without shell: true
    let spawnFile: string;
    let spawnArgs: string[];
    if (command === process.execPath || path.isAbsolute(command)) {
      spawnFile = command;
      spawnArgs = args;
    } else {
      const resolved = resolveExecutable(command);
      if (!resolved) {
        throw new PreviewError(400, `Preview executable not found on PATH: ${command}`);
      }
      const spec = planSpawn(resolved, args, process.env);
      if (spec.shell) {
        throw new PreviewError(400, `Command "${command}" requires a shell shim, which is disallowed for preview security.`);
      }
      spawnFile = spec.file;
      spawnArgs = spec.args;
    }

    const snap = await this.git.computeWorktreeSnapshot(worktreePath, baseBranch).catch(() => null);
    const now = Date.now();
    const session: PreviewSession = {
      id: randomUUID(),
      taskId: task.id,
      missionId: task.missionId,
      projectId: task.projectId,
      worktreePath,
      branchName: task.branchName,
      baseCommit: snap?.baseCommit ?? null,
      headCommit: snap?.headCommit ?? null,
      contentDigest: snap?.contentDigest ?? null,
      currentContentDigest: snap?.contentDigest ?? null,
      stale: false,
      staleReason: null,
      status: 'starting',
      command,
      args,
      url: `http://127.0.0.1:${port}`,
      port,
      pid: null,
      logs: '',
      error: null,
      exitCode: null,
      startedAt: now,
      stoppedAt: null,
    };

    const env = buildAgentEnv(process.env, {
      PORT: String(port),
      HOST: '127.0.0.1',
      HOSTNAME: '127.0.0.1',
      BROWSER: 'none',
      CI: '1',
    });

    const child = spawn(spawnFile, spawnArgs, {
      cwd: worktreePath,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    session.pid = child.pid ?? null;

    const handle: ActivePreviewHandle = {
      session,
      baseBranch,
      child,
      lastRequest: { ...req, port, confirmed: true },
    };
    this.previews.set(task.id, handle);
    this.onChange?.(task.projectId, 'preview-started');

    const appendLog = (chunk: Buffer | string) => {
      const text = redactText(String(chunk));
      session.logs = (session.logs + text).slice(-MAX_LOGS);
      const urlMatch = LOOPBACK_URL_RE.exec(text);
      if (urlMatch?.[1]) {
        const parsedPort = Number(urlMatch[1]);
        if (Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536) {
          session.port = parsedPort;
          session.url = `http://127.0.0.1:${parsedPort}`;
        }
      }
    };

    child.stdout?.on('data', appendLog);
    child.stderr?.on('data', appendLog);

    child.on('error', (err) => {
      session.status = 'failed';
      session.error = err.message;
      session.stoppedAt = Date.now();
      handle.child = null;
      this.onChange?.(task.projectId, 'preview-failed');
    });

    child.on('close', (code) => {
      session.exitCode = code ?? null;
      session.stoppedAt = Date.now();
      handle.child = null;
      if (session.status !== 'stopped') {
        session.status = code === 0 ? 'stopped' : 'failed';
        if (code !== 0 && !session.error) {
          session.error = `Preview process exited with code ${code ?? 'unknown'}.`;
        }
      }
      this.onChange?.(task.projectId, 'preview-stopped');
    });

    void this.markRunningWhenReady(handle);
    return { ...session };
  }

  /** Stays in "starting" until the server accepts connections, so the UI never frames a dead port. */
  private async markRunningWhenReady(handle: ActivePreviewHandle): Promise<void> {
    const { session } = handle;
    while (session.status === 'starting') {
      // Read the port each time: startup logs can replace it with the one the server chose.
      const ready = session.port !== null && (await acceptsConnections(session.port));
      if (session.status !== 'starting') return;
      if (ready) {
        session.status = 'running';
        this.onChange?.(session.projectId, 'preview-running');
        return;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 150).unref();
      });
    }
  }

  async stopPreview(taskId: string): Promise<PreviewSession | null> {
    const handle = this.previews.get(taskId);
    if (!handle) return null;
    const { session, child } = handle;
    session.status = 'stopped';
    session.stoppedAt = Date.now();
    if (child) {
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        child.once('close', done);
        killProcessTree(child);
        const timer = setTimeout(done, 2000);
        timer.unref?.();
      });
      handle.child = null;
    }
    this.onChange?.(session.projectId, 'preview-stopped');
    return { ...session };
  }

  async restartPreview(task: Task, worktreePath: string, baseBranch: string): Promise<PreviewSession> {
    const existing = this.previews.get(task.id);
    if (!existing) {
      throw new PreviewError(404, 'No preview session found for this task to restart.');
    }
    const req: StartPreviewRequest = { ...existing.lastRequest, confirmed: true };
    return this.startPreview(task, worktreePath, baseBranch, req);
  }

  stopAll(): void {
    for (const handle of this.previews.values()) {
      handle.session.status = 'stopped';
      handle.session.stoppedAt = Date.now();
      if (handle.child) {
        killProcessTree(handle.child);
        handle.child = null;
      }
    }
  }
}
