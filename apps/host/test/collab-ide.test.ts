import { DatabaseSync } from 'node:sqlite';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerCollabIdeRoutes } from '../src/collab/collabIdeRoutes.ts';
import { CollabIdeService, computeContentDigest } from '../src/collab/collabIdeStore.ts';

const OWNER_TOKEN = 'owner-collab-ide-test-secret-token-123456';

interface TestHarness {
  db: DatabaseSync;
  service: CollabIdeService;
  app: FastifyInstance;
  advanceTime: (ms: number) => void;
  onReviewedContentChanged: ReturnType<typeof vi.fn>;
  cleanup: () => Promise<void>;
}

async function createHarness(): Promise<TestHarness> {
  let clock = 1_760_000_000_000;
  const db = new DatabaseSync(':memory:');
  const onReviewedContentChanged = vi.fn();
  const service = new CollabIdeService(db, {
    now: () => clock,
    onReviewedContentChanged,
  });
  const app = Fastify({ logger: false });
  registerCollabIdeRoutes(app, {
    service,
    resolveOwner: (req) => req.headers.authorization === `Bearer ${OWNER_TOKEN}`,
  });
  await app.ready();

  return {
    db,
    service,
    app,
    advanceTime: (ms: number) => {
      clock += ms;
    },
    onReviewedContentChanged,
    cleanup: async () => {
      await app.close();
      db.close();
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function setupRoomWithTwoEditors(h: TestHarness) {
  const roomRes = await h.app.inject({
    method: 'POST',
    url: '/api/collab/rooms',
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    payload: { name: 'Alpha Room', tenantId: 'tenant-a', projectId: 'proj-1' },
  });
  expect(roomRes.statusCode).toBe(201);
  const { room, sessionToken: hostToken } = roomRes.json();

  const invRes = await h.app.inject({
    method: 'POST',
    url: `/api/collab/rooms/${room.id}/invites`,
    headers: { authorization: `Bearer ${hostToken}` },
    payload: { role: 'editor', ttlMinutes: 60, maxUses: 5, label: 'Team editors' },
  });
  expect(invRes.statusCode).toBe(201);
  const { token: inviteToken, invite } = invRes.json();

  const aRes = await h.app.inject({
    method: 'POST',
    url: '/api/collab/invites/accept',
    payload: { token: inviteToken, displayName: 'Alice', clientId: 'client-a' },
  });
  expect(aRes.statusCode).toBe(201);
  const alice = aRes.json();

  const bRes = await h.app.inject({
    method: 'POST',
    url: '/api/collab/invites/accept',
    payload: { token: inviteToken, displayName: 'Bob', clientId: 'client-b' },
  });
  expect(bRes.statusCode).toBe(201);
  const bob = bRes.json();

  return { room, hostToken, inviteToken, invite, alice, bob };
}

describe('Collaborative IDE & Team Management (WS1)', () => {
  it('exposes local-first posture metadata and never stores raw tokens in SQLite', async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);

    const postureRes = await h.app.inject({ method: 'GET', url: '/api/collab/posture' });
    expect(postureRes.statusCode).toBe(200);
    const posture = postureRes.json();
    expect(posture.localFirst).toBe(true);
    expect(posture.exposeLocalHostToInternet).toBe(false);
    expect(posture.sourceKeptLocalByDefault).toBe(true);
    expect(posture.shareConsentRequired).toBe(true);

    const { inviteToken, alice } = await setupRoomWithTwoEditors(h);

    const inviteRows = h.db.prepare('SELECT token_hash FROM collab_ide_invites').all() as Array<{ token_hash: string }>;
    expect(inviteRows.length).toBe(1);
    expect(inviteRows[0]!.token_hash).not.toBe(inviteToken);
    expect(inviteRows[0]!.token_hash).toMatch(/^[a-f0-9]{64}$/);

    const sessionRows = h.db.prepare('SELECT token_hash FROM collab_ide_sessions').all() as Array<{ token_hash: string }>;
    for (const r of sessionRows) {
      expect(r.token_hash).not.toBe(alice.sessionToken);
      expect(r.token_hash).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('supports concurrent non-overlapping edits with 3-way merge, explicit conflicts, and per-client undo/redo', async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);
    const { room, hostToken, alice, bob } = await setupRoomWithTwoEditors(h);

    const initial = [
      'line 1',
      'line 2',
      'line 3',
      'line 4',
      'line 5',
      'line 6',
      'line 7',
      'line 8',
    ].join('\n');

    const createRes = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/buffers`,
      headers: { authorization: `Bearer ${hostToken}` },
      payload: {
        filePath: 'src/app.ts',
        content: initial,
        shareConsent: true,
        taskId: 'task-42',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const buffer = createRes.json();
    expect(buffer.version).toBe(1);

    // Alice edits line 1 based on version 1
    const patchARes = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/buffers/${buffer.id}/patch`,
      headers: { authorization: `Bearer ${alice.sessionToken}` },
      payload: {
        baseVersion: 1,
        clientId: 'client-a',
        clientEventId: 'evt-a-1',
        operations: [{ kind: 'replace-lines', startLine: 1, endLine: 1, lines: ['line 1 (alice)'] }],
      },
    });
    expect(patchARes.statusCode).toBe(200);
    const patchA = patchARes.json();
    expect(patchA.status).toBe('applied');
    expect(patchA.buffer.version).toBe(2);

    // Deduplicate Alice's retry with same clientEventId
    const dupRes = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/buffers/${buffer.id}/patch`,
      headers: { authorization: `Bearer ${alice.sessionToken}` },
      payload: {
        baseVersion: 1,
        clientId: 'client-a',
        clientEventId: 'evt-a-1',
        operations: [{ kind: 'replace-lines', startLine: 1, endLine: 1, lines: ['line 1 (alice)'] }],
      },
    });
    expect(dupRes.statusCode).toBe(200);
    expect(dupRes.json().status).toBe('duplicate');
    expect(dupRes.json().buffer.version).toBe(2);
    expect(dupRes.json().seq).toBe(patchA.seq);

    // Bob edits line 8 concurrently based on stale version 1 -> clean 3-way merge!
    const patchBRes = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/buffers/${buffer.id}/patch`,
      headers: { authorization: `Bearer ${bob.sessionToken}` },
      payload: {
        baseVersion: 1,
        clientId: 'client-b',
        clientEventId: 'evt-b-1',
        operations: [{ kind: 'replace-lines', startLine: 8, endLine: 8, lines: ['line 8 (bob)'] }],
      },
    });
    expect(patchBRes.statusCode).toBe(200);
    const patchB = patchBRes.json();
    expect(patchB.status).toBe('merged');
    expect(patchB.buffer.version).toBe(3);
    expect(patchB.buffer.content).toContain('line 1 (alice)');
    expect(patchB.buffer.content).toContain('line 8 (bob)');

    // Conflicting edit on line 1 based on version 1 -> explicit 409 conflict without corrupting buffer
    const conflictRes = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/buffers/${buffer.id}/patch`,
      headers: { authorization: `Bearer ${bob.sessionToken}` },
      payload: {
        baseVersion: 1,
        clientId: 'client-b',
        clientEventId: 'evt-b-conflict',
        operations: [{ kind: 'replace-lines', startLine: 1, endLine: 1, lines: ['line 1 (bob conflict)'] }],
      },
    });
    expect(conflictRes.statusCode).toBe(409);
    const conflictBody = conflictRes.json();
    expect(conflictBody.status).toBe('conflict');
    expect(conflictBody.conflicts.length).toBeGreaterThan(0);
    expect(conflictBody.buffer.content).toContain('line 1 (alice)');
    expect(conflictBody.buffer.content).toContain('line 8 (bob)');

    // Alice undoes her edit safely while preserving Bob's unrelated line 8 edit!
    const undoRes = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/buffers/${buffer.id}/undo`,
      headers: { authorization: `Bearer ${alice.sessionToken}` },
      payload: { clientId: 'client-a' },
    });
    expect(undoRes.statusCode).toBe(200);
    const undo = undoRes.json();
    expect(undo.status).toBe('undone');
    expect(undo.buffer.content.split('\n')[0]).toBe('line 1');
    expect(undo.buffer.content.split('\n')[7]).toBe('line 8 (bob)');

    // Redo restores Alice's edit while keeping Bob's edit
    const redoRes = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/buffers/${buffer.id}/redo`,
      headers: { authorization: `Bearer ${alice.sessionToken}` },
      payload: { clientId: 'client-a' },
    });
    expect(redoRes.statusCode).toBe(200);
    expect(redoRes.json().status).toBe('redone');
    expect(redoRes.json().buffer.content.split('\n')[0]).toBe('line 1 (alice)');
    expect(redoRes.json().buffer.content.split('\n')[7]).toBe('line 8 (bob)');

    // Replay events from seq cursor for reconnecting client
    const replayRes = await h.app.inject({
      method: 'GET',
      url: `/api/collab/rooms/${room.id}/events?sinceSeq=${patchA.seq}`,
      headers: { authorization: `Bearer ${bob.sessionToken}` },
    });
    expect(replayRes.statusCode).toBe(200);
    const replay = replayRes.json();
    expect(replay.events.map((e: { type: string }) => e.type)).toEqual(
      expect.arrayContaining(['buffer.merged', 'buffer.undone', 'buffer.redone']),
    );
    expect(replay.events.every((e: { seq: number }) => e.seq > patchA.seq)).toBe(true);
    // Ensure deduplicated evt-a-1 did not appear again
    expect(replay.events.filter((e: { clientEventId: string | null }) => e.clientEventId === 'evt-a-1')).toHaveLength(0);

    // Verification invalidation hook fired on each digest change
    expect(h.onReviewedContentChanged).toHaveBeenCalledWith('task-42', 'src/app.ts', patchA.buffer.contentDigest);
    expect(h.onReviewedContentChanged).toHaveBeenCalledWith('task-42', 'src/app.ts', patchB.buffer.contentDigest);
  });

  it('enforces cross-room isolation, expired/revoked invites, and immediate session revocation', async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);

    const { room: roomA, hostToken: hostA, alice } = await setupRoomWithTwoEditors(h);

    const roomBRes = await h.app.inject({
      method: 'POST',
      url: '/api/collab/rooms',
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
      payload: { name: 'Beta Room', tenantId: 'tenant-b' },
    });
    const roomB = roomBRes.json().room;

    // Cross-room access rejected with 403
    const crossRes = await h.app.inject({
      method: 'GET',
      url: `/api/collab/rooms/${roomB.id}/snapshot`,
      headers: { authorization: `Bearer ${alice.sessionToken}` },
    });
    expect(crossRes.statusCode).toBe(403);
    expect(crossRes.json().code).toBe('CROSS_ROOM_ACCESS');

    // Create short-lived invite & verify expiry
    const shortInvRes = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${roomA.id}/invites`,
      headers: { authorization: `Bearer ${hostA}` },
      payload: { role: 'viewer', ttlMinutes: 2, maxUses: 1 },
    });
    const shortInv = shortInvRes.json();

    h.advanceTime(3 * 60_000);
    const expiredRes = await h.app.inject({
      method: 'POST',
      url: '/api/collab/invites/accept',
      payload: { token: shortInv.token, displayName: 'Late User' },
    });
    expect(expiredRes.statusCode).toBe(403);
    expect(expiredRes.json().code).toBe('INVITE_EXPIRED');

    // Revoke invite invalidates linked sessions immediately
    const tempInvRes = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${roomA.id}/invites`,
      headers: { authorization: `Bearer ${hostA}` },
      payload: { role: 'editor', ttlMinutes: 60 },
    });
    const tempInv = tempInvRes.json();
    const charlie = (
      await h.app.inject({
        method: 'POST',
        url: '/api/collab/invites/accept',
        payload: { token: tempInv.token, displayName: 'Charlie' },
      })
    ).json();

    const inRoom = async () =>
      ((await h.app.inject({ method: 'GET', url: `/api/collab/rooms/${roomA.id}/snapshot`, headers: { authorization: `Bearer ${hostA}` } }))
        .json().presence as Array<{ displayName: string }>).map((p) => p.displayName).sort();
    for (const person of [alice, charlie]) {
      await h.app.inject({
        method: 'POST',
        url: `/api/collab/rooms/${roomA.id}/presence`,
        headers: { authorization: `Bearer ${person.sessionToken}` },
        payload: { clientId: 'browser', activeFilePath: null, cursor: null, status: 'active' },
      });
    }
    expect(await inRoom()).toEqual(['Alice', 'Charlie']);

    const revokeInvRes = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${roomA.id}/invites/${tempInv.invite.id}/revoke`,
      headers: { authorization: `Bearer ${hostA}` },
      payload: { revokeSessions: true },
    });
    expect(revokeInvRes.statusCode).toBe(200);

    const charlieAfter = await h.app.inject({
      method: 'GET',
      url: `/api/collab/rooms/${roomA.id}/buffers`,
      headers: { authorization: `Bearer ${charlie.sessionToken}` },
    });
    expect(charlieAfter.statusCode).toBe(401);
    expect(await inRoom()).toEqual(['Alice']);

    // Direct session revocation rejects Alice immediately
    const revSessRes = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${roomA.id}/sessions/${alice.session.id}/revoke`,
      headers: { authorization: `Bearer ${hostA}` },
    });
    expect(revSessRes.statusCode).toBe(200);

    const aliceAfter = await h.app.inject({
      method: 'GET',
      url: `/api/collab/rooms/${roomA.id}/buffers`,
      headers: { authorization: `Bearer ${alice.sessionToken}` },
    });
    expect(aliceAfter.statusCode).toBe(401);
    expect(await inRoom()).toEqual([]);
  });

  it('enforces viewer read-only, shareConsent gating, file locks, and ownedPaths permissions', async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);
    const { room, hostToken, alice, bob } = await setupRoomWithTwoEditors(h);

    // Create a viewer
    const viewerInv = (
      await h.app.inject({
        method: 'POST',
        url: `/api/collab/rooms/${room.id}/invites`,
        headers: { authorization: `Bearer ${hostToken}` },
        payload: { role: 'viewer' },
      })
    ).json();
    const viewer = (
      await h.app.inject({
        method: 'POST',
        url: '/api/collab/invites/accept',
        payload: { token: viewerInv.token, displayName: 'Vera' },
      })
    ).json();

    // Buffer created WITHOUT shareConsent keeps source local by default
    const secretBuf = (
      await h.app.inject({
        method: 'POST',
        url: `/api/collab/rooms/${room.id}/buffers`,
        headers: { authorization: `Bearer ${hostToken}` },
        payload: { filePath: 'src/secrets.ts', content: 'export const x = 1;' },
      })
    ).json();
    expect(secretBuf.shareConsent).toBe(false);

    const editorReadBefore = (
      await h.app.inject({
        method: 'GET',
        url: `/api/collab/rooms/${room.id}/buffers/${secretBuf.id}`,
        headers: { authorization: `Bearer ${alice.sessionToken}` },
      })
    ).json();
    expect(editorReadBefore.content).toBe('');
    expect(editorReadBefore.consentRequired).toBe(true);

    // Non-host edit without consent is rejected
    const editNoConsent = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/buffers/${secretBuf.id}/patch`,
      headers: { authorization: `Bearer ${alice.sessionToken}` },
      payload: { baseVersion: 1, operations: [{ kind: 'set-content', content: 'hack' }] },
    });
    expect(editNoConsent.statusCode).toBe(403);
    expect(editNoConsent.json().code).toBe('CONSENT_REQUIRED');

    // Editor cannot grant consent
    const editorConsent = await h.app.inject({
      method: 'PATCH',
      url: `/api/collab/rooms/${room.id}/buffers/${secretBuf.id}/consent`,
      headers: { authorization: `Bearer ${alice.sessionToken}` },
      payload: { shareConsent: true },
    });
    expect(editorConsent.statusCode).toBe(403);

    // Host grants consent, restricts Alice's ownedPaths to src/ui, locks file to Bob
    await h.app.inject({
      method: 'PATCH',
      url: `/api/collab/rooms/${room.id}/buffers/${secretBuf.id}/consent`,
      headers: { authorization: `Bearer ${hostToken}` },
      payload: { shareConsent: true },
    });
    const viewerReadAfter = (
      await h.app.inject({
        method: 'GET',
        url: `/api/collab/rooms/${room.id}/buffers/${secretBuf.id}`,
        headers: { authorization: `Bearer ${viewer.sessionToken}` },
      })
    ).json();
    expect(viewerReadAfter.content).toBe('export const x = 1;');

    // Viewer is strictly read-only
    const viewerPatch = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/buffers/${secretBuf.id}/patch`,
      headers: { authorization: `Bearer ${viewer.sessionToken}` },
      payload: { baseVersion: 1, operations: [{ kind: 'set-content', content: 'nope' }] },
    });
    expect(viewerPatch.statusCode).toBe(403);

    // Lock to Bob -> Alice blocked with FILE_LOCKED
    await h.app.inject({
      method: 'PATCH',
      url: `/api/collab/rooms/${room.id}/buffers/${secretBuf.id}/permissions`,
      headers: { authorization: `Bearer ${hostToken}` },
      payload: { lockedByMemberId: bob.member.id },
    });
    const aliceLocked = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/buffers/${secretBuf.id}/patch`,
      headers: { authorization: `Bearer ${alice.sessionToken}` },
      payload: { baseVersion: 1, operations: [{ kind: 'set-content', content: 'blocked' }] },
    });
    expect(aliceLocked.statusCode).toBe(403);
    expect(aliceLocked.json().code).toBe('FILE_LOCKED');

    // Unlock and restrict Alice's ownedPaths to src/ui -> editing src/secrets.ts fails OWNERSHIP_DENIED
    await h.app.inject({
      method: 'PATCH',
      url: `/api/collab/rooms/${room.id}/buffers/${secretBuf.id}/permissions`,
      headers: { authorization: `Bearer ${hostToken}` },
      payload: { lockedByMemberId: null },
    });
    await h.app.inject({
      method: 'PATCH',
      url: `/api/collab/rooms/${room.id}/members/${alice.member.id}`,
      headers: { authorization: `Bearer ${hostToken}` },
      payload: { ownedPaths: ['src/ui'] },
    });
    const aliceOutside = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/buffers/${secretBuf.id}/patch`,
      headers: { authorization: `Bearer ${alice.sessionToken}` },
      payload: { baseVersion: 1, operations: [{ kind: 'set-content', content: 'outside' }] },
    });
    expect(aliceOutside.statusCode).toBe(403);
    expect(aliceOutside.json().code).toBe('OWNERSHIP_DENIED');

    // Path traversal rejected
    const traversal = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/buffers`,
      headers: { authorization: `Bearer ${hostToken}` },
      payload: { filePath: '../outside.txt', content: 'bad' },
    });
    expect(traversal.statusCode).toBe(400);
    expect(traversal.json().code).toBe('INVALID_PATH');
  });

  it('tracks revision-aware comments, rejects stale approvals, pins context with stale detection, searches, and verifies audit chain', async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);
    const { room, hostToken, alice } = await setupRoomWithTwoEditors(h);

    const buf = (
      await h.app.inject({
        method: 'POST',
        url: `/api/collab/rooms/${room.id}/buffers`,
        headers: { authorization: `Bearer ${hostToken}` },
        payload: { filePath: 'src/auth.ts', content: 'export const verify = () => true;\n', shareConsent: true, taskId: 'task-auth' },
      })
    ).json();
    const digestV1 = computeContentDigest('export const verify = () => true;\n');
    expect(buf.contentDigest).toBe(digestV1);

    // Pin file to mission
    const pin = (
      await h.app.inject({
        method: 'POST',
        url: `/api/collab/rooms/${room.id}/context/pins`,
        headers: { authorization: `Bearer ${hostToken}` },
        payload: { missionId: 'm-1', taskId: 'task-auth', filePath: 'src/auth.ts', note: 'Auth contract', shareConsent: true },
      })
    ).json();
    expect(pin.stale).toBe(false);

    // Add shared decision & handoff note
    const decision = (
      await h.app.inject({
        method: 'POST',
        url: `/api/collab/rooms/${room.id}/context/notes`,
        headers: { authorization: `Bearer ${hostToken}` },
        payload: {
          missionId: 'm-1',
          taskId: 'task-auth',
          kind: 'decision',
          title: 'Use SHA-256 token hashing',
          body: 'Never store raw invitation or session tokens in SQLite.',
          tags: ['security', 'auth'],
          scopePaths: ['src/auth.ts'],
          shareConsent: true,
        },
      })
    ).json();

    // Add revision-aware comment bound to v1 digest
    const commentV1 = (
      await h.app.inject({
        method: 'POST',
        url: `/api/collab/rooms/${room.id}/comments`,
        headers: { authorization: `Bearer ${alice.sessionToken}` },
        payload: { filePath: 'src/auth.ts', taskId: 'task-auth', startLine: 1, body: 'Looks good on v1' },
      })
    ).json();
    expect(commentV1.contentDigest).toBe(digestV1);
    expect(commentV1.stale).toBe(false);

    // Edit buffer -> digest changes -> comment & pin turn stale & invalidation hook fires
    const patchRes = (
      await h.app.inject({
        method: 'POST',
        url: `/api/collab/rooms/${room.id}/buffers/${buf.id}/patch`,
        headers: { authorization: `Bearer ${alice.sessionToken}` },
        payload: {
          baseVersion: 1,
          operations: [{ kind: 'set-content', content: 'export const verify = (t: string) => Boolean(t);\n' }],
        },
      })
    ).json();
    const digestV2 = patchRes.buffer.contentDigest;
    expect(digestV2).not.toBe(digestV1);
    expect(h.onReviewedContentChanged).toHaveBeenCalledWith('task-auth', 'src/auth.ts', digestV2);

    // Stale approval with v1 expectedDigest MUST be rejected with 409
    const staleApprove = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/comments/${commentV1.id}/approve`,
      headers: { authorization: `Bearer ${hostToken}` },
      payload: { expectedDigest: digestV1 },
    });
    expect(staleApprove.statusCode).toBe(409);
    expect(staleApprove.json().code).toBe('STALE_APPROVAL');

    // Fresh comment on v2 approves cleanly with matching digest
    const commentV2 = (
      await h.app.inject({
        method: 'POST',
        url: `/api/collab/rooms/${room.id}/comments`,
        headers: { authorization: `Bearer ${alice.sessionToken}` },
        payload: { filePath: 'src/auth.ts', taskId: 'task-auth', startLine: 1, body: 'Verified v2' },
      })
    ).json();
    const approveOk = await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/comments/${commentV2.id}/approve`,
      headers: { authorization: `Bearer ${hostToken}` },
      payload: { expectedDigest: digestV2, note: 'LGTM' },
    });
    expect(approveOk.statusCode).toBe(200);
    expect(approveOk.json().approvedDigest).toBe(digestV2);

    // Verify pinned file is flagged stale
    const pinsAfter = (
      await h.app.inject({
        method: 'GET',
        url: `/api/collab/rooms/${room.id}/context/pins?missionId=m-1`,
        headers: { authorization: `Bearer ${alice.sessionToken}` },
      })
    ).json();
    expect(pinsAfter[0].stale).toBe(true);
    expect(pinsAfter[0].currentDigest).toBe(digestV2);

    // Search retrieves decision, pin, and comments
    const searchRes = (
      await h.app.inject({
        method: 'GET',
        url: `/api/collab/rooms/${room.id}/context/search?q=SHA-256`,
        headers: { authorization: `Bearer ${alice.sessionToken}` },
      })
    ).json();
    expect(searchRes.some((r: { id: string }) => r.id === decision.id)).toBe(true);

    // Delete controls work
    const delNote = await h.app.inject({
      method: 'DELETE',
      url: `/api/collab/rooms/${room.id}/context/notes/${decision.id}`,
      headers: { authorization: `Bearer ${hostToken}` },
    });
    expect(delNote.statusCode).toBe(200);

    // Presence TTL expires cleanly
    await h.app.inject({
      method: 'POST',
      url: `/api/collab/rooms/${room.id}/presence`,
      headers: { authorization: `Bearer ${alice.sessionToken}` },
      payload: { activeFilePath: 'src/auth.ts', cursor: { line: 1, column: 8 }, ttlMs: 5000, status: 'editing' },
    });
    const presentNow = (
      await h.app.inject({
        method: 'GET',
        url: `/api/collab/rooms/${room.id}/presence`,
        headers: { authorization: `Bearer ${hostToken}` },
      })
    ).json();
    expect(presentNow.length).toBe(1);
    h.advanceTime(6000);
    const presentLater = (
      await h.app.inject({
        method: 'GET',
        url: `/api/collab/rooms/${room.id}/presence`,
        headers: { authorization: `Bearer ${hostToken}` },
      })
    ).json();
    expect(presentLater.length).toBe(0);

    // Immutable hash-chained audit verification passes, then detects SQLite tampering
    const auditOk = (
      await h.app.inject({
        method: 'GET',
        url: `/api/collab/rooms/${room.id}/audit/verify`,
        headers: { authorization: `Bearer ${hostToken}` },
      })
    ).json();
    expect(auditOk.valid).toBe(true);
    expect(auditOk.total).toBeGreaterThan(5);

    h.db.prepare(`UPDATE collab_ide_audit SET detail = 'tampered' WHERE seq = (SELECT MIN(seq) FROM collab_ide_audit)`).run();
    const auditBad = (
      await h.app.inject({
        method: 'GET',
        url: `/api/collab/rooms/${room.id}/audit/verify`,
        headers: { authorization: `Bearer ${hostToken}` },
      })
    ).json();
    expect(auditBad.valid).toBe(false);
    expect(auditBad.brokenAtSeq).not.toBeNull();
  });
});
