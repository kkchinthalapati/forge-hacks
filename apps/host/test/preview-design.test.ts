import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DesignFeedbackAnnotation,
  DesktopDiagnosticsReport,
  PreviewActionResponse,
  PreviewBrowserTab,
  PreviewLogsPollResponse,
  PreviewStalenessInfo,
  ReadinessProbeResult,
  ReleaseManifest,
  TriggerRepairResponse,
} from '../../../packages/protocol/src/previewDesign.ts';
import {
  BoundedRedactedLogBuffer,
  DesignFeedbackService,
  initPreviewDesignTables,
  runDesktopDiagnostics,
  validateSafeLocalUrl,
} from '../src/preview/designFeedbackStore.ts';
import { registerPreviewDesignRoutes } from '../src/preview/previewDesignRoutes.ts';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const temps: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function startTestServer(handler: http.RequestListener): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        port,
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });
  });
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('validateSafeLocalUrl guard', () => {
  it('accepts strictly http://localhost and http://127.0.0.1 URLs', () => {
    expect(validateSafeLocalUrl('http://localhost:5173/dashboard').valid).toBe(true);
    expect(validateSafeLocalUrl('http://127.0.0.1:4173').valid).toBe(true);
    expect(validateSafeLocalUrl('http://localhost/health?ok=1').port).toBe(80);
  });

  it('rejects external hosts, unsafe schemes, credentials, and non-loopback IPs', () => {
    const rejected = [
      'https://example.com',
      'http://example.com:3000',
      'http://localhost.evil.com:3000',
      'http://127.0.0.2:3000',
      'http://0.0.0.0:3000',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://localhost:5173',
      'http://user:pass@localhost:3000',
      'not a url',
      '',
    ];
    for (const url of rejected) {
      expect(validateSafeLocalUrl(url).valid, `expected rejection for ${url}`).toBe(false);
    }
  });
});

describe('BoundedRedactedLogBuffer', () => {
  it('redacts secrets, bounds capacity, and supports seq cursor polling with truncation flag', () => {
    const fakeKey = ['sk', 'proj', 'ABCDEFGH1234567890ijklmnop'].join('-');
    const fakeGh = ['ghp', '1234567890abcdefghijklmnopqrstuvwxyz'].join('_');
    const buf = new BoundedRedactedLogBuffer({ maxEntries: 3, extraLiterals: ['super-secret-value'] });

    const added = buf.append('stdout', `line1 token=${fakeKey}\nline2 ${fakeGh}\nline3 super-secret-value\nline4 clean\n`);
    expect(added).toHaveLength(4);
    expect(buf.size).toBe(3);

    const pollAll = buf.poll(0, 10);
    expect(pollAll.truncated).toBe(true);
    expect(pollAll.entries.map((e) => e.seq)).toEqual([2, 3, 4]);
    expect(pollAll.nextSeq).toBe(4);
    expect(pollAll.entries[0]!.line).not.toContain(fakeGh);
    expect(pollAll.entries[0]!.line).toContain('[redacted]');
    expect(pollAll.entries[0]!.redacted).toBe(true);
    expect(pollAll.entries[1]!.line).not.toContain('super-secret-value');
    expect(pollAll.entries[1]!.redacted).toBe(true);
    expect(pollAll.entries[2]!.line).toBe('line4 clean');
    expect(pollAll.entries[2]!.redacted).toBe(false);

    const pollTail = buf.poll(3, 10);
    expect(pollTail.truncated).toBe(false);
    expect(pollTail.entries).toHaveLength(1);
    expect(pollTail.entries[0]!.seq).toBe(4);
  });
});

describe('DesignFeedbackService persistence & guardrails', () => {
  it('persists browser tabs per worktree across database reopen', () => {
    const dir = makeTempDir('forge-pd-db-');
    const dbPath = path.join(dir, 'forge.db');

    const db1 = new DatabaseSync(dbPath);
    initPreviewDesignTables(db1);
    const svc1 = new DesignFeedbackService(db1);
    const tab1 = svc1.createTab({
      projectId: 'proj-1',
      missionId: 'mis-1',
      taskId: 'task-1',
      worktreePath: '/wt/a',
      title: 'Home',
      url: 'http://127.0.0.1:4173/',
    });
    const tab2 = svc1.createTab({
      projectId: 'proj-1',
      missionId: 'mis-1',
      taskId: 'task-1',
      worktreePath: '/wt/a',
      title: 'Settings',
      url: 'http://localhost:4173/settings',
    });
    svc1.createTab({
      projectId: 'proj-1',
      missionId: 'mis-1',
      taskId: 'task-2',
      worktreePath: '/wt/b',
      title: 'Other',
      url: 'http://127.0.0.1:5000/',
    });
    expect(tab1.isActive).toBe(true);
    expect(tab2.isActive).toBe(true);
    db1.close();

    const db2 = new DatabaseSync(dbPath);
    const svc2 = new DesignFeedbackService(db2);
    const wtATabs = svc2.listTabs('/wt/a');
    expect(wtATabs.map((t) => t.title)).toEqual(['Home', 'Settings']);
    expect(wtATabs[0]!.isActive).toBe(false);
    expect(wtATabs[1]!.isActive).toBe(true);
    expect(svc2.listTabs('/wt/b')).toHaveLength(1);
    db2.close();
  });

  it('enforces screenshot consent, MIME allowlist, and size limits', () => {
    const db = new DatabaseSync(':memory:');
    const svc = new DesignFeedbackService(db, { maxScreenshotBytes: 64 });
    const pngBase64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]).toString('base64');
    const pngDataUrl = `data:image/png;base64,${pngBase64}`;

    // Rejected without consent
    expect(() =>
      svc.createFeedback({
        projectId: 'p1',
        missionId: 'm1',
        taskId: 't1',
        worktreePath: '/wt/1',
        selector: '.btn',
        note: 'Fix padding',
        screenshotDataUrl: pngDataUrl,
        screenshotConsent: false,
      }),
    ).toThrow(/consent/i);

    // Rejected unsupported MIME
    expect(() =>
      svc.createFeedback({
        projectId: 'p1',
        missionId: 'm1',
        taskId: 't1',
        worktreePath: '/wt/1',
        selector: '.btn',
        note: 'Fix SVG',
        screenshotDataUrl: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`,
        screenshotConsent: true,
      }),
    ).toThrow(/MIME/i);

    // Rejected oversized payload
    const bigPayload = Buffer.alloc(128, 7).toString('base64');
    expect(() =>
      svc.createFeedback({
        projectId: 'p1',
        missionId: 'm1',
        taskId: 't1',
        worktreePath: '/wt/1',
        selector: '.btn',
        note: 'Too large',
        screenshotDataUrl: `data:image/jpeg;base64,${bigPayload}`,
        screenshotConsent: true,
      }),
    ).toThrow(/size|exceeds/i);

    // Accepted with consent, allowed MIME, within size limit
    const created = svc.createFeedback({
      projectId: 'p1',
      missionId: 'm1',
      taskId: 't1',
      worktreePath: '/wt/1',
      selector: 'button.primary',
      tagName: 'button',
      boundingRect: { x: 12, y: 24, width: 120, height: 36 },
      domSnippet: '<button class="primary">Save</button>',
      route: '/settings',
      note: 'Increase contrast',
      screenshotDataUrl: pngDataUrl,
      screenshotConsent: true,
      revisionDigest: 'digest-v1',
      currentDigest: 'digest-v1',
      branchName: 'forge/ui-fix',
      commitHash: 'abc1234567',
    });

    expect(created.screenshotConsent).toBe(true);
    expect(created.screenshotMime).toBe('image/png');
    expect(created.screenshotBytes).toBe(12);
    expect(created.revisionDigest).toBe('digest-v1');
    expect(created.stale).toBe(false);

    // Dynamic stale detection when currentDigest advances
    const refreshed = svc.listFeedback({ taskId: 't1', currentDigest: 'digest-v2' });
    expect(refreshed[0]!.stale).toBe(true);
    expect(refreshed[0]!.revisionDigest).toBe('digest-v1');
    expect(refreshed[0]!.currentDigest).toBe('digest-v2');
    db.close();
  });
});

describe('preview-design routes integration', () => {
  it('enforces localhost guard, probes real server, triggers repair, runs hooks, and reports diagnostics', async () => {
    const dataDir = makeTempDir('forge-diag-dir-');
    const server = await startTestServer((req, res) => {
      if (req.url === '/fail') {
        res.statusCode = 503;
        res.setHeader('content-type', 'text/plain');
        res.end('unavailable');
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html');
      res.end('<h1>ok</h1>');
    });

    const db = new DatabaseSync(':memory:');
    const service = new DesignFeedbackService(db);
    const onTriggerRepair = vi.fn(async (fb: DesignFeedbackAnnotation) => ({
      verificationInvalidated: true,
      repairTriggered: true,
      summary: `Repair queued for ${fb.selector}`,
    }));
    const onRestartPreview = vi.fn(async () => ({ status: 'running', message: 'Restarted preview server.' }));
    const onStopPreview = vi.fn(async () => ({ status: 'stopped', message: 'Stopped preview server.' }));

    const app = Fastify();
    registerPreviewDesignRoutes(app, {
      service,
      dataDir,
      getStartupRecovery: () => ({
        recovered: true,
        mode: 'recovered',
        lastRecoveryAt: 1700000000000,
        detail: 'Recovered 1 interrupted session.',
      }),
      getPreviewState: () => ({
        previewDigest: 'sha256:old111',
        currentDigest: 'sha256:new222',
        branchName: 'forge/design-branch',
        commitHash: 'deadbeef01',
      }),
      onTriggerRepair,
      onRestartPreview,
      onStopPreview,
    });

    try {
      // Reject non-localhost URL on tabs creation
      const badTab = await app.inject({
        method: 'POST',
        url: '/api/preview-design/tabs',
        payload: {
          projectId: 'p1',
          missionId: 'm1',
          taskId: 't1',
          worktreePath: '/wt/test',
          url: 'https://evil.example/steal',
        },
      });
      expect(badTab.statusCode).toBe(400);

      // Accept localhost URL
      const okTab = await app.inject({
        method: 'POST',
        url: '/api/preview-design/tabs',
        payload: {
          projectId: 'p1',
          missionId: 'm1',
          taskId: 't1',
          worktreePath: '/wt/test',
          url: server.url,
          title: 'Local app',
        },
      });
      expect(okTab.statusCode).toBe(201);
      const tab = okTab.json<PreviewBrowserTab>();
      expect(tab.title).toBe('Local app');

      // Real HTTP probe: ready vs 503 vs rejected external
      const probeOk = await app.inject({
        method: 'POST',
        url: '/api/preview-design/probe',
        payload: { url: server.url },
      });
      expect(probeOk.statusCode).toBe(200);
      expect(probeOk.json<ReadinessProbeResult>().ready).toBe(true);
      expect(probeOk.json<ReadinessProbeResult>().statusCode).toBe(200);

      const probeFail = await app.inject({
        method: 'POST',
        url: '/api/preview-design/probe',
        payload: { url: `${server.url}/fail` },
      });
      expect(probeFail.json<ReadinessProbeResult>().ready).toBe(false);
      expect(probeFail.json<ReadinessProbeResult>().reachable).toBe(true);
      expect(probeFail.json<ReadinessProbeResult>().statusCode).toBe(503);

      const probeBad = await app.inject({
        method: 'POST',
        url: '/api/preview-design/probe',
        payload: { url: 'http://example.com' },
      });
      expect(probeBad.statusCode).toBe(400);

      // Staleness endpoint
      const staleRes = await app.inject({
        method: 'GET',
        url: '/api/preview-design/staleness/t1',
      });
      const stale = staleRes.json<PreviewStalenessInfo>();
      expect(stale.stale).toBe(true);
      expect(stale.previewDigest).toBe('sha256:old111');
      expect(stale.currentDigest).toBe('sha256:new222');
      expect(stale.branchName).toBe('forge/design-branch');
      expect(stale.commitHash).toBe('deadbeef01');

      // Logs endpoint with redaction
      const fakeTok = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
      await app.inject({
        method: 'POST',
        url: '/api/preview-design/logs/t1',
        payload: { stream: 'stdout', chunk: `boot key=${fakeTok}\nready\n` },
      });
      const logsRes = await app.inject({
        method: 'GET',
        url: '/api/preview-design/logs/t1?sinceSeq=0',
      });
      const logs = logsRes.json<PreviewLogsPollResponse>();
      expect(logs.entries).toHaveLength(2);
      expect(logs.entries[0]!.line).toContain('[redacted]');
      expect(logs.entries[0]!.line).not.toContain(fakeTok);

      // Feedback create + repair trigger + persistence check
      const fbRes = await app.inject({
        method: 'POST',
        url: '/api/preview-design/feedback',
        payload: {
          projectId: 'p1',
          missionId: 'm1',
          taskId: 't1',
          worktreePath: '/wt/test',
          selector: 'header nav',
          note: 'Align nav links vertically',
          revisionDigest: 'sha256:old111',
        },
      });
      expect(fbRes.statusCode).toBe(201);
      const fb = fbRes.json<DesignFeedbackAnnotation>();

      const repairRes = await app.inject({
        method: 'POST',
        url: `/api/preview-design/feedback/${fb.id}/repair`,
        payload: { note: 'Please fix spacing' },
      });
      expect(repairRes.statusCode).toBe(200);
      const repair = repairRes.json<TriggerRepairResponse>();
      expect(onTriggerRepair).toHaveBeenCalledTimes(1);
      expect(repair.callbackInvoked).toBe(true);
      expect(repair.verificationInvalidated).toBe(true);
      expect(repair.repairTriggered).toBe(true);
      expect(repair.feedback.verificationInvalidated).toBe(true);
      expect(repair.feedback.repairTriggered).toBe(true);
      expect(repair.feedback.status).toBe('sent-to-repair');

      // Stop / restart hooks
      const restartRes = await app.inject({
        method: 'POST',
        url: '/api/preview-design/preview/restart',
        payload: { taskId: 't1', confirmed: true },
      });
      expect(restartRes.json<PreviewActionResponse>().callbackInvoked).toBe(true);
      expect(onRestartPreview).toHaveBeenCalledTimes(1);

      const stopRes = await app.inject({
        method: 'POST',
        url: '/api/preview-design/preview/stop',
        payload: { taskId: 't1' },
      });
      expect(stopRes.json<PreviewActionResponse>().callbackInvoked).toBe(true);
      expect(onStopPreview).toHaveBeenCalledTimes(1);

      // Diagnostics endpoint
      const diagRes = await app.inject({
        method: 'GET',
        url: '/api/preview-design/diagnostics',
      });
      expect(diagRes.statusCode).toBe(200);
      const diag = diagRes.json<DesktopDiagnosticsReport>();
      expect(diag.nodeSupported).toBe(true);
      expect(diag.dataDirWritable).toBe(true);
      expect(diag.startupRecovery.mode).toBe('recovered');
      expect(diag.startupRecovery.recovered).toBe(true);
    } finally {
      await app.close();
      await server.close();
      db.close();
    }
  });

  it('reports honest diagnostics when dataDir is missing', () => {
    const diag = runDesktopDiagnostics({ dataDir: null });
    expect(diag.dataDirWritable).toBe(false);
    expect(diag.startupRecovery.mode).toBe('unknown');
    expect(diag.summary).toBe('warn');
  });
});

describe('generate-release-manifest.mjs', () => {
  it('calculates SHA-256 checksums, defaults published=false, and verifies URLs with --verify-urls', async () => {
    const artifactsDir = makeTempDir('forge-artifacts-');
    const outputFile = path.join(artifactsDir, 'release-manifest.json');
    const payload = Buffer.from('FORGE-test-installer-binary-payload');
    const expectedSha = createHash('sha256').update(payload).digest('hex');
    writeFileSync(path.join(artifactsDir, 'FORGE-Setup.exe'), payload);

    const scriptPath = path.join(REPO_ROOT, 'scripts/generate-release-manifest.mjs');

    // Without --verify-urls, published must be false
    execFileSync(process.execPath, [scriptPath, '--artifacts-dir', artifactsDir, '--output', outputFile, '--version', '1.2.3']);
    const manifest = JSON.parse(readFileSync(outputFile, 'utf8')) as ReleaseManifest;
    expect(manifest.version).toBe('1.2.3');
    expect(manifest.verifyUrlsRan).toBe(false);
    expect(manifest.artifacts).toHaveLength(1);
    expect(manifest.artifacts[0]!.sha256).toBe(expectedSha);
    expect(manifest.artifacts[0]!.published).toBe(false);

    // With --verify-urls against real local server returning 200 octet-stream
    const srv = await startTestServer((req, res) => {
      if (req.url === '/FORGE-Setup.exe') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/octet-stream');
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    try {
      const { stdout: dryOut } = await execFileAsync(
        process.execPath,
        [
          scriptPath,
          '--artifacts-dir',
          artifactsDir,
          '--version',
          '1.2.3',
          '--base-url',
          srv.url,
          '--verify-urls',
          '--dry-run',
        ],
        { encoding: 'utf8' },
      );
      const verifiedManifest = JSON.parse(dryOut) as ReleaseManifest;
      expect(verifiedManifest.verifyUrlsRan).toBe(true);
      expect(verifiedManifest.artifacts[0]!.published).toBe(true);
      expect(verifiedManifest.artifacts[0]!.status).toBe('verified');
      expect(verifiedManifest.artifacts[0]!.sha256).toBe(expectedSha);

      // HTML SPA fallback must NOT be treated as published
      const htmlSrv = await startTestServer((_req, res) => {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/html');
        res.end('<html>not an exe</html>');
      });
      try {
        const { stdout: htmlOut } = await execFileAsync(
          process.execPath,
          [
            scriptPath,
            '--artifacts-dir',
            artifactsDir,
            '--version',
            '1.2.3',
            '--base-url',
            htmlSrv.url,
            '--verify-urls',
            '--dry-run',
          ],
          { encoding: 'utf8' },
        );
        const htmlManifest = JSON.parse(htmlOut) as ReleaseManifest;
        expect(htmlManifest.artifacts[0]!.published).toBe(false);
        expect(htmlManifest.artifacts[0]!.status).toBe('unverified');
      } finally {
        await htmlSrv.close();
      }
    } finally {
      await srv.close();
    }
  });
});
