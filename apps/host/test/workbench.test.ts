import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  GitBranchesResponse,
  GitCompareResponse,
  GitConflictsResponse,
  GitPrResponse,
  GitWorktreeInfo,
  TerminalOutputResponse,
  TerminalSessionDTO,
  WorkbenchFileConflictPayload,
  WorkbenchFileReadResponse,
  WorkbenchFileTreeResponse,
  WorkbenchFileWriteResponse,
  WorkbenchLayoutConfig,
  WorkbenchPreviewResponse,
  WorkbenchQuickOpenResponse,
} from '../../../packages/protocol/src/workbench.ts';
import { registerWorkbenchRoutes, type WorkbenchRouteHandle } from '../src/workbench/workbenchRoutes.ts';

const temps: string[] = [];
const handles: Array<{ app: FastifyInstance; wb: WorkbenchRouteHandle; db: DatabaseSync }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  mkdirSync(path.join(dir, 'docs'), { recursive: true });
  mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(path.join(dir, 'dist'), { recursive: true });

  writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const greeting = "hello";\n');
  writeFileSync(path.join(dir, 'src', 'util.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
  writeFileSync(path.join(dir, 'docs', 'readme.md'), '# FORGE Workbench\n\nSome **bold** text.\n');
  writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ name: 'forge', ok: true }));
  writeFileSync(path.join(dir, 'table.csv'), 'id,name\n1,alpha\n2,"beta,gamma"\n');
  writeFileSync(path.join(dir, 'page.html'), '<h1>Hi</h1><script>alert(1)</script>');
  writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};\n');
  writeFileSync(path.join(dir, 'dist', 'bundle.js'), 'console.log(1);\n');
  // 1x1 transparent PNG
  writeFileSync(
    path.join(dir, 'pixel.png'),
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
  );

  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@forge.local'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: dir });
}

async function createTestServer(repoDir: string) {
  const db = new DatabaseSync(':memory:');
  const app = Fastify({ logger: false });
  const wb = registerWorkbenchRoutes(app, {
    db,
    resolveProject: (id) => (id === 'proj-1' ? { id: 'proj-1', rootPath: repoDir, defaultBranch: 'main' } : null),
    authenticate: (req) => {
      const roleHeader = req.headers['x-test-role'];
      const role =
        roleHeader === 'viewer' ? 'viewer' : roleHeader === 'editor' ? 'editor' : roleHeader === 'host' ? 'host' : null;
      if (!role) return null;
      return { role, displayName: `user-${role}`, participantId: `p-${role}` };
    },
  });
  await app.ready();
  handles.push({ app, wb, db });
  return { app, wb, db };
}

async function waitForOutput(
  app: FastifyInstance,
  sessionId: string,
  predicate: (text: string) => boolean,
  timeoutMs = 20000,
): Promise<TerminalOutputResponse> {
  const start = Date.now();
  let last: TerminalOutputResponse | null = null;
  while (Date.now() - start < timeoutMs) {
    const res = await app.inject({
      method: 'GET',
      url: `/api/workbench/terminals/${sessionId}/output?sinceSeq=0`,
      headers: { 'x-test-role': 'host' },
    });
    last = res.json<TerminalOutputResponse>();
    const combined = last.chunks.map((c) => c.data).join('');
    if (predicate(combined)) return last;
    await new Promise((r) => setTimeout(r, 120));
  }
  return last!;
}

afterEach(async () => {
  while (handles.length) {
    const h = handles.pop()!;
    await h.wb.dispose();
    await h.app.close();
    h.db.close();
  }
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('workbench editor service & routes', () => {
  it('lists scoped file tree, skips ignored dirs, and ranks quick-open results', async () => {
    const repo = makeTempDir('forge-wb-tree-');
    initGitRepo(repo);
    const { app } = await createTestServer(repo);

    const treeRes = await app.inject({
      method: 'GET',
      url: '/api/workbench/files/tree?projectId=proj-1&ownedPaths=src',
      headers: { 'x-test-role': 'editor' },
    });
    expect(treeRes.statusCode).toBe(200);
    const tree = treeRes.json<WorkbenchFileTreeResponse>();
    const paths = tree.entries.map((e) => e.path);

    expect(paths).toContain('src/app.ts');
    expect(paths).toContain('docs/readme.md');
    expect(paths.some((p) => p.includes('node_modules'))).toBe(false);
    expect(paths.some((p) => p.startsWith('.git'))).toBe(false);
    expect(paths.some((p) => p.startsWith('dist'))).toBe(false);

    const appEntry = tree.entries.find((e) => e.path === 'src/app.ts')!;
    const docEntry = tree.entries.find((e) => e.path === 'docs/readme.md')!;
    expect(appEntry.inOwnedScope).toBe(true);
    expect(appEntry.readonly).toBe(false);
    expect(docEntry.inOwnedScope).toBe(false);
    expect(docEntry.readonly).toBe(true);

    const quickRes = await app.inject({
      method: 'GET',
      url: '/api/workbench/files/quick-open?projectId=proj-1&q=app',
      headers: { 'x-test-role': 'host' },
    });
    expect(quickRes.statusCode).toBe(200);
    const quick = quickRes.json<WorkbenchQuickOpenResponse>();
    expect(quick.items[0]?.path).toBe('src/app.ts');
  });

  it('reads, saves with digest verification, detects external 409 conflict, and blocks traversal/read-only writes', async () => {
    const repo = makeTempDir('forge-wb-edit-');
    initGitRepo(repo);
    const { app } = await createTestServer(repo);

    // Path traversal & internal dir rejected
    for (const badPath of ['../outside.txt', '.git/config', 'node_modules/pkg/index.js', '/etc/passwd']) {
      const badRes = await app.inject({
        method: 'GET',
        url: `/api/workbench/files/read?projectId=proj-1&path=${encodeURIComponent(badPath)}`,
        headers: { 'x-test-role': 'host' },
      });
      expect(badRes.statusCode).toBe(400);
    }

    // Read file
    const readRes = await app.inject({
      method: 'GET',
      url: '/api/workbench/files/read?projectId=proj-1&path=src/app.ts',
      headers: { 'x-test-role': 'host' },
    });
    expect(readRes.statusCode).toBe(200);
    const file = readRes.json<WorkbenchFileReadResponse>();
    expect(file.content).toContain('hello');
    expect(file.digest).toHaveLength(64);
    expect(file.revision).toBeTruthy();

    // Viewer cannot write
    const viewerWrite = await app.inject({
      method: 'PUT',
      url: '/api/workbench/files/write',
      headers: { 'x-test-role': 'viewer' },
      payload: { projectId: 'proj-1', path: 'src/app.ts', content: 'hacked', expectedDigest: file.digest },
    });
    expect(viewerWrite.statusCode).toBe(403);

    // Editor cannot write outside ownedPaths
    const outOfScopeWrite = await app.inject({
      method: 'PUT',
      url: '/api/workbench/files/write',
      headers: { 'x-test-role': 'editor' },
      payload: {
        projectId: 'proj-1',
        path: 'docs/readme.md',
        content: 'blocked',
        ownedPaths: ['src'],
      },
    });
    expect(outOfScopeWrite.statusCode).toBe(403);

    // Valid save updates digest
    const writeRes = await app.inject({
      method: 'PUT',
      url: '/api/workbench/files/write',
      headers: { 'x-test-role': 'host' },
      payload: {
        projectId: 'proj-1',
        path: 'src/app.ts',
        content: 'export const greeting = "updated";\n',
        expectedDigest: file.digest,
      },
    });
    expect(writeRes.statusCode).toBe(200);
    const saved = writeRes.json<WorkbenchFileWriteResponse>();
    expect(saved.digest).not.toBe(file.digest);

    // External modification triggers 409 conflict
    writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const greeting = "external";\n');
    const conflictRes = await app.inject({
      method: 'PUT',
      url: '/api/workbench/files/write',
      headers: { 'x-test-role': 'host' },
      payload: {
        projectId: 'proj-1',
        path: 'src/app.ts',
        content: 'export const greeting = "stale save";\n',
        expectedDigest: saved.digest,
      },
    });
    expect(conflictRes.statusCode).toBe(409);
    const conflict = conflictRes.json<WorkbenchFileConflictPayload>();
    expect(conflict.code).toBe('FILE_CONFLICT');
    expect(conflict.expectedDigest).toBe(saved.digest);
    expect(conflict.currentContentPreview).toContain('external');
    expect(readFileSync(path.join(repo, 'src', 'app.ts'), 'utf8')).toContain('external');
  });

  it('builds safe structured previews for markdown, json, csv, html, and images', async () => {
    const repo = makeTempDir('forge-wb-prev-');
    initGitRepo(repo);
    const { app } = await createTestServer(repo);

    const md = (await app.inject({
      method: 'GET',
      url: '/api/workbench/files/preview?projectId=proj-1&path=docs/readme.md',
      headers: { 'x-test-role': 'viewer' },
    })).json<WorkbenchPreviewResponse>();
    expect(md.kind).toBe('markdown');
    expect(md.digest).toHaveLength(64);
    expect(md.revision).toBeTruthy();

    const json = (await app.inject({
      method: 'GET',
      url: '/api/workbench/files/preview?projectId=proj-1&path=data.json',
      headers: { 'x-test-role': 'viewer' },
    })).json<WorkbenchPreviewResponse>();
    expect(json.kind).toBe('json');
    expect((json.jsonValue as { name: string }).name).toBe('forge');

    const csv = (await app.inject({
      method: 'GET',
      url: '/api/workbench/files/preview?projectId=proj-1&path=table.csv',
      headers: { 'x-test-role': 'viewer' },
    })).json<WorkbenchPreviewResponse>();
    expect(csv.kind).toBe('csv');
    expect(csv.csvHeaders).toEqual(['id', 'name']);
    expect(csv.csvRows?.[1]).toEqual(['2', 'beta,gamma']);

    const img = (await app.inject({
      method: 'GET',
      url: '/api/workbench/files/preview?projectId=proj-1&path=pixel.png',
      headers: { 'x-test-role': 'viewer' },
    })).json<WorkbenchPreviewResponse>();
    expect(img.kind).toBe('image');
    expect(img.dataUrl?.startsWith('data:image/png;base64,')).toBe(true);

    const html = (await app.inject({
      method: 'GET',
      url: '/api/workbench/files/preview?projectId=proj-1&path=page.html',
      headers: { 'x-test-role': 'viewer' },
    })).json<WorkbenchPreviewResponse>();
    expect(html.kind).toBe('html');
    expect(html.content).toContain('<h1>Hi</h1>');
  });
});

describe('workbench terminal manager & routes', () => {
  it('enforces viewer denial, consent flag, cwd validation, origin tagging, stdin/output redaction, resize, and cleanup', async () => {
    const repo = makeTempDir('forge-wb-term-');
    initGitRepo(repo);
    const { app, wb } = await createTestServer(repo);

    // Viewer denied
    const viewerRes = await app.inject({
      method: 'POST',
      url: '/api/workbench/terminals',
      headers: { 'x-test-role': 'viewer' },
      payload: { projectId: 'proj-1', shellAccessConsent: true },
    });
    expect(viewerRes.statusCode).toBe(403);

    // Consent required
    const noConsentRes = await app.inject({
      method: 'POST',
      url: '/api/workbench/terminals',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1', shellAccessConsent: false },
    });
    expect(noConsentRes.statusCode).toBe(403);

    // cwd escape rejected
    const escapeRes = await app.inject({
      method: 'POST',
      url: '/api/workbench/terminals',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1', cwd: os.tmpdir(), shellAccessConsent: true },
    });
    expect(escapeRes.statusCode).toBe(400);

    // Create agent-tagged terminal
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/workbench/terminals',
      headers: { 'x-test-role': 'host' },
      payload: {
        projectId: 'proj-1',
        origin: 'agent',
        title: 'Build Shell',
        shellAccessConsent: true,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const session = createRes.json<TerminalSessionDTO>();
    expect(session.origin).toBe('agent');
    expect(['pty', 'shell-pipe']).toContain(session.mode);
    expect(session.redacted).toBe(true);

    // Resize metadata
    const resizeRes = await app.inject({
      method: 'POST',
      url: `/api/workbench/terminals/${session.id}/resize`,
      headers: { 'x-test-role': 'host' },
      payload: { cols: 132, rows: 40 },
    });
    expect(resizeRes.statusCode).toBe(200);
    expect(resizeRes.json<TerminalSessionDTO>().cols).toBe(132);
    expect(resizeRes.json<TerminalSessionDTO>().rows).toBe(40);

    // Write stdin command including a fake secret to verify redaction (assembled dynamically for secret-scan cleanliness)
    const fakeKey = ['sk', '1234567890abcdefghijklmnop'].join('-');
    const cmd = process.platform === 'win32'
      ? `Write-Output "WB_OK ${fakeKey}"\n`
      : `echo "WB_OK ${fakeKey}"\n`;
    const inputRes = await app.inject({
      method: 'POST',
      url: `/api/workbench/terminals/${session.id}/input`,
      headers: { 'x-test-role': 'host' },
      payload: { data: cmd },
    });
    expect(inputRes.statusCode).toBe(200);

    const out = await waitForOutput(app, session.id, (text) => text.includes('WB_OK'));
    const combined = out.chunks.map((c) => c.data).join('');
    expect(combined).toContain('WB_OK');
    expect(combined).not.toContain(fakeKey);
    expect(combined).toContain('[redacted]');

    // Stop & dispose cleanup
    const stopRes = await app.inject({
      method: 'POST',
      url: `/api/workbench/terminals/${session.id}/stop`,
      headers: { 'x-test-role': 'host' },
    });
    expect(stopRes.statusCode).toBe(200);
    expect(stopRes.json<TerminalSessionDTO>().status).toBe('killed');

    await wb.dispose();
    expect(wb.terminals.listSessions()).toHaveLength(0);
  });
});

describe('workbench layout persistence', () => {
  it('persists per-project split ratios, panes, and open tabs in SQLite', async () => {
    const repo = makeTempDir('forge-wb-layout-');
    initGitRepo(repo);
    const { app } = await createTestServer(repo);

    const initial = (await app.inject({
      method: 'GET',
      url: '/api/workbench/layout?projectId=proj-1',
      headers: { 'x-test-role': 'host' },
    })).json<WorkbenchLayoutConfig>();
    expect(initial.panes.editor).toBe(true);

    const viewerSave = await app.inject({
      method: 'PUT',
      url: '/api/workbench/layout',
      headers: { 'x-test-role': 'viewer' },
      payload: { projectId: 'proj-1', splitRatio: 0.5 },
    });
    expect(viewerSave.statusCode).toBe(403);

    const saveRes = await app.inject({
      method: 'PUT',
      url: '/api/workbench/layout',
      headers: { 'x-test-role': 'editor' },
      payload: {
        projectId: 'proj-1',
        splitRatio: 0.55,
        bottomRatio: 0.38,
        sidebarWidth: 280,
        activePane: 'review',
        panes: { preview: true, review: true },
        openTabs: ['src/app.ts', 'docs/readme.md'],
        activeTab: 'src/app.ts',
      },
    });
    expect(saveRes.statusCode).toBe(200);

    const loaded = (await app.inject({
      method: 'GET',
      url: '/api/workbench/layout?projectId=proj-1',
      headers: { 'x-test-role': 'viewer' },
    })).json<WorkbenchLayoutConfig>();
    expect(loaded.splitRatio).toBe(0.55);
    expect(loaded.bottomRatio).toBe(0.38);
    expect(loaded.sidebarWidth).toBe(280);
    expect(loaded.activePane).toBe('review');
    expect(loaded.panes.preview).toBe(true);
    expect(loaded.panes.review).toBe(true);
    expect(loaded.openTabs).toEqual(['src/app.ts', 'docs/readme.md']);
  });
});

describe('workbench git workflows', () => {
  it('lists branches, persists baseRef, creates/cleans worktrees safely, and rejects force push or unconfirmed writes', async () => {
    const repo = makeTempDir('forge-wb-git-');
    initGitRepo(repo);
    const { app } = await createTestServer(repo);

    // Branches list
    const branches = (await app.inject({
      method: 'GET',
      url: '/api/workbench/git/branches?projectId=proj-1',
      headers: { 'x-test-role': 'host' },
    })).json<GitBranchesResponse>();
    expect(branches.currentBranch).toBe('main');
    expect(branches.remotes).toEqual([]);

    // Base ref persistence
    const baseRes = await app.inject({
      method: 'PUT',
      url: '/api/workbench/git/base',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1', baseRef: 'main' },
    });
    expect(baseRes.statusCode).toBe(200);

    // Fetch fails gracefully when no remote configured
    const fetchRes = await app.inject({
      method: 'POST',
      url: '/api/workbench/git/fetch',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1' },
    });
    expect(fetchRes.statusCode).toBe(409);
    expect(fetchRes.json<{ error: string }>().error).toMatch(/no git remote/i);

    // Create worktree
    const createWt = await app.inject({
      method: 'POST',
      url: '/api/workbench/git/worktrees',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1', name: 'feature-one', branch: 'feat/one', baseRef: 'main' },
    });
    expect(createWt.statusCode).toBe(201);
    const wt = createWt.json<GitWorktreeInfo>();
    expect(existsSync(wt.path)).toBe(true);

    // Commit inside worktree requires confirmed: true
    writeFileSync(path.join(wt.path, 'src', 'new.ts'), 'export const n = 1;\n');
    const unconfirmedCommit = await app.inject({
      method: 'POST',
      url: '/api/workbench/git/commit',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1', worktreePath: wt.path, message: 'add new', stageAll: true, confirmed: false },
    });
    expect(unconfirmedCommit.statusCode).toBe(403);

    // Dirty worktree cleanup refused
    const dirtyClean = await app.inject({
      method: 'POST',
      url: '/api/workbench/git/worktrees/cleanup',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1', name: 'feature-one', confirmed: true },
    });
    expect(dirtyClean.statusCode).toBe(409);
    expect(existsSync(wt.path)).toBe(true);

    // Confirmed commit makes worktree clean and ahead by 1
    const confirmedCommit = await app.inject({
      method: 'POST',
      url: '/api/workbench/git/commit',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1', worktreePath: wt.path, message: 'add new', stageAll: true, confirmed: true },
    });
    expect(confirmedCommit.statusCode).toBe(200);
    expect(confirmedCommit.json<{ committed: boolean }>().committed).toBe(true);

    const compare = (await app.inject({
      method: 'GET',
      url: `/api/workbench/git/compare?projectId=proj-1&worktreePath=${encodeURIComponent(wt.path)}&base=main`,
      headers: { 'x-test-role': 'host' },
    })).json<GitCompareResponse>();
    expect(compare.ahead).toBe(1);
    expect(compare.behind).toBe(0);

    // Force push MUST be rejected even with confirmed: true
    const forcePush = await app.inject({
      method: 'POST',
      url: '/api/workbench/git/push',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1', force: true, confirmed: true },
    });
    expect(forcePush.statusCode).toBe(403);
    expect(forcePush.json<{ error: string }>().error).toMatch(/force push/i);

    // Normal push requires confirmed: true
    const unconfirmedPush = await app.inject({
      method: 'POST',
      url: '/api/workbench/git/push',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1', confirmed: false },
    });
    expect(unconfirmedPush.statusCode).toBe(403);

    // PR create requires confirmed: true
    const unconfirmedPr = await app.inject({
      method: 'POST',
      url: '/api/workbench/git/pr',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1', title: 'Test PR', confirmed: false },
    });
    expect(unconfirmedPr.statusCode).toBe(403);

    // PR status returns honest response (never fake data)
    const prRes = await app.inject({
      method: 'GET',
      url: '/api/workbench/git/pr?projectId=proj-1',
      headers: { 'x-test-role': 'host' },
    });
    expect(prRes.statusCode).toBe(200);
    const pr = prRes.json<GitPrResponse>();
    expect(typeof pr.available).toBe('boolean');
    expect(pr.pr).toBeNull();

    // Cleanup unconfirmed rejected, confirmed succeeds
    const unconfirmedClean = await app.inject({
      method: 'POST',
      url: '/api/workbench/git/worktrees/cleanup',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1', name: 'feature-one', confirmed: false },
    });
    expect(unconfirmedClean.statusCode).toBe(403);

    const cleanRes = await app.inject({
      method: 'POST',
      url: '/api/workbench/git/worktrees/cleanup',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1', name: 'feature-one', confirmed: true },
    });
    expect(cleanRes.statusCode).toBe(200);
    expect(existsSync(wt.path)).toBe(false);
  });

  it('detects merge conflicts with marker counts and safely aborts merge', async () => {
    const repo = makeTempDir('forge-wb-conflict-');
    initGitRepo(repo);
    execFileSync('git', ['checkout', '-b', 'side'], { cwd: repo });
    writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const greeting = "side";\n');
    execFileSync('git', ['commit', '-am', 'side change'], { cwd: repo });
    execFileSync('git', ['checkout', 'main'], { cwd: repo });
    writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const greeting = "main";\n');
    execFileSync('git', ['commit', '-am', 'main change'], { cwd: repo });

    // Trigger merge conflict
    let failed = false;
    try {
      execFileSync('git', ['merge', 'side'], { cwd: repo });
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);

    const { app } = await createTestServer(repo);
    const conflicts = (await app.inject({
      method: 'GET',
      url: '/api/workbench/git/conflicts?projectId=proj-1',
      headers: { 'x-test-role': 'host' },
    })).json<GitConflictsResponse>();
    expect(conflicts.merging).toBe(true);
    expect(conflicts.files.length).toBe(1);
    expect(conflicts.files[0]?.path).toBe('src/app.ts');
    expect(conflicts.files[0]?.markersCount).toBeGreaterThanOrEqual(1);

    // Abort requires confirmation
    const denyAbort = await app.inject({
      method: 'POST',
      url: '/api/workbench/git/merge/abort',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1', confirmed: false },
    });
    expect(denyAbort.statusCode).toBe(403);

    const abortRes = await app.inject({
      method: 'POST',
      url: '/api/workbench/git/merge/abort',
      headers: { 'x-test-role': 'host' },
      payload: { projectId: 'proj-1', confirmed: true },
    });
    expect(abortRes.statusCode).toBe(200);

    const after = (await app.inject({
      method: 'GET',
      url: '/api/workbench/git/conflicts?projectId=proj-1',
      headers: { 'x-test-role': 'host' },
    })).json<GitConflictsResponse>();
    expect(after.merging).toBe(false);
    expect(after.files).toHaveLength(0);
  });
});
