import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Task } from '@forge/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { RoomManager } from '../src/collab/index.ts';
import { ForgeDb } from '../src/db/database.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { ensureForgeShims } from '../src/runtime/shims.ts';
import { createServer } from '../src/server.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const SANDBOX_SCRIPT = fileURLToPath(new URL('../../../scripts/create-demo-repo.mjs', import.meta.url));
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

async function setup(enableSimulator: boolean) {
  const previousWait = process.env.FORGE_SIMULATOR_APPROVAL_WAIT_MS;
  process.env.FORGE_SIMULATOR_APPROVAL_WAIT_MS = '50';
  const root = mkdtempSync(path.join(os.tmpdir(), 'forge-demo-loop-'));
  const repo = path.join(root, 'forge-demo-app');
  execFileSync(process.execPath, [SANDBOX_SCRIPT, repo], { stdio: 'pipe' });

  const port = await freePort();
  const db = new ForgeDb(':memory:');
  const git = new GitService();
  const orch = new OrchestrationService({
    db,
    git,
    sessions: new SessionManager(),
    verifier: new VerificationEngine(git),
    binDir: ensureForgeShims(path.join(root, 'data')),
    apiUrl: `http://127.0.0.1:${port}`,
    enableSimulator,
  });
  const roomManager = new RoomManager({ db, port, lanEnabled: false });
  const server = await createServer({
    orchestration: orch,
    ownerToken: 'owner-demo-loop-token-1234567890',
    clientDistDir: path.join(root, 'no-client'),
    lanEnabled: false,
    port,
    roomManager,
  });
  await server.listen({ host: '127.0.0.1', port });
  cleanups.push(async () => {
    orch.previews.stopAll();
    await server.close();
    roomManager.close();
    await orch.closeAndWait(5000);
    db.close();
    if (previousWait === undefined) delete process.env.FORGE_SIMULATOR_APPROVAL_WAIT_MS;
    else process.env.FORGE_SIMULATOR_APPROVAL_WAIT_MS = previousWait;
    // Async on purpose: Windows frees a stopped child's folder only once this event loop reaps it.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const project = await orch.addProject({ rootPath: repo, name: 'demo' });
  return { db, orch, project };
}

const mission = (projectId: string) => ({
  projectId,
  title: 'Harden the rate-limit guard',
  objective: 'Enforce a strict count < limit boundary in the rate-limit guard.',
  acceptanceCriteria: [],
  useSimulator: true,
});

async function waitForTask(db: ForgeDb, id: string, done: (t: Task) => boolean): Promise<Task> {
  const deadline = Date.now() + 75_000;
  for (;;) {
    const task = db.getTask(id)!;
    if (done(task)) return task;
    if (Date.now() > deadline) throw new Error(`Timed out: ${task.status}, attempt ${task.attempts}, ${task.error ?? 'no error'}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('demo feedback loop', () => {
  it('previews the sandbox, runs a repair agent on feedback, and verifies the result', async () => {
    const { db, orch, project } = await setup(true);
    const { mission: created, tasks } = await orch.createMission(mission(project.id));
    expect(tasks.map((t) => t.providerId)).toEqual(['simulator', 'simulator', 'simulator']);
    const author = { id: 'host', name: 'Owner', role: 'host' as const };
    const feedback = { note: 'Show how many requests are left.', triggerRepair: true };

    await orch.approveMission(created.id);
    const core = tasks.find((t) => t.ownedPaths.includes('src/guard.js'))!;
    await waitForTask(db, core.id, (t) => t.status === 'running');
    await expect(orch.submitPreviewFeedback(core.id, feedback, author)).rejects.toMatchObject({ statusCode: 409 });

    const first = await waitForTask(db, core.id, (t) => t.status === 'review');
    const candidates = orch.previews.detectCommands(first.worktreePath!).candidates;
    expect(candidates.map((c) => c.id)).toContain('static:root');

    const started = await orch.startTaskPreview(core.id, { commandId: 'static:root', confirmed: true });
    expect(started.status).toBe('starting');
    const deadline = Date.now() + 10_000;
    let preview = await orch.getTaskPreview(core.id);
    while (preview?.status === 'starting' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
      preview = await orch.getTaskPreview(core.id);
    }
    expect(preview?.status).toBe('running');
    // The first request after "running" must succeed, with no retry.
    expect(await (await fetch(preview!.url!)).text()).toContain('Rate-limit guard');

    const res = await orch.submitPreviewFeedback(core.id, feedback, author);
    expect(res.repairTriggered).toBe(true);

    const repaired = await waitForTask(db, core.id, (t) => t.attempts === first.attempts + 1 && t.status === 'review');
    expect(repaired.latestVerificationId).not.toBe(first.latestVerificationId);
    expect(readFileSync(path.join(repaired.worktreePath!, 'src/guard.js'), 'utf8')).toContain('remainingRequests');

    const docs = tasks.find((t) => t.ownedPaths.some((p) => p.endsWith('.md')))!;
    await waitForTask(db, docs.id, (t) => t.status === 'review');
    db.upsertTask({ ...repaired, status: 'done' });
    await expect(orch.submitPreviewFeedback(core.id, feedback, author)).rejects.toMatchObject({ statusCode: 409 });
  }, 90_000);

  it('rejects a simulator mission when the simulator is disabled', async () => {
    const { db, orch, project } = await setup(false);
    await expect(orch.createMission(mission(project.id))).rejects.toMatchObject({ statusCode: 400 });
    expect(db.listMissions(project.id)).toEqual([]);
  }, 30_000);
});
