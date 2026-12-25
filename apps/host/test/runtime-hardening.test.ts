import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildAgentBrief, sessionBriefFileName } from '../src/agents/brief.ts';
import { ForgeDb } from '../src/db/database.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { SessionManager, type StartSessionInput } from '../src/runtime/sessionManager.ts';
import { ensureForgeShims } from '../src/runtime/shims.ts';
import { createServer } from '../src/server.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';
import type { Project, Task } from '@forge/protocol';

const temps: string[] = [];
const strayPids = new Set<number>();

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

function forceKillPid(pid: number): void {
  if (!isPidAlive(pid)) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      // Ignore if already exited
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Ignore
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Ignore
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate free port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function createProviderStubBin(commandName: string, scriptBody: string): { binDir: string; restorePath: () => void } {
  const binDir = makeTempDir('forge-stub-bin-');
  const scriptPath = path.join(binDir, `${commandName}-stub.mjs`);
  writeFileSync(scriptPath, scriptBody, 'utf8');

  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, `${commandName}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
  } else {
    const shPath = path.join(binDir, commandName);
    writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
    chmodSync(shPath, 0o755);
  }

  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const prevPath = process.env[pathKey];
  process.env[pathKey] = `${binDir}${path.delimiter}${prevPath ?? ''}`;
  return {
    binDir,
    restorePath: () => {
      if (prevPath === undefined) {
        delete process.env[pathKey];
      } else {
        process.env[pathKey] = prevPath;
      }
    },
  };
}

function initDemoGitRepo(dir: string): void {
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  mkdirSync(path.join(dir, 'test'), { recursive: true });
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'forge-demo-app',
        type: 'module',
        scripts: { test: 'node --test' },
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'src', 'guard.js'),
    'export function checkRateLimit(count, limit = 5) {\n  return count < limit;\n}\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'test', 'guard.test.js'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { checkRateLimit } from '../src/guard.js';",
      '',
      "test('checkRateLimit enforces strict less-than bound', () => {",
      '  assert.equal(checkRateLimit(0, 3), true);',
      '  assert.equal(checkRateLimit(2, 3), true);',
      '  assert.equal(checkRateLimit(3, 3), false);',
      '  assert.equal(checkRateLimit(4), true);',
      '  assert.equal(checkRateLimit(5), false);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@forge.local'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

afterEach(() => {
  for (const pid of strayPids) {
    forceKillPid(pid);
  }
  strayPids.clear();
  while (temps.length) {
    const d = temps.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows handle release delays
    }
  }
});

describe('PR 1 runtime hardening', () => {
  it('isolates per-session brief paths across concurrent sessions and orchestration prompts', async () => {
    const worktree = makeTempDir('forge-brief-wt-');
    const data = makeTempDir('forge-brief-data-');
    const repo = makeTempDir('forge-brief-repo-');
    initDemoGitRepo(repo);

    const stub = createProviderStubBin('claude', 'setInterval(() => {}, 1000);\n');
    const sessions = new SessionManager();
    const binDir = ensureForgeShims(data);

    try {
      const s1Id = 'aaaa1111-1111-4111-8111-111111111111';
      const s2Id = 'bbbb2222-2222-4222-8222-222222222222';
      const s1BriefBody = '# Brief for Session 1\nUnique marker: SESSION_ONE_ONLY\n';

      const s1 = sessions.start({
        sessionId: s1Id,
        projectId: 'proj-1',
        missionId: 'miss-1',
        taskId: 'task-1',
        name: 'claude: session 1',
        providerId: 'claude',
        cwd: worktree,
        worktreeName: 'wt-shared',
        branchName: 'forge/wt-shared',
        briefMarkdown: s1BriefBody,
        oneLinePrompt: `Read .forge/agents/${sessionBriefFileName(s1Id)}`,
        agentToken: 'fa_test_session1',
        apiUrl: 'http://127.0.0.1:4317',
        binDir,
      });
      if (s1.pid) strayPids.add(s1.pid);
      expect(s1.id).toBe(s1Id);
      expect(sessions.isRunning(s1.id)).toBe(true);

      const dummyProject: Project = {
        id: 'proj-1',
        name: 'demo',
        rootPath: worktree,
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
        createdAt: 1,
        updatedAt: 1,
      };
      const dummyTask: Task = {
        id: 'task-22222222',
        missionId: 'miss-1',
        projectId: 'proj-1',
        title: 'Concurrent Task 2',
        description: 'Run concurrently in shared worktree',
        status: 'running',
        priority: 'normal',
        providerId: 'claude',
        dependsOn: [],
        ownedPaths: ['src/guard.js'],
        acceptanceCriteria: [],
        worktreeName: 'wt-shared',
        worktreePath: worktree,
        branchName: 'forge/wt-shared',
        sessionId: null,
        attempts: 1,
        maxAttempts: 3,
        summary: null,
        error: null,
        latestVerificationId: null,
        mergedAt: null,
        mergedCommit: null,
        createdAt: 1,
        updatedAt: 1,
      };

      const s2BriefBody = buildAgentBrief({
        project: dummyProject,
        mission: null,
        task: dummyTask,
        allTasks: [dummyTask],
        context: [],
        messages: [],
        lastVerification: null,
        sessionId: s2Id,
        hookUrl: 'http://127.0.0.1:4317/api/hooks',
      });

      const s2 = sessions.start({
        sessionId: s2Id,
        projectId: 'proj-1',
        missionId: 'miss-1',
        taskId: dummyTask.id,
        name: 'claude: session 2',
        providerId: 'claude',
        cwd: worktree,
        worktreeName: 'wt-shared',
        branchName: 'forge/wt-shared',
        briefMarkdown: s2BriefBody,
        oneLinePrompt: `Read .forge/agents/${sessionBriefFileName(s2Id)}`,
        agentToken: 'fa_test_session2',
        apiUrl: 'http://127.0.0.1:4317',
        binDir,
      });
      if (s2.pid) strayPids.add(s2.pid);

      const agentsDir = path.join(worktree, '.forge', 'agents');
      const s1File = path.join(agentsDir, sessionBriefFileName(s1Id));
      const s2File = path.join(agentsDir, sessionBriefFileName(s2Id));
      const legacyFile = path.join(agentsDir, 'brief.md');

      expect(s2.id).toBe(s2Id);
      expect(s2.briefPath).toBe(s2File);
      expect(existsSync(s2File)).toBe(true);

      const s2Content = readFileSync(s2File, 'utf8');
      expect(s2Content).toContain(`.forge/agents/${sessionBriefFileName(s2Id)}`);
      expect(s2Content).not.toContain('<sessionId8>');

      // Session 1's per-session brief and legacy mirror remain untouched while Session 1 is active
      expect(readFileSync(s1File, 'utf8')).toBe(s1BriefBody);
      expect(readFileSync(legacyFile, 'utf8')).toBe(s1BriefBody);

      await sessions.stopAllAndWait(3000);

      // Verify OrchestrationService.startTaskExecution passes per-session brief path (never brief.md)
      const db = new ForgeDb(':memory:');
      const git = new GitService();
      const orchSessions = new SessionManager();
      const verifier = new VerificationEngine(git);
      const orch = new OrchestrationService({
        db,
        git,
        sessions: orchSessions,
        verifier,
        binDir,
        apiUrl: 'http://127.0.0.1:4317',
        enableSimulator: true,
      });
      const startSpy = vi.spyOn(orchSessions, 'start');

      try {
        const project = await orch.addProject({ rootPath: repo, name: 'brief-orch-test' });
        const { mission } = await orch.createMission({
          projectId: project.id,
          title: 'Brief path test',
          objective: 'Ensure per-session brief path is passed',
          acceptanceCriteria: [],
          autoPropose: false,
        });
        const task = await orch.addManualTask(mission.id, {
          title: 'Guard task',
          providerId: 'claude',
          ownedPaths: ['src/guard.js'],
        });

        const launched = await orch.startTaskExecution(project, mission, task);
        if (launched.pid) strayPids.add(launched.pid);

        expect(startSpy).toHaveBeenCalledTimes(1);
        const startArg = startSpy.mock.calls[0]![0] as StartSessionInput;
        expect(startArg.sessionId).toBeTruthy();
        expect(launched.id).toBe(startArg.sessionId);

        const expectedRel = `.forge/agents/${sessionBriefFileName(launched.id)}`;
        expect(startArg.oneLinePrompt).toContain(expectedRel);
        expect(startArg.oneLinePrompt).not.toContain('.forge/agents/brief.md');
        expect(startArg.briefMarkdown).toContain(expectedRel);
        expect(startArg.briefMarkdown).not.toContain('<sessionId8>');
        expect(startArg.briefMarkdown).toContain('http://127.0.0.1:4317/api/hooks');
      } finally {
        await orch.closeAndWait(3000);
        db.close();
      }
    } finally {
      await sessions.stopAllAndWait(3000);
      stub.restorePath();
    }
  });

  it('terminates both parent and spawned grandchild processes on stopAndWait', async () => {
    const worktree = makeTempDir('forge-tree-wt-');
    const data = makeTempDir('forge-tree-data-');
    const pidFile = path.join(worktree, 'pids.json');

    const parentScript = [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "import path from 'node:path';",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "writeFileSync(path.join(process.cwd(), 'pids.json'), JSON.stringify({ parentPid: process.pid, grandchildPid: child.pid }), 'utf8');",
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n');

    const stub = createProviderStubBin('claude', parentScript);
    const sessions = new SessionManager();
    const binDir = ensureForgeShims(data);
    let parentPid: number | null = null;
    let grandchildPid: number | null = null;

    try {
      const session = sessions.start({
        projectId: 'proj-tree',
        missionId: null,
        taskId: null,
        name: 'claude: process-tree-test',
        providerId: 'claude',
        cwd: worktree,
        worktreeName: null,
        branchName: null,
        briefMarkdown: '# Process tree cleanup test\n',
        oneLinePrompt: 'Run tree test',
        agentToken: 'fa_test_tree',
        apiUrl: 'http://127.0.0.1:0',
        binDir,
      });
      if (session.pid) strayPids.add(session.pid);

      await waitFor(() => existsSync(pidFile), 5000, 25);
      const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { parentPid: number; grandchildPid: number };
      parentPid = pids.parentPid;
      grandchildPid = pids.grandchildPid;
      strayPids.add(parentPid);
      strayPids.add(grandchildPid);

      expect(isPidAlive(parentPid)).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(true);

      const stopped = await sessions.stopAndWait(session.id, 3000);
      expect(stopped).toBe(true);

      await waitFor(() => !isPidAlive(parentPid!) && !isPidAlive(grandchildPid!), 3000, 50);
      expect(isPidAlive(parentPid)).toBe(false);
      expect(isPidAlive(grandchildPid)).toBe(false);
    } finally {
      await sessions.stopAllAndWait(3000);
      if (parentPid) forceKillPid(parentPid);
      if (grandchildPid) forceKillPid(grandchildPid);
      stub.restorePath();
    }
  });

  it('recovers via auto-repair Attempt 2 with failing check context and unique brief path', async () => {
    const repo = makeTempDir('forge-repair-repo-');
    const data = makeTempDir('forge-repair-data-');
    initDemoGitRepo(repo);

    const prevDemoHooks = process.env.FORGE_DEMO_HOOKS;
    process.env.FORGE_DEMO_HOOKS = '0';

    const port = await getFreePort();
    const apiUrl = `http://127.0.0.1:${port}`;
    const db = new ForgeDb(':memory:');
    const git = new GitService();
    const sessions = new SessionManager();
    const verifier = new VerificationEngine(git);
    const binDir = ensureForgeShims(data);
    const orch = new OrchestrationService({
      db,
      git,
      sessions,
      verifier,
      binDir,
      apiUrl,
      enableSimulator: true,
    });
    const server = await createServer({
      orchestration: orch,
      ownerToken: 'owner-repair-test-token-1234567890',
      clientDistDir: path.join(data, 'no-client'),
      port,
    });

    const recordedStarts: StartSessionInput[] = [];
    const origStart = sessions.start.bind(sessions);
    vi.spyOn(sessions, 'start').mockImplementation((input) => {
      recordedStarts.push(input);
      return origStart(input);
    });

    try {
      await server.listen({ host: '127.0.0.1', port });

      const project = await orch.addProject({
        rootPath: repo,
        name: 'repair-demo',
        verifyConfig: {
          testCmd: 'npm test',
          autoVerify: true,
          autoRepair: true,
          maxRepairAttempts: 2,
        },
      });
      const { mission } = await orch.createMission({
        projectId: project.id,
        title: 'Rate limit guard repair',
        objective: 'Implement strict checkRateLimit in src/guard.js',
        acceptanceCriteria: [],
        autoPropose: false,
      });
      const task = await orch.addManualTask(mission.id, {
        title: 'Implement rate limit guard',
        description: 'Implement checkRateLimit strictly inside src/guard.js',
        providerId: 'simulator',
        ownedPaths: ['src/guard.js'],
        acceptanceCriteria: [{ text: 'src/guard.js exists', expectFile: 'src/guard.js' }],
      });

      let verificationDone = false;
      orch.on('changed', (_projectId, reason) => {
        if (reason === 'verification-completed') {
          const current = db.getTask(task.id);
          if (current?.status === 'review' || current?.status === 'failed') {
            verificationDone = true;
          }
        }
      });

      await orch.approveMission(mission.id, 'test-suite');

      await waitFor(() => verificationDone, 25_000, 100);

      const finalTask = db.getTask(task.id)!;
      expect(finalTask.status).toBe('review');
      expect(finalTask.attempts).toBe(2);
      expect(recordedStarts.length).toBe(2);

      const [attempt1, attempt2] = recordedStarts as [StartSessionInput, StartSessionInput];
      expect(attempt1.sessionId).toBeTruthy();
      expect(attempt2.sessionId).toBeTruthy();
      expect(attempt2.sessionId).not.toBe(attempt1.sessionId);

      const attempt2Rel = `.forge/agents/${sessionBriefFileName(attempt2.sessionId!)}`;
      expect(attempt2.oneLinePrompt).toContain('REPAIR ATTEMPT 2');
      expect(attempt2.oneLinePrompt).toContain(attempt2Rel);
      expect(attempt2.oneLinePrompt).not.toContain('.forge/agents/brief.md');

      expect(attempt2.briefMarkdown).toContain('REPAIR REQUIRED');
      expect(attempt2.briefMarkdown).toContain('Previous Verification Failed (Attempt 1)');
      expect(attempt2.briefMarkdown).toContain('[FAILED] Test Suite');
      expect(attempt2.briefMarkdown).toContain(attempt2Rel);
      expect(attempt2.briefMarkdown).not.toContain('<sessionId8>');

      const attempt2DiskPath = path.join(finalTask.worktreePath!, '.forge', 'agents', sessionBriefFileName(attempt2.sessionId!));
      expect(existsSync(attempt2DiskPath)).toBe(true);
      expect(readFileSync(attempt2DiskPath, 'utf8')).toContain('REPAIR REQUIRED');

      const reports = db.listVerifications(project.id).filter((v) => v.taskId === task.id);
      expect(reports.some((r) => r.attempt === 1 && r.overallStatus === 'failed')).toBe(true);
      expect(reports.some((r) => r.attempt === 2 && r.overallStatus === 'passed')).toBe(true);
    } finally {
      if (prevDemoHooks === undefined) {
        delete process.env.FORGE_DEMO_HOOKS;
      } else {
        process.env.FORGE_DEMO_HOOKS = prevDemoHooks;
      }
      await server.close();
      await orch.closeAndWait(3000);
      db.close();
    }
  }, 30_000);
});
