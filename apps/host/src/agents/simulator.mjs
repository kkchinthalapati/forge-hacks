#!/usr/bin/env node
// Local deterministic agent simulator for offline demos, clean-clone testing, and CI.
// Clearly labeled "Local Simulator (Demo)" in the UI — never disguised as a real LLM.
// It exercises the exact same worktree, forge CLI, messaging, commit, and independent
// verification pipeline used by real CLI coding agents.

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const API = process.env.FORGE_API || process.env.FORGE_HOST_URL;
const HOOK_URL = process.env.FORGE_HOOK_URL;
const TOKEN = process.env.FORGE_AGENT_TOKEN;
const DEMO_HOOKS = process.env.FORGE_DEMO_HOOKS !== '0';
const WORKTREE = process.cwd();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normalizeRel(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').replace(/\/$/, '');
}

function globSegmentToRegExp(segment) {
  const escaped = segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`);
}

function globMatches(filePath, pattern) {
  const fileSegs = filePath.split('/');
  const patSegs = pattern.split('/');
  const match = (fi, pi) => {
    if (pi === patSegs.length) return fi === fileSegs.length;
    const seg = patSegs[pi];
    if (seg === '**') {
      return match(fi, pi + 1) || (fi < fileSegs.length && match(fi + 1, pi));
    }
    if (fi >= fileSegs.length) return false;
    return globSegmentToRegExp(seg).test(fileSegs[fi]) && match(fi + 1, pi + 1);
  };
  return match(0, 0);
}

function pathMatchesOwned(rel, ownedPaths) {
  if (!ownedPaths || !ownedPaths.length) return true;
  const norm = normalizeRel(rel);
  return ownedPaths.some((raw) => {
    const scope = normalizeRel(raw);
    if (!scope || scope === '.' || scope === '*') return true;
    if (scope.includes('*') || scope.includes('?')) return globMatches(norm, scope);
    return norm === scope || norm.startsWith(scope + '/');
  });
}

function resolveWorktreeTarget(rel) {
  if (typeof rel !== 'string' || !rel.trim() || rel.includes('\0')) return null;
  if (path.isAbsolute(rel) || /^[\\/]/.test(rel) || /^[a-zA-Z]:/.test(rel)) return null;
  const root = path.resolve(WORKTREE);
  const full = path.resolve(root, rel);
  const relative = path.relative(root, full);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  const norm = normalizeRel(relative);
  if (norm === '.git' || norm.startsWith('.git/') || norm === '.forge' || norm.startsWith('.forge/')) return null;
  return { full, norm };
}

async function api(method, route, body, timeoutMs = 10_000, fullUrl = null) {
  const url = fullUrl ?? (API ? API.replace(/\/+$/, '') + route : null);
  if (!url || !TOKEN) return null;
  try {
    const res = await fetch(url, {
      method,
      headers: { 'x-forge-agent-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') ?? '';
    return ct.includes('json') ? res.json() : res.text();
  } catch {
    return null;
  }
}

async function callHook(eventType, body, timeoutMs = 10_000) {
  const baseHook = HOOK_URL ? `${HOOK_URL.replace(/\/+$/, '')}/${eventType}` : null;
  return api('POST', `/api/hooks/${eventType}`, body, timeoutMs, baseHook);
}

function log(msg) {
  process.stdout.write(`[simulator] ${msg}\n`);
}

function ensureFile(rel, content, ownedPaths = null) {
  const resolved = resolveWorktreeTarget(rel);
  if (!resolved) {
    log(`skipped unsafe file path outside worktree: ${rel}`);
    return false;
  }
  if (ownedPaths && ownedPaths.length && !pathMatchesOwned(resolved.norm, ownedPaths)) {
    log(`skipped out-of-scope file write (${resolved.norm} not in ${ownedPaths.join(', ')})`);
    return false;
  }
  mkdirSync(path.dirname(resolved.full), { recursive: true });
  writeFileSync(resolved.full, content, 'utf8');
  return true;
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

  const ownedPaths = Array.isArray(task.ownedPaths) ? task.ownedPaths : [];

  const writeWithHooks = async (fileRel, content, summary) => {
    const pre = await callHook('PreToolUse', {
      taskId: task.id,
      missionId: task.missionId ?? null,
      projectId: task.projectId ?? null,
      toolName: 'Write',
      targetPath: fileRel,
      summary: summary ?? `Write ${fileRel}`,
    });
    if (pre?.decision === 'deny') {
      log(`PreToolUse hook denied write to ${fileRel}: ${pre.reason ?? 'blocked by policy'}`);
      return false;
    }
    const wrote = ensureFile(fileRel, content, ownedPaths);
    if (!wrote) return false;
    await callHook('PostToolUse', {
      taskId: task.id,
      missionId: task.missionId ?? null,
      projectId: task.projectId ?? null,
      toolName: 'Write',
      targetPath: fileRel,
      content,
      summary: `Wrote ${fileRel} (${content.length} chars)`,
    });
    return true;
  };

  if (isDemoRepo && (lower.includes('auth') || lower.includes('token') || lower.includes('rate') || lower.includes('guard'))) {
    const fileRel = primaryOwned.endsWith('.js') || primaryOwned.endsWith('.ts') ? primaryOwned : `${targetDir}/guard.js`;
    const isRepair = attempt > 1;
    const simulateBug = isDemoRepo && (lower.includes('rate') || lower.includes('guard')) && attempt === 1;
    log(isRepair ? `applying repair after verification failure on attempt ${attempt - 1}` : `implementing ${fileRel}`);
    if (simulateBug) {
      // Intentional off-by-one bug on attempt 1 so independent verification catches it and routes back for repair!
      await writeWithHooks(
        fileRel,
        `export function checkRateLimit(count, limit = 5) {\n  // Attempt 1 bug: off-by-one boundary\n  return count <= limit + 1;\n}\n`,
        `Draft ${fileRel}`,
      );
      await api('POST', '/api/agent/send', {
        to: 'human',
        kind: 'handoff',
        body: `Drafted ${fileRel} with initial rate-limit check. Submitting for independent verification.`,
      });
    } else {
      await writeWithHooks(
        fileRel,
        `export function checkRateLimit(count, limit = 5) {\n  if (!Number.isFinite(count) || count < 0) return false;\n  return count < limit;\n}\n\nexport function sanitizeTokenHeader(header) {\n  if (typeof header !== 'string') return null;\n  const match = /^Bearer\\s+([A-Za-z0-9._-]+)$/.exec(header.trim());\n  return match ? match[1] : null;\n}\n`,
        `Implement strict guard checks in ${fileRel}`,
      );
      await api('POST', '/api/agent/decide', {
        title: `Boundary validation in ${fileRel}`,
        body: `Strict less-than check (count < limit) and finite non-negative validation enforced in ${fileRel}.`,
      });
    }
  } else if (isDemoRepo && (lower.includes('test') || lower.includes('verify') || lower.includes('spec'))) {
    const testFile = primaryOwned.endsWith('.js') || primaryOwned.endsWith('.ts') ? primaryOwned : `${targetDir}/guard.test.js`;
    log(`writing regression checks in ${testFile}`);
    await writeWithHooks(
      testFile,
      `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { checkRateLimit, sanitizeTokenHeader } from '../src/guard.js';\n\ntest('rate limit enforces strict bound', () => {\n  assert.equal(checkRateLimit(0, 3), true);\n  assert.equal(checkRateLimit(2, 3), true);\n  assert.equal(checkRateLimit(3, 3), false);\n});\n\ntest('bearer header sanitization', () => {\n  assert.equal(sanitizeTokenHeader('Bearer abc_123'), 'abc_123');\n  assert.equal(sanitizeTokenHeader('Basic xyz'), null);\n});\n`,
      `Write regression tests in ${testFile}`,
    );
  } else {
    // Generic safe implementation inside the task's owned path so any target repo works cleanly
    const slug = task.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'task';
    const fileRel = (primaryOwned.endsWith('.md') || primaryOwned.endsWith('.ts') || primaryOwned.endsWith('.js') || primaryOwned.endsWith('.txt'))
      ? primaryOwned
      : `${targetDir}/${slug}.md`;
    log(`writing deliverable to ${fileRel}`);
    await writeWithHooks(
      fileRel,
      `# ${task.title}\n\nImplemented by FORGE Local Simulator on attempt ${attempt}.\n\n## Objective\n${task.description || task.title}\n\n## Status\n- Isolated branch: \`${task.branchName ?? 'workspace'}\`\n- Owned paths: ${ownedPaths.map((p) => `\`${p}\``).join(', ') || 'unrestricted'}\n`,
      `Write deliverable ${fileRel}`,
    );
  }

  await sleep(300);

  // Demo-friendly guarded shell command step: pauses in Needs You until human approves/denies.
  if (DEMO_HOOKS) {
    const guardedCmd = 'npm install --dry-run';
    log(`requesting PreToolUse hook approval for shell command: ${guardedCmd}`);
    const cmdHook = await callHook(
      'PreToolUse',
      {
        taskId: task.id,
        missionId: task.missionId ?? null,
        projectId: task.projectId ?? null,
        toolName: 'Bash',
        command: guardedCmd,
        summary: `Guarded shell check for "${task.title}"`,
        waitForApprovalMs: 45_000,
      },
      50_000,
    );
    if (cmdHook?.decision === 'allow') {
      log(`shell command approved by hook/human: ${guardedCmd}`);
    } else if (cmdHook?.decision === 'deny') {
      log(`shell command denied; skipping safely (${cmdHook.reason ?? 'denied'})`);
    } else if (cmdHook?.decision === 'ask') {
      log(`shell command approval timed out; skipping safely`);
    }
  }

  await sleep(250);

  // Satisfy any criterion expecting a specific file ONLY if it stays inside worktree and owned scope.
  for (const c of task.acceptanceCriteria || []) {
    if (!c.expectFile) continue;
    const resolved = resolveWorktreeTarget(c.expectFile);
    if (!resolved) {
      log(`skipping unsafe expectFile outside worktree: ${c.expectFile}`);
      continue;
    }
    if (!existsSync(resolved.full)) {
      await writeWithHooks(
        resolved.norm,
        `// Generated for criterion: ${c.text}\nexport const status = 'ready';\n`,
        `Create expected criterion file ${resolved.norm}`,
      );
    }
  }

  log(`reporting task ${task.id.slice(0, 8)} ready for independent verification`);
  await api('POST', '/api/agent/done', {
    summary: `Completed "${task.title}" (attempt ${attempt}) inside ${task.branchName ?? 'worktree'}. Ready for independent verification.`,
  });
  await callHook('Stop', {
    taskId: task.id,
    missionId: task.missionId ?? null,
    projectId: task.projectId ?? null,
    summary: `Simulator finished task "${task.title}" (attempt ${attempt}).`,
  });
  log('finished.');
}

main().catch((err) => {
  process.stderr.write(`[simulator] error: ${err.message}\n`);
  process.exit(1);
});
