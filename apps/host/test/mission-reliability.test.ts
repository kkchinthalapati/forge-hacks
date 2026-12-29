import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ForgeDb } from '../src/db/database.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { resolveExecutable } from '../src/runtime/resolveExecutable.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { ensureForgeShims } from '../src/runtime/shims.ts';
import { canonicalizePathForCompare, createServer } from '../src/server.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

function initGitRepo(dir: string): void {
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'mission-rel-demo', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
    'utf8',
  );
  writeFileSync(path.join(dir, 'src', 'app.js'), 'export const value = 1;\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'FORGE Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@forge.local'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
}

function isolatePath(): () => void {
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const prevPath = process.env[pathKey];
  const gitExe = resolveExecutable('git');
  const dirs = [
    path.dirname(process.execPath),
    ...(gitExe ? [path.dirname(gitExe)] : []),
    ...(process.platform === 'win32'
      ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')]
      : ['/usr/bin', '/bin']),
  ];
  process.env[pathKey] = [...new Set(dirs.filter(Boolean))].join(path.delimiter);
  return () => {
    if (prevPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = prevPath;
  };
}

async function startMockServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanups.push(close);
  return { url: `http://127.0.0.1:${port}`, close };
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, intervalMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function setupHost(enableSimulator = true) {
  const dataDir = makeTempDir('forge-rel-data-');
  const repoDir = makeTempDir('forge-rel-repo-');
  initGitRepo(repoDir);

  const db = new ForgeDb(':memory:');
  const git = new GitService();
  const sessions = new SessionManager();
  const verifier = new VerificationEngine(git);
  const binDir = ensureForgeShims(dataDir);
  const ownerToken = 'owner-rel-test-token-synthetic-0002';
  const orch = new OrchestrationService({
    db,
    git,
    sessions,
    verifier,
    binDir,
    apiUrl: 'http://127.0.0.1:0',
    enableSimulator,
  });
  const server = await createServer({
    orchestration: orch,
    ownerToken,
    clientDistDir: path.join(dataDir, 'nonexistent-dist'),
    dataDir,
  });

  cleanups.push(async () => {
    await server.close();
    await orch.closeAndWait(3000);
    db.close();
  });

  const project = await orch.addProject({
    rootPath: repoDir,
    name: 'reliability-demo',
    verifyConfig: {
      typecheckCmd: null,
      testCmd: 'node -e "process.exit(0)"',
      buildCmd: null,
      regressionCmd: null,
      autoVerify: true,
      autoRepair: false,
      maxRepairAttempts: 1,
    },
  });

  return { dataDir, repoDir, db, git, sessions, orch, server, ownerToken, project };
}

afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch {
      // Best-effort cleanup
    }
  }
  while (temps.length) {
    try {
      rmSync(temps.pop()!, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    } catch {
      // Ignore transient Windows locks
    }
  }
});

describe('Mission reliability & verification hardening', () => {
  it('immediately invalidates verification when a worktree file is saved via Workbench and blocks stale merge until re-verified', async () => {
    const restorePath = isolatePath();
    cleanups.push(restorePath);

    const h = await setupHost(true);
    const { mission } = await h.orch.createMission({
      projectId: h.project.id,
      title: 'Workbench Invalidation',
      objective: 'Verify Workbench save invalidates verification',
      acceptanceCriteria: [],
      autoPropose: false,
    });
    const task = await h.orch.addManualTask(mission.id, {
      title: 'Edit app.js',
      ownedPaths: ['src/**'],
      providerId: 'simulator',
    });

    // Seed worktree and verify
    const wt = await h.git.createWorktree(h.repoDir, task.id, `forge/${task.id}`, 'main');
    writeFileSync(path.join(wt.worktreePath, 'src', 'app.js'), 'export const value = 2;\n', 'utf8');
    h.db.upsertTask({
      ...task,
      status: 'running',
      worktreeName: wt.worktreeName,
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      attempts: 1,
    });

    const report = await h.orch.triggerVerification(task.id);
    expect(report.overallStatus).toBe('passed');
    expect(h.db.getTask(task.id)?.status).toBe('review');
    expect(h.db.getTask(task.id)?.verificationStale).toBe(false);

    // Verify canonicalizePathForCompare normalizes slashes, trailing slashes, and Windows case/short-path differences
    const altWorktreePath = `${wt.worktreePath.replace(/\\/g, '/')}/`;
    expect(canonicalizePathForCompare(altWorktreePath)).toBe(canonicalizePathForCompare(wt.worktreePath));
    if (process.platform === 'win32') {
      expect(canonicalizePathForCompare(wt.worktreePath.toUpperCase())).toBe(canonicalizePathForCompare(wt.worktreePath.toLowerCase()));
    }

    // Save a file in the task's worktree via Workbench route (using slash-normalized worktreePath)
    const writeRes = await h.server.inject({
      method: 'PUT',
      url: '/api/workbench/files/write',
      headers: { authorization: `Bearer ${h.ownerToken}` },
      payload: {
        projectId: h.project.id,
        worktreePath: altWorktreePath,
        path: 'src/app.js',
        content: 'export const value = 999;\n',
      },
    });
    expect(writeRes.statusCode).toBe(200);

    // Verification must be immediately marked stale and task moved out of review
    const afterSave = h.db.getTask(task.id)!;
    expect(afterSave.verificationStale).toBe(true);
    expect(afterSave.status).toBe('blocked');
    expect(h.db.getVerification(report.id)?.stale).toBe(true);

    // Stale merge MUST be blocked
    await expect(h.orch.mergeTask(task.id, true, 'stale merge attempt', 'host')).rejects.toThrow();

    // Re-verifying clears staleness and unlocks merge
    const freshReport = await h.orch.triggerVerification(task.id);
    expect(freshReport.overallStatus).toBe('passed');
    const merged = await h.orch.mergeTask(task.id, true, 'fresh merge', 'host', {
      expectedContentDigest: freshReport.contentDigest!,
      expectedBaseCommit: freshReport.baseCommit!,
    });
    expect(merged.task.status).toBe('done');
    expect(readFileSync(path.join(h.repoDir, 'src', 'app.js'), 'utf8')).toContain('999');
  });

  it('stopTask() awaits active session teardown before returning and allows immediate retry/harness switch', async () => {
    const restorePath = isolatePath();
    cleanups.push(restorePath);

    let mode: 'hang' | 'finish' = 'hang';
    const mock = await startMockServer((req, _body, res) => {
      if (req.url === '/v1/chat/completions') {
        if (mode === 'hang') return; // Hold connection open until AbortController cancels
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Recovered cleanly.',
                  tool_calls: [
                    {
                      id: 'c1',
                      type: 'function',
                      function: {
                        name: 'write_file',
                        arguments: JSON.stringify({ path: 'src/app.js', content: 'export const value = 77;\n' }),
                      },
                    },
                    {
                      id: 'c2',
                      type: 'function',
                      function: { name: 'finish_task', arguments: JSON.stringify({ summary: 'Done after retry' }) },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const h = await setupHost(true);
    await h.server.inject({
      method: 'PUT',
      url: '/api/providers/openai-api/config',
      headers: { authorization: `Bearer ${h.ownerToken}` },
      payload: { apiKey: 'forge-rel-test-key-001', baseUrl: `${mock.url}/v1`, defaultModel: 'gpt-4.1-mini' },
    });

    const { mission } = await h.orch.createMission({
      projectId: h.project.id,
      title: 'Stop & Retry Mission',
      objective: 'Verify stopTask awaits teardown',
      acceptanceCriteria: [],
      autoPropose: false,
    });
    const task = await h.orch.addManualTask(mission.id, {
      title: 'Stoppable API task',
      ownedPaths: ['src/**'],
      providerId: 'openai-api',
    });

    await h.orch.approveMission(mission.id, 'host');
    await waitFor(() => {
      const t = h.db.getTask(task.id);
      return Boolean(t?.status === 'running' && t.sessionId && h.sessions.isRunning(t.sessionId));
    });

    const runningSessionId = h.db.getTask(task.id)!.sessionId!;
    const stopped = await h.orch.stopTask(task.id, 'host');
    expect(stopped.status).toBe('cancelled');
    // Teardown must already be complete when stopTask resolves
    expect(h.sessions.isRunning(runningSessionId)).toBe(false);

    // Immediate retry recovers cleanly
    mode = 'finish';
    await h.orch.retryTask(task.id, 'openai-api', 'host');
    await waitFor(() => h.db.getTask(task.id)?.status === 'review', 15_000);
    expect(h.db.getTask(task.id)?.status).toBe('review');
  });

  it('enforces dependency handoff chain (Task A -> Task B) and delivers Task A output into Task B worktree', async () => {
    const restorePath = isolatePath();
    cleanups.push(restorePath);

    const mock = await startMockServer((req, _body, res) => {
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Creating Task B consumer.',
                  tool_calls: [
                    {
                      id: 'cb1',
                      type: 'function',
                      function: {
                        name: 'write_file',
                        arguments: JSON.stringify({ path: 'src/consumer.js', content: 'import { base } from "./base.js"; export const out = base + 1;\n' }),
                      },
                    },
                    {
                      id: 'cb2',
                      type: 'function',
                      function: { name: 'finish_task', arguments: JSON.stringify({ summary: 'Task B done' }) },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const h = await setupHost(true);
    await h.server.inject({
      method: 'PUT',
      url: '/api/providers/openai-api/config',
      headers: { authorization: `Bearer ${h.ownerToken}` },
      payload: { apiKey: 'forge-rel-dep-key-002', baseUrl: `${mock.url}/v1`, defaultModel: 'gpt-4.1-mini' },
    });

    const { mission } = await h.orch.createMission({
      projectId: h.project.id,
      title: 'Dependency Chain Mission',
      objective: 'Task B depends on Task A',
      acceptanceCriteria: [],
      autoPropose: false,
    });
    const taskA = await h.orch.addManualTask(mission.id, {
      title: 'Task A base',
      ownedPaths: ['src/base.js'],
      providerId: 'openai-api',
    });
    const taskB = await h.orch.addManualTask(mission.id, {
      title: 'Task B consumer',
      ownedPaths: ['src/consumer.js'],
      dependsOn: [taskA.id],
      providerId: 'openai-api',
    });

    // Seed Task A in review (not yet merged) and activate mission
    const wtA = await h.git.createWorktree(h.repoDir, taskA.id, `forge/${taskA.id}`, 'main');
    writeFileSync(path.join(wtA.worktreePath, 'src', 'base.js'), 'export const base = 41;\n', 'utf8');
    h.db.upsertTask({
      ...taskA,
      status: 'running',
      worktreeName: wtA.worktreeName,
      worktreePath: wtA.worktreePath,
      branchName: wtA.branchName,
      attempts: 1,
    });
    const reportA = await h.orch.triggerVerification(taskA.id);
    expect(reportA.overallStatus).toBe('passed');

    h.db.upsertMission({ ...mission, status: 'active', approvedBy: 'host', approvedAt: Date.now() });
    h.db.upsertTask({ ...taskB, status: 'queued' });

    // Task B MUST stay queued while Task A is unmerged
    await h.orch.tick(h.project.id);
    expect(h.db.getTask(taskB.id)?.status).toBe('queued');
    expect(h.db.getTask(taskB.id)?.worktreePath).toBeNull();

    // Merge Task A -> automatically unblocks and runs Task B with Task A's file in its worktree
    const mergedA = await h.orch.mergeTask(taskA.id, true, 'merge Task A', 'host', {
      expectedContentDigest: reportA.contentDigest!,
      expectedBaseCommit: reportA.baseCommit!,
    });
    expect(mergedA.task.status).toBe('done');

    await waitFor(() => h.db.getTask(taskB.id)?.status === 'review', 15_000);
    const doneB = h.db.getTask(taskB.id)!;
    expect(doneB.prerequisiteCommit).toBe(mergedA.commitHash);
    expect(existsSync(path.join(doneB.worktreePath!, 'src', 'base.js'))).toBe(true);
    expect(existsSync(path.join(doneB.worktreePath!, 'src', 'consumer.js'))).toBe(true);
  });

  it('fails a task visibly when its verification cannot run, so it can be retried', async () => {
    const h = await setupHost(true);
    const { mission } = await h.orch.createMission({
      projectId: h.project.id,
      title: 'Unverifiable',
      objective: 'Lose the worktree',
      acceptanceCriteria: [],
      autoPropose: false,
    });
    const task = await h.orch.addManualTask(mission.id, { title: 'Vanishing worktree', ownedPaths: ['src/**'] });
    h.db.upsertTask({ ...task, status: 'running', worktreeName: 'gone', worktreePath: path.join(h.repoDir, 'gone') });

    await expect(h.orch.triggerVerification(task.id)).rejects.toThrow();
    expect(h.db.getTask(task.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('Verification could not run'),
    });
    // The lock is released too: a second attempt reaches the same error rather than "already running".
    await expect(h.orch.triggerVerification(task.id)).rejects.not.toThrow(/already running/);
  });

  it('checks a task again when a sibling merge moves main during its verification', async () => {
    const h = await setupHost(true);
    const script = path.join(h.dataDir, 'check.cjs');
    const marker = path.join(h.dataDir, 'merged-once');
    writeFileSync(script, `
      const fs = require('fs');
      if (fs.existsSync(${JSON.stringify(marker)})) process.exit(0);
      fs.writeFileSync(${JSON.stringify(marker)}, '');
      require('child_process').execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', 'commit', '--allow-empty', '-m', 'sibling'], { cwd: ${JSON.stringify(h.repoDir)} });
    `);
    const project = h.db.getProject(h.project.id)!;
    h.db.upsertProject({ ...project, verifyConfig: { ...project.verifyConfig, testCmd: `node "${script}"` } });

    const { mission } = await h.orch.createMission({
      projectId: h.project.id, title: 'Parallel merge', objective: 'Merge during a check', acceptanceCriteria: [], autoPropose: false,
    });
    const task = await h.orch.addManualTask(mission.id, { title: 'Edit app.js', ownedPaths: ['src/**'], providerId: 'simulator' });
    const wt = await h.git.createWorktree(h.repoDir, task.id, `forge/${task.id}`, 'main');
    writeFileSync(path.join(wt.worktreePath, 'src', 'app.js'), 'export const value = 3;\n', 'utf8');
    h.db.upsertTask({ ...task, status: 'running', attempts: 1, ...wt });

    const report = await h.orch.triggerVerification(task.id);
    expect(report.mutatedDuringVerification).toBe(false);
    expect(report.stale).toBe(false);
    expect(report.overallStatus).not.toBe('failed');
    expect(h.db.getTask(task.id)?.status).toBe('review');
  }, 60_000);

  it('addManualTask() does not hardcode an unavailable claude provider when providerId is omitted', async () => {
    const restorePath = isolatePath();
    cleanups.push(restorePath);
    // A developer's own API keys would otherwise make a provider ready.
    for (const key of Object.keys(process.env).filter((k) => k.endsWith('_API_KEY'))) {
      const value = process.env[key];
      delete process.env[key];
      cleanups.push(() => {
        process.env[key] = value;
      });
    }

    const h = await setupHost(true);
    await h.orch.refreshProviders(false);

    const { mission } = await h.orch.createMission({
      projectId: h.project.id,
      title: 'Provider Default Mission',
      objective: 'Verify honest default provider',
      acceptanceCriteria: [],
      autoPropose: false,
    });

    // With no CLIs on PATH and no API keys saved, default must be unassigned (never hardcoded 'claude' or 'simulator')
    const unassignedTask = await h.orch.addManualTask(mission.id, {
      title: 'Unassigned manual task',
      ownedPaths: ['src/**'],
    });
    expect(unassignedTask.providerId).toBe('unassigned');

    // Once an API provider is configured, addManualTask picks the ready API provider automatically
    await h.server.inject({
      method: 'PUT',
      url: '/api/providers/openai-api/config',
      headers: { authorization: `Bearer ${h.ownerToken}` },
      payload: { apiKey: 'forge-rel-default-key-003', defaultModel: 'gpt-4.1-mini' },
    });
    const readyTask = await h.orch.addManualTask(mission.id, {
      title: 'Auto-assigned API task',
      ownedPaths: ['src/**'],
    });
    expect(readyTask.providerId).toBe('openai-api');
  });
});
