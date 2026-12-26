import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  CreateMcpServerRequest,
  McpHealthStatus,
  McpScope,
  McpServerConfig,
  McpToolDescriptor,
  McpTransport,
  McpTrustStatus,
  UpdateMcpServerRequest,
} from '../../../../packages/protocol/src/agentsAuto.ts';
import { redactArgs, redactText } from '../runtime/redact.ts';
import { resolveExecutable } from '../runtime/resolveExecutable.ts';
import { AgentsAutoError } from './providerRegistry.ts';

const VALID_ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;
const SHELL_META_RE = /[;&|`<>]|\$\(|\r|\n|\0/;

export interface McpProbeOutcome {
  status: McpHealthStatus;
  tools: McpToolDescriptor[];
  error?: string | null;
}

export interface McpManagerOptions {
  /** Optional probe implementation for real MCP stdio/HTTP handshake or deterministic tests. */
  probeServer?: (server: McpServerConfig) => Promise<McpProbeOutcome>;
}

export function initMcpTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_servers (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      project_id TEXT,
      name TEXT NOT NULL,
      transport TEXT NOT NULL,
      command TEXT,
      args_json TEXT NOT NULL DEFAULT '[]',
      url TEXT,
      env_keys_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 0,
      trust_status TEXT NOT NULL DEFAULT 'pending-trust',
      trusted_by TEXT,
      trusted_at INTEGER,
      health_status TEXT NOT NULL DEFAULT 'unprobed',
      last_error TEXT,
      last_probed_at INTEGER,
      discovered_tools_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_mcp_servers_scope ON mcp_servers (scope, project_id);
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

function validateEnvKeys(envKeys: readonly string[] | undefined): string[] {
  if (!envKeys) return [];
  const out = new Set<string>();
  for (const raw of envKeys) {
    const clean = raw.trim();
    if (!clean) continue;
    if (clean.includes('=')) {
      throw new AgentsAutoError(
        400,
        `MCP envKeys must contain variable names only — raw values are rejected ("${clean.split('=')[0]}").`,
      );
    }
    if (!VALID_ENV_KEY_RE.test(clean)) {
      throw new AgentsAutoError(400, `Invalid MCP environment variable key name: "${clean}"`);
    }
    out.add(clean);
  }
  return [...out];
}

function sanitizeHttpUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AgentsAutoError(400, 'Invalid MCP HTTP URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AgentsAutoError(400, 'MCP HTTP transport URL must use http:// or https://.');
  }
  if (parsed.username || parsed.password) {
    throw new AgentsAutoError(400, 'MCP URL must not embed credentials. Reference env var names via envKeys instead.');
  }
  return redactText(parsed.toString());
}

function sanitizeCommand(command: string): string {
  const clean = command.trim();
  if (!clean) throw new AgentsAutoError(400, 'MCP stdio command is required.');
  if (SHELL_META_RE.test(clean)) {
    throw new AgentsAutoError(400, 'MCP stdio command must not contain shell metacharacters.');
  }
  return redactText(clean);
}

function rejectSecretPayloadFields(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const obj = raw as Record<string, unknown>;
  if ('env' in obj && obj.env !== undefined) {
    throw new AgentsAutoError(400, 'Raw "env" secret maps are not permitted. Provide variable names in "envKeys" only.');
  }
  if ('envValues' in obj && obj.envValues !== undefined) {
    throw new AgentsAutoError(400, 'Raw "envValues" are not permitted. Provide variable names in "envKeys" only.');
  }
}

export class McpManager {
  private readonly db: DatabaseSync;
  private readonly probeServer?: McpManagerOptions['probeServer'];

  constructor(db: DatabaseSync, opts: McpManagerOptions = {}) {
    this.db = db;
    this.probeServer = opts.probeServer;
  }

  private mapRow(row: Record<string, unknown>): McpServerConfig {
    return {
      id: String(row.id),
      scope: (row.scope === 'global' ? 'global' : 'project') as McpScope,
      projectId: row.project_id ? String(row.project_id) : null,
      name: redactText(String(row.name)),
      transport: (row.transport === 'http' ? 'http' : 'stdio') as McpTransport,
      command: row.command ? redactText(String(row.command)) : null,
      args: redactArgs(parseJson<string[]>(row.args_json, [])),
      url: row.url ? redactText(String(row.url)) : null,
      envKeys: parseJson<string[]>(row.env_keys_json, []),
      enabled: Boolean(row.enabled),
      trustStatus: row.trust_status as McpTrustStatus,
      trustedBy: row.trusted_by ? String(row.trusted_by) : null,
      trustedAt: row.trusted_at !== null && row.trusted_at !== undefined ? Number(row.trusted_at) : null,
      healthStatus: row.health_status as McpHealthStatus,
      lastError: row.last_error ? redactText(String(row.last_error)) : null,
      lastProbedAt: row.last_probed_at !== null && row.last_probed_at !== undefined ? Number(row.last_probed_at) : null,
      discoveredTools: parseJson<McpToolDescriptor[]>(row.discovered_tools_json, []).map((t) => ({
        name: redactText(String(t.name)),
        description: redactText(String(t.description ?? '')),
        inputSchemaSummary: t.inputSchemaSummary ? redactText(String(t.inputSchemaSummary)) : null,
      })),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  listServers(projectId?: string): McpServerConfig[] {
    const rows = (projectId
      ? this.db.prepare(`
          SELECT * FROM mcp_servers
          WHERE scope = 'global' OR project_id = ?
          ORDER BY scope ASC, name ASC
        `).all(projectId)
      : this.db.prepare('SELECT * FROM mcp_servers ORDER BY scope ASC, name ASC').all()) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  getServer(id: string): McpServerConfig | null {
    const row = this.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  createServer(req: CreateMcpServerRequest): McpServerConfig {
    rejectSecretPayloadFields(req);
    const name = req.name.trim();
    if (!name) throw new AgentsAutoError(400, 'MCP server name is required.');
    const scope: McpScope = req.scope === 'global' ? 'global' : 'project';
    const projectId = scope === 'project' ? (req.projectId?.trim() || null) : null;
    if (scope === 'project' && !projectId) {
      throw new AgentsAutoError(400, 'projectId is required for project-scoped MCP servers.');
    }

    const transport: McpTransport = req.transport === 'http' ? 'http' : 'stdio';
    let command: string | null = null;
    let args: string[] = [];
    let url: string | null = null;

    if (transport === 'stdio') {
      command = sanitizeCommand(req.command ?? '');
      args = redactArgs((req.args ?? []).map((a) => redactText(String(a))));
    } else {
      url = sanitizeHttpUrl(req.url ?? '');
    }

    const envKeys = validateEnvKeys(req.envKeys);
    const now = Date.now();
    const id = randomUUID();

    this.db.prepare(`
      INSERT INTO mcp_servers (
        id, scope, project_id, name, transport, command, args_json, url, env_keys_json,
        enabled, trust_status, trusted_by, trusted_at, health_status, last_error,
        last_probed_at, discovered_tools_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending-trust', NULL, NULL, 'unprobed', NULL, NULL, '[]', ?, ?)
    `).run(
      id,
      scope,
      projectId,
      redactText(name),
      transport,
      command,
      JSON.stringify(args),
      url,
      JSON.stringify(envKeys),
      now,
      now,
    );
    return this.getServer(id)!;
  }

  updateServer(id: string, patch: UpdateMcpServerRequest): McpServerConfig {
    rejectSecretPayloadFields(patch);
    const existing = this.getServer(id);
    if (!existing) throw new AgentsAutoError(404, `MCP server not found: ${id}`);

    const transport = patch.transport ?? existing.transport;
    const command = transport === 'stdio'
      ? (patch.command !== undefined ? sanitizeCommand(patch.command ?? '') : (existing.command ?? sanitizeCommand('')))
      : null;
    const args = transport === 'stdio'
      ? (patch.args !== undefined ? redactArgs(patch.args.map((a) => redactText(String(a)))) : existing.args)
      : [];
    const url = transport === 'http'
      ? (patch.url !== undefined ? sanitizeHttpUrl(patch.url ?? '') : (existing.url ?? sanitizeHttpUrl('')))
      : null;
    const envKeys = patch.envKeys !== undefined ? validateEnvKeys(patch.envKeys) : existing.envKeys;
    const name = patch.name !== undefined ? redactText(patch.name.trim() || existing.name) : existing.name;

    // Any configuration change invalidates prior trust approval to prevent bait-and-switch.
    const configChanged =
      transport !== existing.transport ||
      command !== existing.command ||
      url !== existing.url ||
      JSON.stringify(args) !== JSON.stringify(existing.args) ||
      JSON.stringify(envKeys) !== JSON.stringify(existing.envKeys);

    const now = Date.now();
    this.db.prepare(`
      UPDATE mcp_servers
      SET name = ?, transport = ?, command = ?, args_json = ?, url = ?, env_keys_json = ?,
          enabled = ?, trust_status = ?, trusted_by = ?, trusted_at = ?,
          health_status = ?, discovered_tools_json = ?, updated_at = ?
      WHERE id = ?
    `).run(
      name,
      transport,
      command,
      JSON.stringify(args),
      url,
      JSON.stringify(envKeys),
      configChanged ? 0 : (existing.enabled ? 1 : 0),
      configChanged ? 'pending-trust' : existing.trustStatus,
      configChanged ? null : existing.trustedBy,
      configChanged ? null : existing.trustedAt,
      configChanged ? 'unprobed' : existing.healthStatus,
      configChanged ? '[]' : JSON.stringify(existing.discoveredTools),
      now,
      id,
    );
    return this.getServer(id)!;
  }

  decideTrust(id: string, decision: 'approved' | 'rejected', actor: string): McpServerConfig {
    const existing = this.getServer(id);
    if (!existing) throw new AgentsAutoError(404, `MCP server not found: ${id}`);
    const now = Date.now();
    this.db.prepare(`
      UPDATE mcp_servers
      SET trust_status = ?, trusted_by = ?, trusted_at = ?,
          enabled = CASE WHEN ? = 'rejected' THEN 0 ELSE enabled END,
          health_status = CASE WHEN ? = 'rejected' THEN 'disabled' ELSE health_status END,
          updated_at = ?
      WHERE id = ?
    `).run(decision, actor, now, decision, decision, now, id);
    return this.getServer(id)!;
  }

  enableServer(id: string): McpServerConfig {
    const existing = this.getServer(id);
    if (!existing) throw new AgentsAutoError(404, `MCP server not found: ${id}`);
    if (existing.trustStatus !== 'approved') {
      throw new AgentsAutoError(
        403,
        `MCP server "${existing.name}" is "${existing.trustStatus}" and requires explicit host trust approval before enabling.`,
      );
    }
    const now = Date.now();
    this.db.prepare(`
      UPDATE mcp_servers
      SET enabled = 1,
          health_status = CASE WHEN health_status = 'disabled' THEN 'unprobed' ELSE health_status END,
          updated_at = ?
      WHERE id = ?
    `).run(now, id);
    return this.getServer(id)!;
  }

  disableServer(id: string): McpServerConfig {
    const existing = this.getServer(id);
    if (!existing) throw new AgentsAutoError(404, `MCP server not found: ${id}`);
    this.db.prepare(`
      UPDATE mcp_servers
      SET enabled = 0, health_status = 'disabled', updated_at = ?
      WHERE id = ?
    `).run(Date.now(), id);
    return this.getServer(id)!;
  }

  async probe(id: string): Promise<McpServerConfig> {
    const existing = this.getServer(id);
    if (!existing) throw new AgentsAutoError(404, `MCP server not found: ${id}`);
    if (existing.trustStatus !== 'approved') {
      throw new AgentsAutoError(
        403,
        `MCP server "${existing.name}" is "${existing.trustStatus}" and requires explicit host trust approval before probing.`,
      );
    }

    let outcome: McpProbeOutcome;
    if (this.probeServer) {
      outcome = await this.probeServer(existing);
    } else if (existing.transport === 'stdio') {
      const resolved = existing.command ? resolveExecutable(existing.command) : null;
      outcome = resolved
        ? {
            status: 'unprobed',
            tools: [],
            error: 'Executable found on PATH, but live MCP stdio handshake is not yet active; tool list remains unprobed.',
          }
        : {
            status: 'error',
            tools: [],
            error: `Executable "${existing.command}" not found on PATH.`,
          };
    } else {
      try {
        const res = await fetch(existing.url!, { method: 'HEAD', signal: AbortSignal.timeout(3000) });
        outcome = res.ok
          ? {
              status: 'unprobed',
              tools: [],
              error: `Endpoint reachable (HTTP ${res.status}), but MCP tool discovery handshake has not run.`,
            }
          : {
              status: 'error',
              tools: [],
              error: `Endpoint returned HTTP ${res.status}.`,
            };
      } catch (err) {
        outcome = {
          status: 'error',
          tools: [],
          error: err instanceof Error ? err.message : 'Failed to reach MCP HTTP endpoint.',
        };
      }
    }

    const now = Date.now();
    this.db.prepare(`
      UPDATE mcp_servers
      SET health_status = ?, last_error = ?, last_probed_at = ?, discovered_tools_json = ?, updated_at = ?
      WHERE id = ?
    `).run(
      outcome.status,
      outcome.error ? redactText(outcome.error) : null,
      now,
      JSON.stringify(
        (outcome.tools ?? []).map((t) => ({
          name: redactText(t.name),
          description: redactText(t.description ?? ''),
          inputSchemaSummary: t.inputSchemaSummary ? redactText(t.inputSchemaSummary) : null,
        })),
      ),
      now,
      id,
    );
    return this.getServer(id)!;
  }

  removeServer(id: string): boolean {
    const res = this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }
}
