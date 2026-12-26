import { randomUUID } from 'node:crypto';
import type { AcceptanceCriterion, Mission, ProviderInfo, RepoProfile, Task, TaskPriority } from '@forge/protocol';
import { inspectRepository } from './repoInspector.ts';

interface ProposedDraft {
  key: string;
  title: string;
  description: string;
  priority: TaskPriority;
  ownedPaths: string[];
  dependsOnKeys: string[];
  criteria: Array<{ text: string; expectFile?: string | null; command?: string | null }>;
}

export interface PlanMissionOptions {
  /**
   * Explicit opt-in to select the built-in Local Simulator.
   * Defaults to false so production planning never silently uses the simulator.
   */
  preferSimulator?: boolean;
  /** Optional explicit provider ID requested by the user/caller. */
  preferredProviderId?: string;
  /** Pre-inspected repository profile to ground task scopes and criteria. */
  repoProfile?: RepoProfile;
  /** Repository root path used to run inspectRepository when repoProfile is omitted. */
  rootPath?: string;
}

export interface ProviderSelection {
  providerId: string;
  isSimulator: boolean;
  warning: string | null;
}

export interface PlanMissionResult {
  tasks: Task[];
  repoProfile: RepoProfile | null;
  providerSelection: ProviderSelection;
  warnings: string[];
}

/**
 * Selects a provider honestly:
 * 1. Explicit `preferredProviderId` if installed (with warning if simulator).
 * 2. Explicit `preferSimulator: true` opt-in (with warning that simulator is selected).
 * 3. First installed non-simulator CLI provider.
 * 4. Otherwise `'unassigned'` with an explicit warning — NEVER silently defaults to simulator.
 */
export function selectPlannerProvider(
  providers: readonly ProviderInfo[],
  options: { preferSimulator?: boolean; preferredProviderId?: string } = {},
): ProviderSelection {
  if (options.preferredProviderId) {
    const match = providers.find((p) => p.id === options.preferredProviderId && p.installed);
    if (match) {
      const isSim = match.kind === 'simulator' || match.isSimulator === true || match.id === 'simulator';
      return {
        providerId: match.id,
        isSimulator: isSim,
        warning: isSim
          ? 'Using Local Simulator (demo runner) because it was explicitly requested — does not execute a real AI model.'
          : null,
      };
    }
  }

  if (options.preferSimulator === true) {
    const sim = providers.find((p) => (p.id === 'simulator' || p.kind === 'simulator') && p.installed);
    if (sim) {
      return {
        providerId: sim.id,
        isSimulator: true,
        warning: 'Using Local Simulator (demo runner) because simulator opt-in is enabled — does not execute a real AI model.',
      };
    }
  }

  const realCli = providers.find((p) => (p.kind === 'cli' || p.kind === 'api') && p.installed);
  if (realCli) {
    return {
      providerId: realCli.id,
      isSimulator: false,
      warning: null,
    };
  }

  return {
    providerId: 'unassigned',
    isSimulator: false,
    warning: 'No non-simulator CLI provider is installed. Assign an installed CLI provider or explicitly opt into the Local Simulator before launching tasks.',
  };
}

function tokenizeObjective(text: string): string[] {
  const stop = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'when', 'make',
    'add', 'update', 'implement', 'create', 'build', 'fix', 'use', 'using', 'support', 'new',
  ]);
  return [...new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3 && !stop.has(t)),
  )];
}

function defaultExtForProfile(profile: RepoProfile | null): string {
  if (!profile) return '.ts';
  if (profile.ecosystems.includes('python')) return '.py';
  if (profile.ecosystems.includes('rust')) return '.rs';
  if (profile.ecosystems.includes('go')) return '.go';
  if (profile.ecosystems.includes('java-gradle')) return '.java';
  if (profile.ecosystems.includes('node-ts')) return '.ts';
  if (profile.ecosystems.includes('node-js')) return '.js';
  return '.md';
}

function matchCandidatePaths(profile: RepoProfile, tokens: string[], predicate?: (p: string) => boolean): string[] {
  const scored: Array<{ path: string; score: number }> = [];
  for (const p of profile.candidatePaths) {
    if (predicate && !predicate(p)) continue;
    const lower = p.toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (lower.includes(tok)) score += 1;
    }
    if (score > 0) scored.push({ path: p, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .map((x) => x.path);
}

function isTestPath(rel: string, testDirs: readonly string[]): boolean {
  const lower = rel.toLowerCase();
  if (testDirs.some((d) => rel === d || rel.startsWith(`${d}/`))) return true;
  return (
    /(^|\/)(test|tests|__tests__|spec|specs)\//.test(lower) ||
    /\.(test|spec)\.[^.]+$/.test(lower) ||
    /(^|\/)test_[^/]+\.py$/.test(lower) ||
    /_test\.go$/.test(lower)
  );
}

function isDocPath(rel: string): boolean {
  const lower = rel.toLowerCase();
  return lower.endsWith('.md') || lower.startsWith('docs/');
}

function isEntryOrConfigPath(rel: string): boolean {
  return ['package.json', 'tsconfig.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle'].includes(rel);
}

/**
 * Slugifies text for filenames without cutting mid-word when exceeding maxLen.
 * Example: ("Add safe input validation", 24) -> "add-safe-input" (not "add-safe-input-validatio").
 */
export function slugifyAtWordBoundary(value: string, maxLen = 28): string {
  const full = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!full) return 'change';
  if (full.length <= maxLen) return full;
  // Exact boundary right after maxLen
  if (full[maxLen] === '-') return full.slice(0, maxLen).replace(/-+$/g, '') || 'change';
  const sliced = full.slice(0, maxLen);
  const lastDash = sliced.lastIndexOf('-');
  if (lastDash > 0) return sliced.slice(0, lastDash);
  return sliced;
}

function buildGroundedDrafts(mission: Mission, profile: RepoProfile | null): { drafts: ProposedDraft[]; warnings: string[] } {
  const warnings: string[] = [];
  const tokens = tokenizeObjective(`${mission.title} ${mission.objective}`);
  const slug = slugifyAtWordBoundary(mission.title, 28);
  const ext = defaultExtForProfile(profile);

  const hasRepoFiles = Boolean(profile && profile.fileCount > 0);
  if (!hasRepoFiles) {
    warnings.push(
      profile
        ? 'Repository appears empty or minimal; planner emitted generic root-level draft scopes. Confirm paths before approving.'
        : 'No repository profile provided; planner emitted generic draft scopes. Inspect the repository or edit ownedPaths before approving.',
    );
    const docsPath = `docs/${slug}.md`;
    const drafts: ProposedDraft[] = [
      {
        key: 'core',
        title: `Implement changes (${mission.title})`,
        description: `[Generic scope — empty/minimal repo] Deliver the primary implementation for "${mission.title}": ${mission.objective}. Confirm target files before launching.`,
        priority: 'high',
        ownedPaths: profile?.sourceDirs[0] ? [profile.sourceDirs[0]] : ['.'],
        dependsOnKeys: [],
        criteria: mission.acceptanceCriteria.length
          ? mission.acceptanceCriteria.slice(0, 3).map((c) => ({ text: c.text }))
          : [{ text: `Implementation for "${mission.title}" passes human review` }],
      },
      {
        key: 'docs',
        title: `Document design & usage (${mission.title})`,
        description: `[Generic scope — empty/minimal repo] Document approach, usage, and assumptions for "${mission.title}" in ${docsPath}.`,
        priority: 'normal',
        ownedPaths: [docsPath],
        dependsOnKeys: ['core'],
        criteria: [{ text: `${docsPath} documents the implemented behavior`, expectFile: docsPath }],
      },
    ];
    return { drafts, warnings };
  }

  const repo = profile!;
  const matchingSource = matchCandidatePaths(
    repo,
    tokens,
    (p) => !isTestPath(p, repo.testDirs) && !isDocPath(p) && !isEntryOrConfigPath(p),
  );
  const matchingTests = matchCandidatePaths(repo, tokens, (p) => isTestPath(p, repo.testDirs));
  const matchingDocs = matchCandidatePaths(repo, tokens, isDocPath);

  const fallbackSourceDir = repo.sourceDirs[0] ?? repo.topLevelDirs.find((d) => !repo.testDirs.includes(d) && d !== 'docs') ?? null;
  const fallbackTestDir = repo.testDirs[0] ?? null;

  let implScope: string[];
  if (matchingSource.length) {
    implScope = matchingSource.slice(0, 2);
  } else if (fallbackSourceDir) {
    implScope = [fallbackSourceDir];
  } else {
    const firstNonDoc = repo.candidatePaths.find((p) => !isTestPath(p, repo.testDirs) && !isDocPath(p));
    implScope = firstNonDoc ? [firstNonDoc] : ['.'];
    if (implScope[0] === '.') {
      warnings.push('Could not identify a dedicated source directory; review implementation ownedPaths before approval.');
    }
  }

  const implSet = new Set(implScope);
  const docTarget =
    matchingDocs.find((p) => !implSet.has(p)) ??
    (repo.topLevelDirs.includes('docs') ? `docs/${slug}.md` : repo.candidatePaths.find((p) => p.toLowerCase() === 'readme.md' && !implSet.has(p)) ?? `docs/${slug}.md`);

  const testTarget =
    matchingTests.find((p) => !implSet.has(p) && p !== docTarget) ??
    (fallbackTestDir
      ? [fallbackTestDir]
      : repo.candidatePaths.find((p) => isTestPath(p, repo.testDirs) && !implSet.has(p)));

  const testScope = Array.isArray(testTarget)
    ? testTarget
    : testTarget
      ? [testTarget]
      : [ext === '.py' ? `tests/test_${slug.replace(/-/g, '_')}.py` : `${slug}.test${ext}`];

  const verifyCmds = repo.detectedCommands;
  const verifyCriteria: Array<{ text: string; expectFile?: string | null; command?: string | null }> = [];
  if (verifyCmds.testCmd) {
    verifyCriteria.push({ text: `Detected test command passes (${verifyCmds.testCmd})`, command: verifyCmds.testCmd });
  }
  if (verifyCmds.typecheckCmd) {
    verifyCriteria.push({ text: `Detected typecheck command passes (${verifyCmds.typecheckCmd})`, command: verifyCmds.typecheckCmd });
  }
  if (verifyCmds.buildCmd) {
    verifyCriteria.push({ text: `Detected build command passes (${verifyCmds.buildCmd})`, command: verifyCmds.buildCmd });
  }
  if (!verifyCriteria.length) {
    warnings.push('No automated test/typecheck/build commands detected in repository manifests. Verification will require manual sign-off or configured commands.');
    verifyCriteria.push(
      ...(mission.acceptanceCriteria.length
        ? mission.acceptanceCriteria.slice(0, 3).map((c) => ({ text: c.text }))
        : [{ text: `Changes for "${mission.title}" verified by manual review` }]),
    );
  }

  const implCriteria: Array<{ text: string; expectFile?: string | null; command?: string | null }> = mission.acceptanceCriteria.length
    ? mission.acceptanceCriteria.slice(0, 3).map((c) => ({ text: c.text }))
    : [{ text: `Changes remain scoped to ${implScope.join(', ')}` }];
  if (implScope.length === 1 && repo.candidatePaths.includes(implScope[0]!)) {
    implCriteria.unshift({ text: `${implScope[0]} updated for "${mission.title}"`, expectFile: implScope[0]! });
  }

  const drafts: ProposedDraft[] = [
    {
      key: 'core',
      title: `Implement changes (${mission.title})`,
      description: `Primary implementation grounded in detected repository layout (${repo.ecosystems.join(', ')}) for "${mission.title}": ${mission.objective}. Keep changes inside ${implScope.join(', ')}.`,
      priority: 'high',
      ownedPaths: implScope,
      dependsOnKeys: [],
      criteria: implCriteria,
    },
    {
      key: 'docs',
      title: `Update documentation (${mission.title})`,
      description: `Document design decisions, behavior changes, and edge cases for "${mission.title}" in ${docTarget}. Runs in parallel when disjoint from implementation scope.`,
      priority: 'normal',
      ownedPaths: [docTarget],
      dependsOnKeys: implScope.some((p) => p === '.' || p === docTarget || docTarget.startsWith(`${p}/`) || p.startsWith(`${docTarget}/`))
        ? ['core']
        : [],
      criteria: [{ text: `${docTarget} reflects the changes for "${mission.title}"`, expectFile: docTarget }],
    },
    {
      key: 'verify',
      title: `Verify & add regression checks (${mission.title})`,
      description: `Add or update targeted tests in ${testScope.join(', ')} and run repository verification checks after the implementation merges into the default branch.`,
      priority: 'high',
      ownedPaths: testScope,
      dependsOnKeys: ['core'],
      criteria: verifyCriteria,
    },
  ];

  return { drafts, warnings };
}

/**
 * Repository-aware deterministic mission planner returning tasks plus the
 * inspection profile, provider selection decision, and explicit warnings.
 */
export function planMission(
  mission: Mission,
  providers: readonly ProviderInfo[],
  options: PlanMissionOptions = {},
): PlanMissionResult {
  const now = Date.now();
  const repoProfile = options.repoProfile ?? (options.rootPath ? inspectRepository(options.rootPath) : null);
  const providerSelection = selectPlannerProvider(providers, options);
  const { drafts, warnings: draftWarnings } = buildGroundedDrafts(mission, repoProfile);

  const warnings: string[] = [...draftWarnings];
  if (providerSelection.warning) warnings.push(providerSelection.warning);

  const idByKey = new Map<string, string>();
  for (const d of drafts) idByKey.set(d.key, randomUUID());

  const tasks = drafts.map((d): Task => {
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
      providerId: providerSelection.providerId,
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

  return { tasks, repoProfile, providerSelection, warnings };
}

/**
 * Backwards-compatible wrapper around `planMission`.
 * Defaults `preferSimulator` to `false` so simulator is strictly opt-in.
 */
export function proposeTaskPlan(
  mission: Mission,
  providers: ProviderInfo[],
  preferSimulatorOrOptions: boolean | PlanMissionOptions = false,
): Task[] {
  const options: PlanMissionOptions =
    typeof preferSimulatorOrOptions === 'boolean'
      ? { preferSimulator: preferSimulatorOrOptions }
      : preferSimulatorOrOptions;
  return planMission(mission, providers, options).tasks;
}
