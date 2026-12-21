import { randomUUID } from 'node:crypto';
import type {
  ApprovalRequest,
  ApprovalStatus,
  HookDecision,
  HookDecisionResponse,
  HookEvent,
  HookPolicy,
  UpdateHookPolicyRequest,
} from '@forge/protocol';
import { redactText, redactValue } from '../runtime/redact.ts';
import {
  evaluateSinglePolicy,
  strongerDecision,
  type HookTaskContext,
  type NormalizedHookInput,
} from './hookPolicies.ts';

const DEFAULT_MAX_WAIT_MS = 60_000;
const MAX_PAYLOAD_JSON_CHARS = 16_000;

export interface HookApprovalInput {
  projectId: string | null;
  missionId: string | null;
  taskId: string | null;
  sessionId: string | null;
  kind: 'agent-action';
  title: string;
  description: string;
  requestedBy: string;
  toolName: string | null;
  targetPath: string | null;
  command: string | null;
  hookEventId: string;
}

export interface HookOverlapNotice {
  projectId: string | null;
  missionId: string | null;
  taskId: string | null;
  sessionId: string | null;
  agentName: string | null;
  targetPath: string | null;
  overlappingTaskIds: string[];
  summary: string;
  hookEventId: string;
}

export interface HookEngineDeps {
  getPolicies: (projectId?: string | null) => HookPolicy[];
  updatePolicy: (ruleKey: string, patch: UpdateHookPolicyRequest, projectId?: string | null) => HookPolicy;
  getTaskContext: (taskId: string) => HookTaskContext | null;
  saveEvent: (event: HookEvent) => HookEvent | void;
  createApproval: (req: HookApprovalInput) => ApprovalRequest | Promise<ApprovalRequest>;
  waitForApproval?: (approvalId: string, timeoutMs: number) => Promise<ApprovalStatus | 'timeout'>;
  emitEvent: (event: HookEvent) => void;
  emitPolicyUpdated?: (policy: HookPolicy) => void;
  triggerVerification?: (taskId: string) => void | Promise<void>;
  postOverlapNotice?: (notice: HookOverlapNotice) => void | Promise<void>;
  /** Set false when host orchestration already emits 'Approval' on human decisions (timeouts still emit). */
  emitApprovalOnOutcome?: boolean;
  redactLiterals?: readonly string[];
  maxWaitMs?: number;
}

function safePayloadJson(payload: Record<string, unknown> | null, content: string | null, redactLiterals: readonly string[]): string | null {
  const combined: Record<string, unknown> = {};
  if (payload) {
    Object.assign(combined, redactValue(payload, redactLiterals));
  }
  if (content) {
    combined.content = redactText(content.slice(0, 4000), redactLiterals);
  }
  if (!Object.keys(combined).length) return null;
  try {
    const serialized = JSON.stringify(combined);
    const redacted = redactText(serialized, redactLiterals);
    return redacted.length > MAX_PAYLOAD_JSON_CHARS
      ? redacted.slice(0, MAX_PAYLOAD_JSON_CHARS) + '...[truncated]'
      : redacted;
  } catch {
    return null;
  }
}

export class HookEngine {
  private readonly deps: HookEngineDeps;
  private readonly maxWaitMs: number;

  constructor(deps: HookEngineDeps) {
    this.deps = deps;
    this.maxWaitMs = deps.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  }

  listPolicies(projectId?: string | null): HookPolicy[] {
    return this.deps.getPolicies(projectId);
  }

  updatePolicy(ruleKey: string, patch: UpdateHookPolicyRequest, projectId?: string | null): HookPolicy {
    const updated = this.deps.updatePolicy(ruleKey, patch, projectId);
    this.deps.emitPolicyUpdated?.(updated);
    return updated;
  }

  private persistAndEmit(event: HookEvent): HookEvent {
    const saved = this.deps.saveEvent(event);
    const finalEvent = saved ?? event;
    this.deps.emitEvent(finalEvent);
    return finalEvent;
  }

  async evaluate(input: NormalizedHookInput): Promise<HookDecisionResponse> {
    const startedAt = Date.now();
    const literals = this.deps.redactLiterals ?? [];
    const taskContext = input.taskId ? this.deps.getTaskContext(input.taskId) : null;
    const projectId = input.projectId ?? taskContext?.projectId ?? null;
    const missionId = input.missionId ?? taskContext?.missionId ?? null;
    const policies = this.deps.getPolicies(projectId);

    let decision: HookDecision = 'allow';
    const matchedRuleKeys: string[] = [];
    const reasons: string[] = [];
    const overlapSet = new Set<string>();
    const secretSet = new Set<string>();
    let shouldVerify = false;

    for (const policy of policies) {
      if (!policy.enabled || policy.eventType !== input.eventType) continue;
      const match = evaluateSinglePolicy(policy, input, taskContext);
      if (!match) continue;
      matchedRuleKeys.push(match.ruleKey);
      reasons.push(match.reason);
      decision = strongerDecision(decision, match.decision);
      if (match.overlappingTaskIds) {
        for (const id of match.overlappingTaskIds) overlapSet.add(id);
      }
      if (match.secretFindings) {
        for (const finding of match.secretFindings) secretSet.add(finding);
      }
      if (match.triggerVerification) shouldVerify = true;
    }

    const overlappingTaskIds = [...overlapSet];
    const redactedCommand = input.command ? redactText(input.command, literals) : null;
    const rawSummary =
      input.summary ??
      (reasons.length
        ? reasons[0]!
        : input.eventType === 'Stop'
          ? 'Agent stopped.'
          : `${input.toolName ?? input.eventType}${input.targetPath ? ` ${input.targetPath}` : ''}${redactedCommand ? `: ${redactedCommand.slice(0, 80)}` : ''}`);
    const redactedSummary = redactText(rawSummary, literals);
    const reason = redactText(
      reasons.length ? reasons.join(' ') : `Allowed by active policies (${input.eventType}).`,
      literals,
    );
    const payloadJson = safePayloadJson(input.payload, input.content, literals);

    const eventId = randomUUID();
    let approvalId: string | null = null;
    let finalDecision: HookDecision = decision;

    if (decision === 'ask') {
      const approvalTitle = overlappingTaskIds.length && !matchedRuleKeys.includes('approve-shell-commands')
        ? `Overlap warning: ${input.targetPath ?? input.toolName ?? 'file edit'}`
        : `Approve ${input.toolName ?? 'agent action'}${redactedCommand ? `: ${redactedCommand.slice(0, 64)}` : ''}`;
      const approval = await this.deps.createApproval({
        projectId,
        missionId,
        taskId: input.taskId,
        sessionId: input.sessionId,
        kind: 'agent-action',
        title: redactText(approvalTitle, literals),
        description: reason,
        requestedBy: input.agentName ?? 'agent',
        toolName: input.toolName,
        targetPath: input.targetPath,
        command: redactedCommand,
        hookEventId: eventId,
      });
      approvalId = approval.id;
    }

    const primaryEvent = this.persistAndEmit({
      id: eventId,
      projectId,
      missionId,
      taskId: input.taskId,
      sessionId: input.sessionId,
      agentName: input.agentName,
      eventType: input.eventType,
      toolName: input.toolName,
      targetPath: input.targetPath,
      command: redactedCommand,
      summary: redactedSummary,
      decision,
      approvalId,
      payloadJson,
      durationMs: Date.now() - startedAt,
      createdAt: startedAt,
    });

    if (overlappingTaskIds.length) {
      const overlapSummary = redactText(
        `Overlap detected on ${input.targetPath ?? 'unknown path'} with task(s): ${overlappingTaskIds.map((id) => id.slice(0, 8)).join(', ')}.`,
        literals,
      );
      this.persistAndEmit({
        id: randomUUID(),
        projectId,
        missionId,
        taskId: input.taskId,
        sessionId: input.sessionId,
        agentName: input.agentName,
        eventType: 'Overlap',
        toolName: input.toolName,
        targetPath: input.targetPath,
        command: redactedCommand,
        summary: overlapSummary,
        decision,
        approvalId,
        payloadJson: JSON.stringify({ overlappingTaskIds }),
        durationMs: null,
        createdAt: Date.now(),
      });
      if (this.deps.postOverlapNotice) {
        await Promise.resolve(
          this.deps.postOverlapNotice({
            projectId,
            missionId,
            taskId: input.taskId,
            sessionId: input.sessionId,
            agentName: input.agentName,
            targetPath: input.targetPath,
            overlappingTaskIds,
            summary: overlapSummary,
            hookEventId: primaryEvent.id,
          }),
        );
      }
    }

    if (decision === 'ask' && approvalId && input.waitForApprovalMs && input.waitForApprovalMs > 0 && this.deps.waitForApproval) {
      const cappedWait = Math.min(Math.max(0, Math.floor(input.waitForApprovalMs)), this.maxWaitMs);
      const outcome = await this.deps.waitForApproval(approvalId, cappedWait);
      if (outcome === 'approved') finalDecision = 'allow';
      else if (outcome === 'denied') finalDecision = 'deny';
      else finalDecision = 'ask';

      if (outcome === 'timeout' || this.deps.emitApprovalOnOutcome !== false) {
        this.persistAndEmit({
          id: randomUUID(),
          projectId,
          missionId,
          taskId: input.taskId,
          sessionId: input.sessionId,
          agentName: input.agentName,
          eventType: 'Approval',
          toolName: input.toolName,
          targetPath: input.targetPath,
          command: redactedCommand,
          summary:
            outcome === 'approved'
              ? `Human approved ${input.toolName ?? 'action'}.`
              : outcome === 'denied'
                ? `Human denied ${input.toolName ?? 'action'}.`
                : `Approval timed out after ${cappedWait}ms; remaining paused.`,
          decision: finalDecision,
          approvalId,
          payloadJson: JSON.stringify({ outcome, waitedMs: Date.now() - startedAt }),
          durationMs: Date.now() - startedAt,
          createdAt: Date.now(),
        });
      }
    }

    if (shouldVerify && input.taskId && this.deps.triggerVerification) {
      try {
        await Promise.resolve(this.deps.triggerVerification(input.taskId));
      } catch (err) {
        this.persistAndEmit({
          id: randomUUID(),
          projectId,
          missionId,
          taskId: input.taskId,
          sessionId: input.sessionId,
          agentName: input.agentName,
          eventType: 'Stop',
          toolName: null,
          targetPath: null,
          command: null,
          summary: redactText(`Auto-verification trigger failed: ${err instanceof Error ? err.message : String(err)}`, literals),
          decision: 'allow',
          approvalId: null,
          payloadJson: null,
          durationMs: null,
          createdAt: Date.now(),
        });
      }
    }

    const finalReason =
      finalDecision !== decision
        ? finalDecision === 'allow'
          ? `Approved by human (${reason})`
          : `Denied by human (${reason})`
        : reason;

    return {
      decision: finalDecision,
      reason: finalReason,
      event: primaryEvent,
      approvalId,
      matchedRuleKeys,
      ...(overlappingTaskIds.length ? { overlappingTaskIds } : {}),
    };
  }
}
