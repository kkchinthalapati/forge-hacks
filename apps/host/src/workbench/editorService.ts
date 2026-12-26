import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  WorkbenchFileConflictPayload,
  WorkbenchFileEntry,
  WorkbenchFileReadResponse,
  WorkbenchFileTreeResponse,
  WorkbenchFileWriteRequest,
  WorkbenchFileWriteResponse,
  WorkbenchPreviewKind,
  WorkbenchPreviewResponse,
  WorkbenchQuickOpenItem,
  WorkbenchQuickOpenResponse,
  WorkbenchRole,
} from '../../../../packages/protocol/src/workbench.ts';
import { isInside, normalizeRelPath, parseRelative, PathError, resolveInside } from '../fs/pathGuard.ts';
import { pathMatchesScope } from '../git/gitService.ts';
import { parseStatus } from '../git/parse.ts';
import { READ_ONLY_ARGS, runGit } from '../git/run.ts';

export const WORKBENCH_IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  'dist',
  '.forge',
  '.desktop-build',
  'out',
  'artifacts',
  'coverage',
  '.next',
  '.turbo',
]);

const INTERNAL_BLOCKED_SEGMENTS = new Set(['.git', '.forge', 'node_modules']);
const DEFAULT_MAX_ENTRIES = 2000;
const DEFAULT_MAX_TEXT_BYTES = 512_000;
const DEFAULT_MAX_IMAGE_BYTES = 5_000_000;
const DEFAULT_MAX_WRITE_BYTES = 1_000_000;
const CONFLICT_PREVIEW_BYTES = 4096;
const MAX_CSV_ROWS = 200;

const IMAGE_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
};

const EXT_LANGUAGE: Readonly<Record<string, string>> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.json': 'json',
  '.jsonc': 'json',
  '.css': 'css',
  '.scss': 'css',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'xml',
  '.svg': 'xml',
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.cs': 'csharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.ps1': 'powershell',
  '.sql': 'sql',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.ini': 'ini',
  '.csv': 'csv',
  '.txt': 'text',
  '.log': 'text',
  '.env': 'ini',
};

export class WorkbenchConflictError extends Error {
  readonly statusCode = 409;
  readonly payload: WorkbenchFileConflictPayload;

  constructor(payload: WorkbenchFileConflictPayload) {
    super(payload.error);
    this.name = 'WorkbenchConflictError';
    this.payload = payload;
  }
}

export class WorkbenchReadOnlyError extends Error {
  readonly statusCode = 403;

  constructor(message: string) {
    super(message);
    this.name = 'WorkbenchReadOnlyError';
  }
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function isProbablyBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true;
  }
  return false;
}

function countLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function detectLanguage(filePath: string): string {
  const base = path.posix.basename(filePath).toLowerCase();
  if (base === 'dockerfile') return 'bash';
  if (base === 'makefile') return 'bash';
  if (base.startsWith('.env')) return 'ini';
  const ext = path.posix.extname(base);
  return EXT_LANGUAGE[ext] ?? 'text';
}

function detectMimeType(filePath: string, binary: boolean): string {
  const ext = path.posix.extname(filePath).toLowerCase();
  if (IMAGE_MIME[ext]) return IMAGE_MIME[ext]!;
  if (ext === '.json') return 'application/json';
  if (ext === '.csv') return 'text/csv';
  if (ext === '.md' || ext === '.mdx') return 'text/markdown';
  if (ext === '.html' || ext === '.htm') return 'text/html';
  return binary ? 'application/octet-stream' : 'text/plain';
}

function scoreMatch(relPath: string, name: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const lp = relPath.toLowerCase();
  const ln = name.toLowerCase();
  if (ln === q) return 1000;
  if (lp === q) return 950;
  if (ln.startsWith(q)) return 800 - Math.min(ln.length, 100);
  if (ln.includes(q)) return 600 - ln.indexOf(q);
  if (lp.includes(q)) return 400 - lp.indexOf(q);
  // Ordered subsequence fuzzy match
  let qi = 0;
  let bonus = 0;
  let prevIdx = -2;
  for (let i = 0; i < lp.length && qi < q.length; i++) {
    if (lp[i] === q[qi]) {
      if (i === prevIdx + 1) bonus += 8;
      if (i === 0 || lp[i - 1] === '/' || lp[i - 1] === '_' || lp[i - 1] === '-') bonus += 12;
      prevIdx = i;
      qi++;
    }
  }
  if (qi < q.length) return 0;
  return Math.max(10, 200 + bonus - Math.min(lp.length, 150));
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out;
}

export interface EditorAccessOptions {
  role?: WorkbenchRole;
  ownedPaths?: readonly string[];
  maxEntries?: number;
  maxBytes?: number;
  maxWriteBytes?: number;
  ignoreDirs?: ReadonlySet<string>;
}

export class WorkbenchEditorService {
  private readonly defaultIgnoreDirs: ReadonlySet<string>;
  private readonly defaultMaxEntries: number;
  private readonly defaultMaxBytes: number;
  private readonly defaultMaxWriteBytes: number;

  constructor(opts: {
    ignoreDirs?: ReadonlySet<string>;
    maxEntries?: number;
    maxBytes?: number;
    maxWriteBytes?: number;
  } = {}) {
    this.defaultIgnoreDirs = opts.ignoreDirs ?? WORKBENCH_IGNORED_DIRS;
    this.defaultMaxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.defaultMaxBytes = opts.maxBytes ?? DEFAULT_MAX_TEXT_BYTES;
    this.defaultMaxWriteBytes = opts.maxWriteBytes ?? DEFAULT_MAX_WRITE_BYTES;
  }

  private assertNotInternal(relPath: string): string[] {
    const segments = parseRelative(relPath);
    if (segments.length === 0) {
      throw new PathError('File path must not be empty');
    }
    if (segments.some((s) => INTERNAL_BLOCKED_SEGMENTS.has(s))) {
      throw new PathError('Access to internal directory is not allowed');
    }
    return segments;
  }

  private async getGitMeta(rootPath: string): Promise<{ revision: string | null; modified: Set<string> }> {
    const modified = new Set<string>();
    const [headRes, statusRes] = await Promise.all([
      runGit(rootPath, [...READ_ONLY_ARGS, 'rev-parse', '--short', 'HEAD'], { allowFailure: true, timeoutMs: 5000 }).catch(() => null),
      runGit(rootPath, [...READ_ONLY_ARGS, 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--', '.'], { allowFailure: true, timeoutMs: 5000 }).catch(() => null),
    ]);
    const revision = headRes && headRes.code === 0 ? headRes.stdout.trim() || null : null;
    if (statusRes && statusRes.code === 0) {
      for (const f of parseStatus(statusRes.stdout).files) {
        const norm = normalizeRelPath(f.path);
        if (norm && !norm.startsWith('.forge/')) modified.add(norm);
      }
    }
    return { revision, modified };
  }

  async listTree(
    projectId: string,
    rootPath: string,
    worktreePath: string | null,
    opts: EditorAccessOptions = {},
  ): Promise<WorkbenchFileTreeResponse> {
    const maxEntries = opts.maxEntries ?? this.defaultMaxEntries;
    const ignoreDirs = opts.ignoreDirs ?? this.defaultIgnoreDirs;
    const role = opts.role ?? 'host';
    const ownedPaths = opts.ownedPaths ?? [];
    const realRoot = await realpath(rootPath);
    const gitMeta = await this.getGitMeta(realRoot);

    const entries: WorkbenchFileEntry[] = [];
    let truncated = false;
    let totalEntries = 0;

    const walk = async (absDir: string): Promise<void> => {
      let names: string[];
      try {
        names = await readdir(absDir);
      } catch {
        return;
      }
      names.sort((a, b) => a.localeCompare(b));
      for (const name of names) {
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

        totalEntries++;
        if (entries.length >= maxEntries) {
          truncated = true;
          continue;
        }

        const inOwnedScope = ownedPaths.length === 0 ? true : pathMatchesScope(rel, ownedPaths);
        const readonly = role === 'viewer' || !inOwnedScope;
        if (st.isDirectory()) {
          entries.push({
            path: rel,
            name,
            kind: 'dir',
            size: 0,
            inOwnedScope,
            readonly,
            extension: '',
          });
          await walk(abs);
        } else if (st.isFile()) {
          entries.push({
            path: rel,
            name,
            kind: 'file',
            size: st.size,
            inOwnedScope,
            readonly,
            extension: path.posix.extname(name).toLowerCase(),
            modified: gitMeta.modified.has(rel),
          });
        }
      }
    };

    await walk(realRoot);
    return {
      projectId,
      rootPath: realRoot,
      worktreePath,
      entries,
      truncated,
      totalEntries,
      ignoredDirs: [...ignoreDirs].sort(),
    };
  }

  async quickOpen(
    rootPath: string,
    query: string,
    opts: EditorAccessOptions & { limit?: number } = {},
  ): Promise<WorkbenchQuickOpenResponse> {
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const tree = await this.listTree('', rootPath, null, {
      ...opts,
      maxEntries: Math.max(opts.maxEntries ?? this.defaultMaxEntries, 2000),
    });
    const matches: WorkbenchQuickOpenItem[] = [];
    for (const entry of tree.entries) {
      if (entry.kind !== 'file') continue;
      const score = scoreMatch(entry.path, entry.name, query);
      if (score <= 0) continue;
      matches.push({
        path: entry.path,
        name: entry.name,
        size: entry.size,
        score,
        inOwnedScope: entry.inOwnedScope,
        readonly: entry.readonly,
        extension: entry.extension,
      });
    }
    matches.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return {
      query,
      items: matches.slice(0, limit),
      totalMatches: matches.length,
    };
  }

  async readFile(
    rootPath: string,
    relPath: string,
    opts: EditorAccessOptions = {},
  ): Promise<WorkbenchFileReadResponse> {
    const segments = this.assertNotInternal(relPath);
    const abs = await resolveInside(rootPath, relPath);
    const st = await lstat(abs);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new PathError('Requested path is not a regular file');
    }

    const rel = normalizeRelPath(segments.join('/'));
    const name = path.posix.basename(rel);
    const ext = path.posix.extname(name).toLowerCase();
    const role = opts.role ?? 'host';
    const ownedPaths = opts.ownedPaths ?? [];
    const inOwnedScope = ownedPaths.length === 0 ? true : pathMatchesScope(rel, ownedPaths);
    const isImage = ext in IMAGE_MIME && ext !== '.svg';
    const maxBytes = opts.maxBytes ?? (isImage ? DEFAULT_MAX_IMAGE_BYTES : this.defaultMaxBytes);

    const raw = await readFile(abs);
    const digest = sha256Hex(raw);
    const truncated = raw.length > maxBytes;
    const slice = truncated ? raw.subarray(0, maxBytes) : raw;
    const binary = isImage || isProbablyBinary(slice);
    const mimeType = detectMimeType(rel, binary);
    const language = detectLanguage(rel);

    let readOnlyReason: string | null = null;
    if (role === 'viewer') {
      readOnlyReason = 'Viewer role is read-only';
    } else if (!inOwnedScope) {
      readOnlyReason = 'File is outside your owned path scope';
    } else if (binary) {
      readOnlyReason = 'Binary files cannot be edited in the text editor';
    } else if (truncated) {
      readOnlyReason = `File exceeds editable size limit (${maxBytes.toLocaleString()} bytes)`;
    }

    const content = binary
      ? isImage && !truncated
        ? slice.toString('base64')
        : ''
      : slice.toString('utf8');

    const realRoot = await realpath(rootPath);
    const headRes = await runGit(realRoot, [...READ_ONLY_ARGS, 'rev-parse', '--short', 'HEAD'], {
      allowFailure: true,
      timeoutMs: 5000,
    }).catch(() => null);
    const revision = headRes && headRes.code === 0 ? headRes.stdout.trim() || null : null;

    return {
      path: rel,
      name,
      content,
      digest,
      size: st.size,
      lineCount: binary ? 0 : countLines(content),
      language,
      mimeType,
      encoding: binary ? 'base64' : 'utf8',
      binary,
      truncated,
      inOwnedScope,
      readonly: readOnlyReason !== null,
      readOnlyReason,
      revision,
      mtimeMs: st.mtimeMs,
    };
  }

  async writeFile(
    rootPath: string,
    input: WorkbenchFileWriteRequest,
    opts: EditorAccessOptions = {},
  ): Promise<WorkbenchFileWriteResponse> {
    const role = opts.role ?? 'host';
    if (role === 'viewer') {
      throw new WorkbenchReadOnlyError('Viewer role cannot edit or save files');
    }

    const segments = this.assertNotInternal(input.path);
    const rel = normalizeRelPath(segments.join('/'));
    const ownedPaths = input.ownedPaths ?? opts.ownedPaths ?? [];
    if (ownedPaths.length > 0 && !pathMatchesScope(rel, ownedPaths)) {
      throw new WorkbenchReadOnlyError(`Path '${rel}' is outside owned scope`);
    }

    const contentBuf = Buffer.from(input.content, 'utf8');
    const maxWriteBytes = opts.maxWriteBytes ?? this.defaultMaxWriteBytes;
    if (contentBuf.length > maxWriteBytes) {
      throw new PathError(`File content exceeds maximum write size (${maxWriteBytes} bytes)`);
    }

    const abs = await resolveInside(rootPath, rel);
    let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      existingStat = await lstat(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    if (existingStat) {
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        throw new PathError('Target path is not a regular file');
      }
      const currentRaw = await readFile(abs);
      const currentDigest = sha256Hex(currentRaw);
      if (input.expectedDigest && input.expectedDigest !== currentDigest) {
        const preview = isProbablyBinary(currentRaw)
          ? '[binary content]'
          : currentRaw.subarray(0, CONFLICT_PREVIEW_BYTES).toString('utf8');
        throw new WorkbenchConflictError({
          code: 'FILE_CONFLICT',
          error: `External modification detected on '${rel}'. Reload or resolve before saving.`,
          path: rel,
          expectedDigest: input.expectedDigest,
          currentDigest,
          currentContentPreview: preview,
          currentSize: existingStat.size,
          currentMtimeMs: existingStat.mtimeMs,
        });
      }
    } else {
      if (input.expectedDigest) {
        throw new WorkbenchConflictError({
          code: 'FILE_CONFLICT',
          error: `File '${rel}' was deleted or moved externally before saving.`,
          path: rel,
          expectedDigest: input.expectedDigest,
          currentDigest: '',
          currentContentPreview: '',
          currentSize: 0,
          currentMtimeMs: 0,
        });
      }
      const parentDir = path.dirname(abs);
      if (input.createDirs) {
        await mkdir(parentDir, { recursive: true });
      } else {
        const parentStat = await lstat(parentDir).catch(() => null);
        if (!parentStat || !parentStat.isDirectory()) {
          throw new PathError('Parent directory does not exist');
        }
      }
    }

    // Re-validate after any mkdir
    const checkedAbs = await resolveInside(rootPath, rel);
    const tmpName = `.forge-tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    const tmpAbs = path.join(path.dirname(checkedAbs), tmpName);
    try {
      await writeFile(tmpAbs, contentBuf);
      await rename(tmpAbs, checkedAbs);
    } catch (err) {
      await unlink(tmpAbs).catch(() => {});
      // Fallback on cross-device or Windows locked rename edge cases
      if ((err as NodeJS.ErrnoException).code === 'EXDEV' || (err as NodeJS.ErrnoException).code === 'EPERM') {
        await writeFile(checkedAbs, contentBuf);
      } else {
        throw err;
      }
    }

    const updatedStat = await lstat(checkedAbs);
    return {
      path: rel,
      digest: sha256Hex(contentBuf),
      size: updatedStat.size,
      lineCount: countLines(input.content),
      savedAt: Date.now(),
      mtimeMs: updatedStat.mtimeMs,
    };
  }

  async buildPreview(
    rootPath: string,
    relPath: string,
    opts: EditorAccessOptions = {},
  ): Promise<WorkbenchPreviewResponse> {
    const file = await this.readFile(rootPath, relPath, opts);
    const ext = path.posix.extname(file.path).toLowerCase();

    let kind: WorkbenchPreviewKind = 'text';
    if (ext in IMAGE_MIME) {
      kind = 'image';
    } else if (ext === '.md' || ext === '.mdx') {
      kind = 'markdown';
    } else if (ext === '.json' || ext === '.jsonc') {
      kind = 'json';
    } else if (ext === '.csv') {
      kind = 'csv';
    } else if (ext === '.html' || ext === '.htm') {
      kind = 'html';
    } else if (file.binary) {
      kind = 'binary';
    }

    const base: WorkbenchPreviewResponse = {
      path: file.path,
      kind,
      language: file.language,
      mimeType: file.mimeType,
      digest: file.digest,
      revision: file.revision,
      size: file.size,
      truncated: file.truncated,
      content: file.content,
      readOnlyReason: file.readOnlyReason,
    };

    if (kind === 'image') {
      if (ext === '.svg') {
        const trimmed = file.content.trim();
        base.dataUrl = trimmed.startsWith('<svg')
          ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(trimmed)}`
          : undefined;
      } else if (file.encoding === 'base64' && file.content) {
        base.dataUrl = `data:${file.mimeType};base64,${file.content}`;
      }
    } else if (kind === 'json') {
      try {
        base.jsonValue = JSON.parse(file.content);
        base.jsonError = null;
      } catch (err) {
        base.jsonError = (err as Error).message;
      }
    } else if (kind === 'csv') {
      const lines = file.content.split(/\r?\n/).filter((l) => l.length > 0);
      if (lines.length > 0) {
        base.csvHeaders = parseCsvLine(lines[0]!);
        base.csvRows = lines.slice(1, MAX_CSV_ROWS + 1).map(parseCsvLine);
      } else {
        base.csvHeaders = [];
        base.csvRows = [];
      }
    }

    return base;
  }
}
