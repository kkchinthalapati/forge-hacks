import { appendFile, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { GitDiffResult, GitFileChange, GitReview } from '@forge/protocol';
import { normalizeRelPath, resolveInside } from '../fs/pathGuard.ts';
import { parseNameStatus, parseNumstat, parseStatus } from './parse.ts';
import { GitError, READ_ONLY_ARGS, runGit } from './run.ts';

export const WORKTREE_DIR = '.forge/worktrees';
const MAX_PATCH_BYTES = 250_000;

function safeWorktreeName(name: string): string {
  const clean = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  if (!clean) throw new GitError(400, 'Invalid worktree name');
  return clean;
}

function safeBranchName(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(name) || name.includes('..') || name.endsWith('.lock')) {
    throw new GitError(400, `Invalid branch name: ${name}`);
  }
  return name;
}

export function pathMatchesScope(filePath: string, ownedPaths: readonly string[]): boolean {
  if (!ownedPaths.length) return true;
  const norm = normalizeRelPath(filePath);
  return ownedPaths.some((raw) => {
    const scope = normalizeRelPath(raw).replace(/\/\*\*$/, '').replace(/\/\*$/, '');
    if (!scope || scope === '.' || scope === '*') return true;
    return norm === scope || norm.startsWith(scope + '/');
  });
}

export function pathsOverlap(a: string, b: string): boolean {
  const na = normalizeRelPath(a).replace(/\/\*\*$/, '').replace(/\/\*$/, '');
  const nb = normalizeRelPath(b).replace(/\/\*\*$/, '').replace(/\/\*$/, '');
  if (!na || !nb) return false;
  if (na === '.' || na === '*' || nb === '.' || nb === '*') return true;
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
      if (existing?.isDirectory()) {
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
      const staged = await runGit(worktreePath, ['diff', '--cached', '--name-only'], { allowFailure: true });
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
    const [committed, working] = await Promise.all([
      runGit(worktreePath, [...READ_ONLY_ARGS, 'diff', '--name-status', '-z', `${baseBranch}...HEAD`], { allowFailure: true }),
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
  ): Promise<GitReview> {
    const safeName = safeWorktreeName(worktreeName);
    const wtPath = await resolveInside(rootPath, `${WORKTREE_DIR}/${safeName}`);
    const [branchRes, statusRes, logRes, diffNamesRes, diffStatRes, workingStatRes] = await Promise.all([
      runGit(wtPath, [...READ_ONLY_ARGS, 'rev-parse', '--abbrev-ref', 'HEAD']),
      runGit(wtPath, [...READ_ONLY_ARGS, 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--', '.']),
      runGit(wtPath, [...READ_ONLY_ARGS, 'log', '--format=%h%x00%s%x00%an%x00%aI', `${baseBranch}..HEAD`], { allowFailure: true }),
      runGit(wtPath, [...READ_ONLY_ARGS, 'diff', '--name-status', '-z', `${baseBranch}...HEAD`], { allowFailure: true }),
      runGit(wtPath, [...READ_ONLY_ARGS, 'diff', '--numstat', `${baseBranch}...HEAD`], { allowFailure: true }),
      runGit(wtPath, [...READ_ONLY_ARGS, 'diff', '--numstat', 'HEAD'], { allowFailure: true }),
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
  ): Promise<GitDiffResult> {
    const safeName = safeWorktreeName(worktreeName);
    const wtPath = await resolveInside(rootPath, `${WORKTREE_DIR}/${safeName}`);
    const rel = normalizeRelPath(filePath);
    await resolveInside(wtPath, rel);

    const working = await runGit(wtPath, [...READ_ONLY_ARGS, 'diff', 'HEAD', '--', rel], { allowFailure: true });
    let patch = working.code === 0 ? working.stdout : '';
    let mode: 'worktree' | 'branch' = 'worktree';

    if (!patch.trim()) {
      const branch = await runGit(wtPath, [...READ_ONLY_ARGS, 'diff', `${baseBranch}...HEAD`, '--', rel], { allowFailure: true });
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
    const [committed, working] = await Promise.all([
      runGit(worktreePath, [...READ_ONLY_ARGS, 'diff', `${baseBranch}...HEAD`], { allowFailure: true }),
      runGit(worktreePath, [...READ_ONLY_ARGS, 'diff', 'HEAD'], { allowFailure: true }),
    ]);
    return `${committed.stdout}\n${working.stdout}`;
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
          'merge', '--no-ff', '-m', commitMessage.slice(0, 200), safeBranch,
        ],
        { allowFailure: true },
      );
      if (merge.code !== 0) {
        const conflictRes = await runGit(rootPath, ['diff', '--name-only', '--diff-filter=U'], { allowFailure: true });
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

  async removeWorktree(rootPath: string, worktreeName: string): Promise<void> {
    const safeName = safeWorktreeName(worktreeName);
    return this.queue(rootPath, async () => {
      const wtPath = await resolveInside(rootPath, `${WORKTREE_DIR}/${safeName}`);
      await runGit(rootPath, ['worktree', 'remove', wtPath], { allowFailure: true });
    });
  }
}
