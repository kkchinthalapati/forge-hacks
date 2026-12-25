import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CloudSyncClient,
  decryptRoomText,
  generateRoomKey,
  isEncryptedEnvelope,
  verifyAuditChain,
} from '../src/cloud/index.ts';
import { RoomManager } from '../src/collab/roomManager.ts';
import { ForgeDb } from '../src/db/database.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { createServer } from '../src/server.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const temps: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

function makeMockCloudServer(handler: (body: Record<string, unknown>, headers: Record<string, string | string[] | undefined>) => { status: number; body?: unknown }): Promise<{ server: HttpServer; url: string; requests: Array<{ body: Record<string, unknown>; headers: Record<string, string | string[] | undefined> }> }> {
  const requests: Array<{ body: Record<string, unknown>; headers: Record<string, string | string[] | undefined> }> = [];
  return new Promise((resolve) => {
    const server = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
        requests.push({ body: parsed, headers: req.headers });
        const out = handler(parsed, req.headers);
        res.statusCode = out.status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(out.body ?? {}));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      closers.push(() => new Promise<void>((r) => server.close(() => r())));
      resolve({ server, url: `http://127.0.0.1:${port}`, requests });
    });
  });
}

afterEach(async () => {
  while (closers.length) {
    await closers.pop()!();
  }
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('durable cloud outbox', () => {
  it('survives DB close and reopen (simulated host restart) without losing queued events or audit chain continuity', async () => {
    const dir = makeTempDir('forge-outbox-');
    const dbFile = path.join(dir, 'forge.sqlite');

    const db1 = new ForgeDb(dbFile);
    const client1 = new CloudSyncClient({
      db: db1,
      roomId: 'ROOM01',
      cloudUrl: 'http://127.0.0.1:9', // unused until flush
      deviceKey: 'dk_test_device_key_123456',
      autoFlushIntervalMs: 0,
    });

    const e1 = client1.enqueueHookEvent({
      id: 'evt-1',
      eventType: 'PreToolUse',
      decision: 'allow',
      summary: 'first event',
      createdAt: 1000,
    });
    await client1.enqueueComment({
      id: 'cmt-1',
      targetType: 'task',
      targetId: 't1',
      authorId: 'u1',
      authorName: 'Alice',
      authorRole: 'host',
      body: 'persisted comment',
      resolved: false,
      createdAt: 1001,
    });
    expect(client1.getStatus().pendingCount).toBe(2);
    expect(client1.getStatus().durable).toBe(true);
    client1.close();
    db1.close();

    // Simulate host restart: open fresh ForgeDb + CloudSyncClient on same SQLite file
    const mock = await makeMockCloudServer((body) => {
      const items = (body.items as Array<{ table: string }>) ?? [];
      const synced: Record<string, number> = {};
      for (const item of items) synced[item.table] = (synced[item.table] ?? 0) + 1;
      return { status: 200, body: { synced } };
    });

    const db2 = new ForgeDb(dbFile);
    closers.push(() => db2.close());
    const client2 = new CloudSyncClient({
      db: db2,
      roomId: 'ROOM01',
      cloudUrl: mock.url,
      deviceKey: 'dk_test_device_key_123456',
      autoFlushIntervalMs: 0,
    });
    closers.push(() => client2.close());

    // Audit chain continues from seq 2 linked to e1.entryHash
    const e2 = client2.enqueueHookEvent({
      id: 'evt-2',
      eventType: 'Stop',
      decision: 'allow',
      summary: 'second event after restart',
      createdAt: 1002,
    });
    expect(e2.seq).toBe(2);
    expect(e2.prevHash).toBe(e1.entryHash);
    expect(client2.getStatus().pendingCount).toBe(3);

    const flushRes = await client2.flush();
    expect(flushRes.flushed).toBe(3);
    expect(flushRes.remaining).toBe(0);
    expect(client2.getStatus().pendingCount).toBe(0);
    expect(client2.getStatus().failedCount).toBe(0);
    expect(client2.getStatus().syncedCount).toBe(3);
    expect(client2.getStatus().lastFlushedAt).toBeTruthy();

    // Verify delivered chain links cleanly
    const delivered = (mock.requests[0]!.body.items as Array<{ table: string; data: Record<string, unknown> }>)
      .filter((i) => i.table === 'hook_events')
      .map((i) => ({
        seq: Number(i.data.seq_num),
        prevHash: String(i.data.prev_hash),
        entryHash: String(i.data.entry_hash),
        event: {
          eventType: String(i.data.event_type),
          taskId: i.data.task_id as string | null,
          agentName: i.data.agent_name as string | null,
          toolName: i.data.tool_name as string | null,
          targetPath: i.data.target_path as string | null,
          command: i.data.command as string | null,
          summary: String(i.data.summary),
          decision: String(i.data.decision),
          approvalId: i.data.approval_id as string | null,
          createdAt: Number(i.data.event_created_at_ms),
        },
      }));
    expect(verifyAuditChain(delivered).valid).toBe(true);
  });

  it('deduplicates repeated records via dedupeKey and prevents duplicate delivery', async () => {
    const db = new ForgeDb(':memory:');
    closers.push(() => db.close());
    const mock = await makeMockCloudServer(() => ({ status: 200, body: {} }));
    const client = new CloudSyncClient({
      db,
      roomId: 'DEDUPE1',
      cloudUrl: mock.url,
      deviceKey: 'dk_test_device_key_abcdef',
      autoFlushIntervalMs: 0,
    });
    closers.push(() => client.close());

    client.enqueueHookEvent({ id: 'evt-dup', eventType: 'PreToolUse', decision: 'allow', summary: 'once', createdAt: 100 });
    client.enqueueHookEvent({ id: 'evt-dup', eventType: 'PreToolUse', decision: 'allow', summary: 'once', createdAt: 100 });
    await client.enqueueComment({
      id: 'cmt-dup', targetType: 'task', targetId: 't1', authorId: 'u1',
      authorName: 'Alice', authorRole: 'host', body: 'hello', resolved: false, createdAt: 101,
    });
    await client.enqueueComment({
      id: 'cmt-dup', targetType: 'task', targetId: 't1', authorId: 'u1',
      authorName: 'Alice', authorRole: 'host', body: 'hello', resolved: false, createdAt: 101,
    });
    // Approval status transitions stay distinct, while duplicate same-status retries deduplicate
    client.enqueueApproval({ id: 'app-1', kind: 'merge', title: 'Merge', description: 'd', status: 'pending', requestedBy: 'bot', createdAt: 102 });
    client.enqueueApproval({ id: 'app-1', kind: 'merge', title: 'Merge', description: 'd', status: 'pending', requestedBy: 'bot', createdAt: 102 });
    client.enqueueApproval({ id: 'app-1', kind: 'merge', title: 'Merge', description: 'd', status: 'approved', requestedBy: 'bot', createdAt: 103 });

    expect(client.getStatus().pendingCount).toBe(4);
    const res = await client.flush();
    expect(res.flushed).toBe(4);
    expect(mock.requests[0]!.headers['x-forge-idempotency-key']).toBeTruthy();
  });

  it('applies exponential backoff, records dead-letter without silent drop, and recovers on healthy flush', async () => {
    const db = new ForgeDb(':memory:');
    closers.push(() => db.close());
    let nowMs = 10_000;
    let shouldFail = true;
    const mock = await makeMockCloudServer(() => shouldFail ? { status: 503 } : { status: 200, body: {} });
    const client = new CloudSyncClient({
      db,
      roomId: 'BACKOFF1',
      cloudUrl: mock.url,
      deviceKey: 'dk_test_device_key_backoff',
      baseBackoffMs: 100,
      maxBackoffMs: 800,
      maxRetries: 4,
      now: () => nowMs,
      autoFlushIntervalMs: 0,
    });
    closers.push(() => client.close());

    client.enqueueHookEvent({ id: 'evt-b1', eventType: 'Stop', decision: 'allow', summary: 'retry me', createdAt: nowMs });

    // Attempt 1 fails -> backoff 100ms
    const r1 = await client.flush();
    expect(r1.error).toBe('HTTP 503');
    expect(client.getNextAttemptAt()).toBe(nowMs + 100);
    expect(client.getStatus().failedCount).toBe(1);
    expect(client.getStatus().pendingCount).toBe(1);

    // Calling flush before backoff expires skips cleanly
    const skipped = await client.flush();
    expect(skipped.skipped).toBe(true);
    expect(mock.requests.length).toBe(1);

    // Advance past 1st backoff -> attempt 2 fails -> backoff 200ms
    nowMs += 100;
    await client.flush();
    expect(client.getNextAttemptAt()).toBe(nowMs + 200);

    // Recover server and advance past 2nd backoff -> flushes cleanly
    shouldFail = false;
    nowMs += 200;
    const recovered = await client.flush();
    expect(recovered.flushed).toBe(1);
    expect(recovered.remaining).toBe(0);
    expect(client.getStatus().failedCount).toBe(0);
    expect(client.getStatus().lastError).toBeNull();

    // Dead-letter check: after maxRetries failures, row is preserved (not silently dropped)
    shouldFail = true;
    client.enqueueHookEvent({ id: 'evt-dead', eventType: 'Stop', decision: 'deny', summary: 'dead letter test', createdAt: nowMs });
    for (let i = 0; i < 4; i++) {
      await client.flush({ ignoreBackoff: true });
    }
    const status = client.getStatus();
    expect(status.deadLetterCount).toBe(1);
    expect(status.failedCount).toBe(1);
    expect(status.droppedCount).toBe(0);
  });

  it('redacts secrets and FORGE tokens before persisting to cloud_outbox, drops raw code blobs, and encrypts with E2EE', async () => {
    const db = new ForgeDb(':memory:');
    closers.push(() => db.close());
    const roomKey = generateRoomKey();
    const secretLiteral = 'owner-super-secret-value-999';
    const client = new CloudSyncClient({
      db,
      roomId: 'SEC01',
      roomKey,
      extraRedactLiterals: [secretLiteral],
      autoFlushIntervalMs: 0,
    });
    closers.push(() => client.close());

    const ghp = 'ghp_' + 'a'.repeat(32);
    const agentTok = 'fa_' + 'b'.repeat(28);
    const partTok = 'fp_' + 'c'.repeat(28);
    const joinTok = 'fj_' + 'd'.repeat(28);

    client.enqueueHookEvent({
      id: 'evt-sec',
      eventType: 'PostToolUse',
      decision: 'deny',
      summary: `leaked ${ghp} ${agentTok} ${partTok} ${joinTok} ${secretLiteral}`,
      payloadJson: '{"raw":"MUST_NOT_PERSIST"}',
      content: 'RAW_SOURCE_CODE_MUST_NOT_PERSIST',
      diff: '+++ b/secret.ts',
      createdAt: 500,
    });
    await client.enqueueComment({
      id: 'cmt-sec',
      targetType: 'diff-line',
      targetId: 't1:a.ts:1',
      authorId: 'u1',
      authorName: 'Alice',
      authorRole: 'editor',
      body: `sensitive note with ${partTok}`,
      resolved: false,
      createdAt: 501,
    });

    const rows = db.listDueCloudOutbox('SEC01', 999999, 10, true);
    expect(rows.length).toBe(2);
    const joined = rows.map((r) => r.payloadJson).join('\n');
    expect(joined).not.toContain(ghp);
    expect(joined).not.toContain(agentTok);
    expect(joined).not.toContain(partTok);
    expect(joined).not.toContain(joinTok);
    expect(joined).not.toContain(secretLiteral);
    expect(joined).not.toContain('MUST_NOT_PERSIST');
    expect(joined).not.toContain('RAW_SOURCE_CODE');

    const commentRow = JSON.parse(rows.find((r) => r.tableName === 'anchored_comments')!.payloadJson) as { body: string; is_e2ee: boolean };
    expect(commentRow.is_e2ee).toBe(true);
    expect(isEncryptedEnvelope(commentRow.body)).toBe(true);
    const decrypted = await decryptRoomText(commentRow.body, roomKey);
    expect(decrypted).not.toContain(partTok);
    expect(decrypted).toContain('sensitive note');
  });

  it('keeps local mode fully functional with zero cloud configuration', async () => {
    const db = new ForgeDb(':memory:');
    closers.push(() => db.close());
    const client = new CloudSyncClient({ db, roomId: 'LOCAL1' });
    closers.push(() => client.close());

    const status = client.getStatus();
    expect(status.mode).toBe('local');
    expect(status.configured).toBe(false);
    expect(status.durable).toBe(true);
    expect(status.backgroundEnabled).toBe(false);

    client.enqueueHookEvent({ id: 'l1', eventType: 'Stop', decision: 'allow', summary: 'local only', createdAt: 1 });
    const res = await client.flush();
    expect(res.skipped).toBe(true);
    expect(res.remaining).toBe(1);
    expect(client.getStatus().pendingCount).toBe(1);
  });
});

describe('multiplayer room security, revocation, and RBAC', () => {
  async function createTestApp() {
    const binDir = makeTempDir('forge-bin-');
    const clientDir = makeTempDir('forge-client-');
    const db = new ForgeDb(':memory:');
    const git = new GitService();
    const sessions = new SessionManager();
    const verifier = new VerificationEngine(git);
    const orch = new OrchestrationService({
      db, git, sessions, verifier, binDir, apiUrl: 'http://127.0.0.1:0', enableSimulator: false,
    });
    const ownerToken = 'owner_test_token_1234567890';
    const roomManager = new RoomManager({ db, port: 0, lanEnabled: false, roomCode: 'ROOMAA' });
    const app = await createServer({
      orchestration: orch,
      ownerToken,
      clientDistDir: clientDir,
      roomManager,
    });
    closers.push(async () => {
      await app.close();
      orch.close();
      db.close();
    });
    return { app, db, orch, ownerToken, roomManager };
  }

  it('supports two independent clients joining, commenting, approving, disconnecting, and prevents cross-room invites', async () => {
    const { app, db, ownerToken, roomManager } = await createTestApp();
    const projDir = makeTempDir('forge-proj-');
    const project = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { rootPath: projDir, name: 'room-proj' },
    }).then((r) => r.json() as { id: string });

    const editorInvite = roomManager.createInvite('editor', 30);
    const viewerInvite = roomManager.createInvite('viewer', 30);

    // Room B sharing the same DB MUST reject Room A's invite token
    const roomB = new RoomManager({ db, port: 0, lanEnabled: false, roomCode: 'ROOMBB' });
    expect(roomB.joinWithInvite(editorInvite.joinToken, 'Intruder')).toBeNull();
    roomB.close();

    // Two clients join Room A
    const editorJoin = await app.inject({
      method: 'POST',
      url: '/api/room/join',
      payload: { joinToken: editorInvite.joinToken, displayName: 'Ed' },
    });
    expect(editorJoin.statusCode).toBe(200);
    const edToken = (editorJoin.json() as { token: string }).token;

    const viewerJoin = await app.inject({
      method: 'POST',
      url: '/api/room/join',
      payload: { joinToken: viewerInvite.joinToken, displayName: 'Vi' },
    });
    expect(viewerJoin.statusCode).toBe(200);
    const viToken = (viewerJoin.json() as { token: string }).token;

    // Editor can comment; viewer CANNOT comment, create handoffs, approve, or access cloud status/flush
    const edComment = await app.inject({
      method: 'POST',
      url: '/api/comments',
      headers: { authorization: `Bearer ${edToken}` },
      payload: { projectId: project.id, targetType: 'task', targetId: 't1', body: 'Looks good to me' },
    });
    expect(edComment.statusCode).toBe(200);

    const viComment = await app.inject({
      method: 'POST',
      url: '/api/comments',
      headers: { authorization: `Bearer ${viToken}` },
      payload: { projectId: project.id, targetType: 'task', targetId: 't1', body: 'Viewer cannot write' },
    });
    expect(viComment.statusCode).toBe(403);

    const viApproval = await app.inject({
      method: 'POST',
      url: '/api/approvals/fake/decide',
      headers: { authorization: `Bearer ${viToken}` },
      payload: { decision: 'approved' },
    });
    expect(viApproval.statusCode).toBe(403);

    const viHandoff = await app.inject({
      method: 'POST',
      url: '/api/handoffs',
      headers: { authorization: `Bearer ${viToken}` },
      payload: { projectId: project.id, toName: 'Ed', toKind: 'human', summary: 'nope' },
    });
    expect(viHandoff.statusCode).toBe(403);

    // Cloud status & flush are strictly host-only (viewer AND editor denied)
    expect((await app.inject({ method: 'GET', url: '/api/cloud/status', headers: { authorization: `Bearer ${viToken}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/cloud/status', headers: { authorization: `Bearer ${edToken}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/cloud/flush', headers: { authorization: `Bearer ${edToken}` } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/cloud/status', headers: { authorization: `Bearer ${ownerToken}` } })).statusCode).toBe(200);

    // Comment persisted across snapshot fetch (reconnecting client sees it)
    const commentsRes = await app.inject({
      method: 'GET',
      url: `/api/comments?projectId=${project.id}`,
      headers: { authorization: `Bearer ${viToken}` },
    });
    expect((commentsRes.json() as Array<{ body: string }>).some((c) => c.body === 'Looks good to me')).toBe(true);

    // Revoking/kicking editor immediately blocks subsequent REST requests
    const edId = (editorJoin.json() as { participant: { id: string } }).participant.id;
    const kickRes = await app.inject({
      method: 'POST',
      url: `/api/room/participants/${edId}/kick`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(kickRes.statusCode).toBe(200);

    const afterKick = await app.inject({
      method: 'GET',
      url: `/api/comments?projectId=${project.id}`,
      headers: { authorization: `Bearer ${edToken}` },
    });
    expect(afterKick.statusCode).toBe(401);

    // Revoking viewer invite blocks viewer immediately as well
    await app.inject({
      method: 'POST',
      url: '/api/room/revoke',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: {},
    });
    const afterRevoke = await app.inject({
      method: 'GET',
      url: `/api/comments?projectId=${project.id}`,
      headers: { authorization: `Bearer ${viToken}` },
    });
    expect(afterRevoke.statusCode).toBe(401);
  });
});
