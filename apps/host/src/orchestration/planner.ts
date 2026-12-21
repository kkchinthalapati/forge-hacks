import { randomUUID } from 'node:crypto';
import type { AcceptanceCriterion, Mission, ProviderInfo, Task, TaskPriority } from '@forge/protocol';

interface ProposedDraft {
  key: string;
  title: string;
  description: string;
  priority: TaskPriority;
  ownedPaths: string[];
  dependsOnKeys: string[];
  criteria: Array<{ text: string; expectFile?: string | null; command?: string | null }>;
}

/**
 * Picks the best available provider. Defaults to the first installed real CLI
 * only if explicitly desired; falls back cleanly to simulator so clean clones
 * always execute end-to-end without requiring paid logins.
 */
function pickProvider(providers: ProviderInfo[], preferredSimulator = true): string {
  if (preferredSimulator && providers.some((p) => p.id === 'simulator' && p.installed)) {
    return 'simulator';
  }
  const real = providers.find((p) => p.kind === 'cli' && p.installed);
  return real?.id ?? providers.find((p) => p.installed)?.id ?? 'simulator';
}

/**
 * Deterministic local task planner. Decomposes a software objective into a
 * dependency-aware DAG with disjoint file ownership scopes so parallel agents
 * can work in isolated Git worktrees without trampling each other.
 */
export function proposeTaskPlan(
  mission: Mission,
  providers: ProviderInfo[],
  preferSimulator = true,
): Task[] {
  const now = Date.now();
  const providerId = pickProvider(providers, preferSimulator);
  const text = `${mission.title} ${mission.objective}`.toLowerCase();

  let drafts: ProposedDraft[];

  if (text.includes('rate') || text.includes('auth') || text.includes('security') || text.includes('guard')) {
    drafts = [
      {
        key: 'guard',
        title: 'Implement rate limit & header guard',
        description: `Implement strict boundary validation and bearer token header sanitization for: ${mission.objective}. Keep changes inside src/guard.js.`,
        priority: 'high',
        ownedPaths: ['src/guard.js'],
        dependsOnKeys: [],
        criteria: [
          { text: 'src/guard.js exists and exports boundary validation', expectFile: 'src/guard.js' },
          { text: 'Rate limit enforces strict count < limit bound' },
        ],
      },
      {
        key: 'docs',
        title: 'Document security contract & boundaries',
        description: `Author concise contract documentation explaining rate limiting invariants, error responses, and token header rules for: ${mission.title}.`,
        priority: 'normal',
        ownedPaths: ['docs/contract.md'],
        dependsOnKeys: [],
        criteria: [
          { text: 'docs/contract.md documents invariants', expectFile: 'docs/contract.md' },
        ],
      },
      {
        key: 'tests',
        title: 'Add regression tests for guard boundaries',
        description: `Write automated Node test assertions covering rate limit boundaries and malformed header handling. Depends on the guard implementation.`,
        priority: 'high',
        ownedPaths: ['test/guard.test.js'],
        dependsOnKeys: ['guard'],
        criteria: [
          { text: 'test/guard.test.js exists', expectFile: 'test/guard.test.js' },
        ],
      },
    ];
  } else {
    // General objective decomposition: two parallel workstreams + verification/integration task
    const words = mission.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'feature';
    drafts = [
      {
        key: 'core',
        title: `Implement core module (${mission.title})`,
        description: `Deliver the primary implementation for "${mission.title}": ${mission.objective}`,
        priority: 'high',
        ownedPaths: [`src/${words}.js`],
        dependsOnKeys: [],
        criteria: [
          { text: `src/${words}.js created inside owned scope`, expectFile: `src/${words}.js` },
        ],
      },
      {
        key: 'docs',
        title: `Document design & usage (${mission.title})`,
        description: `Document architecture decisions, usage instructions, and edge cases for "${mission.title}". Runs in parallel with core implementation.`,
        priority: 'normal',
        ownedPaths: [`docs/${words}.md`],
        dependsOnKeys: [],
        criteria: [
          { text: `docs/${words}.md exists`, expectFile: `docs/${words}.md` },
        ],
      },
      {
        key: 'verify',
        title: `Add test coverage (${mission.title})`,
        description: `Add targeted verification and regression checks covering the acceptance criteria of "${mission.title}".`,
        priority: 'high',
        ownedPaths: [`test/${words}.test.js`],
        dependsOnKeys: ['core'],
        criteria: mission.acceptanceCriteria.length
          ? mission.acceptanceCriteria.slice(0, 3).map((c) => ({ text: c.text }))
          : [{ text: `test/${words}.test.js exists`, expectFile: `test/${words}.test.js` }],
      },
    ];
  }

  const idByKey = new Map<string, string>();
  for (const d of drafts) idByKey.set(d.key, randomUUID());

  return drafts.map((d): Task => {
    const id = idByKey.get(d.key)!;
    const acceptanceCriteria: AcceptanceCriterion[] = d.criteria.map((c) => ({
      id: randomUUID(),
      text: c.text,
      expectFile: c.expectFile ?? null,
      command: c.command ?? null,
      status: 'pending',
      evidence: null,
    }));
    return {
      id,
      missionId: mission.id,
      projectId: mission.projectId,
      title: d.title,
      description: d.description,
      status: 'pending-approval',
      priority: d.priority,
      providerId,
      dependsOn: d.dependsOnKeys.map((k) => idByKey.get(k)!).filter(Boolean),
      ownedPaths: d.ownedPaths,
      acceptanceCriteria,
      worktreeName: null,
      worktreePath: null,
      branchName: null,
      sessionId: null,
      attempts: 0,
      maxAttempts: 3,
      summary: null,
      error: null,
      latestVerificationId: null,
      mergedAt: null,
      mergedCommit: null,
      createdAt: now,
      updatedAt: now,
    };
  });
}
