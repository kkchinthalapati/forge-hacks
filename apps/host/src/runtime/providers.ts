import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApiWireFormat, ProviderInfo, ProviderKind, ProviderReadiness, ProviderTestResult } from '@forge/protocol';
import type { CustomCliAdapter } from '../../../../packages/protocol/src/agentsAuto.ts';
import type { ProviderCredentialStore, ProviderRuntimeConfig } from './providerCredentials.ts';
import { maskApiKey } from './providerCredentials.ts';
import { redactText } from './redact.ts';
import { planSpawn, resolveExecutable } from './resolveExecutable.ts';

export interface ProviderDef {
  id: string;
  name: string;
  command: string;
  kind: ProviderKind;
  installHint: string;
  supportsBriefArg: boolean;
  briefArgs?: (prompt: string, allowedCommands?: string[]) => string[];
  /** Provider-scoped env vars allowed through strict env allowlisting. */
  allowedEnvKeys?: readonly string[];
  /** Primary env var name to populate when an API key is saved in ProviderCredentialStore. */
  apiKeyEnvKey?: string;
  /** Primary env var name to populate when a custom baseUrl is saved in ProviderCredentialStore. */
  baseUrlEnvKey?: string;
  /** Primary env var name to populate when a defaultModel is saved in ProviderCredentialStore. */
  modelEnvKey?: string;
  /** Optional non-interactive auth/status probe args (must never prompt or hang). */
  authProbeArgs?: readonly string[];
  /** Whether the CLI exposes a native session resume flag/subcommand. */
  supportsResume?: boolean;
  /** Human-readable resume flag hint when supportsResume is true. */
  resumeHint?: string;
  /** API provider metadata (when kind === 'api'). */
  apiWireFormat?: ApiWireFormat;
  defaultBaseUrl?: string;
  defaultModel?: string;
  requiresApiKey?: boolean;
}

export interface ProviderCapabilities {
  id: string;
  kind: ProviderKind;
  supportsBriefArg: boolean;
  supportsAuthProbe: boolean;
  supportsResume: boolean;
  resumeHint: string | null;
}

const SIMULATOR_SCRIPT = fileURLToPath(new URL('../agents/simulator.mjs', import.meta.url));

/**
 * Claude permission rules for the project's own check commands. Each rule is an
 * exact match, so a command that could widen it (wildcards, brackets, chaining,
 * quotes) is left out and simply stays blocked.
 */
function claudeCommandRules(commands: string[]): string[] {
  const safe = commands.map((cmd) => cmd.trim()).filter((cmd) => /^[\w./:@=-]+(?: [\w./:@=-]+)*$/.test(cmd));
  return [...new Set(safe)].flatMap(claudeShellRules);
}

/** On Windows, Claude may run commands through its PowerShell tool, which has rules of its own. */
function claudeShellRules(rule: string): string[] {
  return process.platform === 'win32' ? [`Bash(${rule})`, `PowerShell(${rule})`] : [`Bash(${rule})`];
}

const PROBE_TIMEOUT_MS = 4500;
const OLLAMA_PROBE_TIMEOUT_MS = 800;
const CONNECTIVITY_TEST_TIMEOUT_MS = 8000;

/**
 * Curated, verified provider set. Real CLI providers run in scoped non-interactive
 * or workspace-write modes without bypassing sandbox boundaries (never using
 * `--dangerously-bypass-approvals-and-sandbox`).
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
    // Without a TTY Claude cannot ask for permission, so it would refuse every edit. Allow file edits, the forge CLI and the project's own check commands only.
    briefArgs: (prompt, allowedCommands = []) => [
      '-p', prompt, '--permission-mode', 'acceptEdits',
      `--allowedTools=${[...claudeShellRules('forge:*'), ...claudeCommandRules(allowedCommands)].join(',')}`,
    ],
    allowedEnvKeys: [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_MODEL',
    ],
    apiKeyEnvKey: 'ANTHROPIC_API_KEY',
    baseUrlEnvKey: 'ANTHROPIC_BASE_URL',
    modelEnvKey: 'ANTHROPIC_MODEL',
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
    briefArgs: (prompt) => ['exec', '--sandbox', 'workspace-write', prompt],
    allowedEnvKeys: [
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'OPENAI_ORG_ID',
      'OPENAI_PROJECT',
    ],
    apiKeyEnvKey: 'OPENAI_API_KEY',
    baseUrlEnvKey: 'OPENAI_BASE_URL',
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
    allowedEnvKeys: [
      'GEMINI_API_KEY',
      'GEMINI_BASE_URL',
      'GOOGLE_API_KEY',
    ],
    apiKeyEnvKey: 'GEMINI_API_KEY',
    baseUrlEnvKey: 'GEMINI_BASE_URL',
    supportsResume: false,
  },
  {
    id: 'agy',
    name: 'Google Antigravity',
    command: 'agy',
    kind: 'cli',
    installHint: 'Install the Antigravity CLI and ensure `agy` is on PATH.',
    supportsBriefArg: true,
    briefArgs: (prompt) => ['-p', prompt, '--mode', 'accept-edits', '--settings', '{"permissions":{"allow":["command(*)"]}}'],
    allowedEnvKeys: [],
    supportsResume: false,
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot CLI',
    command: 'copilot',
    kind: 'cli',
    installHint: 'npm install -g @github/copilot',
    supportsBriefArg: true,
    briefArgs: (prompt) => ['-p', prompt, '--allow-all-tools', '--no-ask-user', '--no-color'],
    allowedEnvKeys: [
      'COPILOT_GITHUB_TOKEN',
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'COPILOT_PROVIDER_BASE_URL',
      'COPILOT_PROVIDER_API_KEY',
    ],
    apiKeyEnvKey: 'COPILOT_PROVIDER_API_KEY',
    baseUrlEnvKey: 'COPILOT_PROVIDER_BASE_URL',
    supportsResume: false,
  },
];

/** Additional headless CLI adapters supported out-of-the-box. */
export const EXTRA_CLI_PROVIDERS: ProviderDef[] = [
  {
    id: 'opencode',
    name: 'OpenCode CLI',
    command: 'opencode',
    kind: 'cli',
    installHint: 'Install OpenCode CLI (`npm install -g opencode-ai`) and ensure `opencode` is on PATH.',
    supportsBriefArg: true,
    briefArgs: (prompt) => ['run', prompt],
    allowedEnvKeys: [
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_BASE_URL',
      'GEMINI_API_KEY',
      'OPENROUTER_API_KEY',
    ],
    apiKeyEnvKey: 'OPENAI_API_KEY',
    baseUrlEnvKey: 'OPENAI_BASE_URL',
    supportsResume: false,
  },
  {
    id: 'aider',
    name: 'Aider CLI',
    command: 'aider',
    kind: 'cli',
    installHint: 'pip install aider-chat',
    supportsBriefArg: true,
    briefArgs: (prompt) => ['--yes-always', '--no-auto-commits', '--message', prompt],
    allowedEnvKeys: [
      'OPENAI_API_KEY',
      'OPENAI_API_BASE',
      'OPENAI_BASE_URL',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'OPENROUTER_API_KEY',
    ],
    apiKeyEnvKey: 'OPENAI_API_KEY',
    baseUrlEnvKey: 'OPENAI_API_BASE',
    supportsResume: false,
  },
];

/** Built-in Direct API-Key providers executed by ApiAgentRunner without any vendor CLI binary. */
export const API_PROVIDERS: ProviderDef[] = [
  {
    id: 'openai-api',
    name: 'OpenAI (Direct API)',
    command: 'api:openai',
    kind: 'api',
    apiWireFormat: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
    requiresApiKey: true,
    installHint: 'Configure an OpenAI API key in Providers or set OPENAI_API_KEY.',
    supportsBriefArg: true,
    allowedEnvKeys: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'],
    apiKeyEnvKey: 'OPENAI_API_KEY',
    baseUrlEnvKey: 'OPENAI_BASE_URL',
    supportsResume: false,
  },
  {
    id: 'anthropic-api',
    name: 'Anthropic (Direct API)',
    command: 'api:anthropic',
    kind: 'api',
    apiWireFormat: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-20250514',
    requiresApiKey: true,
    installHint: 'Configure an Anthropic API key in Providers or set ANTHROPIC_API_KEY.',
    supportsBriefArg: true,
    allowedEnvKeys: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'],
    apiKeyEnvKey: 'ANTHROPIC_API_KEY',
    baseUrlEnvKey: 'ANTHROPIC_BASE_URL',
    supportsResume: false,
  },
  {
    id: 'gemini-api',
    name: 'Google Gemini (Direct API)',
    command: 'api:gemini',
    kind: 'api',
    apiWireFormat: 'gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    requiresApiKey: true,
    installHint: 'Configure a Gemini API key in Providers or set GEMINI_API_KEY / GOOGLE_API_KEY.',
    supportsBriefArg: true,
    allowedEnvKeys: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_BASE_URL'],
    apiKeyEnvKey: 'GEMINI_API_KEY',
    baseUrlEnvKey: 'GEMINI_BASE_URL',
    supportsResume: false,
  },
  {
    id: 'openrouter-api',
    name: 'OpenRouter (Direct API)',
    command: 'api:openrouter',
    kind: 'api',
    apiWireFormat: 'openai',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    requiresApiKey: true,
    installHint: 'Configure an OpenRouter API key in Providers or set OPENROUTER_API_KEY.',
    supportsBriefArg: true,
    allowedEnvKeys: ['OPENROUTER_API_KEY'],
    apiKeyEnvKey: 'OPENROUTER_API_KEY',
    supportsResume: false,
  },
  {
    id: 'ollama-api',
    name: 'Ollama / OpenAI-Compatible (Local API)',
    command: 'api:ollama',
    kind: 'api',
    apiWireFormat: 'openai',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:7b',
    requiresApiKey: false,
    installHint: 'Start Ollama locally (http://127.0.0.1:11434) or save a custom OpenAI-compatible baseUrl.',
    supportsBriefArg: true,
    allowedEnvKeys: ['OLLAMA_HOST', 'OLLAMA_BASE_URL'],
    baseUrlEnvKey: 'OLLAMA_BASE_URL',
    supportsResume: false,
  },
];

export const ALL_BUILTIN_PROVIDERS: ProviderDef[] = [
  ...PROVIDERS,
  ...EXTRA_CLI_PROVIDERS,
  ...API_PROVIDERS,
];

export function findProvider(id: string): ProviderDef | undefined {
  return ALL_BUILTIN_PROVIDERS.find((p) => p.id === id);
}

export function getProviderCapabilities(id: string): ProviderCapabilities | null {
  const p = findProvider(id);
  if (!p) return null;
  return {
    id: p.id,
    kind: p.kind,
    supportsBriefArg: p.supportsBriefArg,
    supportsAuthProbe: Boolean(p.authProbeArgs?.length) || p.kind === 'api',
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
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
}

const NEEDS_AUTH_RE = /not logged in|unauthenticated|login required|sign in|missing api key|no credentials|invalid api key|unauthorized|expired/i;
const AUTH_OK_RE = /\blogged in\b|\bauthenticated\b|\bsigned in\b/i;
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const VERSION_TOKEN_RE = /\bv?\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9.-]+)?\b/;

function sanitizeProbeSnippet(text: string): string {
  // Never leak emails, org IDs, or API tokens into readinessDetail/UI/logs.
  return redactText(text)
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[redacted]')
    .replace(/\b(?:sk|pk|ghp|gho|AIza)[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean)
    ?.slice(0, 140) ?? '';
}

/**
 * Extracts a clean, concise version string from combined CLI stdout/stderr.
 * Prefers lines containing a semver-like version token; falls back to the first
 * non-empty line only when `allowFallback` is true (i.e. exit code 0).
 */
export function extractVersionString(stdout: string, stderr: string, allowFallback = true): string | null {
  const lines = [stdout, stderr]
    .flatMap((chunk) => chunk.replace(ANSI_ESCAPE_RE, '').split(/\r?\n/))
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  const versionLine = lines.find((line) => VERSION_TOKEN_RE.test(line));
  const picked = versionLine ?? (allowFallback ? lines[0] : null);
  return picked ? picked.replace(/[.,;:]+$/, '').trim().slice(0, 64) : null;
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

export function runBoundedProbe(resolvedPath: string, probeArgs: readonly string[], timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const spec = planSpawn(resolvedPath, [...probeArgs], process.env);
    const isWinCmd = process.platform === 'win32' && spec.shell;
    const file = isWinCmd ? 'cmd.exe' : spec.file;
    const quotedArgs = probeArgs.map((a) => (/[\s"]/g.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
    // Wrap the command in outer quotes for `cmd.exe /s /c` so paths containing spaces execute reliably.
    const cmdLine = quotedArgs ? `""${resolvedPath}" ${quotedArgs}"` : `""${resolvedPath}""`;
    const args = isWinCmd ? ['/d', '/s', '/c', cmdLine] : spec.args;
    try {
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      const child = execFile(
        file,
        args,
        { windowsHide: true, windowsVerbatimArguments: isWinCmd },
        (err, stdout, stderr) => {
          clearTimeout(timer);
          const out = typeof stdout === 'string' ? stdout : String(stdout ?? '');
          const errOut = typeof stderr === 'string' ? stderr : String(stderr ?? '');
          const raw = `${out}\n${errOut}`.trim();
          resolve({ ok: !err && !timedOut, output: raw.slice(0, 2048), stdout: out, stderr: errOut, timedOut });
        },
      );
      timer = setTimeout(() => {
        timedOut = true;
        // Behind cmd.exe the CLI is a grandchild, so killing the direct child would leave it running.
        if (process.platform === 'win32' && child.pid) {
          execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => child.kill());
        } else {
          child.kill();
        }
      }, timeoutMs);
    } catch {
      resolve({ ok: false, output: '', stdout: '', stderr: '', timedOut: false });
    }
  });
}

export async function probeVersion(resolvedPath: string, timeoutMs = 8000): Promise<string | null> {
  const res = await runBoundedProbe(resolvedPath, ['--version'], timeoutMs);
  if (res.timedOut) return null;
  return extractVersionString(res.stdout ?? res.output, res.stderr ?? '', res.ok);
}

/** Resolves effective API key, baseUrl, and defaultModel for an API provider from credential store + env. */
export function resolveApiProviderRuntime(
  def: ProviderDef,
  stored: ProviderRuntimeConfig | null,
  env: NodeJS.ProcessEnv = process.env,
): {
  apiKey: string | null;
  apiKeySource: 'stored' | 'env' | 'none';
  baseUrl: string;
  baseUrlConfigured: boolean;
  model: string;
} {
  let apiKey: string | null = null;
  let apiKeySource: 'stored' | 'env' | 'none' = 'none';
  if (stored?.apiKey?.trim()) {
    apiKey = stored.apiKey.trim();
    apiKeySource = 'stored';
  } else {
    const keyEnvCandidates = (def.allowedEnvKeys ?? []).filter((k) => !k.endsWith('_BASE_URL') && !k.endsWith('_HOST'));
    for (const k of keyEnvCandidates) {
      const val = env[k]?.trim();
      if (val) {
        apiKey = val;
        apiKeySource = 'env';
        break;
      }
    }
  }

  let baseUrl = def.defaultBaseUrl ?? '';
  let baseUrlConfigured = false;
  if (stored?.baseUrl?.trim()) {
    baseUrl = stored.baseUrl.trim().replace(/\/+$/, '');
    baseUrlConfigured = true;
  } else {
    const urlEnvCandidates = [def.baseUrlEnvKey, ...(def.allowedEnvKeys ?? []).filter((k) => k.endsWith('_BASE_URL') || k.endsWith('_HOST'))].filter(
      (k): k is string => Boolean(k),
    );
    for (const k of urlEnvCandidates) {
      const val = env[k]?.trim();
      if (val) {
        baseUrl = val.replace(/\/+$/, '');
        if (def.id === 'ollama-api' && !baseUrl.endsWith('/v1')) {
          baseUrl = `${baseUrl}/v1`;
        }
        baseUrlConfigured = true;
        break;
      }
    }
  }

  const model = stored?.defaultModel?.trim() || def.defaultModel || 'default';
  return { apiKey, apiKeySource, baseUrl, baseUrlConfigured, model };
}

export async function probeOllamaReachable(
  baseUrl: string,
  timeoutMs = OLLAMA_PROBE_TIMEOUT_MS,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; modelsCount: number | null; detail: string }> {
  try {
    const u = new URL(baseUrl);
    const tagsUrl = `${u.origin}/api/tags`;
    const res = await fetchFn(tagsUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return { ok: false, modelsCount: null, detail: `Ollama responded with HTTP ${res.status}.` };
    }
    const body = (await res.json().catch(() => ({}))) as { models?: unknown[] };
    const modelsCount = Array.isArray(body.models) ? body.models.length : null;
    return {
      ok: true,
      modelsCount,
      detail: modelsCount !== null ? `Local Ollama reachable (${modelsCount} model(s)).` : 'Local Ollama reachable.',
    };
  } catch {
    return { ok: false, modelsCount: null, detail: 'Local Ollama not reachable.' };
  }
}

export async function assessApiProviderReadiness(
  def: ProviderDef,
  stored: ProviderRuntimeConfig | null,
  env: NodeJS.ProcessEnv = process.env,
  opts: { probeOllama?: boolean; fetchFn?: typeof fetch } = {},
): Promise<{
  installed: boolean;
  readiness: ProviderReadiness;
  readinessDetail: string;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  keyPreview: string | null;
}> {
  const rt = resolveApiProviderRuntime(def, stored, env);
  const hasApiKey = Boolean(rt.apiKey);
  const keyPreview = maskApiKey(rt.apiKey);

  if (def.requiresApiKey === false) {
    if (rt.baseUrlConfigured) {
      return {
        installed: true,
        readiness: 'ready',
        readinessDetail: `Configured local/compatible API endpoint (${rt.baseUrl}, model ${rt.model}).`,
        baseUrl: rt.baseUrl,
        model: rt.model,
        hasApiKey,
        keyPreview,
      };
    }
    if (opts.probeOllama !== false) {
      const probe = await probeOllamaReachable(rt.baseUrl, OLLAMA_PROBE_TIMEOUT_MS, opts.fetchFn);
      if (probe.ok) {
        return {
          installed: true,
          readiness: 'ready',
          readinessDetail: `${probe.detail} (${rt.baseUrl}, model ${rt.model}).`,
          baseUrl: rt.baseUrl,
          model: rt.model,
          hasApiKey,
          keyPreview,
        };
      }
    }
    return {
      installed: false,
      readiness: 'missing',
      readinessDetail: `Not configured and local Ollama not reachable at ${rt.baseUrl}. ${def.installHint}`,
      baseUrl: rt.baseUrl,
      model: rt.model,
      hasApiKey,
      keyPreview,
    };
  }

  if (hasApiKey) {
    const sourceLabel = rt.apiKeySource === 'stored' ? 'saved encrypted API key' : 'environment API key';
    return {
      installed: true,
      readiness: 'ready',
      readinessDetail: `Ready via ${sourceLabel} (${rt.baseUrl}, model ${rt.model}).`,
      baseUrl: rt.baseUrl,
      model: rt.model,
      hasApiKey: true,
      keyPreview,
    };
  }

  return {
    installed: false,
    readiness: 'needs-auth',
    readinessDetail: `API key not configured. ${def.installHint}`,
    baseUrl: rt.baseUrl,
    model: rt.model,
    hasApiKey: false,
    keyPreview: null,
  };
}

/**
 * Honestly assesses CLI readiness without claiming authentication unless
 * verified by real non-interactive probe output or a saved credential.
 */
async function assessCliReadiness(
  def: ProviderDef,
  resolvedPath: string | null,
  version: string | null,
  stored: ProviderRuntimeConfig | null = null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readiness: ProviderReadiness; readinessDetail: string }> {
  if (!resolvedPath) {
    return assessReadinessFromProbe(def, null, null, null, env);
  }
  const authRes = def.authProbeArgs?.length ? await runBoundedProbe(resolvedPath, def.authProbeArgs) : null;
  const assessed = assessReadinessFromProbe(def, resolvedPath, version, authRes, env);
  if (assessed.readiness !== 'ready' && stored?.apiKey) {
    const versionLabel = version ? ` (${version})` : '';
    return {
      readiness: 'ready',
      readinessDetail: `Installed${versionLabel}; saved encrypted API key configured.`,
    };
  }
  return assessed;
}

export interface DiscoverProvidersOptions {
  credentials?: ProviderCredentialStore | null;
  customAdapters?: readonly CustomCliAdapter[];
  env?: NodeJS.ProcessEnv;
  probeOllama?: boolean;
  fetchFn?: typeof fetch;
}

export async function discoverProviders(
  enableSimulator = true,
  opts: DiscoverProvidersOptions = {},
): Promise<ProviderInfo[]> {
  const env = opts.env ?? process.env;
  const list = ALL_BUILTIN_PROVIDERS.filter((p) => p.kind !== 'simulator' || enableSimulator);

  const builtinInfos = await Promise.all(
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
          source: 'builtin',
          readiness: 'simulator',
          readinessDetail: 'Local demo simulator — executes scripted worktree steps, not a real AI model.',
          installHint: p.installHint,
          supportsBriefArg: true,
        };
      }
      const stored = opts.credentials?.resolveRuntimeConfig(p.id) ?? null;
      if (p.kind === 'api') {
        const apiState = await assessApiProviderReadiness(p, stored, env, {
          probeOllama: opts.probeOllama ?? false,
          fetchFn: opts.fetchFn,
        });
        return {
          id: p.id,
          name: p.name,
          command: p.command,
          installed: apiState.installed,
          resolvedPath: apiState.installed ? apiState.baseUrl : null,
          version: apiState.model,
          kind: 'api',
          isSimulator: false,
          source: 'builtin',
          readiness: apiState.readiness,
          readinessDetail: apiState.readinessDetail,
          installHint: p.installHint,
          supportsBriefArg: true,
          defaultBaseUrl: apiState.baseUrl,
          defaultModel: apiState.model,
          apiWireFormat: p.apiWireFormat ?? null,
          hasApiKey: apiState.hasApiKey,
          keyPreview: apiState.keyPreview,
        };
      }

      const resolvedPath = resolveExecutable(p.command, env);
      const version = resolvedPath ? await probeVersion(resolvedPath) : null;
      const { readiness, readinessDetail } = await assessCliReadiness(p, resolvedPath, version, stored, env);
      return {
        id: p.id,
        name: p.name,
        command: p.command,
        installed: Boolean(resolvedPath),
        resolvedPath,
        version,
        kind: 'cli',
        isSimulator: false,
        source: 'builtin',
        readiness,
        readinessDetail,
        installHint: p.installHint,
        supportsBriefArg: p.supportsBriefArg,
        defaultBaseUrl: stored?.baseUrl ?? null,
        defaultModel: stored?.defaultModel ?? null,
        hasApiKey: Boolean(stored?.apiKey),
        keyPreview: maskApiKey(stored?.apiKey),
      };
    }),
  );

  const customInfos = await Promise.all(
    (opts.customAdapters ?? [])
      .filter((c) => c.enabled)
      .map(async (c): Promise<ProviderInfo> => {
        const stored = opts.credentials?.resolveRuntimeConfig(c.id) ?? null;
        const resolvedPath = resolveExecutable(c.command, env);
        const version = resolvedPath ? await probeVersion(resolvedPath, 3500) : null;
        const assessed = assessReadinessFromProbe(
          {
            id: c.id,
            command: c.command,
            installHint: c.installHint,
            allowedEnvKeys: c.allowedEnvKeys,
          },
          resolvedPath,
          version,
          null,
          env,
        );
        const readiness: ProviderReadiness =
          resolvedPath && (assessed.readiness === 'ready' || Boolean(stored?.apiKey))
            ? 'ready'
            : assessed.readiness;
        return {
          id: c.id,
          name: c.name,
          command: c.command,
          installed: Boolean(resolvedPath),
          resolvedPath,
          version,
          kind: 'cli',
          isSimulator: false,
          source: 'custom',
          readiness,
          readinessDetail:
            readiness === 'ready' && stored?.apiKey
              ? `Installed${version ? ` (${version})` : ''}; saved encrypted API key configured.`
              : assessed.readinessDetail,
          installHint: c.installHint,
          supportsBriefArg: true,
          defaultBaseUrl: stored?.baseUrl ?? null,
          defaultModel: stored?.defaultModel ?? null,
          hasApiKey: Boolean(stored?.apiKey),
          keyPreview: maskApiKey(stored?.apiKey),
        };
      }),
  );

  return [...builtinInfos, ...customInfos];
}

/**
 * Performs a bounded connectivity/health check for a CLI or API provider
 * (`POST /api/providers/:id/test`). Never leaks raw API keys in errors.
 */
export async function testProviderConnectivity(
  def: ProviderDef,
  opts: {
    credentials?: ProviderCredentialStore | null;
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  } = {},
): Promise<ProviderTestResult> {
  const started = Date.now();
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? CONNECTIVITY_TEST_TIMEOUT_MS;
  const stored = opts.credentials?.resolveRuntimeConfig(def.id) ?? null;
  const redactLiterals = opts.credentials?.getRedactLiterals(def.id) ?? [];

  if (def.kind === 'simulator') {
    return {
      providerId: def.id,
      ok: true,
      kind: 'simulator',
      status: 'simulator',
      detail: 'Local deterministic simulator is available.',
      latencyMs: Date.now() - started,
      version: 'builtin',
    };
  }

  if (def.kind === 'api') {
    const rt = resolveApiProviderRuntime(def, stored, env);
    if (rt.apiKey && rt.apiKey.length >= 6) {
      redactLiterals.push(rt.apiKey);
    }
    if (def.requiresApiKey !== false && !rt.apiKey) {
      return {
        providerId: def.id,
        ok: false,
        kind: 'api',
        status: 'needs-auth',
        detail: `No API key configured for ${def.name}. ${def.installHint}`,
        latencyMs: Date.now() - started,
      };
    }

    try {
      if (def.id === 'ollama-api' && !rt.apiKey) {
        const probe = await probeOllamaReachable(rt.baseUrl, timeoutMs, fetchFn);
        if (probe.ok) {
          return {
            providerId: def.id,
            ok: true,
            kind: 'api',
            status: 'ready',
            detail: probe.detail,
            latencyMs: Date.now() - started,
            modelsCount: probe.modelsCount,
          };
        }
        // Fallback to OpenAI-compatible GET /models for non-Ollama OpenAI-compatible servers
        const res = await fetchFn(`${rt.baseUrl}/models`, {
          method: 'GET',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          return {
            providerId: def.id,
            ok: false,
            kind: 'api',
            status: 'missing',
            detail: redactText(`Endpoint ${rt.baseUrl} returned HTTP ${res.status}.`, redactLiterals),
            latencyMs: Date.now() - started,
          };
        }
        const data = (await res.json().catch(() => ({}))) as { data?: unknown[] };
        const count = Array.isArray(data.data) ? data.data.length : null;
        return {
          providerId: def.id,
          ok: true,
          kind: 'api',
          status: 'ready',
          detail: count !== null ? `Connected to ${rt.baseUrl} (${count} model(s)).` : `Connected to ${rt.baseUrl}.`,
          latencyMs: Date.now() - started,
          modelsCount: count,
        };
      }

      if (def.apiWireFormat === 'anthropic') {
        const res = await fetchFn(`${rt.baseUrl}/models`, {
          method: 'GET',
          headers: {
            'x-api-key': rt.apiKey ?? '',
            'anthropic-version': '2023-06-01',
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          return {
            providerId: def.id,
            ok: false,
            kind: 'api',
            status: res.status === 401 || res.status === 403 ? 'needs-auth' : 'unknown',
            detail: redactText(`Anthropic API returned HTTP ${res.status}.`, redactLiterals),
            latencyMs: Date.now() - started,
          };
        }
        const data = (await res.json().catch(() => ({}))) as { data?: unknown[] };
        const count = Array.isArray(data.data) ? data.data.length : null;
        return {
          providerId: def.id,
          ok: true,
          kind: 'api',
          status: 'ready',
          detail: count !== null ? `Anthropic API verified (${count} model(s)).` : 'Anthropic API verified.',
          latencyMs: Date.now() - started,
          modelsCount: count,
        };
      }

      if (def.apiWireFormat === 'gemini') {
        const url = `${rt.baseUrl}/models?key=${encodeURIComponent(rt.apiKey ?? '')}`;
        const res = await fetchFn(url, {
          method: 'GET',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          return {
            providerId: def.id,
            ok: false,
            kind: 'api',
            status: res.status === 401 || res.status === 403 ? 'needs-auth' : 'unknown',
            detail: redactText(`Gemini API returned HTTP ${res.status}.`, redactLiterals),
            latencyMs: Date.now() - started,
          };
        }
        const data = (await res.json().catch(() => ({}))) as { models?: unknown[] };
        const count = Array.isArray(data.models) ? data.models.length : null;
        return {
          providerId: def.id,
          ok: true,
          kind: 'api',
          status: 'ready',
          detail: count !== null ? `Gemini API verified (${count} model(s)).` : 'Gemini API verified.',
          latencyMs: Date.now() - started,
          modelsCount: count,
        };
      }

      // OpenAI / OpenRouter / OpenAI-compatible
      const headers: Record<string, string> = {};
      if (rt.apiKey) headers.Authorization = `Bearer ${rt.apiKey}`;
      const res = await fetchFn(`${rt.baseUrl}/models`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        return {
          providerId: def.id,
          ok: false,
          kind: 'api',
          status: res.status === 401 || res.status === 403 ? 'needs-auth' : 'unknown',
          detail: redactText(`API returned HTTP ${res.status} from ${rt.baseUrl}/models.`, redactLiterals),
          latencyMs: Date.now() - started,
        };
      }
      const data = (await res.json().catch(() => ({}))) as { data?: unknown[] };
      const count = Array.isArray(data.data) ? data.data.length : null;
      return {
        providerId: def.id,
        ok: true,
        kind: 'api',
        status: 'ready',
        detail: count !== null ? `Connected to ${rt.baseUrl} (${count} model(s)).` : `Connected to ${rt.baseUrl}.`,
        latencyMs: Date.now() - started,
        modelsCount: count,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Connectivity check failed.';
      return {
        providerId: def.id,
        ok: false,
        kind: 'api',
        status: 'unknown',
        detail: redactText(msg, redactLiterals),
        latencyMs: Date.now() - started,
      };
    }
  }

  // CLI provider connectivity check
  const resolvedPath = resolveExecutable(def.command, env);
  if (!resolvedPath) {
    return {
      providerId: def.id,
      ok: false,
      kind: 'cli',
      status: 'missing',
      detail: `Executable "${def.command}" not found on PATH. ${def.installHint}`,
      latencyMs: Date.now() - started,
      version: null,
    };
  }
  const version = await probeVersion(resolvedPath, Math.min(timeoutMs, 5000));
  const assessed = await assessCliReadiness(def, resolvedPath, version, stored, env);
  const ok = Boolean(version) && (assessed.readiness === 'ready' || assessed.readiness === 'unknown');
  return {
    providerId: def.id,
    ok,
    kind: 'cli',
    status: assessed.readiness,
    detail: redactText(assessed.readinessDetail, redactLiterals),
    latencyMs: Date.now() - started,
    version,
  };
}
