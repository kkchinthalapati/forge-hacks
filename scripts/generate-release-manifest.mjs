#!/usr/bin/env node
/**
 * Generates a versioned release-manifest.json with SHA-256 checksums for existing
 * desktop installer artifacts. Every artifact defaults to `published: false` unless
 * `--verify-urls` performs a live HTTP HEAD check and receives HTTP 200 (non-HTML).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const KNOWN_ARTIFACTS = [
  {
    filename: 'FORGE-Setup.exe',
    platform: 'win32',
    arch: 'x64',
    format: 'nsis',
    note: 'Windows NSIS installer; unsigned unless CI signing secrets are configured.',
  },
  {
    filename: 'FORGE-mac-arm64.dmg',
    platform: 'darwin',
    arch: 'arm64',
    format: 'dmg',
    note: 'macOS Apple silicon DMG; ad-hoc signed, not notarized unless CI secrets are configured.',
  },
  {
    filename: 'FORGE-mac-x64.dmg',
    platform: 'darwin',
    arch: 'x64',
    format: 'dmg',
    note: 'macOS Intel DMG; ad-hoc signed, not notarized unless CI secrets are configured.',
  },
  {
    filename: 'FORGE-linux-x86_64.AppImage',
    platform: 'linux',
    arch: 'x64',
    format: 'appimage',
    note: 'Linux x64 AppImage; chmod +x required, FUSE may be needed on some distros.',
  },
  {
    filename: 'FORGE-linux-amd64.deb',
    platform: 'linux',
    arch: 'x64',
    format: 'deb',
    note: 'Linux x64 Debian/Ubuntu package.',
  },
];

function parseArgs(argv) {
  const args = {
    artifactsDir: path.join(ROOT, 'artifacts'),
    output: null,
    version: null,
    baseUrl: null,
    verifyUrls: false,
    dryRun: false,
    signed: Boolean(process.env.WIN_CSC_LINK || process.env.CSC_LINK),
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--artifacts-dir' && argv[i + 1]) {
      args.artifactsDir = path.resolve(argv[++i]);
    } else if (token === '--output' && argv[i + 1]) {
      args.output = path.resolve(argv[++i]);
    } else if (token === '--version' && argv[i + 1]) {
      args.version = argv[++i];
    } else if (token === '--base-url' && argv[i + 1]) {
      args.baseUrl = argv[++i].replace(/\/+$/, '');
    } else if (token === '--verify-urls') {
      args.verifyUrls = true;
    } else if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--signed') {
      args.signed = true;
    }
  }

  if (!args.output) {
    args.output = path.join(args.artifactsDir, 'release-manifest.json');
  }
  if (!args.version) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      args.version = pkg.version || '0.1.0';
    } catch {
      args.version = '0.1.0';
    }
  }
  return args;
}

export function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

async function verifyRemoteUrl(url, timeoutMs = 5000) {
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, checkedAt: new Date().toISOString(), detail: 'Relative URL cannot be verified remotely.' };
  }
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const isHtmlFallback = contentType.includes('text/html');
    const ok = response.ok && !isHtmlFallback;
    return {
      ok,
      checkedAt: new Date().toISOString(),
      detail: ok ? `HTTP ${response.status}` : `HTTP ${response.status}${isHtmlFallback ? ' (unexpected HTML response)' : ''}`,
    };
  } catch (err) {
    return {
      ok: false,
      checkedAt: new Date().toISOString(),
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const artifacts = [];

  for (const spec of KNOWN_ARTIFACTS) {
    const fullPath = path.join(opts.artifactsDir, spec.filename);
    const exists = existsSync(fullPath) && statSync(fullPath).isFile();
    if (!exists) continue;

    const sizeBytes = statSync(fullPath).size;
    const sha256 = sha256File(fullPath);
    const url = opts.baseUrl ? `${opts.baseUrl}/${spec.filename}` : `/downloads/${spec.filename}`;

    let published = false;
    let verifiedAt = null;
    let status = opts.baseUrl ? 'unverified' : 'local-only';
    let note = spec.note;

    if (opts.verifyUrls) {
      const check = await verifyRemoteUrl(url);
      verifiedAt = check.checkedAt;
      if (check.ok) {
        published = true;
        status = 'verified';
      } else {
        published = false;
        status = 'unverified';
        note = `${spec.note} URL check failed: ${check.detail}`;
      }
    }

    artifacts.push({
      filename: spec.filename,
      platform: spec.platform,
      arch: spec.arch,
      format: spec.format,
      sizeBytes,
      sha256,
      url,
      published,
      verifiedAt,
      status,
      note,
    });
  }

  const manifest = {
    schemaVersion: 1,
    version: opts.version,
    generatedAt: new Date().toISOString(),
    signed: opts.signed,
    verifyUrlsRan: opts.verifyUrls,
    artifacts,
  };

  const json = JSON.stringify(manifest, null, 2) + '\n';
  if (opts.dryRun) {
    process.stdout.write(json);
    return;
  }

  mkdirSync(path.dirname(opts.output), { recursive: true });
  writeFileSync(opts.output, json, 'utf8');
  console.log(`Wrote release manifest (${artifacts.length} artifact(s)) to ${opts.output}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
