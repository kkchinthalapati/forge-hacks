import { spawn } from 'node:child_process';

export class GitError extends Error {
  readonly statusCode: number;
  readonly stderr: string;
  constructor(statusCode: number, message: string, stderr = '') {
    super(message);
    this.name = 'GitError';
    this.statusCode = statusCode;
    this.stderr = stderr;
  }
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitOptions {
  input?: string;
  timeoutMs?: number;
  allowFailure?: boolean;
}

const MAX_OUTPUT = 16 * 1024 * 1024;
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
// Repo-local config must never turn a FORGE git call into code execution:
// disable hooks, fsmonitor, pagers, credential helpers and external diff.
const BASE_ARGS = [
  '--literal-pathspecs',
  '-c', 'core.quotepath=false',
  '-c', 'color.ui=false',
  '-c', 'advice.detachedHead=false',
  '-c', `core.hooksPath=${NULL_DEVICE}`,
  '-c', 'core.fsmonitor=false',
  '-c', 'core.pager=cat',
  '-c', 'credential.helper=',
  '-c', 'diff.external=',
  '-c', 'protocol.ext.allow=never',
];
export const READ_ONLY_ARGS = ['-c', 'core.fsmonitor=false', '-c', 'diff.external='];
/** Append to every `git diff` so repo-configured drivers cannot execute. */
export const SAFE_DIFF_ARGS = ['--no-ext-diff', '--no-textconv'];

/**
 * Runs the real Git CLI without a shell. Callers place `--` before any path.
 */
export function runGit(cwd: string, args: string[], options: GitOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...BASE_ARGS, ...args], {
      cwd,
      windowsHide: true,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: '',
        SSH_ASKPASS: '',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
        GIT_OBJECT_DIRECTORY: undefined,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
        GIT_CONFIG_COUNT: undefined,
        LC_ALL: 'C',
        LANGUAGE: '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let killed = false;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) {
        killed = true;
        child.kill();
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) {
        killed = true;
        child.kill();
        return;
      }
      err.push(chunk);
    });
    const timer = setTimeout(() => {
      killed = true;
      child.kill();
    }, options.timeoutMs ?? 60_000);
    child.on('error', (e) => {
      clearTimeout(timer);
      const missing = (e as NodeJS.ErrnoException).code === 'ENOENT';
      reject(new GitError(missing ? 501 : 500, missing ? 'Git is not installed on this host' : e.message));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const result: GitResult = {
        code: code ?? -1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      };
      if (killed) {
        reject(new GitError(size > MAX_OUTPUT ? 413 : 504, size > MAX_OUTPUT ? 'Git output too large' : 'Git command timed out'));
        return;
      }
      if (result.code !== 0 && !options.allowFailure) {
        reject(new GitError(409, firstLine(result.stderr) || `git ${args[0]} failed`, result.stderr));
        return;
      }
      resolve(result);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
}

export function firstLine(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const best = lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines[0] ?? '';
  return best.replace(/^(fatal|error|hint):\s*/i, '').slice(0, 400);
}
