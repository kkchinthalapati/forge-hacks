#!/usr/bin/env node
// Creates a self-contained local Git sandbox repository (forge-demo-app) with
// real tests so anyone can try the complete Verified Parallel Development flow.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const target = path.resolve(process.argv[2] ?? '.demo-sandbox/forge-demo-app');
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
mkdirSync(path.join(target, 'docs'), { recursive: true });

writeFileSync(
  path.join(target, 'package.json'),
  JSON.stringify(
    {
      name: 'forge-demo-app',
      version: '1.0.0',
      type: 'module',
      scripts: {
        test: 'node --test',
        build: 'node -e "console.log(\'build ok\')"',
      },
    },
    null,
    2,
  ) + '\n',
);

writeFileSync(
  path.join(target, 'src', 'guard.js'),
  `export function checkRateLimit(count, limit = 5) {\n  return count < limit;\n}\n`,
);

writeFileSync(
  path.join(target, 'test', 'guard.test.js'),
  `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { checkRateLimit } from '../src/guard.js';\n\ntest('checkRateLimit enforces strict less-than bound', () => {\n  assert.equal(checkRateLimit(4, 5), true);\n  assert.equal(checkRateLimit(5, 5), false);\n});\n`,
);

writeFileSync(
  path.join(target, 'README.md'),
  `# forge-demo-app\n\nDisposable sandbox repository for demonstrating FORGE Verified Parallel Development.\n`,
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
execFileSync('git', ['-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, 'commit', '-m', 'chore: initial sandbox commit'], { cwd: target });

console.log(`[demo] Created sandbox Git repo at: ${target}`);
console.log('[demo] Open that absolute path inside FORGE Mission Control to run a live parallel mission.');
