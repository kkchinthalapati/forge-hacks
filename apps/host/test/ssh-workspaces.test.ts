import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  SshConnectResult,
  SshExecRecord,
  SshWorkspaceProfile,
} from '../../../packages/protocol/src/sshWorkspaces.ts';
import {
  buildSshArgv,
  initSshTables,
  SshWorkspaceService,
  validateKeyEnvOrPathRef,
  validateRemotePath,
  validateSshHost,
  validateSshUsername,
  type SshExecRunner,
} from '../src/ssh/sshWorkspaceService.ts';
import { registerSshRoutes } from '../src/ssh/sshRoutes.ts';

const VALID_FP = 'SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU';
const WRONG_FP = 'SHA256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const temps: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('SSH validation & secret prevention', () => {
  it('rejects host flags, shell metacharacters, raw private keys, and path traversal', () => {
    expect(validateSshHost('dev.internal.local')).toBe('dev.internal.local');
    expect(validateSshHost('10.0.0.12')).toBe('10.0.0.12');
    expect(() => validateSshHost('-oProxyCommand=evil')).toThrow();
    expect(() => validateSshHost('host;rm -rf /')).toThrow();
    expect(() => validateSshHost('user@host')).toThrow();
    expect(() => validateSshUsername('-root')).toThrow();
    expect(() => validateSshUsername('alice;whoami')).toThrow();
    expect(() => validateRemotePath('relative/path')).toThrow();
    expect(() => validateRemotePath('/workspace/../etc')).toThrow();

    const fakePem = ['-----BEGIN', 'OPENSSH PRIVATE KEY-----', 'body'].join(' ');
    expect(() => validateKeyEnvOrPathRef('key-ref', fakePem)).toThrow(/forbidden/i);
    expect(() => validateKeyEnvOrPathRef('key-ref', 'password=supersecret')).toThrow(/forbidden/i);
    expect(validateKeyEnvOrPathRef('key-ref', 'env:FORGE_SSH_KEY')).toBe('env:FORGE_SSH_KEY');
    expect(validateKeyEnvOrPathRef('ssh-agent', null)).toBeNull();
  });

  it('builds strict ssh argv without StrictHostKeyChecking=no', () => {
    const db = new DatabaseSync(':memory:');
    const svc = new SshWorkspaceService(db);
    const profile = svc.createProfile({
      name: 'CI box',
      host: 'ci.example.internal',
      port: 2222,
      username: 'builder',
      remoteRepoPath: '/srv/repo',
      hostKeyPolicy: 'strict-pin',
      hostKeyFingerprint: VALID_FP,
    });
    const argv = buildSshArgv(profile, { connectTimeoutSec: 5, remoteCommand: 'uname -a' });
    expect(argv).toContain('BatchMode=yes');
    expect(argv).toContain('StrictHostKeyChecking=yes');
    expect(argv).not.toContain('StrictHostKeyChecking=no');
    expect(argv).toContain('--');
    expect(argv).toContain('builder@ci.example.internal');
    expect(argv).toContain('2222');
    db.close();
  });
});

describe('SshWorkspaceService lifecycle, pinning & exec', () => {
  it('persists profiles in SQLite without storing secrets and enforces strict-pin mismatches', async () => {
    const dir = makeTempDir('forge-ssh-db-');
    const dbPath = path.join(dir, 'ssh.db');
    const db1 = new DatabaseSync(dbPath);
    initSshTables(db1);
    const runner: SshExecRunner = vi.fn(async () => ({
      exitCode: 0,
      stdout: 'forge-ssh-ok',
      stderr: '',
      timedOut: false,
      cancelled: false,
    }));
    const svc1 = new SshWorkspaceService(db1, { execRunner: runner });
    const created = svc1.createProfile({
      projectId: 'p1',
      name: 'Remote Dev',
      host: 'dev.example.internal',
      username: 'dev',
      remoteRepoPath: '/home/dev/app',
      authMode: 'key-ref',
      keyEnvOrPathRef: 'env:MY_KEY_PATH',
      hostKeyPolicy: 'strict-pin',
    });
    db1.close();

    const db2 = new DatabaseSync(dbPath);
    const prevKeyEnv = process.env.MY_KEY_PATH;
    process.env.MY_KEY_PATH = '/home/dev/.ssh/id_ed25519';
    try {
      const svc2 = new SshWorkspaceService(db2, { execRunner: runner, now: () => 1_700_000_000_000 });
      expect(svc2.getProfile(created.id)?.name).toBe('Remote Dev');

      // Missing pin under strict-pin MUST fail with host-key-mismatch
      await expect(svc2.connect(created.id)).rejects.toMatchObject({ code: 'host-key-mismatch' });
      expect(svc2.getProfile(created.id)?.connectionState).toBe('host-key-error');

      // Pin fingerprint then reject mismatching observed fingerprint
      svc2.pinHostKey(created.id, VALID_FP, 'alice');
      await expect(svc2.connect(created.id, { observedFingerprint: WRONG_FP })).rejects.toMatchObject({
        code: 'host-key-mismatch',
      });
      expect(svc2.getProfile(created.id)?.connectionState).toBe('host-key-error');

      // Matching observed fingerprint connects cleanly and resets backoff
      const res = await svc2.connect(created.id, { observedFingerprint: VALID_FP, actor: 'alice' });
      expect(res.connected).toBe(true);
      expect(res.argv).toContain('-i');
      expect(res.argv).toContain('/home/dev/.ssh/id_ed25519');
      expect(res.profile.connectionState).toBe('connected');
      expect(res.profile.reconnectAttempts).toBe(0);
      expect(res.profile.backoffMs).toBe(0);
    } finally {
      if (prevKeyEnv === undefined) delete process.env.MY_KEY_PATH;
      else process.env.MY_KEY_PATH = prevKeyEnv;
      db2.close();
    }
  });

  it('tracks backoff on auth-failed, ssh-missing, timeout, and supports cancellation + redaction', async () => {
    const db = new DatabaseSync(':memory:');
    let nowMs = 10_000;
    let runnerImpl: SshExecRunner = async () => ({
      exitCode: 255,
      stdout: '',
      stderr: 'Permission denied (publickey).',
      timedOut: false,
      cancelled: false,
    });

    const svc = new SshWorkspaceService(db, {
      execRunner: (input) => runnerImpl(input),
      now: () => nowMs,
    });

    const profile = svc.createProfile({
      name: 'Box',
      host: 'box.internal',
      username: 'ops',
      remoteRepoPath: '/srv/repo',
      hostKeyPolicy: 'strict-pin',
      hostKeyFingerprint: VALID_FP,
      permissions: { allowRead: true, allowWrite: false, allowExec: true, allowedRemotePaths: ['/srv/repo'] },
    });

    // auth-failed
    const authFail = await svc.connect(profile.id);
    expect(authFail.connected).toBe(false);
    expect(authFail.profile.connectionState).toBe('auth-failed');
    expect(authFail.profile.reconnectAttempts).toBe(1);
    expect(authFail.profile.backoffMs).toBe(1000);

    // ssh missing
    runnerImpl = async () => ({
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      cancelled: false,
      error: 'spawn ssh ENOENT',
    });
    const missing = await svc.connect(profile.id);
    expect(missing.errorCode).toBe('ssh-missing');
    expect(missing.profile.connectionState).toBe('degraded');
    expect(missing.profile.reconnectAttempts).toBe(2);
    expect(missing.profile.backoffMs).toBe(2000);

    // Exec requires confirmed: true
    await expect(
      svc.execCommand(profile.id, { command: 'ls', confirmed: false as unknown as true }),
    ).rejects.toMatchObject({ statusCode: 400 });

    // Exec blocks cwd outside allowedRemotePaths
    await expect(
      svc.execCommand(profile.id, { command: 'ls', cwd: '/etc', confirmed: true }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'permission-denied' });

    // Exec redacts secret output
    const fakeSecret = ['ghp', '1234567890abcdefghijklmnopqrstuvwxyz'].join('_');
    runnerImpl = async () => {
      nowMs += 42;
      return {
        exitCode: 0,
        stdout: `TOKEN=${fakeSecret}\nhello world`,
        stderr: '',
        timedOut: false,
        cancelled: false,
      };
    };
    const rec = await svc.execCommand(profile.id, { command: 'env', confirmed: true }, 'alice');
    expect(rec.status).toBe('completed');
    expect(rec.redacted).toBe(true);
    expect(rec.stdout).toContain('[redacted]');
    expect(rec.stdout).not.toContain(fakeSecret);
    expect(rec.durationMs).toBe(42);

    // Exec cancellation
    let abortedSeen = false;
    runnerImpl = (input) =>
      new Promise((resolve) => {
        input.signal.addEventListener('abort', () => {
          abortedSeen = true;
          resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, cancelled: true });
        });
      });

    const execPromise = svc.execCommand(profile.id, { command: 'sleep 60', confirmed: true }, 'alice');
    await new Promise((r) => setTimeout(r, 20));
    const running = svc.listExecHistory(profile.id, 1)[0]!;
    expect(running.status).toBe('running');
    expect(svc.cancelExec(running.id, 'alice').cancelled).toBe(true);
    const cancelledRec = await execPromise;
    expect(abortedSeen).toBe(true);
    expect(cancelledRec.status).toBe('cancelled');
    db.close();
  });
});

describe('SSH routes RBAC & API flow', () => {
  it('enforces viewer read-only RBAC and wires connect/pin/exec/history/audit', async () => {
    const db = new DatabaseSync(':memory:');
    const service = new SshWorkspaceService(db, {
      checkBinary: () => ({
        available: true,
        version: 'OpenSSH_9.6p1',
        checkedAt: Date.now(),
        detail: 'Mocked available',
      }),
      execRunner: async () => ({
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        timedOut: false,
        cancelled: false,
      }),
    });

    const app = Fastify();
    registerSshRoutes(app, {
      service,
      requireEditor: async (req, reply) => {
        if (req.headers['x-role'] === 'viewer') {
          return reply.code(403).send({ error: 'Viewer is read-only' });
        }
      },
      getActor: (req) => String(req.headers['x-user'] ?? 'host'),
    });

    try {
      const statusRes = await app.inject({ method: 'GET', url: '/api/ssh/status' });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json().ssh.available).toBe(true);

      // Viewer blocked from creating profile
      const denied = await app.inject({
        method: 'POST',
        url: '/api/ssh/profiles',
        headers: { 'x-role': 'viewer' },
        payload: {
          name: 'Blocked',
          host: 'b.internal',
          username: 'u',
          remoteRepoPath: '/srv/b',
        },
      });
      expect(denied.statusCode).toBe(403);

      // Editor creates profile
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/ssh/profiles',
        headers: { 'x-role': 'editor', 'x-user': 'maya' },
        payload: {
          projectId: 'proj-1',
          name: 'GPU Box',
          host: 'gpu.internal',
          username: 'maya',
          remoteRepoPath: '/work/repo',
          permissions: { allowRead: true, allowWrite: false, allowExec: true, allowedRemotePaths: ['/work/repo'] },
        },
      });
      expect(createRes.statusCode).toBe(201);
      const profile = createRes.json<SshWorkspaceProfile>();

      // Connect before pinning -> 409 host-key-mismatch
      const unpinned = await app.inject({
        method: 'POST',
        url: `/api/ssh/profiles/${profile.id}/connect`,
        headers: { 'x-role': 'editor' },
        payload: {},
      });
      expect(unpinned.statusCode).toBe(409);
      expect(unpinned.json().code).toBe('host-key-mismatch');

      // Pin key & connect
      await app.inject({
        method: 'POST',
        url: `/api/ssh/profiles/${profile.id}/pin-host-key`,
        headers: { 'x-role': 'editor', 'x-user': 'maya' },
        payload: { fingerprint: VALID_FP },
      });
      const connRes = await app.inject({
        method: 'POST',
        url: `/api/ssh/profiles/${profile.id}/connect`,
        headers: { 'x-role': 'editor' },
        payload: { observedFingerprint: VALID_FP },
      });
      expect(connRes.json<SshConnectResult>().connected).toBe(true);

      // Execute confirmed remote command
      const execRes = await app.inject({
        method: 'POST',
        url: `/api/ssh/profiles/${profile.id}/exec`,
        headers: { 'x-role': 'editor', 'x-user': 'maya' },
        payload: { command: 'git status', confirmed: true },
      });
      expect(execRes.statusCode).toBe(200);
      expect(execRes.json<SshExecRecord>().status).toBe('completed');

      const histRes = await app.inject({ method: 'GET', url: `/api/ssh/profiles/${profile.id}/history` });
      expect(histRes.json().history).toHaveLength(1);

      const auditRes = await app.inject({ method: 'GET', url: `/api/ssh/profiles/${profile.id}/audit` });
      expect(auditRes.json().entries.length).toBeGreaterThanOrEqual(4);
    } finally {
      await app.close();
      db.close();
    }
  });
});
