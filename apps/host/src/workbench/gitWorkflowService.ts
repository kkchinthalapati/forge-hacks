import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type {
  GhAvailability,
  GitAbortMergeRequest,
  GitBranchesResponse,
  GitBranchInfo,
  GitCommitRequest,
  GitCompareCommit,
  GitCompareResponse,
  GitConflictFileDTO,
  GitConflictsResponse,
  GitCreatePrRequest,
  GitFetchRequest,
  GitPrCheckDTO,
  GitPrCommentDTO,
  GitPrResponse,
  GitPrStatusDTO,
  GitPushRequest,
  GitStageRequest,
  GitWorkflowStatusResponse,
  GitWorktreeCleanupRequest,
  GitWorktreeCreateRequest,
  GitWorktreeInfo,
} from '../../../../packages/protocol/src/workbench.ts';
import { normalizeRelPath, parseRelative, resolveInside } from '../fs/pathGuard.ts';
import { safeBranchName, WORKTREE_DIR } from '../git/gitService.ts';
import { parseStatus } from '../git/parse.ts';
import { firstLine, GitError, READ_ONLY_ARGS, runGit } from '../git/run.ts';

function safeRemoteName(name: string): string {
  const clean = name.trim();
  if (!clean || clean.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(clean)) {
    throw new GitError(400, `Invalid remote name: ${name}`);
  }
  return clean;
}

function safeWorktreeName(name: string): string {
  const clean = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  if (!clean) throw new GitError(400, 'Invalid worktree name');
  return clean;
}

function runGh(cwd: string, args: string[], timeoutMs = 15_000): Promise<{ code: number; stdout: string; stderr: string; missing?: boolean }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('gh', args, {
        cwd,
        windowsHide: true,
        env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
      resolve({ code: missing ? 127 : -1, stdout: '', stderr: (err as Error).message, missing });
      return;
    }

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill();
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', (e) => {
      clearTimeout(timer);
      const missing = (e as NodeJS.ErrnoException).code === 'ENOENT';
      resolve({ code: missing ? 127 : -1, stdout: '', stderr: e.message, missing });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: killed ? 124 : (code ?? -1),
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: killed ? 'GitHub CLI command timed out' : Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

function parseAheadBehind(track: string): { ahead: number; behind: number } {
  let ahead = 0;
  let behind = 0;
  const am = /ahead\s+(\d+)/i.exec(track);
  const bm = /behind\s+(\d+)/i.exec(track);
  if (am) ahead = Number(am[1]);
  if (bm) behind = Number(bm[1]);
  return { ahead, behind };
}

function countConflictMarkers(content: string): number {
  const matches = content.match(/^<{7}(?:\s|$)/gm);
  return matches ? matches.length : 0;
}

export class GitWorkflowService {
  private ghCache: { at: number; value: GhAvailability } | null = null;
  private readonly ghCacheTtlMs: number;

  constructor(opts: { ghCacheTtlMs?: number } = {}) {
    this.ghCacheTtlMs = opts.ghCacheTtlMs ?? 15_000;
  }

  async checkGh(cwd: string, forceRefresh = false): Promise<GhAvailability> {
    if (!forceRefresh && this.ghCache && Date.now() - this.ghCache.at < this.ghCacheTtlMs) {
      return this.ghCache.value;
    }

    const verRes = await runGh(cwd, ['--version'], 5000);
    if (verRes.missing || verRes.code === 127) {
      const value: GhAvailability = {
        installed: false,
        authenticated: false,
        version: null,
        account: null,
        reason: 'GitHub CLI (gh) is not installed on this host.',
      };
      this.ghCache = { at: Date.now(), value };
      return value;
    }

    const versionLine = verRes.stdout.split(/\r?\n/)[0]?.trim() || null;
    const authRes = await runGh(cwd, ['auth', 'status'], 5000);
    const combined = `${authRes.stdout}\n${authRes.stderr}`;
    const authenticated = authRes.code === 0;
    const accountMatch = /account\s+([A-Za-z0-9-]+)|Logged in to [^\s]+ as ([A-Za-z0-9-]+)/i.exec(combined);
    const account = accountMatch ? (accountMatch[1] ?? accountMatch[2] ?? null) : null;

    const value: GhAvailability = {
      installed: true,
      authenticated,
      version: versionLine,
      account,
      reason: authenticated ? null : (firstLine(authRes.stderr || authRes.stdout) || 'GitHub CLI is not authenticated. Run `gh auth login`.'),
    };
    this.ghCache = { at: Date.now(), value };
    return value;
  }

  private async getGitDir(rootPath: string): Promise<string | null> {
    const res = await runGit(rootPath, [...READ_ONLY_ARGS, 'rev-parse', '--git-dir'], { allowFailure: true });
    if (res.code !== 0) return null;
    const dir = res.stdout.trim();
    return path.isAbsolute(dir) ? dir : path.resolve(rootPath, dir);
  }

  private async getMergeRebaseState(rootPath: string): Promise<{ merging: boolean; rebasing: boolean }> {
    const gitDir = await this.getGitDir(rootPath);
    if (!gitDir) return { merging: false, rebasing: false };
    const merging = existsSync(path.join(gitDir, 'MERGE_HEAD'));
    const rebasing =
      existsSync(path.join(gitDir, 'REBASE_HEAD')) ||
      existsSync(path.join(gitDir, 'rebase-merge')) ||
      existsSync(path.join(gitDir, 'rebase-apply'));
    return { merging, rebasing };
  }

  private async listRemotes(rootPath: string): Promise<string[]> {
    const res = await runGit(rootPath, [...READ_ONLY_ARGS, 'remote'], { allowFailure: true });
    if (res.code !== 0) return [];
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }

  private async ensureForgeExcluded(rootPath: string): Promise<void> {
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

  async listBranches(rootPath: string, baseRefOverride?: string | null): Promise<GitBranchesResponse> {
    const [headRes, refsRes, remotes] = await Promise.all([
      runGit(rootPath, [...READ_ONLY_ARGS, 'rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true }),
      runGit(
        rootPath,
        [
          ...READ_ONLY_ARGS,
          'for-each-ref',
          '--format=%(refname)%x00%(refname:short)%x00%(objectname:short)%x00%(upstream:short)%x00%(upstream:track)%x00%(subject)',
          'refs/heads',
          'refs/remotes',
        ],
        { allowFailure: true },
      ),
      this.listRemotes(rootPath),
    ]);

    const currentRaw = headRes.code === 0 ? headRes.stdout.trim() : '';
    const currentBranch = currentRaw && currentRaw !== 'HEAD' ? currentRaw : null;

    const branches: GitBranchInfo[] = [];
    if (refsRes.code === 0) {
      for (const line of refsRes.stdout.split(/\r?\n/)) {
        if (!line) continue;
        const parts = line.split('\0');
        const fullRef = parts[0] ?? '';
        const shortName = parts[1] ?? '';
        if (!shortName || shortName.endsWith('/HEAD')) continue;
        const isRemote = fullRef.startsWith('refs/remotes/');
        const { ahead, behind } = parseAheadBehind(parts[4] ?? '');
        branches.push({
          name: fullRef,
          shortName,
          isCurrent: !isRemote && shortName === currentBranch,
          isRemote,
          commit: parts[2] ?? '',
          upstream: parts[3] ? parts[3] : null,
          ahead,
          behind,
          subject: parts[5] ?? '',
        });
      }
    }

    const baseRef =
      baseRefOverride && baseRefOverride.trim()
        ? baseRefOverride.trim()
        : branches.find((b) => !b.isRemote && (b.shortName === 'main' || b.shortName === 'master'))?.shortName ??
          currentBranch ??
          null;

    return {
      rootPath: await realpath(rootPath),
      currentBranch,
      baseRef,
      branches,
      remotes,
    };
  }

  async listWorktrees(rootPath: string): Promise<GitWorktreeInfo[]> {
    const res = await runGit(rootPath, [...READ_ONLY_ARGS, 'worktree', 'list', '--porcelain'], { allowFailure: true });
    if (res.code !== 0) return [];
    const blocks = res.stdout.trim().split(/\r?\n\r?\n/).filter(Boolean);
    const out: GitWorktreeInfo[] = [];

    for (let i = 0; i < blocks.length; i++) {
      const lines = blocks[i]!.split(/\r?\n/);
      let wtPath = '';
      let commit: string | null = null;
      let branch: string | null = null;
      let isBare = false;
      let isDetached = false;
      let prunable = false;

      for (const line of lines) {
        if (line.startsWith('worktree ')) wtPath = line.slice('worktree '.length).trim();
        else if (line.startsWith('HEAD ')) commit = line.slice('HEAD '.length).trim().slice(0, 12);
        else if (line.startsWith('branch ')) branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
        else if (line === 'bare') isBare = true;
        else if (line === 'detached') isDetached = true;
        else if (line.startsWith('prunable')) prunable = true;
      }

      if (!wtPath) continue;
      let dirty = false;
      if (!isBare && existsSync(wtPath)) {
        const st = await runGit(wtPath, [...READ_ONLY_ARGS, 'status', '--porcelain=v2', '-z', '--untracked-files=all'], {
          allowFailure: true,
        }).catch(() => null);
        if (st && st.code === 0) {
          dirty = parseStatus(st.stdout).files.some((f) => !normalizeRelPath(f.path).startsWith('.forge/'));
        }
      }

      out.push({
        name: i === 0 ? 'main' : path.basename(wtPath),
        path: wtPath,
        branch,
        commit,
        isMain: i === 0,
        isBare,
        isDetached,
        dirty,
        prunable,
      });
    }

    return out;
  }

  async createWorktree(rootPath: string, input: Omit<GitWorktreeCreateRequest, 'projectId'>): Promise<GitWorktreeInfo> {
    const safeName = safeWorktreeName(input.name);
    const safeBranch = safeBranchName(input.branch);
    const baseRef = input.baseRef ? safeBranchName(input.baseRef) : undefined;

    await this.ensureForgeExcluded(rootPath);
    const wtPath = await resolveInside(rootPath, `${WORKTREE_DIR}/${safeName}`);
    const existing = await stat(wtPath).catch(() => null);
    if (existing) {
      throw new GitError(409, `Worktree '${safeName}' already exists`);
    }

    await mkdir(path.dirname(wtPath), { recursive: true });
    const branchCheck = await runGit(rootPath, ['show-ref', '--verify', '--quiet', `refs/heads/${safeBranch}`], {
      allowFailure: true,
    });
    if (branchCheck.code === 0) {
      await runGit(rootPath, ['worktree', 'add', wtPath, safeBranch]);
    } else if (baseRef) {
      await runGit(rootPath, ['worktree', 'add', '-b', safeBranch, wtPath, baseRef]);
    } else {
      await runGit(rootPath, ['worktree', 'add', '-b', safeBranch, wtPath]);
    }

    const head = await runGit(wtPath, [...READ_ONLY_ARGS, 'rev-parse', '--short', 'HEAD'], { allowFailure: true });
    return {
      name: safeName,
      path: wtPath,
      branch: safeBranch,
      commit: head.code === 0 ? head.stdout.trim() : null,
      isMain: false,
      isBare: false,
      isDetached: false,
      dirty: false,
      prunable: false,
    };
  }

  async cleanupWorktree(
    rootPath: string,
    input: Omit<GitWorktreeCleanupRequest, 'projectId'>,
  ): Promise<{ removed: string; deletedBranch: string | null }> {
    if (!input.confirmed) {
      throw new GitError(403, 'Explicit confirmation (confirmed: true) is required to remove a worktree');
    }
    const safeName = safeWorktreeName(input.name);
    const wtPath = await resolveInside(rootPath, `${WORKTREE_DIR}/${safeName}`);
    const existing = await stat(wtPath).catch(() => null);
    if (!existing) {
      await runGit(rootPath, ['worktree', 'prune'], { allowFailure: true });
      throw new GitError(404, `Worktree '${safeName}' does not exist`);
    }

    const branchRes = await runGit(wtPath, [...READ_ONLY_ARGS, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      allowFailure: true,
    });
    const branchName = branchRes.code === 0 ? branchRes.stdout.trim() : '';

    // Never pass --force: refuse to delete a dirty worktree!
    await runGit(rootPath, ['worktree', 'remove', wtPath]);
    await runGit(rootPath, ['worktree', 'prune'], { allowFailure: true });

    let deletedBranch: string | null = null;
    if (input.deleteBranch && branchName && branchName !== 'HEAD') {
      // Safe lowercase -d only (refuses unmerged branches)
      const del = await runGit(rootPath, ['branch', '-d', safeBranchName(branchName)], { allowFailure: true });
      if (del.code === 0) {
        deletedBranch = branchName;
      }
    }

    return { removed: safeName, deletedBranch };
  }

  async getStatus(rootPath: string, baseRef?: string | null): Promise<GitWorkflowStatusResponse> {
    const [statusRes, remotes, mrState, gh] = await Promise.all([
      runGit(rootPath, [...READ_ONLY_ARGS, 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], {
        allowFailure: true,
      }),
      this.listRemotes(rootPath),
      this.getMergeRebaseState(rootPath),
      this.checkGh(rootPath),
    ]);

    const raw = statusRes.code === 0 ? statusRes.stdout : '';
    const tokens = raw.split('\0');
    let branch: string | null = null;
    let upstream: string | null = null;
    let ahead = 0;
    let behind = 0;
    let detached = false;
    const staged: string[] = [];
    const unstaged: string[] = [];
    const untracked: string[] = [];
    const conflicts: string[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      if (!t) continue;
      if (t.startsWith('# branch.head ')) {
        const h = t.slice('# branch.head '.length).trim();
        if (h === '(detached)') detached = true;
        else branch = h;
      } else if (t.startsWith('# branch.upstream ')) {
        upstream = t.slice('# branch.upstream '.length).trim() || null;
      } else if (t.startsWith('# branch.ab ')) {
        const m = /\+(\d+)\s+-(\d+)/.exec(t);
        if (m) {
          ahead = Number(m[1]);
          behind = Number(m[2]);
        }
      } else if (t.startsWith('? ')) {
        const p = normalizeRelPath(t.slice(2));
        if (p && !p.startsWith('.forge/')) untracked.push(p);
      } else if (t.startsWith('u ')) {
        const parts = t.split(' ');
        const p = normalizeRelPath(parts.slice(10).join(' '));
        if (p) conflicts.push(p);
      } else if (t.startsWith('1 ')) {
        const xy = t.slice(2, 4);
        const parts = t.split(' ');
        const p = normalizeRelPath(parts.slice(8).join(' '));
        if (!p || p.startsWith('.forge/')) continue;
        if (xy[0] && xy[0] !== '.') staged.push(p);
        if (xy[1] && xy[1] !== '.') unstaged.push(p);
      } else if (t.startsWith('2 ')) {
        const xy = t.slice(2, 4);
        const parts = t.split(' ');
        const p = normalizeRelPath(parts.slice(9).join(' '));
        i++; // skip origPath token
        if (!p || p.startsWith('.forge/')) continue;
        if (xy[0] && xy[0] !== '.') staged.push(p);
        if (xy[1] && xy[1] !== '.') unstaged.push(p);
      }
    }

    return {
      rootPath: await realpath(rootPath),
      branch,
      baseRef: baseRef ?? null,
      detached,
      clean: staged.length === 0 && unstaged.length === 0 && untracked.length === 0 && conflicts.length === 0,
      staged,
      unstaged,
      untracked,
      conflicts,
      merging: mrState.merging,
      rebasing: mrState.rebasing,
      ahead,
      behind,
      upstream,
      remotes,
      gh,
    };
  }

  async fetch(rootPath: string, input: Omit<GitFetchRequest, 'projectId' | 'worktreePath'> = {}): Promise<{ remote: string; output: string }> {
    const remotes = await this.listRemotes(rootPath);
    if (remotes.length === 0) {
      throw new GitError(409, 'No Git remote is configured for this repository');
    }
    const remote = input.remote ? safeRemoteName(input.remote) : (remotes.includes('origin') ? 'origin' : remotes[0]!);
    if (!remotes.includes(remote)) {
      throw new GitError(404, `Git remote '${remote}' is not configured`);
    }
    const args = ['fetch'];
    if (input.prune) args.push('--prune');
    args.push(remote);
    const res = await runGit(rootPath, args, { timeoutMs: 30_000 });
    return { remote, output: (res.stdout + res.stderr).trim() || `Fetched ${remote}` };
  }

  async compare(rootPath: string, baseRef: string, targetRef = 'HEAD'): Promise<GitCompareResponse> {
    const safeBase = safeBranchName(baseRef);
    const safeTarget = targetRef === 'HEAD' ? 'HEAD' : safeBranchName(targetRef);
    const remotes = await this.listRemotes(rootPath);
    const remote = remotes.includes('origin') ? 'origin' : remotes[0] ?? null;
    const hasRemote = remotes.length > 0;

    const baseCheck = await runGit(rootPath, [...READ_ONLY_ARGS, 'rev-parse', '--verify', `${safeBase}^{commit}`], {
      allowFailure: true,
    });
    if (baseCheck.code !== 0) {
      return {
        baseRef: safeBase,
        targetRef: safeTarget,
        remote,
        hasRemote,
        ahead: 0,
        behind: 0,
        commits: [],
        error: hasRemote
          ? `Base ref '${safeBase}' was not found locally. Try fetching from ${remote}.`
          : `Base ref '${safeBase}' was not found and no remote is configured.`,
      };
    }

    const countRes = await runGit(
      rootPath,
      [...READ_ONLY_ARGS, 'rev-list', '--left-right', '--count', `${safeBase}...${safeTarget}`],
      { allowFailure: true },
    );
    let behind = 0;
    let ahead = 0;
    if (countRes.code === 0) {
      const parts = countRes.stdout.trim().split(/\s+/);
      behind = Number(parts[0] ?? 0) || 0;
      ahead = Number(parts[1] ?? 0) || 0;
    }

    const logRes = await runGit(
      rootPath,
      [...READ_ONLY_ARGS, 'log', '-n', '30', '--format=%H%x00%h%x00%s%x00%an%x00%aI', `${safeBase}..${safeTarget}`],
      { allowFailure: true },
    );
    const commits: GitCompareCommit[] = [];
    if (logRes.code === 0) {
      for (const line of logRes.stdout.split(/\r?\n/)) {
        if (!line) continue;
        const [hash, shortHash, subject, author, date] = line.split('\0');
        if (!hash) continue;
        commits.push({
          hash,
          shortHash: shortHash ?? hash.slice(0, 7),
          subject: subject ?? '',
          author: author ?? '',
          date: date ?? '',
        });
      }
    }

    return {
      baseRef: safeBase,
      targetRef: safeTarget,
      remote,
      hasRemote,
      ahead,
      behind,
      commits,
      error: null,
    };
  }

  private async stageAllExcludingForge(rootPath: string): Promise<number> {
    const st = await runGit(rootPath, [...READ_ONLY_ARGS, 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--', '.']);
    const filesToStage = parseStatus(st.stdout)
      .files.map((f) => normalizeRelPath(f.path))
      .filter((p) => p && !p.startsWith('.forge/'));
    if (filesToStage.length === 0) return 0;
    await runGit(rootPath, ['add', '-A', '--', ...filesToStage]);
    return filesToStage.length;
  }

  async stage(rootPath: string, input: Omit<GitStageRequest, 'projectId' | 'worktreePath'>): Promise<{ ok: true; count: number }> {
    const unstage = Boolean(input.unstage);
    if (input.all) {
      if (unstage) {
        await runGit(rootPath, ['reset', 'HEAD', '--', '.']);
        return { ok: true, count: -1 };
      }
      const count = await this.stageAllExcludingForge(rootPath);
      return { ok: true, count };
    }

    const paths = input.paths ?? [];
    if (paths.length === 0) {
      throw new GitError(400, 'Provide paths to stage/unstage or set all: true');
    }
    const safePaths = paths.map((p) => {
      const segs = parseRelative(p);
      if (segs.length === 0) throw new GitError(400, 'Empty path');
      if (segs[0] === '.forge') throw new GitError(403, 'Cannot stage internal .forge directory');
      return segs.join('/');
    });

    if (unstage) {
      await runGit(rootPath, ['reset', 'HEAD', '--', ...safePaths]);
    } else {
      await runGit(rootPath, ['add', '--', ...safePaths]);
    }
    return { ok: true, count: safePaths.length };
  }

  async commit(
    rootPath: string,
    input: Omit<GitCommitRequest, 'projectId' | 'worktreePath'>,
  ): Promise<{ committed: boolean; hash: string | null; message: string }> {
    if (!input.confirmed) {
      throw new GitError(403, 'Explicit confirmation (confirmed: true) is required to commit changes');
    }
    const message = input.message.trim();
    if (!message) {
      throw new GitError(400, 'Commit message is required');
    }

    if (input.stageAll) {
      await this.stageAllExcludingForge(rootPath);
    }

    const staged = await runGit(rootPath, [...READ_ONLY_ARGS, 'diff', '--cached', '--name-only'], { allowFailure: true });
    if (!staged.stdout.trim()) {
      return { committed: false, hash: null, message: 'No staged changes to commit' };
    }

    const args: string[] = [];
    if (input.authorName?.trim()) args.push('-c', `user.name=${input.authorName.trim()}`);
    if (input.authorEmail?.trim()) args.push('-c', `user.email=${input.authorEmail.trim()}`);
    args.push('commit', '-m', message.slice(0, 2000));

    await runGit(rootPath, args);
    const head = await runGit(rootPath, [...READ_ONLY_ARGS, 'rev-parse', '--short', 'HEAD'], { allowFailure: true });
    return {
      committed: true,
      hash: head.code === 0 ? head.stdout.trim() : null,
      message,
    };
  }

  async push(
    rootPath: string,
    input: Omit<GitPushRequest, 'projectId' | 'worktreePath'>,
  ): Promise<{ pushed: boolean; remote: string; branch: string; output: string }> {
    // Hard safety guard: NEVER allow force pushes!
    if (input.force) {
      throw new GitError(403, 'Force push is strictly disabled in FORGE Workbench');
    }
    if (input.branch && (input.branch.trim().startsWith('+') || input.branch.trim().startsWith('-'))) {
      throw new GitError(403, 'Force refspecs and option flags are rejected for safety');
    }
    if (!input.confirmed) {
      throw new GitError(403, 'Explicit confirmation (confirmed: true) is required before pushing to a remote');
    }

    const remotes = await this.listRemotes(rootPath);
    if (remotes.length === 0) {
      throw new GitError(409, 'No Git remote is configured for this repository');
    }

    const remote = input.remote ? safeRemoteName(input.remote) : (remotes.includes('origin') ? 'origin' : remotes[0]!);
    if (!remotes.includes(remote)) {
      throw new GitError(404, `Git remote '${remote}' is not configured`);
    }

    let branch = input.branch?.trim();
    if (!branch) {
      const head = await runGit(rootPath, [...READ_ONLY_ARGS, 'rev-parse', '--abbrev-ref', 'HEAD']);
      branch = head.stdout.trim();
    }
    if (!branch || branch === 'HEAD') {
      throw new GitError(409, 'Cannot push from a detached HEAD state');
    }
    const safeBranch = safeBranchName(branch);

    const args = ['push'];
    if (input.setUpstream) args.push('--set-upstream');
    args.push('--', remote, safeBranch);
    const res = await runGit(rootPath, args, { timeoutMs: 45_000 });
    return {
      pushed: true,
      remote,
      branch: safeBranch,
      output: (res.stdout + res.stderr).trim() || `Pushed ${safeBranch} to ${remote}`,
    };
  }

  async detectConflicts(rootPath: string): Promise<GitConflictsResponse> {
    const [mrState, stRes] = await Promise.all([
      this.getMergeRebaseState(rootPath),
      runGit(rootPath, [...READ_ONLY_ARGS, 'status', '--porcelain=v2', '-z'], { allowFailure: true }),
    ]);

    const files: GitConflictFileDTO[] = [];
    if (stRes.code === 0) {
      const tokens = stRes.stdout.split('\0');
      for (const t of tokens) {
        if (!t.startsWith('u ')) continue;
        const parts = t.split(' ');
        const statusCode = parts[1] ?? 'UU';
        const rel = normalizeRelPath(parts.slice(10).join(' '));
        if (!rel) continue;

        let markersCount = 0;
        try {
          const abs = await resolveInside(rootPath, rel);
          const content = await readFile(abs, 'utf8');
          markersCount = countConflictMarkers(content);
        } catch {
          markersCount = 0;
        }
        files.push({
          path: rel,
          status: statusCode,
          markersCount,
        });
      }
    }

    return {
      merging: mrState.merging,
      rebasing: mrState.rebasing,
      files,
    };
  }

  async abortMerge(
    rootPath: string,
    input: Omit<GitAbortMergeRequest, 'projectId' | 'worktreePath'>,
  ): Promise<{ aborted: 'merge' | 'rebase' }> {
    if (!input.confirmed) {
      throw new GitError(403, 'Explicit confirmation (confirmed: true) is required to abort a merge or rebase');
    }
    const state = await this.getMergeRebaseState(rootPath);
    if (state.merging) {
      await runGit(rootPath, ['merge', '--abort']);
      return { aborted: 'merge' };
    }
    if (state.rebasing) {
      await runGit(rootPath, ['rebase', '--abort']);
      return { aborted: 'rebase' };
    }
    throw new GitError(409, 'No merge or rebase is currently in progress');
  }

  async createPullRequest(
    rootPath: string,
    input: Omit<GitCreatePrRequest, 'projectId' | 'worktreePath'>,
  ): Promise<{ url: string; raw: string }> {
    if (!input.confirmed) {
      throw new GitError(403, 'Explicit confirmation (confirmed: true) is required to create a pull request');
    }
    const title = input.title.trim();
    if (!title) {
      throw new GitError(400, 'Pull request title is required');
    }
    const gh = await this.checkGh(rootPath);
    if (!gh.installed) {
      throw new GitError(501, 'GitHub CLI (gh) is not installed on this host');
    }
    if (!gh.authenticated) {
      throw new GitError(412, gh.reason ?? 'GitHub CLI is not authenticated');
    }

    const args = ['pr', 'create', '--title', title.slice(0, 200), '--body', (input.body ?? '').slice(0, 16_000)];
    if (input.base?.trim()) args.push('--base', safeBranchName(input.base.trim()));
    if (input.head?.trim()) args.push('--head', safeBranchName(input.head.trim()));
    if (input.draft) args.push('--draft');

    const res = await runGh(rootPath, args, 30_000);
    if (res.code !== 0) {
      throw new GitError(409, firstLine(res.stderr || res.stdout) || 'Failed to create pull request', res.stderr);
    }
    const urlMatch = /https:\/\/\S+/.exec(res.stdout);
    return {
      url: urlMatch ? urlMatch[0] : res.stdout.trim(),
      raw: res.stdout.trim(),
    };
  }

  async getPullRequestStatus(rootPath: string, branch?: string | null): Promise<GitPrResponse> {
    const gh = await this.checkGh(rootPath);
    if (!gh.installed || !gh.authenticated) {
      return {
        available: false,
        gh,
        pr: null,
        reason: gh.reason ?? 'GitHub CLI unavailable',
      };
    }

    const args = ['pr', 'view'];
    if (branch?.trim()) args.push(safeBranchName(branch.trim()));
    args.push(
      '--json',
      'number,title,state,url,baseRefName,headRefName,isDraft,mergeable,reviewDecision,statusCheckRollup,comments,reviews',
    );

    const res = await runGh(rootPath, args, 15_000);
    if (res.code !== 0) {
      return {
        available: true,
        gh,
        pr: null,
        reason: firstLine(res.stderr || res.stdout) || 'No pull request found for current branch',
      };
    }

    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(res.stdout) as Record<string, unknown>;
    } catch {
      return {
        available: true,
        gh,
        pr: null,
        reason: 'Could not parse GitHub CLI pull request response',
      };
    }

    const checks: GitPrCheckDTO[] = [];
    if (Array.isArray(raw.statusCheckRollup)) {
      for (const item of raw.statusCheckRollup) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        checks.push({
          name: String(obj.name ?? obj.context ?? 'check'),
          status: String(obj.status ?? obj.state ?? 'unknown'),
          conclusion: obj.conclusion ? String(obj.conclusion) : null,
          url: obj.detailsUrl ? String(obj.detailsUrl) : (obj.targetUrl ? String(obj.targetUrl) : null),
        });
      }
    }

    const comments: GitPrCommentDTO[] = [];
    if (Array.isArray(raw.comments)) {
      for (const item of raw.comments) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const author = obj.author && typeof obj.author === 'object' ? String((obj.author as Record<string, unknown>).login ?? 'user') : 'user';
        comments.push({
          id: String(obj.id ?? comments.length),
          author,
          body: String(obj.body ?? ''),
          createdAt: String(obj.createdAt ?? ''),
          path: null,
          line: null,
        });
      }
    }
    if (Array.isArray(raw.reviews)) {
      for (const item of raw.reviews) {
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const body = String(obj.body ?? '').trim();
        if (!body) continue;
        const author = obj.author && typeof obj.author === 'object' ? String((obj.author as Record<string, unknown>).login ?? 'reviewer') : 'reviewer';
        comments.push({
          id: `rev_${String(obj.id ?? comments.length)}`,
          author,
          body: `[${String(obj.state ?? 'REVIEW')}] ${body}`,
          createdAt: String(obj.submittedAt ?? ''),
          path: null,
          line: null,
        });
      }
    }

    const pr: GitPrStatusDTO = {
      number: Number(raw.number ?? 0),
      title: String(raw.title ?? ''),
      state: String(raw.state ?? 'UNKNOWN'),
      url: String(raw.url ?? ''),
      baseRefName: String(raw.baseRefName ?? ''),
      headRefName: String(raw.headRefName ?? ''),
      isDraft: Boolean(raw.isDraft),
      mergeable: raw.mergeable ? String(raw.mergeable) : null,
      reviewDecision: raw.reviewDecision ? String(raw.reviewDecision) : null,
      checks,
      comments,
    };

    return {
      available: true,
      gh,
      pr,
      reason: null,
    };
  }
}
