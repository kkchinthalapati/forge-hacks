import type { HookDecision, HookEventType, HookPolicy, HookRecipeKey } from '@forge/protocol';
import { normalizeRelPath, parseRelative } from '../fs/pathGuard.ts';
import { pathMatchesScope, pathsOverlap } from '../git/gitService.ts';
import { detectSecrets } from '../runtime/redact.ts';

export interface ActiveSiblingTask {
  id: string;
  title: string;
  ownedPaths: string[];
  status?: string;
  assigneeName?: string | null;
}

export interface HookTaskContext {
  taskId: string;
  missionId: string | null;
  projectId: string | null;
  title?: string;
  ownedPaths: string[];
  worktreePath?: string | null;
  activeSiblingTasks: ActiveSiblingTask[];
}

export interface NormalizedHookInput {
  projectId: string | null;
  missionId: string | null;
  taskId: string | null;
  sessionId: string | null;
  agentName: string | null;
  eventType: HookEventType;
  toolName: string | null;
  targetPath: string | null;
  command: string | null;
  content: string | null;
  summary: string | null;
  payload: Record<string, unknown> | null;
  waitForApprovalMs?: number;
}

export interface PolicyEvaluationMatch {
  ruleKey: HookRecipeKey | string;
  decision: HookDecision;
  reason: string;
  overlappingTaskIds?: string[];
  secretFindings?: string[];
  triggerVerification?: boolean;
}

export interface HookPolicyTemplate {
  id: string;
  ruleKey: HookRecipeKey;
  name: string;
  description: string;
  enabled: boolean;
  eventType: HookEventType;
  action: HookDecision;
}

export const DEFAULT_HOOK_POLICY_TEMPLATES: readonly HookPolicyTemplate[] = [
  {
    id: 'policy-enforce-owned-paths',
    ruleKey: 'enforce-owned-paths',
    name: 'Block edits outside owned paths',
    description: 'Denies PreToolUse file modifications outside the task ownedPaths scope (segment-aware globs).',
    enabled: true,
    eventType: 'PreToolUse',
    action: 'deny',
  },
  {
    id: 'policy-approve-shell-commands',
    ruleKey: 'approve-shell-commands',
    name: 'Require approval for sensitive shell commands',
    description: 'Pauses destructive, network, privilege, git push, or package-install commands for human approval.',
    enabled: true,
    eventType: 'PreToolUse',
    action: 'ask',
  },
  {
    id: 'policy-block-leaked-secrets',
    ruleKey: 'block-leaked-secrets',
    name: 'Block leaked secrets',
    description: 'Scans PostToolUse output and content for credentials, redacts matches, and flags leaks.',
    enabled: true,
    eventType: 'PostToolUse',
    action: 'deny',
  },
  {
    id: 'policy-auto-verify-on-stop',
    ruleKey: 'auto-verify-on-stop',
    name: 'Auto-verify on Stop',
    description: 'Triggers independent verification automatically whenever an agent finishes and fires Stop.',
    enabled: true,
    eventType: 'Stop',
    action: 'allow',
  },
  {
    id: 'policy-warn-overlapping-edits',
    ruleKey: 'warn-overlapping-edits',
    name: 'Warn on overlapping edits',
    description: 'Detects PreToolUse edits overlapping another active task ownedPaths and pauses with overlap context.',
    enabled: true,
    eventType: 'PreToolUse',
    action: 'ask',
  },
];

export function formatPolicyDefaults(projectId: string | null = null): HookPolicy[] {
  const now = Date.now();
  return DEFAULT_HOOK_POLICY_TEMPLATES.map((tpl) => ({
    id: tpl.id,
    projectId,
    name: tpl.name,
    description: tpl.description,
    enabled: tpl.enabled,
    eventType: tpl.eventType,
    action: tpl.action,
    ruleKey: tpl.ruleKey,
    updatedAt: now,
  }));
}

export const DANGEROUS_COMMAND_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: 'recursive delete', re: /\b(?:rm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|--force\s+--recursive)|rmdir\s+\/s|rd\s+\/s|del\s+\/s|remove-item\b[^;\n]*-recurse)\b/i },
  { label: 'network command', re: /\b(?:curl|wget|invoke-webrequest|invoke-restmethod|nc|netcat|ncat)\b/i },
  { label: 'git push or destructive git', re: /\bgit\s+(?:push|reset\s+--hard|clean\s+-[a-zA-Z]*f|branch\s+-D|checkout\s+--\s+\.)\b/i },
  { label: 'package install', re: /\b(?:npm\s+(?:install|i|add|ci)\b|pnpm\s+(?:add|install)\b|yarn\s+(?:add|install)\b|bun\s+(?:add|install)\b|pip3?\s+install\b|cargo\s+install\b|brew\s+install\b|winget\s+install\b)/i },
  { label: 'privilege or permission change', re: /\b(?:sudo|chmod|chown|chgrp|icacls|takeown)\b/i },
  { label: 'destructive SQL statement', re: /\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i },
  { label: 'piped shell execution', re: /\|\s*(?:sh|bash|zsh|dash|pwsh|powershell|cmd)\b/i },
  { label: 'sensitive file access', re: /(?:^|[\s"'/\\])(?:\.env(?:\.[a-z0-9_-]+)?|id_rsa|id_ed25519|owner\.token|\/etc\/passwd|\/etc\/shadow)(?:$|[\s"'])/i },
];

export function matchDangerousCommand(command: string): string[] {
  if (!command) return [];
  const matches: string[] = [];
  for (const pat of DANGEROUS_COMMAND_PATTERNS) {
    if (pat.re.test(command)) matches.push(pat.label);
  }
  return matches;
}

function normalizeTargetPath(rawTarget: string, worktreePath?: string | null): { rel: string | null; invalidReason: string | null } {
  const trimmed = rawTarget.trim();
  if (!trimmed) return { rel: null, invalidReason: null };
  let candidate = trimmed;

  if (worktreePath && (/^[\\/]/.test(candidate) || /^[a-zA-Z]:/.test(candidate))) {
    const wt = worktreePath.replace(/\\/g, '/').replace(/\/+$/, '');
    const normCand = candidate.replace(/\\/g, '/');
    const wtCmp = process.platform === 'win32' ? wt.toLowerCase() : wt;
    const candCmp = process.platform === 'win32' ? normCand.toLowerCase() : normCand;
    if (candCmp === wtCmp) return { rel: '', invalidReason: null };
    if (candCmp.startsWith(wtCmp + '/')) {
      candidate = normCand.slice(wt.length + 1);
    } else {
      return { rel: null, invalidReason: `Absolute path is outside task worktree: ${trimmed}` };
    }
  }

  try {
    const segments = parseRelative(candidate);
    return { rel: normalizeRelPath(segments.join('/')), invalidReason: null };
  } catch (err) {
    return { rel: null, invalidReason: err instanceof Error ? err.message : 'Invalid target path' };
  }
}

function collectSecretText(input: NormalizedHookInput): string {
  const parts: string[] = [];
  if (input.command) parts.push(input.command);
  if (input.content) parts.push(input.content);
  if (input.summary) parts.push(input.summary);
  if (input.payload) {
    try {
      parts.push(JSON.stringify(input.payload));
    } catch {
      // Ignore unserializable payloads
    }
  }
  return parts.join('\n');
}

export function evaluateSinglePolicy(
  policy: HookPolicy,
  input: NormalizedHookInput,
  taskContext: HookTaskContext | null,
): PolicyEvaluationMatch | null {
  if (!policy.enabled || policy.eventType !== input.eventType) return null;

  switch (policy.ruleKey) {
    case 'enforce-owned-paths': {
      if (!input.targetPath) return null;
      const { rel, invalidReason } = normalizeTargetPath(input.targetPath, taskContext?.worktreePath);
      if (invalidReason) {
        return {
          ruleKey: policy.ruleKey,
          decision: policy.action,
          reason: `Blocked unsafe path "${input.targetPath}": ${invalidReason}.`,
        };
      }
      if (!rel || !taskContext?.ownedPaths.length) return null;
      if (!pathMatchesScope(rel, taskContext.ownedPaths)) {
        return {
          ruleKey: policy.ruleKey,
          decision: policy.action,
          reason: `Path "${rel}" is outside owned scope (${taskContext.ownedPaths.join(', ')}).`,
        };
      }
      return null;
    }

    case 'approve-shell-commands': {
      if (!input.command) return null;
      const matched = matchDangerousCommand(input.command);
      if (!matched.length) return null;
      return {
        ruleKey: policy.ruleKey,
        decision: policy.action,
        reason: `Command requires human approval (${matched.join(', ')}).`,
      };
    }

    case 'warn-overlapping-edits': {
      if (!input.targetPath || !taskContext?.activeSiblingTasks.length) return null;
      const { rel } = normalizeTargetPath(input.targetPath, taskContext.worktreePath);
      if (!rel) return null;
      const isGlob = rel.includes('*') || rel.includes('?');
      const overlapping = taskContext.activeSiblingTasks.filter((sibling) => {
        if (sibling.id === taskContext.taskId || !sibling.ownedPaths.length) return false;
        if (isGlob) {
          return sibling.ownedPaths.some((p) => pathsOverlap(rel, p));
        }
        return pathMatchesScope(rel, sibling.ownedPaths);
      });
      if (!overlapping.length) return null;
      const names = overlapping.map((s) => `${s.title} (${s.id.slice(0, 8)})`).join(', ');
      return {
        ruleKey: policy.ruleKey,
        decision: policy.action,
        reason: `Path "${rel}" overlaps active task(s): ${names}.`,
        overlappingTaskIds: overlapping.map((s) => s.id),
      };
    }

    case 'block-leaked-secrets': {
      const findings = detectSecrets(collectSecretText(input));
      if (!findings.length) return null;
      return {
        ruleKey: policy.ruleKey,
        decision: policy.action,
        reason: `Potential secret detected (${findings.join(', ')}). Content was redacted.`,
        secretFindings: findings,
      };
    }

    case 'auto-verify-on-stop': {
      return {
        ruleKey: policy.ruleKey,
        decision: policy.action,
        reason: 'Agent stopped; triggering independent verification.',
        triggerVerification: true,
      };
    }

    default:
      return null;
  }
}

const DECISION_RANK: Record<HookDecision, number> = {
  allow: 0,
  ask: 1,
  deny: 2,
};

export function strongerDecision(a: HookDecision, b: HookDecision): HookDecision {
  return DECISION_RANK[b] > DECISION_RANK[a] ? b : a;
}
