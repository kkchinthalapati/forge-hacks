#!/usr/bin/env node
// Local deterministic agent simulator for offline demos, clean-clone testing, and CI.
// Clearly labeled "Local Simulator (Demo)" in the UI — never disguised as a real LLM.
// It exercises the exact same worktree, forge CLI, messaging, commit, and independent
// verification pipeline used by real CLI coding agents.

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const API = process.env.FORGE_API;
const TOKEN = process.env.FORGE_AGENT_TOKEN;
const WORKTREE = process.cwd();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, route, body) {
  if (!API || !TOKEN) return null;
  const res = await fetch(API + route, {
    method,
    headers: { 'x-forge-agent-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return null;
  const ct = res.headers.get('content-type') ?? '';
  return ct.includes('json') ? res.json() : res.text();
}

function log(msg) {
  process.stdout.write(`[simulator] ${msg}\n`);
}

function ensureFile(rel, content) {
  const full = path.join(WORKTREE, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

async function main() {
  log(`started in worktree: ${WORKTREE}`);
  const me = await api('GET', '/api/agent/me');
  const task = me?.task;
  if (!task) {
    log('no task assigned; printing context and exiting cleanly');
    const ctx = await api('GET', '/api/agent/context');
    if (ctx) log(`brief loaded (${String(ctx).length} chars)`);
    return;
  }

  const attempt = task.attempts || 1;
  log(`task ${task.id.slice(0, 8)} — "${task.title}" (attempt ${attempt}/${task.maxAttempts})`);
  log(`owned scope: ${(task.ownedPaths || []).join(', ') || '(unrestricted)'}`);
  await sleep(450);

  if (attempt > 1) {
    const ctx = await api('GET', '/api/agent/context');
    if (typeof ctx === 'string' && ctx.includes('REPAIR REQUIRED')) {
      log(`loaded repair feedback from previous verification failure (${ctx.length} chars)`);
    }
  }

  await api('POST', '/api/agent/send', {
    to: 'all',
    kind: 'discovery',
    body: `Starting "${task.title}" inside isolated worktree ${task.worktreeName ?? 'workspace'} (attempt ${attempt}). Scoped to: ${(task.ownedPaths || []).join(', ') || 'repo'}.`,
  });

  await sleep(500);

  const lower = `${task.title} ${task.description}`.toLowerCase();
  const primaryOwned = (task.ownedPaths && task.ownedPaths[0]) ? task.ownedPaths[0].replace(/\/\*+$/, '') : 'src';
  const targetDir = primaryOwned.includes('.') ? path.posix.dirname(primaryOwned) : primaryOwned;

  // Handle deliberate demo repair scenario when running inside forge-demo-app
  const pkgPath = path.join(WORKTREE, 'package.json');
  const hasPkg = existsSync(pkgPath);
  const pkg = hasPkg ? JSON.parse(readFileSync(pkgPath, 'utf8')) : null;
  const isDemoRepo = pkg?.name === 'forge-demo-app';

  if (isDemoRepo && (lower.includes('auth') || lower.includes('token') || lower.includes('rate') || lower.includes('guard'))) {
    const fileRel = primaryOwned.endsWith('.js') || primaryOwned.endsWith('.ts') ? primaryOwned : `${targetDir}/guard.js`;
    const isRepair = attempt > 1;
    const simulateBug = isDemoRepo && (lower.includes('rate') || lower.includes('guard')) && attempt === 1;
    log(isRepair ? `applying repair after verification failure on attempt ${attempt - 1}` : `implementing ${fileRel}`);
    if (simulateBug) {
      // Intentional off-by-one bug on attempt 1 so independent verification catches it and routes back for repair!
      ensureFile(fileRel, `export function checkRateLimit(count, limit = 5) {\n  // Attempt 1 bug: off-by-one boundary\n  return count <= limit + 1;\n}\n`);
      await api('POST', '/api/agent/send', {
        to: 'human',
        kind: 'handoff',
        body: `Drafted ${fileRel} with initial rate-limit check. Submitting for independent verification.`,
      });
    } else {
      ensureFile(fileRel, `export function checkRateLimit(count, limit = 5) {\n  if (!Number.isFinite(count) || count < 0) return false;\n  return count < limit;\n}\n\nexport function sanitizeTokenHeader(header) {\n  if (typeof header !== 'string') return null;\n  const match = /^Bearer\\s+([A-Za-z0-9._-]+)$/.exec(header.trim());\n  return match ? match[1] : null;\n}\n`);
      await api('POST', '/api/agent/decide', {
        title: `Boundary validation in ${fileRel}`,
        body: `Strict less-than check (count < limit) and finite non-negative validation enforced in ${fileRel}.`,
      });
    }
  } else if (isDemoRepo && (lower.includes('test') || lower.includes('verify') || lower.includes('spec'))) {
    const testFile = primaryOwned.endsWith('.js') || primaryOwned.endsWith('.ts') ? primaryOwned : `${targetDir}/guard.test.js`;
    log(`writing regression checks in ${testFile}`);
    ensureFile(testFile, `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { checkRateLimit, sanitizeTokenHeader } from '../src/guard.js';\n\ntest('rate limit enforces strict bound', () => {\n  assert.equal(checkRateLimit(0, 3), true);\n  assert.equal(checkRateLimit(2, 3), true);\n  assert.equal(checkRateLimit(3, 3), false);\n});\n\ntest('bearer header sanitization', () => {\n  assert.equal(sanitizeTokenHeader('Bearer abc_123'), 'abc_123');\n  assert.equal(sanitizeTokenHeader('Basic xyz'), null);\n});\n`);
  } else {
    // Generic safe implementation inside the task's owned path so any target repo works cleanly
    const slug = task.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'task';
    const fileRel = (primaryOwned.endsWith('.md') || primaryOwned.endsWith('.ts') || primaryOwned.endsWith('.js') || primaryOwned.endsWith('.txt'))
      ? primaryOwned
      : `${targetDir}/${slug}.md`;
    log(`writing deliverable to ${fileRel}`);
    ensureFile(fileRel, `# ${task.title}\n\nImplemented by FORGE Local Simulator on attempt ${attempt}.\n\n## Objective\n${task.description || task.title}\n\n## Status\n- Isolated branch: \`${task.branchName ?? 'workspace'}\`\n- Owned paths: ${(task.ownedPaths || []).map((p) => `\`${p}\``).join(', ') || 'unrestricted'}\n`);
  }

  await sleep(450);

  // Also satisfy any criterion expecting a specific file if it falls in our scope
  for (const c of task.acceptanceCriteria || []) {
    if (c.expectFile && !existsSync(path.join(WORKTREE, c.expectFile))) {
      ensureFile(c.expectFile, `// Generated for criterion: ${c.text}\nexport const status = 'ready';\n`);
    }
  }

  log(`reporting task ${task.id.slice(0, 8)} ready for independent verification`);
  await api('POST', '/api/agent/done', {
    summary: `Completed "${task.title}" (attempt ${attempt}) inside ${task.branchName ?? 'worktree'}. Ready for independent verification.`,
  });
  log('finished.');
}

main().catch((err) => {
  process.stderr.write(`[simulator] error: ${err.message}\n`);
  process.exit(1);
});
