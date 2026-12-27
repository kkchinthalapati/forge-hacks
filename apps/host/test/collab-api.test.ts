import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerEvent } from '@forge/protocol';
import {
  computeFormatBits,
  encodeQrMatrix,
  generateQrSvg,
  normalizeRoomCode,
  RoomManager,
} from '../src/collab/index.ts';
import { ForgeDb, generateToken } from '../src/db/database.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { ensureForgeShims } from '../src/runtime/shims.ts';
import { createServer } from '../src/server.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const temps: string[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

function initGitRepo(dir: string): void {
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'collab-test', type: 'module' }));
  writeFileSync(path.join(dir, 'index.js'), 'export const hello = "world";\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@forge.local'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

async function setupHost(opts?: { lanEnabled?: boolean; withRepo?: boolean; publicOrigin?: string }) {
  const dataDir = makeTempDir('forge-collab-data-');
  const repoDir = opts?.withRepo ? makeTempDir('forge-collab-repo-') : null;
  if (repoDir) initGitRepo(repoDir);

  const db = new ForgeDb(':memory:');
  const git = new GitService();
  const sessions = new SessionManager();
  const verifier = new VerificationEngine(git);
  const binDir = ensureForgeShims(dataDir);
  const ownerToken = 'owner-collab-test-token-123456';
  const orch = new OrchestrationService({
    db,
    git,
    sessions,
    verifier,
    binDir,
    apiUrl: 'http://127.0.0.1:0',
    enableSimulator: true,
  });
  const roomManager = new RoomManager({
    db,
    port: 4317,
    lanEnabled: opts?.lanEnabled ?? false,
    publicOrigin: opts?.publicOrigin,
    roomCode: 'FRG482',
  });
  const server = await createServer({
    orchestration: orch,
    ownerToken,
    clientDistDir: path.join(dataDir, 'nonexistent-dist'),
    lanEnabled: opts?.lanEnabled ?? false,
    port: 4317,
    allowedOrigins: opts?.publicOrigin ? [opts.publicOrigin] : undefined,
    roomManager,
  });

  const cleanup = async () => {
    await server.close();
    roomManager.close();
    orch.close();
    db.close();
  };

  return { dataDir, repoDir, db, git, sessions, orch, roomManager, server, ownerToken, cleanup };
}

function openWs(url: string): Promise<{
  ws: WebSocket;
  messages: ServerEvent[];
  waitFor: <T extends ServerEvent['type']>(
    type: T,
    predicate?: (ev: Extract<ServerEvent, { type: T }>) => boolean,
    timeoutMs?: number,
  ) => Promise<Extract<ServerEvent, { type: T }>>;
  waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: ServerEvent[] = [];
    const listeners = new Set<(ev: ServerEvent) => void>();
    let closed: { code: number; reason: string } | null = null;
    const closeListeners = new Set<(info: { code: number; reason: string }) => void>();

    ws.onmessage = (e) => {
      const parsed = JSON.parse(String(e.data)) as ServerEvent;
      messages.push(parsed);
      for (const l of [...listeners]) l(parsed);
    };
    ws.onclose = (e) => {
      closed = { code: e.code, reason: e.reason };
      for (const l of [...closeListeners]) l(closed);
    };
    ws.onerror = () => {
      // handled by close if failing during handshake
    };
    ws.onopen = () => {
      resolve({
        ws,
        messages,
        waitFor(type, predicate, timeoutMs = 4000) {
          const hit = messages.find(
            (m): m is Extract<ServerEvent, { type: typeof type }> =>
              m.type === type && (!predicate || predicate(m as Extract<ServerEvent, { type: typeof type }>)),
          );
          if (hit) return Promise.resolve(hit);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              listeners.delete(onMsg);
              rej(new Error(`Timed out waiting for WS event "${type}" (saw: ${messages.map((m) => m.type).join(', ')})`));
            }, timeoutMs);
            const onMsg = (ev: ServerEvent) => {
              if (ev.type === type && (!predicate || predicate(ev as Extract<ServerEvent, { type: typeof type }>))) {
                clearTimeout(timer);
                listeners.delete(onMsg);
                res(ev as Extract<ServerEvent, { type: typeof type }>);
              }
            };
            listeners.add(onMsg);
          });
        },
        waitForClose(timeoutMs = 4000) {
          if (closed) return Promise.resolve(closed);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              closeListeners.delete(onClose);
              rej(new Error('Timed out waiting for WS close'));
            }, timeoutMs);
            const onClose = (info: { code: number; reason: string }) => {
              clearTimeout(timer);
              closeListeners.delete(onClose);
              res(info);
            };
            closeListeners.add(onClose);
          });
        },
      });
    };
    setTimeout(() => {
      if (ws.readyState === WebSocket.CONNECTING) {
        reject(new Error(`WS failed to open: ${url}`));
      }
    }, 4000);
  });
}

afterEach(() => {
  while (temps.length) {
    const d = temps.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('QR Code generator (ISO/IEC 18004 mathematical verification)', () => {
  it('computes canonical ISO/IEC 18004 format information bits', () => {
    expect(computeFormatBits('M', 0)).toBe(0x5412);
    expect(computeFormatBits('L', 0)).toBe(0x77c4);
  });

  it('draws exact finder patterns, separators, timing patterns, and dark module', () => {
    const matrix = encodeQrMatrix('http://192.168.1.10:4317/join?code=FRG482&token=fj_test1234567890', 'M');
    const n = matrix.size;
    expect(matrix.version).toBeGreaterThanOrEqual(1);
    expect(matrix.version).toBeLessThanOrEqual(6);
    expect(n).toBe(17 + 4 * matrix.version);

    const checkFinder = (top: number, left: number) => {
      for (let dr = 0; dr < 7; dr++) {
        for (let dc = 0; dc < 7; dc++) {
          const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
          const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
          expect(matrix.modules[top + dr]![left + dc]).toBe(onBorder || inCenter);
        }
      }
    };
    checkFinder(0, 0);
    checkFinder(0, n - 7);
    checkFinder(n - 7, 0);

    // Separators must be light (false)
    for (let i = 0; i < 8; i++) {
      expect(matrix.modules[7]![i]).toBe(false);
      expect(matrix.modules[i]![7]).toBe(false);
      expect(matrix.modules[7]![n - 1 - i]).toBe(false);
      expect(matrix.modules[n - 8]![i]).toBe(false);
    }

    // Timing patterns alternate dark/light starting dark at index 8
    for (let i = 8; i < n - 8; i++) {
      expect(matrix.modules[6]![i]).toBe(i % 2 === 0);
      expect(matrix.modules[i]![6]).toBe(i % 2 === 0);
    }

    // Mandatory dark module
    expect(matrix.modules[4 * matrix.version + 9]![8]).toBe(true);
  });

  it('supports version capacity up to V6-L (134 bytes) and emits valid dark-on-white SVG', () => {
    const small = encodeQrMatrix('hello', 'M');
    expect(small.version).toBe(1);

    const stepped = encodeQrMatrix('x'.repeat(120), 'M');
    expect(stepped.version).toBe(6);
    expect(stepped.ecLevel).toBe('L');

    expect(() => encodeQrMatrix('x'.repeat(135), 'L')).toThrow(RangeError);

    const svg = generateQrSvg('http://127.0.0.1:4317/join?code=FRG482&token=fj_abc', { ecLevel: 'M', sizePx: 200 });
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).toContain('fill="#ffffff"');
    expect(svg).toContain('fill="#000000"');
    expect(svg).toContain('<path d="M');
    expect(svg).toContain('shape-rendering="crispEdges"');
  });
});

describe('SQLite DB fixes, migrations & seeded policies', () => {
  it('returns the newest limit messages in chronological order after >300 inserts', () => {
    const db = new ForgeDb(':memory:');
    try {
      const baseTs = 1_700_000_000_000;
      for (let i = 1; i <= 350; i++) {
        db.addMessage({
          id: `msg-${i}`,
          projectId: 'p1',
          missionId: null,
          taskId: null,
          fromKind: 'human',
          fromId: 'host',
          fromName: 'Host',
          toTarget: 'all',
          kind: 'message',
          body: `Message #${i}`,
          createdAt: baseTs, // identical timestamps test rowid tie-breaker
        });
      }
      const msgs = db.listMessages('p1', 300);
      expect(msgs).toHaveLength(300);
      expect(msgs[0]?.id).toBe('msg-51');
      expect(msgs[299]?.id).toBe('msg-350');
    } finally {
      db.close();
    }
  });

  it('seeds the 5 default hook policies and supports indexed ID lookups & extended approvals', () => {
    const db = new ForgeDb(':memory:');
    try {
      const policies = db.listHookPolicies();
      expect(policies.map((p) => p.ruleKey).sort()).toEqual([
        'approve-shell-commands',
        'auto-verify-on-stop',
        'block-leaked-secrets',
        'enforce-owned-paths',
        'warn-overlapping-edits',
      ]);

      const now = Date.now();
      db.upsertProject({
        id: 'proj-1',
        name: 'Demo',
        rootPath: '/tmp/demo',
        defaultBranch: 'main',
        isGitRepo: true,
        verifyConfig: { typecheckCmd: null, testCmd: null, buildCmd: null, regressionCmd: null, autoVerify: true, autoRepair: true, maxRepairAttempts: 2 },
        createdAt: now,
        updatedAt: now,
      });
      expect(db.getProject('proj-1')?.name).toBe('Demo');
      expect(db.getProject('missing')).toBeNull();

      db.upsertApproval({
        id: 'appr-1',
        projectId: 'proj-1',
        missionId: null,
        taskId: null,
        sessionId: 'sess-1',
        kind: 'agent-action',
        title: 'Run npm install',
        description: 'Needs approval',
        status: 'pending',
        requestedBy: 'claude',
        decidedBy: null,
        decisionNote: null,
        toolName: 'Bash',
        targetPath: 'package.json',
        command: 'npm install',
        hookEventId: 'hook-1',
        createdAt: now,
        decidedAt: null,
      });
      const fetched = db.getApproval('appr-1');
      expect(fetched?.toolName).toBe('Bash');
      expect(fetched?.targetPath).toBe('package.json');
      expect(fetched?.command).toBe('npm install');
      expect(fetched?.hookEventId).toBe('hook-1');
    } finally {
      db.close();
    }
  });
});

describe('Orchestration hardening', () => {
  it('rejects editing non-editable tasks and rejects dependency cycles', async () => {
    const h = await setupHost({ withRepo: true });
    try {
      const project = await h.orch.addProject({ rootPath: h.repoDir!, name: 'guard-test' });
      const { mission } = await h.orch.createMission({
        projectId: project.id,
        title: 'Cycle test',
        objective: 'Check guards',
        acceptanceCriteria: ['No cycles'],
        autoPropose: false,
      });
      const a = await h.orch.addManualTask(mission.id, { title: 'A', ownedPaths: ['src/a.ts'] });
      const b = await h.orch.addManualTask(mission.id, { title: 'B', ownedPaths: ['src/b.ts'], dependsOn: [a.id] });
      const c = await h.orch.addManualTask(mission.id, { title: 'C', ownedPaths: ['src/c.ts'], dependsOn: [b.id] });

      // Self-dependency cycle
      await expect(h.orch.updateTask(a.id, { dependsOn: [a.id] })).rejects.toThrow(/cycle/i);
      // Indirect cycle: A -> C -> B -> A
      await expect(h.orch.updateTask(a.id, { dependsOn: [c.id] })).rejects.toThrow(/cycle/i);

      // Non-editable statuses (review is intentionally editable so scope edits can invalidate evidence)
      for (const status of ['running', 'verifying', 'done'] as const) {
        h.db.upsertTask({ ...a, status });
        await expect(h.orch.updateTask(a.id, { title: 'Nope' })).rejects.toThrow(/cannot be edited/i);
      }
    } finally {
      await h.cleanup();
    }
  });
});

describe('Multiplayer room, RBAC, kick, hooks, comments, handoffs & WS', () => {
  it('generates HTTPS invite links and QR codes for a host behind a proxy', async () => {
    const publicOrigin = 'https://forge.example.com';
    const h = await setupHost({ publicOrigin });
    try {
      const result = await h.server.inject({
        method: 'POST',
        url: '/api/room/invite',
        headers: { authorization: `Bearer ${h.ownerToken}`, origin: publicOrigin },
        payload: { role: 'viewer' },
      });
      expect(result.statusCode).toBe(200);
      const invite = result.json();
      const joinUrl = new URL(invite.publicUrl);
      expect(joinUrl.origin).toBe(publicOrigin);
      expect(joinUrl.pathname).toBe('/join');
      expect(invite.qrSvg).toBe(generateQrSvg(joinUrl.href, { ecLevel: 'M', sizePx: 220 }));

      const join = await h.server.inject({
        method: 'POST',
        url: '/api/room/join',
        headers: { origin: publicOrigin },
        payload: {
          roomCode: joinUrl.searchParams.get('code'),
          joinToken: joinUrl.searchParams.get('token'),
          displayName: 'Remote viewer',
        },
      });
      expect(join.statusCode).toBe(200);
      expect(join.json().participant.role).toBe('viewer');
    } finally {
      await h.cleanup();
    }
  });

  it('enforces room invites, normalized room codes, RBAC (host/editor/viewer), and revoke/kick', async () => {
    const h = await setupHost({ withRepo: true });
    try {
      const project = await h.orch.addProject({ rootPath: h.repoDir!, name: 'room-proj' });
      const { mission } = await h.orch.createMission({
        projectId: project.id,
        title: 'Room mission',
        objective: 'Test RBAC',
        acceptanceCriteria: [],
        autoPropose: false,
      });
      const task = await h.orch.addManualTask(mission.id, { title: 'T1', ownedPaths: ['src/t1.ts'] });

      // Host creates editor + viewer invites
      const edInviteRes = await h.server.inject({
        method: 'POST',
        url: '/api/room/invite',
        headers: { authorization: `Bearer ${h.ownerToken}` },
        payload: { role: 'editor', ttlMinutes: 30 },
      });
      expect(edInviteRes.statusCode).toBe(200);
      const edInvite = edInviteRes.json() as { roomCode: string; joinToken: string; qrSvg: string };
      expect(normalizeRoomCode('frg-482')).toBe(edInvite.roomCode);
      expect(edInvite.qrSvg).toContain('<svg');

      const vwInviteRes = await h.server.inject({
        method: 'POST',
        url: '/api/room/invite',
        headers: { authorization: `Bearer ${h.ownerToken}` },
        payload: { role: 'viewer', ttlMinutes: 30 },
      });
      const vwInvite = vwInviteRes.json() as { roomCode: string; joinToken: string };

      // Join token itself is NOT accepted as API bearer token
      const rawJoinUse = await h.server.inject({
        method: 'GET',
        url: '/api/room',
        headers: { authorization: `Bearer ${edInvite.joinToken}` },
      });
      expect(rawJoinUse.statusCode).toBe(401);

      // Wrong room code rejected
      const badCode = await h.server.inject({
        method: 'POST',
        url: '/api/room/join',
        payload: { joinToken: edInvite.joinToken, displayName: 'Alice', roomCode: 'ZZZ-999' },
      });
      expect(badCode.statusCode).toBe(403);

      // Valid join with hyphenated lowercase room code
      const edJoinRes = await h.server.inject({
        method: 'POST',
        url: '/api/room/join',
        payload: { joinToken: edInvite.joinToken, displayName: 'Alice', roomCode: 'frg-482' },
      });
      expect(edJoinRes.statusCode).toBe(200);
      const edSession = edJoinRes.json() as { token: string; participant: { id: string; role: string } };
      expect(edSession.participant.role).toBe('editor');

      const vwJoinRes = await h.server.inject({
        method: 'POST',
        url: '/api/room/join',
        payload: { joinToken: vwInvite.joinToken, displayName: 'Bob' },
      });
      expect(vwJoinRes.statusCode).toBe(200);
      const vwSession = vwJoinRes.json() as { token: string; participant: { id: string; role: string } };
      expect(vwSession.participant.role).toBe('viewer');

      // Snapshot includes multiplayer & hooks fields
      const snapRes = await h.server.inject({
        method: 'GET',
        url: `/api/snapshot?projectId=${project.id}`,
        headers: { authorization: `Bearer ${vwSession.token}` },
      });
      expect(snapRes.statusCode).toBe(200);
      const snap = snapRes.json() as Record<string, unknown>;
      expect(Array.isArray(snap.hooks)).toBe(true);
      expect(Array.isArray(snap.hookPolicies)).toBe(true);
      expect(Array.isArray(snap.participants)).toBe(true);
      expect(Array.isArray(snap.comments)).toBe(true);
      expect(Array.isArray(snap.handoffs)).toBe(true);
      expect(snap.room).toBeTruthy();

      // VIEWER: read-only, 403 on approve / comment / policy / handoff / merge / invite / kick
      const approval = h.orch.createHookApproval({
        id: 'appr-rbac-1',
        projectId: project.id,
        missionId: mission.id,
        taskId: task.id,
        sessionId: null,
        kind: 'agent-action',
        title: 'Shell cmd',
        description: 'Review cmd',
        status: 'pending',
        requestedBy: 'agent',
        decidedBy: null,
        decisionNote: null,
        createdAt: Date.now(),
        decidedAt: null,
      });

      expect((await h.server.inject({
        method: 'POST',
        url: `/api/approvals/${approval.id}/decide`,
        headers: { authorization: `Bearer ${vwSession.token}` },
        payload: { decision: 'approved' },
      })).statusCode).toBe(403);

      expect((await h.server.inject({
        method: 'POST',
        url: '/api/comments',
        headers: { authorization: `Bearer ${vwSession.token}` },
        payload: { projectId: project.id, targetType: 'task', targetId: task.id, body: 'nope' },
      })).statusCode).toBe(403);

      expect((await h.server.inject({
        method: 'PATCH',
        url: '/api/hooks/policies/approve-shell-commands',
        headers: { authorization: `Bearer ${vwSession.token}` },
        payload: { enabled: false },
      })).statusCode).toBe(403);

      expect((await h.server.inject({
        method: 'POST',
        url: '/api/handoffs',
        headers: { authorization: `Bearer ${vwSession.token}` },
        payload: { projectId: project.id, toName: 'Host', toKind: 'human', summary: 'nope' },
      })).statusCode).toBe(403);

      // EDITOR: allowed comment / handoff / approve / policy, 403 on kick / invite / merge
      expect((await h.server.inject({
        method: 'POST',
        url: '/api/comments',
        headers: { authorization: `Bearer ${edSession.token}` },
        payload: { projectId: project.id, taskId: task.id, targetType: 'task', targetId: task.id, body: 'Looks solid' },
      })).statusCode).toBe(200);

      expect((await h.server.inject({
        method: 'POST',
        url: '/api/handoffs',
        headers: { authorization: `Bearer ${edSession.token}` },
        payload: { projectId: project.id, taskId: task.id, toName: 'Host', toKind: 'human', summary: 'Passing baton' },
      })).statusCode).toBe(200);

      expect((await h.server.inject({
        method: 'POST',
        url: `/api/approvals/${approval.id}/decide`,
        headers: { authorization: `Bearer ${edSession.token}` },
        payload: { decision: 'approved', note: 'LGTM' },
      })).statusCode).toBe(200);

      expect((await h.server.inject({
        method: 'POST',
        url: '/api/room/invite',
        headers: { authorization: `Bearer ${edSession.token}` },
        payload: { role: 'viewer' },
      })).statusCode).toBe(403);

      expect((await h.server.inject({
        method: 'POST',
        url: `/api/room/participants/${vwSession.participant.id}/kick`,
        headers: { authorization: `Bearer ${edSession.token}` },
      })).statusCode).toBe(403);

      expect((await h.server.inject({
        method: 'POST',
        url: `/api/tasks/${task.id}/merge`,
        headers: { authorization: `Bearer ${edSession.token}` },
        payload: { confirm: true },
      })).statusCode).toBe(403);

      // HOST kicks editor -> REST immediately 401
      const kickRes = await h.server.inject({
        method: 'POST',
        url: `/api/room/participants/${edSession.participant.id}/kick`,
        headers: { authorization: `Bearer ${h.ownerToken}` },
      });
      expect(kickRes.statusCode).toBe(200);

      const afterKick = await h.server.inject({
        method: 'GET',
        url: '/api/room',
        headers: { authorization: `Bearer ${edSession.token}` },
      });
      expect(afterKick.statusCode).toBe(401);
    } finally {
      await h.cleanup();
    }
  });

  it('handles PreToolUse pause+approve long-poll roundtrip, Claude payload shape, inbox peek, agent send validation & @agent comment routing', async () => {
    const h = await setupHost({ withRepo: true });
    try {
      const project = await h.orch.addProject({ rootPath: h.repoDir!, name: 'hooks-proj' });
      const { mission } = await h.orch.createMission({
        projectId: project.id,
        title: 'Hook mission',
        objective: 'Test hooks',
        acceptanceCriteria: [],
        autoPropose: false,
      });
      const task1 = await h.orch.addManualTask(mission.id, { title: 'Auth', ownedPaths: ['src/auth'] });
      const sibling = await h.orch.addManualTask(mission.id, { title: 'Sibling', ownedPaths: ['src/shared'] });
      h.db.upsertTask({ ...sibling, status: 'running' });

      // Seed active session + scoped fa_ agent token
      const sessionId = 'sess-auth-1';
      h.sessions.hydrate([{
        id: sessionId,
        projectId: project.id,
        missionId: mission.id,
        taskId: task1.id,
        name: 'claude-auth',
        providerId: 'claude',
        cwd: h.repoDir!,
        worktreeName: null,
        branchName: 'forge/auth',
        state: 'running',
        briefPath: null,
        briefDelivery: 'file-only',
        pid: null,
        exitCode: null,
        startedAt: Date.now(),
        endedAt: null,
        lastOutputAt: null,
        outputTail: '',
        logCount: 0,
      }]);
      const agentToken = generateToken('fa');
      h.db.saveAgentToken(agentToken, sessionId, project.id, task1.id);

      // Out-of-scope file write denied (using Claude Code hook JSON shape!)
      const denyRes = await h.server.inject({
        method: 'POST',
        url: '/api/hooks/PreToolUse',
        headers: { 'x-forge-agent-token': agentToken },
        payload: {
          hook_event_name: 'PreToolUse',
          tool_name: 'Edit',
          tool_input: { file_path: 'src/payments/billing.ts' },
        },
      });
      expect(denyRes.statusCode).toBe(200);
      expect(denyRes.json().decision).toBe('deny');
      expect(denyRes.json().matchedRuleKeys).toContain('enforce-owned-paths');

      // Secret leak blocked on PostToolUse and redacted from persisted hook events
      const fakeSecret = 'ghp_' + 'a'.repeat(32);
      const secretRes = await h.server.inject({
        method: 'POST',
        url: '/api/hooks/PostToolUse',
        headers: { 'x-forge-agent-token': agentToken },
        payload: {
          toolName: 'Write',
          targetPath: 'src/auth/env.ts',
          content: `export const TOKEN = "${fakeSecret}";`,
        },
      });
      expect(secretRes.statusCode).toBe(200);
      expect(secretRes.json().decision).toBe('deny');
      expect(secretRes.json().matchedRuleKeys).toContain('block-leaked-secrets');
      expect(h.db.getHookPolicy('block-leaked-secrets')?.eventType).toBe('PostToolUse');
      expect(JSON.stringify(h.db.listHookEvents(project.id))).not.toContain(fakeSecret);

      // Overlap detection against sibling task
      const overlapRes = await h.server.inject({
        method: 'POST',
        url: '/api/hooks/PreToolUse',
        headers: { 'x-forge-agent-token': agentToken },
        payload: {
          toolName: 'Write',
          targetPath: 'src/shared/types.ts',
        },
      });
      expect(overlapRes.statusCode).toBe(200);
      expect(overlapRes.json().matchedRuleKeys).toContain('warn-overlapping-edits');
      expect(overlapRes.json().overlappingTaskIds?.length).toBeGreaterThanOrEqual(1);

      // Pause + approve long-poll roundtrip (guarded command triggers approve-shell-commands)
      const guardedCmd = 'npm install lodash';
      const hookPromise = h.server.inject({
        method: 'POST',
        url: '/api/hooks/PreToolUse',
        headers: { 'x-forge-agent-token': agentToken },
        payload: {
          toolName: 'Bash',
          command: guardedCmd,
          waitForApprovalMs: 4000,
        },
      });

      // Wait briefly for pending approval row to appear, then approve it as host
      let pendingId: string | null = null;
      for (let i = 0; i < 40; i++) {
        const pending = h.db.listApprovals(project.id).find((a) => a.status === 'pending' && a.command === guardedCmd);
        if (pending) {
          pendingId = pending.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(pendingId).toBeTruthy();

      const decideRes = await h.server.inject({
        method: 'POST',
        url: `/api/approvals/${pendingId}/decide`,
        headers: { authorization: `Bearer ${h.ownerToken}` },
        payload: { decision: 'approved', note: 'Safe test run' },
      });
      expect(decideRes.statusCode).toBe(200);

      const hookRes = await hookPromise;
      expect(hookRes.statusCode).toBe(200);
      const hookJson = hookRes.json() as { decision: string; reason: string; approvalId: string };
      expect(hookJson.decision).toBe('allow');
      expect(hookJson.approvalId).toBe(pendingId);
      expect(hookJson.reason).toContain('Safe test run');

      // Exactly ONE Approval hook event emitted (no duplicate from HookEngine + decideApproval)
      const events = h.db.listHookEvents(project.id);
      const approvalEvents = events.filter((e) => e.eventType === 'Approval' && e.approvalId === pendingId);
      expect(approvalEvents.length).toBe(1);

      // Anchored comment with @claude-auth mention routes straight to agent inbox!
      const commentRes = await h.server.inject({
        method: 'POST',
        url: '/api/comments',
        headers: { authorization: `Bearer ${h.ownerToken}` },
        payload: {
          projectId: project.id,
          taskId: task1.id,
          targetType: 'diff-line',
          targetId: 'src/auth/login.ts',
          filePath: 'src/auth/login.ts',
          lineNumber: 42,
          body: 'Hey @claude-auth please guard empty password',
        },
      });
      expect(commentRes.statusCode).toBe(200);

      // inbox?peek=1 does NOT consume messages
      const peek1 = await h.server.inject({
        method: 'GET',
        url: '/api/agent/inbox?peek=1',
        headers: { 'x-forge-agent-token': agentToken },
      });
      expect(peek1.statusCode).toBe(200);
      expect((peek1.json() as unknown[]).length).toBeGreaterThanOrEqual(1);

      const peek2 = await h.server.inject({
        method: 'GET',
        url: '/api/agent/inbox?peek=true',
        headers: { 'x-forge-agent-token': agentToken },
      });
      expect((peek2.json() as unknown[]).length).toBe((peek1.json() as unknown[]).length);

      // Normal inbox call consumes them
      const consume = await h.server.inject({
        method: 'GET',
        url: '/api/agent/inbox',
        headers: { 'x-forge-agent-token': agentToken },
      });
      expect((consume.json() as unknown[]).length).toBeGreaterThanOrEqual(1);

      const afterConsume = await h.server.inject({
        method: 'GET',
        url: '/api/agent/inbox',
        headers: { 'x-forge-agent-token': agentToken },
      });
      expect((afterConsume.json() as unknown[]).length).toBe(0);

      // /api/agent/send validates kind and toTarget
      expect((await h.server.inject({
        method: 'POST',
        url: '/api/agent/send',
        headers: { 'x-forge-agent-token': agentToken },
        payload: { body: 'missing target' },
      })).statusCode).toBe(400);

      expect((await h.server.inject({
        method: 'POST',
        url: '/api/agent/send',
        headers: { 'x-forge-agent-token': agentToken },
        payload: { toTarget: 'human', kind: 'bogus', body: 'bad kind' },
      })).statusCode).toBe(400);

      // /api/agent/handoff records handoff with fa_ token
      const handoffRes = await h.server.inject({
        method: 'POST',
        url: '/api/agent/handoff',
        headers: { 'x-forge-agent-token': agentToken },
        payload: { toName: 'Host', toKind: 'human', summary: 'Auth guard ready for review', decisions: ['Used timingSafeEqual'] },
      });
      expect(handoffRes.statusCode).toBe(200);
      expect(h.db.listHandoffs(project.id).length).toBe(1);
    } finally {
      await h.cleanup();
    }
  });

  it('supports WS ready payload, presence-update, viewer stdin rejection, and immediate 4003 kick close', async () => {
    const h = await setupHost({ withRepo: true });
    await h.server.listen({ host: '127.0.0.1', port: 0 });
    const addr = h.server.server.address() as { port: number };
    const wsBase = `ws://127.0.0.1:${addr.port}/ws`;

    try {
      // Invalid token closes with 4003
      const badWs = await openWs(`${wsBase}?token=not-a-valid-token`);
      const badClose = await badWs.waitForClose();
      expect(badClose.code).toBe(4003);

      // Host connects via first-frame auth
      const hostWs = await openWs(wsBase);
      hostWs.ws.send(JSON.stringify({ type: 'auth', token: h.ownerToken, displayName: 'Lead' }));
      const hostReady = await hostWs.waitFor('ready');
      expect(hostReady.participant?.role).toBe('host');
      expect(hostReady.room?.roomCode).toBe('FRG482');

      // Create viewer invite & connect via query token
      const invite = h.roomManager.createInvite('viewer', 30);
      const viewerJoined = h.roomManager.joinWithInvite(invite.joinToken, 'Eve')!;
      const viewerWs = await openWs(`${wsBase}?token=${encodeURIComponent(viewerJoined.token)}&name=Eve`);
      const viewerReady = await viewerWs.waitFor('ready');
      expect(viewerReady.participant?.role).toBe('viewer');

      // Presence update broadcasts to host
      const presencePromise = hostWs.waitFor('presence-updated', (ev) =>
        ev.participants.some((p) => p.id === viewerJoined.participant.id && p.activeView === 'hooks'),
      );
      viewerWs.ws.send(JSON.stringify({ type: 'presence-update', activeView: 'hooks', status: 'idle' }));
      const presence = await presencePromise;
      expect(presence.participants.some((p) => p.displayName === 'Eve' && p.activeView === 'hooks')).toBe(true);

      // Viewer stdin is rejected with error event
      const errPromise = viewerWs.waitFor('error');
      viewerWs.ws.send(JSON.stringify({ type: 'stdin', sessionId: 'any', input: 'ls\n' }));
      const errEv = await errPromise;
      expect(errEv.message).toMatch(/viewer/i);

      // GET /api/room/invite returns invite summaries
      const invitesListRes = await h.server.inject({
        method: 'GET',
        url: '/api/room/invite',
        headers: { authorization: `Bearer ${h.ownerToken}` },
      });
      expect(invitesListRes.statusCode).toBe(200);
      expect(Array.isArray((invitesListRes.json() as { invites?: unknown[] }).invites)).toBe(true);

      // Disconnecting a WS participant marks them offline and broadcasts presence-updated
      const invite2 = h.roomManager.createInvite('editor', 30);
      const edJoined = h.roomManager.joinWithInvite(invite2.joinToken, 'Bob')!;
      const edWs = await openWs(`${wsBase}?token=${encodeURIComponent(edJoined.token)}&name=Bob`);
      await edWs.waitFor('ready');
      const offlinePromise = hostWs.waitFor('presence-updated', (ev) =>
        ev.participants.some((p) => p.id === edJoined.participant.id && p.status === 'offline'),
      );
      edWs.ws.close();
      const offlinePresence = await offlinePromise;
      expect(offlinePresence.participants.some((p) => p.id === edJoined.participant.id && p.status === 'offline')).toBe(true);

      // Kick closes viewer WS immediately with 4003
      const kickClosePromise = viewerWs.waitForClose();
      h.roomManager.kickParticipant(viewerJoined.participant.id);
      const kickClose = await kickClosePromise;
      expect(kickClose.code).toBe(4003);

      // Audit chain verify & cloud status endpoints + RBAC on /api/cloud/flush
      const auditRes = await h.server.inject({
        method: 'GET',
        url: '/api/hooks/audit/verify',
        headers: { authorization: `Bearer ${h.ownerToken}` },
      });
      expect(auditRes.statusCode).toBe(200);
      const auditJson = auditRes.json() as { valid: boolean; total: number; headHash: string; algorithm: string };
      expect(auditJson.valid).toBe(true);
      expect(auditJson.algorithm).toBe('SHA-256');
      expect(auditJson.headHash).toMatch(/^[0-9a-f]{64}$/);

      const cloudRes = await h.server.inject({
        method: 'GET',
        url: '/api/cloud/status',
        headers: { authorization: `Bearer ${h.ownerToken}` },
      });
      expect(cloudRes.statusCode).toBe(200);
      const cloudJson = cloudRes.json() as { mode: string; zeroCodeRetention: boolean };
      expect(cloudJson.mode).toBe('local');
      expect(cloudJson.zeroCodeRetention).toBe(true);

      const edInvite = h.roomManager.createInvite('editor', 30);
      const edUser = h.roomManager.joinWithInvite(edInvite.joinToken, 'FlushTester')!;
      const edFlushRes = await h.server.inject({
        method: 'POST',
        url: '/api/cloud/flush',
        headers: { authorization: `Bearer ${edUser.token}` },
      });
      expect(edFlushRes.statusCode).toBe(403);

      const hostFlushRes = await h.server.inject({
        method: 'POST',
        url: '/api/cloud/flush',
        headers: { authorization: `Bearer ${h.ownerToken}` },
      });
      expect(hostFlushRes.statusCode).toBe(200);

      hostWs.ws.close();
    } finally {
      await h.cleanup();
    }
  });
});
