import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PreviewCommandDiscovery, PreviewFeedbackResponse, PreviewSession, VerificationReport } from '@forge/protocol';
import { buildAgentBrief } from '../src/agents/brief.ts';
import { RoomManager } from '../src/collab/index.ts';
import { ForgeDb } from '../src/db/database.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { detectPreviewCommands, PreviewError, PreviewManager, validateCustomCommand } from '../src/preview/previewManager.ts';
import { SessionManager, shouldCloseStdinOnSpawn } from '../src/runtime/sessionManager.ts';
import { ensureForgeShims } from '../src/runtime/shims.ts';
import { createServer } from '../src/server.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const temps: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function initGitRepo(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@forge.local'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'FORGE Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
}

async function waitForListeningUrl(getPreview: () => Promise<PreviewSession | null>, timeoutMs = 10000): Promise<PreviewSession> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const p = await getPreview();
    if (p && p.status === 'failed') {
      throw new Error(`Preview failed: ${p.error ?? p.logs}`);
    }
    // "running" means the port accepts connections; the log check confirms which server answered.
    // Static previews announce readiness on stdout, which can arrive later.
    if (p?.url && p.status === 'running' && p.logs.includes('listening on http://127.0.0.1:')) {
      try {
        const response = await fetch(p.url, { signal: AbortSignal.timeout(1000) });
        if (response.ok) return p;
      } catch {
        // The listener is not ready yet.
      }
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('Timed out waiting for preview URL');
}

function occupyPort(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });
  });
}

function isPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    sock.setTimeout(350);
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('timeout', () => {
      sock.destroy();
      resolve(false);
    });
    sock.once('error', () => {
      sock.destroy();
      resolve(false);
    });
  });
}

afterEach(async () => {
  while (temps.length) {
    // Async, so an exited child can be reaped while we wait; until then Windows keeps the folder locked.
    await rm(temps.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

describe('preview command detection & validation', () => {
  it('detects runnable web commands for web repos and non-web fallback for library repos', () => {
    const webDir = makeTempDir('forge-preview-web-');
    writeFileSync(path.join(webDir, 'package.json'), JSON.stringify({
      name: 'web-app',
      scripts: { dev: 'vite --port 5173', test: 'vitest run' },
    }));
    writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><html><body><h1>Hello FORGE</h1></body></html>');

    const webDiscovery = detectPreviewCommands(webDir);
    expect(webDiscovery.projectKind).toBe('web');
    expect(webDiscovery.candidates.some((c) => c.source === 'package-json' && c.id === 'pkg:dev')).toBe(true);
    expect(webDiscovery.candidates.some((c) => c.source === 'static-html')).toBe(true);
    expect(webDiscovery.fallbackMessage).toBeNull();

    const libDir = makeTempDir('forge-preview-lib-');
    writeFileSync(path.join(libDir, 'package.json'), JSON.stringify({
      name: 'math-lib',
      scripts: { test: 'node --test', build: 'tsc' },
    }));
    writeFileSync(path.join(libDir, 'index.js'), 'export const add = (a, b) => a + b;\n');

    const libDiscovery = detectPreviewCommands(libDir);
    expect(libDiscovery.projectKind).toBe('non-web');
    expect(libDiscovery.candidates).toEqual([]);
    expect(libDiscovery.fallbackMessage).toMatch(/non-web|no web server/i);
  });

  it('rejects shell injection metacharacters and public network bindings', () => {
    const badCommands = [
      '',
      '   ',
      'node server.js; rm -rf /',
      'node server.js && whoami',
      'node server.js || echo oops',
      'node server.js | cat',
      'node `id`',
      'node $(whoami)',
      'node server.js > out.txt',
      'node server.js --host 0.0.0.0',
      'node server.js --bind 0.0.0.0',
      'node server.js -H 0.0.0.0',
      'node server.js --host=::',
      'node server.js 0.0.0.0:3000',
    ];
    for (const cmd of badCommands) {
      expect(() => validateCustomCommand(cmd), `should reject: ${cmd}`).toThrow(PreviewError);
    }

    const ok = validateCustomCommand('node server.js --host 127.0.0.1 --port 4173');
    expect(ok).toEqual({ command: 'node', args: ['server.js', '--host', '127.0.0.1', '--port', '4173'] });
  });
});

describe('PreviewManager lifecycle & stale detection', () => {
  it('enforces consent, serves HTML on localhost, catches port conflict, detects staleness, restarts, and stops cleanly', async () => {
    const repo = makeTempDir('forge-preview-rt-');
    initGitRepo(repo, {
      'index.html': '<!doctype html><html><body><h1>FORGE Preview OK</h1></body></html>\n',
    });

    const git = new GitService();
    const manager = new PreviewManager(git);
    const fakeTask = {
      id: 't-preview-1',
      missionId: 'm1',
      projectId: 'p1',
      title: 'Web task',
      description: '',
      status: 'review',
      priority: 'normal',
      providerId: 'claude',
      dependsOn: [],
      ownedPaths: ['index.html'],
      acceptanceCriteria: [],
      worktreeName: 'wt-1',
      worktreePath: repo,
      branchName: 'forge/preview-1',
      sessionId: null,
      attempts: 1,
      maxAttempts: 3,
      summary: null,
      error: null,
      latestVerificationId: null,
      mergedAt: null,
      mergedCommit: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as const;

    try {
      // Explicit consent required
      await expect(
        manager.startPreview({ ...fakeTask, dependsOn: [], ownedPaths: ['index.html'], acceptanceCriteria: [] }, repo, 'main', {
          commandId: 'static:root',
          confirmed: false as unknown as true,
        }),
      ).rejects.toMatchObject({ statusCode: 400 });

      // Port conflict detection
      const blocker = await occupyPort();
      try {
        await expect(
          manager.startPreview({ ...fakeTask, dependsOn: [], ownedPaths: ['index.html'], acceptanceCriteria: [] }, repo, 'main', {
            commandId: 'static:root',
            port: blocker.port,
            confirmed: true,
          }),
        ).rejects.toMatchObject({ statusCode: 409 });
      } finally {
        await blocker.close();
      }

      // Start real localhost preview
      const started = await manager.startPreview(
        { ...fakeTask, dependsOn: [], ownedPaths: ['index.html'], acceptanceCriteria: [] },
        repo,
        'main',
        { commandId: 'static:root', confirmed: true },
      );
      expect(started.worktreePath).toBe(repo);
      expect(started.contentDigest).toBeTruthy();

      const live = await waitForListeningUrl(() => manager.getPreview(fakeTask.id));
      expect(live.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
      expect(live.logs).toContain('listening on http://127.0.0.1:');
      expect(live.stale).toBe(false);

      const resp = await fetch(live.url!);
      expect(resp.status).toBe(200);
      const html = await resp.text();
      expect(html).toContain('FORGE Preview OK');

      // Mutate file -> stale detection triggers
      writeFileSync(path.join(repo, 'index.html'), '<!doctype html><html><body><h1>Updated!</h1></body></html>\n');
      const staleView = await manager.getPreview(fakeTask.id);
      expect(staleView?.stale).toBe(true);
      expect(staleView?.staleReason).toMatch(/changed after preview started/i);
      expect(staleView?.currentContentDigest).not.toBe(staleView?.contentDigest);

      // Restart cleanly picks up new content digest and serves updated HTML
      const restarted = await manager.restartPreview(
        { ...fakeTask, dependsOn: [], ownedPaths: ['index.html'], acceptanceCriteria: [] },
        repo,
        'main',
      );
      expect(restarted.stale).toBe(false);
      const live2 = await waitForListeningUrl(() => manager.getPreview(fakeTask.id));
      const resp2 = await fetch(live2.url!);
      expect(await resp2.text()).toContain('Updated!');

      // Stop cleanly with no lingering listener
      const stoppedPort = live2.port!;
      const stopped = await manager.stopPreview(fakeTask.id);
      expect(stopped?.status).toBe('stopped');
      await new Promise((r) => setTimeout(r, 300));
      expect(await isPortOpen(stoppedPort)).toBe(false);
    } finally {
      await manager.stopAll();
    }
  }, 60_000);
});

describe('preview API, feedback-to-repair invalidation, and viewer RBAC', () => {
  it('wires preview routes, invalidates verification on feedback repair, injects brief context, and blocks viewers', async () => {
    const dataDir = makeTempDir('forge-prev-api-data-');
    const repoDir = makeTempDir('forge-prev-api-repo-');
    initGitRepo(repoDir, {
      'index.html': '<!doctype html><html><body><h1>API Preview</h1></body></html>\n',
    });

    const db = new ForgeDb(':memory:');
    const git = new GitService();
    const sessions = new SessionManager();
    const verifier = new VerificationEngine(git);
    const binDir = ensureForgeShims(dataDir);
    const ownerToken = 'owner-preview-test-token-123456';
    const orch = new OrchestrationService({
      db,
      git,
      sessions,
      verifier,
      binDir,
      apiUrl: 'http://127.0.0.1:0',
      enableSimulator: false,
    });
    const roomManager = new RoomManager({ db, port: 4399, lanEnabled: false, roomCode: 'PRV123' });
    const server = await createServer({
      orchestration: orch,
      ownerToken,
      clientDistDir: path.join(dataDir, 'no-client'),
      lanEnabled: false,
      port: 4399,
      roomManager,
    });

    try {
      const project = await orch.addProject({ rootPath: repoDir, name: 'web-proj' });
      const { mission } = await orch.createMission({
        projectId: project.id,
        title: 'Polish preview page',
        objective: 'Update index.html',
        acceptanceCriteria: ['Page renders'],
        autoPropose: false,
      });
      const task = await orch.addManualTask(mission.id, {
        title: 'Update hero banner',
        description: 'Update heading',
        ownedPaths: ['index.html'],
        providerId: 'claude',
      });
      // Point task at repoDir so preview works without spawning an agent CLI
      task.worktreeName = 'wt-api';
      task.worktreePath = repoDir;
      task.branchName = 'forge/hero';
      task.status = 'review';
      const now = Date.now();
      const report: VerificationReport = {
        id: 'ver-1',
        taskId: task.id,
        missionId: mission.id,
        projectId: project.id,
        worktreeName: 'wt-api',
        attempt: 1,
        overallStatus: 'passed',
        checks: [],
        changedFiles: ['index.html'],
        scopeViolations: [],
        secretFindings: [],
        insertions: 1,
        deletions: 1,
        durationMs: 20,
        startedAt: now,
        completedAt: now,
        baseBranch: 'main',
        contentDigest: 'abc123def456',
        stale: false,
        manualSignedOffBy: 'Owner',
        manualSignedOffAt: now,
      };
      db.saveVerification(report);
      task.latestVerificationId = report.id;
      db.upsertTask(task);

      // Create viewer token via room invite
      const invite = roomManager.createInvite('viewer', 30);
      const viewerJoin = roomManager.joinWithInvite(invite.joinToken, 'ReadOnly Viewer');
      expect(viewerJoin).toBeTruthy();
      const ownerHeaders = { authorization: `Bearer ${ownerToken}` };
      const viewerHeaders = { authorization: `Bearer ${viewerJoin!.token}` };

      // Check CSP allows only loopback frame-src
      const cmdRes = await server.inject({ method: 'GET', url: `/api/tasks/${task.id}/preview/commands`, headers: viewerHeaders });
      expect(cmdRes.statusCode).toBe(200);
      const csp = String(cmdRes.headers['content-security-policy'] ?? '');
      expect(csp).toContain("frame-src 'self' http://127.0.0.1:* http://localhost:*");
      const discovery = cmdRes.json<PreviewCommandDiscovery>();
      expect(discovery.projectKind).toBe('web');

      // Viewer RBAC: cannot start, stop, restart, or submit feedback
      for (const route of ['start', 'stop', 'restart', 'feedback']) {
        const denied = await server.inject({
          method: 'POST',
          url: `/api/tasks/${task.id}/preview/${route}`,
          headers: viewerHeaders,
          payload: route === 'start' ? { commandId: 'static:root', confirmed: true } : { note: 'nope' },
        });
        expect(denied.statusCode, `viewer should be blocked on ${route}`).toBe(403);
      }

      // Owner starts preview
      const startRes = await server.inject({
        method: 'POST',
        url: `/api/tasks/${task.id}/preview/start`,
        headers: ownerHeaders,
        payload: { commandId: 'static:root', confirmed: true },
      });
      expect(startRes.statusCode).toBe(200);
      const live = await waitForListeningUrl(() => orch.getTaskPreview(task.id));
      expect(live.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);

      // Viewer CAN read previews
      const listRes = await server.inject({ method: 'GET', url: '/api/previews', headers: viewerHeaders });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json<PreviewSession[]>().length).toBe(1);

      // Owner submits preview feedback with triggerRepair: true
      const fbRes = await server.inject({
        method: 'POST',
        url: `/api/tasks/${task.id}/preview/feedback`,
        headers: ownerHeaders,
        payload: {
          note: 'Hero contrast is too low on dark background',
          route: '/home',
          selector: 'h1.hero',
          triggerRepair: true,
        },
      });
      expect(fbRes.statusCode).toBe(200);
      const fb = fbRes.json<PreviewFeedbackResponse>();
      expect(fb.commentId).toBeTruthy();
      expect(fb.messageId).toBeTruthy();
      expect(fb.verificationInvalidated).toBe(true);
      expect(fb.repairTriggered).toBe(true);
      expect(fb.taskStatus).toBe('repair');

      // Comment & message persisted
      const comments = db.listComments(project.id);
      expect(comments.some((c) => c.id === fb.commentId && c.body.includes('Hero contrast is too low'))).toBe(true);
      const messages = db.listMessages(project.id);
      expect(messages.some((m) => m.id === fb.messageId && m.body.includes('h1.hero'))).toBe(true);

      // Verification invalidated & manual sign-off cleared
      const invalidated = db.getVerification('ver-1');
      expect(invalidated?.stale).toBe(true);
      expect(invalidated?.manualSignedOffBy).toBeNull();

      // buildAgentBrief renders preview feedback section cleanly
      const brief = buildAgentBrief({
        project,
        mission,
        task: db.getTask(task.id)!,
        allTasks: [db.getTask(task.id)!],
        context: [],
        messages: [],
        lastVerification: invalidated,
        previewFeedback: [{
          note: 'Hero contrast is too low on dark background',
          route: '/home',
          selector: 'h1.hero',
          contentDigest: live.contentDigest,
          previewUrl: live.url,
          createdAt: Date.now(),
        }],
      });
      expect(brief).toContain('## Preview feedback to address');
      expect(brief).toContain('Hero contrast is too low');
      expect(brief).toContain('/home');
      expect(brief).toContain('h1.hero');

      // Stop preview via API
      const stopRes = await server.inject({ method: 'POST', url: `/api/tasks/${task.id}/preview/stop`, headers: ownerHeaders });
      expect(stopRes.statusCode).toBe(200);
    } finally {
      await orch.previews.stopAll();
      await server.close();
      roomManager.close();
      orch.close();
      db.close();
    }
  }, 60_000);
});

describe('sessionManager stdin closure for non-interactive argument delivery', () => {
  it('closes stdin for codex exec / claude -p / simulator and keeps stdin open for interactive or stdin delivery', () => {
    expect(shouldCloseStdinOnSpawn('codex', 'argument', ['exec', '--sandbox', 'workspace-write', 'do work'])).toBe(true);
    expect(shouldCloseStdinOnSpawn('claude', 'argument', ['-p', 'do work'])).toBe(true);
    expect(shouldCloseStdinOnSpawn('simulator', 'argument', ['sim.mjs', 'do work'])).toBe(true);
    expect(shouldCloseStdinOnSpawn('codex', 'argument', ['/d', '/s', '/c', 'codex.cmd exec "hi"'])).toBe(true);
    expect(shouldCloseStdinOnSpawn('gemini', 'argument', ['--prompt-interactive', 'hi'])).toBe(false);
    expect(shouldCloseStdinOnSpawn('claude', 'argument', ['hi'])).toBe(false);
    expect(shouldCloseStdinOnSpawn('copilot', 'stdin', [])).toBe(false);
    expect(shouldCloseStdinOnSpawn('claude', 'argument', ['hi'], true)).toBe(true);
  });
});
