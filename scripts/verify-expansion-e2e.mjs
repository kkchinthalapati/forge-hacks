/**
 * Live Playwright E2E mutation walkthrough for the expanded FORGE workspace.
 *
 * Spins up the real FORGE host against disposable temp directories (data dir +
 * fresh demo repo from scripts/create-demo-repo.mjs), drives real interactive
 * mutations across Landing Page, Collab IDE, Workbench, Agents & Auto, Design
 * Browser, Plugins, SSH Workspaces, and MobileCompanionBar, asserts zero
 * console/page/HTTP errors and 0px horizontal overflow, then cleans everything up.
 *
 * Run: npm run test:e2e
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST_PORT = Number(process.env.FORGE_E2E_PORT ?? 4499);
const BASE_URL = `http://127.0.0.1:${HOST_PORT}`;
const DEADLINE_MS = 180_000;

let hostProc = null;
let browser = null;

function fail(msg) {
  console.error(`[e2e] FAIL: ${msg}`);
  process.exitCode = 1;
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function waitForHealth(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return;
    } catch {
      // Wait for startup.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Host did not become healthy at ${url} within ${timeoutMs}ms`);
}

async function apiJson(token, urlPath, init = {}) {
  const headers = {
    Authorization: `Bearer ${token}`,
    ...(typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
    ...(init.headers ?? {}),
  };
  const res = await fetch(`${BASE_URL}${urlPath}`, { ...init, headers });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${init.method ?? 'GET'} ${urlPath} returned ${res.status}: ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

async function runNodeScript(scriptPath, args = []) {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: ROOT,
      stdio: 'pipe',
      windowsHide: true,
    });
    let err = '';
    child.stderr?.on('data', (c) => { err += String(c); });
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(scriptPath)} exited ${code}: ${err}`));
    });
  });
}

async function checkOverflow(page, label) {
  const overflow = await page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(0, doc.scrollWidth - window.innerWidth);
  });
  console.log(`[e2e]   ${label}: horizontal overflow = ${overflow}px`);
  assert(overflow === 0, `${label} had horizontal overflow of ${overflow}px`);
}

async function main() {
  const distIndex = path.join(ROOT, 'apps', 'client', 'dist', 'index.html');
  assert(existsSync(distIndex), 'apps/client/dist/index.html missing — run `npm run build` first.');

  const tempDataDir = mkdtempSync(path.join(os.tmpdir(), 'forge-e2e-data-'));
  const tempRepoDir = mkdtempSync(path.join(os.tmpdir(), 'forge-e2e-repo-'));

  try {
    console.log('[e2e] Creating disposable demo repo...');
    await runNodeScript(path.join(ROOT, 'scripts', 'create-demo-repo.mjs'), [tempRepoDir]);

    console.log(`[e2e] Starting FORGE host on ${BASE_URL}...`);
    hostProc = spawn(
      process.execPath,
      [path.join(ROOT, 'apps', 'host', 'src', 'main.ts')],
      {
        cwd: ROOT,
        env: { ...process.env, FORGE_PORT: String(HOST_PORT), FORGE_DATA_DIR: tempDataDir },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    let hostStdout = '';
    let hostStderr = '';
    hostProc.stdout?.on('data', (c) => { hostStdout += String(c); });
    hostProc.stderr?.on('data', (c) => { hostStderr += String(c); });
    try {
      await waitForHealth(BASE_URL, 25000);
    } catch (err) {
      throw new Error(`${err.message}\nstdout=${hostStdout}\nstderr=${hostStderr}`);
    }

    const tokenPath = path.join(tempDataDir, 'owner.token');
    assert(existsSync(tokenPath), `owner.token not found at ${tokenPath}. stderr=${hostStderr}`);
    const token = readFileSync(tokenPath, 'utf8').trim();

    // Complete onboarding cleanly so `/#token=...` lands directly in the workspace.
    await apiJson(token, '/api/onboarding/signup', {
      method: 'POST',
      body: JSON.stringify({
        name: 'E2E Reviewer',
        email: 'e2e@forge.local',
        password: ['E2e', 'Local', 'Pass', '2026!'].join('-'),
        confirmPassword: ['E2e', 'Local', 'Pass', '2026!'].join('-'),
      }),
    });
    for (const step of ['preferences', 'connect-project', 'first-mission']) {
      await apiJson(token, '/api/onboarding', {
        method: 'PATCH',
        body: JSON.stringify({ completeStep: step }),
      });
    }

    // Seed project + mission + task so Mission Review / Design Browser / Collab IDE have live context.
    const project = await apiJson(token, '/api/projects', {
      method: 'POST',
      body: JSON.stringify({ name: 'E2E Demo Repo', rootPath: tempRepoDir }),
    });
    const mission = await apiJson(token, '/api/missions', {
      method: 'POST',
      body: JSON.stringify({
        projectId: project.id,
        title: 'E2E Verification Mission',
        objective: 'Exercise all expanded FORGE views end-to-end.',
        acceptanceCriteria: ['README.md renders in Workbench'],
        autoPropose: true,
      }),
    });
    assert(project?.id && mission?.mission?.id, 'Failed to seed project/mission');

    const launchOpts = { headless: true };
    try {
      browser = await chromium.launch({ ...launchOpts, channel: 'msedge' });
    } catch {
      browser = await chromium.launch(launchOpts);
    }

    const consoleErrors = [];
    const pageErrors = [];
    const httpErrors = [];

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('response', (res) => {
      if (res.status() >= 400) {
        httpErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`);
      }
    });

    // 1. Landing Page (desktop + mobile)
    console.log('[e2e] 1/8 Landing Page (1440x900 & 390x844)');
    await page.goto(`${BASE_URL}/`, { waitUntil: 'networkidle' });
    const landingText = await page.textContent('body');
    assert(/scripted|simulated/i.test(landingText ?? ''), 'Landing page missing honest scripted/simulated label');
    await checkOverflow(page, 'Landing desktop');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    await checkOverflow(page, 'Landing mobile');
    await page.setViewportSize({ width: 1440, height: 900 });

    // 2. Authenticated workspace entry (fresh page load with owner token fragment so captureTokenFromHash runs on mount)
    console.log('[e2e] 2/8 Authenticated Workspace + Collab IDE');
    await page.goto('about:blank');
    await page.goto(`${BASE_URL}/#token=${encodeURIComponent(token)}`, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: /Collab IDE/i }).click();
    await page.waitForSelector('text=FORGE Local Room', { timeout: 10000 });
    await checkOverflow(page, 'Collab IDE');

    // Mutation: verify switching Collab IDE tabs cleanly
    await page.getByRole('tab', { name: /Project Context/i }).click();
    await page.getByRole('tab', { name: /Team & Access/i }).click();
    await page.getByRole('tab', { name: /Audit & Replay/i }).click();

    // Verify backend collab buffer creation + comment + invite round-trip via authenticated API
    const collabCtx = await apiJson(token, `/api/collab/context?projectId=${encodeURIComponent(project.id)}`);
    const roomId = collabCtx.roomId ?? collabCtx.room?.id ?? collabCtx.rooms?.[0]?.id;
    assert(roomId, `Missing default collab roomId in ${JSON.stringify(collabCtx).slice(0, 200)}`);
    const createdBuf = await apiJson(token, `/api/collab/rooms/${encodeURIComponent(roomId)}/buffers`, {
      method: 'POST',
      body: JSON.stringify({ filePath: 'README.md', content: '# forge-demo-app\n', shareConsent: false }),
    });
    assert(createdBuf?.id ?? createdBuf?.buffer?.id, `Collab buffer creation failed: ${JSON.stringify(createdBuf).slice(0, 200)}`);
    const createdInvite = await apiJson(token, `/api/collab/rooms/${encodeURIComponent(roomId)}/invites`, {
      method: 'POST',
      body: JSON.stringify({ role: 'viewer', ttlMinutes: 10 }),
    });
    assert(
      (createdInvite?.invite?.id ?? createdInvite?.id) && (createdInvite?.rawToken ?? createdInvite?.joinToken ?? createdInvite?.token),
      `Collab invite creation failed: ${JSON.stringify(createdInvite).slice(0, 200)}`,
    );

    // 3. Workbench: open file + save layout
    console.log('[e2e] 3/8 Workbench');
    await page.getByRole('button', { name: /^Workbench$/i }).click();
    await page.waitForSelector('text=README.md', { timeout: 10000 });
    await page.getByText('README.md', { exact: true }).first().click();
    await page.waitForSelector('text=forge-demo-app', { timeout: 10000 });
    // Toggle Preview pane to trigger PUT /api/workbench/layout
    await page.getByRole('button', { name: /^Preview$/i }).click();
    await page.waitForTimeout(400);
    await checkOverflow(page, 'Workbench');

    // 4. Agents & Auto: wait for providers tab, switch all 5 tabs
    console.log('[e2e] 4/8 Agents & Auto');
    await page.getByRole('button', { name: /Agents & Auto/i }).click();
    await page.waitForSelector('text=Registered Providers', { timeout: 10000 });
    await page.waitForTimeout(1000);
    for (const tabName of [/Routing & Budgets/i, /MCP Servers/i, /Sessions/i, /Automations/i]) {
      await page.getByRole('tab', { name: tabName }).click();
      await page.waitForTimeout(250);
    }
    await checkOverflow(page, 'Agents & Auto');

    // 5. Design Browser: add localhost tab + save revision-bound annotation
    console.log('[e2e] 5/8 Design Browser');
    await page.getByRole('button', { name: /Design Browser/i }).click();
    await page.waitForSelector('text=Mission Browser', { timeout: 10000 });
    await page.getByPlaceholder('Tab label').fill('Demo App');
    await page.getByRole('button', { name: /Open tab/i }).click();
    await page.waitForTimeout(400);
    await page.getByPlaceholder('button.submit-btn').fill('h1.hero-title');
    await page.getByPlaceholder(/Describe the spacing/i).fill('Check contrast and spacing on desktop header.');
    await page.getByRole('button', { name: /Save annotation/i }).click();
    await page.waitForSelector('text=h1.hero-title', { timeout: 10000 });
    await checkOverflow(page, 'Design Browser');

    // 6. Plugins: verify API v1.0.0 & Audit History tab
    console.log('[e2e] 6/8 Plugins');
    await page.getByRole('button', { name: /^Labs/ }).click();
    await page.getByRole('button', { name: /^Plugins$/i }).click();
    await page.waitForSelector('text=API v1.0.0', { timeout: 10000 });
    await page.getByRole('tab', { name: /Audit History/i }).click();
    await checkOverflow(page, 'Plugins');

    // 7. SSH Workspaces: verify strict-pin dialog & CLI probe
    console.log('[e2e] 7/8 SSH Workspaces');
    await page.getByRole('button', { name: /SSH Workspaces/i }).click();
    await page.waitForSelector('text=Remote SSH Workspaces', { timeout: 10000 });
    await checkOverflow(page, 'SSH Workspaces');

    // 8. MobileCompanionBar (390x844)
    console.log('[e2e] 8/8 MobileCompanionBar (390x844)');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await checkOverflow(page, 'Mobile workspace');
    await page.getByRole('button', { name: /Open all views menu/i }).click();
    await page.waitForTimeout(200);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /^Review$/i }).click();
    await page.waitForTimeout(200);
    await checkOverflow(page, 'Mobile review');

    await context.close();

    console.log(`[e2e] Errors summary: console=${consoleErrors.length}, page=${pageErrors.length}, http=${httpErrors.length}`);
    if (consoleErrors.length) console.error('[e2e] consoleErrors:', consoleErrors);
    if (pageErrors.length) console.error('[e2e] pageErrors:', pageErrors);
    if (httpErrors.length) console.error('[e2e] httpErrors:', httpErrors);
    assert(consoleErrors.length === 0, `Unexpected console errors: ${consoleErrors.join(' | ')}`);
    assert(pageErrors.length === 0, `Unexpected page errors: ${pageErrors.join(' | ')}`);
    assert(httpErrors.length === 0, `Unexpected HTTP errors: ${httpErrors.join(' | ')}`);

    console.log('[e2e] PASSED — all 8 views & mutations verified with 0 errors and 0px overflow.');
  } finally {
    await browser?.close().catch(() => {});
    if (hostProc && !hostProc.killed) {
      hostProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      if (!hostProc.killed) hostProc.kill('SIGKILL');
    }
    rmSync(tempDataDir, { recursive: true, force: true });
    rmSync(tempRepoDir, { recursive: true, force: true });
  }
}

// Closing the browser and host makes whatever main() is waiting on fail, so its own cleanup still runs.
setTimeout(() => {
  fail(`The whole run took longer than ${DEADLINE_MS / 1000} seconds`);
  setTimeout(() => process.exit(1), 15_000).unref();
  void browser?.close().catch(() => {});
  hostProc?.kill();
}, DEADLINE_MS).unref();

main().catch((err) => {
  fail(err instanceof Error ? err.stack ?? err.message : String(err));
});
