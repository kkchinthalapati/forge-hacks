export {
  buildClaudeHookSettings,
  formatClaudeHookDecision,
  normalizeHookPayload,
  type ClaudeHookSettingsBundle,
} from './claudeAdapter.ts';
export {
  HookEngine,
  type HookApprovalInput,
  type HookEngineDeps,
  type HookOverlapNotice,
} from './hookEngine.ts';
export {
  DANGEROUS_COMMAND_PATTERNS,
  DEFAULT_HOOK_POLICY_TEMPLATES,
  evaluateSinglePolicy,
  formatPolicyDefaults,
  matchDangerousCommand,
  strongerDecision,
  type ActiveSiblingTask,
  type HookPolicyTemplate,
  type HookTaskContext,
  type NormalizedHookInput,
  type PolicyEvaluationMatch,
} from './hookPolicies.ts';
