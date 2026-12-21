import type { AgentMessage, ContextEntry, Mission, Project, Task, VerificationReport } from '@forge/protocol';

export interface BriefInput {
  project: Project;
  mission: Mission | null;
  task: Task;
  allTasks: Task[];
  context: ContextEntry[];
  messages: AgentMessage[];
  lastVerification: VerificationReport | null;
}

export function buildAgentBrief(input: BriefInput): string {
  const { project, mission, task, allTasks, context, messages, lastVerification } = input;
  const lines: string[] = [
    `# FORGE Agent Brief — ${task.title}`,
    '',
    `You are operating inside an isolated Git worktree managed by FORGE.`,
    `Do NOT merge, push, reset, delete branches, or edit files outside your owned scope.`,
    `When finished, run \`forge done "<summary>"\`. If blocked, run \`forge blocked "<reason>"\`.`,
    '',
    `## Project`,
    `- Name: ${project.name}`,
    `- Base branch: ${project.defaultBranch}`,
    `- Worktree branch: ${task.branchName ?? '(main)'}`,
    `- Owned paths (strict scope): ${task.ownedPaths.length ? task.ownedPaths.join(', ') : '(unrestricted)'}`,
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

  if (task.acceptanceCriteria.length) {
    lines.push(`### Acceptance Criteria`);
    for (const c of task.acceptanceCriteria) {
      lines.push(`- ${c.text}${c.command ? `  (verify: \`${c.command}\`)` : ''}${c.expectFile ? `  (file: \`${c.expectFile}\`)` : ''}`);
    }
    lines.push('');
  }

  if (lastVerification && lastVerification.overallStatus === 'failed') {
    lines.push(`## REPAIR REQUIRED — Previous Verification Failed (Attempt ${lastVerification.attempt})`);
    for (const ch of lastVerification.checks.filter((c) => c.status === 'failed' || c.status === 'warning')) {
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
