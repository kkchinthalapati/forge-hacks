#!/usr/bin/env node
// Lightweight zero-dependency secret scanner for pre-publish & CI checks.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const JSON_OUTPUT = args.includes('--json');
const rootIdx = args.indexOf('--root');
const ROOT = path.resolve(rootIdx >= 0 && args[rootIdx + 1] ? args[rootIdx + 1] : process.cwd());

const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'artifacts',
  '.desktop-build',
  '.forge',
  '.demo-sandbox',
  'coverage',
  '.next',
  '.turbo',
]);

// Generated output subtrees anywhere in the repo (matches exact segment names).
const IGNORE_PATH_PREFIXES = [
  '.desktop-build/',
  'artifacts/',
  'dist/',
  'out/',
  'node_modules/',
  '.git/',
  '.forge/',
  '.demo-sandbox/',
  'coverage/',
];

const FORBIDDEN_FILES = [/^\.env$/, /^\.env\.(?!example$)/, /^owner\.token$/, /\.sqlite$/, /\.db$/];
const BINARY_EXT_RE = /\.(png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|pdf|zip|tar|gz|exe|dmg|appimage|msi|node)$/i;
const SKIP_SCAN_FILES = new Set([
  'scripts/secret-scan.mjs',
  'apps/host/src/runtime/redact.ts',
  'apps/host/src/verification/verificationEngine.ts',
]);

const PATTERNS = [
  { name: 'OpenAI/Anthropic-like key', re: /\bsk-[A-Za-z0-9_-]{24,}\b/ },
  { name: 'GitHub PAT', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { name: 'GitHub fine-grained PAT', re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/ },
  { name: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Google API Key', re: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: 'Slack Token', re: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/ },
  { name: 'Private Key Block', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: 'Hardcoded FORGE agent token', re: /\bfa_[A-Za-z0-9_-]{24,}\b/ },
  { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: 'Bearer token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}={0,2}/ },
  { name: 'Stripe live key', re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/ },
  { name: 'npm token', re: /\bnpm_[A-Za-z0-9]{30,}\b/ },
  { name: 'Database URL with password', re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:/@]+:[^\s/@]+@/ },
  { name: 'PGP private key block', re: /-----BEGIN PGP PRIVATE KEY BLOCK-----/ },
];

const findings = [];
let scannedFiles = 0;
let skippedDirs = 0;
let skippedFiles = 0;

function isIgnoredRelPath(rel) {
  return IGNORE_PATH_PREFIXES.some((prefix) => rel === prefix.slice(0, -1) || rel.startsWith(prefix));
}

function hasNullByte(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    skippedDirs++;
    return;
  }
  for (const entry of entries) {
    if (IGNORE_DIRS.has(entry)) {
      skippedDirs++;
      continue;
    }
    const full = path.join(dir, entry);
    const rel = path.relative(ROOT, full).replace(/\\/g, '/');
    if (isIgnoredRelPath(rel)) {
      skippedDirs++;
      continue;
    }
    let st;
    try {
      st = lstatSync(full);
    } catch {
      skippedFiles++;
      continue;
    }
    // Never follow symlinks: a link could point outside the repo (or loop),
    // and its target is not part of what gets published from here.
    if (st.isSymbolicLink()) {
      skippedFiles++;
      continue;
    }
    if (st.isDirectory()) {
      walk(full);
      continue;
    }
    if (FORBIDDEN_FILES.some((re) => re.test(entry))) {
      scannedFiles++;
      findings.push({
        file: rel,
        line: null,
        rule: 'forbidden local/secret file',
        type: 'forbidden-file',
      });
      continue;
    }
    if (st.size > 1_000_000 || BINARY_EXT_RE.test(entry) || SKIP_SCAN_FILES.has(rel)) {
      skippedFiles++;
      continue;
    }
    let buf;
    try {
      buf = readFileSync(full);
    } catch {
      skippedFiles++;
      continue;
    }
    if (hasNullByte(buf)) {
      skippedFiles++;
      continue;
    }
    scannedFiles++;
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    lines.forEach((line, idx) => {
      for (const p of PATTERNS) {
        if (p.re.test(line)) {
          findings.push({
            file: rel,
            line: idx + 1,
            rule: p.name,
            type: 'secret-pattern',
          });
        }
      }
    });
  }
}

walk(ROOT);

const passed = findings.length === 0;
const summary = {
  passed,
  root: ROOT,
  scannedFiles,
  skippedDirs,
  skippedFiles,
  findingCount: findings.length,
  findings,
};

if (JSON_OUTPUT) {
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  process.exit(passed ? 0 : 1);
}

if (!passed) {
  console.error('[secret-scan] FAILED — potential secret(s) detected:');
  for (const f of findings) {
    const loc = f.line ? `${f.file}:${f.line}` : f.file;
    const prefix = f.type === 'secret-pattern' ? 'potential ' : '';
    console.error(`  - ${loc}: ${prefix}${f.rule}`);
  }
  process.exit(1);
}
console.log(`[secret-scan] PASSED — scanned ${scannedFiles} file(s), zero secret patterns or forbidden files found.`);
