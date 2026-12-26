import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, '../../../scripts/create-demo-repo.mjs');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('create-demo-repo.mjs (Submission Kit)', () => {
  it('initializes a clean Git repo with loopback web app and passing baseline tests & build', () => {
    const root = makeTempDir('forge-demo-ok-');
    const target = path.join(root, 'forge-demo-app');

    const out = execFileSync(process.execPath, [SCRIPT_PATH, target], { encoding: 'utf8' });
    expect(out).toContain('Created sandbox Git repo');

    for (const rel of [
      '.git',
      'package.json',
      'server.mjs',
      'public/index.html',
      'public/styles.css',
      'public/app.js',
      'src/guard.js',
      'src/formatter.js',
      'test/guard.test.js',
      'test/formatter.test.js',
      'docs/API.md',
      'README.md',
    ]) {
      expect(existsSync(path.join(target, rel)), `expected ${rel}`).toBe(true);
    }

    // server.mjs binds strictly to loopback 127.0.0.1
    const serverSrc = readFileSync(path.join(target, 'server.mjs'), 'utf8');
    expect(serverSrc).toContain("'127.0.0.1'");

    // Clean git status
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: target, encoding: 'utf8' });
    expect(status.trim()).toBe('');

    // Baseline tests pass
    execFileSync(process.execPath, ['--test'], { cwd: target, encoding: 'utf8' });

    // Syntax check build passes (matching package.json build intent)
    execFileSync(process.execPath, ['--check', 'server.mjs'], { cwd: target });
    execFileSync(process.execPath, ['--check', 'src/guard.js'], { cwd: target });
    execFileSync(process.execPath, ['--check', 'src/formatter.js'], { cwd: target });

    // Idempotent on second run
    const second = execFileSync(process.execPath, [SCRIPT_PATH, target], { encoding: 'utf8' });
    expect(second).toContain('already exists');
  });

  it('supports --with-failing-bug for deterministic verification failure & repair demos', () => {
    const root = makeTempDir('forge-demo-bug-');
    const target = path.join(root, 'forge-demo-app');

    execFileSync(process.execPath, [SCRIPT_PATH, target, '--with-failing-bug'], { encoding: 'utf8' });

    let failed = false;
    try {
      execFileSync(process.execPath, ['--test'], { cwd: target, encoding: 'utf8', stdio: 'pipe' });
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });

  it('refuses to overwrite a non-empty directory without .git', () => {
    const dir = makeTempDir('forge-demo-nonempty-');
    writeFileSync(path.join(dir, 'existing.txt'), 'keep me');

    let exitedNonZero = false;
    try {
      execFileSync(process.execPath, [SCRIPT_PATH, dir], { encoding: 'utf8', stdio: 'pipe' });
    } catch {
      exitedNonZero = true;
    }
    expect(exitedNonZero).toBe(true);
    expect(readFileSync(path.join(dir, 'existing.txt'), 'utf8')).toBe('keep me');
  });
});
