import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ForgeDb } from '../src/db/database.ts';
import { resolveInside } from '../src/fs/pathGuard.ts';
import { GitService } from '../src/git/gitService.ts';
import { detectConflicts } from '../src/orchestration/conflictDetector.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { buildAgentEnv, findSecretPatterns, redactArgs } from '../src/runtime/redact.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { ensureForgeShims } from '../src/runtime/shims.ts';
import { createServer } from '../src/server.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';
import type { Task } from '@forge/protocol';

const temps: string[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

function initGitRepo(dir: string): void {
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'forge-demo-app',
      type: 'module',
      scripts: { test: 'node --test' },
    }),
  );
  writeFileSync(path.join(dir, 'src-app.js'), 'export const ok = true;\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@forge.local'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

afterEach(() => {
  while (temps.length) {
    const d = temps.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('Security & path boundaries', () => {
  it('blocks path traversal and absolute paths', async () => {
    const root = makeTempDir('forge-pg-');
    await expect(resolveInside(root, '../escape.txt')).rejects.toThrow(/may not contain/);
    await expect(resolveInside(root, '/etc/passwd')).rejects.toThrow(/relative/);
    await expect(resolveInside(root, 'foo:stream')).rejects.toThrow(/may not contain/);
  });

  it('strips FORGE_TOKEN and unapproved keys from agent env', () => {
    const fakeKey = 'sk-' + 'synthetic'.repeat(4);
    const env = buildAgentEnv(
      { PATH: '/bin', FORGE_TOKEN: 'secret-owner-token', OPENAI_API_KEY: fakeKey },
      { FORGE_AGENT_TOKEN: 'fa_scoped' },
      false,
    );
    expect(env.FORGE_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.FORGE_AGENT_TOKEN).toBe('fa_scoped');
  });

  it('redacts secret-looking launch arguments and detects secret patterns', () => {
    expect(redactArgs(['--api-key', 'supersecretvalue123'])).toEqual(['--api-key', '[redacted]']);
    expect(findSecretPatterns('token = ghp_' + 'a'.repeat(32))).not.toEqual([]);
  });
});

describe('Conflict-aware coordination', () => {
  it('detects overlapping file ownership and live diff overlaps', () => {
    const base: Task = {
      id: 't1', missionId: 'm1', projectId: 'p1', title: 'Task A', description: '', status: 'queued',
      priority: 'high', providerId: 'simulator', dependsOn: [], ownedPaths: ['src/auth'],
      acceptanceCriteria: [], worktreeName: null, worktreePath: null, branchName: null,
      sessionId: null, attempts: 0, maxAttempts: 3, summary: null, error: null,
      latestVerificationId: null, mergedAt: null, mergedCommit: null, createdAt: 1, updatedAt: 1,
    };
    const second: Task = { ...base, id: 't2', title: 'Task B', ownedPaths: ['src/auth/login.ts'] };
    const conflicts = detectConflicts([base, second]);
    expect(conflicts.some((c) => c.kind === 'file-ownership')).toBe(true);

    // Serializing resolves the ownership conflict
    const serialized = detectConflicts([base, { ...second, dependsOn: ['t1'] }]);
    expect(serialized.some((c) => c.kind === 'file-ownership')).toBe(false);
  });
});

describe('Git worktrees, independent verification & explicit merge gate', () => {
  it('runs verification outside agent, enforces scope, and requires explicit merge confirmation', async () => {
    const repo = makeTempDir('forge-repo-');
    const data = makeTempDir('forge-data-');
    initGitRepo(repo);

    const db = new ForgeDb(':memory:');
    const git = new GitService();
    const sessions = new SessionManager();
    const verifier = new VerificationEngine(git);
    const binDir = ensureForgeShims(data);
    const orch = new OrchestrationService({
      db, git, sessions, verifier, binDir, apiUrl: 'http://127.0.0.1:0', enableSimulator: true,
    });

    try {
      const project = await orch.addProject({ rootPath: repo, name: 'demo' });
      const { mission, tasks } = await orch.createMission({
        projectId: project.id,
        title: 'Add auth guard',
        objective: 'Implement guard in src/guard.js',
        acceptanceCriteria: ['Guard created'],
        autoPropose: true,
      });
      expect(mission.status).toBe('awaiting-approval');
      expect(tasks.length).toBeGreaterThanOrEqual(2);

      // Manually create a scoped worktree change and verify
      const targetTask = tasks[0]!;
      const wt = await git.createWorktree(repo, 'test-wt', 'forge/test-wt', 'main');
      writeFileSync(path.join(wt.worktreePath, 'guard.js'), 'export const x = 1;\n');
      targetTask.worktreeName = wt.worktreeName;
      targetTask.worktreePath = wt.worktreePath;
      targetTask.branchName = wt.branchName;
      targetTask.ownedPaths = ['guard.js'];
      targetTask.acceptanceCriteria = [];
      targetTask.attempts = 1;
      db.upsertTask(targetTask);

      const report = await orch.triggerVerification(targetTask.id, 'test-suite');
      expect(report.overallStatus).toBe('passed');
      expect(report.scopeViolations).toEqual([]);

      // Merge must fail without explicit confirm=true
      await expect(orch.mergeTask(targetTask.id, false)).rejects.toThrow(/confirmation/i);

      // Merge succeeds with explicit confirm=true
      const merged = await orch.mergeTask(targetTask.id, true, 'merge: guard');
      expect(merged.task.status).toBe('done');
      expect(merged.commitHash).toBeTruthy();

      // Scope violation must fail verification and route task back to repair
      const secondTask = tasks[1]!;
      const wt2 = await git.createWorktree(repo, 'scope-wt', 'forge/scope-wt', 'main');
      writeFileSync(path.join(wt2.worktreePath, 'unauthorized.js'), 'export const bad = true;\n');
      secondTask.worktreeName = wt2.worktreeName;
      secondTask.worktreePath = wt2.worktreePath;
      secondTask.branchName = wt2.branchName;
      secondTask.ownedPaths = ['docs/contract.md'];
      secondTask.acceptanceCriteria = [];
      secondTask.attempts = 1;
      db.upsertTask(secondTask);

      const failReport = await orch.triggerVerification(secondTask.id, 'test-suite');
      expect(failReport.overallStatus).toBe('failed');
      expect(failReport.scopeViolations).toEqual(['unauthorized.js']);
      expect(db.getTask(secondTask.id)?.status).toBe('repair');
    } finally {
      orch.close();
      db.close();
    }
  });

  it('enforces strict auth separation and security headers on HTTP API', async () => {
    const data = makeTempDir('forge-srv-');
    const db = new ForgeDb(':memory:');
    const git = new GitService();
    const sessions = new SessionManager();
    const verifier = new VerificationEngine(git);
    const orch = new OrchestrationService({
      db, git, sessions, verifier, binDir: ensureForgeShims(data), apiUrl: 'http://127.0.0.1:0', enableSimulator: true,
    });
    const ownerToken = 'owner-test-token-1234567890';
    const server = await createServer({ orchestration: orch, ownerToken, clientDistDir: path.join(data, 'none') });

    try {
      const health = await server.inject({ method: 'GET', url: '/api/health' });
      expect(health.statusCode).toBe(200);
      expect(health.headers['x-frame-options']).toBe('DENY');
      expect(String(health.headers['content-security-policy'])).toContain("frame-ancestors 'none'");

      const unauth = await server.inject({ method: 'GET', url: '/api/snapshot' });
      expect(unauth.statusCode).toBe(401);

      // Owner token is refused on scoped agent routes
      const crossUse = await server.inject({
        method: 'GET',
        url: '/api/agent/me',
        headers: { 'x-forge-agent-token': ownerToken },
      });
      expect(crossUse.statusCode).toBe(401);

      // Valid owner token works on /api/snapshot
      const ok = await server.inject({
        method: 'GET',
        url: '/api/snapshot',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      expect(ok.statusCode).toBe(200);
    } finally {
      await server.close();
      orch.close();
      db.close();
    }
  });
});
