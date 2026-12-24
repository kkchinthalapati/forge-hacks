import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import type { AgentSession, AgentState } from '@forge/protocol';
import { sessionBriefFileName } from '../agents/brief.ts';
import { findProvider } from './providers.ts';
import { buildAgentEnv, redactText } from './redact.ts';
import { planSpawn, resolveExecutable } from './resolveExecutable.ts';

const MAX_TAIL = 24_000;

export interface StartSessionInput {
  projectId: string;
  missionId: string | null;
  taskId: string | null;
  name: string;
  providerId: string;
  cwd: string;
  worktreeName: string | null;
  branchName: string | null;
  briefMarkdown: string;
  oneLinePrompt: string;
  agentToken: string;
  apiUrl: string;
  binDir: string;
}

interface RunningHandle {
  session: AgentSession;
  child: ChildProcess;
  seq: number;
  finalized: boolean;
  stdinTimer?: ReturnType<typeof setTimeout>;
  killTimer?: ReturnType<typeof setTimeout>;
}

export class SessionManager extends EventEmitter<{
  output: [sessionId: string, chunk: string, seq: number];
  state: [session: AgentSession];
  exit: [session: AgentSession, code: number | null];
}> {
  private readonly handles = new Map<string, RunningHandle>();
  private readonly history = new Map<string, AgentSession>();

  list(): AgentSession[] {
    const out: AgentSession[] = [];
    for (const s of this.history.values()) out.push({ ...s });
    return out.sort((a, b) => b.startedAt - a.startedAt);
  }

  get(id: string): AgentSession | null {
    const s = this.history.get(id);
    return s ? { ...s } : null;
  }

  isRunning(id: string): boolean {
    return this.handles.has(id);
  }

  hydrate(sessions: AgentSession[]): void {
    for (const s of sessions) {
      if (!this.history.has(s.id)) {
        // Any session previously marked running when host crashed is marked stopped on recovery.
        const recovered: AgentSession =
          s.state === 'running' || s.state === 'starting'
            ? { ...s, state: 'stopped', endedAt: s.endedAt ?? Date.now() }
            : s;
        this.history.set(s.id, recovered);
      }
    }
  }

  start(input: StartSessionInput): AgentSession {
    const provider = findProvider(input.providerId);
    if (!provider) throw new Error(`Unknown provider: ${input.providerId}`);

    const sessionId = randomUUID();
    const agentsDir = path.join(input.cwd, '.forge', 'agents');
    mkdirSync(agentsDir, { recursive: true });
    const briefPath = path.join(agentsDir, sessionBriefFileName(sessionId));
    writeFileSync(briefPath, input.briefMarkdown, 'utf8');
    // Mirror to .forge/agents/brief.md only when no other active session shares this worktree path.
    const sharedCwdActive = [...this.handles.values()].some((h) => h.session.cwd === input.cwd);
    if (!sharedCwdActive) {
      writeFileSync(path.join(agentsDir, 'brief.md'), input.briefMarkdown, 'utf8');
    }

    const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    const currentPath = process.env[pathKey] ?? '';
    const extraEnv: Record<string, string> = {
      [pathKey]: `${input.binDir}${path.delimiter}${currentPath}`,
      FORGE_API: input.apiUrl,
      FORGE_HOST_URL: input.apiUrl,
      FORGE_HOOK_URL: `${input.apiUrl.replace(/\/+$/, '')}/api/hooks`,
      FORGE_AGENT_TOKEN: input.agentToken,
      FORGE_WORKSPACE_ID: input.projectId,
      FORGE_AGENT_BRIEF: briefPath,
      ...(input.taskId ? { FORGE_TASK_ID: input.taskId } : {}),
    };

    const isSim = provider.kind === 'simulator';
    if (isSim) {
      const simWait = process.env.FORGE_SIMULATOR_APPROVAL_WAIT_MS?.trim();
      if (simWait && /^\d+$/.test(simWait)) {
        extraEnv.FORGE_SIMULATOR_APPROVAL_WAIT_MS = simWait;
      }
      const demoHooks = process.env.FORGE_DEMO_HOOKS?.trim();
      if (demoHooks === '0' || demoHooks === '1') {
        extraEnv.FORGE_DEMO_HOOKS = demoHooks;
      }
    }
    // Strict allowlisting for every provider: only safe OS vars + provider-scoped API keys + scoped FORGE_* extraEnv.
    const env = buildAgentEnv(process.env, extraEnv, {
      allowKeys: provider.allowedEnvKeys ?? [],
    });

    let file: string;
    let args: string[];
    let shell = false;
    let briefDelivery: AgentSession['briefDelivery'] = 'file-only';

    if (isSim) {
      file = process.execPath;
      args = provider.briefArgs ? provider.briefArgs(input.oneLinePrompt) : [];
      briefDelivery = 'argument';
    } else {
      const resolved = resolveExecutable(provider.command);
      if (!resolved) {
        throw new Error(`${provider.name} (${provider.command}) is not installed on PATH. ${provider.installHint}`);
      }
      const cliArgs = provider.supportsBriefArg && provider.briefArgs ? provider.briefArgs(input.oneLinePrompt) : [];
      const spec = planSpawn(resolved, cliArgs, process.env);
      file = spec.file;
      args = spec.args;
      shell = spec.shell;
      briefDelivery = provider.supportsBriefArg ? 'argument' : 'stdin';
    }

    const now = Date.now();
    const session: AgentSession = {
      id: sessionId,
      projectId: input.projectId,
      missionId: input.missionId,
      taskId: input.taskId,
      name: input.name,
      providerId: input.providerId,
      cwd: input.cwd,
      worktreeName: input.worktreeName,
      branchName: input.branchName,
      state: 'starting',
      briefPath,
      briefDelivery,
      pid: null,
      exitCode: null,
      startedAt: now,
      endedAt: null,
      lastOutputAt: null,
      outputTail: '',
      logCount: 0,
    };

    const child = spawn(file, args, {
      cwd: input.cwd,
      env,
      shell,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    session.pid = child.pid ?? null;
    session.state = 'running';

    const handle: RunningHandle = { session, child, seq: 0, finalized: false };
    this.handles.set(sessionId, handle);
    this.history.set(sessionId, session);
    this.emit('state', { ...session });

    const redactLiterals = [input.agentToken];
    const append = (chunk: Buffer | string) => {
      const text = redactText(String(chunk), redactLiterals);
      session.lastOutputAt = Date.now();
      session.logCount += 1;
      session.outputTail = (session.outputTail + text).slice(-MAX_TAIL);
      const seq = ++handle.seq;
      this.emit('output', sessionId, text, seq);
    };

    const clearTimers = () => {
      if (handle.stdinTimer) {
        clearTimeout(handle.stdinTimer);
        handle.stdinTimer = undefined;
      }
      if (handle.killTimer) {
        clearTimeout(handle.killTimer);
        handle.killTimer = undefined;
      }
    };

    const finalize = (code: number | null) => {
      if (handle.finalized) return;
      handle.finalized = true;
      clearTimers();
      this.handles.delete(sessionId);
      session.exitCode = code;
      session.endedAt = Date.now();
      if (session.state !== 'stopped') {
        session.state = code === 0 ? 'completed' : 'failed';
      }
      this.emit('state', { ...session });
      this.emit('exit', { ...session }, code);
    };

    child.stdin?.on('error', () => {
      // Ignore EPIPE / broken pipe when writing to a child that has already exited.
    });
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    if (briefDelivery === 'stdin' && child.stdin) {
      handle.stdinTimer = setTimeout(() => {
        handle.stdinTimer = undefined;
        if (this.handles.has(sessionId) && child.stdin?.writable) {
          child.stdin.write(`${input.oneLinePrompt}\n`);
        }
      }, 900);
      handle.stdinTimer.unref?.();
    }

    child.on('error', (err) => {
      append(`\n[host error] ${err.message}\n`);
      finalize(null);
    });

    child.on('close', (code) => {
      finalize(code ?? null);
    });

    return { ...session };
  }

  writeInput(sessionId: string, text: string): boolean {
    const h = this.handles.get(sessionId);
    if (!h?.child.stdin?.writable) return false;
    try {
      h.child.stdin.write(text);
      return true;
    } catch {
      return false;
    }
  }

  stop(sessionId: string): boolean {
    const h = this.handles.get(sessionId);
    if (!h) return false;
    h.session.state = 'stopped';
    if (h.stdinTimer) {
      clearTimeout(h.stdinTimer);
      h.stdinTimer = undefined;
    }
    try {
      if (process.platform === 'win32' && h.child.pid) {
        const killer = spawn('taskkill', ['/PID', String(h.child.pid), '/T', '/F'], { windowsHide: true });
        killer.on('error', () => {
          try {
            h.child.kill();
          } catch {
            // Ignore if already exited
          }
        });
      } else {
        h.child.kill('SIGTERM');
        h.killTimer = setTimeout(() => {
          h.killTimer = undefined;
          if (this.handles.has(sessionId)) {
            try {
              h.child.kill('SIGKILL');
            } catch {
              // Ignore if already exited
            }
          }
        }, 2000);
        h.killTimer.unref?.();
      }
    } catch {
      try {
        h.child.kill();
      } catch {
        // Ignore if already exited
      }
    }
    this.emit('state', { ...h.session });
    return true;
  }

  setState(sessionId: string, state: AgentState): void {
    const s = this.history.get(sessionId);
    if (!s) return;
    s.state = state;
    this.emit('state', { ...s });
  }

  stopAll(): void {
    for (const id of [...this.handles.keys()]) {
      this.stop(id);
    }
  }
}
