import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ForgeDb } from '../src/db/database.ts';
import { GitService } from '../src/git/gitService.ts';
import * as gitRunner from '../src/git/run.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length) cleanups.pop()!();
});

function gitAt(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Two tasks whose branches both start from the first commit on main. */
async function siblings(opts: { testCmd?: string; autocrlf?: boolean } = {}) {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'forge-siblings-'));
  cleanups.push(() => rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }));
  const main = (...args: string[]) => gitAt(repo, ...args);
  main('init', '-b', 'main');
  main('config', 'user.name', 'Test');
  main('config', 'user.email', 'test@forge.local');
  main('config', 'core.autocrlf', String(Boolean(opts.autocrlf)));
  writeFileSync(path.join(repo, 'shared.txt'), opts.autocrlf ? 'one\r\ntwo\r\n' : 'one\ntwo\n');
  main('add', '.');
  main('commit', '-m', 'base');

  const db = new ForgeDb(':memory:');
  const git = new GitService();
  const orch = new OrchestrationService({
    git, db, verifier: new VerificationEngine(git), sessions: new SessionManager(),
    binDir: path.join(repo, '.forge', 'bin'), apiUrl: 'http://127.0.0.1:0', enableSimulator: false,
  });
  cleanups.push(() => { orch.close(); db.close(); });
  const project = await orch.addProject({
    rootPath: repo, name: 'siblings',
    verifyConfig: {
      testCmd: opts.testCmd ?? 'node -e "process.exit(0)"', typecheckCmd: null, buildCmd: null, regressionCmd: null,
      autoVerify: true, autoRepair: false, maxRepairAttempts: 1,
    },
  });
  const now = Date.now();
  db.upsertMission({
    id: 'm', projectId: project.id, title: 'Siblings', objective: 'Parallel', acceptanceCriteria: [],
    status: 'active', plannerSource: 'manual', maxConcurrent: 2, approvedBy: 'human', approvedAt: now, createdAt: now, updatedAt: now,
  });
  const add = async (id: string, file: string, body: string) => {
    const wt = await git.createWorktree(repo, id, `forge/${id}`, 'main');
    writeFileSync(path.join(wt.worktreePath, file), body);
    db.upsertTask({
      ...wt, id, missionId: 'm', projectId: project.id, title: `Task ${id}`, description: '', status: 'running',
      priority: 'normal', providerId: 'claude', dependsOn: [], ownedPaths: [file], acceptanceCriteria: [], sessionId: null,
      attempts: 1, maxAttempts: 3, summary: null, error: null, latestVerificationId: null, mergedAt: null, mergedCommit: null,
      createdAt: now, updatedAt: now,
    });
    return wt;
  };
  return { repo, main, db, git, orch, add };
}

describe('parallel sibling merges', () => {
  it('re-verifies a sibling on the merged base and publishes that exact tree', async () => {
    const h = await siblings();
    await h.add('a', 'a.txt', 'a\n');
    await h.add('b', 'b.txt', 'b\n');
    await h.orch.triggerVerification('a');
    await h.orch.triggerVerification('b');
    await h.orch.mergeTask('a', true);
    await expect(h.orch.mergeTask('b', true)).rejects.toThrow(/moved since verification/);

    const report = await h.orch.triggerVerification('b');
    expect(report).toMatchObject({ overallStatus: 'passed', baseCommit: h.main('rev-parse', 'main'), changedFiles: ['b.txt'] });
    await h.orch.mergeTask('b', true);
    expect(h.main('rev-parse', 'main^{tree}')).toBe(h.main('rev-parse', `${report.headCommit}^{tree}`));
    expect(h.main('ls-files').split('\n')).toEqual(['a.txt', 'b.txt', 'shared.txt']);
    expect(h.main('status', '--porcelain')).toBe('');
  });

  it('fails a sibling that only breaks together with the task merged before it', async () => {
    const h = await siblings({
      testCmd: `node -e "const f=require('fs');process.exit(f.existsSync('a.txt')&&f.existsSync('b.txt')?1:0)"`,
    });
    await h.add('a', 'a.txt', 'a\n');
    await h.add('b', 'b.txt', 'b\n');
    expect((await h.orch.triggerVerification('b')).overallStatus).toBe('passed');
    await h.orch.triggerVerification('a');
    const merged = await h.orch.mergeTask('a', true);
    expect((await h.orch.triggerVerification('b')).overallStatus).toBe('failed');
    await expect(h.orch.mergeTask('b', true)).rejects.toThrow();
    expect(h.main('rev-parse', 'main')).toBe(merged.commitHash);
  });

  it('hands a conflicting base to a person and never commits conflict markers', async () => {
    const h = await siblings();
    await h.add('a', 'shared.txt', 'one\nfrom a\n');
    const b = await h.add('b', 'shared.txt', 'one\nfrom b\n');
    const file = path.join(b.worktreePath, 'shared.txt');
    await h.orch.triggerVerification('a');
    await h.orch.triggerVerification('b');
    await h.orch.mergeTask('a', true);
    const head = gitAt(b.worktreePath, 'rev-parse', 'HEAD');

    await expect(h.orch.triggerVerification('b')).rejects.toThrow(/conflicts in shared\.txt/);
    expect(h.db.getTask('b')).toMatchObject({ status: 'failed', error: expect.stringContaining('conflicts in shared.txt') });
    expect(gitAt(b.worktreePath, 'rev-parse', 'HEAD')).toBe(head);
    expect(gitAt(b.worktreePath, 'status', '--porcelain')).toBe('');

    // A person starts the merge but verifies before resolving it.
    expect(() => gitAt(b.worktreePath, 'merge', 'main')).toThrow();
    await expect(h.orch.triggerVerification('b')).rejects.toThrow(/Unresolved merge conflict in shared\.txt/);
    expect(gitAt(b.worktreePath, 'rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(file, 'utf8')).toContain('<<<<<<<');

    writeFileSync(file, 'one\nfrom a and b\n');
    gitAt(b.worktreePath, 'add', 'shared.txt');
    expect((await h.orch.triggerVerification('b')).overallStatus).toBe('passed');
    await h.orch.mergeTask('b', true);
    expect(readFileSync(path.join(h.repo, 'shared.txt'), 'utf8')).toBe('one\nfrom a and b\n');
  });

  it('merges CRLF checkouts whose files were only touched, and ignores FORGE metadata', async () => {
    const h = await siblings({ autocrlf: true });
    const a = await h.add('a', 'shared.txt', 'one\r\ntwo\r\nthree\r\n');
    await h.orch.triggerVerification('a');
    expect(h.main('ls-files', '--eol')).toMatch(/i\/lf\s+w\/crlf/);
    utimesSync(path.join(h.repo, 'shared.txt'), new Date(0), new Date(0));
    utimesSync(path.join(a.worktreePath, 'shared.txt'), new Date(0), new Date(0));
    // Even if the exclude entry is lost, FORGE's own files are not a task change.
    writeFileSync(path.join(h.repo, '.git', 'info', 'exclude'), '');
    mkdirSync(path.join(a.worktreePath, '.forge'), { recursive: true });
    writeFileSync(path.join(a.worktreePath, '.forge', 'brief.md'), 'brief');
    await h.orch.mergeTask('a', true);
    expect(h.main('show', 'main:shared.txt').split('\n')).toHaveLength(3);
    expect(readFileSync(path.join(h.repo, 'shared.txt'), 'utf8')).toContain('three');
  });

  it('keeps the evidence valid when the main checkout has unrelated edits', async () => {
    const h = await siblings();
    await h.add('a', 'a.txt', 'a\n');
    const report = await h.orch.triggerVerification('a');
    writeFileSync(path.join(h.repo, 'notes.txt'), 'mine');
    await expect(h.orch.mergeTask('a', true)).rejects.toThrow(/uncommitted changes \(notes\.txt\)/);
    expect(h.db.getVerification(report.id)?.stale).toBe(false);
    rmSync(path.join(h.repo, 'notes.txt'));
    expect((await h.orch.mergeTask('a', true)).task.status).toBe('done');
  });

  it('waits for an editor that briefly holds the index lock after publication', async () => {
    const h = await siblings();
    await h.add('a', 'a.txt', 'a\n');
    await h.orch.triggerVerification('a');
    const lock = path.join(h.repo, '.git', 'index.lock');
    const run = gitRunner.runGit;
    vi.spyOn(gitRunner, 'runGit').mockImplementation((cwd, args, options) => {
      if (args[0] === 'update-ref') {
        writeFileSync(lock, '');
        setTimeout(() => rmSync(lock, { force: true }), 700);
      }
      return run(cwd, args, options);
    });
    expect((await h.orch.mergeTask('a', true)).task.status).toBe('done');
    expect(existsSync(path.join(h.repo, 'a.txt'))).toBe(true);
    expect(h.main('status', '--porcelain')).toBe('');
  });
});
