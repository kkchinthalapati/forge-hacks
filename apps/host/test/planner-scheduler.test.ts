import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSession, Mission, Project, ProviderInfo, Task } from '@forge/protocol';
import { inspectRepository, isIgnoredRepoPath } from '../src/orchestration/repoInspector.ts';
import { planMission, proposeTaskPlan, selectPlannerProvider } from '../src/orchestration/planner.ts';
import { buildPlanPreview } from '../src/orchestration/planPreview.ts';
import {
  checkDependencies,
  findBlockedByUnmergedParents,
  getReadyTasks,
  orderTasksIntoWaves,
} from '../src/orchestration/scheduler.ts';
import {
  detectConflicts,
  isLiveConflict,
  isPredictedOverlap,
  partitionConflicts,
} from '../src/orchestration/conflictDetector.ts';
import { discoverProviders } from '../src/runtime/providers.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { buildAgentBrief } from '../src/agents/brief.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRel(root: string, rel: string, content: string | Buffer): void {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function makeMission(overrides: Partial<Mission> = {}): Mission {
  const now = Date.now();
  return {
    id: 'm1',
    projectId: 'p1',
    title: 'Improve billing retry guard',
    objective: 'Harden billing retry handling and header validation',
    acceptanceCriteria: [{ id: 'c1', text: 'Retries stop after max attempts', status: 'pending', evidence: null }],
    status: 'planning',
    plannerSource: 'local-heuristic',
    maxConcurrent: 2,
    approvedBy: null,
    approvedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id,
    missionId: 'm1',
    projectId: 'p1',
    title: `Task ${id}`,
    description: `Description for ${id}`,
    status: 'pending-approval',
    priority: 'normal',
    providerId: 'claude',
    dependsOn: [],
    ownedPaths: [`src/${id}.ts`],
    acceptanceCriteria: [{ id: `ac-${id}`, text: `${id} works`, status: 'pending', evidence: null }],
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
    ...overrides,
  };
}

function simAndMissingCliProviders(): ProviderInfo[] {
  return [
    {
      id: 'simulator',
      name: 'Local Simulator (Demo)',
      command: 'node simulator.mjs',
      installed: true,
      resolvedPath: '/builtin/simulator.mjs',
      version: 'builtin',
      kind: 'simulator',
      isSimulator: true,
      readiness: 'simulator',
      readinessDetail: 'Local demo simulator',
      installHint: 'built-in',
      supportsBriefArg: true,
    },
    {
      id: 'claude',
      name: 'Claude Code',
      command: 'claude',
      installed: false,
      resolvedPath: null,
      version: null,
      kind: 'cli',
      isSimulator: false,
      readiness: 'missing',
      readinessDetail: 'missing',
      installHint: 'npm i -g @anthropic-ai/claude-code',
      supportsBriefArg: true,
    },
  ];
}

function simAndInstalledCliProviders(): ProviderInfo[] {
  return [
    simAndMissingCliProviders()[0]!,
    {
      ...simAndMissingCliProviders()[1]!,
      installed: true,
      resolvedPath: '/usr/local/bin/claude',
      version: '1.2.3',
      readiness: 'unknown',
      readinessDetail: 'Installed; authentication not verified.',
    },
  ];
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('repoInspector', () => {
  it('detects TypeScript/Node layout, scripts, and skips ignored dirs & binary blobs', () => {
    const root = makeTempDir('forge-repo-ts-');
    writeRel(root, 'package.json', JSON.stringify({
      name: 'sample-ts',
      scripts: { typecheck: 'tsc --noEmit', test: 'vitest run', build: 'vite build' },
      devDependencies: { typescript: '^5.0.0' },
    }));
    writeRel(root, 'tsconfig.json', '{}');
    writeRel(root, 'src/billing/retry.ts', 'export const retry = () => true;\n');
    writeRel(root, 'tests/billing.test.ts', 'export {};\n');
    writeRel(root, 'docs/billing.md', '# Billing\n');
    writeRel(root, 'src/logo.bin', Buffer.from([0, 1, 2, 3, 0, 255]));
    writeRel(root, 'node_modules/pkg/index.js', 'module.exports = {};\n');
    writeRel(root, '.desktop-build/bundle.js', 'console.log(1);\n');
    writeRel(root, 'dist/out.js', 'console.log(2);\n');
    writeRel(root, '.git/HEAD', 'ref: refs/heads/main\n');

    const profile = inspectRepository(root);

    expect(profile.ecosystems).toContain('node-ts');
    expect(profile.languages[0]).toBe('TypeScript');
    expect(profile.sourceDirs).toContain('src');
    expect(profile.testDirs).toContain('tests');
    expect(profile.topLevelDirs).not.toContain('node_modules');
    expect(profile.topLevelDirs).not.toContain('.desktop-build');
    expect(profile.topLevelDirs).not.toContain('dist');
    expect(profile.topLevelDirs).not.toContain('.git');
    expect(profile.candidatePaths).toContain('src/billing/retry.ts');
    expect(profile.candidatePaths).toContain('tests/billing.test.ts');
    expect(profile.candidatePaths).not.toContain('src/logo.bin');
    expect(profile.candidatePaths.some((p) => p.includes('node_modules'))).toBe(false);
    expect(profile.detectedCommands).toEqual({
      typecheckCmd: 'npm run typecheck',
      testCmd: 'npm test',
      buildCmd: 'npm run build',
      regressionCmd: null,
    });
    expect(isIgnoredRepoPath('.desktop-build/win/app.exe')).toBe(true);
    expect(isIgnoredRepoPath('src/billing/retry.ts')).toBe(false);
  });

  it('detects Python repo manifests and commands without inventing JS paths', () => {
    const root = makeTempDir('forge-repo-py-');
    writeRel(root, 'pyproject.toml', '[build-system]\nrequires = ["setuptools"]\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n[tool.mypy]\nstrict = true\n');
    writeRel(root, 'app/billing.py', 'def charge():\n    return True\n');
    writeRel(root, 'tests/test_billing.py', 'def test_charge():\n    assert True\n');
    writeRel(root, '.venv/lib/site.py', '# ignored\n');

    const profile = inspectRepository(root);

    expect(profile.ecosystems).toContain('python');
    expect(profile.languages).toContain('Python');
    expect(profile.sourceDirs).toContain('app');
    expect(profile.testDirs).toContain('tests');
    expect(profile.candidatePaths).toContain('app/billing.py');
    expect(profile.candidatePaths).toContain('tests/test_billing.py');
    expect(profile.candidatePaths.some((p) => p.includes('.venv'))).toBe(false);
    expect(profile.detectedCommands.testCmd).toBe('pytest');
    expect(profile.detectedCommands.typecheckCmd).toBe('mypy .');
    expect(profile.detectedCommands.buildCmd).toBe('python -m build');
  });

  it('handles empty directories gracefully', () => {
    const root = makeTempDir('forge-repo-empty-');
    const profile = inspectRepository(root);
    expect(profile.fileCount).toBe(0);
    expect(profile.ecosystems).toEqual(['generic']);
    expect(profile.candidatePaths).toEqual([]);
    expect(profile.detectedCommands.testCmd).toBeNull();
  });
});

describe('planner', () => {
  it('grounds tasks in real repo paths and commands without hardcoded demo JS paths', () => {
    const root = makeTempDir('forge-plan-py-');
    writeRel(root, 'pyproject.toml', '[tool.pytest.ini_options]\n');
    writeRel(root, 'app/billing_guard.py', 'def check(): pass\n');
    writeRel(root, 'tests/test_billing_guard.py', 'def test_check(): pass\n');
    writeRel(root, 'docs/billing.md', '# Billing\n');

    const profile = inspectRepository(root);
    const result = planMission(makeMission(), simAndInstalledCliProviders(), { repoProfile: profile });
    const allPaths = result.tasks.flatMap((t) => t.ownedPaths);

    expect(allPaths.some((p) => p.includes('guard.js'))).toBe(false);
    expect(allPaths.some((p) => p.includes('contract.md'))).toBe(false);
    expect(allPaths).toContain('app/billing_guard.py');
    expect(allPaths).toContain('tests/test_billing_guard.py');
    expect(result.tasks.every((t) => t.providerId === 'claude')).toBe(true);
    expect(result.providerSelection.isSimulator).toBe(false);

    const verifyTask = result.tasks.find((t) => t.title.toLowerCase().includes('verify'));
    expect(verifyTask?.acceptanceCriteria.some((c) => c.command === 'pytest')).toBe(true);
  });

  it('does NOT silently default to simulator when no real CLI is installed', () => {
    const providers = simAndMissingCliProviders();
    const sel = selectPlannerProvider(providers);
    expect(sel.providerId).toBe('unassigned');
    expect(sel.isSimulator).toBe(false);
    expect(sel.warning).toBeTruthy();

    const tasks = proposeTaskPlan(makeMission(), providers);
    expect(tasks.every((t) => t.providerId === 'unassigned')).toBe(true);

    const optedIn = selectPlannerProvider(providers, { preferSimulator: true });
    expect(optedIn.providerId).toBe('simulator');
    expect(optedIn.isSimulator).toBe(true);
    expect(optedIn.warning).toMatch(/simulator/i);

    const explicit = selectPlannerProvider(providers, { preferredProviderId: 'simulator' });
    expect(explicit.providerId).toBe('simulator');
    expect(explicit.isSimulator).toBe(true);
  });

  it('falls back gracefully for empty/minimal repositories', () => {
    const root = makeTempDir('forge-plan-empty-');
    const profile = inspectRepository(root);
    const result = planMission(makeMission(), simAndInstalledCliProviders(), { repoProfile: profile });
    expect(result.tasks.length).toBeGreaterThan(0);
    expect(result.warnings.some((w) => /empty or minimal/i.test(w))).toBe(true);
    expect(result.tasks[0]!.ownedPaths).toEqual(['.']);
  });
});

describe('scheduler', () => {
  it('blocks child when parent is only in review (unmerged) and unblocks once done with mergedCommit', () => {
    const parentInReview = makeTask('parent', { status: 'review', mergedCommit: null });
    const child = makeTask('child', { status: 'queued', dependsOn: ['parent'] });

    const blocked = checkDependencies(child, [parentInReview, child]);
    expect(blocked.satisfied).toBe(false);
    expect(blocked.waitingOn).toHaveLength(1);
    expect(blocked.waitingOn[0]!.status).toBe('review');
    expect(blocked.waitingOn[0]!.reason).toContain('waiting for parent merge so child worktree receives its changes');

    expect(findBlockedByUnmergedParents([parentInReview, child])).toHaveLength(1);
    expect(getReadyTasks([parentInReview, child])).toEqual([]);

    const parentDoneNoMerge = makeTask('parent', { status: 'done', mergedCommit: null });
    const blockedNoCommit = checkDependencies(child, [parentDoneNoMerge, child]);
    expect(blockedNoCommit.satisfied).toBe(false);
    expect(blockedNoCommit.waitingOn[0]!.reason).toContain('mergedCommit');

    const parentMerged = makeTask('parent', { status: 'done', mergedCommit: 'abc1234' });
    const ready = checkDependencies(child, [parentMerged, child]);
    expect(ready.satisfied).toBe(true);
    expect(ready.waitingOn).toEqual([]);
    expect(ready.prerequisiteCommit).toBe('abc1234');
    expect(getReadyTasks([parentMerged, child]).map((t) => t.id)).toEqual(['child']);
  });

  it('allows unmerged base only when explicitly opted in with prerequisiteCommit', () => {
    const parent = makeTask('parent', { status: 'review', prerequisiteCommit: 'def5678' } as Partial<Task>);
    const child = makeTask('child', { dependsOn: ['parent'] });

    expect(checkDependencies(child, [parent, child]).satisfied).toBe(false);
    const allowed = checkDependencies(child, [parent, child], { allowUnmergedBase: true });
    expect(allowed.satisfied).toBe(true);
    expect(allowed.prerequisiteCommit).toBe('def5678');
  });

  it('computes topological waves, critical path, cycles, and missing deps', () => {
    const a = makeTask('a');
    const b = makeTask('b', { dependsOn: ['a'] });
    const c = makeTask('c', { dependsOn: ['b'] });
    const d = makeTask('d');

    const order = orderTasksIntoWaves([a, b, c, d]);
    expect(order.waves).toEqual([['a', 'd'], ['b'], ['c']]);
    expect(order.criticalPath).toEqual(['a', 'b', 'c']);
    expect(order.cycleTaskIds).toEqual([]);

    const x = makeTask('x', { dependsOn: ['y', 'missing-id'] });
    const y = makeTask('y', { dependsOn: ['x'] });
    const cyclic = orderTasksIntoWaves([x, y]);
    expect(cyclic.cycleTaskIds).toEqual(['x', 'y']);
    expect(cyclic.missingDeps).toEqual([{ taskId: 'x', missingDepId: 'missing-id' }]);
  });
});

describe('planPreview', () => {
  it('flags ownership overlaps, cycles, broad scopes, simulator tasks, missing paths, and computes waves without fake scores', () => {
    const root = makeTempDir('forge-preview-');
    writeRel(root, 'src/api.ts', 'export const ok = true;\n');
    const profile = inspectRepository(root);

    const a = makeTask('a', { ownedPaths: ['src', 'src/new-missing.ts'], providerId: 'simulator' });
    const b = makeTask('b', { ownedPaths: ['src/api.ts'], providerId: 'claude' });
    const c = makeTask('c', { ownedPaths: ['.'], dependsOn: ['d'] });
    const d = makeTask('d', { ownedPaths: [], dependsOn: ['c'] });

    const preview = buildPlanPreview({
      mission: makeMission(),
      tasks: [a, b, c, d],
      providers: simAndInstalledCliProviders(),
      repoProfile: profile,
    });

    expect(preview.hasCycles).toBe(true);
    expect(preview.simulatorTaskIds).toEqual(['a']);
    const kinds = new Set(preview.issues.map((i) => i.kind));
    expect(kinds.has('ownership-overlap')).toBe(true);
    expect(kinds.has('dependency-cycle')).toBe(true);
    expect(kinds.has('broad-scope')).toBe(true);
    expect(kinds.has('empty-scope')).toBe(true);
    expect(kinds.has('simulator-provider')).toBe(true);
    expect(kinds.has('manual-criteria')).toBe(true);
    expect(kinds.has('missing-repo-path')).toBe(true);
    expect(kinds.has('unconfigured-checks')).toBe(true);

    // Ensure no fake cost or confidence fields exist anywhere on the preview object.
    expect('cost' in preview).toBe(false);
    expect('confidence' in preview).toBe(false);
    expect('estimatedCost' in preview).toBe(false);
  });

  it('does not flag ownership overlap when tasks are transitively serialized', () => {
    const a = makeTask('a', { ownedPaths: ['src/shared.ts'] });
    const b = makeTask('b', { ownedPaths: ['docs/note.md'], dependsOn: ['a'] });
    const c = makeTask('c', { ownedPaths: ['src/shared.ts'], dependsOn: ['b'] });

    const preview = buildPlanPreview({
      mission: makeMission(),
      tasks: [a, b, c],
      providers: simAndInstalledCliProviders(),
    });
    expect(preview.issues.some((i) => i.kind === 'ownership-overlap')).toBe(false);
    expect(preview.criticalPath).toEqual(['a', 'b', 'c']);
  });
});

describe('conflictDetector', () => {
  it('distinguishes predicted ownership overlaps from live diff conflicts and unmerged dependencies', () => {
    const parent = makeTask('p', { status: 'review', ownedPaths: ['src/a.ts'] });
    const child = makeTask('c', { status: 'running', dependsOn: ['p'], ownedPaths: ['src/b.ts'] });
    const peer = makeTask('r', { status: 'running', ownedPaths: ['src/b.ts'] });

    const liveDiffs = new Map<string, string[]>([
      ['c', ['src/shared.ts']],
      ['r', ['src/shared.ts']],
    ]);

    const detected = detectConflicts([parent, child, peer], liveDiffs, ['src/shared.ts']);
    const grouped = partitionConflicts(detected);

    expect(grouped.predicted.length).toBeGreaterThan(0);
    expect(grouped.predicted.every((c) => c.conflictStage === 'predicted' && isPredictedOverlap(c))).toBe(true);

    expect(grouped.live.length).toBeGreaterThan(0);
    expect(grouped.live.every((c) => c.conflictStage === 'live' && isLiveConflict(c))).toBe(true);

    expect(grouped.dependency).toHaveLength(1);
    expect(grouped.dependency[0]!.summary).toContain('waiting for parent merge');
  });
});

describe('providers', () => {
  it('reports honest simulator and CLI readiness fields without falsely claiming auth', async () => {
    const withSim = await discoverProviders(true);
    const sim = withSim.find((p) => p.id === 'simulator');
    expect(sim).toBeDefined();
    expect(sim!.installed).toBe(true);
    expect(sim!.isSimulator).toBe(true);
    expect(sim!.readiness).toBe('simulator');
    expect(sim!.readinessDetail).toMatch(/simulator/i);

    for (const cli of withSim.filter((p) => p.kind === 'cli')) {
      expect(cli.isSimulator).toBe(false);
      expect(['ready', 'needs-auth', 'missing', 'unknown']).toContain(cli.readiness);
      expect(cli.readinessDetail).toBeTruthy();
      if (!cli.installed) expect(cli.readiness).toBe('missing');
    }

    const withoutSim = await discoverProviders(false);
    expect(withoutSim.some((p) => p.id === 'simulator')).toBe(false);
  });
});

describe('sessionManager recovery & brief', () => {
  it('marks active sessions stopped on hydrate and builds honest recovery context', () => {
    const manager = new SessionManager();
    const staleRunning: AgentSession = {
      id: 'sess-12345678',
      projectId: 'p1',
      missionId: 'm1',
      taskId: 't1',
      name: 'agent-a',
      providerId: 'claude',
      cwd: '/tmp/wt',
      worktreeName: 'wt-1',
      branchName: 'forge/t1',
      state: 'running',
      briefPath: '/tmp/wt/.forge/agents/sess-123.md',
      briefDelivery: 'argument',
      pid: 99999,
      exitCode: 137,
      startedAt: 1000,
      endedAt: null,
      lastOutputAt: 2000,
      outputTail: 'partial progress output',
      logCount: 3,
    };

    manager.hydrate([staleRunning]);

    const recovered = manager.get('sess-12345678');
    expect(recovered?.state).toBe('stopped');
    expect(recovered?.pid).toBeNull();
    expect(recovered?.exitCode).toBe(137);
    expect(recovered?.endedAt).toBeTruthy();
    expect(recovered?.briefPath).toBe('/tmp/wt/.forge/agents/sess-123.md');
    expect(recovered?.outputTail).toContain('partial progress output');
    expect(recovered?.outputTail).toContain('[host restarted]');

    const list = manager.getRecoverableSessions('p1');
    expect(list).toHaveLength(1);
    expect(list[0]!.interruptedOnRestart).toBe(true);
    expect(list[0]!.canRelaunch).toBe(true);

    const ctx = manager.prepareRecoveryContext('sess-12345678');
    expect(ctx?.summaryMarkdown).toContain('process is NOT running');
    expect(ctx?.summaryMarkdown).toContain('137');

    const project: Project = {
      id: 'p1',
      name: 'demo',
      rootPath: '/tmp/repo',
      defaultBranch: 'main',
      isGitRepo: true,
      verifyConfig: {
        typecheckCmd: null,
        testCmd: null,
        buildCmd: null,
        regressionCmd: null,
        autoVerify: true,
        autoRepair: true,
        maxRepairAttempts: 2,
      },
      createdAt: 1000,
      updatedAt: 1000,
    };
    const parent = makeTask('parent', { status: 'done', mergedCommit: 'abc9876', summary: 'Added base interface' });
    const child = makeTask('child', { dependsOn: ['parent'], ownedPaths: ['src/child.ts'] });
    const brief = buildAgentBrief({
      project,
      mission: makeMission(),
      task: child,
      allTasks: [parent, child],
      context: [],
      messages: [],
      lastVerification: null,
      sessionId: 'sess-12345678',
      recoveryContextMarkdown: ctx?.summaryMarkdown,
    });

    expect(brief).toContain('NOT OS processes');
    expect(brief).toContain('abc9876');
    expect(brief).toContain('Added base interface');
    expect(brief).toContain('Recovery Context');
  });
});
