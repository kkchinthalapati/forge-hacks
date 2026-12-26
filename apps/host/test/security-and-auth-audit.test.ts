import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ForgeDb } from '../src/db/database.ts';
import { RoomManager } from '../src/collab/index.ts';
import { listScopedFiles, parseRelative, PathError, readScopedFile, resolveInside } from '../src/fs/pathGuard.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';
import { ensureForgeShims } from '../src/runtime/shims.ts';
import { createServer } from '../src/server.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SECRET_SCAN_SCRIPT = path.join(REPO_ROOT, 'scripts', 'secret-scan.mjs');

const temps: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

async function setupServer() {
  const dataDir = makeTempDir('forge-audit-data-');
  const db = new ForgeDb(':memory:');
  const git = new GitService();
  const sessions = new SessionManager();
  const verifier = new VerificationEngine(git);
  const binDir = ensureForgeShims(dataDir);
  const ownerToken = `owner_${'z'.repeat(24)}`;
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
    lanEnabled: false,
    roomCode: 'AUD123',
  });
  const server = await createServer({
    orchestration: orch,
    ownerToken,
    clientDistDir: path.join(dataDir, 'missing-dist'),
    lanEnabled: false,
    port: 4317,
    roomManager,
  });
  await server.ready();

  const cleanup = async () => {
    await server.close();
    roomManager.close();
    orch.close();
    db.close();
  };
  return { server, ownerToken, roomManager, orch, cleanup };
}

describe('secret-scan.mjs hardening', () => {
  it('ignores generated build/artifact/dist/node_modules/.git dirs and supports --json', () => {
    const dir = makeTempDir('forge-scan-ignore-');
    const fakeKey = ['sk', 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4'].join('-');
    for (const ignored of ['.desktop-build', 'artifacts', 'dist', 'node_modules', '.git', 'apps/client/dist']) {
      const target = path.join(dir, ignored);
      mkdirSync(target, { recursive: true });
      writeFileSync(path.join(target, 'generated.js'), `const k = "${fakeKey}";\n`);
    }
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    writeFileSync(path.join(dir, 'src', 'clean.ts'), 'export const safe = true;\n');

    const res = spawnSync(process.execPath, [SECRET_SCAN_SCRIPT, '--root', dir, '--json'], {
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      passed: boolean;
      scannedFiles: number;
      skippedDirs: number;
      findingCount: number;
      findings: unknown[];
    };
    expect(parsed.passed).toBe(true);
    expect(parsed.scannedFiles).toBe(1);
    expect(parsed.skippedDirs).toBeGreaterThanOrEqual(5);
    expect(parsed.findingCount).toBe(0);
    expect(parsed.findings).toEqual([]);
  });

  it('detects real secret patterns and forbidden files without printing raw secret values', () => {
    const dir = makeTempDir('forge-scan-detect-');
    const fakeKey = ['sk', '9999888877776666555544443333'].join('-');
    const fakeGh = ['ghp', 'aBcDeFgHiJkLmNoPqRsTuVwXyZ12345678'].join('_');
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    writeFileSync(path.join(dir, 'src', 'leak.ts'), `export const a = "${fakeKey}";\nexport const b = "${fakeGh}";\n`);
    writeFileSync(path.join(dir, '.env'), 'FOO=bar\n');

    const res = spawnSync(process.execPath, [SECRET_SCAN_SCRIPT, '--root', dir, '--json'], {
      encoding: 'utf8',
    });
    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain(fakeKey);
    expect(res.stdout).not.toContain(fakeGh);
    const parsed = JSON.parse(res.stdout) as {
      passed: boolean;
      findingCount: number;
      findings: Array<{ file: string; line: number | null; rule: string; type: string }>;
    };
    expect(parsed.passed).toBe(false);
    expect(parsed.findingCount).toBe(3);
    expect(parsed.findings.some((f) => f.type === 'forbidden-file' && f.file === '.env')).toBe(true);
    expect(parsed.findings.some((f) => f.rule.includes('OpenAI/Anthropic'))).toBe(true);
    expect(parsed.findings.some((f) => f.rule.includes('GitHub PAT'))).toBe(true);
  });

  it('passes cleanly on the repository root', () => {
    const res = spawnSync(process.execPath, [SECRET_SCAN_SCRIPT, '--root', REPO_ROOT, '--json'], {
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as { passed: boolean; findingCount: number };
    expect(parsed.passed).toBe(true);
    expect(parsed.findingCount).toBe(0);
  });
});

describe('host server auth, RBAC, CSP, and cross-origin protections', () => {
  it('sets strict security headers (CSP, X-Frame-Options, nosniff, Referrer-Policy)', async () => {
    const ctx = await setupServer();
    try {
      const res = await ctx.server.inject({ method: 'GET', url: '/api/health' });
      expect(res.headers['content-security-policy']).toContain("default-src 'self'");
      expect(res.headers['content-security-policy']).toContain("object-src 'none'");
      expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
    } finally {
      await ctx.cleanup();
    }
  });

  it('rejects unauthenticated requests, invalid bearer tokens, and cross-origin requests', async () => {
    const ctx = await setupServer();
    try {
      const noAuth = await ctx.server.inject({ method: 'GET', url: '/api/snapshot' });
      expect(noAuth.statusCode).toBe(401);

      const badToken = await ctx.server.inject({
        method: 'GET',
        url: '/api/snapshot',
        headers: { authorization: 'Bearer wrong-token' },
      });
      expect(badToken.statusCode).toBe(401);

      const crossOrigin = await ctx.server.inject({
        method: 'GET',
        url: '/api/snapshot',
        headers: {
          authorization: `Bearer ${ctx.ownerToken}`,
          origin: 'https://evil.example.com',
        },
      });
      expect(crossOrigin.statusCode).toBe(403);
      expect(crossOrigin.json<{ error: string }>().error).toMatch(/cross-origin/i);

      const loopbackOk = await ctx.server.inject({
        method: 'GET',
        url: '/api/snapshot',
        headers: {
          authorization: `Bearer ${ctx.ownerToken}`,
          origin: 'http://127.0.0.1:5173',
        },
      });
      expect(loopbackOk.statusCode).toBe(200);
    } finally {
      await ctx.cleanup();
    }
  });

  it('enforces viewer read-only RBAC and denies host-only room invite endpoints to non-hosts', async () => {
    const ctx = await setupServer();
    try {
      const viewerInvite = await ctx.server.inject({
        method: 'POST',
        url: '/api/room/invite',
        headers: { authorization: `Bearer ${ctx.ownerToken}` },
        payload: { role: 'viewer', ttlMinutes: 30 },
      });
      expect(viewerInvite.statusCode).toBe(200);
      const { joinToken } = viewerInvite.json<{ joinToken: string }>();

      const joined = await ctx.server.inject({
        method: 'POST',
        url: '/api/room/join',
        payload: { joinToken, displayName: 'Audit Viewer' },
      });
      expect(joined.statusCode).toBe(200);
      const { token: viewerToken } = joined.json<{ token: string }>();

      // Viewer can read snapshot
      const snapRes = await ctx.server.inject({
        method: 'GET',
        url: '/api/snapshot',
        headers: { authorization: `Bearer ${viewerToken}` },
      });
      expect(snapRes.statusCode).toBe(200);

      // Viewer cannot mutate projects
      const createProj = await ctx.server.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { authorization: `Bearer ${viewerToken}` },
        payload: { name: 'bad', rootPath: makeTempDir('forge-audit-proj-') },
      });
      expect(createProj.statusCode).toBe(403);

      // Viewer cannot create invites
      const createInviteAsViewer = await ctx.server.inject({
        method: 'POST',
        url: '/api/room/invite',
        headers: { authorization: `Bearer ${viewerToken}` },
        payload: { role: 'editor', ttlMinutes: 30 },
      });
      expect(createInviteAsViewer.statusCode).toBe(403);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('pathGuard edge cases', () => {
  it('rejects traversal, null bytes, NTFS streams, reserved device names, and trailing dots/spaces', () => {
    const badInputs: unknown[] = [
      '../secret.txt',
      'a/../../b',
      '/etc/passwd',
      'C:\\Windows\\System32\\cmd.exe',
      'foo\0bar.txt',
      'file.txt:stream',
      'CON',
      'nul.txt',
      'COM1',
      'foo./bar',
      'foo /bar',
      123,
    ];
    for (const input of badInputs) {
      expect(() => parseRelative(input), String(input)).toThrow(PathError);
    }
    expect(parseRelative('src/components/App.tsx')).toEqual(['src', 'components', 'App.tsx']);
  });

  it('blocks internal directories and skips/rejects symlink escapes', async () => {
    const root = makeTempDir('forge-pg-root-');
    const outside = makeTempDir('forge-pg-out-');
    writeFileSync(path.join(outside, 'secret.txt'), 'TOP_SECRET');
    mkdirSync(path.join(root, '.git'), { recursive: true });
    mkdirSync(path.join(root, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(path.join(root, '.git', 'config'), '[core]');
    writeFileSync(path.join(root, 'node_modules', 'dep', 'index.js'), 'x');
    writeFileSync(path.join(root, 'safe.txt'), 'ok');

    await expect(readScopedFile(root, '.git/config')).rejects.toThrow(PathError);
    await expect(readScopedFile(root, 'node_modules/dep/index.js')).rejects.toThrow(PathError);

    let symlinkCreated = false;
    try {
      symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'));
      symlinkCreated = true;
    } catch {
      // Symlinks may require elevated privileges on some Windows hosts
    }

    if (symlinkCreated) {
      await expect(resolveInside(root, 'escape.txt')).rejects.toThrow(PathError);
      await expect(readScopedFile(root, 'escape.txt')).rejects.toThrow(PathError);
      const listed = await listScopedFiles(root);
      expect(listed.some((e) => e.path === 'escape.txt')).toBe(false);
    }

    const safe = await readScopedFile(root, 'safe.txt');
    expect(safe.content).toBe('ok');
  });
});
