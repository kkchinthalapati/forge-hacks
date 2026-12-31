import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ForgeDb } from '../src/db/database.ts';
import * as gitRunner from '../src/git/run.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length) cleanups.pop()!();
});

function gitAt(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function fixture(manual = false, diverged = false) {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'forge-finalise-'));
  cleanups.push(() => rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }));
  const main = (...args: string[]) => gitAt(repo, ...args);
  main('init', '-b', 'main');
  main('config', 'user.name', 'Test');
  main('config', 'user.email', 'test@forge.local');
  writeFileSync(path.join(repo, 'app.txt'), 'original\n');
  main('add', 'app.txt');
  main('commit', '-m', 'base');

  const db = new ForgeDb(':memory:');
  const git = new GitService();
  const orch = new OrchestrationService({
    git, db, verifier: new VerificationEngine(git), sessions: new SessionManager(),
    binDir: path.join(repo, '.forge', 'bin'), apiUrl: 'http://127.0.0.1:0', enableSimulator: false,
  });
  cleanups.push(() => { orch.close(); db.close(); });
  const project = await orch.addProject({
    rootPath: repo, name: 'integrity',
    verifyConfig: {
      testCmd: `node -e "if(require('fs').readFileSync('app.txt','utf8').trim()!=='verified')process.exit(1)"`,
      typecheckCmd: null, buildCmd: null, regressionCmd: null, autoVerify: true, autoRepair: false, maxRepairAttempts: 1,
    },
  });
  const now = Date.now();
  db.upsertMission({
    id: 'm', projectId: project.id, title: 'Integrity', objective: 'Verify', acceptanceCriteria: [],
    status: 'active', plannerSource: 'manual', maxConcurrent: 1, approvedBy: 'human',
    approvedAt: now, createdAt: now, updatedAt: now,
  });
  const wt = await git.createWorktree(repo, 'task', 'forge/task', 'main');
  if (diverged) {
    writeFileSync(path.join(repo, 'base.txt'), 'unverified base change');
    main('add', 'base.txt');
    main('commit', '-m', 'diverge before verification');
    // Verification normally brings the base in first. Skip that step to prove the
    // gate still refuses a branch that somehow reaches it without the base.
    vi.spyOn(git, 'integrateBase').mockResolvedValue(main('rev-parse', 'main'));
  }
  const edit = (name = 'app.txt', body = 'unexpected\n') => writeFileSync(path.join(wt.worktreePath, name), body);
  edit('app.txt', 'verified\n');
  db.upsertTask({
    ...wt, id: 't', missionId: 'm', projectId: project.id, title: 'Change app', description: 'Update file',
    status: 'running', priority: 'normal', providerId: 'claude', dependsOn: [], ownedPaths: ['app.txt'],
    acceptanceCriteria: manual ? ['layout', 'color'].map(id => ({
      id, text: id, command: null, expectFile: null, status: 'pending' as const,
    })) : [],
    sessionId: null, attempts: 1, maxAttempts: 3, summary: null, error: null, latestVerificationId: null,
    mergedAt: null, mergedCommit: null, createdAt: now, updatedAt: now,
  });
  const report = await orch.triggerVerification('t');
  expect(report.overallStatus).toBe(manual ? 'incomplete' : 'passed');
  const merge = () => orch.mergeTask('t', true, 'reviewed', 'reviewer', {
    expectedContentDigest: report.contentDigest!, expectedBaseCommit: report.baseCommit!,
  });
  function changeConfig() {
    db.upsertProject({ ...project, verifyConfig: { ...project.verifyConfig, testCmd: 'node --version' } });
  }
  function afterSnapshot(number: number, change: () => void) {
    const snapshot = git.computeWorktreeSnapshot.bind(git);
    vi.spyOn(git, 'computeWorktreeSnapshot').mockImplementation(async (...args) => {
      const result = await snapshot(...args);
      if (--number === 0) change();
      return result;
    });
  }
  return { repo, main, wt, edit, db, orch, report, merge, changeConfig, afterSnapshot };
}

describe('verified merge finalisation', () => {
  it.each(['tracked', 'untracked', 'base', 'config', 'branch', 'boundary', 'last-snapshot'])('rejects a %s change', async kind => {
    const h = await fixture();
    switch (kind) {
      case 'tracked': h.edit(); break;
      case 'untracked': h.edit('new.txt'); break;
      case 'base': h.main('commit', '--allow-empty', '-m', 'advance base'); break;
      case 'config': h.changeConfig(); break;
      case 'branch': gitAt(h.wt.worktreePath, 'switch', '-q', '-c', 'other'); break;
      case 'boundary': h.afterSnapshot(1, () => h.edit()); break;
      case 'last-snapshot': h.afterSnapshot(2, () => h.edit('late.txt')); break;
    }
    const before = h.main('rev-parse', 'main');
    await expect(h.merge()).rejects.toThrow(/content|branch|config/i);
    expect(h.main('rev-parse', 'main')).toBe(before);
    expect(h.main('rev-parse', h.wt.branchName)).toBe(h.report.headCommit);
    expect(h.db.getVerification(h.report.id)?.stale).toBe(true);
    expect(h.db.getTask('t')?.mergedCommit).toBeNull();
  });

  it.each(['forge/task', 'main'])('checks %s under Git ref locks after the final snapshot', async ref => {
    const h = await fixture();
    const replacement = h.main('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'concurrent update');
    const run = gitRunner.runGit;
    vi.spyOn(gitRunner, 'runGit').mockImplementation((cwd, args, options) => {
      if (args[0] === 'update-ref') h.main('update-ref', 'refs/heads/' + ref, replacement);
      return run(cwd, args, options);
    });
    await expect(h.merge()).rejects.toThrow(/branch|base/i);
    expect(h.main('rev-parse', ref)).toBe(replacement);
    expect(h.main('rev-parse', 'main')).toBe(ref === 'main' ? replacement : h.report.baseCommit);
    expect(h.db.getTask('t')?.mergedCommit).toBeNull();
  });

  it('rejects a tracked edit hidden from git status', async () => {
    const h = await fixture();
    gitAt(h.wt.worktreePath, 'update-index', '--assume-unchanged', 'app.txt');
    h.edit();
    await expect(h.merge()).rejects.toThrow(/hidden index/i);
    expect(h.main('rev-parse', 'main')).toBe(h.report.baseCommit);
  });

  it('rejects incomplete waivers and config changes during sign-off', async () => {
    const h = await fixture(true);
    const contentDigest = h.report.contentDigest!;
    const first = h.report.checks.find(c => c.status === 'incomplete')!;
    await expect(h.orch.signOffVerification('t', { contentDigest, waivedCheckIds: [first.id] }))
      .rejects.toThrow(/incomplete checks/);
    h.afterSnapshot(1, h.changeConfig);
    await expect(h.orch.signOffVerification('t', { contentDigest })).rejects.toThrow(/config/i);
    expect(h.db.getVerification(h.report.id)?.manualSignedOffAt).toBeNull();
  });

  it('re-reads config inside the merge queue and clears a stale sign-off', async () => {
    const h = await fixture(true);
    await h.orch.signOffVerification('t', { contentDigest: h.report.contentDigest! });
    h.afterSnapshot(2, h.changeConfig);
    await expect(h.merge()).rejects.toThrow(/config/i);
    expect(h.main('rev-parse', 'main')).toBe(h.report.baseCommit);
    expect(h.db.getVerification(h.report.id)?.manualSignedOffAt).toBeNull();
  });

  it('preserves a scope edit made while verification is running', async () => {
    const h = await fixture();
    h.afterSnapshot(2, () => {
      const task = h.db.getTask('t')!;
      h.db.upsertTask({ ...task, ownedPaths: ['different.txt'] });
    });
    await expect(h.orch.triggerVerification('t')).rejects.toThrow(/changed during verification/i);
    expect(h.db.getTask('t')).toMatchObject({
      ownedPaths: ['different.txt'], status: 'blocked', verificationStale: true,
    });
    expect(h.main('rev-parse', 'main')).toBe(h.report.baseCommit);
  });

  it('rejects a divergent base even when Git could combine both branches cleanly', async () => {
    const h = await fixture(false, true);
    await expect(h.merge()).rejects.toThrow(/integrate the base/i);
    expect(h.main('rev-parse', 'main')).toBe(h.report.baseCommit);
  });

  it('leaves an existing, clean pending merge alone', async () => {
    const h = await fixture();
    const other = h.main('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'other');
    h.main('merge', '--no-commit', '--no-ff', other);
    await expect(h.merge()).rejects.toThrow(/pending Git operation/i);
    expect(h.main('rev-parse', 'MERGE_HEAD')).toBe(other);
    expect(h.main('rev-parse', 'main')).toBe(h.report.baseCommit);
  });

  it('reports a published commit without marking the task done if checkout is interrupted', async () => {
    const h = await fixture();
    const run = gitRunner.runGit;
    vi.spyOn(gitRunner, 'runGit').mockImplementation((cwd, args, options) => {
      if (args.includes('read-tree') && !args.includes('--dry-run')) {
        writeFileSync(path.join(h.repo, 'app.txt'), 'concurrent edit');
      }
      return run(cwd, args, options);
    });
    await expect(h.merge()).rejects.toThrow(/published .*inspect git status/i);
    expect(h.main('rev-parse', 'main^{tree}')).toBe(h.main('rev-parse', h.report.headCommit + '^{tree}'));
    expect(readFileSync(path.join(h.repo, 'app.txt'), 'utf8')).toBe('concurrent edit');
    expect(h.db.getTask('t')?.mergedCommit).toBeNull();
  });

  it('publishes the exact verified tree with both pinned parents and a clean checkout', async () => {
    const h = await fixture();
    const result = await h.merge();
    expect(result.task.status).toBe('done');
    expect(h.main('rev-parse', 'main')).toBe(result.commitHash);
    expect(h.main('show', '-s', '--format=%P', 'main')).toBe(h.report.baseCommit + ' ' + h.report.headCommit);
    expect(h.main('rev-parse', 'main^{tree}')).toBe(h.main('rev-parse', h.report.headCommit + '^{tree}'));
    expect(h.main('status', '--porcelain')).toBe('');
    expect(readFileSync(path.join(h.repo, 'app.txt'), 'utf8').trim()).toBe('verified');
  });
});
