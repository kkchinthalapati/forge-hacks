// Shared wire types and constants for FORGE Wave 2A: Plugin Extensibility.
// Runtime-free: both host (Node 24) and client (Vite/React) import types/constants only.

export const PLUGIN_API_VERSION = '1.0.0' as const;

export type PluginCapability =
  | 'read-files'
  | 'write-files'
  | 'run-commands'
  | 'network'
  | 'ui-panel'
  | 'hooks'
  | 'mcp-proxy';

export const ALL_PLUGIN_CAPABILITIES: readonly PluginCapability[] = [
  'read-files',
  'write-files',
  'run-commands',
  'network',
  'ui-panel',
  'hooks',
  'mcp-proxy',
] as const;

export type PluginStatus =
  | 'pending-approval'
  | 'approved'
  | 'enabled'
  | 'disabled'
  | 'denied'
  | 'error';

export type PluginHealth = 'healthy' | 'degraded' | 'error' | 'unknown';

export type PluginRole = 'host' | 'editor' | 'viewer';

export interface PluginPermissionScope {
  allowedPaths?: string[];
  allowedHosts?: string[];
  allowedCommands?: string[];
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string | null;
  apiVersion: string;
  capabilities: PluginCapability[];
  scope?: PluginPermissionScope;
  /** Handler names exposed by the plugin entrypoint. */
  handlers?: string[];
  /** Timeout per invocation in ms (bounded server-side). */
  timeoutMs?: number;
  /** Max old-generation memory in MB for worker isolate (bounded server-side). */
  maxMemoryMb?: number;
  /** Optional UI panel title if capability 'ui-panel' is requested. */
  uiPanelTitle?: string | null;
  /** Optional hook event names if capability 'hooks' is requested. */
  hookEvents?: string[];
}

export interface PluginRecord {
  id: string;
  projectId: string | null;
  manifest: PluginManifest;
  codeDigest: string;
  status: PluginStatus;
  health: PluginHealth;
  requestedCapabilities: PluginCapability[];
  approvedCapabilities: PluginCapability[];
  approvedScope: PluginPermissionScope;
  enabled: boolean;
  installedBy: string;
  approvedBy: string | null;
  approvedAt: number | null;
  decisionNote: string | null;
  lastError: string | null;
  lastInvokedAt: number | null;
  lastDurationMs: number | null;
  invocationCount: number;
  errorCount: number;
  timeoutCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface PluginAuditEntry {
  seq: number;
  id: string;
  pluginId: string;
  projectId: string | null;
  actor: string;
  action: string;
  status: 'ok' | 'denied' | 'error' | 'timeout';
  capability: PluginCapability | null;
  detail: string;
  durationMs: number | null;
  createdAt: number;
}

export interface PluginMetaResponse {
  apiVersion: string;
  supportedCapabilities: readonly PluginCapability[];
  isolationMode: 'worker-threads-vm';
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  maxMemoryMb: number;
  maxOutputBytes: number;
}

export interface InstallPluginRequest {
  projectId?: string | null;
  manifest: PluginManifest;
  /** JavaScript source defining handler functions on `module.exports` or `exports`. */
  entrypointCode: string;
}

export interface ApprovePluginPermissionsRequest {
  decision: 'approve' | 'deny';
  capabilities?: PluginCapability[];
  scope?: PluginPermissionScope;
  note?: string | null;
}

export interface RevokePluginPermissionsRequest {
  capabilities?: PluginCapability[];
  reason?: string | null;
}

export interface InvokePluginRequest {
  handler: string;
  input?: unknown;
  requiredCapability?: PluginCapability;
  timeoutMs?: number;
}

export interface InvokePluginResponse {
  ok: boolean;
  pluginId: string;
  handler: string;
  result?: unknown;
  error?: string;
  code?: string;
  durationMs: number;
  timedOut: boolean;
  bridgeCalls: Array<{
    capability: PluginCapability;
    method: string;
    status: 'allowed' | 'denied' | 'error';
  }>;
  health: PluginHealth;
}
