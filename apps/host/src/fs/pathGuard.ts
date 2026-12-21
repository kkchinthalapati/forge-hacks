import { realpath } from 'node:fs/promises';
import path from 'node:path';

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

export function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').replace(/\/$/, '');
}
