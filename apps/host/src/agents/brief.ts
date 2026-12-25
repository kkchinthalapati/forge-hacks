import type { AgentMessage, ContextEntry, Mission, Project, Task, VerificationReport } from '@forge/protocol';

export interface PrerequisiteSummary {
  taskId: string;
  title: string;
  status?: Task['status'];
  mergedCommit: string | null;
  summary?: string | null;
}

export interface PreviewFeedbackEntry {
  note: string;
  route?: string | null;
  selector?: string | null;
  contentDigest?: string | null;
  previewUrl?: string | null;
  createdAt?: number;
}

export interface BriefInput {
  project: Project;
  mission: Mission | null;
  task: Task;
  allTasks: Task[];
  context: ContextEntry[];
  messages: AgentMessage[];
  lastVerification: VerificationReport | null;
  /** Optional session ID so concurrent sessions sharing a worktree never collide on brief.md. */
  sessionId?: string;
  /** Optional FORGE hook endpoint base URL (e.g. http://127.0.0.1:4242/api/hooks). */
  hookUrl?: string;
  /** Optional explicit prerequisite commits/summaries from parent tasks. */
  prerequisiteCommits?: PrerequisiteSummary[];
  /** Optional recovery context markdown when relaunching after a stopped/interrupted session. */
  recoveryContextMarkdown?: string | null;
  /** Optional preview feedback entries tied to task revision context for repair runs. */
  previewFeedback?: PreviewFeedbackEntry[];
}

/** Returns the collision-safe per-session brief filename inside `.forge/agents/`. */
export function sessionBriefFileName(sessionId: string): string {
  const short = sessionId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8) || 'session';
  return `${short}.md`;
}

export function buildAgentBrief(input: BriefInput): string {
  const {
    project,
    mission,
    task,
    allTasks,
    context,
    messages,
    lastVerification,
    sessionId,
    hookUrl,
    prerequisiteCommits,
    recoveryContextMarkdown,
    previewFeedback,
  } = input;
  const briefFile = sessionId ? `.forge/agents/${sessionBriefFileName(sessionId)}` : '.forge/agents/<sessionId8>.md';
  const lines: string[] = [
    `# FORGE Agent Brief — ${task.title}`,
    '',
    `You are operating inside a Git worktree managed by FORGE.`,
    `Do NOT merge, push, reset, delete branches, or edit files outside your owned scope.`,
    `When finished, run \`forge done "<summary>"\`. If blocked, run \`forge blocked "<reason>"\`.`,
    '',
    `## Isolation & Policy Notice`,
    `- Git worktrees isolate **branches and working copies**, NOT OS processes, network access, or arbitrary filesystem reads/writes.`,
    `- FORGE hooks intercept only tool calls reported through the hook API by participating providers; direct shell/process actions may bypass hooks unless enforced externally.`,
    '',
    `## Session & Coordination Commands`,
    `- Brief file (per-session, collision-safe): \`${briefFile}\``,
    `- Check hooks / request approval: \`forge hook <PreToolUse|PostToolUse|Stop> [--tool X] [--path X] [--cmd X] [--summary X] [--wait-ms N]\``,
    `- Hand off task ("pass the baton"): \`forge handoff --to <name> [--kind human|agent] --summary "<text>" [--decisions "<d1>; <d2>"]\``,
    `- Coordinate with @mentions: \`forge send <to> "@name <message>"\` (e.g., \`all\`, \`human\`, agent name, or task ID)`,
    `- Live HTTP hooks (Claude Code compatible): set \`FORGE_HOOK_URL\`${hookUrl ? ` (\`${hookUrl}\`)` : ''} and send \`x-forge-agent-token: $FORGE_AGENT_TOKEN\` to \`POST /api/hooks/:eventType\``,
    '',
    `## Project`,
    `- Name: ${project.name}`,
    `- Base branch: ${project.defaultBranch}`,
    `- Worktree branch: ${task.branchName ?? '(main)'}`,
    `- Owned paths (strict scope): ${task.ownedPaths.length ? task.ownedPaths.join(', ') : '(unrestricted — stay strictly minimal)'}`,
    '',
  ];

  if (mission) {
    lines.push(`## Mission: ${mission.title}`, mission.objective, '');
  }

  lines.push(
    `## Your Task (${task.id.slice(0, 8)}) — Attempt ${task.attempts}/${task.maxAttempts}`,
    task.description || task.title,
    '',
  );

  // Prerequisite merged commits & parent summaries
  const taskById = new Map(allTasks.map((t) => [t.id, t]));
  const prereqs: PrerequisiteSummary[] = [];
  const seenPrereq = new Set<string>();
  for (const p of prerequisiteCommits ?? []) {
    if (seenPrereq.has(p.taskId)) continue;
    seenPrereq.add(p.taskId);
    prereqs.push(p);
  }
  for (const depId of task.dependsOn) {
    if (seenPrereq.has(depId)) continue;
    const parent = taskById.get(depId);
    if (parent) {
      seenPrereq.add(depId);
      prereqs.push({
        taskId: parent.id,
        title: parent.title,
        status: parent.status,
        mergedCommit: parent.mergedCommit,
        summary: parent.summary,
      });
    }
  }
  if (prereqs.length || task.prerequisiteCommit) {
    lines.push(`### Prerequisite Parent Commits & Summaries`);
    if (task.prerequisiteCommit && !prereqs.some((p) => p.mergedCommit === task.prerequisiteCommit)) {
      lines.push(`- Recorded prerequisite commit: \`${task.prerequisiteCommit}\``);
    }
    for (const p of prereqs) {
      const commitLabel = p.mergedCommit ? `commit \`${p.mergedCommit}\`` : 'no mergedCommit recorded yet';
      const statusLabel = p.status ? ` [${p.status}]` : '';
      lines.push(`- ${p.title}${statusLabel} (${p.taskId.slice(0, 8)}) — ${commitLabel}${p.summary ? `: ${p.summary}` : ''}`);
    }
    lines.push('');
  }

  if (task.acceptanceCriteria.length) {
    lines.push(`### Acceptance Criteria`);
    for (const c of task.acceptanceCriteria) {
      lines.push(`- ${c.text}${c.command ? `  (verify: \`${c.command}\`)` : ''}${c.expectFile ? `  (file: \`${c.expectFile}\`)` : ''}`);
    }
    lines.push('');
  }

  if (recoveryContextMarkdown && recoveryContextMarkdown.trim()) {
    lines.push(recoveryContextMarkdown.trim(), '');
  }

  if (previewFeedback && previewFeedback.length) {
    lines.push(`## Preview feedback to address`);
    for (const fb of previewFeedback.slice(-10)) {
      const meta: string[] = [];
      if (fb.route) meta.push(`route: \`${fb.route}\``);
      if (fb.selector) meta.push(`selector: \`${fb.selector}\``);
      if (fb.previewUrl) meta.push(`url: ${fb.previewUrl}`);
      if (fb.contentDigest) meta.push(`digest: \`${fb.contentDigest.slice(0, 12)}\``);
      if (fb.createdAt) meta.push(`at: ${new Date(fb.createdAt).toISOString()}`);
      lines.push(`- ${fb.note.trim()}${meta.length ? ` (${meta.join(' · ')})` : ''}`);
    }
    lines.push('');
  }

  if (lastVerification && (lastVerification.overallStatus === 'failed' || lastVerification.overallStatus === 'incomplete')) {
    const heading = lastVerification.overallStatus === 'failed'
      ? `## REPAIR REQUIRED — Previous Verification Failed (Attempt ${lastVerification.attempt})`
      : `## ATTENTION — Previous Verification Incomplete (Attempt ${lastVerification.attempt})`;
    lines.push(heading);
    for (const ch of lastVerification.checks.filter((c) => c.status === 'failed' || c.status === 'incomplete' || c.status === 'warning')) {
      lines.push(`- [${ch.status.toUpperCase()}] ${ch.name}: ${ch.summary}`);
      if (ch.output.trim()) {
        lines.push('```', ch.output.slice(0, 800), '```');
      }
    }
    lines.push('');
  }

  const others = allTasks.filter((t) => t.id !== task.id);
  if (others.length) {
    lines.push(`## Other Tasks in Mission (Do NOT overlap their paths)`);
    for (const o of others) {
      lines.push(`- [${o.status}] ${o.title} — scope: ${o.ownedPaths.join(', ') || 'none'}`);
    }
    lines.push('');
  }

  const relevantContext = context.filter((c) => c.includeInBrief).slice(0, 12);
  if (relevantContext.length) {
    lines.push(`## Project Context & Decisions`);
    for (const c of relevantContext) {
      lines.push(`### [${c.kind}] ${c.title}`, c.body, '');
    }
  }

  if (messages.length) {
    lines.push(`## Recent Messages`);
    for (const m of messages.slice(-10)) {
      lines.push(`- [${m.kind}] ${m.fromName}: ${m.body}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function buildOneLinePrompt(task: Task, briefPath: string, repair: boolean): string {
  const prefix = repair
    ? `REPAIR ATTEMPT ${task.attempts}: Previous verification failed. `
    : '';
  const cleanTitle = task.title.replace(/[\r\n]+/g, ' ').trim();
  return `${prefix}Read ${briefPath} and complete task "${cleanTitle}" strictly within ${task.ownedPaths.join(', ') || 'the assigned scope'}. Run forge done "<summary>" when ready.`;
}
