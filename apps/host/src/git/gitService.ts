import { createHash, randomUUID } from 'node:crypto';
import { appendFile, lstat, mkdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { GitDiffResult, GitFileChange, GitReview } from '@forge/protocol';
import { normalizeRelPath, resolveInside } from '../fs/pathGuard.ts';
import { parseNameStatus, parseNumstat, parseStatus } from './parse.ts';
import { GitError, READ_ONLY_ARGS, SAFE_DIFF_ARGS, runGit } from './run.ts';

export interface WorktreeSnapshot {
  baseBranch: string;
  baseCommit: string;
  headCommit: string;
  treeHash: string;
  contentDigest: string;
  cleanWorkingTree: boolean;
  changedFiles: string[];
}

export const WORKTREE_DIR = '.forge/worktrees';
const MAX_PATCH_BYTES = 250_000;

function safeWorktreeName(name: string): string {
  const clean = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  if (!clean) throw new GitError(400, 'Invalid worktree name');
  return clean;
}

/**
 * What a task branch is compared against. Once merged, `baseBranch` already contains the
 * branch and the diff would be empty, so compare with the base as it was before the merge.
 */
function reviewBase(baseBranch: string, mergedCommit: string | null): string {
  return mergedCommit && /^[0-9a-f]{7,64}$/i.test(mergedCommit) ? `${mergedCommit}^1` : baseBranch;
}

export function safeBranchName(name: string): string {
  // Mirror `git check-ref-format --branch` closely enough that a name can
  // never be parsed as an option, a revision range, or a reflog selector.
  const invalid =
    name.length === 0 ||
    name.length > 100 ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name) ||
    name.includes('..') ||
    name.includes('//') ||
    name.includes('@{') ||
    name.endsWith('/') ||
    name.endsWith('.') ||
    name.endsWith('.lock') ||
    name.split('/').some((seg) => !seg || seg.startsWith('.') || seg.endsWith('.lock'));
  if (invalid) throw new GitError(400, `Invalid branch name: ${name}`);
  return name;
}

function globSegmentToRegExp(segment: string): RegExp {
  const escaped = segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`);
}

/** Segment-wise glob match: `*` stays in one segment, `**` spans segments. */
function globMatches(filePath: string, pattern: string): boolean {
  const fileSegs = filePath.split('/');
  const patSegs = pattern.split('/');
  const match = (fi: number, pi: number): boolean => {
    if (pi === patSegs.length) return fi === fileSegs.length;
    const seg = patSegs[pi]!;
    if (seg === '**') {
      return match(fi, pi + 1) || (fi < fileSegs.length && match(fi + 1, pi));
    }
    if (fi >= fileSegs.length) return false;
    return globSegmentToRegExp(seg).test(fileSegs[fi]!) && match(fi + 1, pi + 1);
  };
  return match(0, 0);
}

export function pathMatchesScope(filePath: string, ownedPaths: readonly string[]): boolean {
  if (!ownedPaths.length) return true;
  const norm = normalizeRelPath(filePath);
  return ownedPaths.some((raw) => {
    const scope = normalizeRelPath(raw);
    if (!scope || scope === '.' || scope === '*') return true;
    if (scope.includes('*') || scope.includes('?')) return globMatches(norm, scope);
    return norm === scope || norm.startsWith(scope + '/');
  });
}

export function pathsOverlap(a: string, b: string): boolean {
  const literalPrefix = (v: string) => {
    const segs = normalizeRelPath(v).split('/');
    const keep: string[] = [];
    for (const seg of segs) {
      if (seg.includes('*') || seg.includes('?')) break;
      keep.push(seg);
    }
    return keep.join('/');
  };
  const na = literalPrefix(a);
  const nb = literalPrefix(b);
  if (!na || !nb) return true; // a leading glob can reach anywhere: assume overlap
  if (na === '.' || nb === '.') return true;
  return na === nb || na.startsWith(nb + '/') || nb.startsWith(na + '/');
}

export class GitService {
  private readonly queues = new Map<string, Promise<unknown>>();

  private queue<T>(key: string, work: () => Promise<T>): Promise<T> {
    const norm = process.platform === 'win32' ? key.toLowerCase() : key;
    const prev = this.queues.get(norm) ?? Promise.resolve();
    const next = prev.then(work, work);
    this.queues.set(norm, next.catch(() => {}));
    return next;
  }

  async inspectRepo(rootPath: string): Promise<{ isRepo: boolean; branch: string; head: string | null }> {
    const res = await runGit(rootPath, [...READ_ONLY_ARGS, 'rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
    if (res.code !== 0) return { isRepo: false, branch: 'main', head: null };
    const headRes = await runGit(rootPath, [...READ_ONLY_ARGS, 'rev-parse', '--short', 'HEAD'], { allowFailure: true });
    const branch = res.stdout.trim() || 'main';
    return { isRepo: true, branch: branch === 'HEAD' ? 'main' : branch, head: headRes.code === 0 ? headRes.stdout.trim() : null };
  }

  async ensureForgeExcluded(rootPath: string): Promise<void> {
    const res = await runGit(rootPath, ['rev-parse', '--git-common-dir'], { allowFailure: true });
    if (res.code !== 0) return;
    const commonDir = path.resolve(rootPath, res.stdout.trim());
    const excludeFile = path.join(commonDir, 'info', 'exclude');
    await mkdir(path.dirname(excludeFile), { recursive: true });
    const current = await readFile(excludeFile, 'utf8').catch(() => '');
    if (!current.split(/\r?\n/).some((line) => line.trim() === '.forge/' || line.trim() === '.forge')) {
      const prefix = current && !current.endsWith('\n') ? '\n' : '';
      await appendFile(excludeFile, `${prefix}.forge/\n`, 'utf8');
    }
  }

  async createWorktree(
    rootPath: string,
    worktreeName: string,
    branchName: string,
    baseBranch: string,
  ): Promise<{ worktreeName: string; worktreePath: string; branchName: string }> {
    const safeName = safeWorktreeName(worktreeName);
    const safeBranch = safeBranchName(branchName);
    const safeBase = safeBranchName(baseBranch);
    return this.queue(rootPath, async () => {
      await this.ensureForgeExcluded(rootPath);
      const wtPath = await resolveInside(rootPath, `${WORKTREE_DIR}/${safeName}`);
      const existing = await stat(wtPath).catch(() => null);
      if (existing) {
        // A pre-existing directory is only reusable if it really is the
        // worktree for this branch — otherwise isolation is a fiction.
        const [top, branch] = await Promise.all([
          runGit(wtPath, [...READ_ONLY_ARGS, 'rev-parse', '--show-toplevel'], { allowFailure: true }),
          runGit(wtPath, [...READ_ONLY_ARGS, 'rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true }),
        ]);
        const samePath =
          top.code === 0 &&
          (await realpath(top.stdout.trim()).catch(() => '')) === (await realpath(wtPath).catch(() => ''));
        if (!existing.isDirectory() || !samePath || branch.stdout.trim() !== safeBranch) {
          throw new GitError(409, `Worktree path already exists and is not branch '${safeBranch}': ${safeName}`);
        }
        return { worktreeName: safeName, worktreePath: wtPath, branchName: safeBranch };
      }
      await mkdir(path.dirname(wtPath), { recursive: true });
      const branchCheck = await runGit(rootPath, ['show-ref', '--verify', '--quiet', `refs/heads/${safeBranch}`], { allowFailure: true });
      if (branchCheck.code === 0) {
        await runGit(rootPath, ['worktree', 'add', wtPath, safeBranch]);
      } else {
        await runGit(rootPath, ['worktree', 'add', '-b', safeBranch, wtPath, safeBase]);
      }
      return { worktreeName: safeName, worktreePath: wtPath, branchName: safeBranch };
    });
  }

  /**
   * Runs `fn` against a clean, throwaway checkout of one commit, then removes it.
   * It lives inside `.forge/` so tools that look upward for node_modules find the
   * same ones a task worktree does.
   */
  async withBaselineCheckout<T>(rootPath: string, commit: string, fn: (checkoutPath: string) => Promise<T>): Promise<T> {
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new GitError(400, 'A full commit hash is required.');
    const checkoutPath = await this.queue(rootPath, async () => {
      await this.ensureForgeExcluded(rootPath);
      const target = await resolveInside(rootPath, `.forge/baseline/${commit.slice(0, 12)}-${randomUUID().slice(0, 8)}`);
      await mkdir(path.dirname(target), { recursive: true });
      await runGit(rootPath, ['worktree', 'add', '--detach', target, commit]);
      return target;
    });
    try {
      return await fn(checkoutPath);
    } finally {
      await this.queue(rootPath, async () => {
        // The checkout is ours alone and holds only build output, so force is safe here.
        await runGit(rootPath, ['worktree', 'remove', '--force', checkoutPath], { allowFailure: true });
        await runGit(rootPath, ['worktree', 'prune'], { allowFailure: true });
      });
    }
  }

  async commitAllInWorktree(worktreePath: string, message: string): Promise<{ committed: boolean; hash: string | null }> {
    return this.queue(worktreePath, async () => {
      const st = await runGit(worktreePath, [...READ_ONLY_ARGS, 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--', '.']);
      const parsed = parseStatus(st.stdout);
      if (!parsed.files.length) return { committed: false, hash: null };
      const filesToStage = parsed.files
        .map((f) => normalizeRelPath(f.path))
        .filter((p) => p && !p.startsWith('.forge/'));
      if (!filesToStage.length) return { committed: false, hash: null };
      await runGit(worktreePath, ['add', '-A', '--', ...filesToStage]);
      const staged = await runGit(worktreePath, ['diff', ...SAFE_DIFF_ARGS, '--cached', '--name-only'], { allowFailure: true });
      if (!staged.stdout.trim()) return { committed: false, hash: null };
      await runGit(worktreePath, [
        '-c', 'user.name=FORGE Agent',
        '-c', 'user.email=agent@forge.local',
        'commit', '-m', message.slice(0, 200),
      ]);
      const head = await runGit(worktreePath, ['rev-parse', '--short', 'HEAD']);
      return { committed: true, hash: head.stdout.trim() };
    });
  }

  /** Lists all changed files in a worktree (committed vs base + uncommitted + untracked). */
  async changedFiles(worktreePath: string, baseBranch: string): Promise<string[]> {
    baseBranch = safeBranchName(baseBranch);
    const [committed, working] = await Promise.all([
      runGit(worktreePath, [...READ_ONLY_ARGS, 'diff', ...SAFE_DIFF_ARGS, '--name-status', '-z', `${baseBranch}...HEAD`], { allowFailure: true }),
      runGit(worktreePath, [...READ_ONLY_ARGS, 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--', '.'], { allowFailure: true }),
    ]);
    const set = new Set<string>();
    if (committed.code === 0) {
      for (const f of parseNameStatus(committed.stdout)) {
        if (!f.path.startsWith('.forge/')) set.add(normalizeRelPath(f.path));
      }
    }
    if (working.code === 0) {
      for (const f of parseStatus(working.stdout).files) {
        if (!f.path.startsWith('.forge/')) set.add(normalizeRelPath(f.path));
      }
    }
    return [...set].sort();
  }

  /** Returns changed files in the main workspace working tree. */
  async workspaceDirtyFiles(rootPath: string): Promise<string[]> {
    const res = await runGit(rootPath, [...READ_ONLY_ARGS, 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--', '.'], { allowFailure: true });
    if (res.code !== 0) return [];
    return parseStatus(res.stdout).files
      .map((f) => normalizeRelPath(f.path))
      .filter((p) => !p.startsWith('.forge/'))
      .sort();
  }

  async reviewWorktree(
    rootPath: string,
    worktreeName: string,
    baseBranch: string,
    ownedPaths: readonly string[] = [],
    mergedCommit: string | null = null,
  ): Promise<GitReview> {
    baseBranch = safeBranchName(baseBranch);
    const base = reviewBase(baseBranch, mergedCommit);
    const safeName = safeWorktreeName(worktreeName);
    const wtPath = await resolveInside(rootPath, `${WORKTREE_DIR}/${safeName}`);
    const [branchRes, statusRes, logRes, diffNamesRes, diffStatRes, workingStatRes] = await Promise.all([
      runGit(wtPath, [...READ_ONLY_ARGS, 'rev-parse', '--abbrev-ref', 'HEAD']),
      runGit(wtPath, [...READ_ONLY_ARGS, 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--', '.']),
      runGit(wtPath, [...READ_ONLY_ARGS, 'log', '--format=%h%x00%s%x00%an%x00%aI', `${base}..HEAD`], { allowFailure: true }),
      runGit(wtPath, [...READ_ONLY_ARGS, 'diff', ...SAFE_DIFF_ARGS, '--name-status', '-z', `${base}...HEAD`], { allowFailure: true }),
      runGit(wtPath, [...READ_ONLY_ARGS, 'diff', ...SAFE_DIFF_ARGS, '--numstat', `${base}...HEAD`], { allowFailure: true }),
      runGit(wtPath, [...READ_ONLY_ARGS, 'diff', ...SAFE_DIFF_ARGS, '--numstat', 'HEAD'], { allowFailure: true }),
    ]);

    const branchName = branchRes.stdout.trim();
    const status = parseStatus(statusRes.stdout);
    const committedStats = parseNumstat(diffStatRes.stdout);
    const workingStats = parseNumstat(workingStatRes.stdout);

    const fileMap = new Map<string, GitFileChange>();
    if (diffNamesRes.code === 0) {
      for (const f of parseNameStatus(diffNamesRes.stdout)) {
        const p = normalizeRelPath(f.path);
        if (p.startsWith('.forge/')) continue;
        const st = committedStats.get(f.path) ?? { insertions: 0, deletions: 0 };
        fileMap.set(p, {
          path: p,
          from: f.from,
          status: f.status,
          untracked: false,
          conflicted: false,
          insertions: st.insertions,
          deletions: st.deletions,
          outsideScope: !pathMatchesScope(p, ownedPaths),
        });
      }
    }
    for (const f of status.files) {
      const p = normalizeRelPath(f.path);
      if (p.startsWith('.forge/')) continue;
      const st = workingStats.get(f.path) ?? { insertions: 0, deletions: 0 };
      const existing = fileMap.get(p);
      fileMap.set(p, {
        path: p,
        from: f.from ?? existing?.from ?? null,
        status: existing?.status ?? f.status,
        untracked: f.untracked,
        conflicted: f.conflicted,
        insertions: (existing?.insertions ?? 0) + st.insertions,
        deletions: (existing?.deletions ?? 0) + st.deletions,
        outsideScope: !pathMatchesScope(p, ownedPaths),
      });
    }

    const commits = logRes.code === 0
      ? logRes.stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [hash = '', subject = '', author = '', date = ''] = line.split('\0');
            return { hash, subject, author, date };
          })
      : [];

    const files = [...fileMap.values()].sort((a, b) => a.path.localeCompare(b.path));
    return {
      worktreeName: safeName,
      branchName,
      baseBranch,
      aheadCount: commits.length,
      files,
      commits,
      totalInsertions: files.reduce((s, f) => s + f.insertions, 0),
      totalDeletions: files.reduce((s, f) => s + f.deletions, 0),
      cleanWorkingTree: status.files.filter((f) => !f.path.startsWith('.forge/')).length === 0,
    };
  }

  async diffWorktreeFile(
    rootPath: string,
    worktreeName: string,
    baseBranch: string,
    filePath: string,
    mergedCommit: string | null = null,
  ): Promise<GitDiffResult> {
    const base = reviewBase(safeBranchName(baseBranch), mergedCommit);
    const safeName = safeWorktreeName(worktreeName);
    const wtPath = await resolveInside(rootPath, `${WORKTREE_DIR}/${safeName}`);
    const rel = normalizeRelPath(filePath);
    await resolveInside(wtPath, rel);

    const working = await runGit(wtPath, [...READ_ONLY_ARGS, 'diff', ...SAFE_DIFF_ARGS, 'HEAD', '--', rel], { allowFailure: true });
    let patch = working.code === 0 ? working.stdout : '';
    let mode: 'worktree' | 'branch' = 'worktree';

    if (!patch.trim()) {
      const branch = await runGit(wtPath, [...READ_ONLY_ARGS, 'diff', ...SAFE_DIFF_ARGS, `${base}...HEAD`, '--', rel], { allowFailure: true });
      if (branch.code === 0 && branch.stdout.trim()) {
        patch = branch.stdout;
        mode = 'branch';
      } else {
        // Check if untracked file
        const full = await resolveInside(wtPath, rel);
        const content = await readFile(full, 'utf8').catch(() => null);
        if (content !== null) {
          const lines = content.split(/\r?\n/).slice(0, 400);
          patch = `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
        }
      }
    }

    const truncated = patch.length > MAX_PATCH_BYTES;
    return {
      path: rel,
      mode,
      patch: truncated ? patch.slice(0, MAX_PATCH_BYTES) + '\n... [diff truncated]' : patch,
      truncated,
    };
  }

  async fullPatch(worktreePath: string, baseBranch: string): Promise<string> {
    const safeBase = safeBranchName(baseBranch);
    const [committed, working, statusRes] = await Promise.all([
      runGit(worktreePath, [...READ_ONLY_ARGS, 'diff', ...SAFE_DIFF_ARGS, `${safeBase}...HEAD`], { allowFailure: true }),
      runGit(worktreePath, [...READ_ONLY_ARGS, 'diff', ...SAFE_DIFF_ARGS, 'HEAD'], { allowFailure: true }),
      runGit(worktreePath, [...READ_ONLY_ARGS, 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--', '.'], { allowFailure: true }),
    ]);
    const parts = [committed.stdout, working.stdout];
    // Untracked files never appear in `git diff`; without this the secret
    // scan can be bypassed by simply not staging the file.
    if (statusRes.code === 0) {
      for (const f of parseStatus(statusRes.stdout).files) {
        if (!f.untracked) continue;
        const rel = normalizeRelPath(f.path);
        if (!rel || rel.startsWith('.forge/')) continue;
        const full = await resolveInside(worktreePath, rel).catch(() => null);
        if (!full) continue;
        const info = await stat(full).catch(() => null);
        if (!info?.isFile()) continue;
        const buf = await readFile(full).catch(() => null);
        if (!buf) continue;
        const text = buf.subarray(0, 1_000_000).toString('latin1');
        parts.push(`--- /dev/null\n+++ b/${rel}\n${text.split(/\r?\n/).map((l) => `+${l}`).join('\n')}`);
      }
    }
    return parts.join('\n');
  }

  /**
   * Explicitly merges a worktree branch into `baseBranch` using --no-ff.
   * Never pushes, never forces, and aborts cleanly if merge conflicts occur.
   */
  async mergeBranch(
    rootPath: string,
    branchName: string,
    baseBranch: string,
    commitMessage: string,
  ): Promise<{ merged: boolean; commitHash: string | null; conflicts: string[]; error: string | null }> {
    const safeBranch = safeBranchName(branchName);
    const safeBase = safeBranchName(baseBranch);
    return this.queue(rootPath, async () => {
      const dirty = await this.workspaceDirtyFiles(rootPath);
      if (dirty.length > 0) {
        return {
          merged: false,
          commitHash: null,
          conflicts: dirty.slice(0, 10),
          error: `Main workspace has uncommitted changes (${dirty.slice(0, 3).join(', ')}). Commit or stash them before merging.`,
        };
      }
      if (safeBranch === safeBase) {
        return { merged: false, commitHash: null, conflicts: [], error: 'Branch and base branch are the same.' };
      }
      const branchExists = await runGit(rootPath, ['show-ref', '--verify', '--quiet', `refs/heads/${safeBranch}`], { allowFailure: true });
      if (branchExists.code !== 0) {
        return { merged: false, commitHash: null, conflicts: [], error: `Branch '${safeBranch}' does not exist.` };
      }
      const ahead = await runGit(rootPath, ['rev-list', '--count', `${safeBase}..${safeBranch}`], { allowFailure: true });
      if (ahead.code !== 0 || Number(ahead.stdout.trim()) === 0) {
        return { merged: false, commitHash: null, conflicts: [], error: `Branch '${safeBranch}' has no commits ahead of '${safeBase}'; nothing to merge.` };
      }
      const cur = await runGit(rootPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
      if (cur.stdout.trim() !== safeBase) {
        return {
          merged: false,
          commitHash: null,
          conflicts: [],
          error: `Main workspace is on '${cur.stdout.trim()}', expected '${safeBase}'.`,
        };
      }
      const merge = await runGit(
        rootPath,
        [
          '-c', 'user.name=FORGE',
          '-c', 'user.email=forge@local',
          'merge', '--no-ff', '--no-edit', '-m', commitMessage.replace(/[\r\n]+/g, ' ').slice(0, 200), safeBranch,
        ],
        { allowFailure: true },
      );
      if (merge.code !== 0) {
        const conflictRes = await runGit(rootPath, ['diff', ...SAFE_DIFF_ARGS, '--name-only', '--diff-filter=U'], { allowFailure: true });
        const conflicts = conflictRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        await runGit(rootPath, ['merge', '--abort'], { allowFailure: true });
        return {
          merged: false,
          commitHash: null,
          conflicts,
          error: conflicts.length
            ? `Merge conflict in ${conflicts.join(', ')}. Merge was cleanly aborted.`
            : merge.stderr.trim() || 'Merge failed and was cleanly aborted.',
        };
      }
      const head = await runGit(rootPath, ['rev-parse', '--short', 'HEAD']);
      return { merged: true, commitHash: head.stdout.trim(), conflicts: [], error: null };
    });
  }

  /**
   * Computes a deterministic, read-only snapshot of a worktree WITHOUT mutating
   * the index or working tree. Captures baseCommit, headCommit, treeHash (HEAD
   * tree + staged/unstaged diff + untracked file hashes), and contentDigest.
   */
  async computeWorktreeSnapshot(worktreePath: string, baseBranch: string): Promise<WorktreeSnapshot> {
    const safeBase = safeBranchName(baseBranch);
    const [baseRes, headRes, headTreeRes, statusRes, diffRes, cachedDiffRes] = await Promise.all([
      runGit(worktreePath, [...READ_ONLY_ARGS, 'rev-parse', `refs/heads/${safeBase}`], { allowFailure: true }),
      runGit(worktreePath, [...READ_ONLY_ARGS, 'rev-parse', 'HEAD'], { allowFailure: true }),
      runGit(worktreePath, [...READ_ONLY_ARGS, 'rev-parse', 'HEAD^{tree}'], { allowFailure: true }),
      runGit(worktreePath, [...READ_ONLY_ARGS, 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--', '.'], { allowFailure: true }),
      runGit(worktreePath, [...READ_ONLY_ARGS, 'diff', ...SAFE_DIFF_ARGS, '--binary', 'HEAD'], { allowFailure: true }),
      runGit(worktreePath, [...READ_ONLY_ARGS, 'diff', ...SAFE_DIFF_ARGS, '--binary', '--cached'], { allowFailure: true }),
    ]);

    let baseCommit = baseRes.code === 0 ? baseRes.stdout.trim() : '';
    if (!baseCommit) {
      const fallbackBase = await runGit(worktreePath, [...READ_ONLY_ARGS, 'rev-parse', safeBase], { allowFailure: true });
      baseCommit = fallbackBase.code === 0 ? fallbackBase.stdout.trim() : 'unknown';
    }
    const headCommit = headRes.code === 0 ? headRes.stdout.trim() : 'unknown';
    const headTree = headTreeRes.code === 0 ? headTreeRes.stdout.trim() : 'unknown';

    const statusFiles = statusRes.code === 0
      ? parseStatus(statusRes.stdout).files
          .map((f) => ({ ...f, normPath: normalizeRelPath(f.path) }))
          .filter((f) => f.normPath && !f.normPath.startsWith('.forge/'))
          .sort((a, b) => a.normPath.localeCompare(b.normPath))
      : [];

    const treeHasher = createHash('sha256');
    treeHasher.update(`headTree:${headTree}\n`);
    treeHasher.update(`status-count:${statusFiles.length}\n`);
    for (const f of statusFiles) {
      treeHasher.update(`${f.status}:${f.untracked ? 'u' : 't'}:${f.from ?? ''}:${f.normPath}\n`);
    }
    treeHasher.update('---cached-diff---\n');
    treeHasher.update(cachedDiffRes.code === 0 ? cachedDiffRes.stdout : '');
    treeHasher.update('---worktree-diff---\n');
    treeHasher.update(diffRes.code === 0 ? diffRes.stdout : '');

    // Include deterministic hashes of every non-.forge untracked file without staging it
    for (const f of statusFiles) {
      if (!f.untracked) continue;
      treeHasher.update(`---untracked:${f.normPath}---\n`);
      const full = await resolveInside(worktreePath, f.normPath).catch(() => null);
      if (!full) {
        treeHasher.update('unreadable\n');
        continue;
      }
      const st = await lstat(full).catch(() => null);
      if (!st) {
        treeHasher.update('missing\n');
      } else if (st.isSymbolicLink()) {
        treeHasher.update(`symlink:${st.size}\n`);
      } else if (st.isFile()) {
        const buf = await readFile(full).catch(() => null);
        if (buf) {
          treeHasher.update(createHash('sha256').update(buf).digest('hex') + '\n');
        } else {
          treeHasher.update(`unreadable:${st.size}\n`);
        }
      } else {
        treeHasher.update('other\n');
      }
    }

    const treeHash = treeHasher.digest('hex');
    const contentDigest = createHash('sha256')
      .update(`head:${headCommit}\ntree:${treeHash}\n`)
      .digest('hex');

    const changedFiles = await this.changedFiles(worktreePath, safeBase);

    return {
      baseBranch: safeBase,
      baseCommit,
      headCommit,
      treeHash,
      contentDigest,
      cleanWorkingTree: statusFiles.length === 0,
      changedFiles,
    };
  }

  /**
   * Resolves a branch or commit ref to its full SHA, or null if it cannot be resolved.
   */
  async resolveCommit(rootPath: string, ref: string): Promise<string | null> {
    const safeRef = safeBranchName(ref);
    const res = await runGit(rootPath, [...READ_ONLY_ARGS, 'rev-parse', '--verify', `${safeRef}^{commit}`], { allowFailure: true });
    return res.code === 0 ? res.stdout.trim() : null;
  }

  async removeWorktree(rootPath: string, worktreeName: string): Promise<void> {
    const safeName = safeWorktreeName(worktreeName);
    return this.queue(rootPath, async () => {
      const wtPath = await resolveInside(rootPath, `${WORKTREE_DIR}/${safeName}`);
      const existing = await stat(wtPath).catch(() => null);
      if (!existing) {
        await runGit(rootPath, ['worktree', 'prune'], { allowFailure: true });
        return;
      }
      // No --force: a dirty worktree must refuse removal, and the caller
      // must hear about it instead of believing cleanup happened.
      await runGit(rootPath, ['worktree', 'remove', wtPath]);
      await runGit(rootPath, ['worktree', 'prune'], { allowFailure: true });
    });
  }
}
