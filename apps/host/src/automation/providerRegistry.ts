import type { DatabaseSync } from 'node:sqlite';
import type {
  AdapterPermissionPolicy,
  CreateCustomAdapterRequest,
  CustomCliAdapter,
  ProviderCapabilityTag,
  ProviderModelOption,
  ProviderReasoningEffortOption,
  ProviderRegistryStatus,
  RegisteredProvider,
  ResumeCapabilityDescriptor,
  UpdateCustomAdapterRequest,
} from '../../../../packages/protocol/src/agentsAuto.ts';
import {
  ALL_BUILTIN_PROVIDERS,
  assessApiProviderReadiness,
  assessReadinessFromProbe,
  runBoundedProbe,
  findProvider,
  getProviderCapabilities,
  probeVersion,
  PROVIDERS,
  type ProbeResult,
  type ProviderDef,
} from '../runtime/providers.ts';
import { resolveExecutable } from '../runtime/resolveExecutable.ts';
import { maskApiKey, type ProviderCredentialStore } from '../runtime/providerCredentials.ts';
import { redactText } from '../runtime/redact.ts';

const VALID_ADAPTER_ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const VALID_ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;
const SHELL_META_RE = /[;&|`<>]|\$\(|\r|\n|\0/;
const VALID_TAGS = new Set<ProviderCapabilityTag>(['code', 'plan', 'review', 'fast', 'reasoning', 'resume']);

interface BuiltinMetadata {
  capabilities: ProviderCapabilityTag[];
  models: ProviderModelOption[];
  reasoningEfforts: ProviderReasoningEffortOption[];
  supportsModelFlag: boolean;
  supportsEffortFlag: boolean;
  permissions: AdapterPermissionPolicy;
}

const BUILTIN_METADATA: Record<string, BuiltinMetadata> = {
  simulator: {
    capabilities: ['code', 'plan', 'review', 'fast'],
    models: [],
    reasoningEfforts: [],
    supportsModelFlag: false,
    supportsEffortFlag: false,
    permissions: {
      allowNetwork: false,
      allowShell: false,
      allowFileWrite: true,
      ownedPathsOnly: true,
    },
  },
  claude: {
    capabilities: ['code', 'plan', 'review', 'reasoning', 'resume'],
    models: [
      { id: 'default', label: 'CLI default', default: true },
      { id: 'sonnet', label: 'Sonnet' },
      { id: 'opus', label: 'Opus' },
      { id: 'haiku', label: 'Haiku' },
    ],
    reasoningEfforts: [
      { id: 'medium', label: 'Medium', default: true },
      { id: 'high', label: 'High' },
    ],
    supportsModelFlag: true,
    supportsEffortFlag: false,
    permissions: {
      allowNetwork: true,
      allowShell: true,
      allowFileWrite: true,
      ownedPathsOnly: true,
    },
  },
  codex: {
    capabilities: ['code', 'plan', 'review', 'reasoning', 'resume'],
    models: [
      { id: 'default', label: 'CLI default', default: true },
    ],
    reasoningEfforts: [
      { id: 'low', label: 'Low' },
      { id: 'medium', label: 'Medium', default: true },
      { id: 'high', label: 'High' },
    ],
    supportsModelFlag: true,
    supportsEffortFlag: true,
    permissions: {
      allowNetwork: false,
      allowShell: true,
      allowFileWrite: true,
      ownedPathsOnly: true,
    },
  },
  gemini: {
    capabilities: ['code', 'plan', 'review', 'fast'],
    models: [
      { id: 'default', label: 'CLI default', default: true },
    ],
    reasoningEfforts: [],
    supportsModelFlag: true,
    supportsEffortFlag: false,
    permissions: {
      allowNetwork: true,
      allowShell: true,
      allowFileWrite: true,
      ownedPathsOnly: true,
    },
  },
  agy: {
    capabilities: ['code', 'plan', 'review', 'reasoning'],
    models: [
      { id: 'default', label: 'CLI default', default: true },
    ],
    reasoningEfforts: [],
    supportsModelFlag: false,
    supportsEffortFlag: false,
    permissions: {
      allowNetwork: true,
      allowShell: true,
      allowFileWrite: true,
      ownedPathsOnly: true,
    },
  },
  // Extra CLI & API-key provider metadata
  opencode: {
    capabilities: ['code', 'plan', 'review', 'fast'],
    models: [{ id: 'default', label: 'CLI default', default: true }],
    reasoningEfforts: [],
    supportsModelFlag: true,
    supportsEffortFlag: false,
    permissions: { allowNetwork: true, allowShell: true, allowFileWrite: true, ownedPathsOnly: true },
  },
  aider: {
    capabilities: ['code', 'review', 'fast'],
    models: [{ id: 'default', label: 'CLI default', default: true }],
    reasoningEfforts: [],
    supportsModelFlag: true,
    supportsEffortFlag: false,
    permissions: { allowNetwork: true, allowShell: true, allowFileWrite: true, ownedPathsOnly: true },
  },
  'openai-api': {
    capabilities: ['code', 'plan', 'review', 'fast', 'reasoning'],
    models: [
      { id: 'gpt-4.1-mini', label: 'GPT-4.1 Mini', default: true },
      { id: 'gpt-4.1', label: 'GPT-4.1' },
      { id: 'o4-mini', label: 'o4-mini' },
    ],
    reasoningEfforts: [
      { id: 'low', label: 'Low' },
      { id: 'medium', label: 'Medium', default: true },
      { id: 'high', label: 'High' },
    ],
    supportsModelFlag: true,
    supportsEffortFlag: false,
    permissions: { allowNetwork: true, allowShell: true, allowFileWrite: true, ownedPathsOnly: true },
  },
  'anthropic-api': {
    capabilities: ['code', 'plan', 'review', 'reasoning'],
    models: [
      { id: 'claude-sonnet-4-20250514', label: 'Claude Sonnet 4', default: true },
      { id: 'claude-3-7-sonnet-latest', label: 'Claude 3.7 Sonnet' },
      { id: 'claude-3-5-haiku-latest', label: 'Claude 3.5 Haiku' },
    ],
    reasoningEfforts: [],
    supportsModelFlag: true,
    supportsEffortFlag: false,
    permissions: { allowNetwork: true, allowShell: true, allowFileWrite: true, ownedPathsOnly: true },
  },
  'gemini-api': {
    capabilities: ['code', 'plan', 'review', 'fast'],
    models: [
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', default: true },
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    ],
    reasoningEfforts: [],
    supportsModelFlag: true,
    supportsEffortFlag: false,
    permissions: { allowNetwork: true, allowShell: true, allowFileWrite: true, ownedPathsOnly: true },
  },
  'openrouter-api': {
    capabilities: ['code', 'plan', 'review', 'fast', 'reasoning'],
    models: [
      { id: 'anthropic/claude-sonnet-4', label: 'Claude Sonnet 4 (OpenRouter)', default: true },
      { id: 'openai/gpt-4.1-mini', label: 'GPT-4.1 Mini (OpenRouter)' },
      { id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash (OpenRouter)' },
    ],
    reasoningEfforts: [],
    supportsModelFlag: true,
    supportsEffortFlag: false,
    permissions: { allowNetwork: true, allowShell: true, allowFileWrite: true, ownedPathsOnly: true },
  },
  'ollama-api': {
    capabilities: ['code', 'plan', 'review', 'fast'],
    models: [
      { id: 'qwen2.5-coder:7b', label: 'Qwen 2.5 Coder 7B', default: true },
      { id: 'llama3.1:8b', label: 'Llama 3.1 8B' },
    ],
    reasoningEfforts: [],
    supportsModelFlag: true,
    supportsEffortFlag: false,
    permissions: { allowNetwork: true, allowShell: true, allowFileWrite: true, ownedPathsOnly: true },
  },
  copilot: {
    capabilities: ['code', 'review', 'fast'],
    models: [
      { id: 'default', label: 'CLI default', default: true },
    ],
    reasoningEfforts: [],
    supportsModelFlag: true,
    supportsEffortFlag: false,
    permissions: {
      allowNetwork: true,
      allowShell: true,
      allowFileWrite: true,
      ownedPathsOnly: true,
    },
  },
};

export interface ProviderProbeSnapshot {
  resolvedPath: string | null;
  version: string | null;
  authProbe?: ProbeResult | null;
  authenticated?: boolean;
  statusOverride?: ProviderRegistryStatus;
  detailOverride?: string;
}

export interface ProviderRegistryOptions {
  /** Optional custom probe override (primarily for deterministic unit testing). */
  /** Optional custom probe override (primarily for deterministic unit testing). */
  probe?: (provider: { id: string; command: string; kind: 'cli' | 'api' | 'simulator' }) => Promise<ProviderProbeSnapshot>;
  /** Optional encrypted local credential store for API keys / base URLs / models. */
  credentials?: ProviderCredentialStore | null;
  /** Process env source for credential-key presence checks (never echoed). */
  env?: NodeJS.ProcessEnv;
}

export class AgentsAutoError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'AgentsAutoError';
    this.statusCode = statusCode;
  }
}

export function initProviderRegistryTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS custom_cli_adapters (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      command TEXT NOT NULL,
      args_template_json TEXT NOT NULL,
      capabilities_json TEXT NOT NULL,
      models_json TEXT NOT NULL,
      reasoning_efforts_json TEXT NOT NULL,
      supports_model_flag INTEGER NOT NULL DEFAULT 0,
      supports_effort_flag INTEGER NOT NULL DEFAULT 0,
      supports_resume INTEGER NOT NULL DEFAULT 0,
      resume_hint TEXT,
      allowed_env_keys_json TEXT NOT NULL,
      permissions_json TEXT NOT NULL,
      install_hint TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sanitizeTags(tags: readonly string[] | undefined): ProviderCapabilityTag[] {
  if (!tags?.length) return ['code'];
  const out = new Set<ProviderCapabilityTag>();
  for (const tag of tags) {
    if (VALID_TAGS.has(tag as ProviderCapabilityTag)) {
      out.add(tag as ProviderCapabilityTag);
    }
  }
  return out.size ? [...out] : ['code'];
}

function sanitizeEnvKeys(keys: readonly string[] | undefined): string[] {
  if (!keys) return [];
  const out = new Set<string>();
  for (const raw of keys) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.includes('=')) {
      throw new AgentsAutoError(400, `allowedEnvKeys must contain variable names only (not key=value assignments): "${trimmed.split('=')[0]}"`);
    }
    if (!VALID_ENV_KEY_RE.test(trimmed)) {
      throw new AgentsAutoError(400, `Invalid env var key name: "${trimmed}"`);
    }
    if (trimmed.toUpperCase().startsWith('FORGE_')) {
      throw new AgentsAutoError(400, `Host FORGE_* environment keys cannot be passed to adapters: "${trimmed}"`);
    }
    out.add(trimmed);
  }
  return [...out];
}

function validateCommand(command: string): string {
  const clean = command.trim();
  if (!clean) throw new AgentsAutoError(400, 'Adapter command is required.');
  if (SHELL_META_RE.test(clean)) {
    throw new AgentsAutoError(400, 'Adapter command must not contain shell metacharacters or null bytes.');
  }
  return clean;
}

function validatePermissions(p: AdapterPermissionPolicy): AdapterPermissionPolicy {
  return {
    allowNetwork: Boolean(p.allowNetwork),
    allowShell: Boolean(p.allowShell),
    allowFileWrite: Boolean(p.allowFileWrite),
    ownedPathsOnly: Boolean(p.ownedPathsOnly),
  };
}

function buildResumeDescriptor(
  providerId: string,
  supported: boolean,
  hint: string | null,
  hasNativeSessionId = false,
): ResumeCapabilityDescriptor {
  if (supported && hasNativeSessionId) {
    return {
      supported: true,
      mode: 'native-resume',
      hint,
      requiresNativeSessionId: true,
      recoverySummary: `${providerId} supports native session resume (${hint ?? 'native flag'}) using the recorded session ID.`,
    };
  }
  if (supported) {
    return {
      supported: true,
      mode: 'fresh-relaunch',
      hint,
      requiresNativeSessionId: true,
      recoverySummary: `${providerId} supports native resume (${hint ?? 'native flag'}), but no provider-native session ID is recorded yet; interrupted tasks relaunch fresh with recovery context.`,
    };
  }
  return {
    supported: false,
    mode: 'fresh-relaunch',
    hint: null,
    requiresNativeSessionId: false,
    recoverySummary: `${providerId} does not expose verified native resume; interrupted tasks must use fresh-relaunch with preserved recovery context.`,
  };
}

export class ProviderRegistry {
  private readonly db: DatabaseSync;
  private readonly customProbe?: ProviderRegistryOptions['probe'];
  private readonly credentials: ProviderCredentialStore | null;
  private readonly env: NodeJS.ProcessEnv;

  constructor(db: DatabaseSync, opts: ProviderRegistryOptions = {}) {
    this.db = db;
    this.customProbe = opts.probe;
    this.credentials = opts.credentials ?? null;
    this.env = opts.env ?? process.env;
  }

  private mapCustomRow(row: Record<string, unknown>): CustomCliAdapter {
    return {
      id: String(row.id),
      name: String(row.name),
      command: String(row.command),
      argsTemplate: parseJson<string[]>(row.args_template_json, []),
      capabilities: sanitizeTags(parseJson<string[]>(row.capabilities_json, ['code'])),
      models: parseJson<ProviderModelOption[]>(row.models_json, []),
      reasoningEfforts: parseJson<ProviderReasoningEffortOption[]>(row.reasoning_efforts_json, []),
      supportsModelFlag: Boolean(row.supports_model_flag),
      supportsEffortFlag: Boolean(row.supports_effort_flag),
      supportsResume: Boolean(row.supports_resume),
      resumeHint: row.resume_hint ? String(row.resume_hint) : null,
      allowedEnvKeys: parseJson<string[]>(row.allowed_env_keys_json, []),
      permissions: validatePermissions(
        parseJson<AdapterPermissionPolicy>(row.permissions_json, {
          allowNetwork: false,
          allowShell: false,
          allowFileWrite: true,
          ownedPathsOnly: true,
        }),
      ),
      installHint: String(row.install_hint ?? ''),
      enabled: Boolean(row.enabled),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  listCustomAdapters(): CustomCliAdapter[] {
    const rows = this.db.prepare('SELECT * FROM custom_cli_adapters ORDER BY created_at ASC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCustomRow(r));
  }

  getCustomAdapter(id: string): CustomCliAdapter | null {
    const row = this.db.prepare('SELECT * FROM custom_cli_adapters WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapCustomRow(row) : null;
  }

  createCustomAdapter(req: CreateCustomAdapterRequest): CustomCliAdapter {
    const id = req.id.trim().toLowerCase();
    if (!VALID_ADAPTER_ID_RE.test(id)) {
      throw new AgentsAutoError(400, 'Adapter id must be 2-40 chars: lowercase letters, digits, hyphens, or underscores.');
    }
    if (findProvider(id)) {
      throw new AgentsAutoError(409, `Adapter id "${id}" conflicts with a built-in provider.`);
    }
    if (this.getCustomAdapter(id)) {
      throw new AgentsAutoError(409, `Custom adapter "${id}" already exists.`);
    }
    const name = req.name.trim();
    if (!name) throw new AgentsAutoError(400, 'Adapter name is required.');
    const command = validateCommand(req.command);
    const allowedEnvKeys = sanitizeEnvKeys(req.allowedEnvKeys);
    const permissions = validatePermissions(req.permissions);
    const capabilities = sanitizeTags(req.capabilities);
    if (req.supportsResume && !capabilities.includes('resume')) {
      capabilities.push('resume');
    }
    const argsTemplate = (req.argsTemplate ?? []).map((a) => redactText(String(a)));
    const models = Array.isArray(req.models) ? req.models.filter((m) => m && typeof m.id === 'string' && m.id.trim()) : [];
    const reasoningEfforts = Array.isArray(req.reasoningEfforts)
      ? req.reasoningEfforts.filter((e) => e && typeof e.id === 'string' && e.id.trim())
      : [];
    const now = Date.now();
    const adapter: CustomCliAdapter = {
      id,
      name,
      command,
      argsTemplate,
      capabilities,
      models,
      reasoningEfforts,
      supportsModelFlag: Boolean(req.supportsModelFlag),
      supportsEffortFlag: Boolean(req.supportsEffortFlag),
      supportsResume: Boolean(req.supportsResume),
      resumeHint: req.resumeHint?.trim() || null,
      allowedEnvKeys,
      permissions,
      installHint: req.installHint?.trim() || `Ensure "${command}" is installed and on PATH.`,
      enabled: req.enabled !== false,
      createdAt: now,
      updatedAt: now,
    };

    this.db.prepare(`
      INSERT INTO custom_cli_adapters (
        id, name, command, args_template_json, capabilities_json, models_json,
        reasoning_efforts_json, supports_model_flag, supports_effort_flag,
        supports_resume, resume_hint, allowed_env_keys_json, permissions_json,
        install_hint, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      adapter.id,
      adapter.name,
      adapter.command,
      JSON.stringify(adapter.argsTemplate),
      JSON.stringify(adapter.capabilities),
      JSON.stringify(adapter.models),
      JSON.stringify(adapter.reasoningEfforts),
      adapter.supportsModelFlag ? 1 : 0,
      adapter.supportsEffortFlag ? 1 : 0,
      adapter.supportsResume ? 1 : 0,
      adapter.resumeHint,
      JSON.stringify(adapter.allowedEnvKeys),
      JSON.stringify(adapter.permissions),
      adapter.installHint,
      adapter.enabled ? 1 : 0,
      adapter.createdAt,
      adapter.updatedAt,
    );
    return adapter;
  }

  updateCustomAdapter(id: string, patch: UpdateCustomAdapterRequest): CustomCliAdapter {
    const existing = this.getCustomAdapter(id);
    if (!existing) throw new AgentsAutoError(404, `Custom adapter not found: ${id}`);
    const capabilities = patch.capabilities !== undefined ? sanitizeTags(patch.capabilities) : [...existing.capabilities];
    const supportsResume = patch.supportsResume !== undefined ? Boolean(patch.supportsResume) : existing.supportsResume;
    if (supportsResume && !capabilities.includes('resume')) capabilities.push('resume');

    const updated: CustomCliAdapter = {
      ...existing,
      name: patch.name !== undefined ? patch.name.trim() || existing.name : existing.name,
      command: patch.command !== undefined ? validateCommand(patch.command) : existing.command,
      argsTemplate: patch.argsTemplate !== undefined ? patch.argsTemplate.map((a) => redactText(String(a))) : existing.argsTemplate,
      capabilities,
      models: patch.models !== undefined ? patch.models : existing.models,
      reasoningEfforts: patch.reasoningEfforts !== undefined ? patch.reasoningEfforts : existing.reasoningEfforts,
      supportsModelFlag: patch.supportsModelFlag !== undefined ? Boolean(patch.supportsModelFlag) : existing.supportsModelFlag,
      supportsEffortFlag: patch.supportsEffortFlag !== undefined ? Boolean(patch.supportsEffortFlag) : existing.supportsEffortFlag,
      supportsResume,
      resumeHint: patch.resumeHint !== undefined ? (patch.resumeHint?.trim() || null) : existing.resumeHint,
      allowedEnvKeys: patch.allowedEnvKeys !== undefined ? sanitizeEnvKeys(patch.allowedEnvKeys) : existing.allowedEnvKeys,
      permissions: patch.permissions ? validatePermissions({ ...existing.permissions, ...patch.permissions }) : existing.permissions,
      installHint: patch.installHint !== undefined ? patch.installHint.trim() : existing.installHint,
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled,
      updatedAt: Date.now(),
    };

    this.db.prepare(`
      UPDATE custom_cli_adapters
      SET name=?, command=?, args_template_json=?, capabilities_json=?, models_json=?,
          reasoning_efforts_json=?, supports_model_flag=?, supports_effort_flag=?,
          supports_resume=?, resume_hint=?, allowed_env_keys_json=?, permissions_json=?,
          install_hint=?, enabled=?, updated_at=?
      WHERE id=?
    `).run(
      updated.name,
      updated.command,
      JSON.stringify(updated.argsTemplate),
      JSON.stringify(updated.capabilities),
      JSON.stringify(updated.models),
      JSON.stringify(updated.reasoningEfforts),
      updated.supportsModelFlag ? 1 : 0,
      updated.supportsEffortFlag ? 1 : 0,
      updated.supportsResume ? 1 : 0,
      updated.resumeHint,
      JSON.stringify(updated.allowedEnvKeys),
      JSON.stringify(updated.permissions),
      updated.installHint,
      updated.enabled ? 1 : 0,
      updated.updatedAt,
      updated.id,
    );
    return updated;
  }

  deleteCustomAdapter(id: string): boolean {
    const res = this.db.prepare('DELETE FROM custom_cli_adapters WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  private async runProbe(def: {
    id: string;
    command: string;
    kind: 'cli' | 'api' | 'simulator';
    installHint: string;
    allowedEnvKeys?: readonly string[];
    authProbeArgs?: readonly string[];
  }): Promise<{
    resolvedPath: string | null;
    version: string | null;
    installed: boolean;
    authenticated: boolean;
    status: ProviderRegistryStatus;
    statusDetail: string;
  }> {
    if (def.kind === 'simulator') {
      return {
        resolvedPath: 'builtin:simulator',
        version: 'builtin',
        installed: true,
        authenticated: false,
        status: 'simulator',
        statusDetail: 'Local deterministic demo simulator — explicit opt-in required; never used as a silent fallback.',
      };
    }

    if (this.customProbe) {
      const snap = await this.customProbe({ id: def.id, command: def.command, kind: def.kind });
      if (snap.statusOverride) {
        const installed = Boolean(snap.resolvedPath);
        const authenticated = snap.statusOverride === 'ready' || snap.statusOverride === 'authenticated' || Boolean(snap.authenticated);
        return {
          resolvedPath: snap.resolvedPath,
          version: snap.version,
          installed,
          authenticated,
          status: snap.statusOverride,
          statusDetail: redactText(snap.detailOverride ?? `Status: ${snap.statusOverride}`),
        };
      }
      if (!snap.resolvedPath) {
        return {
          resolvedPath: null,
          version: null,
          installed: false,
          authenticated: false,
          status: 'unavailable',
          statusDetail: `Unavailable: executable "${def.command}" not found on PATH. ${def.installHint}`,
        };
      }
      const assessed = assessReadinessFromProbe(def, snap.resolvedPath, snap.version, snap.authProbe ?? null, this.env);
      if (assessed.readiness === 'ready' || snap.authenticated) {
        return {
          resolvedPath: snap.resolvedPath,
          version: snap.version,
          installed: true,
          authenticated: true,
          status: assessed.readiness === 'ready' ? 'ready' : 'authenticated',
          statusDetail: redactText(assessed.readinessDetail),
        };
      }
      if (!snap.version) {
        return {
          resolvedPath: snap.resolvedPath,
          version: null,
          installed: true,
          authenticated: false,
          status: 'unavailable',
          statusDetail: redactText(assessed.readinessDetail),
        };
      }
      return {
        resolvedPath: snap.resolvedPath,
        version: snap.version,
        installed: true,
        authenticated: false,
        status: 'installed',
        statusDetail: redactText(assessed.readinessDetail),
      };
    }

    const stored = this.credentials?.resolveRuntimeConfig(def.id) ?? null;
    if (def.kind === 'api') {
      const fullDef = findProvider(def.id);
      if (fullDef) {
        const apiState = await assessApiProviderReadiness(fullDef, stored, this.env, { probeOllama: false });
        const status: ProviderRegistryStatus = apiState.readiness === 'ready' ? 'ready' : 'unavailable';
        return {
          resolvedPath: apiState.installed ? apiState.baseUrl : null,
          version: apiState.model,
          installed: apiState.installed,
          authenticated: status === 'ready',
          status,
          statusDetail: redactText(apiState.readinessDetail),
        };
      }
    }

    const resolvedPath = resolveExecutable(def.command, this.env);
    if (!resolvedPath) {
      return {
        resolvedPath: null,
        version: null,
        installed: false,
        authenticated: false,
        status: 'unavailable',
        statusDetail: `Unavailable: executable "${def.command}" not found on PATH. ${def.installHint}`,
      };
    }

    const version = await probeVersion(resolvedPath, 3500);
    const authRes = def.authProbeArgs?.length ? await runBoundedProbe(resolvedPath, def.authProbeArgs, 3500) : null;
    const assessed = assessReadinessFromProbe(def, resolvedPath, version, authRes, this.env);
    const hasSavedKey = Boolean(stored?.apiKey);
    const hasEnvApiKey = (def.allowedEnvKeys ?? [])
      .filter((k) => !k.endsWith('_BASE_URL') && !k.endsWith('_HOST'))
      .some((k) => Boolean(this.env[k]?.trim()));
    if (!version) {
      return {
        resolvedPath,
        version: null,
        installed: true,
        authenticated: false,
        status: 'unavailable',
        statusDetail: redactText(assessed.readinessDetail),
      };
    }
    const isReady = assessed.readiness === 'ready' || hasSavedKey || (!def.authProbeArgs?.length && hasEnvApiKey);
    const status: ProviderRegistryStatus = isReady ? 'ready' : 'installed';
    if (assessed.readiness !== 'ready') {
      if (hasSavedKey) {
        assessed.readinessDetail = `Installed (${version}); saved encrypted API key configured.`;
      } else if (!def.authProbeArgs?.length && hasEnvApiKey) {
        assessed.readinessDetail = `Installed (${version}); API key environment variable configured.`;
      }
    }
    return {
      resolvedPath,
      version,
      installed: true,
      authenticated: status === 'ready',
      status,
      statusDetail: redactText(assessed.readinessDetail),
    };
  }

  async listProviders(opts: { includeSimulator?: boolean } = {}): Promise<RegisteredProvider[]> {
    const includeSimulator = opts.includeSimulator !== false;
    const builtins = ALL_BUILTIN_PROVIDERS.filter((p) => p.kind !== 'simulator' || includeSimulator);

    const builtinResults = await Promise.all(
      builtins.map(async (p: ProviderDef): Promise<RegisteredProvider> => {
        const meta = BUILTIN_METADATA[p.id] ?? {
          capabilities: ['code'],
          models: [],
          reasoningEfforts: [],
          supportsModelFlag: false,
          supportsEffortFlag: false,
          permissions: {
            allowNetwork: false,
            allowShell: true,
            allowFileWrite: true,
            ownedPathsOnly: true,
          },
        };
        const caps = getProviderCapabilities(p.id);
        const probe = await this.runProbe(p);
        const storedCfg = this.credentials?.resolveRuntimeConfig(p.id) ?? null;
        return {
          id: p.id,
          name: p.name,
          source: 'builtin',
          kind: p.kind,
          command: p.command,
          resolvedPath: probe.resolvedPath,
          version: probe.version,
          installed: probe.installed,
          authenticated: probe.authenticated,
          status: probe.status,
          statusDetail: probe.statusDetail,
          isSimulator: p.kind === 'simulator',
          capabilities: [...meta.capabilities],
          models: meta.models.map((m) => ({ ...m })),
          reasoningEfforts: meta.reasoningEfforts.map((e) => ({ ...e })),
          supportsModelFlag: meta.supportsModelFlag,
          supportsEffortFlag: meta.supportsEffortFlag,
          permissions: { ...meta.permissions },
          resume: buildResumeDescriptor(p.id, Boolean(caps?.supportsResume), caps?.resumeHint ?? null, false),
          installHint: p.installHint,
          allowedEnvKeys: [...(p.allowedEnvKeys ?? [])],
          enabled: true,
          defaultBaseUrl: storedCfg?.baseUrl ?? p.defaultBaseUrl ?? null,
          defaultModel: storedCfg?.defaultModel ?? p.defaultModel ?? null,
          hasApiKey: Boolean(storedCfg?.apiKey),
          keyPreview: maskApiKey(storedCfg?.apiKey),
        };
      }),
    );

    const customs = this.listCustomAdapters();
    const customResults = await Promise.all(
      customs.map(async (c): Promise<RegisteredProvider> => {
        const probe = c.enabled
          ? await this.runProbe({
              id: c.id,
              command: c.command,
              kind: 'cli',
              installHint: c.installHint,
              allowedEnvKeys: c.allowedEnvKeys,
            })
          : {
              resolvedPath: null,
              version: null,
              installed: false,
              authenticated: false,
              status: 'unavailable' as const,
              statusDetail: 'Adapter is disabled by configuration.',
            };
        return {
          id: c.id,
          name: c.name,
          source: 'custom',
          kind: 'cli',
          command: c.command,
          resolvedPath: probe.resolvedPath,
          version: probe.version,
          installed: probe.installed,
          authenticated: probe.authenticated,
          status: probe.status,
          statusDetail: probe.statusDetail,
          isSimulator: false,
          capabilities: [...c.capabilities],
          models: c.models.map((m) => ({ ...m })),
          reasoningEfforts: c.reasoningEfforts.map((e) => ({ ...e })),
          supportsModelFlag: c.supportsModelFlag,
          supportsEffortFlag: c.supportsEffortFlag,
          permissions: { ...c.permissions },
          resume: buildResumeDescriptor(c.id, c.supportsResume, c.resumeHint, false),
          installHint: c.installHint,
          allowedEnvKeys: [...c.allowedEnvKeys],
          enabled: c.enabled,
        };
      }),
    );

    return [...builtinResults, ...customResults];
  }

  async getProvider(id: string): Promise<RegisteredProvider | null> {
    const all = await this.listProviders({ includeSimulator: true });
    return all.find((p) => p.id === id) ?? null;
  }

  describeRecovery(providerId: string, hasNativeSessionId: boolean): ResumeCapabilityDescriptor {
    const builtin = getProviderCapabilities(providerId);
    if (builtin) {
      return buildResumeDescriptor(providerId, builtin.supportsResume, builtin.resumeHint, hasNativeSessionId);
    }
    const custom = this.getCustomAdapter(providerId);
    if (custom) {
      return buildResumeDescriptor(providerId, custom.supportsResume, custom.resumeHint, hasNativeSessionId);
    }
    return buildResumeDescriptor(providerId, false, null, false);
  }

  /**
   * Enforces explicit simulator opt-in and refuses to silently substitute the simulator
   * when a real provider is unavailable or unauthenticated.
   */
  async assertProviderUsable(providerId: string, opts: { allowSimulator: boolean }): Promise<RegisteredProvider> {
    const provider = await this.getProvider(providerId);
    if (!provider) {
      throw new AgentsAutoError(404, `Unknown provider "${providerId}". No simulator fallback was substituted.`);
    }
    if (!provider.enabled) {
      throw new AgentsAutoError(409, `Provider "${providerId}" is disabled. No simulator fallback was substituted.`);
    }
    if (provider.isSimulator) {
      if (!opts.allowSimulator) {
        throw new AgentsAutoError(400, 'Simulator provider requires explicit opt-in (allowSimulator: true).');
      }
      return provider;
    }
    if (provider.status !== 'ready' && provider.status !== 'authenticated') {
      throw new AgentsAutoError(
        409,
        `Provider "${providerId}" is ${provider.status} (${provider.statusDetail}). Silent simulator fallback is disabled.`,
      );
    }
    return provider;
  }
}
