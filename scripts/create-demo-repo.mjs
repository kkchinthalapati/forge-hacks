#!/usr/bin/env node
// Creates a self-contained, zero-dependency local Git sandbox repository
// (forge-demo-app) with a tiny loopback-only web app and real Node test suite
// so anyone can test planning, parallel tasks, verification failure/repair,
// local preview, design feedback, and explicit human merge in under 2 minutes.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const rawArgs = process.argv.slice(2);
const withFailingBug = rawArgs.includes('--with-failing-bug');
const positional = rawArgs.filter((a) => !a.startsWith('--'));
const target = path.resolve(positional[0] ?? '.demo-sandbox/forge-demo-app');

if (existsSync(path.join(target, '.git'))) {
  console.log(`[demo] Sandbox repo already exists at: ${target}`);
  process.exit(0);
}

if (existsSync(target) && readdirSync(target).length > 0) {
  console.error(`[demo] Refusing to write into non-empty directory without a .git: ${target}`);
  process.exit(1);
}

mkdirSync(path.join(target, 'src'), { recursive: true });
mkdirSync(path.join(target, 'test'), { recursive: true });
mkdirSync(path.join(target, 'public'), { recursive: true });
mkdirSync(path.join(target, 'docs'), { recursive: true });

writeFileSync(
  path.join(target, 'package.json'),
  JSON.stringify(
    {
      name: 'forge-demo-app',
      version: '1.0.0',
      private: true,
      type: 'module',
      scripts: {
        dev: 'node server.mjs',
        start: 'node server.mjs',
        test: 'node --test',
        build: 'node --check server.mjs && node --check src/guard.js && node --check src/formatter.js && node -e "console.log(\'build ok\')"',
      },
    },
    null,
    2,
  ) + '\n',
);

const guardImpl = withFailingBug
  ? `// Intentional off-by-one bug for verification failure & repair demos (count <= limit instead of count < limit).\nexport function checkRateLimit(count, limit = 5) {\n  return count <= limit;\n}\n`
  : `export function checkRateLimit(count, limit = 5) {\n  return count < limit;\n}\n`;

writeFileSync(path.join(target, 'src', 'guard.js'), guardImpl);

writeFileSync(
  path.join(target, 'src', 'formatter.js'),
  `export function formatQuotaLabel(count, limit = 5) {\n  const remaining = Math.max(0, limit - count);\n  const state = count < limit ? 'allowed' : 'blocked';\n  return { state, remaining, label: state === 'allowed' ? \`\${remaining} left\` : 'Limit reached' };\n}\n`,
);

writeFileSync(
  path.join(target, 'server.mjs'),
  `import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRateLimit } from './src/guard.js';
import { formatQuotaLabel } from './src/formatter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 4173);
const host = '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', \`http://\${host}:\${port}\`);
  if (url.pathname === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'forge-demo-app', loopbackOnly: true }));
    return;
  }
  if (url.pathname === '/api/check-rate-limit') {
    const count = Number(url.searchParams.get('count') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 5);
    const allowed = checkRateLimit(count, limit);
    const quota = formatQuotaLabel(count, limit);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ count, limit, allowed, ...quota }));
    return;
  }
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\\/+/, '');
  const full = path.join(__dirname, 'public', path.basename(rel));
  const ext = path.extname(full);
  if (!MIME[ext]) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  try {
    const body = readFileSync(full);
    res.writeHead(200, { 'Content-Type': MIME[ext] });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
});

server.listen(port, host, () => {
  console.log(\`[forge-demo-app] Listening on http://\${host}:\${port}\`);
});
`,
);

writeFileSync(
  path.join(target, 'public', 'index.html'),
  `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>FORGE Demo App</title>
    <link rel="stylesheet" href="/styles.css" />
  </head>
  <body>
    <main class="card">
      <p class="eyebrow">forge-demo-app · loopback preview</p>
      <h1>Rate-Limit Sandbox</h1>
      <p class="lead">Tiny local web app used to test FORGE parallel tasks, verification, live preview, design feedback, and explicit merge.</p>
      <div class="controls">
        <label>
          Request count
          <input id="count" type="number" min="0" value="4" />
        </label>
        <label>
          Limit
          <input id="limit" type="number" min="1" value="5" />
        </label>
        <button id="check" type="button">Check quota</button>
      </div>
      <div id="result" class="result" role="status" aria-live="polite">Click "Check quota" to query /api/check-rate-limit.</div>
    </main>
    <script type="module" src="/app.js"></script>
  </body>
</html>
`,
);

writeFileSync(
  path.join(target, 'public', 'styles.css'),
  `:root { color-scheme: dark; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #10131b; color: #f0f0f3; }
.card { width: min(520px, calc(100vw - 32px)); background: #171b26; border: 1px solid #303647; border-radius: 12px; padding: 24px; }
.eyebrow { margin: 0 0 6px; font-family: ui-monospace, Menlo, monospace; font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #539bf5; }
h1 { margin: 0 0 8px; font-size: 22px; }
.lead { margin: 0 0 18px; color: #a3a3b0; font-size: 13px; line-height: 1.5; }
.controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; }
label { display: grid; gap: 4px; font-size: 12px; color: #c8c8d1; }
input { width: 92px; padding: 7px 9px; border-radius: 6px; border: 1px solid #41495e; background: #10131b; color: #f0f0f3; font-family: ui-monospace, monospace; }
button { padding: 8px 14px; border-radius: 6px; border: 1px solid #5272eb; background: #3456d9; color: #fff; font-weight: 500; cursor: pointer; }
.result { margin-top: 16px; padding: 10px 12px; border-radius: 8px; border: 1px solid #303647; background: #10131b; font-family: ui-monospace, Menlo, monospace; font-size: 12px; }
.result.ok { border-color: rgba(62, 184, 122, 0.45); color: #3eb87a; }
.result.bad { border-color: rgba(229, 88, 95, 0.45); color: #e5585f; }
`,
);

writeFileSync(
  path.join(target, 'public', 'app.js'),
  `const countEl = document.getElementById('count');
const limitEl = document.getElementById('limit');
const btn = document.getElementById('check');
const out = document.getElementById('result');

btn.addEventListener('click', async () => {
  const count = Number(countEl.value);
  const limit = Number(limitEl.value);
  const res = await fetch(\`/api/check-rate-limit?count=\${encodeURIComponent(count)}&limit=\${encodeURIComponent(limit)}\`);
  const data = await res.json();
  out.className = 'result ' + (data.allowed ? 'ok' : 'bad');
  out.textContent = \`\${data.allowed ? 'ALLOWED' : 'BLOCKED'} · \${data.label} (count=\${data.count}, limit=\${data.limit})\`;
});
`,
);

writeFileSync(
  path.join(target, 'test', 'guard.test.js'),
  `import test from 'node:test';
import assert from 'node:assert/strict';
import { checkRateLimit } from '../src/guard.js';

test('checkRateLimit enforces strict less-than bound', () => {
  assert.equal(checkRateLimit(4, 5), true);
  assert.equal(checkRateLimit(5, 5), false);
});
`,
);

writeFileSync(
  path.join(target, 'test', 'formatter.test.js'),
  `import test from 'node:test';
import assert from 'node:assert/strict';
import { formatQuotaLabel } from '../src/formatter.js';

test('formatQuotaLabel reports remaining count and limit reached', () => {
  assert.deepEqual(formatQuotaLabel(3, 5), { state: 'allowed', remaining: 2, label: '2 left' });
  assert.deepEqual(formatQuotaLabel(5, 5), { state: 'blocked', remaining: 0, label: 'Limit reached' });
});
`,
);

writeFileSync(
  path.join(target, 'docs', 'API.md'),
  `# Demo API

- \`GET /api/status\` — returns \`{ ok: true, service: 'forge-demo-app', loopbackOnly: true }\`
- \`GET /api/check-rate-limit?count=4&limit=5\` — evaluates \`src/guard.js\` and formats via \`src/formatter.js\`
`,
);

writeFileSync(
  path.join(target, 'README.md'),
  `# forge-demo-app

Disposable, zero-dependency sandbox repository for demonstrating FORGE Verified Parallel Development.

## Scripts
- \`npm test\` — runs \`node --test\`
- \`npm run build\` — syntax-checks server and source modules
- \`npm run dev\` — starts the loopback-only preview server on \`http://127.0.0.1:4173\`
${withFailingBug ? '\n> Note: generated with `--with-failing-bug` (intentional off-by-one bug in `src/guard.js`).\n' : ''}`,
);

// Imports the guard straight from the worktree, so each preview shows that task's real code.
writeFileSync(
  path.join(target, 'index.html'),
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Rate-limit guard</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 2rem auto; max-width: 34rem; padding: 0 1rem; color: #1c2430; }
  h1 { font-size: 1.4rem; margin-bottom: .25rem; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: .45rem .5rem; border-bottom: 1px solid #d9dee6; }
  .allowed { color: #146c43; } .blocked { color: #b42318; }
</style>
</head>
<body>
<h1>Rate-limit guard</h1>
<p>Limit: 5 requests. This table runs <code>src/guard.js</code> live.</p>
<table>
  <thead><tr><th>Requests already made</th><th>Next request</th></tr></thead>
  <tbody id="rows"></tbody>
</table>
<script type="module">
  import * as guard from './src/guard.js';
  const limit = 5;
  for (let count = 0; count <= limit + 1; count++) {
    const allowed = guard.checkRateLimit(count, limit);
    const left = guard.remainingRequests?.(count, limit);
    const row = document.createElement('tr');
    const made = document.createElement('td');
    const result = document.createElement('td');
    made.textContent = String(count);
    result.textContent = (allowed ? 'Allowed' : 'Blocked') + (left === undefined ? '' : ', ' + left + ' left');
    result.className = allowed ? 'allowed' : 'blocked';
    row.append(made, result);
    document.querySelector('#rows').append(row);
  }
</script>
</body>
</html>
`,
);

execFileSync('git', ['init', '-b', 'main'], { cwd: target });
execFileSync('git', ['config', 'user.name', 'FORGE Demo'], { cwd: target });
execFileSync('git', ['config', 'user.email', 'demo@forge.local'], { cwd: target });
execFileSync('git', ['add', '-A'], { cwd: target });
execFileSync(
  'git',
  ['-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, 'commit', '-m', 'chore: initial sandbox commit'],
  { cwd: target },
);

console.log(`[demo] Created sandbox Git repo at: ${target}`);
if (withFailingBug) {
  console.log('[demo] Seeded with intentional off-by-one bug in src/guard.js (npm test will fail until repaired).');
}
console.log('[demo] Run "npm test" or "npm run dev" inside that folder, or connect it in FORGE Mission Control.');
