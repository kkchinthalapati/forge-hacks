import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { ScopedFileContent, ScopedFileEntry } from '@forge/protocol';

export class PathError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'PathError';
  }
}

const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Splits a relative path into validated segments; rejects traversal and NTFS tricks. */
export function parseRelative(rel: unknown): string[] {
  if (typeof rel !== 'string') throw new PathError('Path must be a string');
  if (rel.includes('\0')) throw new PathError('Path contains a null byte');
  if (rel.length > 4096) throw new PathError('Path is too long');
  if (/^[\\/]/.test(rel) || /^[a-zA-Z]:/.test(rel)) {
    throw new PathError('Path must be relative to the project root');
  }
  const segments = rel.split(/[\\/]+/).filter((s) => s !== '' && s !== '.');
  for (const seg of segments) {
    if (seg === '..') throw new PathError('Path may not contain ".."');
    if (seg.includes(':')) throw new PathError('Path may not contain ":"');
    if (WINDOWS_DEVICE.test(seg)) throw new PathError(`Reserved device name: ${seg}`);
    if (/[. ]$/.test(seg)) throw new PathError('Path segments may not end with "." or space');
  }
  return segments;
}

async function realExistingAncestor(abs: string): Promise<string> {
  let current = abs;
  for (;;) {
    try {
      return await realpath(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      const parent = path.dirname(current);
      if (parent === current) throw err;
      current = parent;
    }
  }
}

/** Resolves a client-supplied relative path against `root`, preventing symlink escapes. */
export async function resolveInside(root: string, rel: unknown): Promise<string> {
  const segments = parseRelative(rel);
  const abs = path.join(root, ...segments);
  if (!isInside(root, abs)) throw new PathError('Path escapes the project root');
  const realRoot = await realpath(root);
  const real = await realExistingAncestor(abs);
  if (!isInside(realRoot, real)) throw new PathError('Path escapes the project root through a link');
  return abs;
}

const INTERNAL_DIRS: ReadonlySet<string> = new Set(['.git', '.forge', 'node_modules']);

/** Case-insensitive: Windows and macOS open `.GIT` as `.git`. */
export function isInternalSegment(segment: string): boolean {
  return INTERNAL_DIRS.has(segment.toLowerCase());
}

/**
 * `resolveInside` for paths a guest may name: also refuses Git and FORGE internals,
 * including when reached through a link or a Windows short name such as `git~1`.
 */
export async function resolvePublicPath(root: string, rel: unknown): Promise<string> {
  const abs = await resolveInside(root, rel);
  const real = path.relative(await realpath(root), await realExistingAncestor(abs));
  const segments = real.toLowerCase().split(path.sep);
  if (parseRelative(rel).some(isInternalSegment) || segments.includes('.git') || segments.includes('.forge')) {
    throw new PathError('Access to internal directory is not allowed');
  }
  return abs;
}

export function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').replace(/\/$/, '');
}

const DEFAULT_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.forge',
  '.desktop-build',
  'dist',
  'out',
  'artifacts',
  'coverage',
  '.next',
  '.turbo',
]);

const MAX_SCOPED_ENTRIES = 1500;
const MAX_PREVIEW_BYTES = 200_000;

function isProbablyBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true;
  }
  return false;
}

export async function listScopedFiles(
  root: string,
  opts: {
    maxEntries?: number;
    ignoreDirs?: ReadonlySet<string>;
    isInScope?: (relPath: string) => boolean;
    modifiedPaths?: ReadonlySet<string>;
  } = {},
): Promise<ScopedFileEntry[]> {
  const maxEntries = opts.maxEntries ?? MAX_SCOPED_ENTRIES;
  const ignoreDirs = opts.ignoreDirs ?? DEFAULT_IGNORED_DIRS;
  const isInScope = opts.isInScope ?? (() => true);
  const modifiedPaths = opts.modifiedPaths;
  const realRoot = await realpath(root);
  const results: ScopedFileEntry[] = [];

  const walk = async (absDir: string): Promise<void> => {
    if (results.length >= maxEntries) return;
    let names: string[];
    try {
      names = await readdir(absDir);
    } catch {
      return;
    }
    names.sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      if (results.length >= maxEntries) break;
      if (ignoreDirs.has(name)) continue;
      const abs = path.join(absDir, name);
      let st;
      try {
        st = await lstat(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (!isInside(realRoot, abs)) continue;
      const rel = normalizeRelPath(path.relative(realRoot, abs));
      if (!rel) continue;
      if (st.isDirectory()) {
        results.push({
          path: rel,
          name,
          kind: 'dir',
          size: 0,
          inOwnedScope: isInScope(rel),
        });
        await walk(abs);
      } else if (st.isFile()) {
        results.push({
          path: rel,
          name,
          kind: 'file',
          size: st.size,
          inOwnedScope: isInScope(rel),
          modified: modifiedPaths ? modifiedPaths.has(rel) : undefined,
        });
      }
    }
  };

  await walk(realRoot);
  return results;
}

export async function readScopedFile(
  root: string,
  relPath: string,
  opts: {
    maxBytes?: number;
    isInScope?: (relPath: string) => boolean;
  } = {},
): Promise<ScopedFileContent> {
  const maxBytes = opts.maxBytes ?? MAX_PREVIEW_BYTES;
  const segments = parseRelative(relPath);
  const abs = await resolvePublicPath(root, relPath);
  const st = await lstat(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new PathError('Requested path is not a regular file');
  }
  const rel = normalizeRelPath(segments.join('/'));
  const inOwnedScope = opts.isInScope ? opts.isInScope(rel) : true;
  const truncated = st.size > maxBytes;
  const raw = await readFile(abs);
  const slice = truncated ? raw.subarray(0, maxBytes) : raw;
  const binary = isProbablyBinary(slice);
  return {
    path: rel,
    content: binary ? '' : slice.toString('utf8'),
    size: st.size,
    truncated,
    binary,
    inOwnedScope,
  };
}
