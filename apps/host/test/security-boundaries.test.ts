import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RoomManager } from '../src/collab/index.ts';
import { CollabIdeService } from '../src/collab/collabIdeStore.ts';
import { ForgeDb, generateToken } from '../src/db/database.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { createServer } from '../src/server.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const OWNER = 'owner-security-test-token-123456';

async function host() {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'forge-bounds-'));
  cleanups.push(() => rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@forge.local');
  writeFileSync(path.join(repo, 'app.txt'), 'app\n');
  git('add', '.');
  git('commit', '-m', 'base');

  const db = new ForgeDb(':memory:');
  const gitService = new GitService();
  const orch = new OrchestrationService({
    git: gitService, db, sessions: new SessionManager(), verifier: new VerificationEngine(gitService),
    binDir: path.join(repo, '.forge', 'bin'), apiUrl: 'http://127.0.0.1:0', enableSimulator: true,
  });
  const rooms = new RoomManager({ db, port: 4317 });
  const server = await createServer({
    orchestration: orch, ownerToken: OWNER, clientDistDir: path.join(repo, 'no-dist'), roomManager: rooms, port: 4317,
  });
  cleanups.push(async () => { await server.close(); rooms.close(); await orch.closeAndWait(3000); db.close(); });
  const project = await orch.addProject({ rootPath: repo, name: 'bounds' });
  const guest = (role: 'editor' | 'viewer') => rooms.joinWithInvite(rooms.createInvite(role).joinToken, role)!.token;
  const call = (token: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
  return { repo, db, orch, server, project, guest, call };
}

describe('host security boundaries', () => {
  it('survives malformed WebSocket frames sent before and after authentication', async () => {
    const h = await host();
    await h.server.listen({ host: '127.0.0.1', port: 0 });
    const { port } = h.server.server.address() as AddressInfo;
    const crashes: unknown[] = [];
    const existing = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', (err) => crashes.push(err));
    cleanups.push(() => {
      process.removeAllListeners('uncaughtException');
      for (const l of existing) process.on('uncaughtException', l);
    });

    const send = (query: string, frames: string[]) => new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`);
      ws.onopen = () => {
        for (const f of frames) ws.send(f);
        setTimeout(() => ws.close(), 200);
      };
      ws.onclose = () => resolve();
      ws.onerror = () => resolve();
    });
    await send('', ['null']);
    await send('', [JSON.stringify({ type: 'auth', token: h.guest('viewer'), displayName: 5 })]);
    await send(`?token=${h.guest('viewer')}`, ['null', '5', '[]', '"x"']);
    expect(crashes).toEqual([]);
    expect((await h.server.inject('/api/health')).statusCode).toBe(200);
  });

  it('keeps guests out of .git however the path is spelled', async () => {
    const h = await host();
    const viewer = h.guest('viewer');
    const editor = h.guest('editor');
    mkdirSync(path.join(h.repo, 'docs'));
    symlinkSync(path.join(h.repo, '.git'), path.join(h.repo, 'docs', 'meta'), process.platform === 'win32' ? 'junction' : 'dir');
    const read = (p: string, worktreePath = '') => h.call(viewer, 'GET',
      `/api/workbench/files/read?projectId=${h.project.id}&path=${encodeURIComponent(p)}&worktreePath=${encodeURIComponent(worktreePath)}`);

    expect((await read('app.txt')).statusCode).toBe(200);
    for (const [p, root] of [['.GIT/config'], ['.Git/HEAD'], ['git~1/config'], ['docs/meta/config'], ['config', path.join(h.repo, '.git')]] as const) {
      const res = await read(p, root);
      expect([400, 404], `${p} ${root ?? ''}`).toContain(res.statusCode);
      expect(res.body).not.toContain('repositoryformatversion');
    }

    const before = readFileSync(path.join(h.repo, '.git', 'config'), 'utf8');
    for (const [p, worktreePath] of [['.GIT/config', null], ['docs/meta/config', null], ['config', path.join(h.repo, '.git')]] as const) {
      const res = await h.call(editor, 'PUT', '/api/workbench/files/write', { projectId: h.project.id, path: p, content: 'x', worktreePath });
      expect(res.statusCode, p).toBe(400);
    }
    expect(readFileSync(path.join(h.repo, '.git', 'config'), 'utf8')).toBe(before);
  });

  it('lets a guest approve agent actions but not a plan, which only the host may start', async () => {
    const h = await host();
    const { mission } = await h.orch.createMission({
      projectId: h.project.id, title: 'Plan', objective: 'Do it', acceptanceCriteria: [], autoPropose: false,
    });
    await h.orch.addManualTask(mission.id, { title: 'T', providerId: 'simulator' });
    const approval = {
      projectId: h.project.id, missionId: mission.id, taskId: null, sessionId: null, title: 'A', description: '',
      status: 'pending' as const, requestedBy: 'FORGE', decidedBy: null, decisionNote: null, createdAt: Date.now(), decidedAt: null,
    };
    const plan = { ...approval, id: 'plan-1', kind: 'plan' as const };
    h.db.upsertApproval(plan);
    h.db.upsertApproval({ ...approval, id: 'action-1', kind: 'agent-action' });
    const editor = h.guest('editor');
    expect((await h.call(editor, 'POST', `/api/missions/${mission.id}/approve`, {})).statusCode).toBe(403);
    expect((await h.call(editor, 'POST', `/api/approvals/${plan.id}/decide`, { decision: 'approved' })).statusCode).toBe(403);
    expect(h.db.getMission(mission.id)?.approvedAt ?? null).toBeNull();
    expect((await h.call(editor, 'POST', '/api/approvals/action-1/decide', { decision: 'approved' })).statusCode).toBe(200);
    expect((await h.call(OWNER, 'POST', `/api/approvals/${plan.id}/decide`, { decision: 'approved' })).statusCode).toBe(200);
    expect(h.db.getMission(mission.id)?.status).toBe('active');
  });

  it('refuses an agent token that names a task or project it does not belong to', async () => {
    const h = await host();
    const { mission } = await h.orch.createMission({
      projectId: h.project.id, title: 'Other', objective: 'Other', acceptanceCriteria: [], autoPropose: false,
    });
    const victim = await h.orch.addManualTask(mission.id, { title: 'Victim', providerId: 'simulator' });
    const token = generateToken('fa');
    h.db.saveAgentToken(token, 'session-elsewhere', 'another-project', null);
    const handoff = (url: string, payload: object) => h.server.inject({
      method: 'POST', url, headers: { 'x-forge-agent-token': token }, payload: { toName: 'simulator', toKind: 'agent', summary: 's', ...payload },
    });
    expect((await handoff('/api/agent/handoff', { taskId: victim.id, switchHarness: true })).statusCode).toBe(403);
    expect((await handoff('/api/handoffs', { taskId: victim.id, switchHarness: true })).statusCode).toBe(403);
    expect((await handoff('/api/handoffs', { projectId: h.project.id })).statusCode).toBe(403);
    expect(h.db.listHandoffs(h.project.id, 10)).toEqual([]);
  });

  it('answers a missing file with 404 and no host path', async () => {
    const h = await host();
    const { mission } = await h.orch.createMission({
      projectId: h.project.id, title: 'M', objective: 'M', acceptanceCriteria: [], autoPropose: false,
    });
    const task = await h.orch.addManualTask(mission.id, { title: 'T', providerId: 'simulator' });
    const wt = await new GitService().createWorktree(h.repo, 't', 'forge/t', 'main');
    h.db.upsertTask({ ...task, ...wt });
    const res = await h.call(h.guest('viewer'), 'GET', `/api/tasks/${task.id}/file?path=missing.txt`);
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain(path.basename(h.repo));
  });

  it('hides private notes, pins and invites from the audit log guests can read', () => {
    const db = new ForgeDb(':memory:');
    cleanups.push(() => db.close());
    const service = new CollabIdeService(db.rawDb());
    const { room } = service.createRoom({ name: 'Room', hostUserId: 'host', hostDisplayName: 'Host' });
    const owner = service.ensureHostAuthForRoom(room.id);
    const invite = service.createInvite(owner, room.id, { role: 'viewer' });
    const guest = service.resolveSessionToken(service.acceptInvite({ token: invite.token, displayName: 'Guest' }).sessionToken)!;
    service.createContextNote(owner, room.id, { kind: 'note', title: 'Private acquisition', body: 'b', shareConsent: false });
    service.createContextNote(owner, room.id, { kind: 'note', title: 'Shared plan', body: 'b', shareConsent: true });

    const seen = JSON.stringify([service.listAudit(guest, room.id), service.getRoomSnapshot(guest, room.id)]);
    expect(seen).not.toContain('Private acquisition');
    expect(seen).not.toContain('invite.created');
    expect(seen).toContain('Shared plan');
    expect(JSON.stringify(service.listAudit(owner, room.id))).toContain('Private acquisition');
  });
});
