import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSession, Mission, ProviderInfo, Task } from '@forge/protocol';
import {
  assessReadinessFromProbe,
  discoverProviders,
  findProvider,
  getProviderCapabilities,
} from '../src/runtime/providers.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { planMission, proposeTaskPlan, selectPlannerProvider, slugifyAtWordBoundary } from '../src/orchestration/planner.ts';
import { checkDependencies } from '../src/orchestration/scheduler.ts';
import { inspectRepository } from '../src/orchestration/repoInspector.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMission(title: string): Mission {
  const now = Date.now();
  return {
    id: 'm1',
    projectId: 'p1',
    title,
    objective: title,
    acceptanceCriteria: [],
    status: 'planning',
    plannerSource: 'local-heuristic',
    maxConcurrent: 2,
    approvedBy: null,
    approvedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id,
    missionId: 'm1',
    projectId: 'p1',
    title: `Task ${id}`,
    description: '',
    status: 'queued',
    priority: 'normal',
    providerId: 'claude',
    dependsOn: [],
    ownedPaths: [`src/${id}.ts`],
    acceptanceCriteria: [],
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

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('provider readiness distinction', () => {
  it('distinguishes missing, needs-auth, expired login, ready, timeout, and incompatible without leaking emails/secrets', () => {
    const claude = findProvider('claude')!;
    const codex = findProvider('codex')!;
    const gemini = findProvider('gemini')!;
    const fixedNow = Date.parse('2026-12-24T00:00:00.000Z');

    const missing = assessReadinessFromProbe(claude, null, null, null, {}, fixedNow);
    expect(missing.readiness).toBe('missing');
    expect(missing.readinessDetail).toMatch(/unavailable/i);

    const loggedOut = assessReadinessFromProbe(
      claude,
      '/bin/claude',
      '2.1.0',
      { ok: false, output: JSON.stringify({ loggedIn: false }) },
      {},
      fixedNow,
    );
    expect(loggedOut.readiness).toBe('needs-auth');

    const expired = assessReadinessFromProbe(
      claude,
      '/bin/claude',
      '2.1.0',
      {
        ok: true,
        output: JSON.stringify({
          loggedIn: true,
          authMethod: 'claude.ai',
          loginExpiresAt: '2026-12-15T00:00:00.000Z',
          email: 'secret-user@example.com',
          orgId: 'org-should-not-leak',
        }),
      },
      {},
      fixedNow,
    );
    expect(expired.readiness).toBe('needs-auth');
    expect(expired.readinessDetail).toMatch(/expired/i);
    expect(expired.readinessDetail).not.toContain('secret-user@example.com');
    expect(expired.readinessDetail).not.toContain('org-should-not-leak');

    const readyClaude = assessReadinessFromProbe(
      claude,
      '/bin/claude',
      '2.1.0',
      {
        ok: true,
        output: JSON.stringify({
          loggedIn: true,
          authMethod: 'claude.ai',
          loginExpiresAt: '2027-06-01T00:00:00.000Z',
          email: 'secret-user@example.com',
        }),
      },
      {},
      fixedNow,
    );
    expect(readyClaude.readiness).toBe('ready');
    expect(readyClaude.readinessDetail).toMatch(/compatible/i);
    expect(readyClaude.readinessDetail).not.toContain('secret-user@example.com');

    const readyCodex = assessReadinessFromProbe(
      codex,
      '/bin/codex',
      '0.177.3',
      { ok: true, output: 'Logged in using ChatGPT' },
      {},
      fixedNow,
    );
    expect(readyCodex.readiness).toBe('ready');
    expect(readyCodex.readinessDetail).toMatch(/compatible/i);

    const needsAuthCodex = assessReadinessFromProbe(
      codex,
      '/bin/codex',
      '0.177.3',
      { ok: false, output: 'Not logged in. Run codex login.' },
      {},
      fixedNow,
    );
    expect(needsAuthCodex.readiness).toBe('needs-auth');

    const timedOut = assessReadinessFromProbe(
      codex,
      '/bin/codex',
      '0.177.3',
      { ok: false, output: '', timedOut: true },
      {},
      fixedNow,
    );
    expect(timedOut.readiness).toBe('unknown');
    expect(timedOut.readinessDetail).toMatch(/timed out/i);

    const envOnly = assessReadinessFromProbe(
      gemini,
      '/bin/gemini',
      '0.53.1',
      null,
      { GEMINI_API_KEY: 'AIzaFakeSecretKeyValue123456' },
      fixedNow,
    );
    expect(envOnly.readiness).toBe('unknown');
    expect(envOnly.readinessDetail).not.toContain('AIzaFakeSecretKeyValue123456');

    const versionFailed = assessReadinessFromProbe(gemini, '/bin/gemini', null, null, {}, fixedNow);
    expect(versionFailed.readiness).toBe('unknown');
    expect(versionFailed.readinessDetail).toMatch(/incompatible|unavailable/i);
  });

  it('probes local providers cleanly with bounded timeouts and never exposes raw credentials', async () => {
    const providers = await discoverProviders(true);
    const claude = providers.find((p) => p.id === 'claude');
    const codex = providers.find((p) => p.id === 'codex');
    const sim = providers.find((p) => p.id === 'simulator');

    expect(sim?.readiness).toBe('simulator');
    expect(sim?.isSimulator).toBe(true);

    for (const p of [claude, codex]) {
      expect(p).toBeDefined();
      expect(p!.isSimulator).toBe(false);
      expect(['ready', 'needs-auth', 'missing', 'unknown']).toContain(p!.readiness);
      expect(p!.readinessDetail).toBeTruthy();
      expect(p!.readinessDetail).not.toMatch(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/);
    }

    expect(getProviderCapabilities('claude')?.supportsResume).toBe(true);
    expect(getProviderCapabilities('codex')?.supportsResume).toBe(true);
    expect(getProviderCapabilities('simulator')?.supportsResume).toBe(false);
  }, 15_000);
});

describe('no silent simulator substitution', () => {
  it('assigns unassigned with warning when no real CLI is installed', () => {
    const providers: ProviderInfo[] = [
      {
        id: 'simulator',
        name: 'Local Simulator (Demo)',
        command: 'node simulator.mjs',
        installed: true,
        resolvedPath: '/sim',
        version: 'builtin',
        kind: 'simulator',
        isSimulator: true,
        readiness: 'simulator',
        readinessDetail: 'Demo only',
        installHint: 'builtin',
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
        installHint: 'install claude',
        supportsBriefArg: true,
      },
    ];

    const selection = selectPlannerProvider(providers);
    expect(selection.providerId).toBe('unassigned');
    expect(selection.isSimulator).toBe(false);
    expect(selection.warning).toMatch(/no non-simulator cli/i);

    const tasks = proposeTaskPlan(makeMission('Add safe input validation'), providers);
    expect(tasks.every((t) => t.providerId === 'unassigned')).toBe(true);
  });
});

describe('session restart recovery & cancellation cleanup', () => {
  it('marks active sessions stopped on restart and reports honest canResume metadata', () => {
    const manager = new SessionManager();
    const active: AgentSession = {
      id: 'sess-claude-1',
      projectId: 'p1',
      missionId: 'm1',
      taskId: 't1',
      name: 'claude-worker',
      providerId: 'claude',
      cwd: '/tmp/wt',
      worktreeName: 'wt-1',
      branchName: 'forge/t1',
      state: 'running',
      briefPath: '/tmp/wt/.forge/agents/sess.md',
      briefDelivery: 'argument',
      pid: 42424,
      exitCode: null,
      startedAt: 1000,
      endedAt: null,
      lastOutputAt: 2000,
      outputTail: 'working...',
      logCount: 1,
    };

    manager.hydrate([active]);
    const rec = manager.get('sess-claude-1')!;
    expect(rec.state).toBe('stopped');
    expect(rec.pid).toBeNull();
    expect(rec.outputTail).toContain('[host restarted]');

    const withoutNativeId = manager.prepareRecoveryContext('sess-claude-1')!;
    expect(withoutNativeId.canResume).toBe(false);
    expect(withoutNativeId.resumeNote).toMatch(/no provider-native session id/i);
    expect(withoutNativeId.summaryMarkdown).toContain('process is NOT running');

    expect(manager.setProviderSessionId('sess-claude-1', 'claude-native-abc')).toBe(true);
    const withNativeId = manager.prepareRecoveryContext('sess-claude-1')!;
    expect(withNativeId.canResume).toBe(true);
    expect(withNativeId.providerSessionId).toBe('claude-native-abc');
    expect(withNativeId.resumeNote).toContain('claude --resume');

    const list = manager.getRecoverableSessions('p1');
    expect(list[0]!.canResume).toBe(true);
    expect(list[0]!.interruptedOnRestart).toBe(true);
  });

  it('cancels a live child process cleanly and leaves session stopped', async () => {
    const cwd = makeTempDir('forge-cancel-');
    const binDir = makeTempDir('forge-bin-');
    const manager = new SessionManager();

    const exited = new Promise<AgentSession>((resolve) => {
      manager.once('exit', (session) => resolve(session));
    });

    const session = manager.start({
      projectId: 'p1',
      missionId: 'm1',
      taskId: 't1',
      name: 'cancel-test',
      providerId: 'simulator',
      cwd,
      worktreeName: 'wt-cancel',
      branchName: 'forge/cancel',
      briefMarkdown: '# test',
      oneLinePrompt: 'cancel probe',
      agentToken: 'tok-test-only',
      apiUrl: 'http://127.0.0.1:0',
      binDir,
    });

    expect(manager.isRunning(session.id)).toBe(true);
    expect(manager.stop(session.id)).toBe(true);

    const finalSession = await exited;
    expect(finalSession.state).toBe('stopped');
    expect(finalSession.endedAt).toBeTruthy();
    expect(manager.isRunning(session.id)).toBe(false);
  }, 10_000);
});

describe('dependency merge-commit check', () => {
  it('enforces done + mergedCommit and delivers parent changes into a child worktree', () => {
    const repo = makeTempDir('forge-dep-wt-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'FORGE Test'], { cwd: repo, stdio: 'pipe' });
    writeFileSync(path.join(repo, 'README.md'), '# base\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    // Parent task works in its own worktree and commits shared.js
    const parentWt = path.join(repo, '.forge', 'worktrees', 'parent');
    mkdirSync(path.dirname(parentWt), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-b', 'forge/parent', parentWt, 'main'], { cwd: repo, stdio: 'pipe' });
    writeFileSync(path.join(parentWt, 'shared.js'), 'export const value = 42;\n');
    execFileSync('git', ['add', '.'], { cwd: parentWt, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'parent work'], { cwd: parentWt, stdio: 'pipe' });

    const childTask = makeTask('child', { dependsOn: ['parent'] });
    const parentReview = makeTask('parent', { status: 'review', mergedCommit: null });
    expect(checkDependencies(childTask, [parentReview, childTask]).satisfied).toBe(false);

    // Merge parent into main and record mergedCommit
    execFileSync('git', ['merge', '--no-ff', 'forge/parent', '-m', 'merge parent'], { cwd: repo, stdio: 'pipe' });
    const mergedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

    const parentDone = makeTask('parent', { status: 'done', mergedCommit });
    const depCheck = checkDependencies(childTask, [parentDone, childTask]);
    expect(depCheck.satisfied).toBe(true);
    expect(depCheck.prerequisiteCommit).toBe(mergedCommit);

    // Child worktree created from main now contains parent's merged file
    const childWt = path.join(repo, '.forge', 'worktrees', 'child');
    execFileSync('git', ['worktree', 'add', '-b', 'forge/child', childWt, 'main'], { cwd: repo, stdio: 'pipe' });
    expect(existsSync(path.join(childWt, 'shared.js'))).toBe(true);
    expect(readFileSync(path.join(childWt, 'shared.js'), 'utf8')).toContain('42');

    // Clean up worktrees before tempDir removal on Windows
    execFileSync('git', ['worktree', 'remove', '--force', parentWt], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['worktree', 'remove', '--force', childWt], { cwd: repo, stdio: 'pipe' });
  });
});

describe('planner clean word-boundary doc slugs', () => {
  it('never cuts mid-word when building slugs or docs paths', () => {
    expect(slugifyAtWordBoundary('Add safe input validation', 24)).toBe('add-safe-input');
    expect(slugifyAtWordBoundary('Add safe input validation', 28)).toBe('add-safe-input-validation');
    expect(slugifyAtWordBoundary('Add safe input validation guardrails', 28)).toBe('add-safe-input-validation');
    expect(slugifyAtWordBoundary('supercalifragilisticexpialidocious', 10)).toBe('supercalif');

    const root = makeTempDir('forge-slug-repo-');
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(path.join(root, 'src', 'input.ts'), 'export const validate = () => true;\n');
    const profile = inspectRepository(root);

    const plan = planMission(
      makeMission('Add safe input validation guardrails'),
      [{
        id: 'claude',
        name: 'Claude Code',
        command: 'claude',
        installed: true,
        resolvedPath: '/bin/claude',
        version: '2.1.0',
        kind: 'cli',
        isSimulator: false,
        readiness: 'ready',
        readinessDetail: 'ok',
        installHint: '',
        supportsBriefArg: true,
      }],
      { repoProfile: profile },
    );

    const docsTask = plan.tasks.find((t) => t.ownedPaths.some((p) => p.endsWith('.md')));
    expect(docsTask).toBeDefined();
    expect(docsTask!.ownedPaths[0]).toBe('docs/add-safe-input-validation.md');
    expect(docsTask!.ownedPaths[0]).not.toContain('validatio.');
  });
});
