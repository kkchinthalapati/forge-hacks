/**
 * Runs a whole simulated mission and a two-person editing session against the real host, in real
 * browsers, then checks the replay and the evidence report. Needs a client build.
 *
 * Run: npm run test:e2e:live     Screenshots: FORGE_E2E_SHOTS=<folder>
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.FORGE_E2E_PORT ?? 4498);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.FORGE_E2E_SHOTS;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, check, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(150);
  }
}
const step = (text) => console.log(`[live-e2e] ${text}`);

const temp = mkdtempSync(path.join(os.tmpdir(), 'forge-live-e2e-'));
const repo = path.join(temp, 'forge-demo-app');
const dataDir = path.join(temp, 'data');
let host;
let browser;
let hostLog = '';

async function api(method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { authorization: `Bearer ${api.token}`, ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} returned ${res.status}: ${text}`);
  return res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
}

async function runMission(projectId) {
  const { mission, tasks } = await api('POST', '/api/missions', {
    projectId,
    title: 'Harden the rate-limit guard',
    objective: 'Enforce a strict count < limit boundary in the rate-limit guard.',
    acceptanceCriteria: [],
    useSimulator: true,
  });
  await api('POST', `/api/missions/${mission.id}/approve`, {});
  let progress = 'no tasks yet';
  await until(
    'every task to merge',
    async () => {
      const snap = await api('GET', `/api/snapshot?projectId=${projectId}`);
      for (const a of snap.approvals.filter((x) => x.status === 'pending')) {
        await api('POST', `/api/approvals/${a.id}/decide`, { decision: 'approved' }).catch(() => {});
      }
      const mine = snap.tasks.filter((t) => t.missionId === mission.id);
      progress = mine
        .map((t) => {
          const checks = snap.verifications.find((v) => v.id === t.latestVerificationId)?.checks ?? [];
          const open = checks.filter((c) => c.status !== 'passed' && c.status !== 'skipped').map((c) => `${c.name} ${c.status}`);
          return `${t.title}: ${t.mergedAt ? 'merged' : t.status}, attempt ${t.attempts}${t.error ? `, ${t.error}` : ''}${open.length ? ` [${open.join('; ')}]` : ''}`;
        })
        .join('\n  ');
      for (const t of mine.filter((x) => x.status === 'review')) {
        const report = snap.verifications.find((v) => v.id === t.latestVerificationId);
        if (!report || report.stale || t.verificationStale) {
          await api('POST', `/api/tasks/${t.id}/verify`, {}).catch(() => {});
          continue;
        }
        if (report.manualSignOffRequired && !report.manualSignedOffAt) {
          await api('POST', `/api/tasks/${t.id}/verify/sign-off`, { contentDigest: report.contentDigest, note: 'Checked by the live test' });
        }
        // A sibling's merge moves the base, which must send this task back to verification.
        await api('POST', `/api/tasks/${t.id}/merge`, { confirm: true }).catch(() => api('POST', `/api/tasks/${t.id}/verify`, {}).catch(() => {}));
      }
      return mine.length === tasks.length && mine.every((t) => t.mergedAt);
    },
    180_000,
  ).catch((err) => {
    throw new Error(`${err.message}\n  ${progress}`);
  });
  return mission.id;
}

async function main() {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts/create-demo-repo.mjs'), repo], { stdio: 'pipe' });
  host = spawn(process.execPath, [path.join(ROOT, 'apps/host/src/main.ts')], {
    cwd: ROOT,
    env: { ...process.env, FORGE_PORT: String(PORT), FORGE_DATA_DIR: dataDir, FORGE_SIMULATOR_APPROVAL_WAIT_MS: '20000' },
    windowsHide: true,
  });
  host.stdout.on('data', (c) => (hostLog += c));
  host.stderr.on('data', (c) => (hostLog += c));
  await until('the host', () => fetch(`${BASE}/api/health`).then((r) => r.ok, () => false));
  api.token = readFileSync(path.join(dataDir, 'owner.token'), 'utf8').trim();

  const secret = ['Live', 'E2e', 'Only', '2026!'].join('-');
  await api('POST', '/api/onboarding/signup', { name: 'Hana Host', email: 'hana@forge.local', password: secret, confirmPassword: secret });
  for (const completeStep of ['preferences', 'connect-project', 'first-mission']) await api('PATCH', '/api/onboarding', { completeStep });
  const project = await api('POST', '/api/projects', { name: 'forge-demo-app', rootPath: repo });

  step('Running a simulated mission to three merges');
  const mission = runMission(project.id);
  mission.catch(() => {}); // Reported where it is awaited, below.

  try {
    browser = await chromium.launch({ channel: 'msedge' });
  } catch {
    browser = await chromium.launch();
  }
  const problems = [];
  const open = async (name) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: SHOTS ? 1.5 : 1 });
    context.setDefaultTimeout(12_000);
    const page = await context.newPage();
    page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
    page.on('response', (r) => r.status() >= 500 && problems.push(`${name}: ${r.status()} ${r.url()}`));
    return page;
  };
  const shot = async (page, name) => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };

  step('Two people edit one file in two browsers');
  const hana = await open('host');
  await hana.goto(`${BASE}/#token=${api.token}`);
  await hana.getByRole('button', { name: /Collab IDE/i }).first().click();
  await hana.getByRole('button', { name: 'Open or create a file' }).click();
  await hana.getByLabel('File path in the project').fill('src/guard.js');
  await hana.getByRole('button', { name: 'Open', exact: true }).click();
  const hanaEditor = hana.getByLabel('Code editor for src/guard.js');
  await hanaEditor.waitFor();
  const original = readFileSync(path.join(repo, 'src/guard.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(await hanaEditor.inputValue(), original, 'the shared file starts from the project copy');

  const { room } = await api('GET', '/api/collab/context');
  const invite = await api('POST', `/api/collab/rooms/${room.id}/invites`, { role: 'editor', ttlMinutes: 10, maxUses: 1 });
  const omar = await open('guest');
  await omar.goto(`${BASE}/collab/join#token=${encodeURIComponent(invite.token)}`);
  await omar.getByLabel('Your name').waitFor();
  assert.equal(new URL(omar.url()).hash, '', 'the invite leaves the address bar');
  await omar.getByLabel('Your name').fill('Omar');
  await omar.getByRole('button', { name: 'Join room' }).click();
  await omar.getByText('The host has not shared this file').waitFor();
  assert.equal(await omar.evaluate(() => localStorage.getItem('forge_hacks_token')), null, 'an invite never becomes an owner token');

  await hana.getByRole('switch', { name: 'Share this file with the room' }).click();
  const omarEditor = omar.getByLabel('Code editor for src/guard.js');
  await omarEditor.waitFor();
  assert.equal(await omarEditor.inputValue(), original, 'the guest sees the whole file before typing');

  const moveTo = (editor, where) =>
    editor.evaluate((el, at) => {
      el.focus();
      const pos = at === 'start' ? 0 : el.value.length;
      el.setSelectionRange(pos, pos);
    }, where);
  await moveTo(hanaEditor, 'start');
  await moveTo(omarEditor, 'end');
  await Promise.all([
    hana.keyboard.type('// Hana was here while Omar typed below\n', { delay: 45 }),
    omar.keyboard.type('// Omar was here while Hana typed above\n', { delay: 45 }),
  ]);
  const expected = `// Hana was here while Omar typed below\n${original}// Omar was here while Hana typed above\n`;
  const both = async () => [await hanaEditor.inputValue(), await omarEditor.inputValue()];
  await until('both editors to hold both edits', async () => (await both()).every((v) => v === expected), 15_000).catch(async (err) => {
    throw new Error(`${err.message}\n--- host ---\n${(await both())[0]}\n--- guest ---\n${(await both())[1]}`);
  });
  await hana.locator('main, body').getByText('Omar', { exact: true }).first().waitFor();
  await shot(hana, 'shared-editor');

  step('A true conflict is shown, not silently resolved');
  await omar.context().setOffline(true);
  await moveTo(omarEditor, 'start');
  await omar.keyboard.type('OMAR ');
  await moveTo(hanaEditor, 'start');
  await hana.keyboard.type('HANA ');
  await until('the host edit to save', async () =>
    (await api('GET', `/api/collab/rooms/${room.id}/buffers`))[0].content.startsWith('HANA '));
  await omar.context().setOffline(false);
  await omar.keyboard.press('End');
  await omar.keyboard.type('!');
  await omar.getByText('You and a teammate changed the same lines').waitFor({ timeout: 20_000 });
  await omar.getByRole('button', { name: 'Use shared version' }).click();
  await until('the guest to match the host', async () => (await both()).every((v) => v.startsWith('HANA ')));

  step('Saving writes the shared text to the project');
  await hana.getByRole('button', { name: 'Save to project' }).click();
  await until('the file on disk', () => readFileSync(path.join(repo, 'src/guard.js'), 'utf8').startsWith('HANA '));
  execFileSync('git', ['checkout', '--', 'src/guard.js'], { cwd: repo, stdio: 'pipe' });

  step('Revoking the invite removes the guest at once');
  await api('POST', `/api/collab/rooms/${room.id}/invites/${invite.invite.id}/revoke`, { revokeSessions: true });
  await omar.getByText(/access to this room (has )?ended/i).first().waitFor();

  step('Replay and evidence');
  const missionId = await mission;
  const record = await api('GET', `/api/missions/${missionId}/record`);
  const kinds = new Set(record.events.map((e) => e.kind));
  for (const kind of ['plan-approved', 'agent-started', 'approval-decided', 'verification', 'merged']) assert(kinds.has(kind), `record has ${kind}`);
  assert(record.tasks.some((t) => t.reports.some((r) => r.overallStatus === 'failed')), 'the planted bug was caught');

  await hana.goto(`${BASE}/`);
  await hana.getByRole('button', { name: /^Replay/i }).first().click();
  await hana.getByRole('button', { name: 'Play', exact: true }).waitFor();
  await hana.getByLabel('Position in the mission').fill('0');
  await hana.getByRole('heading', { name: 'Plan proposed' }).waitFor();
  await hana.getByRole('button', { name: '4x' }).click();
  await hana.getByRole('button', { name: 'Play', exact: true }).click();
  await until('playback to move', async () => Number(await hana.getByLabel('Position in the mission').inputValue()) > 3);
  await hana.getByRole('button', { name: 'Pause', exact: true }).click();
  await hana.getByLabel('Position in the mission').fill(String(record.events.length - 1));
  await shot(hana, 'replay');

  const popup = hana.waitForEvent('popup');
  await hana.getByRole('button', { name: 'Evidence report' }).first().click();
  const report = await popup;
  await report.getByRole('heading', { level: 1, name: 'Harden the rate-limit guard' }).waitFor();
  await report.getByText('3 of 3 tasks merged into main').waitFor();
  await report.getByText(/built-in simulator, not an AI model/).waitFor();
  await shot(report, 'evidence');

  assert.deepEqual(problems, []);
  step('PASSED');
}

try {
  await main();
} catch (err) {
  console.error('[live-e2e] FAIL:', err);
  if (SHOTS) {
    const pages = browser?.contexts().flatMap((c) => c.pages()) ?? [];
    await Promise.all(pages.map((p, i) => p.screenshot({ path: path.join(SHOTS, `failed-${i}.png`) }).catch(() => {})));
  }
  if (hostLog.trim()) console.error(hostLog.slice(-2000).replaceAll(api.token ?? '\0', '[token]'));
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  if (host) {
    host.kill();
    await Promise.race([new Promise((r) => host.once('exit', r)), sleep(5000)]);
  }
  try {
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (err) {
    console.warn(`[live-e2e] Could not remove ${temp}: ${err.message}`);
  }
}
