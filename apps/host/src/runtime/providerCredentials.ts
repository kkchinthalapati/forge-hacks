import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ProviderConfigView, UpdateProviderConfigRequest } from '@forge/protocol';

const VALID_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{1,40}$/;
const VALID_ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;
const AES_ALGO = 'aes-256-gcm';
const IV_BYTES = 12;

export class CredentialStoreError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'CredentialStoreError';
    this.statusCode = statusCode;
  }
}

export interface ProviderRuntimeConfig {
  providerId: string;
  apiKey: string | null;
  baseUrl: string | null;
  defaultModel: string | null;
  extraEnv: Record<string, string>;
  updatedAt: number;
}

export interface ProviderCredentialStoreOptions {
  /** Optional Forge data directory for persisting a 0600 local master key when FORGE_CREDENTIAL_KEY is unset. */
  dataDir?: string | null;
  /** Optional explicit master secret override (primarily for deterministic testing). */
  masterKey?: string | null;
}

export function initProviderCredentialsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_credentials (
      provider_id TEXT PRIMARY KEY,
      encrypted_api_key TEXT,
      iv TEXT,
      auth_tag TEXT,
      base_url TEXT,
      default_model TEXT,
      extra_env_json TEXT NOT NULL DEFAULT '{}',
      updated_at INTEGER NOT NULL
    );
  `);
}

export function maskApiKey(raw: string | null | undefined): string | null {
  const clean = raw?.trim();
  if (!clean) return null;
  if (clean.length <= 4) return '••••';
  return `••••${clean.slice(-4)}`;
}

function deriveKey(secret: string): Buffer {
  return createHash('sha256').update(secret, 'utf8').digest();
}

function loadOrCreateMasterKey(opts: ProviderCredentialStoreOptions): Buffer {
  const explicit = opts.masterKey?.trim() || process.env.FORGE_CREDENTIAL_KEY?.trim();
  if (explicit) {
    return deriveKey(explicit);
  }
  if (opts.dataDir) {
    const keyFile = path.join(opts.dataDir, 'credentials.key');
    if (existsSync(keyFile)) {
      const stored = readFileSync(keyFile, 'utf8').trim();
      if (stored.length >= 32) {
        return deriveKey(stored);
      }
    }
    const generated = randomBytes(32).toString('hex');
    mkdirSync(opts.dataDir, { recursive: true });
    writeFileSync(keyFile, generated, { encoding: 'utf8', mode: 0o600 });
    return deriveKey(generated);
  }
  return randomBytes(32);
}

function validateProviderId(providerId: string): string {
  const clean = providerId.trim().toLowerCase();
  if (!VALID_PROVIDER_ID_RE.test(clean)) {
    throw new CredentialStoreError(400, `Invalid provider id: "${providerId}"`);
  }
  return clean;
}

function validateBaseUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const clean = raw.trim();
  if (!clean) return null;
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new CredentialStoreError(400, 'Invalid baseUrl: must be a valid http:// or https:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CredentialStoreError(400, 'Invalid baseUrl: only http:// and https:// protocols are supported.');
  }
  return clean.replace(/\/+$/, '');
}

function validateExtraEnv(extra: Record<string, string> | null | undefined): Record<string, string> {
  if (!extra || typeof extra !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(extra)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (!VALID_ENV_KEY_RE.test(key)) {
      throw new CredentialStoreError(400, `Invalid extraEnv variable name: "${key}"`);
    }
    if (key.toUpperCase().startsWith('FORGE_')) {
      throw new CredentialStoreError(400, `Host FORGE_* environment keys cannot be configured: "${key}"`);
    }
    const val = typeof rawVal === 'string' ? rawVal.trim() : '';
    if (val) {
      out[key] = val;
    }
  }
  return out;
}

function parseExtraEnvJson(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && VALID_ENV_KEY_RE.test(k) && !k.toUpperCase().startsWith('FORGE_')) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export class ProviderCredentialStore {
  private readonly db: DatabaseSync;
  private readonly key: Buffer;

  constructor(db: DatabaseSync, opts: ProviderCredentialStoreOptions = {}) {
    this.db = db;
    this.key = loadOrCreateMasterKey(opts);
    initProviderCredentialsTable(db);
  }

  private encrypt(plaintext: string): { ciphertext: string; iv: string; authTag: string } {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(AES_ALGO, this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      ciphertext: encrypted.toString('base64'),
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
    };
  }

  private decrypt(ciphertext: string, iv: string, authTag: string): string | null {
    try {
      const decipher = createDecipheriv(AES_ALGO, this.key, Buffer.from(iv, 'base64'));
      decipher.setAuthTag(Buffer.from(authTag, 'base64'));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(ciphertext, 'base64')),
        decipher.final(),
      ]);
      return decrypted.toString('utf8');
    } catch {
      return null;
    }
  }

  private rowToRuntime(row: Record<string, unknown>): ProviderRuntimeConfig {
    let apiKey: string | null = null;
    if (
      typeof row.encrypted_api_key === 'string' &&
      typeof row.iv === 'string' &&
      typeof row.auth_tag === 'string' &&
      row.encrypted_api_key.length > 0
    ) {
      apiKey = this.decrypt(row.encrypted_api_key, row.iv, row.auth_tag);
    }
    return {
      providerId: String(row.provider_id),
      apiKey,
      baseUrl: row.base_url ? String(row.base_url) : null,
      defaultModel: row.default_model ? String(row.default_model) : null,
      extraEnv: parseExtraEnvJson(row.extra_env_json),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  private runtimeToView(rt: ProviderRuntimeConfig): ProviderConfigView {
    return {
      providerId: rt.providerId,
      hasApiKey: Boolean(rt.apiKey),
      keyPreview: maskApiKey(rt.apiKey),
      baseUrl: rt.baseUrl,
      defaultModel: rt.defaultModel,
      extraEnvKeys: Object.keys(rt.extraEnv).sort(),
      updatedAt: rt.updatedAt,
    };
  }

  /** Internal-only: decrypts stored key for runtime execution or connectivity tests. Never serialize to API responses. */
  resolveRuntimeConfig(providerId: string): ProviderRuntimeConfig | null {
    const id = providerId.trim().toLowerCase();
    if (!id) return null;
    const row = this.db.prepare('SELECT * FROM provider_credentials WHERE provider_id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToRuntime(row) : null;
  }

  hasStoredApiKey(providerId: string): boolean {
    const rt = this.resolveRuntimeConfig(providerId);
    return Boolean(rt?.apiKey);
  }

  getConfig(providerId: string): ProviderConfigView | null {
    const rt = this.resolveRuntimeConfig(providerId);
    return rt ? this.runtimeToView(rt) : null;
  }

  listConfigs(): ProviderConfigView[] {
    const rows = this.db
      .prepare('SELECT * FROM provider_credentials ORDER BY provider_id ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.runtimeToView(this.rowToRuntime(r)));
  }

  upsertConfig(providerId: string, req: UpdateProviderConfigRequest): ProviderConfigView {
    const id = validateProviderId(providerId);
    const existingRow = this.db
      .prepare('SELECT * FROM provider_credentials WHERE provider_id = ?')
      .get(id) as Record<string, unknown> | undefined;
    const existing = existingRow ? this.rowToRuntime(existingRow) : null;

    let encKey: string | null = existingRow?.encrypted_api_key ? String(existingRow.encrypted_api_key) : null;
    let iv: string | null = existingRow?.iv ? String(existingRow.iv) : null;
    let authTag: string | null = existingRow?.auth_tag ? String(existingRow.auth_tag) : null;

    if (req.clearApiKey === true || req.apiKey === '' || req.apiKey === null) {
      encKey = null;
      iv = null;
      authTag = null;
    } else if (typeof req.apiKey === 'string') {
      const trimmed = req.apiKey.trim();
      if (!trimmed) {
        encKey = null;
        iv = null;
        authTag = null;
      } else {
        const encrypted = this.encrypt(trimmed);
        encKey = encrypted.ciphertext;
        iv = encrypted.iv;
        authTag = encrypted.authTag;
      }
    }

    const baseUrl = req.baseUrl !== undefined ? validateBaseUrl(req.baseUrl) : (existing?.baseUrl ?? null);
    const defaultModel =
      req.defaultModel !== undefined
        ? (req.defaultModel?.trim() || null)
        : (existing?.defaultModel ?? null);
    const extraEnv =
      req.extraEnv !== undefined
        ? validateExtraEnv(req.extraEnv)
        : (existing?.extraEnv ?? {});
    const now = Date.now();

    this.db
      .prepare(`
        INSERT INTO provider_credentials (
          provider_id, encrypted_api_key, iv, auth_tag, base_url, default_model, extra_env_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider_id) DO UPDATE SET
          encrypted_api_key = excluded.encrypted_api_key,
          iv = excluded.iv,
          auth_tag = excluded.auth_tag,
          base_url = excluded.base_url,
          default_model = excluded.default_model,
          extra_env_json = excluded.extra_env_json,
          updated_at = excluded.updated_at
      `)
      .run(id, encKey, iv, authTag, baseUrl, defaultModel, JSON.stringify(extraEnv), now);

    return this.getConfig(id)!;
  }

  deleteConfig(providerId: string): boolean {
    const id = providerId.trim().toLowerCase();
    if (!id) return false;
    const res = this.db.prepare('DELETE FROM provider_credentials WHERE provider_id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  /** Collects all decrypted secret literals for a provider so output streams can redact them. */
  getRedactLiterals(providerId: string): string[] {
    const rt = this.resolveRuntimeConfig(providerId);
    if (!rt) return [];
    const out: string[] = [];
    if (rt.apiKey && rt.apiKey.length >= 6) {
      out.push(rt.apiKey);
    }
    for (const [k, v] of Object.entries(rt.extraEnv)) {
      if (v.length >= 6 && /(?:_TOKEN|_API_KEY|_KEY|_SECRET|PASSWORD)/i.test(k)) {
        out.push(v);
      }
    }
    return out;
  }
}
