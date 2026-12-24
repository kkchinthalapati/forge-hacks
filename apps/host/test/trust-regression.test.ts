import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Project, Task, VerifyConfig } from '@forge/protocol';
import { ForgeDb } from '../src/db/database.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { checkDependencies } from '../src/orchestration/scheduler.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const temps: string[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

function initGitRepo(dir: string, files: Record<string, string> = {}): void {
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'app.js'), 'export const value = 1;\n');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@forge.local'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

interface Harness {
  repo: string;
  db: ForgeDb;
  git: GitService;
  sessions: SessionManager;
  verifier: VerificationEngine;
  orch: OrchestrationService;
  project: Project;
}

async function createHarness(opts: {
  verifyConfig?: Partial<VerifyConfig>;
  enableSimulator?: boolean;
  files?: Record<string, string>;
} = {}): Promise<Harness> {
  const repo = makeTempDir('forge-trust-');
  const binDir = makeTempDir('forge-bin-');
  initGitRepo(repo, opts.files);
  const db = new ForgeDb(':memory:');
  const git = new GitService();
  const sessions = new SessionManager();
  const verifier = new VerificationEngine(git);
  const orch = new OrchestrationService({
    db,
    git,
    sessions,
    verifier,
    binDir,
    apiUrl: 'http://127.0.0.1:0',
    enableSimulator: opts.enableSimulator ?? false,
  });
  const project = await orch.addProject({
    rootPath: repo,
    name: 'trust-demo',
    verifyConfig: {
      typecheckCmd: null,
      testCmd: `node -e "process.exit(0)"`,
      buildCmd: null,
      regressionCmd: null,
      autoVerify: true,
      autoRepair: false,
      maxRepairAttempts: 1,
      ...opts.verifyConfig,
    },
  });
  return { repo, db, git, sessions, verifier, orch, project };
}

async function seedWorktreeTask(h: Harness, opts: {
  title: string;
  ownedPaths: string[];
  filesToWrite?: Record<string, string>;
  dependsOn?: string[];
  acceptanceCriteria?: Task['acceptanceCriteria'];
  providerId?: string;
}): Promise<Task> {
  const now = Date.now();
  const missionId = `m-${Math.random().toString(36).slice(2, 8)}`;
  h.db.upsertMission({
    id: missionId,
    projectId: h.project.id,
    title: 'Trust Mission',
    objective: 'Verify trust guarantees',
    acceptanceCriteria: [],
    status: 'active',
    plannerSource: 'manual',
    maxConcurrent: 2,
    approvedBy: 'human',
    approvedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  const taskId = `t-${Math.random().toString(36).slice(2, 8)}`;
  const wt = await h.git.createWorktree(h.repo, taskId, `forge/${taskId}`, 'main');
  for (const [rel, content] of Object.entries(opts.filesToWrite ?? {})) {
    const full = path.join(wt.worktreePath, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  const task: Task = {
    id: taskId,
    missionId,
    projectId: h.project.id,
    title: opts.title,
    description: opts.title,
    status: 'running',
    priority: 'normal',
    providerId: opts.providerId ?? 'claude',
    dependsOn: opts.dependsOn ?? [],
    ownedPaths: opts.ownedPaths,
    acceptanceCriteria: opts.acceptanceCriteria ?? [],
    worktreeName: wt.worktreeName,
    worktreePath: wt.worktreePath,
    branchName: wt.branchName,
    sessionId: null,
    attempts: 1,
    maxAttempts: 3,
    summary: null,
    error: null,
    latestVerificationId: null,
    mergedAt: null,
    mergedCommit: null,
    createdAt: now,
    updatedAt: now,
  };
  h.db.upsertTask(task);
  return task;
}

const harnesses: Harness[] = [];
afterEach(() => {
  while (harnesses.length) {
    const h = harnesses.pop()!;
    h.orch.close();
    h.db.close();
  }
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

describe('merge snapshot integrity', () => {
  it('blocks merge when an out-of-scope file is added after verification', async () => {
    const h = await createHarness();
    harnesses.push(h);
    const task = await seedWorktreeTask(h, {
      title: 'Update app',
      ownedPaths: ['src/**'],
      filesToWrite: { 'src/app.js': 'export const value = 2;\n' },
    });

    const report = await h.orch.triggerVerification(task.id);
    expect(report.overallStatus).toBe('passed');
    expect(report.contentDigest).toBeTruthy();

    // Post-verification out-of-scope edit
    writeFileSync(path.join(task.worktreePath!, 'outside.js'), 'export const evil = true;\n');

    await expect(
      h.orch.mergeTask(task.id, true, 'merge update', 'reviewer'),
    ).rejects.toThrow(/Worktree content changed since verification/i);

    const freshReport = h.db.getVerification(report.id)!;
    expect(freshReport.stale).toBe(true);
    expect(h.db.getTask(task.id)!.verificationStale).toBe(true);
    expect(existsSync(path.join(h.repo, 'outside.js'))).toBe(false);
  });

  it('blocks merge when an in-scope file is added or modified after verification', async () => {
    const h = await createHarness();
    harnesses.push(h);
    const task = await seedWorktreeTask(h, {
      title: 'Update app',
      ownedPaths: ['src/**'],
      filesToWrite: { 'src/app.js': 'export const value = 2;\n' },
    });

    const report = await h.orch.triggerVerification(task.id);
    expect(report.overallStatus).toBe('passed');

    // Post-verification in-scope addition
    writeFileSync(path.join(task.worktreePath!, 'src/sneaky.js'), 'export const sneaky = true;\n');

    await expect(
      h.orch.mergeTask(task.id, true, 'merge update', 'reviewer', { expectedContentDigest: report.contentDigest! }),
    ).rejects.toThrow(/Worktree content changed since verification/i);

    expect(existsSync(path.join(h.repo, 'src/sneaky.js'))).toBe(false);
  });

  it('blocks merge when the base branch moves after verification', async () => {
    const h = await createHarness();
    harnesses.push(h);
    const task = await seedWorktreeTask(h, {
      title: 'Update app',
      ownedPaths: ['src/**'],
      filesToWrite: { 'src/app.js': 'export const value = 2;\n' },
    });

    const report = await h.orch.triggerVerification(task.id);
    expect(report.overallStatus).toBe('passed');

    // Move main forward
    writeFileSync(path.join(h.repo, 'README.md'), '# Main moved forward\n');
    execFileSync('git', ['add', 'README.md'], { cwd: h.repo });
    execFileSync('git', ['commit', '-m', 'advance main'], { cwd: h.repo });

    await expect(
      h.orch.mergeTask(task.id, true, 'merge update', 'reviewer'),
    ).rejects.toThrow(/Base branch 'main' moved since verification/i);

    expect(h.db.getVerification(report.id)!.stale).toBe(true);
  });

  it('allows merge only when snapshot digest and base commit match', async () => {
    const h = await createHarness();
    harnesses.push(h);
    const task = await seedWorktreeTask(h, {
      title: 'Update app',
      ownedPaths: ['src/**'],
      filesToWrite: { 'src/app.js': 'export const value = 42;\n' },
    });

    const report = await h.orch.triggerVerification(task.id);
    expect(report.overallStatus).toBe('passed');

    await expect(
      h.orch.mergeTask(task.id, true, 'merge update', 'reviewer', { expectedContentDigest: 'deadbeef' }),
    ).rejects.toThrow(/expectedContentDigest/i);

    const merged = await h.orch.mergeTask(task.id, true, 'merge update', 'reviewer', {
      expectedContentDigest: report.contentDigest!,
      expectedBaseCommit: report.baseCommit!,
    });
    expect(merged.task.status).toBe('done');
    expect(merged.commitHash).toBeTruthy();
    expect(readFileSync(path.join(h.repo, 'src', 'app.js'), 'utf8')).toContain('42');
  });
});

describe('incomplete verification and explicit manual sign-off', () => {
  it('marks missing pipeline commands as incomplete, not passed', async () => {
    const h = await createHarness({
      verifyConfig: { typecheckCmd: null, testCmd: null, buildCmd: null, regressionCmd: null },
    });
    harnesses.push(h);
    const task = await seedWorktreeTask(h, {
      title: 'Edit without tests',
      ownedPaths: ['src/**'],
      filesToWrite: { 'src/app.js': 'export const value = 9;\n' },
    });

    const report = await h.orch.triggerVerification(task.id);
    expect(report.overallStatus).toBe('incomplete');
    expect(report.manualSignOffRequired).toBe(true);
    expect((report.incompleteReasons ?? []).join(' ')).toMatch(/No automated pipeline commands/i);

    await expect(h.orch.mergeTask(task.id, true)).rejects.toThrow(/manual sign-off/i);
  });

  it('marks empty diff as incomplete, not passed', async () => {
    const h = await createHarness();
    harnesses.push(h);
    const task = await seedWorktreeTask(h, {
      title: 'No changes made',
      ownedPaths: ['src/**'],
    });

    const report = await h.orch.triggerVerification(task.id);
    expect(report.overallStatus).toBe('incomplete');
    const diffCheck = report.checks.find((c) => c.category === 'diff');
    expect(diffCheck?.status).toBe('incomplete');
  });

  it('marks manual criterion as incomplete, unlocks merge only on digest-bound sign-off, and invalidates sign-off on edit', async () => {
    const h = await createHarness();
    harnesses.push(h);
    const task = await seedWorktreeTask(h, {
      title: 'Manual review task',
      ownedPaths: ['src/**'],
      filesToWrite: { 'src/app.js': 'export const value = 7;\n' },
      acceptanceCriteria: [
        { id: 'c1', text: 'Visual spacing looks clean on desktop', command: null, expectFile: null, status: 'pending' },
      ],
    });

    const report = await h.orch.triggerVerification(task.id);
    expect(report.overallStatus).toBe('incomplete');
    expect(report.checks.find((c) => c.category === 'criterion')?.status).toBe('incomplete');
    expect(h.db.getTask(task.id)!.manualApprovalRequired).toBe(true);

    // Wrong digest rejected
    await expect(
      h.orch.signOffVerification(task.id, { contentDigest: 'wrong-digest', note: 'looks good' }, 'alice'),
    ).rejects.toThrow(/exact contentDigest/i);

    // Exact digest unlocks merge
    const signed = await h.orch.signOffVerification(
      task.id,
      { contentDigest: report.contentDigest!, note: 'Checked manually on desktop' },
      'alice',
    );
    expect(signed.manualSignedOffBy).toBe('alice');
    expect(signed.waivedChecks?.length).toBeGreaterThan(0);

    // Subsequent edit invalidates sign-off and blocks merge
    writeFileSync(path.join(task.worktreePath!, 'src/extra.js'), 'export const extra = 1;\n');
    await expect(h.orch.mergeTask(task.id, true)).rejects.toThrow(/Worktree content changed/i);
    expect(h.db.getVerification(report.id)!.manualSignedOffBy).toBeNull();
    expect(h.db.getVerification(report.id)!.stale).toBe(true);
  });

  it('unlocks merge when manual sign-off matches exact contentDigest and tree is untouched', async () => {
    const h = await createHarness({
      verifyConfig: { typecheckCmd: null, testCmd: null, buildCmd: null, regressionCmd: null },
    });
    harnesses.push(h);
    const task = await seedWorktreeTask(h, {
      title: 'Signed off edit',
      ownedPaths: ['src/**'],
      filesToWrite: { 'src/app.js': 'export const value = 123;\n' },
    });

    const report = await h.orch.triggerVerification(task.id);
    expect(report.overallStatus).toBe('incomplete');

    await h.orch.signOffVerification(
      task.id,
      { contentDigest: report.contentDigest!, note: 'Reviewed diff directly' },
      'bob',
    );
    const merged = await h.orch.mergeTask(task.id, true, 'merge signed off', 'bob');
    expect(merged.task.status).toBe('done');
    expect(readFileSync(path.join(h.repo, 'src', 'app.js'), 'utf8')).toContain('123');
  });
});

describe('invalidation and mutation detection', () => {
  it('invalidates verification when task scope or criteria are edited after verification', async () => {
    const h = await createHarness();
    harnesses.push(h);
    const task = await seedWorktreeTask(h, {
      title: 'Scoped edit',
      ownedPaths: ['src/**'],
      filesToWrite: { 'src/app.js': 'export const value = 5;\n' },
    });

    const report = await h.orch.triggerVerification(task.id);
    expect(report.overallStatus).toBe('passed');
    expect(h.db.getTask(task.id)!.status).toBe('review');

    const updated = await h.orch.updateTask(task.id, { ownedPaths: ['src/app.js', 'docs/**'] }, 'alice');
    expect(updated.verificationStale).toBe(true);
    expect(updated.status).toBe('blocked');
    expect(h.db.getVerification(report.id)!.stale).toBe(true);

    await expect(h.orch.mergeTask(task.id, true)).rejects.toThrow();
  });

  it('invalidates verification if a verification command mutates the worktree', async () => {
    const h = await createHarness({
      verifyConfig: {
        testCmd: `node -e "require('fs').writeFileSync('mutated.tmp', 'oops')"`,
      },
    });
    harnesses.push(h);
    const task = await seedWorktreeTask(h, {
      title: 'Mutating check',
      ownedPaths: ['src/**'],
      filesToWrite: { 'src/app.js': 'export const value = 10;\n' },
    });

    const report = await h.orch.triggerVerification(task.id);
    expect(report.mutatedDuringVerification).toBe(true);
    expect(report.overallStatus).toBe('failed');
    expect(report.stale).toBe(true);
    expect(h.db.getTask(task.id)!.status).toBe('failed');
    await expect(h.orch.mergeTask(task.id, true)).rejects.toThrow();
  });
});

describe('dependency integrity and simulator opt-in', () => {
  it('blocks child task until parent is merged and gives child prerequisite code', async () => {
    const h = await createHarness({ enableSimulator: false });
    harnesses.push(h);

    const { mission } = await h.orch.createMission({
      projectId: h.project.id,
      title: 'Dep Mission',
      objective: 'Parent exports helper consumed by child',
      acceptanceCriteria: [],
      autoPropose: false,
    });
    const parent = await h.orch.addManualTask(mission.id, {
      title: 'Parent helper',
      ownedPaths: ['src/helper.js'],
      providerId: 'claude',
    });
    const child = await h.orch.addManualTask(mission.id, {
      title: 'Child consumer',
      ownedPaths: ['src/consumer.js'],
      dependsOn: [parent.id],
      providerId: 'claude',
    });

    // Mark parent as in 'review' (NOT merged yet)
    const pwt = await h.git.createWorktree(h.repo, parent.id, `forge/${parent.id}`, 'main');
    writeFileSync(path.join(pwt.worktreePath, 'src', 'helper.js'), 'export const greet = () => "hello";\n');
    parent.worktreeName = pwt.worktreeName;
    parent.worktreePath = pwt.worktreePath;
    parent.branchName = pwt.branchName;
    parent.attempts = 1;
    h.db.upsertTask(parent);

    // Approve mission so child is queued (and parent is verified into review)
    h.db.upsertMission({ ...mission, status: 'active', approvedBy: 'human', approvedAt: Date.now() });
    const pReport = await h.orch.triggerVerification(parent.id);
    expect(pReport.overallStatus).toBe('passed');
    expect(h.db.getTask(parent.id)!.status).toBe('review');

    child.status = 'queued';
    h.db.upsertTask(child);

    // tick MUST NOT start child while parent is only in review (unmerged)
    await h.orch.tick(h.project.id);
    expect(h.db.getTask(child.id)!.status).toBe('queued');
    expect(h.db.getTask(child.id)!.worktreePath).toBeNull();

    // Pause mission auto-launch before merging so the test doesn't race against an external CLI spawn
    h.db.upsertMission({ ...mission, status: 'planning' });

    // Now merge parent; verify main has src/helper.js and child can import it from its new worktree
    const merged = await h.orch.mergeTask(parent.id, true, 'merge parent', 'reviewer');
    expect(merged.task.status).toBe('done');
    expect(merged.task.mergedCommit).toBeTruthy();

    // Scheduler now sees dependency satisfied with exact prerequisiteCommit
    const depCheck = checkDependencies(child, new Map([[parent.id, merged.task]]));
    expect(depCheck.satisfied).toBe(true);
    expect(depCheck.prerequisiteCommit).toBe(merged.task.mergedCommit);

    // Verify repo profile and plan preview endpoints/services are wired
    const profile = h.orch.getRepoProfile(h.project.id);
    expect(profile.topLevelDirs).toContain('src');
    const preview = await h.orch.getMissionPlanPreview(mission.id);
    expect(preview.waves.length).toBeGreaterThanOrEqual(1);

    const cwt = await h.git.createWorktree(h.repo, child.id, `forge/${child.id}`, 'main');
    expect(existsSync(path.join(cwt.worktreePath, 'src', 'helper.js'))).toBe(true);
    expect(readFileSync(path.join(cwt.worktreePath, 'src', 'helper.js'), 'utf8')).toContain('greet');
  });

  it('does not silently default manual tasks to simulator', async () => {
    const h = await createHarness({ enableSimulator: true });
    harnesses.push(h);
    const { mission } = await h.orch.createMission({
      projectId: h.project.id,
      title: 'No silent sim',
      objective: 'Verify provider default',
      acceptanceCriteria: [],
      autoPropose: false,
    });
    const task = await h.orch.addManualTask(mission.id, {
      title: 'Manual task without providerId',
      ownedPaths: ['src/**'],
    });
    expect(task.providerId).not.toBe('simulator');
  });
});

describe('scoped file browsing and secret-scan ignores', () => {
  it('lists and reads task files safely while ignoring .git and blocking traversal', async () => {
    const h = await createHarness({
      files: {
        'node_modules/pkg/index.js': 'ignored',
        '.desktop-build/bundle.js': 'ignored',
        'dist/out.js': 'ignored',
      },
    });
    harnesses.push(h);
    const task = await seedWorktreeTask(h, {
      title: 'Browse test',
      ownedPaths: ['src/**'],
      filesToWrite: { 'src/app.js': 'export const value = 2;\n' },
    });

    const files = await h.orch.listTaskFiles(task.id);
    const paths = files.map((f) => f.path);
    expect(paths).toContain('src/app.js');
    expect(paths.some((p) => p.includes('node_modules'))).toBe(false);
    expect(paths.some((p) => p.includes('.desktop-build'))).toBe(false);
    expect(paths.some((p) => p.includes('dist/'))).toBe(false);

    const content = await h.orch.readTaskFile(task.id, 'src/app.js');
    expect(content.inOwnedScope).toBe(true);
    expect(content.content).toContain('value = 2');

    await expect(h.orch.readTaskFile(task.id, '../outside.js')).rejects.toThrow();
    await expect(h.orch.readTaskFile(task.id, '.git/config')).rejects.toThrow();
  });

  it('secret-scan skips generated build dirs while scanning source files', () => {
    const dir = makeTempDir('forge-scan-ignore-');
    const script = fileURLToPath(new URL('../../../scripts/secret-scan.mjs', import.meta.url));
    const fakeKey = 'ghp_' + 'a'.repeat(32);

    mkdirSync(path.join(dir, '.desktop-build'), { recursive: true });
    mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
    mkdirSync(path.join(dir, 'out'), { recursive: true });
    writeFileSync(path.join(dir, '.desktop-build', 'gen.js'), fakeKey);
    writeFileSync(path.join(dir, 'artifacts', 'gen.js'), fakeKey);
    writeFileSync(path.join(dir, 'out', 'gen.js'), fakeKey);

    const ignored = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' });
    expect(ignored.status).toBe(0);

    mkdirSync(path.join(dir, 'src'), { recursive: true });
    writeFileSync(path.join(dir, 'src', 'real.js'), fakeKey);
    const caught = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8' });
    expect(caught.status).toBe(1);
    expect(caught.stderr).toMatch(/GitHub PAT/);
  });
});
