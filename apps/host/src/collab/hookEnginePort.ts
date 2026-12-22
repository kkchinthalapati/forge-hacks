import { randomUUID } from 'node:crypto';
import type {
  ApprovalRequest,
  HookDecision,
  HookDecisionRequest,
  HookDecisionResponse,
  HookEvent,
  HookEventType,
  HookPolicy,
  Task,
  UpdateHookPolicyRequest,
} from '@forge/protocol';
import { ForgeDb } from '../db/database.ts';
import { pathMatchesScope, pathsOverlap } from '../git/gitService.ts';
import { findSecretPatterns, redactText } from '../runtime/redact.ts';

export interface HookEvaluationContext {
  sessionId?: string | null;
  projectId?: string | null;
  taskId?: string | null;
  agentName?: string | null;
  ownedPaths?: string[];
  siblingTasks?: Array<{ id: string; title: string; status: Task['status']; ownedPaths: string[] }>;
}

/**
 * Dependency-inversion port for FORGE's Hook & Policy Engine.
 * Allows the host server to run standalone with the built-in fallback evaluator
 * or plug in the full `@forge/host` `HookEngine` directly after integration.
 */
export interface HookEnginePort {
  evaluate(req: HookDecisionRequest, context?: HookEvaluationContext): Promise<HookDecisionResponse>;
  listEvents(projectId?: string, limit?: number): HookEvent[];
  listPolicies(projectId?: string | null): HookPolicy[];
  updatePolicy(ruleKey: string, patch: UpdateHookPolicyRequest, projectId?: string | null): HookPolicy | null;
  getClaudeConfig(baseUrl: string, tokenPlaceholder?: string): Record<string, unknown>;
}

const VALID_EVENT_TYPES = new Set<HookEventType>([
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'Verification',
  'Approval',
  'Overlap',
  'Handoff',
]);

const SHELL_TOOL_NAMES = /^(bash|shell|sh|zsh|powershell|pwsh|cmd|terminal|run_?command|execute_?command)$/i;

/**
 * Normalizes either a native FORGE `HookDecisionRequest` or a Claude Code HTTP hook payload
 * (`hook_event_name`, `tool_name`, `tool_input`, `session_id`) into `HookDecisionRequest`.
 */
export function normalizeHookRequest(raw: Record<string, unknown>, eventTypeParam?: string): HookDecisionRequest {
  const rawEvent = (eventTypeParam || raw.eventType || raw.hook_event_name || 'PreToolUse') as string;
  const eventType: HookEventType = VALID_EVENT_TYPES.has(rawEvent as HookEventType)
    ? (rawEvent as HookEventType)
    : 'PreToolUse';

  const toolInput = (raw.tool_input && typeof raw.tool_input === 'object')
    ? (raw.tool_input as Record<string, unknown>)
    : null;

  const toolName = (raw.toolName ?? raw.tool_name ?? null) as string | null;
  const targetPath = (
    raw.targetPath
    ?? toolInput?.file_path
    ?? toolInput?.path
    ?? toolInput?.target_file
    ?? toolInput?.notebook_path
    ?? null
  ) as string | null;
  const command = (
    raw.command
    ?? toolInput?.command
    ?? null
  ) as string | null;
  const content = (
    raw.content
    ?? toolInput?.content
    ?? toolInput?.new_string
    ?? toolInput?.new_source
    ?? null
  ) as string | null;

  return {
    projectId: (raw.projectId as string | null | undefined) ?? null,
    missionId: (raw.missionId as string | null | undefined) ?? null,
    taskId: (raw.taskId as string | null | undefined) ?? null,
    sessionId: (raw.sessionId ?? raw.session_id ?? null) as string | null,
    agentName: (raw.agentName ?? raw.agent_name ?? null) as string | null,
    eventType,
    toolName: toolName ? String(toolName) : null,
    targetPath: targetPath ? String(targetPath) : null,
    command: command ? String(command) : null,
    content: content ? String(content) : null,
    summary: (raw.summary as string | null | undefined) ?? null,
    payload: (raw.payload && typeof raw.payload === 'object')
      ? (raw.payload as Record<string, unknown>)
      : toolInput,
    waitForApprovalMs: typeof raw.waitForApprovalMs === 'number' && Number.isFinite(raw.waitForApprovalMs)
      ? Math.max(0, Math.min(raw.waitForApprovalMs, 120_000))
      : undefined,
  };
}

export interface FallbackHookEngineDeps {
  db: ForgeDb;
  onHookEvent: (event: HookEvent) => void;
  onPolicyUpdated?: (policy: HookPolicy) => void;
  onApprovalCreated: (approval: ApprovalRequest) => void;
  waitForApproval: (
    approvalId: string,
    timeoutMs: number,
  ) => Promise<{ decision: 'approved' | 'denied'; note: string | null; decidedBy: string } | 'timeout'>;
  onStopVerify?: (taskId: string, actor: string) => void;
}

export function createFallbackHookEngine(deps: FallbackHookEngineDeps): HookEnginePort {
  const { db } = deps;

  return {
    async evaluate(req, ctx = {}) {
      const startedAt = Date.now();
      const projectId = req.projectId ?? ctx.projectId ?? null;
      const taskId = req.taskId ?? ctx.taskId ?? null;
      const sessionId = req.sessionId ?? ctx.sessionId ?? null;
      const agentName = req.agentName ?? ctx.agentName ?? null;
      const task = taskId ? db.getTask(taskId) : null;
      const missionId = req.missionId ?? task?.missionId ?? null;
      const ownedPaths = ctx.ownedPaths ?? task?.ownedPaths ?? [];
      const siblingTasks = ctx.siblingTasks ?? (projectId
        ? db.listTasks(projectId).filter((t) =>
            t.id !== taskId
            && (!missionId || t.missionId === missionId)
            && (t.status === 'running' || t.status === 'verifying' || t.status === 'queued' || t.status === 'repair'),
          )
        : []);

      const policies = db.listHookPolicies(projectId);
      const policyByKey = new Map(policies.map((p) => [p.ruleKey, p]));

      const matchedRuleKeys: string[] = [];
      const overlappingTaskIds: string[] = [];
      const reasons: string[] = [];
      let decision: HookDecision = 'allow';

      const escalate = (current: HookDecision, next: HookDecision): HookDecision => {
        if (next === 'deny' || current === 'deny') return 'deny';
        if (next === 'ask' || current === 'ask') return 'ask';
        return 'allow';
      };

      const scanText = [
        req.command ?? '',
        req.content ?? '',
        req.payload ? JSON.stringify(req.payload) : '',
      ].filter(Boolean).join('\n');

      // 1. Secret leak guard (PreToolUse / PostToolUse)
      const secretPolicy = policyByKey.get('block-leaked-secrets');
      if (secretPolicy?.enabled && (req.eventType === 'PreToolUse' || req.eventType === 'PostToolUse') && scanText) {
        const hits = findSecretPatterns(scanText);
        if (hits.length > 0) {
          matchedRuleKeys.push('block-leaked-secrets');
          reasons.push(`Detected potential secret material (${hits.slice(0, 2).join(', ')}).`);
          decision = escalate(decision, secretPolicy.action);
        }
      }

      // 2. Enforce ownedPaths scope (PreToolUse)
      const scopePolicy = policyByKey.get('enforce-owned-paths');
      if (scopePolicy?.enabled && req.eventType === 'PreToolUse' && req.targetPath && ownedPaths.length > 0) {
        if (!pathMatchesScope(req.targetPath, ownedPaths)) {
          matchedRuleKeys.push('enforce-owned-paths');
          reasons.push(`Target path "${req.targetPath}" is outside owned paths (${ownedPaths.join(', ')}).`);
          decision = escalate(decision, scopePolicy.action);
        }
      }

      // 3. Warn on overlapping edits with active sibling tasks (PreToolUse)
      const overlapPolicy = policyByKey.get('warn-overlapping-edits');
      if (overlapPolicy?.enabled && req.eventType === 'PreToolUse' && req.targetPath && siblingTasks.length > 0) {
        for (const sib of siblingTasks) {
          const hitsPath = sib.ownedPaths.some((p) => pathMatchesScope(req.targetPath!, [p]) || pathsOverlap(req.targetPath!, p));
          if (hitsPath) overlappingTaskIds.push(sib.id);
        }
        if (overlappingTaskIds.length > 0) {
          matchedRuleKeys.push('warn-overlapping-edits');
          reasons.push(`Path "${req.targetPath}" overlaps with active task(s): ${overlappingTaskIds.map((id) => id.slice(0, 8)).join(', ')}.`);
          decision = escalate(decision, overlapPolicy.action);
        }
      }

      // 4. Require approval for shell commands (PreToolUse)
      const shellPolicy = policyByKey.get('approve-shell-commands');
      const isShell = Boolean(req.command) || (req.toolName ? SHELL_TOOL_NAMES.test(req.toolName) : false);
      if (shellPolicy?.enabled && req.eventType === 'PreToolUse' && isShell) {
        matchedRuleKeys.push('approve-shell-commands');
        reasons.push(`Shell command requires review: ${redactText((req.command ?? req.toolName ?? 'command').slice(0, 120))}`);
        decision = escalate(decision, shellPolicy.action);
      }

      // 5. Auto-verify on Stop
      const stopPolicy = policyByKey.get('auto-verify-on-stop');
      if (stopPolicy?.enabled && req.eventType === 'Stop' && taskId && deps.onStopVerify) {
        matchedRuleKeys.push('auto-verify-on-stop');
        reasons.push('Auto-triggering independent verification on agent Stop hook.');
        deps.onStopVerify(taskId, agentName ?? 'hook:stop');
      }

      const eventId = randomUUID();
      let approvalId: string | null = null;
      const safeCommand = req.command ? redactText(req.command).slice(0, 500) : null;
      const summary = req.summary
        || reasons[0]
        || `${req.eventType}${req.toolName ? ` · ${req.toolName}` : ''}${req.targetPath ? ` (${req.targetPath})` : ''}`;

      // Create ApprovalRequest if decision === 'ask' and we have a project context
      if (decision === 'ask' && projectId) {
        approvalId = randomUUID();
        const approval: ApprovalRequest = {
          id: approvalId,
          projectId,
          missionId,
          taskId,
          sessionId,
          kind: 'agent-action',
          title: `${req.toolName ?? req.eventType}: ${req.targetPath ?? safeCommand?.slice(0, 60) ?? 'agent action'}`,
          description: redactText(reasons.join(' ') || summary),
          status: 'pending',
          requestedBy: agentName ?? sessionId?.slice(0, 8) ?? 'agent',
          decidedBy: null,
          decisionNote: null,
          toolName: req.toolName ?? null,
          targetPath: req.targetPath ?? null,
          command: safeCommand,
          hookEventId: eventId,
          createdAt: Date.now(),
          decidedAt: null,
        };
        deps.onApprovalCreated(approval);
      }

      let safePayloadJson: string | null = null;
      if (req.payload) {
        try {
          safePayloadJson = redactText(JSON.stringify(req.payload)).slice(0, 4000);
        } catch {
          safePayloadJson = null;
        }
      }

      const event: HookEvent = {
        id: eventId,
        projectId,
        missionId,
        taskId,
        sessionId,
        agentName,
        eventType: req.eventType,
        toolName: req.toolName ?? null,
        targetPath: req.targetPath ?? null,
        command: safeCommand,
        summary: redactText(summary).slice(0, 500),
        decision,
        approvalId,
        payloadJson: safePayloadJson,
        durationMs: Date.now() - startedAt,
        createdAt: startedAt,
      };
      db.addHookEvent(event);
      deps.onHookEvent(event);

      // Optional long-poll waiting for human host/editor approval
      let finalDecision: HookDecision = decision;
      let finalReason = reasons.join(' ') || `Allowed (${req.eventType})`;
      if (decision === 'ask' && approvalId && req.waitForApprovalMs && req.waitForApprovalMs > 0) {
        const outcome = await deps.waitForApproval(approvalId, req.waitForApprovalMs);
        if (outcome === 'timeout') {
          finalDecision = 'deny';
          finalReason = `Approval timed out after ${req.waitForApprovalMs}ms (approvalId=${approvalId}).`;
        } else if (outcome.decision === 'approved') {
          finalDecision = 'allow';
          finalReason = outcome.note ? `Approved by ${outcome.decidedBy}: ${outcome.note}` : `Approved by ${outcome.decidedBy}.`;
        } else {
          finalDecision = 'deny';
          finalReason = outcome.note ? `Denied by ${outcome.decidedBy}: ${outcome.note}` : `Denied by ${outcome.decidedBy}.`;
        }
      }

      return {
        decision: finalDecision,
        reason: finalReason,
        event,
        approvalId,
        matchedRuleKeys,
        ...(overlappingTaskIds.length ? { overlappingTaskIds } : {}),
      };
    },

    listEvents(projectId, limit = 200) {
      return db.listHookEvents(projectId, limit);
    },

    listPolicies(projectId = null) {
      return db.listHookPolicies(projectId);
    },

    updatePolicy(ruleKey, patch, projectId = null) {
      const updated = db.updateHookPolicy(ruleKey, patch, projectId);
      if (updated && deps.onPolicyUpdated) {
        deps.onPolicyUpdated(updated);
      }
      return updated;
    },

    getClaudeConfig(baseUrl, tokenPlaceholder = '${FORGE_AGENT_TOKEN}') {
      const hookUrl = (evt: string) => `${baseUrl.replace(/\/$/, '')}/api/hooks/${evt}`;
      const makeEntry = (evt: string) => [
        {
          hooks: [
            {
              type: 'http',
              url: hookUrl(evt),
              headers: {
                'x-forge-agent-token': tokenPlaceholder,
              },
              timeout: 60,
            },
          ],
        },
      ];
      return {
        hooks: {
          PreToolUse: makeEntry('PreToolUse'),
          PostToolUse: makeEntry('PostToolUse'),
          Stop: makeEntry('Stop'),
        },
      };
    },
  };
}
