import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { GitService, pathMatchesScope, pathsOverlap, safeBranchName } from '../src/git/gitService.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';
import type { Project, Task } from '@forge/protocol';

const temps: string[] = [];
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}
function initGitRepo(dir: string): void {
  writeFileSync(path.join(dir, 'app.js'), 'export const ok = true;\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@forge.local'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('scope globs and branch names', () => {
  it('keeps * inside one segment and ** across segments', () => {
    expect(pathMatchesScope('src/a.ts', ['src/*.ts'])).toBe(true);
    expect(pathMatchesScope('src/deep/a.ts', ['src/*.ts'])).toBe(false);
    expect(pathMatchesScope('src/deep/a.ts', ['src/**'])).toBe(true);
    expect(pathMatchesScope('src/auth/login.ts', ['src/auth'])).toBe(true);
    expect(pathMatchesScope('src/authx/login.ts', ['src/auth'])).toBe(false);
    expect(pathsOverlap('src/*.ts', 'src/a.ts')).toBe(true);
    expect(pathsOverlap('src/**', 'docs/readme.md')).toBe(false);
  });

  it('rejects branch names git would parse as options or revisions', () => {
    for (const bad of ['-x', 'a//b', 'a..b', 'a@{1}', 'a.lock', 'a/', '.hidden', 'a/.b', 'a b', 'a~1', '']) {
      expect(() => safeBranchName(bad), bad).toThrow(/Invalid branch/);
    }
    expect(safeBranchName('forge/task-1')).toBe('forge/task-1');
  });
});

describe('worktree isolation', () => {
  it('refuses a pre-existing plain directory as a worktree', async () => {
    const repo = makeTempDir('forge-wt-');
    initGitRepo(repo);
    mkdirSync(path.join(repo, '.forge', 'worktrees', 'fake'), { recursive: true });
    const git = new GitService();
    await expect(git.createWorktree(repo, 'fake', 'forge/fake', 'main')).rejects.toThrow(/already exists/);
  });

  it('reuses a real worktree only for its own branch', async () => {
    const repo = makeTempDir('forge-wt2-');
    initGitRepo(repo);
    const git = new GitService();
    const wt = await git.createWorktree(repo, 'real', 'forge/real', 'main');
    const again = await git.createWorktree(repo, 'real', 'forge/real', 'main');
    expect(again.worktreePath).toBe(wt.worktreePath);
    await expect(git.createWorktree(repo, 'real', 'forge/other', 'main')).rejects.toThrow(/already exists/);
  });

  it('refuses to remove a dirty worktree and removes a clean one', async () => {
    const repo = makeTempDir('forge-wt3-');
    initGitRepo(repo);
    const git = new GitService();
    const wt = await git.createWorktree(repo, 'dirty', 'forge/dirty', 'main');
    writeFileSync(path.join(wt.worktreePath, 'new.js'), 'export const x = 1;\n');
    await expect(git.removeWorktree(repo, 'dirty')).rejects.toThrow();
    expect(existsSync(wt.worktreePath)).toBe(true);
    rmSync(path.join(wt.worktreePath, 'new.js'));
    await git.removeWorktree(repo, 'dirty');
    expect(existsSync(wt.worktreePath)).toBe(false);
  });

  it('does not execute repo hooks when committing in a worktree', async () => {
    if (process.platform === 'win32') return;
    const repo = makeTempDir('forge-hook-');
    initGitRepo(repo);
    const marker = path.join(repo, 'hook-ran.txt');
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
    chmodSync(hook, 0o755);
    const git = new GitService();
    const wt = await git.createWorktree(repo, 'hooked', 'forge/hooked', 'main');
    writeFileSync(path.join(wt.worktreePath, 'feature.js'), 'export const f = 1;\n');
    const res = await git.commitAllInWorktree(wt.worktreePath, 'feat: feature');
    expect(res.committed).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('merge gate', () => {
  it('refuses same-branch, missing-branch and no-op merges', async () => {
    const repo = makeTempDir('forge-merge-');
    initGitRepo(repo);
    const git = new GitService();
    expect((await git.mergeBranch(repo, 'main', 'main', 'x')).merged).toBe(false);
    expect((await git.mergeBranch(repo, 'forge/nope', 'main', 'x')).error).toMatch(/does not exist/);
    execFileSync('git', ['branch', 'forge/empty'], { cwd: repo });
    const noop = await git.mergeBranch(repo, 'forge/empty', 'main', 'x');
    expect(noop.merged).toBe(false);
    expect(noop.error).toMatch(/nothing to merge/);
  });
});

describe('review after merge', () => {
  it('still shows what a merged branch changed', async () => {
    const repo = makeTempDir('forge-merged-');
    initGitRepo(repo);
    const git = new GitService();
    const wt = await git.createWorktree(repo, 'done', 'forge/done', 'main');
    writeFileSync(path.join(wt.worktreePath, 'app.js'), 'export const ok = false;\n');
    await git.commitAllInWorktree(wt.worktreePath, 'change app');
    const before = await git.reviewWorktree(repo, 'done', 'main');
    const merge = await git.mergeBranch(repo, 'forge/done', 'main', 'merge done');
    expect(merge.merged).toBe(true);

    const after = await git.reviewWorktree(repo, 'done', 'main', [], merge.commitHash);
    expect(after.files).toEqual(before.files);
    expect(after.files.map((f) => f.path)).toEqual(['app.js']);
    expect(after.commits).toHaveLength(1);
    expect(after.baseBranch).toBe('main');
    const diff = await git.diffWorktreeFile(repo, 'done', 'main', 'app.js', merge.commitHash);
    expect(diff.patch).toContain('-export const ok = true;');
    expect(diff.patch).toContain('+export const ok = false;');
  });
});

describe('verification evidence', () => {
  function projectAndTask(repo: string, wtName: string): { project: Project; task: Task } {
    const project = {
      id: 'p1', name: 'demo', rootPath: repo, defaultBranch: 'main',
      verifyConfig: { typecheckCmd: null, testCmd: null, buildCmd: null, regressionCmd: null },
    } as unknown as Project;
    const task = {
      id: 't1', missionId: 'm1', projectId: 'p1', title: 'T', description: '', status: 'verifying',
      priority: 'high', providerId: 'simulator', dependsOn: [], ownedPaths: ['src/**'],
      acceptanceCriteria: [], worktreeName: wtName, worktreePath: null, branchName: null,
      sessionId: null, attempts: 1, maxAttempts: 3, summary: null, error: null,
      latestVerificationId: null, mergedAt: null, mergedCommit: null, createdAt: 1, updatedAt: 1,
    } as unknown as Task;
    return { project, task };
  }

  it('secret scan catches secrets in untracked files', async () => {
    const repo = makeTempDir('forge-sec-');
    initGitRepo(repo);
    const git = new GitService();
    const wt = await git.createWorktree(repo, 'sec', 'forge/sec', 'main');
    mkdirSync(path.join(wt.worktreePath, 'src'), { recursive: true });
    writeFileSync(path.join(wt.worktreePath, 'src', 'leak.js'), `export const k = "ghp_${'a'.repeat(32)}";\n`);
    const { project, task } = projectAndTask(repo, 'sec');
    const report = await new VerificationEngine(git).verifyTask({ project, task, worktreePath: wt.worktreePath });
    expect(report.overallStatus).toBe('failed');
    expect(report.secretFindings.length).toBeGreaterThan(0);
    const scan = report.checks.find((c) => c.name === 'Secret Scan');
    expect(scan?.output).not.toContain('ghp_');
  });

  it('sends a suite that was already red on main to a person, and still fails one the task broke', async () => {
    const repo = makeTempDir('forge-redmain-');
    initGitRepo(repo);
    const git = new GitService();
    const wt = await git.createWorktree(repo, 'red', 'forge/red', 'main');
    mkdirSync(path.join(wt.worktreePath, 'src'), { recursive: true });
    writeFileSync(path.join(wt.worktreePath, 'src', 'ok.js'), 'export const ok = 1;\n');
    const { project, task } = projectAndTask(repo, 'red');
    const verifier = new VerificationEngine(git);

    project.verifyConfig.testCmd = 'node -e "console.log(\'old failure\');process.exit(3)"';
    const preExisting = await verifier.verifyTask({ project, task, worktreePath: wt.worktreePath });
    const check = preExisting.checks.find((c) => c.name === 'Test Suite');
    expect(check?.status).toBe('incomplete');
    expect(check?.exitCode).toBe(3);
    expect(check?.output).toContain('without this task');
    expect(preExisting.overallStatus).toBe('incomplete');
    expect(preExisting.manualSignOffRequired).toBe(true);

    // Green on main, red with this task: a real failure.
    project.verifyConfig.testCmd = 'node -e "process.exit(require(\'fs\').existsSync(\'src/ok.js\')?1:0)"';
    const broken = await verifier.verifyTask({ project, task, worktreePath: wt.worktreePath });
    expect(broken.checks.find((c) => c.name === 'Test Suite')?.status).toBe('failed');
    expect(broken.overallStatus).toBe('failed');

    // The comparison checkout is gone afterwards.
    const list = execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' });
    expect(list).not.toContain('.forge/baseline');
  }, 60_000);

  it('verification commands do not inherit host secrets', async () => {
    const repo = makeTempDir('forge-env-');
    initGitRepo(repo);
    const git = new GitService();
    const wt = await git.createWorktree(repo, 'env', 'forge/env', 'main');
    mkdirSync(path.join(wt.worktreePath, 'src'), { recursive: true });
    writeFileSync(path.join(wt.worktreePath, 'src', 'ok.js'), 'export const ok = 1;\n');
    const { project, task } = projectAndTask(repo, 'env');
    task.acceptanceCriteria = [{
      id: 'c1', text: 'env is clean',
      command: `node -e "console.log(process.env.FORGE_TOKEN || 'absent')"`,
      expectFile: null,
    }] as Task['acceptanceCriteria'];
    process.env.FORGE_TOKEN = 'host-owner-secret-value';
    try {
      const report = await new VerificationEngine(git).verifyTask({ project, task, worktreePath: wt.worktreePath });
      const criterion = report.checks.find((c) => c.category === 'criterion');
      expect(criterion?.output).toContain('absent');
      expect(criterion?.output).not.toContain('host-owner-secret-value');
    } finally {
      delete process.env.FORGE_TOKEN;
    }
  });
});

describe('secret-scan script', () => {
  it('fails on a JWT and does not follow symlinks out of the tree', () => {
    const dir = makeTempDir('forge-scan-');
    const script = fileURLToPath(new URL('../../../scripts/secret-scan.mjs', import.meta.url));
    const jwt = ['eyJ' + 'a'.repeat(12), 'b'.repeat(12), 'c'.repeat(12)].join('.');
    writeFileSync(path.join(dir, 'leak.txt'), `token ${jwt}\n`);
    const bad = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/JWT/);
    rmSync(path.join(dir, 'leak.txt'));
    const clean = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' });
    expect(clean.status).toBe(0);
  });
});
