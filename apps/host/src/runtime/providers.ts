import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProviderInfo, ProviderReadiness } from '@forge/protocol';
import { planSpawn, resolveExecutable } from './resolveExecutable.ts';

export interface ProviderDef {
  id: string;
  name: string;
  command: string;
  kind: 'cli' | 'simulator';
  installHint: string;
  supportsBriefArg: boolean;
  briefArgs?: (prompt: string) => string[];
  /** Provider-scoped env vars allowed through strict env allowlisting. */
  allowedEnvKeys?: readonly string[];
  /** Optional non-interactive auth/status probe args (must never prompt or hang). */
  authProbeArgs?: readonly string[];
  /** Whether the CLI exposes a native session resume flag/subcommand. */
  supportsResume?: boolean;
  /** Human-readable resume flag hint when supportsResume is true. */
  resumeHint?: string;
}

export interface ProviderCapabilities {
  id: string;
  kind: 'cli' | 'simulator';
  supportsBriefArg: boolean;
  supportsAuthProbe: boolean;
  supportsResume: boolean;
  resumeHint: string | null;
}

const SIMULATOR_SCRIPT = fileURLToPath(new URL('../agents/simulator.mjs', import.meta.url));
const PROBE_TIMEOUT_MS = 4500;

/**
 * Curated, verified provider set. No permission-bypass or auto-approve flags
 * are ever injected into any real CLI provider.
 */
export const PROVIDERS: ProviderDef[] = [
  {
    id: 'simulator',
    name: 'Local Simulator (Demo)',
    command: process.execPath,
    kind: 'simulator',
    installHint: 'Built-in deterministic agent runner for offline demos and CI verification.',
    supportsBriefArg: true,
    briefArgs: (prompt) => [SIMULATOR_SCRIPT, prompt],
    allowedEnvKeys: [],
    supportsResume: false,
  },
  {
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    kind: 'cli',
    installHint: 'npm install -g @anthropic-ai/claude-code',
    supportsBriefArg: true,
    briefArgs: (prompt) => [prompt],
    allowedEnvKeys: ['ANTHROPIC_API_KEY'],
    authProbeArgs: ['auth', 'status'],
    supportsResume: true,
    resumeHint: 'claude --resume <session-id>',
  },
  {
    id: 'codex',
    name: 'OpenAI Codex',
    command: 'codex',
    kind: 'cli',
    installHint: 'npm install -g @openai/codex',
    supportsBriefArg: true,
    briefArgs: (prompt) => [prompt],
    allowedEnvKeys: ['OPENAI_API_KEY'],
    authProbeArgs: ['login', 'status'],
    supportsResume: true,
    resumeHint: 'codex exec resume <session-id>',
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    command: 'gemini',
    kind: 'cli',
    installHint: 'npm install -g @google/gemini-cli',
    supportsBriefArg: true,
    briefArgs: (prompt) => ['--prompt-interactive', prompt],
    allowedEnvKeys: ['GEMINI_API_KEY'],
    supportsResume: false,
  },
  {
    id: 'agy',
    name: 'Google Antigravity',
    command: 'agy',
    kind: 'cli',
    installHint: 'Install the Antigravity CLI and ensure `agy` is on PATH.',
    supportsBriefArg: false,
    allowedEnvKeys: [],
    supportsResume: false,
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot CLI',
    command: 'copilot',
    kind: 'cli',
    installHint: 'npm install -g @github/copilot',
    supportsBriefArg: false,
    allowedEnvKeys: [],
    supportsResume: false,
  },
];

export function findProvider(id: string): ProviderDef | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

export function getProviderCapabilities(id: string): ProviderCapabilities | null {
  const p = findProvider(id);
  if (!p) return null;
  return {
    id: p.id,
    kind: p.kind,
    supportsBriefArg: p.supportsBriefArg,
    supportsAuthProbe: Boolean(p.authProbeArgs?.length),
    supportsResume: Boolean(p.supportsResume),
    resumeHint: p.resumeHint ?? null,
  };
}

export function simulatorScriptPath(): string {
  return path.resolve(SIMULATOR_SCRIPT);
}

export interface ProbeResult {
  ok: boolean;
  output: string;
  timedOut?: boolean;
}

const NEEDS_AUTH_RE = /not logged in|unauthenticated|login required|sign in|missing api key|no credentials|invalid api key|unauthorized|expired/i;
const AUTH_OK_RE = /\blogged in\b|\bauthenticated\b|\bsigned in\b/i;

function sanitizeProbeSnippet(text: string): string {
  // Never leak emails, org IDs, or API tokens into readinessDetail/UI/logs.
  return text
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[redacted]')
    .replace(/\b(?:sk|pk|ghp|gho|AIza)[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean)
    ?.slice(0, 140) ?? '';
}

/**
 * Pure parser converting CLI version + auth probe output into honest readiness
 * status and credential-free detail text. Exported for deterministic unit tests.
 */
export function assessReadinessFromProbe(
  def: Pick<ProviderDef, 'id' | 'command' | 'installHint' | 'allowedEnvKeys' | 'authProbeArgs'>,
  resolvedPath: string | null,
  version: string | null,
  authRes: ProbeResult | null,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): { readiness: ProviderReadiness; readinessDetail: string } {
  if (!resolvedPath) {
    return {
      readiness: 'missing',
      readinessDetail: `Unavailable: executable "${def.command}" not found on PATH. ${def.installHint}`,
    };
  }

  const versionLabel = version ? ` (${version})` : '';

  if (def.id === 'claude' && authRes && authRes.output) {
    try {
      const parsed = JSON.parse(authRes.output) as {
        loggedIn?: unknown;
        authMethod?: unknown;
        loginExpiresAt?: unknown;
      };
      if (parsed && typeof parsed === 'object' && typeof parsed.loggedIn === 'boolean') {
        if (!parsed.loggedIn) {
          return {
            readiness: 'needs-auth',
            readinessDetail: `Installed${versionLabel}; not authenticated. Run \`claude auth login\`.`,
          };
        }
        const method = typeof parsed.authMethod === 'string' && parsed.authMethod ? parsed.authMethod : 'stored login';
        if (typeof parsed.loginExpiresAt === 'string') {
          const expMs = Date.parse(parsed.loginExpiresAt);
          if (Number.isFinite(expMs) && expMs < nowMs) {
            return {
              readiness: 'needs-auth',
              readinessDetail: `Installed${versionLabel}; stored ${method} token expired on ${parsed.loginExpiresAt.slice(0, 10)}. Re-authenticate before running tasks.`,
            };
          }
        }
        return {
          readiness: 'ready',
          readinessDetail: `Installed${versionLabel}, compatible; authenticated via ${method}.`,
        };
      }
    } catch {
      // Fall through to generic text parser below.
    }
  }

  if (authRes) {
    if (authRes.timedOut) {
      return {
        readiness: 'unknown',
        readinessDetail: `Installed${versionLabel}; auth status probe timed out before confirming readiness.`,
      };
    }
    if (NEEDS_AUTH_RE.test(authRes.output)) {
      return {
        readiness: 'needs-auth',
        readinessDetail: `Installed${versionLabel}; authentication required (${sanitizeProbeSnippet(authRes.output) || 'not logged in'}).`,
      };
    }
    if (authRes.ok && AUTH_OK_RE.test(authRes.output)) {
      return {
        readiness: 'ready',
        readinessDetail: `Installed${versionLabel}, compatible; ${sanitizeProbeSnippet(authRes.output) || 'authenticated'}.`,
      };
    }
    if (!authRes.ok) {
      return {
        readiness: 'unknown',
        readinessDetail: `Installed${versionLabel}; auth probe exited non-zero and did not confirm authentication.`,
      };
    }
  }

  const configuredEnvKeys = (def.allowedEnvKeys ?? []).filter((k) => Boolean(env[k]?.trim()));
  if (configuredEnvKeys.length) {
    return {
      readiness: 'unknown',
      readinessDetail: `Installed${versionLabel}; ${configuredEnvKeys.join(', ')} is set but credentials were not verified by probe.`,
    };
  }

  return {
    readiness: 'unknown',
    readinessDetail: version
      ? `Installed${versionLabel}, compatible; authentication status not verified by probe.`
      : 'Executable found, but version probe failed (unavailable or incompatible).',
  };
}

function runBoundedProbe(resolvedPath: string, probeArgs: readonly string[], timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const spec = planSpawn(resolvedPath, [...probeArgs], process.env);
    const isWinCmd = process.platform === 'win32' && spec.shell;
    const file = isWinCmd ? 'cmd.exe' : spec.file;
    const quotedArgs = probeArgs.map((a) => (/[\s"]/g.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
    const args = isWinCmd ? ['/d', '/s', '/c', `"${resolvedPath}" ${quotedArgs}`.trim()] : spec.args;
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, windowsVerbatimArguments: isWinCmd },
      (err, stdout, stderr) => {
        const raw = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.trim();
        const timedOut = Boolean((err as { killed?: boolean } | null)?.killed);
        resolve({ ok: !err, output: raw.slice(0, 2048), timedOut });
      },
    );
  });
}

async function probeVersion(resolvedPath: string): Promise<string | null> {
  const res = await runBoundedProbe(resolvedPath, ['--version']);
  if (!res.ok) return null;
  const first = res.output.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? null;
  return first ? first.slice(0, 64) : null;
}

/**
 * Honestly assesses CLI readiness without claiming authentication unless
 * verified by real non-interactive probe output.
 */
async function assessCliReadiness(
  def: ProviderDef,
  resolvedPath: string | null,
  version: string | null,
): Promise<{ readiness: ProviderReadiness; readinessDetail: string }> {
  if (!resolvedPath) {
    return assessReadinessFromProbe(def, null, null, null);
  }
  const authRes = def.authProbeArgs?.length ? await runBoundedProbe(resolvedPath, def.authProbeArgs) : null;
  return assessReadinessFromProbe(def, resolvedPath, version, authRes);
}

export async function discoverProviders(enableSimulator = true): Promise<ProviderInfo[]> {
  const list = PROVIDERS.filter((p) => p.kind === 'cli' || enableSimulator);
  return Promise.all(
    list.map(async (p): Promise<ProviderInfo> => {
      if (p.kind === 'simulator') {
        return {
          id: p.id,
          name: p.name,
          command: 'node simulator.mjs',
          installed: true,
          resolvedPath: SIMULATOR_SCRIPT,
          version: 'builtin',
          kind: 'simulator',
          isSimulator: true,
          readiness: 'simulator',
          readinessDetail: 'Local demo simulator — executes scripted worktree steps, not a real AI model.',
          installHint: p.installHint,
          supportsBriefArg: true,
        };
      }
      const resolvedPath = resolveExecutable(p.command);
      const version = resolvedPath ? await probeVersion(resolvedPath) : null;
      const { readiness, readinessDetail } = await assessCliReadiness(p, resolvedPath, version);
      return {
        id: p.id,
        name: p.name,
        command: p.command,
        installed: Boolean(resolvedPath),
        resolvedPath,
        version,
        kind: p.kind,
        isSimulator: false,
        readiness,
        readinessDetail,
        installHint: p.installHint,
        supportsBriefArg: p.supportsBriefArg,
      };
    }),
  );
}
