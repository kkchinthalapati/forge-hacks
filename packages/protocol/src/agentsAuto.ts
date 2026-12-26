// Shared wire types and DTOs for FORGE Agents, Routing, Budgets, MCP & Automations.
// Runtime-free: both host (Node 24) and client (Vite/React) import types only.

export type ProviderCapabilityTag =
  | 'code'
  | 'plan'
  | 'review'
  | 'fast'
  | 'reasoning'
  | 'resume';

export type ProviderRegistryStatus =
  | 'ready'
  | 'authenticated'
  | 'installed'
  | 'unavailable'
  | 'simulator';

export interface ProviderModelOption {
  id: string;
  label: string;
  default?: boolean;
}

export interface ProviderReasoningEffortOption {
  id: 'low' | 'medium' | 'high' | 'max' | string;
  label: string;
  default?: boolean;
}

export interface AdapterPermissionPolicy {
  allowNetwork: boolean;
  allowShell: boolean;
  allowFileWrite: boolean;
  ownedPathsOnly: boolean;
}

export interface ResumeCapabilityDescriptor {
  supported: boolean;
  mode: 'native-resume' | 'fresh-relaunch';
  hint: string | null;
  requiresNativeSessionId: boolean;
  recoverySummary: string;
}

export interface RegisteredProvider {
  id: string;
  name: string;
  source: 'builtin' | 'custom';
  kind: 'cli' | 'api' | 'simulator';
  command: string;
  resolvedPath: string | null;
  version: string | null;
  installed: boolean;
  authenticated: boolean;
  status: ProviderRegistryStatus;
  statusDetail: string;
  isSimulator: boolean;
  capabilities: ProviderCapabilityTag[];
  models: ProviderModelOption[];
  reasoningEfforts: ProviderReasoningEffortOption[];
  supportsModelFlag: boolean;
  supportsEffortFlag: boolean;
  permissions: AdapterPermissionPolicy;
  resume: ResumeCapabilityDescriptor;
  defaultBaseUrl?: string | null;
  defaultModel?: string | null;
  hasApiKey?: boolean;
  keyPreview?: string | null;
  installHint: string;
  allowedEnvKeys: string[];
  enabled: boolean;
}

export interface CustomCliAdapter {
  id: string;
  name: string;
  command: string;
  argsTemplate: string[];
  capabilities: ProviderCapabilityTag[];
  models: ProviderModelOption[];
  reasoningEfforts: ProviderReasoningEffortOption[];
  supportsModelFlag: boolean;
  supportsEffortFlag: boolean;
  supportsResume: boolean;
  resumeHint: string | null;
  allowedEnvKeys: string[];
  permissions: AdapterPermissionPolicy;
  installHint: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CreateCustomAdapterRequest {
  id: string;
  name: string;
  command: string;
  argsTemplate?: string[];
  capabilities?: ProviderCapabilityTag[];
  models?: ProviderModelOption[];
  reasoningEfforts?: ProviderReasoningEffortOption[];
  supportsModelFlag?: boolean;
  supportsEffortFlag?: boolean;
  supportsResume?: boolean;
  resumeHint?: string | null;
  allowedEnvKeys?: string[];
  permissions: AdapterPermissionPolicy;
  installHint?: string;
  enabled?: boolean;
}

export interface UpdateCustomAdapterRequest {
  name?: string;
  command?: string;
  argsTemplate?: string[];
  capabilities?: ProviderCapabilityTag[];
  models?: ProviderModelOption[];
  reasoningEfforts?: ProviderReasoningEffortOption[];
  supportsModelFlag?: boolean;
  supportsEffortFlag?: boolean;
  supportsResume?: boolean;
  resumeHint?: string | null;
  allowedEnvKeys?: string[];
  permissions?: Partial<AdapterPermissionPolicy>;
  installHint?: string;
  enabled?: boolean;
}

// ---- Routing & Budgets ----

export interface RoutingPolicy {
  projectId: string;
  preferredProviderId: string | null;
  allowSimulator: boolean;
  defaultModelByProvider: Record<string, string>;
  defaultEffortByProvider: Record<string, string>;
  updatedAt: number;
}

export interface RouteTaskRequest {
  projectId: string;
  missionId?: string | null;
  taskId?: string | null;
  requiredTags: ProviderCapabilityTag[];
  overrideProviderId?: string | null;
  allowSimulator?: boolean;
  requestedModel?: string | null;
  requestedEffort?: string | null;
  reason?: string | null;
}

export interface RoutingCandidate {
  providerId: string;
  name: string;
  status: ProviderRegistryStatus;
  eligible: boolean;
  score: number;
  matchedTags: ProviderCapabilityTag[];
  missingTags: ProviderCapabilityTag[];
  reason: string;
}

export interface RoutingDecision {
  id: string;
  projectId: string;
  missionId: string | null;
  taskId: string | null;
  selectedProviderId: string;
  selectedModel: string | null;
  selectedEffort: string | null;
  requiredTags: ProviderCapabilityTag[];
  override: boolean;
  allowSimulator: boolean;
  fallbackUsed: boolean;
  reason: string;
  candidates: RoutingCandidate[];
  decidedBy: string;
  createdAt: number;
}

export type UsageStatus = 'reported' | 'unknown';

export interface UsageLedgerEntry {
  id: string;
  projectId: string;
  missionId: string | null;
  taskId: string | null;
  sessionId: string | null;
  providerId: string;
  model: string | null;
  status: UsageStatus;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  note: string | null;
  recordedAt: number;
}

export interface RecordUsageRequest {
  projectId: string;
  missionId?: string | null;
  taskId?: string | null;
  sessionId?: string | null;
  providerId: string;
  model?: string | null;
  status?: UsageStatus;
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  costUsd?: number | null;
  note?: string | null;
}

export interface MissionBudget {
  missionId: string;
  projectId: string;
  maxCostUsd: number | null;
  maxTokens: number | null;
  maxConcurrentRuns: number | null;
  paused: boolean;
  pauseReason: string | null;
  pausedAt: number | null;
  approvalRequiredToResume: boolean;
  approvedBy: string | null;
  approvedAt: number | null;
  updatedAt: number;
}

export interface UpdateMissionBudgetRequest {
  projectId: string;
  maxCostUsd?: number | null;
  maxTokens?: number | null;
  maxConcurrentRuns?: number | null;
}

export interface MissionBudgetUsage {
  missionId: string;
  /** Null when no reported cost exists (never fabricated as 0). */
  reportedCostUsd: number | null;
  /** Null when no reported token count exists (never fabricated as 0). */
  reportedTotalTokens: number | null;
  reportedEntriesCount: number;
  unknownEntriesCount: number;
  activeRuns: number;
  costExceeded: boolean;
  tokensExceeded: boolean;
  concurrencyExceeded: boolean;
  paused: boolean;
  pauseReason: string | null;
}

export interface BudgetEvaluationResult {
  allowed: boolean;
  paused: boolean;
  reasons: string[];
  budget: MissionBudget;
  usage: MissionBudgetUsage;
}

// ---- MCP Management ----

export type McpScope = 'project' | 'global';
export type McpTransport = 'stdio' | 'http';
export type McpTrustStatus = 'pending-trust' | 'approved' | 'rejected';
export type McpHealthStatus = 'unprobed' | 'ready' | 'error' | 'disabled';

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchemaSummary?: string | null;
}

export interface McpServerConfig {
  id: string;
  scope: McpScope;
  projectId: string | null;
  name: string;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  /** Environment variable key names ONLY — raw secret values are never stored or echoed. */
  envKeys: string[];
  enabled: boolean;
  trustStatus: McpTrustStatus;
  trustedBy: string | null;
  trustedAt: number | null;
  healthStatus: McpHealthStatus;
  lastError: string | null;
  lastProbedAt: number | null;
  discoveredTools: McpToolDescriptor[];
  createdAt: number;
  updatedAt: number;
}

export interface CreateMcpServerRequest {
  scope: McpScope;
  projectId?: string | null;
  name: string;
  transport: McpTransport;
  command?: string | null;
  args?: string[];
  url?: string | null;
  envKeys?: string[];
}

export interface UpdateMcpServerRequest {
  name?: string;
  transport?: McpTransport;
  command?: string | null;
  args?: string[];
  url?: string | null;
  envKeys?: string[];
}

export interface TrustMcpServerRequest {
  decision: 'approved' | 'rejected';
  note?: string | null;
}

// ---- Agent Sessions, Search, Retention & Handoffs ----

export type StructuredSessionEventType =
  | 'prompt'
  | 'assistant'
  | 'tool-call'
  | 'tool-result'
  | 'state'
  | 'error'
  | 'handoff'
  | 'takeover'
  | 'system';

export interface StructuredSessionRecord {
  id: string;
  projectId: string;
  missionId: string | null;
  taskId: string | null;
  name: string;
  providerId: string;
  providerSessionId: string | null;
  state: string;
  worktreeName: string | null;
  branchName: string | null;
  supportsNativeResume: boolean;
  relaunchMode: 'native-resume' | 'fresh-relaunch';
  resumeHint: string | null;
  startedAt: number;
  endedAt: number | null;
  eventCount: number;
  lastEventAt: number | null;
}

export interface StructuredSessionEvent {
  id: string;
  sessionId: string;
  projectId: string;
  missionId: string | null;
  taskId: string | null;
  providerId: string;
  eventType: StructuredSessionEventType;
  toolName: string | null;
  role: 'human' | 'agent' | 'tool' | 'system';
  text: string;
  payloadJson: string | null;
  createdAt: number;
}

export interface SessionSearchQuery {
  projectId?: string;
  query?: string;
  toolName?: string;
  providerId?: string;
  taskId?: string;
  fromTs?: number;
  toTs?: number;
  limit?: number;
}

export interface SessionControlDescriptor {
  sessionId: string;
  state: string;
  canStop: boolean;
  canResume: boolean;
  canRelaunch: boolean;
  mode: 'native-resume' | 'fresh-relaunch';
  reason: string;
  resumeCommandHint: string | null;
}

export interface SessionRetentionPolicy {
  maxAgeDays: number;
  maxSessions: number;
  updatedAt: number;
}

export interface SessionPruneResult {
  prunedSessions: number;
  prunedEvents: number;
  cutoffTs: number;
  maxSessions: number;
}

export interface SessionHandoffRecord {
  id: string;
  sessionId: string;
  projectId: string;
  missionId: string | null;
  taskId: string | null;
  kind: 'agent-handoff' | 'human-takeover';
  fromActor: string;
  toActor: string;
  summary: string;
  reason: string | null;
  branchName: string | null;
  resumeMode: 'native-resume' | 'fresh-relaunch';
  createdAt: number;
}

// ---- Automations, Webhooks & Connectors ----

export type MissedRunPolicy = 'skip' | 'run-once';
export type ScheduleKind = 'cron' | 'interval';

export interface AutomationSchedule {
  id: string;
  projectId: string;
  missionId: string | null;
  name: string;
  expression: string;
  kind: ScheduleKind;
  timezone: string;
  missedRunPolicy: MissedRunPolicy;
  enabled: boolean;
  allowSimulator: boolean;
  requiresApproval: boolean;
  providerId: string | null;
  prompt: string;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastRunStatus: string | null;
  lastError: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface CreateScheduleRequest {
  projectId: string;
  missionId?: string | null;
  name: string;
  expression: string;
  kind: ScheduleKind;
  timezone?: string;
  missedRunPolicy?: MissedRunPolicy;
  enabled?: boolean;
  allowSimulator?: boolean;
  requiresApproval?: boolean;
  providerId?: string | null;
  prompt: string;
}

export interface WebhookTrigger {
  id: string;
  projectId: string;
  missionId: string | null;
  name: string;
  eventFilter: string | null;
  enabled: boolean;
  /** Env var key name holding the HMAC-SHA256 signing secret (raw secret is never stored). */
  secretEnvKey: string;
  requiresApproval: boolean;
  allowSimulator: boolean;
  providerId: string | null;
  promptTemplate: string;
  hasSecret: boolean;
  lastDeliveryAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateWebhookRequest {
  projectId: string;
  missionId?: string | null;
  name: string;
  eventFilter?: string | null;
  enabled?: boolean;
  secretEnvKey: string;
  requiresApproval?: boolean;
  allowSimulator?: boolean;
  providerId?: string | null;
  promptTemplate: string;
}

export interface WebhookProcessResult {
  accepted: boolean;
  duplicate: boolean;
  signatureValid: boolean;
  run: AutomationRun | null;
  reason: string;
}

export type ConnectorKind = 'github' | 'linear' | 'jira' | 'slack' | 'discord' | 'email';
export type ConnectorStatus = 'unconfigured' | 'configured' | 'error';

export interface ConnectorConfig {
  id: string;
  projectId: string;
  kind: ConnectorKind;
  name: string;
  enabled: boolean;
  baseUrl: string | null;
  repository: string | null;
  channelOrTarget: string | null;
  /** Env var key name holding the API token / webhook secret (never raw value). */
  secretEnvKey: string | null;
  status: ConnectorStatus;
  statusDetail: string;
  lastCheckedAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateConnectorRequest {
  projectId: string;
  kind: ConnectorKind;
  name: string;
  enabled?: boolean;
  baseUrl?: string | null;
  repository?: string | null;
  channelOrTarget?: string | null;
  secretEnvKey?: string | null;
}

export interface IntakeItem {
  externalId: string;
  source: 'github';
  kind: 'issue' | 'pr';
  title: string;
  url: string;
  author: string | null;
  state: string;
  labels: string[];
  bodyPreview: string;
}

export interface IntakeResult {
  connectorId: string;
  status: ConnectorStatus;
  configured: boolean;
  items: IntakeItem[];
  source: 'gh-cli' | 'github-api' | 'none';
  message: string;
}

export type AutomationRunStatus =
  | 'queued'
  | 'pending-approval'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'blocked-budget';

export interface AutomationRun {
  id: string;
  projectId: string;
  missionId: string | null;
  sourceType: 'schedule' | 'webhook' | 'intake' | 'manual';
  sourceId: string | null;
  deliveryId: string | null;
  status: AutomationRunStatus;
  approvalRequired: boolean;
  approvedBy: string | null;
  approvedAt: number | null;
  budgetBlocked: boolean;
  cancelRequested: boolean;
  providerId: string | null;
  summary: string;
  error: string | null;
  payloadJson: string | null;
  startedAt: number | null;
  completedAt: number | null;
  createdAt: number;
}
