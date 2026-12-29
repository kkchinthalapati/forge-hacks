import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import type { AgentSession, AgentState } from '@forge/protocol';
import type { CustomCliAdapter } from '../../../../packages/protocol/src/agentsAuto.ts';
import { sessionBriefFileName } from '../agents/brief.ts';
import { runApiAgentLoop, type ApiAgentRunnerUsage } from './apiAgentRunner.ts';
import type { ProviderCredentialStore, ProviderRuntimeConfig } from './providerCredentials.ts';
import { findProvider, getProviderCapabilities, resolveApiProviderRuntime } from './providers.ts';
import { buildAgentEnv, redactText } from './redact.ts';
import { planSpawn, resolveExecutable } from './resolveExecutable.ts';

const MAX_TAIL = 24_000;
const ACTIVE_STATES = new Set<AgentState>(['starting', 'running', 'waiting-input', 'waiting-approval', 'verifying']);

export interface StartSessionInput {
  sessionId?: string;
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
  /** Exact project check commands the agent may run without a prompt (Claude only). */
  allowedCommands?: string[];
  agentToken: string;
  apiUrl: string;
  binDir: string;
  /** Optional explicit override to close child stdin immediately after spawn (for non-interactive runs). */
  closeStdin?: boolean;
  /** Optional model override selected by routing policy or task config. */
  model?: string | null;
  /** Optional reasoning effort override selected by routing policy or task config. */
  effort?: string | null;
  /** Optional custom CLI adapter definition when providerId is a custom adapter. */
  customAdapter?: CustomCliAdapter | null;
  /** Optional pre-resolved runtime credential config (defaults to SessionManager's attached credentialStore). */
  runtimeConfig?: ProviderRuntimeConfig | null;
  /** Optional injectable fetch function for deterministic API runner testing. */
  fetchFn?: typeof fetch;
}

const NON_INTERACTIVE_ARG_FLAGS = new Set([
  'exec',
  'run',
  '-p',
  '--print',
  '--prompt',
  '--non-interactive',
  '--message',
  '--yes-always',
]);

/**
 * Quotes a single argument safely for Windows `cmd.exe /d /s /c` execution so
 * multi-word prompts, JSON flags (`--settings '{"permissions":...}'`), and
 * shell metacharacters do not split or execute unintended commands.
 */
export function quoteWinCmdArg(arg: string): string {
  const clean = arg.replace(/\r?\n/g, ' ');
  if (clean.length > 0 && !/[\s"&|<>^()%!{}]/.test(clean)) {
    return clean;
  }
  // Doubling `"` to `""` keeps cmd.exe quote parity even across `%*` (preventing `<>&|` interpretation)
  // while MSVC/Node CommandLineToArgvW decodes `""` inside quotes back to a literal `"`.
  const escaped = clean.replace(/"/g, '""').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

/** Builds a safely quoted `cmd.exe /d /s /c` command line with outer quotes. */
export function buildWinCmdLine(resolvedPath: string, args: readonly string[]): string {
  const quotedExe = `"${resolvedPath}"`;
  const quotedArgs = args.map(quoteWinCmdArg).join(' ');
  return quotedArgs ? `"${quotedExe} ${quotedArgs}"` : `"${quotedExe}"`;
}

/**
 * Returns true when child stdin should be closed immediately after spawn so
 * non-interactive CLIs (e.g. `codex exec`, `claude -p`, `opencode run`, `aider --message`)
 * never stall waiting on `"Reading additional input from stdin..."`. Keeps stdin open for
 * `stdin` brief delivery and interactive providers.
 */
export function shouldCloseStdinOnSpawn(
  providerId: string,
  briefDelivery: AgentSession['briefDelivery'],
  args: readonly string[],
  explicitClose?: boolean,
): boolean {
  if (typeof explicitClose === 'boolean') return explicitClose;
  if (briefDelivery !== 'argument') return false;
  if (args.includes('--prompt-interactive')) return false;
  if (providerId === 'simulator') return true;
  // Detect non-interactive flags on direct args or wrapped cmd.exe args.
  return args.some((a) => NON_INTERACTIVE_ARG_FLAGS.has(a) || /\bcodex(?:\.cmd|\.exe)?\s+exec\b/i.test(a));
}

export interface RecoverableSessionInfo {
  session: AgentSession;
  interruptedOnRestart: boolean;
  reason: string;
  canRelaunch: boolean;
  /** True only when the provider supports native resume AND a provider-native session ID was recorded. */
  canResume: boolean;
  resumeNote: string;
}

export interface RecoveryContext {
  sessionId: string;
  projectId: string;
  missionId: string | null;
  taskId: string | null;
  providerId: string;
  providerSessionId: string | null;
  canResume: boolean;
  resumeNote: string;
  cwd: string;
  worktreeName: string | null;
  branchName: string | null;
  briefPath: string | null;
  exitCode: number | null;
  endedAt: number | null;
  outputTail: string;
  interruptedReason: string;
  /** Human-readable recovery summary safe to include in a new run's brief or UI. */
  summaryMarkdown: string;
}

interface RunningHandle {
  session: AgentSession;
  child?: ChildProcess;
  abortController?: AbortController;
  seq: number;
  finalized: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  stopPromise?: Promise<void>;
  stdinTimer?: ReturnType<typeof setTimeout>;
  killTimer?: ReturnType<typeof setTimeout>;
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ESRCH') return;
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore if already exited
  }
}

function killWindowsTree(child: ChildProcess, timeoutMs = 3000): Promise<void> {
  if (!child.pid) {
    try {
      child.kill();
    } catch {
      // Ignore if already exited
    }
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore if already exited
      }
      finish();
    }, timeoutMs);
    timer.unref?.();

    let killer: ChildProcess;
    try {
      killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      try {
        child.kill();
      } catch {
        // Ignore if already exited
      }
      finish();
      return;
    }
    killer.on('error', () => {
      try {
        child.kill();
      } catch {
        // Ignore if already exited
      }
      finish();
    });
    killer.on('close', () => {
      finish();
    });
  });
}

function expandCustomArgsTemplate(
  adapter: CustomCliAdapter,
  prompt: string,
  briefPath: string,
  model?: string | null,
  effort?: string | null,
): string[] {
  let hasPromptPlaceholder = false;
  const out: string[] = [];
  for (const raw of adapter.argsTemplate) {
    let val = raw;
    if (val.includes('{prompt}')) {
      hasPromptPlaceholder = true;
      val = val.split('{prompt}').join(prompt);
    }
    if (val.includes('{briefPath}')) {
      val = val.split('{briefPath}').join(briefPath);
    }
    if (val.includes('{model}')) {
      val = val.split('{model}').join(model ?? '');
    }
    if (val.includes('{effort}')) {
      val = val.split('{effort}').join(effort ?? '');
    }
    if (val !== '') out.push(val);
  }
  if (model && model !== 'default' && adapter.supportsModelFlag && !out.includes('--model')) {
    out.push('--model', model);
  }
  if (effort && adapter.supportsEffortFlag && !out.includes('--effort')) {
    out.push('--effort', effort);
  }
  if (!hasPromptPlaceholder) {
    out.push(prompt);
  }
  return out;
}

export class SessionManager extends EventEmitter<{
  output: [sessionId: string, chunk: string, seq: number];
  state: [session: AgentSession];
  exit: [session: AgentSession, code: number | null];
  usage: [session: AgentSession, usage: ApiAgentRunnerUsage];
}> {
  private readonly handles = new Map<string, RunningHandle>();
  private readonly history = new Map<string, AgentSession>();
  private readonly interruptedReasons = new Map<string, string>();
  private readonly providerSessionIds = new Map<string, string>();
  private credentialStore: ProviderCredentialStore | null = null;
  private customAdapterResolver: ((id: string) => CustomCliAdapter | null) | null = null;

  /** Attaches an encrypted credential store so saved API keys / base URLs / models flow into agent runs. */
  setCredentialStore(store: ProviderCredentialStore | null): void {
    this.credentialStore = store;
  }

  /** Attaches a custom CLI adapter resolver (backed by ProviderRegistry) for spawning DB-registered adapters. */
  setCustomAdapterResolver(resolver: ((id: string) => CustomCliAdapter | null) | null): void {
    this.customAdapterResolver = resolver;
  }

  /** Records a verified provider-native session ID (for providers that support native resume). */
  setProviderSessionId(sessionId: string, providerSessionId: string): boolean {
    const clean = providerSessionId.trim();
    if (!clean || !this.history.has(sessionId)) return false;
    this.providerSessionIds.set(sessionId, clean);
    return true;
  }

  private getResumeMetadata(session: AgentSession): { canResume: boolean; providerSessionId: string | null; resumeNote: string } {
    const caps = getProviderCapabilities(session.providerId);
    const providerSessionId = this.providerSessionIds.get(session.id) ?? null;
    if (caps?.supportsResume && providerSessionId) {
      return {
        canResume: true,
        providerSessionId,
        resumeNote: `Provider supports native resume (${caps.resumeHint ?? session.providerId}) for recorded session ${providerSessionId}.`,
      };
    }
    if (caps?.supportsResume) {
      return {
        canResume: false,
        providerSessionId: null,
        resumeNote: `${session.providerId} supports native resume (${caps.resumeHint}), but no provider-native session ID was captured. Relaunch starts a fresh session with recovery context.`,
      };
    }
    return {
      canResume: false,
      providerSessionId: null,
      resumeNote: `Provider "${session.providerId}" does not have verified native resume support. Relaunch starts a fresh session with recovery context.`,
    };
  }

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
    const now = Date.now();
    for (const s of sessions) {
      if (!this.history.has(s.id)) {
        // Any session previously marked active when host exited is honestly marked stopped.
        if (ACTIVE_STATES.has(s.state)) {
          const reason = 'Host restarted while session was active; process is no longer running.';
          const marker = `\n[host restarted] ${reason}\n`;
          const outputTail = s.outputTail.includes('[host restarted]')
            ? s.outputTail
            : `${s.outputTail}${marker}`.slice(-MAX_TAIL);
          const recovered: AgentSession = {
            ...s,
            state: 'stopped',
            pid: null,
            endedAt: s.endedAt ?? now,
            outputTail,
          };
          this.history.set(s.id, recovered);
          this.interruptedReasons.set(s.id, reason);
        } else {
          this.history.set(s.id, { ...s });
        }
      }
    }
  }

  /**
   * Marks any session that is in an active state without a live child handle as
   * `stopped` (for explicit restart recovery checks).
   */
  markInterruptedOnRestart(reason = 'Host restarted while session was active; process is no longer running.'): AgentSession[] {
    const now = Date.now();
    const updated: AgentSession[] = [];
    for (const [id, session] of this.history.entries()) {
      if (!this.handles.has(id) && ACTIVE_STATES.has(session.state)) {
        session.state = 'stopped';
        session.pid = null;
        session.endedAt = session.endedAt ?? now;
        if (!session.outputTail.includes('[host restarted]')) {
          session.outputTail = `${session.outputTail}\n[host restarted] ${reason}\n`.slice(-MAX_TAIL);
        }
        this.interruptedReasons.set(id, reason);
        const copy = { ...session };
        updated.push(copy);
        this.emit('state', copy);
      }
    }
    return updated;
  }

  /**
   * Lists stopped or failed sessions that have no live process and can be
   * inspected or honestly relaunched as a new run.
   */
  getRecoverableSessions(projectId?: string): RecoverableSessionInfo[] {
    const out: RecoverableSessionInfo[] = [];
    for (const session of this.history.values()) {
      if (projectId && session.projectId !== projectId) continue;
      if (this.handles.has(session.id)) continue;
      if (session.state !== 'stopped' && session.state !== 'failed') continue;
      const interruptedReason = this.interruptedReasons.get(session.id) ?? null;
      const reason = interruptedReason
        ?? (session.state === 'failed'
          ? `Session exited with failure${session.exitCode !== null ? ` (exit code ${session.exitCode})` : ''}.`
          : 'Session was stopped before completion.');
      const resume = this.getResumeMetadata(session);
      out.push({
        session: { ...session },
        interruptedOnRestart: Boolean(interruptedReason),
        reason,
        canRelaunch: Boolean(session.taskId || session.briefPath),
        canResume: resume.canResume,
        resumeNote: resume.resumeNote,
      });
    }
    return out.sort((a, b) => (b.session.endedAt ?? b.session.startedAt) - (a.session.endedAt ?? a.session.startedAt));
  }

  /**
   * Builds an honest recovery context for a dead/stopped session so a replacement
   * run can continue with preserved metadata without pretending the old PID is alive.
   */
  prepareRecoveryContext(sessionOrId: string | AgentSession): RecoveryContext | null {
    const session = typeof sessionOrId === 'string' ? this.history.get(sessionOrId) : sessionOrId;
    if (!session) return null;
    if (this.handles.has(session.id)) return null;

    const interruptedReason =
      this.interruptedReasons.get(session.id)
      ?? (session.state === 'failed'
        ? `Previous session failed${session.exitCode !== null ? ` (exit code ${session.exitCode})` : ''}.`
        : 'Previous session is stopped and no longer running.');
    const resume = this.getResumeMetadata(session);

    const endedLabel = session.endedAt ? new Date(session.endedAt).toISOString() : 'unknown';
    const tailSnippet = session.outputTail.trim().slice(-1500);
    const lines = [
      `## Recovery Context (Previous Session ${session.id.slice(0, 8)})`,
      `- Previous state: ${session.state} (process is NOT running)`,
      `- Reason: ${interruptedReason}`,
      `- Native resume: ${resume.canResume ? 'available' : 'unavailable'} — ${resume.resumeNote}`,
      `- Exit code: ${session.exitCode !== null ? String(session.exitCode) : 'unknown'}`,
      `- Ended at: ${endedLabel}`,
      `- Previous brief: ${session.briefPath ?? 'none'}`,
      `- Worktree / branch: ${session.worktreeName ?? '(main)'} / ${session.branchName ?? '(default)'}`,
    ];
    if (tailSnippet) {
      lines.push('', '### Preserved Output Tail', '```', tailSnippet, '```');
    }

    return {
      sessionId: session.id,
      projectId: session.projectId,
      missionId: session.missionId,
      taskId: session.taskId,
      providerId: session.providerId,
      providerSessionId: resume.providerSessionId,
      canResume: resume.canResume,
      resumeNote: resume.resumeNote,
      cwd: session.cwd,
      worktreeName: session.worktreeName,
      branchName: session.branchName,
      briefPath: session.briefPath,
      exitCode: session.exitCode,
      endedAt: session.endedAt,
      outputTail: session.outputTail,
      interruptedReason,
      summaryMarkdown: lines.join('\n'),
    };
  }

  start(input: StartSessionInput): AgentSession {
    const builtinProvider = findProvider(input.providerId);
    const customAdapter = !builtinProvider
      ? (input.customAdapter ?? this.customAdapterResolver?.(input.providerId) ?? null)
      : null;

    if (!builtinProvider && !customAdapter) {
      throw new Error(`Unknown provider: ${input.providerId}`);
    }
    if (customAdapter && !customAdapter.enabled) {
      throw new Error(`Custom adapter "${customAdapter.id}" is disabled.`);
    }

    const sessionId = input.sessionId?.trim() || randomUUID();
    const agentsDir = path.join(input.cwd, '.forge', 'agents');
    mkdirSync(agentsDir, { recursive: true });
    const briefPath = path.join(agentsDir, sessionBriefFileName(sessionId));
    writeFileSync(briefPath, input.briefMarkdown, 'utf8');
    // Mirror to .forge/agents/brief.md only when no other active session shares this worktree path.
    const sharedCwdActive = [...this.handles.values()].some((h) => h.session.cwd === input.cwd);
    if (!sharedCwdActive) {
      writeFileSync(path.join(agentsDir, 'brief.md'), input.briefMarkdown, 'utf8');
    }

    const storedCfg = input.runtimeConfig ?? this.credentialStore?.resolveRuntimeConfig(input.providerId) ?? null;

    // ---- Direct API-Key Agent Runner path (no vendor CLI required) ----
    if (builtinProvider && builtinProvider.kind === 'api') {
      const rt = resolveApiProviderRuntime(builtinProvider, storedCfg, process.env);
      if (builtinProvider.requiresApiKey !== false && !rt.apiKey) {
        throw new Error(
          `${builtinProvider.name} requires an API key. Save one in Providers or set ${builtinProvider.apiKeyEnvKey ?? 'the provider API key env var'}.`,
        );
      }
      const effectiveModel = input.model && input.model !== 'default' ? input.model : rt.model;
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
        state: 'running',
        briefPath,
        briefDelivery: 'argument',
        pid: null,
        exitCode: null,
        startedAt: now,
        endedAt: null,
        lastOutputAt: null,
        outputTail: '',
        logCount: 0,
      };

      const abortController = new AbortController();
      let resolveExit!: () => void;
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
      const handle: RunningHandle = {
        session,
        abortController,
        seq: 0,
        finalized: false,
        exitPromise,
        resolveExit,
      };
      this.handles.set(sessionId, handle);
      this.history.set(sessionId, session);
      this.emit('state', { ...session });

      const redactLiterals: string[] = [
        input.agentToken,
        ...(this.credentialStore?.getRedactLiterals(input.providerId) ?? []),
      ];
      if (rt.apiKey && rt.apiKey.length >= 6) redactLiterals.push(rt.apiKey);

      const append = (chunk: string) => {
        const text = redactText(chunk, redactLiterals);
        session.lastOutputAt = Date.now();
        session.logCount += 1;
        session.outputTail = (session.outputTail + text).slice(-MAX_TAIL);
        const seq = ++handle.seq;
        this.emit('output', sessionId, text, seq);
      };

      const finalize = (code: number | null) => {
        if (handle.finalized) return;
        handle.finalized = true;
        this.handles.delete(sessionId);
        session.exitCode = code;
        session.endedAt = Date.now();
        if (session.state !== 'stopped') {
          session.state = code === 0 ? 'completed' : 'failed';
        }
        this.emit('state', { ...session });
        this.emit('exit', { ...session }, code);
        handle.resolveExit();
      };

      void runApiAgentLoop({
        providerId: builtinProvider.id,
        wireFormat: builtinProvider.apiWireFormat ?? 'openai',
        baseUrl: rt.baseUrl,
        model: effectiveModel,
        apiKey: rt.apiKey,
        cwd: input.cwd,
        briefMarkdown: input.briefMarkdown,
        oneLinePrompt: input.oneLinePrompt,
        redactLiterals,
        fetchFn: input.fetchFn,
        signal: abortController.signal,
        onOutput: append,
        onUsage: (usage) => {
          this.emit('usage', { ...session }, usage);
        },
      }).then(
        (res) => finalize(res.exitCode),
        (err) => {
          append(`\n[host error] ${err instanceof Error ? err.message : String(err)}\n`);
          finalize(1);
        },
      );

      return { ...session };
    }

    // ---- CLI / Simulator / Custom CLI Adapter path ----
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

    const isSim = builtinProvider?.kind === 'simulator';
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

    // Inject saved encrypted credentials / baseUrl / defaultModel / extraEnv into CLI subprocess
    if (!isSim && storedCfg) {
      if (storedCfg.apiKey && builtinProvider?.apiKeyEnvKey) {
        extraEnv[builtinProvider.apiKeyEnvKey] = storedCfg.apiKey;
      }
      if (storedCfg.baseUrl && builtinProvider?.baseUrlEnvKey) {
        extraEnv[builtinProvider.baseUrlEnvKey] = storedCfg.baseUrl;
      }
      if (storedCfg.defaultModel && builtinProvider?.modelEnvKey) {
        extraEnv[builtinProvider.modelEnvKey] = storedCfg.defaultModel;
      }
      for (const [k, v] of Object.entries(storedCfg.extraEnv)) {
        if (!k.toUpperCase().startsWith('FORGE_')) {
          extraEnv[k] = v;
        }
      }
    }

    const allowedEnvKeys = builtinProvider
      ? (builtinProvider.allowedEnvKeys ?? [])
      : (customAdapter?.allowedEnvKeys ?? []);

    // Strict allowlisting for every provider: only safe OS vars + provider-scoped API keys + scoped FORGE_* extraEnv.
    const env = buildAgentEnv(process.env, extraEnv, {
      allowKeys: allowedEnvKeys,
    });

    let file: string;
    let args: string[];
    let shell = false;
    let windowsVerbatimArguments = false;
    let briefDelivery: AgentSession['briefDelivery'] = 'file-only';

    const effectiveModel = input.model && input.model !== 'default'
      ? input.model
      : (storedCfg?.defaultModel ?? null);

    if (isSim && builtinProvider) {
      file = process.execPath;
      args = builtinProvider.briefArgs ? builtinProvider.briefArgs(input.oneLinePrompt) : [];
      briefDelivery = 'argument';
    } else {
      const cmdName = builtinProvider ? builtinProvider.command : customAdapter!.command;
      const displayName = builtinProvider ? builtinProvider.name : customAdapter!.name;
      const installHint = builtinProvider ? builtinProvider.installHint : customAdapter!.installHint;
      const resolved = resolveExecutable(cmdName);
      if (!resolved) {
        throw new Error(`${displayName} (${cmdName}) is not installed on PATH. ${installHint}`);
      }

      let cliArgs: string[];
      if (builtinProvider) {
        cliArgs = builtinProvider.supportsBriefArg && builtinProvider.briefArgs
          ? builtinProvider.briefArgs(input.oneLinePrompt, input.allowedCommands)
          : [];
        if (
          effectiveModel &&
          ['claude', 'codex', 'gemini', 'copilot', 'opencode', 'aider'].includes(builtinProvider.id) &&
          !cliArgs.includes('--model')
        ) {
          cliArgs = ['--model', effectiveModel, ...cliArgs];
        }
        briefDelivery = builtinProvider.supportsBriefArg ? 'argument' : 'stdin';
      } else {
        cliArgs = expandCustomArgsTemplate(
          customAdapter!,
          input.oneLinePrompt,
          briefPath,
          effectiveModel,
          input.effort ?? null,
        );
        briefDelivery = 'argument';
      }

      const spec = planSpawn(resolved, cliArgs, process.env);
      if (process.platform === 'win32' && spec.shell) {
        // Safely quote multi-word prompts & JSON flags for Windows cmd.exe instead of raw shell:true joining.
        file = 'cmd.exe';
        args = ['/d', '/s', '/c', buildWinCmdLine(resolved, cliArgs)];
        shell = false;
        windowsVerbatimArguments = true;
      } else {
        file = spec.file;
        args = spec.args;
        shell = spec.shell;
      }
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
      detached: process.platform !== 'win32',
      windowsHide: true,
      windowsVerbatimArguments,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    session.pid = child.pid ?? null;
    session.state = 'running';

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const handle: RunningHandle = { session, child, seq: 0, finalized: false, exitPromise, resolveExit };
    this.handles.set(sessionId, handle);
    this.history.set(sessionId, session);
    this.emit('state', { ...session });

    // Redact the scoped agent token plus any provider-scoped secret env values (e.g. BYOK *_TOKEN / *_API_KEY)
    const redactLiterals: string[] = [
      input.agentToken,
      ...(this.credentialStore?.getRedactLiterals(input.providerId) ?? []),
    ];
    for (const [k, v] of Object.entries(env)) {
      if (v && v.length >= 8 && /(?:_TOKEN|_API_KEY|_SECRET|PASSWORD)$/i.test(k)) {
        redactLiterals.push(v);
      }
    }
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
      handle.resolveExit();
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
    } else if (child.stdin && shouldCloseStdinOnSpawn(input.providerId, briefDelivery, args, input.closeStdin)) {
      try {
        child.stdin.end();
      } catch {
        // Ignore if child stdin already closed.
      }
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
    if (!h?.child?.stdin?.writable) return false;
    try {
      h.child.stdin.write(text);
      return true;
    } catch {
      return false;
    }
  }

  private initiateStop(sessionId: string, h: RunningHandle, timeoutMs = 3000): Promise<void> {
    if (h.stopPromise) return h.stopPromise;
    h.session.state = 'stopped';
    if (h.stdinTimer) {
      clearTimeout(h.stdinTimer);
      h.stdinTimer = undefined;
    }

    let killWork: Promise<void> = Promise.resolve();
    if (h.abortController) {
      try {
        h.abortController.abort(new Error('Session stopped'));
      } catch {
        // Ignore if already aborted
      }
    } else if (h.child) {
      const child = h.child;
      try {
        if (process.platform === 'win32') {
          killWork = killWindowsTree(child, timeoutMs);
        } else {
          killProcessGroup(child, 'SIGTERM');
          h.killTimer = setTimeout(() => {
            h.killTimer = undefined;
            if (this.handles.has(sessionId)) {
              killProcessGroup(child, 'SIGKILL');
            }
          }, 2000);
          h.killTimer.unref?.();
        }
      } catch {
        try {
          child.kill();
        } catch {
          // Ignore if already exited
        }
      }
    }

    this.emit('state', { ...h.session });

    const waitAll = Promise.all([killWork, h.exitPromise]).then(() => undefined);
    h.stopPromise = new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(bound);
        resolve();
      };
      const bound = setTimeout(finish, Math.max(100, timeoutMs));
      bound.unref?.();
      void waitAll.then(finish);
    });
    return h.stopPromise;
  }

  stop(sessionId: string): boolean {
    const h = this.handles.get(sessionId);
    if (!h) return false;
    void this.initiateStop(sessionId, h);
    return true;
  }

  async stopAndWait(sessionId: string, timeoutMs = 3000): Promise<boolean> {
    const h = this.handles.get(sessionId);
    if (!h) return false;
    await this.initiateStop(sessionId, h, timeoutMs);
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

  async stopAllAndWait(timeoutMs = 3000): Promise<void> {
    const ids = [...this.handles.keys()];
    if (!ids.length) return;
    await Promise.all(ids.map((id) => this.stopAndWait(id, timeoutMs)));
  }
}
