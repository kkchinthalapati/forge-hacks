import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CloudSyncClient,
  GENESIS_HASH,
  appendKeyFragment,
  buildAuditChain,
  canonicalHookRecord,
  computeAuditEntryHash,
  decryptRoomText,
  encryptRoomText,
  extractKeyFragment,
  generateRoomKey,
  isApprovalExpired,
  isEncryptedEnvelope,
  verifyAuditChain,
  type AuditHookEventInput,
  type CloudSyncItem,
} from '../src/cloud/index.ts';

const clients: CloudSyncClient[] = [];
function track(client: CloudSyncClient): CloudSyncClient {
  clients.push(client);
  return client;
}

afterEach(() => {
  while (clients.length) clients.pop()!.close();
});

function makeJsonResponse(status: number, body: unknown = { ok: true }): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function flipOneBase64UrlChar(input: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const mid = Math.floor(input.length / 2);
  const current = input[mid]!;
  const idx = alphabet.indexOf(current);
  const next = alphabet[(idx + 1) % alphabet.length]!;
  return input.slice(0, mid) + next + input.slice(mid + 1);
}

describe('E2EE room crypto & URL #fragment helpers', () => {
  it('generates 43-char base64url 256-bit keys and roundtrips UTF-8 plaintext', async () => {
    const key = generateRoomKey();
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const plaintext = 'Review line 42: rotate token before ship 🔐 — 日本語 OK';
    const env1 = await encryptRoomText(plaintext, key);
    const env2 = await encryptRoomText(plaintext, key);

    expect(env1.startsWith('enc:v1:')).toBe(true);
    expect(isEncryptedEnvelope(env1)).toBe(true);
    expect(env1).not.toBe(env2); // fresh random IV every call
    expect(await decryptRoomText(env1, key)).toBe(plaintext);
    expect(await decryptRoomText(env2, key)).toBe(plaintext);

    expect(isEncryptedEnvelope('plaintext')).toBe(false);
    expect(isEncryptedEnvelope('enc:v1:short:bad')).toBe(false);
    expect(isEncryptedEnvelope('enc:v2:abc:def')).toBe(false);
  });

  it('rejects wrong key, tampered ciphertext/IV, and invalid key lengths', async () => {
    const keyA = generateRoomKey();
    const keyB = generateRoomKey();
    const env = await encryptRoomText('top secret comment', keyA);

    await expect(decryptRoomText(env, keyB)).rejects.toThrow();

    const parts = env.split(':');
    const tamperedCt = `enc:v1:${parts[2]}:${flipOneBase64UrlChar(parts[3]!)}`;
    await expect(decryptRoomText(tamperedCt, keyA)).rejects.toThrow();

    const tamperedIv = `enc:v1:${flipOneBase64UrlChar(parts[2]!)}:${parts[3]}`;
    await expect(decryptRoomText(tamperedIv, keyA)).rejects.toThrow();

    await expect(encryptRoomText('hi', 'too-short')).rejects.toThrow();
    await expect(encryptRoomText('hi', Buffer.alloc(24).toString('base64url'))).rejects.toThrow(/key length/i);
    await expect(decryptRoomText(env, Buffer.alloc(16).toString('base64url'))).rejects.toThrow(/key length/i);
    await expect(decryptRoomText('enc:v1:AAAA:AAAA', keyA)).rejects.toThrow();
  });

  it('places and extracts room keys strictly in the URL #k= fragment', () => {
    const key = generateRoomKey();
    const url = appendKeyFragment('https://forge.example/join?room=AB12CD', key);

    const parsed = new URL(url);
    expect(parsed.searchParams.get('k')).toBeNull(); // never in query string
    expect(parsed.hash).toBe(`#k=${key}`);

    expect(extractKeyFragment(url)).toBe(key);
    expect(extractKeyFragment(parsed.hash)).toBe(key);
    expect(extractKeyFragment(`k=${key}`)).toBe(key);
    expect(extractKeyFragment('https://forge.example/join?k=' + key)).toBeNull();
    expect(extractKeyFragment('#k=not-a-valid-key')).toBeNull();

    const key2 = generateRoomKey();
    const replaced = appendKeyFragment(url, key2);
    expect(extractKeyFragment(replaced)).toBe(key2);
    expect(() => appendKeyFragment('https://forge.example/join', 'bad')).toThrow();
  });
});

describe('Tamper-evident SHA-256 audit chain', () => {
  const sampleEvents: AuditHookEventInput[] = [
    {
      eventType: 'PreToolUse',
      taskId: 'task-1',
      agentName: 'Builder',
      toolName: 'Write',
      targetPath: 'src/app.ts',
      command: null,
      summary: 'Allowed edit inside ownedPaths',
      decision: 'allow',
      approvalId: null,
      createdAt: 1700000001000,
    },
    {
      eventType: 'PreToolUse',
      taskId: 'task-1',
      agentName: 'Builder',
      toolName: 'Bash',
      targetPath: null,
      command: 'npm install zod',
      summary: 'Paused for human approval',
      decision: 'ask',
      approvalId: 'appr-1',
      createdAt: 1700000002000,
    },
    {
      eventType: 'Approval',
      taskId: 'task-1',
      agentName: 'Builder',
      toolName: 'Bash',
      targetPath: null,
      command: 'npm install zod',
      summary: 'Approved by host on mobile',
      decision: 'allow',
      approvalId: 'appr-1',
      createdAt: 1700000003000,
    },
    {
      eventType: 'PostToolUse',
      taskId: 'task-1',
      agentName: 'Builder',
      toolName: 'Bash',
      targetPath: null,
      command: 'npm install zod',
      summary: 'Output scanned clean',
      decision: 'allow',
      approvalId: null,
      createdAt: 1700000004000,
    },
    {
      eventType: 'Stop',
      taskId: 'task-1',
      agentName: 'Builder',
      toolName: null,
      targetPath: null,
      command: null,
      summary: 'Triggered auto-verification',
      decision: 'allow',
      approvalId: null,
      createdAt: 1700000005000,
    },
  ];

  it('validates empty chain and a 5-event sequential chain deterministically', () => {
    expect(verifyAuditChain([])).toEqual({ valid: true, total: 0, headHash: GENESIS_HASH });

    const chain = buildAuditChain(sampleEvents);
    expect(chain).toHaveLength(5);
    expect(chain[0]?.seq).toBe(1);
    expect(chain[0]?.prevHash).toBe(GENESIS_HASH);
    expect(chain[4]?.seq).toBe(5);
    expect(chain[4]?.entryHash).toMatch(/^[a-f0-9]{64}$/);

    const verified = verifyAuditChain(chain);
    expect(verified).toEqual({
      valid: true,
      total: 5,
      headHash: chain[4]!.entryHash,
    });

    // Canonical record preserves exact fixed key order and null normalization.
    const canonical = canonicalHookRecord(1, { eventType: 'Stop', decision: 'allow', createdAt: 123 }, GENESIS_HASH);
    expect(canonical).toBe(
      JSON.stringify({
        seq: 1,
        prevHash: GENESIS_HASH,
        eventType: 'Stop',
        taskId: null,
        agentName: null,
        toolName: null,
        targetPath: null,
        command: null,
        summary: null,
        decision: 'allow',
        approvalId: null,
        createdAt: '123',
      }),
    );
    expect(computeAuditEntryHash(1, sampleEvents[0]!, GENESIS_HASH)).toBe(chain[0]!.entryHash);
  });

  it('detects tampered summary, tampered decision, broken prevHash, and skipped/reordered seq', () => {
    const chain = buildAuditChain(sampleEvents);

    const tamperedSummary = chain.map((e, i) =>
      i === 2 ? { ...e, event: { ...e.event, summary: 'FORGED SUMMARY' } } : e,
    );
    const resSummary = verifyAuditChain(tamperedSummary);
    expect(resSummary.valid).toBe(false);
    expect(resSummary.brokenAtSeq).toBe(3);

    const tamperedDecision = chain.map((e, i) =>
      i === 1 ? { ...e, event: { ...e.event, decision: 'allow' } } : e,
    );
    const resDecision = verifyAuditChain(tamperedDecision);
    expect(resDecision.valid).toBe(false);
    expect(resDecision.brokenAtSeq).toBe(2);

    const brokenPrev = chain.map((e, i) =>
      i === 3 ? { ...e, prevHash: 'f'.repeat(64) } : e,
    );
    const resPrev = verifyAuditChain(brokenPrev);
    expect(resPrev.valid).toBe(false);
    expect(resPrev.brokenAtSeq).toBe(4);

    const skippedSeq = [chain[0]!, chain[2]!, chain[3]!];
    const resSkip = verifyAuditChain(skippedSeq);
    expect(resSkip.valid).toBe(false);
    expect(resSkip.brokenAtSeq).toBe(3);

    const reordered = [chain[0]!, chain[2]!, chain[1]!, chain[3]!, chain[4]!];
    const resReorder = verifyAuditChain(reordered);
    expect(resReorder.valid).toBe(false);
    expect(resReorder.brokenAtSeq).toBe(3);
  });
});

describe('CloudSyncClient', () => {
  it('defaults to local/lan mode with zero fetch calls and zero errors', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => makeJsonResponse(200));

    const localClient = track(
      new CloudSyncClient({ cloudUrl: '', deviceKey: '', fetchImpl: fetchSpy }),
    );
    localClient.enqueueHookEvent({ eventType: 'Stop', decision: 'allow', summary: 'ok' });
    const localFlush = await localClient.flush();
    expect(localFlush.skipped).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(localClient.getStatus()).toMatchObject({
      mode: 'local',
      configured: false,
      connected: false,
      e2eeEnabled: false,
      zeroCodeRetention: true,
      queuedCount: 1,
      syncedCount: 0,
    });

    const lanClient = track(
      new CloudSyncClient({ cloudUrl: '', deviceKey: '', lanEnabled: true, fetchImpl: fetchSpy }),
    );
    expect(lanClient.getStatus().mode).toBe('lan');
    await lanClient.flush();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects insecure remote http:// URLs while allowing https:// and localhost dev URLs', () => {
    expect(() =>
      new CloudSyncClient({
        cloudUrl: 'http://cloud.forge.example',
        deviceKey: 'dev_key_1234567890',
      }),
    ).toThrow(/HTTPS/i);

    const httpsClient = track(
      new CloudSyncClient({
        cloudUrl: 'https://cloud.forge.example',
        deviceKey: 'dev_key_1234567890',
      }),
    );
    expect(httpsClient.getStatus().mode).toBe('cloud');

    const localHttp = track(
      new CloudSyncClient({
        cloudUrl: 'http://127.0.0.1:54321',
        deviceKey: 'dev_key_1234567890',
      }),
    );
    expect(localHttp.getStatus().mode).toBe('cloud');

    expect(() =>
      new CloudSyncClient({
        cloudUrl: 'https://user:pass@cloud.forge.example',
        deviceKey: 'dev_key_1234567890',
      }),
    ).toThrow(/credentials/i);
  });

  it('redacts secrets, fa_ tokens, and strips raw source/diff fields before fetchImpl', async () => {
    const capturedBodies: string[] = [];
    const fetchSpy = vi.fn<typeof fetch>(async (_url, init) => {
      capturedBodies.push(String(init?.body ?? ''));
      return makeJsonResponse(200);
    });

    const jwt = ['eyJ' + 'a'.repeat(16), 'b'.repeat(16), 'c'.repeat(16)].join('.');
    const stripe = 'sk' + '_live_' + '9876543210abcdef1234';
    const bearer = 'Bearer ' + 'Z'.repeat(30);
    const dbUrl = 'postgresql://admin:' + 'TopSecretPass99@db.internal:5432/forge';
    const agentTok = 'fa' + '_agent_secret_token_9876543210abcdef';
    const deviceKey = 'dk_super_secret_device_key_123456';

    const client = track(
      new CloudSyncClient({
        cloudUrl: 'https://cloud.forge.example',
        deviceKey,
        roomId: 'room-redaction',
        fetchImpl: fetchSpy,
      }),
    );

    client.enqueueHookEvent({
      eventType: 'PostToolUse',
      taskId: 't1',
      agentName: 'Builder',
      toolName: 'Bash',
      targetPath: 'src/auth.ts',
      command: `curl -H "${bearer}" && connect ${dbUrl}`,
      summary: `Saw ${jwt} and ${stripe} and ${agentTok} and ${deviceKey}`,
      decision: 'deny',
      payloadJson: '{"stdout":"RAW_SOURCE_PAYLOAD_SECRET"}',
      content: 'export const RAW_SOURCE_CODE = "NEVER_SYNC";',
      diff: '+++ b/src/secret.ts\n+const LEAK = true;',
    });

    const res = await client.flush();
    expect(res.flushed).toBe(1);
    expect(capturedBodies).toHaveLength(1);

    const rawBody = capturedBodies[0]!;
    expect(rawBody).not.toContain(jwt);
    expect(rawBody).not.toContain(stripe);
    expect(rawBody).not.toContain('Z'.repeat(30));
    expect(rawBody).not.toContain('TopSecretPass99');
    expect(rawBody).not.toContain(agentTok);
    expect(rawBody).not.toContain(deviceKey);
    expect(rawBody).not.toContain('RAW_SOURCE_PAYLOAD_SECRET');
    expect(rawBody).not.toContain('RAW_SOURCE_CODE');
    expect(rawBody).not.toContain('+++ b/src/secret.ts');
    expect(rawBody).toContain('[redacted]');

    const status = client.getStatus();
    expect(status.redactedCount).toBeGreaterThanOrEqual(2);
    expect(status.syncedCount).toBe(1);
    expect(status.connected).toBe(true);
    expect(status.lastSyncedAt).not.toBeNull();
  });

  it('encrypts comment/handoff bodies with enc:v1: and chains hook_events hashes', async () => {
    const roomKey = generateRoomKey();
    const sentItems: CloudSyncItem[] = [];
    const fetchSpy = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { items: CloudSyncItem[] };
      sentItems.push(...parsed.items);
      return makeJsonResponse(200);
    });

    const client = track(
      new CloudSyncClient({
        cloudUrl: 'https://cloud.forge.example',
        deviceKey: 'dk_test_1234567890',
        roomId: 'room-e2ee',
        roomKey,
        fetchImpl: fetchSpy,
      }),
    );

    const h1 = client.enqueueHookEvent({
      eventType: 'PreToolUse',
      taskId: 't1',
      summary: 'First event',
      decision: 'allow',
      createdAt: 1700000010000,
    });
    const h2 = client.enqueueHookEvent({
      eventType: 'Stop',
      taskId: 't1',
      summary: 'Second event',
      decision: 'allow',
      createdAt: 1700000020000,
    });

    await client.enqueueComment({
      targetType: 'diff-line',
      targetId: 'src/a.ts:12',
      authorId: 'u1',
      authorName: 'Alice',
      authorRole: 'host',
      body: 'Private code review note for @Builder',
      resolved: false,
    });
    await client.enqueueHandoff({
      fromName: 'Builder',
      fromKind: 'agent',
      toName: 'Alice',
      toKind: 'human',
      summary: 'Ready for merge review after passing checks',
      decisions: ['Kept API surface minimal'],
    });

    expect(client.getStatus().e2eeEnabled).toBe(true);
    expect(client.getStatus().auditHeadHash).toBe(h2.entryHash);
    expect(h1.prevHash).toBe(GENESIS_HASH);
    expect(h2.prevHash).toBe(h1.entryHash);

    await client.flush();
    expect(sentItems).toHaveLength(4);

    const hookRows = sentItems.filter((i) => i.table === 'hook_events');
    expect(hookRows).toHaveLength(2);
    expect(hookRows[0]!.data.seq_num).toBe(1);
    expect(hookRows[0]!.data.prev_hash).toBe(GENESIS_HASH);
    expect(hookRows[0]!.data.entry_hash).toBe(h1.entryHash);
    expect(hookRows[1]!.data.seq_num).toBe(2);
    expect(hookRows[1]!.data.prev_hash).toBe(h1.entryHash);
    expect(hookRows[1]!.data.entry_hash).toBe(h2.entryHash);

    // Re-verify the transmitted hook_events with verifyAuditChain
    const verified = verifyAuditChain(
      hookRows.map((row) => ({
        seq: row.data.seq_num as number,
        prevHash: row.data.prev_hash as string,
        entryHash: row.data.entry_hash as string,
        event: {
          eventType: row.data.event_type as string,
          taskId: row.data.task_id as string | null,
          agentName: row.data.agent_name as string | null,
          toolName: row.data.tool_name as string | null,
          targetPath: row.data.target_path as string | null,
          command: row.data.command as string | null,
          summary: row.data.summary as string | null,
          decision: row.data.decision as string,
          approvalId: row.data.approval_id as string | null,
          createdAt: row.data.event_created_at_ms as number,
        },
      })),
    );
    expect(verified.valid).toBe(true);

    const commentRow = sentItems.find((i) => i.table === 'anchored_comments')!;
    expect(commentRow.data.is_e2ee).toBe(true);
    expect(String(commentRow.data.body).startsWith('enc:v1:')).toBe(true);
    expect(String(commentRow.data.body)).not.toContain('Private code review note');
    expect(await decryptRoomText(String(commentRow.data.body), roomKey)).toBe(
      'Private code review note for @Builder',
    );

    const handoffRow = sentItems.find((i) => i.table === 'handoffs')!;
    expect(handoffRow.data.is_e2ee).toBe(true);
    expect(String(handoffRow.data.summary).startsWith('enc:v1:')).toBe(true);
    expect(String(handoffRow.data.summary)).not.toContain('Ready for merge review');
    expect(await decryptRoomText(String(handoffRow.data.summary), roomKey)).toBe(
      'Ready for merge review after passing checks',
    );
  });

  it('queues cleanly on 500/offline error, retries on next flush, and caps queue size', async () => {
    let fail = true;
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      if (fail) return makeJsonResponse(500, { error: 'boom' });
      return makeJsonResponse(200);
    });

    const client = track(
      new CloudSyncClient({
        cloudUrl: 'https://cloud.forge.example',
        deviceKey: 'dk_retry_test_1234',
        maxQueueSize: 3,
        baseBackoffMs: 100,
        fetchImpl: fetchSpy,
      }),
    );

    client.enqueueApproval({ kind: 'agent-action', title: 'A1', description: 'd1', status: 'pending', requestedBy: 'Sim' });
    client.enqueueApproval({ kind: 'agent-action', title: 'A2', description: 'd2', status: 'pending', requestedBy: 'Sim' });
    client.enqueueApproval({ kind: 'agent-action', title: 'A3', description: 'd3', status: 'pending', requestedBy: 'Sim' });
    client.enqueueApproval({ kind: 'agent-action', title: 'A4', description: 'd4', status: 'pending', requestedBy: 'Sim' });

    expect(client.getStatus().queuedCount).toBe(3);
    expect(client.getDroppedCount()).toBe(1);

    const first = await client.flush();
    expect(first.flushed).toBe(0);
    expect(first.remaining).toBe(3);
    expect(client.getStatus().connected).toBe(false);
    expect(client.getStatus().lastError).toBe('HTTP 500');
    expect(client.getNextAttemptAt()).toBeGreaterThan(0);

    fail = false;
    const second = await client.flush({ ignoreBackoff: true });
    expect(second.flushed).toBe(3);
    expect(second.remaining).toBe(0);
    expect(client.getStatus().connected).toBe(true);
    expect(client.getStatus().syncedCount).toBe(3);
    expect(client.getStatus().lastError).toBeNull();
  });

  it('isApprovalExpired fails closed on missing, invalid, or past/current timestamps', () => {
    const now = 1700000000000;
    expect(isApprovalExpired(undefined, now)).toBe(true);
    expect(isApprovalExpired(null, now)).toBe(true);
    expect(isApprovalExpired('', now)).toBe(true);
    expect(isApprovalExpired('not-a-date', now)).toBe(true);
    expect(isApprovalExpired(Number.NaN, now)).toBe(true);
    expect(isApprovalExpired(Number.POSITIVE_INFINITY, now)).toBe(true);
    expect(isApprovalExpired(0, now)).toBe(true);
    expect(isApprovalExpired(-100, now)).toBe(true);
    expect(isApprovalExpired(new Date('invalid'), now)).toBe(true);
    expect(isApprovalExpired(now - 1, now)).toBe(true);
    expect(isApprovalExpired(now, now)).toBe(true);
    expect(isApprovalExpired(now + 1000, Number.NaN)).toBe(true);

    expect(isApprovalExpired(now + 1, now)).toBe(false);
    expect(isApprovalExpired(new Date(now + 5000), now)).toBe(false);
    expect(isApprovalExpired(new Date(now + 5000).toISOString(), now)).toBe(false);
  });

  it('matches forge-sync Edge Function wire contract, headers, E2EE envelope, and zero disallowed fields', async () => {
    const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
    const edgeFnSrc = readFileSync(
      resolve(repoRoot, 'supabase', 'functions', 'forge-sync', 'index.ts'),
      'utf8',
    );
    const configToml = readFileSync(resolve(repoRoot, 'supabase', 'config.toml'), 'utf8');

    // Verify Edge Function & config.toml declare expected auth/caps/schema columns
    expect(configToml).toMatch(/\[functions\.forge-sync\][\s\S]*?verify_jwt\s*=\s*false/);
    expect(edgeFnSrc).toContain("jsr:@supabase/supabase-js@2.49.1");
    expect(edgeFnSrc).toContain("req.headers.get('x-forge-device-key')");
    expect(edgeFnSrc).toContain("MAX_BODY_BYTES = 512 * 1024");
    expect(edgeFnSrc).toContain('MAX_BATCH_ITEMS = 100');
    expect(edgeFnSrc).toContain(".select('id, room_id, revoked_at')");
    expect(edgeFnSrc).toContain('last_heartbeat_at');
    expect(edgeFnSrc).toContain('E2EE_ENVELOPE_RE');

    const envelopeMatch = edgeFnSrc.match(/const E2EE_ENVELOPE_RE = (\/.*\/);/);
    expect(envelopeMatch).not.toBeNull();
    const edgeEnvelopeRe = new RegExp(envelopeMatch![1]!.slice(1, -1));

    const roomKey = generateRoomKey();
    let capturedUrl = '';
    let capturedMethod = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: { room_id: string; zero_code_retention: boolean; items: CloudSyncItem[] } | null = null;

    const fetchSpy = vi.fn<typeof fetch>(async (url, init) => {
      capturedUrl = String(url);
      capturedMethod = init?.method ?? '';
      capturedHeaders = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      );
      capturedBody = JSON.parse(String(init?.body ?? '{}'));
      return makeJsonResponse(200, {
        ok: true,
        synced: {
          hook_events: 1,
          anchored_comments: 1,
          handoffs: 1,
          approvals: 1,
        },
        rejected: [],
      });
    });

    const deviceKey = 'dk_forge_sync_parity_key_0123456789';
    const roomId = '11111111-2222-4333-8444-555555555555';
    const client = track(
      new CloudSyncClient({
        cloudUrl: 'https://cloud.forge.example',
        deviceKey,
        roomId,
        roomKey,
        fetchImpl: fetchSpy,
      }),
    );

    // Omitting `summary` must still normalize to non-null string (`''`) matching DB NOT NULL & audit hash.
    const chained = client.enqueueHookEvent({
      id: 'ev-1',
      eventType: 'PreToolUse',
      decision: 'allow',
      createdAt: 1700000099000,
      payloadJson: 'DROP',
      content: 'RAW_CODE',
      diff: 'RAW_DIFF',
    });
    await client.enqueueComment({
      id: 'c-1',
      targetType: 'task',
      targetId: 't-1',
      authorId: 'u-1',
      authorName: 'A'.repeat(120),
      authorRole: 'editor',
      body: 'Encrypted comment note',
      resolved: false,
    });
    await client.enqueueHandoff({
      id: 'h-1',
      fromName: 'B'.repeat(120),
      fromKind: 'agent',
      toName: 'C'.repeat(120),
      toKind: 'human',
      summary: 'Encrypted handoff note',
      decisions: ['Keep API small'],
    });
    client.enqueueApproval({
      id: 'a-1',
      kind: 'agent-action',
      title: 'T'.repeat(300),
      description: 'D'.repeat(2500),
      status: 'pending',
      requestedBy: 'R'.repeat(150),
      createdAt: 1700000099000,
      expiresAt: 1700000199000,
    });

    const flushRes = await client.flush();
    expect(flushRes).toEqual({ flushed: 4, remaining: 0, skipped: false });

    expect(capturedUrl).toBe('https://cloud.forge.example/functions/v1/forge-sync');
    expect(capturedMethod).toBe('POST');
    expect(capturedHeaders).toEqual({
      'content-type': 'application/json',
      'x-forge-device-key': deviceKey,
      'x-forge-room-id': roomId,
      'x-forge-zero-code-retention': '1',
      'x-forge-idempotency-key': expect.stringMatching(/^[a-f0-9]{64}$/),
    });

    expect(capturedBody).not.toBeNull();
    expect(capturedBody!.room_id).toBe(roomId);
    expect(capturedBody!.zero_code_retention).toBe(true);
    expect(capturedBody!.items).toHaveLength(4);

    // Zero disallowed source-code keys on any item
    const disallowed = new Set([
      'payload_json', 'payloadjson', 'content', 'diff', 'patch', 'stdout', 'stderr',
      'file_content', 'filecontent', 'source', 'source_code', 'sourcecode', 'code',
      'raw_body', 'rawbody', 'body_raw',
    ]);
    for (const item of capturedBody!.items) {
      for (const key of Object.keys(item.data)) {
        expect(disallowed.has(key.toLowerCase())).toBe(false);
      }
    }

    const hookItem = capturedBody!.items.find((i) => i.table === 'hook_events')!;
    expect(hookItem.data.summary).toBe('');
    expect(hookItem.data.entry_hash).toBe(chained.entryHash);
    expect(
      computeAuditEntryHash(
        hookItem.data.seq_num as number,
        {
          eventType: hookItem.data.event_type as string,
          taskId: hookItem.data.task_id as string | null,
          agentName: hookItem.data.agent_name as string | null,
          toolName: hookItem.data.tool_name as string | null,
          targetPath: hookItem.data.target_path as string | null,
          command: hookItem.data.command as string | null,
          summary: hookItem.data.summary as string,
          decision: hookItem.data.decision as string,
          approvalId: hookItem.data.approval_id as string | null,
          createdAt: hookItem.data.event_created_at_ms as number,
        },
        hookItem.data.prev_hash as string,
      ),
    ).toBe(chained.entryHash);

    // E2EE envelopes produced by client MUST pass the exact regex inside `forge-sync`.
    const commentItem = capturedBody!.items.find((i) => i.table === 'anchored_comments')!;
    expect(commentItem.data.is_e2ee).toBe(true);
    expect(edgeEnvelopeRe.test(String(commentItem.data.body))).toBe(true);
    expect(String(commentItem.data.author_name).length).toBe(80);

    const handoffItem = capturedBody!.items.find((i) => i.table === 'handoffs')!;
    expect(handoffItem.data.is_e2ee).toBe(true);
    expect(edgeEnvelopeRe.test(String(handoffItem.data.summary))).toBe(true);
    expect(String(handoffItem.data.from_name).length).toBe(80);
    expect(String(handoffItem.data.to_name).length).toBe(80);

    // Approval bounds match Postgres CHECK constraints
    const approvalItem = capturedBody!.items.find((i) => i.table === 'approvals')!;
    expect(String(approvalItem.data.title).length).toBe(240);
    expect(String(approvalItem.data.description).length).toBe(2000);
    expect(String(approvalItem.data.requested_by).length).toBe(100);
  });

  it('tracks accepted synced counts accurately when forge-sync reports partial rejections', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () =>
      makeJsonResponse(200, {
        ok: true,
        synced: {
          hook_events: 1,
          anchored_comments: 0,
          handoffs: 0,
          approvals: 0,
        },
        rejected: [{ index: 1, table: 'approvals', reason: 'invalid_expires_at' }],
      }),
    );

    const client = track(
      new CloudSyncClient({
        cloudUrl: 'https://cloud.forge.example',
        deviceKey: 'dk_partial_reject_test_01234',
        fetchImpl: fetchSpy,
      }),
    );

    client.enqueueHookEvent({ eventType: 'Stop', decision: 'allow', summary: 'ok' });
    client.enqueueApproval({
      id: 'a-bad',
      kind: 'agent-action',
      title: 'Missing expiry',
      description: 'desc',
      status: 'pending',
      requestedBy: 'Sim',
    });

    const res = await client.flush();
    expect(res).toEqual({ flushed: 1, remaining: 0, skipped: false });
    expect(client.getStatus().syncedCount).toBe(1);
    expect(client.getStatus().queuedCount).toBe(0);
  });
});
