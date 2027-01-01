import { createHash, randomUUID } from 'node:crypto';
import { appendFile, lstat, mkdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { GitDiffResult, GitFileChange, GitReview } from '@forge/protocol';
import { normalizeRelPath, resolveInside } from '../fs/pathGuard.ts';
import { parseNameStatus, parseNumstat, parseStatus, type ParsedStatusFile } from './parse.ts';
import { GitError, READ_ONLY_ARGS, SAFE_DIFF_ARGS, runGit } from './run.ts';

export interface WorktreeSnapshot {
  baseBranch: string;
  baseCommit: string;
  headCommit: string;
  headBranch: string | null;
  headTree: string;
  treeHash: string;
  contentDigest: string;
  cleanWorkingTree: boolean;
  changedFiles: string[];
}

interface VerifiedMerge {
  worktreePath: string;
  snapshot: WorktreeSnapshot;
  ownedPaths: readonly string[];
  assertCurrent: () => void;
}

export class StaleVerificationError extends GitError {
  constructor(reason: string) {
    super(409, reason + ' Re-verify before merging.');
  }
}

/** The task branch and its base changed the same lines. Only a person may decide which side wins. */
export class BaseConflictError extends GitError {
  readonly files: string[];
  constructor(base: string, files: string[]) {
    super(409, `Merging '${base}' into this task conflicts in ${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}. ` +
      `Nothing was changed. Run "git merge ${base}" in the task worktree, resolve the conflict, then verify again.`);
    this.files = files;
  }
}

export const WORKTREE_DIR = '.forge/worktrees';
const MAX_PATCH_BYTES = 250_000;

/** FORGE's own untracked files (briefs, worktrees). They are never part of a task's result. */
function isForgeMetadata(file: ParsedStatusFile): boolean {
  return file.untracked && file.path.startsWith('.forge/');
}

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
      // Staging an unmerged file marks it resolved, conflict markers included.
      const unresolved = parsed.files.filter((f) => f.conflicted).map((f) => f.path);
      if (unresolved.length) {
        throw new GitError(409, `Unresolved merge conflict in ${unresolved.slice(0, 5).join(', ')}. Resolve it in the task worktree, then verify again.`);
      }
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

  /**
   * Brings the current base into a task branch, so the checks run on exactly the
   * tree a merge will publish. A conflict is undone and reported, never resolved.
   * Returns the base commit the branch now contains.
   */
  async integrateBase(worktreePath: string, branchName: string, baseBranch: string): Promise<string> {
    const branch = safeBranchName(branchName);
    const base = safeBranchName(baseBranch);
    return this.queue(worktreePath, async () => {
      const baseCommit = (await runGit(worktreePath, ['rev-parse', '--verify', `refs/heads/${base}^{commit}`])).stdout.trim();
      const contained = await runGit(worktreePath, ['merge-base', '--is-ancestor', baseCommit, 'HEAD'], { allowFailure: true });
      if (contained.code === 0) return baseCommit;
      if (contained.code !== 1) throw new GitError(409, contained.stderr.trim() || `Cannot compare this task with '${base}'.`);
      const current = await runGit(worktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFailure: true });
      if (current.stdout.trim() !== branch) {
        throw new GitError(409, `The task worktree is not on its branch '${branch}'. Switch back to it, then verify again.`);
      }
      // A person may be halfway through resolving a merge here: never abort their work.
      await this.checkMergeState(worktreePath);
      const merge = await runGit(worktreePath, [
        '-c', 'user.name=FORGE',
        '-c', 'user.email=forge@local',
        '-c', 'rerere.enabled=false',
        '-c', 'merge.autoStash=false',
        'merge', '--ff', '--no-edit', '-m', `merge(forge): bring ${base} into ${branch}`, baseCommit,
      ], { allowFailure: true });
      if (merge.code === 0) return baseCommit;
      const unmerged = await runGit(worktreePath, ['diff', ...SAFE_DIFF_ARGS, '--name-only', '--diff-filter=U', '-z'], { allowFailure: true });
      const files = unmerged.stdout.split('\0').filter(Boolean);
      await runGit(worktreePath, ['merge', '--abort'], { allowFailure: true });
      if (files.length) throw new BaseConflictError(base, files);
      throw new GitError(409, merge.stderr.trim() || `Could not merge '${base}' into this task.`);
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

  // commit-tree bypasses the porcelain merge command's in-progress checks.
  private async checkMergeState(rootPath: string): Promise<void> {
    const dir = (await runGit(rootPath, ['rev-parse', '--absolute-git-dir'])).stdout.trim();
    for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
      const pending = await lstat(path.join(dir, marker)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (pending) throw new GitError(409, `Finish the pending Git operation (${marker}) before merging.`);
    }
  }

  /** Two-tree checkout that never forces. An editor refreshing its Git view holds the index lock for a moment. */
  private async updateCheckout(rootPath: string, args: string[]): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      const res = await runGit(rootPath, ['--no-replace-objects', 'read-tree', ...args], { allowFailure: true });
      if (res.code === 0) return;
      if (attempt >= 20 || !/index\.lock/.test(res.stderr)) throw new GitError(409, res.stderr.trim() || 'git read-tree failed');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private async checkCheckout(cwd: string, branch: string, oid: string): Promise<void> {
    const status = await runGit(cwd, [
      '--no-replace-objects', 'status', '--branch', '--porcelain=v2', '-z', '--untracked-files=all',
    ]);
    const parsed = parseStatus(status.stdout);
    if (parsed.branch !== branch || !status.stdout.split('\0').includes(`# branch.oid ${oid}`)) {
      throw new StaleVerificationError(`Branch '${branch}' changed during finalisation.`);
    }
    if (parsed.files.some((f) => !f.path.startsWith('.forge/'))) {
      throw new StaleVerificationError(`Worktree content changed during finalisation on '${branch}'.`);
    }
  }

  /**
   * Verification runs on the task checkout alone, so a divergent three-way
   * result was never tested. Only publish a two-parent commit whose tree is
   * exactly the verified commit's tree. Never stage files during finalisation.
   */
  private async mergeVerified(
    rootPath: string, branch: string, base: string, message: string, guard: VerifiedMerge,
  ) {
    const { snapshot, worktreePath, assertCurrent } = guard;
    const { baseCommit, headCommit, headTree } = snapshot;
    const git = (args: string[]) => runGit(rootPath, ['--no-replace-objects', ...args]);
    if (branch === base || headCommit === baseCommit || !snapshot.cleanWorkingTree ||
        snapshot.headBranch !== branch || snapshot.baseBranch !== base) {
      throw new StaleVerificationError('Expected a clean verified task branch ahead of its base.');
    }
    const ancestor = await runGit(rootPath, [
      '--no-replace-objects', 'merge-base', '--is-ancestor', baseCommit, headCommit,
    ], { allowFailure: true });
    if (ancestor.code !== 0) {
      throw new StaleVerificationError('The verified task does not contain the current base. Integrate the base first.');
    }
    // Compare immutable endpoints. Include both sides of renames and reject
    // reserved metadata which is deliberately omitted from review.
    const paths = await git(['diff', ...SAFE_DIFF_ARGS, '--no-renames', '--name-only', '-z', baseCommit, headCommit]);
    const outside = paths.stdout.split('\0').find(p => p &&
      (p.startsWith('.forge/') || !pathMatchesScope(p, guard.ownedPaths)));
    if (outside) throw new StaleVerificationError(`Verified commit changes a path outside task scope: ${outside}.`);

    const candidate = await git([
      '-c', 'user.name=FORGE', '-c', 'user.email=forge@local',
      'commit-tree', headTree, '-p', baseCommit, '-p', headCommit,
      '-m', message.replace(/[\r\n]+/g, ' ').slice(0, 200),
    ]);
    const commitHash = candidate.stdout.trim();
    const checkout = ['-m', '-u', baseCommit, commitHash];
    // read-tree trusts cached file times. Refresh them so a file that was only
    // touched does not count as an edit.
    await runGit(rootPath, ['update-index', '-q', '--refresh'], { allowFailure: true });
    await this.updateCheckout(rootPath, ['--dry-run', ...checkout]);
    const [current, tree] = await Promise.all([
      this.computeWorktreeSnapshot(worktreePath, base),
      git(['rev-parse', '--verify', `${headCommit}^{tree}`]),
    ]);
    if (current.baseCommit !== baseCommit) {
      throw new StaleVerificationError('Base branch moved or the main checkout changed during finalisation.');
    }
    if (!current.cleanWorkingTree || current.contentDigest !== snapshot.contentDigest ||
        current.headCommit !== headCommit || current.headBranch !== branch || tree.stdout.trim() !== headTree) {
      throw new StaleVerificationError('Worktree content or task branch changed during finalisation.');
    }
    await Promise.all([
      this.checkCheckout(worktreePath, branch, headCommit),
      this.checkCheckout(rootPath, base, baseCommit),
      this.checkMergeState(rootPath),
    ]);
    assertCurrent();
    // Git locks and checks BOTH refs in one transaction. A late edit cannot
    // enter the candidate, and a moved task or base ref aborts publication.
    const publish = await runGit(rootPath, ['update-ref', '--no-deref', '-m', 'FORGE verified merge', '--stdin'], {
      input: `verify refs/heads/${branch} ${headCommit}\nupdate refs/heads/${base} ${commitHash} ${baseCommit}\n`,
      allowFailure: true,
    });
    if (publish.code !== 0) {
      throw new StaleVerificationError(`Could not lock or verify task and base branches: ${publish.stderr.trim()}`);
    }

    // Ref publication, checkout and SQLite cannot form a single transaction.
    // Use a non-forcing two-tree checkout. Never reset over concurrent edits.
    try {
      const actual = await git(['rev-parse', 'HEAD', 'HEAD^{tree}', 'HEAD^1', 'HEAD^2', `refs/heads/${branch}`]);
      const expected = [commitHash, headTree, baseCommit, headCommit, headCommit];
      if (actual.stdout.trim() !== expected.join('\n') ||
          (await git(['symbolic-ref', 'HEAD'])).stdout.trim() !== `refs/heads/${base}`) {
        throw new Error('Branch or published merge identity changed.');
      }
      await this.updateCheckout(rootPath, checkout);
      await Promise.all([
        this.checkCheckout(rootPath, base, commitHash),
        this.checkCheckout(worktreePath, branch, headCommit),
      ]);
      assertCurrent();
    } catch (error) {
      throw new StaleVerificationError(
        `Published ${commitHash} on ${base}, but finalisation failed. Inspect Git status before recovery. ${String(error)}`,
      );
    }
    return { merged: true, commitHash, conflicts: [], error: null };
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
    verified?: VerifiedMerge,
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
      if (verified) return this.mergeVerified(rootPath, safeBranch, safeBase, commitMessage, verified);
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
    const git = (args: string[]) => runGit(worktreePath, ['--no-replace-objects', ...READ_ONLY_ARGS, ...args]);
    // Failed reads must not collapse into a clean snapshot. Read the checked
    // out branch and its full OID together, then resolve the tree by that OID.
    const [baseRes, statusRes, diffRes, cachedDiffRes, tracked] = await Promise.all([
      git(['rev-parse', '--verify', `refs/heads/${safeBase}`]),
      git(['status', '--branch', '--porcelain=v2', '-z', '--untracked-files=all', '--', '.']),
      git(['diff', ...SAFE_DIFF_ARGS, '--binary', 'HEAD']),
      git(['diff', ...SAFE_DIFF_ARGS, '--binary', '--cached']),
      git(['ls-files', '-v', '-z']),
    ]);
    // Git status can deliberately hide edits to assume-unchanged and
    // skip-worktree entries. Such a checkout cannot prove tree equality.
    if (tracked.stdout.split('\0').some(entry => /^[a-zS] /.test(entry))) {
      throw new GitError(409, 'Cannot verify hidden index entries (assume-unchanged or skip-worktree).');
    }
    const baseCommit = baseRes.stdout.trim();
    const status = parseStatus(statusRes.stdout);
    const headBranch = status.branch;
    const headCommit = statusRes.stdout.split('\0').find(line => line.startsWith('# branch.oid '))?.slice(13);
    if (!headCommit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(headCommit)) {
      throw new GitError(409, 'Cannot bind verification to a committed worktree HEAD.');
    }
    const headTree = (await git(['rev-parse', '--verify', `${headCommit}^{tree}`])).stdout.trim();
    const statusFiles = status.files
      .map((f) => ({ ...f, normPath: normalizeRelPath(f.path) }))
      .filter((f) => f.normPath && !f.normPath.startsWith('.forge/'))
      .sort((a, b) => a.normPath.localeCompare(b.normPath));

    const treeHasher = createHash('sha256');
    treeHasher.update(`headTree:${headTree}\n`);
    treeHasher.update(`status-count:${statusFiles.length}\n`);
    for (const f of statusFiles) {
      treeHasher.update(`${f.status}:${f.untracked ? 'u' : 't'}:${f.from ?? ''}:${f.normPath}\n`);
    }
    treeHasher.update('---cached-diff---\n');
    treeHasher.update(cachedDiffRes.stdout);
    treeHasher.update('---worktree-diff---\n');
    treeHasher.update(diffRes.stdout);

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
      .update(`branch:${headBranch ?? '(detached)'}\nhead:${headCommit}\ntree:${treeHash}\n`)
      .digest('hex');

    // Do not silently substitute an empty scope on a failed diff, or resolve
    // mutable refs again after capturing the evidence.
    const committed = await git(['diff', ...SAFE_DIFF_ARGS, '--name-status', '-z', `${baseCommit}...${headCommit}`]);
    const changedFiles = [...new Set([
      ...parseNameStatus(committed.stdout).map(f => normalizeRelPath(f.path)),
      ...statusFiles.map(f => f.normPath),
    ].filter(p => !p.startsWith('.forge/')))].sort();

    return {
      baseBranch: safeBase,
      baseCommit,
      headCommit,
      headBranch,
      headTree,
      treeHash,
      contentDigest,
      cleanWorkingTree: status.files.every(isForgeMetadata),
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
