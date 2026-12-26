import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Bot,
  Clock,
  KeyRound,
  Play,
  Plug,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Webhook,
} from 'lucide-react';
import type {
  ProviderConfigView,
  ProviderTestResult,
} from '@forge/protocol';
import type {
  AutomationRun,
  AutomationSchedule,
  ConnectorConfig,
  ConnectorKind,
  CustomCliAdapter,
  McpServerConfig,
  MissionBudget,
  MissionBudgetUsage,
  ProviderCapabilityTag,
  RegisteredProvider,
  RoutingDecision,
  RoutingPolicy,
  SessionHandoffRecord,
  SessionRetentionPolicy,
  StructuredSessionEvent,
  StructuredSessionRecord,
  UsageLedgerEntry,
  WebhookTrigger,
} from '../../../../packages/protocol/src/agentsAuto.ts';
import { Badge, Button, Dot, EmptyState, Field, PageHeader, Panel, Switch, cx, onRovingKeyDown } from './ui.tsx';

export type AgentsAutomationApiFetch = <T = unknown>(url: string, init?: RequestInit) => Promise<T>;

export interface AgentsAutomationPanelProps {
  projectId: string;
  missionId?: string | null;
  apiFetch: AgentsAutomationApiFetch;
  role: 'host' | 'editor' | 'viewer' | 'owner' | 'member';
}

type TabKey = 'providers' | 'routing' | 'mcp' | 'sessions' | 'automations';

const TABS: Array<{ key: TabKey; label: string; icon: React.ReactNode }> = [
  { key: 'providers', label: 'Providers', icon: <Bot className="h-3.5 w-3.5" /> },
  { key: 'routing', label: 'Routing & Budgets', icon: <Activity className="h-3.5 w-3.5" /> },
  { key: 'mcp', label: 'MCP Servers', icon: <Plug className="h-3.5 w-3.5" /> },
  { key: 'sessions', label: 'Sessions', icon: <Search className="h-3.5 w-3.5" /> },
  { key: 'automations', label: 'Automations', icon: <Clock className="h-3.5 w-3.5" /> },
];

const ALL_TAGS: ProviderCapabilityTag[] = ['code', 'plan', 'review', 'fast', 'reasoning', 'resume'];
const CONNECTOR_KINDS: ConnectorKind[] = ['github', 'linear', 'jira', 'slack', 'discord', 'email'];

function providerTone(status: RegisteredProvider['status']): 'ok' | 'run' | 'warn' | 'bad' | 'neutral' {
  if (status === 'ready') return 'ok';
  if (status === 'authenticated') return 'run';
  if (status === 'installed') return 'warn';
  if (status === 'simulator') return 'warn';
  return 'bad';
}

function runTone(status: AutomationRun['status']): 'ok' | 'run' | 'warn' | 'needs' | 'bad' | 'neutral' {
  if (status === 'completed') return 'ok';
  if (status === 'running' || status === 'queued') return 'run';
  if (status === 'pending-approval') return 'needs';
  if (status === 'blocked-budget' || status === 'failed') return 'bad';
  return 'neutral';
}

function formatTs(ts: number | null | undefined): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

export const AgentsAutomationPanel: React.FC<AgentsAutomationPanelProps> = ({
  projectId,
  missionId = null,
  apiFetch,
  role,
}) => {
  const isHost = role === 'host' || role === 'owner';
  const canEdit = isHost || role === 'editor' || role === 'member';

  const [tab, setTab] = useState<TabKey>('providers');
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // Providers & Custom adapters
  const [providers, setProviders] = useState<RegisteredProvider[]>([]);
  const [providerConfigs, setProviderConfigs] = useState<Record<string, ProviderConfigView>>({});
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
  const [configForm, setConfigForm] = useState({ apiKey: '', baseUrl: '', defaultModel: '' });
  const [savingProviderId, setSavingProviderId] = useState<string | null>(null);
  const [testingProviderId, setTestingProviderId] = useState<string | null>(null);
  const [refreshingProviders, setRefreshingProviders] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, ProviderTestResult>>({});
  const [adapters, setAdapters] = useState<CustomCliAdapter[]>([]);
  const [adapterForm, setAdapterForm] = useState({
    id: '',
    name: '',
    command: '',
    allowNetwork: false,
    allowShell: true,
    allowFileWrite: true,
    ownedPathsOnly: true,
    allowedEnvKeys: '',
  });

  // Routing & Budgets & Usage
  const [policy, setPolicy] = useState<RoutingPolicy | null>(null);
  const [decisions, setDecisions] = useState<RoutingDecision[]>([]);
  const [usageEntries, setUsageEntries] = useState<UsageLedgerEntry[]>([]);
  const [budget, setBudget] = useState<MissionBudget | null>(null);
  const [budgetUsage, setBudgetUsage] = useState<MissionBudgetUsage | null>(null);
  const [routeTags, setRouteTags] = useState<ProviderCapabilityTag[]>(['code']);
  const [routeOverride, setRouteOverride] = useState('');
  const [budgetForm, setBudgetForm] = useState({ maxCostUsd: '', maxTokens: '', maxConcurrentRuns: '' });

  // MCP
  const [mcpServers, setMcpServers] = useState<McpServerConfig[]>([]);
  const [mcpForm, setMcpForm] = useState({
    scope: 'project' as 'project' | 'global',
    name: '',
    transport: 'stdio' as 'stdio' | 'http',
    command: '',
    args: '',
    url: '',
    envKeys: '',
  });

  // Sessions
  const [sessions, setSessions] = useState<StructuredSessionRecord[]>([]);
  const [searchText, setSearchText] = useState('');
  const [searchTool, setSearchTool] = useState('');
  const [searchProvider, setSearchProvider] = useState('');
  const [searchResults, setSearchResults] = useState<StructuredSessionEvent[]>([]);
  const [retention, setRetention] = useState<SessionRetentionPolicy | null>(null);
  const [handoffs, setHandoffs] = useState<SessionHandoffRecord[]>([]);

  // Automations
  const [schedules, setSchedules] = useState<AutomationSchedule[]>([]);
  const [webhooks, setWebhooks] = useState<WebhookTrigger[]>([]);
  const [connectors, setConnectors] = useState<ConnectorConfig[]>([]);
  const [runs, setRuns] = useState<AutomationRun[]>([]);
  const [scheduleForm, setScheduleForm] = useState({
    name: '',
    kind: 'interval' as 'cron' | 'interval',
    expression: 'every 1h',
    timezone: 'UTC',
    missedRunPolicy: 'skip' as 'skip' | 'run-once',
    requiresApproval: true,
    allowSimulator: false,
    prompt: '',
  });
  const [webhookForm, setWebhookForm] = useState({
    name: '',
    secretEnvKey: '',
    eventFilter: '',
    requiresApproval: true,
    promptTemplate: '',
  });
  const [connectorForm, setConnectorForm] = useState({
    kind: 'github' as ConnectorKind,
    name: '',
    repository: '',
    baseUrl: '',
    channelOrTarget: '',
    secretEnvKey: '',
  });

  const showNotice = useCallback((kind: 'ok' | 'err', text: string) => {
    setNotice({ kind, text });
  }, []);

  const loadTab = useCallback(
    async (target: TabKey) => {
      setLoading(true);
      try {
        if (target === 'providers') {
          const [pRes, aRes, cRes] = await Promise.all([
            apiFetch<{ providers: RegisteredProvider[] }>('/api/agents-auto/providers'),
            apiFetch<{ adapters: CustomCliAdapter[] }>('/api/agents-auto/adapters'),
            apiFetch<{ configs: ProviderConfigView[] }>('/api/providers/configs').catch(() => ({ configs: [] })),
          ]);
          setProviders(pRes.providers ?? []);
          setAdapters(aRes.adapters ?? []);
          const cfgMap: Record<string, ProviderConfigView> = {};
          for (const cfg of cRes.configs ?? []) {
            cfgMap[cfg.providerId] = cfg;
          }
          setProviderConfigs(cfgMap);
        } else if (target === 'routing') {
          const reqs: Array<Promise<unknown>> = [
            apiFetch<{ providers: RegisteredProvider[] }>('/api/agents-auto/providers'),
            apiFetch<{ policy: RoutingPolicy }>(`/api/agents-auto/routing/policy?projectId=${encodeURIComponent(projectId)}`),
            apiFetch<{ decisions: RoutingDecision[] }>(`/api/agents-auto/routing/decisions?projectId=${encodeURIComponent(projectId)}`),
            apiFetch<{ entries: UsageLedgerEntry[] }>(`/api/agents-auto/usage?projectId=${encodeURIComponent(projectId)}${missionId ? `&missionId=${encodeURIComponent(missionId)}` : ''}`),
          ];
          if (missionId) {
            reqs.push(
              apiFetch<{ budget: MissionBudget; usage: MissionBudgetUsage }>(
                `/api/agents-auto/budgets/${encodeURIComponent(missionId)}?projectId=${encodeURIComponent(projectId)}`,
              ),
            );
          }
          const res = await Promise.all(reqs);
          setProviders((res[0] as { providers: RegisteredProvider[] }).providers ?? []);
          setPolicy((res[1] as { policy: RoutingPolicy }).policy ?? null);
          setDecisions((res[2] as { decisions: RoutingDecision[] }).decisions ?? []);
          setUsageEntries((res[3] as { entries: UsageLedgerEntry[] }).entries ?? []);
          if (missionId && res[4]) {
            const b = res[4] as { budget: MissionBudget; usage: MissionBudgetUsage };
            setBudget(b.budget);
            setBudgetUsage(b.usage);
            setBudgetForm({
              maxCostUsd: b.budget.maxCostUsd !== null ? String(b.budget.maxCostUsd) : '',
              maxTokens: b.budget.maxTokens !== null ? String(b.budget.maxTokens) : '',
              maxConcurrentRuns: b.budget.maxConcurrentRuns !== null ? String(b.budget.maxConcurrentRuns) : '',
            });
          } else {
            setBudget(null);
            setBudgetUsage(null);
          }
        } else if (target === 'mcp') {
          const mRes = await apiFetch<{ servers: McpServerConfig[] }>(
            `/api/agents-auto/mcp?projectId=${encodeURIComponent(projectId)}`,
          );
          setMcpServers(mRes.servers ?? []);
        } else if (target === 'sessions') {
          const [sRes, rRes, hRes] = await Promise.all([
            apiFetch<{ sessions: StructuredSessionRecord[] }>(`/api/agents-auto/sessions?projectId=${encodeURIComponent(projectId)}`),
            apiFetch<{ policy: SessionRetentionPolicy }>('/api/agents-auto/sessions/retention'),
            apiFetch<{ handoffs: SessionHandoffRecord[] }>(`/api/agents-auto/sessions/handoffs?projectId=${encodeURIComponent(projectId)}`),
          ]);
          setSessions(sRes.sessions ?? []);
          setRetention(rRes.policy ?? null);
          setHandoffs(hRes.handoffs ?? []);
        } else {
          const [scRes, wRes, cRes, rRes] = await Promise.all([
            apiFetch<{ schedules: AutomationSchedule[] }>(`/api/agents-auto/schedules?projectId=${encodeURIComponent(projectId)}`),
            apiFetch<{ webhooks: WebhookTrigger[] }>(`/api/agents-auto/webhooks?projectId=${encodeURIComponent(projectId)}`),
            apiFetch<{ connectors: ConnectorConfig[] }>(`/api/agents-auto/connectors?projectId=${encodeURIComponent(projectId)}`),
            apiFetch<{ runs: AutomationRun[] }>(`/api/agents-auto/runs?projectId=${encodeURIComponent(projectId)}`),
          ]);
          setSchedules(scRes.schedules ?? []);
          setWebhooks(wRes.webhooks ?? []);
          setConnectors(cRes.connectors ?? []);
          setRuns(rRes.runs ?? []);
        }
      } catch (err) {
        showNotice('err', err instanceof Error ? err.message : 'Failed to load data.');
      } finally {
        setLoading(false);
      }
    },
    [apiFetch, missionId, projectId, showNotice],
  );

  useEffect(() => {
    void loadTab(tab);
  }, [tab, loadTab]);

  const jsonPost = useCallback(
    async <T,>(url: string, body: unknown, method: 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'POST'): Promise<T> => {
      return apiFetch<T>(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: method === 'DELETE' ? undefined : JSON.stringify(body),
      });
    },
    [apiFetch],
  );

  const handleRefreshProviders = async () => {
    setRefreshingProviders(true);
    try {
      await jsonPost('/api/providers/refresh', {});
      await loadTab(tab);
      showNotice('ok', 'Providers refreshed.');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to refresh providers.');
    } finally {
      setRefreshingProviders(false);
    }
  };

  const openProviderConfig = (p: RegisteredProvider) => {
    if (editingProviderId === p.id) {
      setEditingProviderId(null);
      setConfigForm({ apiKey: '', baseUrl: '', defaultModel: '' });
      return;
    }
    const saved = providerConfigs[p.id];
    setEditingProviderId(p.id);
    setConfigForm({
      apiKey: '',
      baseUrl: saved?.baseUrl ?? p.defaultBaseUrl ?? '',
      defaultModel: saved?.defaultModel ?? p.defaultModel ?? '',
    });
  };

  const handleSaveProviderConfig = async (providerId: string) => {
    setSavingProviderId(providerId);
    try {
      const payload: Record<string, unknown> = {
        baseUrl: configForm.baseUrl.trim() || null,
        defaultModel: configForm.defaultModel.trim() || null,
      };
      if (configForm.apiKey.trim()) {
        payload.apiKey = configForm.apiKey.trim();
      }
      const res = await jsonPost<{ config: ProviderConfigView }>(
        `/api/providers/${encodeURIComponent(providerId)}/config`,
        payload,
        'PUT',
      );
      setConfigForm((prev) => ({ ...prev, apiKey: '' }));
      setProviderConfigs((prev) => ({ ...prev, [providerId]: res.config }));
      showNotice('ok', `Saved encrypted configuration for ${providerId}.`);
      await loadTab('providers');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to save provider config.');
    } finally {
      setSavingProviderId(null);
    }
  };

  const handleClearProviderKey = async (providerId: string) => {
    setSavingProviderId(providerId);
    try {
      const res = await jsonPost<{ config: ProviderConfigView }>(
        `/api/providers/${encodeURIComponent(providerId)}/config`,
        { clearApiKey: true },
        'PUT',
      );
      setConfigForm((prev) => ({ ...prev, apiKey: '' }));
      setProviderConfigs((prev) => ({ ...prev, [providerId]: res.config }));
      showNotice('ok', `Cleared saved API key for ${providerId}.`);
      await loadTab('providers');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to clear API key.');
    } finally {
      setSavingProviderId(null);
    }
  };

  const handleTestProvider = async (providerId: string) => {
    setTestingProviderId(providerId);
    try {
      const res = await jsonPost<ProviderTestResult>(
        `/api/providers/${encodeURIComponent(providerId)}/test`,
        {},
      );
      setTestResults((prev) => ({ ...prev, [providerId]: res }));
      showNotice(res.ok ? 'ok' : 'err', `${providerId}: ${res.detail}`);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Connectivity test failed.');
    } finally {
      setTestingProviderId(null);
    }
  };

  const handleCreateAdapter = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await jsonPost('/api/agents-auto/adapters', {
        id: adapterForm.id.trim(),
        name: adapterForm.name.trim(),
        command: adapterForm.command.trim(),
        allowedEnvKeys: adapterForm.allowedEnvKeys.split(',').map((k) => k.trim()).filter(Boolean),
        permissions: {
          allowNetwork: adapterForm.allowNetwork,
          allowShell: adapterForm.allowShell,
          allowFileWrite: adapterForm.allowFileWrite,
          ownedPathsOnly: adapterForm.ownedPathsOnly,
        },
      });
      setAdapterForm({
        id: '',
        name: '',
        command: '',
        allowNetwork: false,
        allowShell: true,
        allowFileWrite: true,
        ownedPathsOnly: true,
        allowedEnvKeys: '',
      });
      showNotice('ok', 'Custom CLI adapter saved.');
      await loadTab('providers');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to save adapter.');
    }
  };

  const handleDeleteAdapter = async (id: string) => {
    try {
      await apiFetch(`/api/agents-auto/adapters/${encodeURIComponent(id)}`, { method: 'DELETE' });
      showNotice('ok', `Removed adapter "${id}".`);
      await loadTab('providers');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to delete adapter.');
    }
  };

  const handleSavePolicy = async (patch: Partial<RoutingPolicy>) => {
    try {
      const res = await jsonPost<{ policy: RoutingPolicy }>('/api/agents-auto/routing/policy', { projectId, ...patch }, 'PUT');
      setPolicy(res.policy);
      showNotice('ok', 'Routing policy updated.');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to update routing policy.');
    }
  };

  const handleRunRoute = async () => {
    try {
      const res = await jsonPost<{ decision: RoutingDecision }>('/api/agents-auto/routing/decide', {
        projectId,
        missionId,
        requiredTags: routeTags,
        overrideProviderId: routeOverride || null,
      });
      showNotice('ok', `Routed to ${res.decision.selectedProviderId}${res.decision.override ? ' (override)' : ''}.`);
      await loadTab('routing');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Routing failed.');
    }
  };

  const handleSaveBudget = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!missionId) return;
    try {
      const res = await jsonPost<{ budget: MissionBudget; usage: MissionBudgetUsage }>(
        `/api/agents-auto/budgets/${encodeURIComponent(missionId)}`,
        {
          projectId,
          maxCostUsd: budgetForm.maxCostUsd.trim() ? Number(budgetForm.maxCostUsd) : null,
          maxTokens: budgetForm.maxTokens.trim() ? Number(budgetForm.maxTokens) : null,
          maxConcurrentRuns: budgetForm.maxConcurrentRuns.trim() ? Number(budgetForm.maxConcurrentRuns) : null,
        },
        'PUT',
      );
      setBudget(res.budget);
      setBudgetUsage(res.usage);
      showNotice('ok', 'Mission budget saved.');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to update budget.');
    }
  };

  const handleResumeBudget = async () => {
    if (!missionId) return;
    try {
      const res = await jsonPost<{ budget: MissionBudget; usage: MissionBudgetUsage }>(
        `/api/agents-auto/budgets/${encodeURIComponent(missionId)}/resume`,
        {},
      );
      setBudget(res.budget);
      setBudgetUsage(res.usage);
      showNotice('ok', 'Mission budget resumed after explicit host approval.');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to resume budget.');
    }
  };

  const handleCreateMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await jsonPost('/api/agents-auto/mcp', {
        scope: mcpForm.scope,
        projectId: mcpForm.scope === 'project' ? projectId : null,
        name: mcpForm.name.trim(),
        transport: mcpForm.transport,
        command: mcpForm.transport === 'stdio' ? mcpForm.command.trim() : null,
        args: mcpForm.transport === 'stdio' ? mcpForm.args.split(/\s+/).filter(Boolean) : [],
        url: mcpForm.transport === 'http' ? mcpForm.url.trim() : null,
        envKeys: mcpForm.envKeys.split(',').map((k) => k.trim()).filter(Boolean),
      });
      setMcpForm({ scope: 'project', name: '', transport: 'stdio', command: '', args: '', url: '', envKeys: '' });
      showNotice('ok', 'MCP server added as pending-trust.');
      await loadTab('mcp');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to add MCP server.');
    }
  };

  const handleMcpAction = async (id: string, action: 'approve' | 'reject' | 'enable' | 'disable' | 'probe' | 'delete') => {
    try {
      if (action === 'approve' || action === 'reject') {
        await jsonPost(`/api/agents-auto/mcp/${encodeURIComponent(id)}/trust`, {
          decision: action === 'approve' ? 'approved' : 'rejected',
        });
      } else if (action === 'delete') {
        await apiFetch(`/api/agents-auto/mcp/${encodeURIComponent(id)}`, { method: 'DELETE' });
      } else {
        await jsonPost(`/api/agents-auto/mcp/${encodeURIComponent(id)}/${action}`, {});
      }
      showNotice('ok', `MCP server ${action} completed.`);
      await loadTab('mcp');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : `MCP ${action} failed.`);
    }
  };

  const handleSearchSessions = async (e: React.FormEvent) => {
    e.preventDefault();
    const params = new URLSearchParams({ projectId });
    if (searchText.trim()) params.set('query', searchText.trim());
    if (searchTool.trim()) params.set('toolName', searchTool.trim());
    if (searchProvider.trim()) params.set('providerId', searchProvider.trim());
    try {
      const res = await apiFetch<{ events: StructuredSessionEvent[] }>(`/api/agents-auto/sessions/search?${params.toString()}`);
      setSearchResults(res.events ?? []);
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Search failed.');
    }
  };

  const handlePruneSessions = async () => {
    try {
      const res = await jsonPost<{ result: { prunedSessions: number; prunedEvents: number } }>('/api/agents-auto/sessions/prune', {});
      showNotice('ok', `Pruned ${res.result.prunedSessions} session(s) and ${res.result.prunedEvents} event(s).`);
      await loadTab('sessions');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Prune failed.');
    }
  };

  const handleCreateSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await jsonPost('/api/agents-auto/schedules', {
        projectId,
        missionId,
        ...scheduleForm,
        name: scheduleForm.name.trim(),
        prompt: scheduleForm.prompt.trim(),
      });
      setScheduleForm((prev) => ({ ...prev, name: '', prompt: '' }));
      showNotice('ok', 'Schedule created.');
      await loadTab('automations');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to create schedule.');
    }
  };

  const handleCreateWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await jsonPost('/api/agents-auto/webhooks', {
        projectId,
        missionId,
        ...webhookForm,
        name: webhookForm.name.trim(),
        secretEnvKey: webhookForm.secretEnvKey.trim(),
        eventFilter: webhookForm.eventFilter.trim() || null,
        promptTemplate: webhookForm.promptTemplate.trim(),
      });
      setWebhookForm({ name: '', secretEnvKey: '', eventFilter: '', requiresApproval: true, promptTemplate: '' });
      showNotice('ok', 'Webhook trigger created (HMAC secret read from env only).');
      await loadTab('automations');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to create webhook.');
    }
  };

  const handleCreateConnector = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await jsonPost('/api/agents-auto/connectors', {
        projectId,
        kind: connectorForm.kind,
        name: connectorForm.name.trim(),
        repository: connectorForm.repository.trim() || null,
        baseUrl: connectorForm.baseUrl.trim() || null,
        channelOrTarget: connectorForm.channelOrTarget.trim() || null,
        secretEnvKey: connectorForm.secretEnvKey.trim() || null,
      });
      setConnectorForm({ kind: 'github', name: '', repository: '', baseUrl: '', channelOrTarget: '', secretEnvKey: '' });
      showNotice('ok', 'Connector saved.');
      await loadTab('automations');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : 'Failed to save connector.');
    }
  };

  const handleRunAction = async (runId: string, action: 'approve' | 'cancel') => {
    try {
      await jsonPost(`/api/agents-auto/runs/${encodeURIComponent(runId)}/${action}`, {});
      showNotice('ok', `Run ${action} completed.`);
      await loadTab('automations');
    } catch (err) {
      showNotice('err', err instanceof Error ? err.message : `Run ${action} failed.`);
    }
  };

  const readyProviderCount = useMemo(
    () => providers.filter((p) => !p.isSimulator && (p.status === 'ready' || p.status === 'authenticated')).length,
    [providers],
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-4">
      <PageHeader
        title="Agents, Routing, MCP & Automations"
        description="Capability-based provider registry, honest usage & mission budgets, trust-gated MCP servers, searchable sessions, and guarded triggers."
        actions={
          <div className="flex items-center gap-2">
            <Badge tone={readyProviderCount > 0 ? 'ok' : 'warn'}>
              <Dot tone={readyProviderCount > 0 ? 'ok' : 'warn'} />
              {readyProviderCount} ready real provider{readyProviderCount === 1 ? '' : 's'}
            </Badge>
            {canEdit && (
              <Button size="sm" variant="secondary" icon={<RefreshCw className="h-3.5 w-3.5" />} busy={refreshingProviders} onClick={() => void handleRefreshProviders()}>
                Refresh Providers
              </Button>
            )}
            <Button size="sm" variant="secondary" icon={<RefreshCw className="h-3.5 w-3.5" />} busy={loading} onClick={() => void loadTab(tab)}>
              Refresh
            </Button>
          </div>
        }
      />

      {notice && (
        <div
          role={notice.kind === 'err' ? 'alert' : 'status'}
          className={cx(
            'flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-[12px]',
            notice.kind === 'err' ? 'border-bad/35 bg-bad/10 text-bad' : 'border-ok/35 bg-ok/10 text-ok',
          )}
        >
          <span>{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} className="text-[11px] opacity-80 hover:opacity-100">
            Dismiss
          </button>
        </div>
      )}

      <div
        role="tablist"
        aria-label="Agents and automation sections"
        onKeyDown={onRovingKeyDown}
        className="flex flex-wrap gap-1 border-b border-line pb-2"
      >
        {TABS.map((t) => {
          const active = tab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onClick={() => setTab(t.key)}
              className={cx(
                'inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-[12.5px] transition-colors',
                active
                  ? 'border-line-strong bg-raised text-fg font-medium'
                  : 'border-transparent text-fg-subtle hover:bg-hover hover:text-fg-muted',
              )}
            >
              {t.icon}
              {t.label}
            </button>
          );
        })}
      </div>

      {/* ---- PROVIDERS ---- */}
      {tab === 'providers' && (
        <div className="grid gap-4 lg:grid-cols-3">
          <Panel title="Registered Providers" className="lg:col-span-2" bodyClassName="divide-y divide-line">
            {providers.length === 0 ? (
              loading ? (
                <EmptyState title="Probing installed CLI providers..." body="Checking built-in and custom adapters on this machine." />
              ) : (
                <EmptyState title="No providers loaded" body="Refresh to probe built-in and custom CLI adapters." />
              )
            ) : (
              providers.map((p) => {
                const savedCfg = providerConfigs[p.id];
                const effectiveKeyPreview = savedCfg?.keyPreview ?? p.keyPreview ?? null;
                const effectiveBaseUrl = savedCfg?.baseUrl ?? p.defaultBaseUrl ?? null;
                const effectiveModel = savedCfg?.defaultModel ?? p.defaultModel ?? null;
                const hasKey = Boolean(savedCfg?.hasApiKey || p.hasApiKey);
                const isEditing = editingProviderId === p.id;
                const testRes = testResults[p.id];
                return (
                <div key={p.id} className="flex flex-col gap-2 px-3.5 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-medium text-fg">{p.name}</span>
                      <span className="mono text-[11px] text-fg-faint">{p.id}</span>
                      <Badge tone={providerTone(p.status)}>
                        <Dot tone={providerTone(p.status)} />
                        {p.status}
                      </Badge>
                      {p.kind === 'api' && <Badge tone="run">Direct API</Badge>}
                      {p.source === 'custom' && <Badge tone="neutral">custom</Badge>}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {!p.isSimulator && (
                        <>
                          <Button
                            size="sm"
                            variant="ghost"
                            busy={testingProviderId === p.id}
                            disabled={!canEdit}
                            onClick={() => void handleTestProvider(p.id)}
                          >
                            Test
                          </Button>
                          <Button
                            size="sm"
                            variant={isEditing ? 'secondary' : 'ghost'}
                            icon={<KeyRound className="h-3 w-3" />}
                            disabled={!isHost}
                            onClick={() => openProviderConfig(p)}
                          >
                            Configure
                          </Button>
                        </>
                      )}
                      <Badge tone={p.resume.supported ? 'run' : 'neutral'}>
                        {p.resume.supported ? 'native-resume' : 'fresh-relaunch'}
                      </Badge>
                    </div>
                  </div>
                  <p className="text-[12px] text-fg-subtle">{p.statusDetail}</p>
                  {!p.isSimulator && (effectiveKeyPreview || effectiveBaseUrl || effectiveModel) && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-fg-subtle">
                      {effectiveKeyPreview && (
                        <Badge tone="ok" className="mono text-[10px]">
                          Key {effectiveKeyPreview}
                        </Badge>
                      )}
                      {effectiveModel && (
                        <Badge tone="neutral" className="mono text-[10px]">
                          model: {effectiveModel}
                        </Badge>
                      )}
                      {effectiveBaseUrl && (
                        <span className="mono truncate max-w-[280px] text-[10.5px] text-fg-faint" title={effectiveBaseUrl}>
                          {effectiveBaseUrl}
                        </span>
                      )}
                    </div>
                  )}
                  {testRes && (
                    <div
                      className={cx(
                        'flex items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-[11.5px]',
                        testRes.ok ? 'border-ok/35 bg-ok/10 text-ok' : 'border-bad/35 bg-bad/10 text-bad',
                      )}
                    >
                      <span className="truncate">{testRes.ok ? 'Connected' : 'Failed'}: {testRes.detail}</span>
                      <span className="mono text-[10.5px] opacity-80 shrink-0">{testRes.latencyMs}ms</span>
                    </div>
                  )}
                  {isEditing && !p.isSimulator && (
                    <div className="mt-1 space-y-2.5 rounded-md border border-line bg-canvas p-3">
                      <div className="grid gap-2 sm:grid-cols-3">
                        <Field label="API Key (encrypted locally)">
                          {(id) => (
                            <input
                              id={id}
                              type="password"
                              autoComplete="off"
                              className="field mono"
                              value={configForm.apiKey}
                              onChange={(e) => setConfigForm((f) => ({ ...f, apiKey: e.target.value }))}
                              placeholder={hasKey ? 'Saved (leave blank to keep)' : 'Enter provider API key'}
                              disabled={!isHost}
                            />
                          )}
                        </Field>
                        <Field label="Base URL (optional)">
                          {(id) => (
                            <input
                              id={id}
                              type="url"
                              className="field mono"
                              value={configForm.baseUrl}
                              onChange={(e) => setConfigForm((f) => ({ ...f, baseUrl: e.target.value }))}
                              placeholder={p.defaultBaseUrl ?? 'https://api.example.com/v1'}
                              disabled={!isHost}
                            />
                          )}
                        </Field>
                        <Field label="Default Model (optional)">
                          {(id) => (
                            <input
                              id={id}
                              className="field mono"
                              value={configForm.defaultModel}
                              onChange={(e) => setConfigForm((f) => ({ ...f, defaultModel: e.target.value }))}
                              placeholder={p.defaultModel ?? 'default'}
                              disabled={!isHost}
                            />
                          )}
                        </Field>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          size="sm"
                          variant="primary"
                          busy={savingProviderId === p.id}
                          disabled={!isHost}
                          onClick={() => void handleSaveProviderConfig(p.id)}
                        >
                          Save
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          busy={testingProviderId === p.id}
                          disabled={!canEdit}
                          onClick={() => void handleTestProvider(p.id)}
                        >
                          Test Connection
                        </Button>
                        {hasKey && (
                          <Button
                            size="sm"
                            variant="ghost"
                            busy={savingProviderId === p.id}
                            disabled={!isHost}
                            onClick={() => void handleClearProviderKey(p.id)}
                          >
                            Clear Key
                          </Button>
                        )}
                        <Button size="sm" variant="ghost" onClick={() => setEditingProviderId(null)}>
                          Close
                        </Button>
                      </div>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {p.capabilities.map((tag) => (
                      <Badge key={tag} tone="neutral" className="text-[10px]">
                        {tag}
                      </Badge>
                    ))}
                    <span className="ml-auto mono text-[10.5px] text-fg-faint">
                      net:{p.permissions.allowNetwork ? 'on' : 'off'} · shell:{p.permissions.allowShell ? 'on' : 'off'} · write:{p.permissions.allowFileWrite ? 'on' : 'off'} · scoped:{p.permissions.ownedPathsOnly ? 'on' : 'off'}
                    </span>
                  </div>
                </div>
                );
              })
            )}
          </Panel>

          <Panel title="Custom CLI Adapter" bodyClassName="p-3.5 space-y-3">
            <form onSubmit={(e) => void handleCreateAdapter(e)} className="space-y-3">
              <Field label="Adapter ID">
                {(id) => (
                  <input
                    id={id}
                    className="field"
                    value={adapterForm.id}
                    onChange={(e) => setAdapterForm((f) => ({ ...f, id: e.target.value }))}
                    placeholder="my-cli"
                    disabled={!canEdit}
                    required
                  />
                )}
              </Field>
              <Field label="Display Name">
                {(id) => (
                  <input
                    id={id}
                    className="field"
                    value={adapterForm.name}
                    onChange={(e) => setAdapterForm((f) => ({ ...f, name: e.target.value }))}
                    placeholder="Local Custom Agent"
                    disabled={!canEdit}
                    required
                  />
                )}
              </Field>
              <Field label="Command">
                {(id) => (
                  <input
                    id={id}
                    className="field mono"
                    value={adapterForm.command}
                    onChange={(e) => setAdapterForm((f) => ({ ...f, command: e.target.value }))}
                    placeholder="my-agent-bin"
                    disabled={!canEdit}
                    required
                  />
                )}
              </Field>
              <Field label="Allowed Env Var Keys (names only)" hint="Comma-separated. Raw secret values are rejected.">
                {(id) => (
                  <input
                    id={id}
                    className="field mono"
                    value={adapterForm.allowedEnvKeys}
                    onChange={(e) => setAdapterForm((f) => ({ ...f, allowedEnvKeys: e.target.value }))}
                    placeholder="MY_AGENT_API_KEY"
                    disabled={!canEdit}
                  />
                )}
              </Field>
              <div className="grid grid-cols-2 gap-2 text-[12px] text-fg-muted">
                {(['allowNetwork', 'allowShell', 'allowFileWrite', 'ownedPathsOnly'] as const).map((perm) => (
                  <label key={perm} className="flex items-center justify-between gap-2 rounded border border-line bg-canvas px-2 py-1.5">
                    <span className="truncate">{perm}</span>
                    <Switch
                      label={perm}
                      checked={adapterForm[perm]}
                      disabled={!canEdit}
                      onChange={(next) => setAdapterForm((f) => ({ ...f, [perm]: next }))}
                    />
                  </label>
                ))}
              </div>
              <Button type="submit" variant="primary" size="sm" className="w-full" disabled={!canEdit}>
                Add Custom Adapter
              </Button>
            </form>

            {adapters.length > 0 && (
              <div className="border-t border-line pt-3 space-y-2">
                <p className="text-[11px] font-medium uppercase tracking-wider text-fg-faint">Saved Custom Adapters</p>
                {adapters.map((a) => (
                  <div key={a.id} className="flex items-center justify-between rounded border border-line bg-canvas px-2.5 py-1.5 text-[12px]">
                    <span className="truncate font-medium text-fg">{a.name}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Trash2 className="h-3.5 w-3.5" />}
                      disabled={!canEdit}
                      onClick={() => void handleDeleteAdapter(a.id)}
                    >
                      Remove
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </Panel>
        </div>
      )}

      {/* ---- ROUTING & BUDGETS ---- */}
      {tab === 'routing' && (
        <div className="grid gap-4 lg:grid-cols-2">
          <Panel title="Capability Router & Policy" bodyClassName="p-3.5 space-y-4">
            <div className="flex items-center justify-between gap-3 rounded border border-line bg-canvas px-3 py-2">
              <div>
                <p className="text-[12.5px] font-medium text-fg">Allow Simulator Opt-In</p>
                <p className="text-[11.5px] text-fg-subtle">Off by default. Real unavailable providers never silently fall back.</p>
              </div>
              <Switch
                label="Allow simulator opt-in"
                checked={Boolean(policy?.allowSimulator)}
                disabled={!canEdit}
                onChange={(next) => void handleSavePolicy({ allowSimulator: next })}
              />
            </div>

            <Field label="Preferred Provider">
              {(id) => (
                <select
                  id={id}
                  className="field"
                  value={policy?.preferredProviderId ?? ''}
                  disabled={!canEdit}
                  onChange={(e) => void handleSavePolicy({ preferredProviderId: e.target.value || null })}
                >
                  <option value="">Auto (best ready match)</option>
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.status})
                    </option>
                  ))}
                </select>
              )}
            </Field>

            <div className="space-y-2 border-t border-line pt-3">
              <p className="text-[12px] font-medium text-fg-muted">Test Routing Decision</p>
              <div className="flex flex-wrap gap-1.5">
                {ALL_TAGS.map((tag) => {
                  const selected = routeTags.includes(tag);
                  return (
                    <button
                      key={tag}
                      type="button"
                      onClick={() =>
                        setRouteTags((prev) =>
                          prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag],
                        )
                      }
                      className={cx(
                        'rounded border px-2 py-0.5 text-[11px] transition-colors',
                        selected
                          ? 'border-run/50 bg-run/20 text-run'
                          : 'border-line-strong bg-canvas text-fg-subtle hover:text-fg',
                      )}
                    >
                      {tag}
                    </button>
                  );
                })}
              </div>
              <div className="flex gap-2">
                <select
                  aria-label="Manual override provider"
                  className="field"
                  value={routeOverride}
                  onChange={(e) => setRouteOverride(e.target.value)}
                >
                  <option value="">No manual override</option>
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      Override: {p.id} ({p.status})
                    </option>
                  ))}
                </select>
                <Button size="sm" variant="primary" disabled={!canEdit} onClick={() => void handleRunRoute()}>
                  Route
                </Button>
              </div>
            </div>

            <div className="space-y-2 border-t border-line pt-3">
              <p className="text-[11px] font-medium uppercase tracking-wider text-fg-faint">Recent Routing Decisions</p>
              {decisions.length === 0 ? (
                <p className="text-[12px] text-fg-subtle">No routing decisions recorded yet.</p>
              ) : (
                <div className="max-h-56 space-y-1.5 overflow-y-auto">
                  {decisions.slice(0, 10).map((d) => (
                    <div key={d.id} className="rounded border border-line bg-canvas px-2.5 py-2 text-[11.5px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-fg">
                          {d.selectedProviderId}
                          {d.override ? ' (override)' : ''}
                        </span>
                        <span className="mono text-[10.5px] text-fg-faint">{formatTs(d.createdAt)}</span>
                      </div>
                      <p className="mt-0.5 text-fg-subtle">{d.reason}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Panel>

          <Panel title="Mission Budget & Usage Ledger" bodyClassName="p-3.5 space-y-4">
            {missionId ? (
              <>
                {budget?.paused && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-bad/40 bg-bad/10 px-3 py-2 text-[12px] text-bad">
                    <span className="flex items-center gap-1.5">
                      <ShieldAlert className="h-4 w-4 shrink-0" />
                      Paused: {budget.pauseReason ?? 'Budget limit exceeded.'}
                    </span>
                    {isHost && (
                      <Button size="sm" variant="needs" onClick={() => void handleResumeBudget()}>
                        Approve &amp; Resume
                      </Button>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-3 gap-2 text-[12px]">
                  <div className="rounded border border-line bg-canvas p-2.5">
                    <p className="text-fg-faint text-[11px]">Reported Cost</p>
                    <p className="mt-0.5 mono font-medium text-fg">
                      {budgetUsage?.reportedCostUsd !== null && budgetUsage?.reportedCostUsd !== undefined
                        ? `$${budgetUsage.reportedCostUsd.toFixed(4)}`
                        : 'unknown'}
                    </p>
                  </div>
                  <div className="rounded border border-line bg-canvas p-2.5">
                    <p className="text-fg-faint text-[11px]">Reported Tokens</p>
                    <p className="mt-0.5 mono font-medium text-fg">
                      {budgetUsage?.reportedTotalTokens !== null && budgetUsage?.reportedTotalTokens !== undefined
                        ? budgetUsage.reportedTotalTokens.toLocaleString()
                        : 'unknown'}
                    </p>
                  </div>
                  <div className="rounded border border-line bg-canvas p-2.5">
                    <p className="text-fg-faint text-[11px]">Unknown Entries</p>
                    <p className="mt-0.5 mono font-medium text-fg">{budgetUsage?.unknownEntriesCount ?? 0}</p>
                  </div>
                </div>

                <form onSubmit={(e) => void handleSaveBudget(e)} className="grid grid-cols-3 gap-2">
                  <Field label="Max Cost ($)">
                    {(id) => (
                      <input
                        id={id}
                        className="field mono"
                        type="number"
                        step="0.01"
                        min="0"
                        value={budgetForm.maxCostUsd}
                        disabled={!canEdit}
                        onChange={(e) => setBudgetForm((f) => ({ ...f, maxCostUsd: e.target.value }))}
                        placeholder="none"
                      />
                    )}
                  </Field>
                  <Field label="Max Tokens">
                    {(id) => (
                      <input
                        id={id}
                        className="field mono"
                        type="number"
                        min="1"
                        value={budgetForm.maxTokens}
                        disabled={!canEdit}
                        onChange={(e) => setBudgetForm((f) => ({ ...f, maxTokens: e.target.value }))}
                        placeholder="none"
                      />
                    )}
                  </Field>
                  <Field label="Max Concurrent">
                    {(id) => (
                      <input
                        id={id}
                        className="field mono"
                        type="number"
                        min="1"
                        value={budgetForm.maxConcurrentRuns}
                        disabled={!canEdit}
                        onChange={(e) => setBudgetForm((f) => ({ ...f, maxConcurrentRuns: e.target.value }))}
                        placeholder="none"
                      />
                    )}
                  </Field>
                  <div className="col-span-3">
                    <Button type="submit" size="sm" variant="secondary" disabled={!canEdit}>
                      Save Mission Budget
                    </Button>
                  </div>
                </form>
              </>
            ) : (
              <p className="text-[12px] text-fg-subtle">Select a mission to configure per-mission budgets.</p>
            )}

            <div className="space-y-2 border-t border-line pt-3">
              <p className="text-[11px] font-medium uppercase tracking-wider text-fg-faint">Usage Ledger</p>
              {usageEntries.length === 0 ? (
                <p className="text-[12px] text-fg-subtle">No usage entries recorded yet.</p>
              ) : (
                <div className="max-h-56 space-y-1.5 overflow-y-auto">
                  {usageEntries.slice(0, 15).map((u) => (
                    <div key={u.id} className="flex items-center justify-between gap-2 rounded border border-line bg-canvas px-2.5 py-1.5 text-[11.5px]">
                      <div className="min-w-0">
                        <span className="font-medium text-fg">{u.providerId}</span>{' '}
                        <Badge tone={u.status === 'reported' ? 'ok' : 'warn'}>{u.status}</Badge>
                      </div>
                      <span className="mono text-fg-subtle">
                        {u.status === 'unknown'
                          ? 'unknown'
                          : `${u.totalTokens ?? '—'} tok · ${u.costUsd !== null ? `$${u.costUsd.toFixed(4)}` : '—'}`}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Panel>
        </div>
      )}

      {/* ---- MCP ---- */}
      {tab === 'mcp' && (
        <div className="grid gap-4 lg:grid-cols-3">
          <Panel title="Configured MCP Servers" className="lg:col-span-2" bodyClassName="divide-y divide-line">
            {mcpServers.length === 0 ? (
              <EmptyState title="No MCP servers configured" body="Add a project- or global-scoped server. Host trust approval is required before enabling or probing." />
            ) : (
              mcpServers.map((s) => (
                <div key={s.id} className="space-y-2 px-3.5 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-medium text-fg">{s.name}</span>
                      <Badge tone="neutral">{s.scope}</Badge>
                      <Badge tone="neutral">{s.transport}</Badge>
                      <Badge tone={s.trustStatus === 'approved' ? 'ok' : s.trustStatus === 'rejected' ? 'bad' : 'needs'}>
                        {s.trustStatus === 'approved' ? <ShieldCheck className="h-3 w-3" /> : <ShieldAlert className="h-3 w-3" />}
                        {s.trustStatus}
                      </Badge>
                      <Badge tone={s.healthStatus === 'ready' ? 'ok' : s.healthStatus === 'error' ? 'bad' : 'neutral'}>
                        {s.healthStatus}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isHost && s.trustStatus !== 'approved' && (
                        <Button size="sm" variant="needs" onClick={() => void handleMcpAction(s.id, 'approve')}>
                          Trust
                        </Button>
                      )}
                      {isHost && s.trustStatus === 'pending-trust' && (
                        <Button size="sm" variant="ghost" onClick={() => void handleMcpAction(s.id, 'reject')}>
                          Reject
                        </Button>
                      )}
                      {canEdit && s.trustStatus === 'approved' && !s.enabled && (
                        <Button size="sm" variant="secondary" onClick={() => void handleMcpAction(s.id, 'enable')}>
                          Enable
                        </Button>
                      )}
                      {canEdit && s.enabled && (
                        <Button size="sm" variant="ghost" onClick={() => void handleMcpAction(s.id, 'disable')}>
                          Disable
                        </Button>
                      )}
                      {canEdit && s.trustStatus === 'approved' && (
                        <Button size="sm" variant="ghost" onClick={() => void handleMcpAction(s.id, 'probe')}>
                          Probe
                        </Button>
                      )}
                      {canEdit && (
                        <Button size="sm" variant="danger" onClick={() => void handleMcpAction(s.id, 'delete')}>
                          Remove
                        </Button>
                      )}
                    </div>
                  </div>
                  <p className="mono text-[11.5px] text-fg-subtle">
                    {s.transport === 'stdio' ? `${s.command} ${s.args.join(' ')}`.trim() : s.url}
                  </p>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-faint">
                    <span className="inline-flex items-center gap-1">
                      <KeyRound className="h-3 w-3" />
                      env keys: {s.envKeys.length ? s.envKeys.join(', ') : 'none'}
                    </span>
                    <span>tools: {s.discoveredTools.length}</span>
                    {s.lastError && <span className="text-bad">{s.lastError}</span>}
                  </div>
                </div>
              ))
            )}
          </Panel>

          <Panel title="Add MCP Server" bodyClassName="p-3.5">
            <form onSubmit={(e) => void handleCreateMcp(e)} className="space-y-3">
              <Field label="Name">
                {(id) => (
                  <input id={id} className="field" value={mcpForm.name} disabled={!canEdit} onChange={(e) => setMcpForm((f) => ({ ...f, name: e.target.value }))} required />
                )}
              </Field>
              <div className="grid grid-cols-2 gap-2">
                <Field label="Scope">
                  {(id) => (
                    <select id={id} className="field" value={mcpForm.scope} disabled={!canEdit} onChange={(e) => setMcpForm((f) => ({ ...f, scope: e.target.value as 'project' | 'global' }))}>
                      <option value="project">project</option>
                      <option value="global">global</option>
                    </select>
                  )}
                </Field>
                <Field label="Transport">
                  {(id) => (
                    <select id={id} className="field" value={mcpForm.transport} disabled={!canEdit} onChange={(e) => setMcpForm((f) => ({ ...f, transport: e.target.value as 'stdio' | 'http' }))}>
                      <option value="stdio">stdio</option>
                      <option value="http">http</option>
                    </select>
                  )}
                </Field>
              </div>
              {mcpForm.transport === 'stdio' ? (
                <>
                  <Field label="Command">
                    {(id) => (
                      <input id={id} className="field mono" value={mcpForm.command} disabled={!canEdit} onChange={(e) => setMcpForm((f) => ({ ...f, command: e.target.value }))} required />
                    )}
                  </Field>
                  <Field label="Args (space separated)">
                    {(id) => (
                      <input id={id} className="field mono" value={mcpForm.args} disabled={!canEdit} onChange={(e) => setMcpForm((f) => ({ ...f, args: e.target.value }))} />
                    )}
                  </Field>
                </>
              ) : (
                <Field label="Endpoint URL">
                  {(id) => (
                    <input id={id} className="field mono" value={mcpForm.url} disabled={!canEdit} onChange={(e) => setMcpForm((f) => ({ ...f, url: e.target.value }))} placeholder="https://..." required />
                  )}
                </Field>
              )}
              <Field label="Env Var Key Names (no values)">
                {(id) => (
                  <input id={id} className="field mono" value={mcpForm.envKeys} disabled={!canEdit} onChange={(e) => setMcpForm((f) => ({ ...f, envKeys: e.target.value }))} placeholder="GITHUB_TOKEN" />
                )}
              </Field>
              <Button type="submit" variant="primary" size="sm" className="w-full" disabled={!canEdit}>
                Register as Pending-Trust
              </Button>
            </form>
          </Panel>
        </div>
      )}

      {/* ---- SESSIONS ---- */}
      {tab === 'sessions' && (
        <div className="space-y-4">
          <Panel
            title="Searchable Session History"
            actions={
              isHost && retention ? (
                <Button size="sm" variant="secondary" onClick={() => void handlePruneSessions()}>
                  Prune (&gt;{retention.maxAgeDays}d / max {retention.maxSessions})
                </Button>
              ) : undefined
            }
            bodyClassName="p-3.5 space-y-3"
          >
            <form onSubmit={(e) => void handleSearchSessions(e)} className="grid gap-2 sm:grid-cols-4">
              <input className="field" placeholder="Query text..." value={searchText} onChange={(e) => setSearchText(e.target.value)} />
              <input className="field mono" placeholder="Tool name..." value={searchTool} onChange={(e) => setSearchTool(e.target.value)} />
              <input className="field mono" placeholder="Provider ID..." value={searchProvider} onChange={(e) => setSearchProvider(e.target.value)} />
              <Button type="submit" size="sm" variant="primary" icon={<Search className="h-3.5 w-3.5" />}>
                Search Events
              </Button>
            </form>
            {searchResults.length > 0 && (
              <div className="max-h-52 space-y-1.5 overflow-y-auto border-t border-line pt-2">
                {searchResults.map((ev) => (
                  <div key={ev.id} className="rounded border border-line bg-canvas px-2.5 py-1.5 text-[11.5px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-fg">
                        {ev.providerId} · {ev.eventType}
                        {ev.toolName ? ` (${ev.toolName})` : ''}
                      </span>
                      <span className="mono text-[10.5px] text-fg-faint">{formatTs(ev.createdAt)}</span>
                    </div>
                    <p className="mt-0.5 text-fg-subtle">{ev.text}</p>
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <div className="grid gap-4 lg:grid-cols-2">
            <Panel title={`Sessions (${sessions.length})`} bodyClassName="divide-y divide-line max-h-80 overflow-y-auto">
              {sessions.length === 0 ? (
                <EmptyState title="No recorded sessions" body="Structured session records and tool events appear here." />
              ) : (
                sessions.map((s) => (
                  <div key={s.id} className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-[12px]">
                    <div className="min-w-0">
                      <p className="truncate font-medium text-fg">{s.name}</p>
                      <p className="mono text-[11px] text-fg-faint">
                        {s.providerId} · {s.state} · {s.eventCount} events
                      </p>
                    </div>
                    <Badge tone={s.relaunchMode === 'native-resume' ? 'ok' : 'neutral'}>{s.relaunchMode}</Badge>
                  </div>
                ))
              )}
            </Panel>

            <Panel title={`Handoffs & Takeovers (${handoffs.length})`} bodyClassName="divide-y divide-line max-h-80 overflow-y-auto">
              {handoffs.length === 0 ? (
                <EmptyState title="No handoffs recorded" body="Agent handoffs and human takeover records are persisted here." />
              ) : (
                handoffs.map((h) => (
                  <div key={h.id} className="px-3.5 py-2.5 text-[12px]">
                    <div className="flex items-center justify-between gap-2">
                      <Badge tone={h.kind === 'human-takeover' ? 'needs' : 'run'}>{h.kind}</Badge>
                      <span className="mono text-[10.5px] text-fg-faint">{formatTs(h.createdAt)}</span>
                    </div>
                    <p className="mt-1 text-fg">
                      {h.fromActor} → {h.toActor}
                    </p>
                    <p className="text-fg-subtle">{h.summary}</p>
                  </div>
                ))
              )}
            </Panel>
          </div>
        </div>
      )}

      {/* ---- AUTOMATIONS ---- */}
      {tab === 'automations' && (
        <div className="space-y-4">
          <div className="grid gap-4 lg:grid-cols-3">
            <Panel title="Schedules" bodyClassName="p-3.5 space-y-3">
              <form onSubmit={(e) => void handleCreateSchedule(e)} className="space-y-2">
                <input className="field" placeholder="Schedule name" value={scheduleForm.name} disabled={!canEdit} onChange={(e) => setScheduleForm((f) => ({ ...f, name: e.target.value }))} required />
                <div className="grid grid-cols-2 gap-2">
                  <select className="field" value={scheduleForm.kind} disabled={!canEdit} onChange={(e) => setScheduleForm((f) => ({ ...f, kind: e.target.value as 'cron' | 'interval' }))}>
                    <option value="interval">interval</option>
                    <option value="cron">cron</option>
                  </select>
                  <input className="field mono" value={scheduleForm.expression} disabled={!canEdit} onChange={(e) => setScheduleForm((f) => ({ ...f, expression: e.target.value }))} placeholder="every 1h" required />
                </div>
                <textarea className="field" rows={2} placeholder="Prompt..." value={scheduleForm.prompt} disabled={!canEdit} onChange={(e) => setScheduleForm((f) => ({ ...f, prompt: e.target.value }))} required />
                <Button type="submit" size="sm" variant="primary" className="w-full" disabled={!canEdit}>
                  Add Schedule
                </Button>
              </form>
              <div className="space-y-1.5 border-t border-line pt-2">
                {schedules.map((sc) => (
                  <div key={sc.id} className="rounded border border-line bg-canvas px-2.5 py-2 text-[11.5px]">
                    <p className="font-medium text-fg">{sc.name}</p>
                    <p className="mono text-fg-faint">{sc.expression} · {sc.timezone} · {sc.missedRunPolicy}</p>
                    <p className="text-fg-subtle">Next: {formatTs(sc.nextRunAt)}</p>
                  </div>
                ))}
              </div>
            </Panel>

            <Panel title="Webhooks (HMAC-SHA256)" bodyClassName="p-3.5 space-y-3">
              <form onSubmit={(e) => void handleCreateWebhook(e)} className="space-y-2">
                <input className="field" placeholder="Webhook name" value={webhookForm.name} disabled={!canEdit} onChange={(e) => setWebhookForm((f) => ({ ...f, name: e.target.value }))} required />
                <input className="field mono" placeholder="SECRET_ENV_KEY (name only)" value={webhookForm.secretEnvKey} disabled={!canEdit} onChange={(e) => setWebhookForm((f) => ({ ...f, secretEnvKey: e.target.value }))} required />
                <textarea className="field" rows={2} placeholder="Prompt template..." value={webhookForm.promptTemplate} disabled={!canEdit} onChange={(e) => setWebhookForm((f) => ({ ...f, promptTemplate: e.target.value }))} required />
                <Button type="submit" size="sm" variant="primary" className="w-full" icon={<Webhook className="h-3.5 w-3.5" />} disabled={!canEdit}>
                  Add Webhook
                </Button>
              </form>
              <div className="space-y-1.5 border-t border-line pt-2">
                {webhooks.map((w) => (
                  <div key={w.id} className="rounded border border-line bg-canvas px-2.5 py-2 text-[11.5px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-fg">{w.name}</span>
                      <Badge tone={w.hasSecret ? 'ok' : 'warn'}>{w.hasSecret ? 'secret set' : 'env missing'}</Badge>
                    </div>
                    <p className="mono text-fg-faint">{w.secretEnvKey}</p>
                  </div>
                ))}
              </div>
            </Panel>

            <Panel title="Connectors & Intake" bodyClassName="p-3.5 space-y-3">
              <form onSubmit={(e) => void handleCreateConnector(e)} className="space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <select className="field" value={connectorForm.kind} disabled={!canEdit} onChange={(e) => setConnectorForm((f) => ({ ...f, kind: e.target.value as ConnectorKind }))}>
                    {CONNECTOR_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                  <input className="field" placeholder="Name" value={connectorForm.name} disabled={!canEdit} onChange={(e) => setConnectorForm((f) => ({ ...f, name: e.target.value }))} required />
                </div>
                <input className="field mono" placeholder="owner/repo (for github)" value={connectorForm.repository} disabled={!canEdit} onChange={(e) => setConnectorForm((f) => ({ ...f, repository: e.target.value }))} />
                <input className="field mono" placeholder="SECRET_ENV_KEY (name only)" value={connectorForm.secretEnvKey} disabled={!canEdit} onChange={(e) => setConnectorForm((f) => ({ ...f, secretEnvKey: e.target.value }))} />
                <Button type="submit" size="sm" variant="primary" className="w-full" disabled={!canEdit}>
                  Add Connector
                </Button>
              </form>
              <div className="space-y-1.5 border-t border-line pt-2">
                {connectors.map((c) => (
                  <div key={c.id} className="rounded border border-line bg-canvas px-2.5 py-2 text-[11.5px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-fg">
                        {c.name} ({c.kind})
                      </span>
                      <Badge tone={c.status === 'configured' ? 'ok' : c.status === 'error' ? 'bad' : 'warn'}>{c.status}</Badge>
                    </div>
                    <p className="text-fg-subtle">{c.statusDetail}</p>
                  </div>
                ))}
              </div>
            </Panel>
          </div>

          <Panel title={`Automation Run History (${runs.length})`} bodyClassName="divide-y divide-line max-h-72 overflow-y-auto">
            {runs.length === 0 ? (
              <EmptyState title="No automation runs yet" body="Triggered schedules, verified webhooks, and intake runs appear here." />
            ) : (
              runs.map((r) => (
                <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-[12px]">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Badge tone={runTone(r.status)}>{r.status}</Badge>
                      <span className="font-medium text-fg">{r.summary}</span>
                      <span className="mono text-[10.5px] text-fg-faint">{r.sourceType}</span>
                    </div>
                    {r.error && <p className="mt-0.5 text-[11.5px] text-bad">{r.error}</p>}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {isHost && r.status === 'pending-approval' && (
                      <Button size="sm" variant="needs" icon={<Play className="h-3 w-3" />} onClick={() => void handleRunAction(r.id, 'approve')}>
                        Approve
                      </Button>
                    )}
                    {canEdit && (r.status === 'pending-approval' || r.status === 'queued' || r.status === 'running') && (
                      <Button size="sm" variant="ghost" onClick={() => void handleRunAction(r.id, 'cancel')}>
                        Cancel
                      </Button>
                    )}
                  </div>
                </div>
              ))
            )}
          </Panel>
        </div>
      )}
    </div>
  );
};
