import type { HookDecisionResponse, HookEventType } from '@forge/protocol';
import type { NormalizedHookInput } from './hookPolicies.ts';

const VALID_EVENT_TYPES = new Set<HookEventType>([
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'Verification',
  'Approval',
  'Overlap',
  'Handoff',
]);

function mapEventName(value: unknown, fallback: HookEventType): HookEventType {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (VALID_EVENT_TYPES.has(trimmed as HookEventType)) return trimmed as HookEventType;
  switch (trimmed.toLowerCase()) {
    case 'pretooluse':
    case 'pre_tool_use':
    case 'permissionrequest':
      return 'PreToolUse';
    case 'posttooluse':
    case 'post_tool_use':
    case 'notification':
      return 'PostToolUse';
    case 'stop':
    case 'subagentstop':
    case 'subagent_stop':
      return 'Stop';
    case 'verification':
      return 'Verification';
    case 'approval':
      return 'Approval';
    case 'overlap':
      return 'Overlap';
    case 'handoff':
      return 'Handoff';
    default:
      return fallback;
  }
}

function asString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length ? trimmed : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractResponseText(response: unknown): string | null {
  if (typeof response === 'string') return response || null;
  const rec = asRecord(response);
  if (!rec) return null;
  const parts: string[] = [];
  for (const key of ['stdout', 'stderr', 'output', 'content', 'text', 'message']) {
    if (typeof rec[key] === 'string' && rec[key]) parts.push(rec[key] as string);
  }
  if (parts.length) return parts.join('\n');
  try {
    return JSON.stringify(rec);
  } catch {
    return null;
  }
}

/**
 * Normalizes both native FORGE HookDecisionRequest objects and Claude Code
 * HTTP hook payloads (`hook_event_name`, `tool_name`, `tool_input`, `tool_response`).
 */
export function normalizeHookPayload(
  raw: unknown,
  defaultEventType: HookEventType = 'PreToolUse',
): NormalizedHookInput {
  const obj = asRecord(raw) ?? {};
  const toolInput = asRecord(obj.tool_input) ?? asRecord(obj.toolInput);
  const nestedPayload = asRecord(obj.payload);

  const eventType = mapEventName(obj.eventType ?? obj.hook_event_name ?? obj.event, defaultEventType);

  const toolName = asString(obj.toolName ?? obj.tool_name ?? obj.tool);

  const targetPath = asString(
    obj.targetPath ??
      obj.target_path ??
      obj.file_path ??
      obj.filePath ??
      toolInput?.file_path ??
      toolInput?.filePath ??
      toolInput?.path ??
      toolInput?.target_path ??
      toolInput?.notebook_path,
  );

  const command = asString(
    obj.command ??
      obj.cmd ??
      toolInput?.command ??
      toolInput?.cmd,
  );

  const inputContent = asString(
    obj.content ??
      toolInput?.content ??
      toolInput?.new_string ??
      toolInput?.new_source,
  );
  const responseContent = extractResponseText(obj.tool_response ?? obj.toolResponse ?? obj.output);
  const contentParts = [inputContent, responseContent].filter((v): v is string => Boolean(v));
  const content = contentParts.length ? contentParts.join('\n') : null;

  const summary = asString(
    obj.summary ??
      toolInput?.description ??
      obj.last_assistant_message ??
      obj.message,
  );

  const rawWait = obj.waitForApprovalMs ?? obj.wait_for_approval_ms;
  const waitForApprovalMs =
    typeof rawWait === 'number' && Number.isFinite(rawWait) && rawWait > 0
      ? Math.floor(rawWait)
      : undefined;

  const payload = nestedPayload ?? (toolInput || obj.tool_response || obj.toolResponse || obj.cwd
    ? {
        ...(toolInput ? { tool_input: toolInput } : {}),
        ...(obj.tool_response !== undefined ? { tool_response: obj.tool_response } : {}),
        ...(obj.toolResponse !== undefined ? { tool_response: obj.toolResponse } : {}),
        ...(obj.cwd !== undefined ? { cwd: obj.cwd } : {}),
        ...(obj.hook_event_name !== undefined ? { hook_event_name: obj.hook_event_name } : {}),
      }
    : null);

  return {
    projectId: asString(obj.projectId ?? obj.project_id),
    missionId: asString(obj.missionId ?? obj.mission_id),
    taskId: asString(obj.taskId ?? obj.task_id),
    sessionId: asString(obj.sessionId ?? obj.session_id),
    agentName: asString(obj.agentName ?? obj.agent_name),
    eventType,
    toolName,
    targetPath,
    command,
    content,
    summary,
    payload,
    waitForApprovalMs,
  };
}

export interface ClaudeHookSettingsBundle {
  settings: {
    hooks: {
      PreToolUse: Array<{ matcher: string; hooks: Array<Record<string, unknown>> }>;
      PostToolUse: Array<{ matcher: string; hooks: Array<Record<string, unknown>> }>;
      Stop: Array<{ hooks: Array<Record<string, unknown>> }>;
    };
  };
  snippet: string;
  baseUrl: string;
  projectId: string | null;
}

/**
 * Generates ready-to-paste `.claude/settings.json` HTTP hook configuration
 * pointing PreToolUse, PostToolUse, and Stop events at the FORGE host.
 */
export function buildClaudeHookSettings(
  baseUrl: string,
  projectId?: string | null,
): ClaudeHookSettingsBundle {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  const hookEntry = (eventType: 'PreToolUse' | 'PostToolUse' | 'Stop') => ({
    type: 'http',
    url: `${cleanBase}/api/hooks/${eventType}${query}`,
    headers: {
      'x-forge-agent-token': '$FORGE_AGENT_TOKEN',
    },
    timeout: 60,
  });

  const settings = {
    hooks: {
      PreToolUse: [
        {
          matcher: '.*',
          hooks: [hookEntry('PreToolUse')],
        },
      ],
      PostToolUse: [
        {
          matcher: '.*',
          hooks: [hookEntry('PostToolUse')],
        },
      ],
      Stop: [
        {
          hooks: [hookEntry('Stop')],
        },
      ],
    },
  };

  return {
    settings,
    snippet: JSON.stringify(settings, null, 2),
    baseUrl: cleanBase,
    projectId: projectId ?? null,
  };
}

/** Formats a FORGE HookDecisionResponse in Claude Code's `hookSpecificOutput` format. */
export function formatClaudeHookDecision(res: HookDecisionResponse): Record<string, unknown> {
  return {
    decision: res.decision,
    reason: res.reason,
    hookSpecificOutput: {
      hookEventName: res.event.eventType,
      permissionDecision: res.decision,
      permissionDecisionReason: res.reason,
    },
    approvalId: res.approvalId,
  };
}
