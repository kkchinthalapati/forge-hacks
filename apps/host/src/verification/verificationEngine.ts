import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import path from 'node:path';
import type { CheckStatus, Project, Task, VerificationCheck, VerificationReport } from '@forge/protocol';
import { resolveInside } from '../fs/pathGuard.ts';
import { GitService, pathMatchesScope } from '../git/gitService.ts';
import { buildAgentEnv, findSecretPatterns, redactText } from '../runtime/redact.ts';

const MAX_OUTPUT = 16_000;
const CMD_TIMEOUT_MS = 120_000;

// Patterns beyond the shared redactor: a verification failure must name the
// kind of leak without ever echoing the value itself.
const EXTRA_SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: 'Bearer token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}={0,2}/ },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { name: 'Stripe live key', re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/ },
  { name: 'npm token', re: /\bnpm_[A-Za-z0-9]{30,}\b/ },
  { name: 'Database URL with password', re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:/@]+:[^\s/@]+@/ },
  { name: 'PGP private key block', re: /-----BEGIN PGP PRIVATE KEY BLOCK-----/ },
];

export function findExtraSecretPatterns(text: string): string[] {
  return EXTRA_SECRET_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.name);
}

function redactAll(text: string): string {
  let out = redactText(text);
  for (const p of EXTRA_SECRET_PATTERNS) out = out.replace(new RegExp(p.re.source, 'g'), '[redacted]');
  return out;
}

export interface VerifyOptions {
  project: Project;
  task: Task;
  worktreePath: string;
  onProgress?: (checkName: string, status: CheckStatus | 'running') => void;
}

function runShellCheck(cwd: string, command: string, timeoutMs = CMD_TIMEOUT_MS): Promise<{ exitCode: number; output: string; durationMs: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      // Verification commands come from the project (which an agent may have
      // just edited), so they get the same allow-listed env as agents —
      // never the host's FORGE_TOKEN or provider keys.
      env: buildAgentEnv(process.env, { CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' }),
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let timedOut = false;

    const push = (b: Buffer) => {
      if (size >= MAX_OUTPUT) return;
      const slice = b.subarray(0, MAX_OUTPUT - size);
      chunks.push(slice);
      size += slice.length;
    };

    child.stdout?.on('data', push);
    child.stderr?.on('data', push);

    const timer = setTimeout(() => {
      timedOut = true;
      // Kill the whole process group so a hung test runner's children
      // cannot outlive the check.
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, output: err.message, durationMs: Date.now() - started });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const text = redactAll(Buffer.concat(chunks).toString('utf8'));
      resolve({
        exitCode: timedOut ? 124 : (code ?? 1),
        output: timedOut ? `${text}\n[verification check timed out]` : text,
        durationMs: Date.now() - started,
      });
    });
  });
}

/**
 * Independent Verification Engine.
 * Runs OUTSIDE the agent session to objectively verify git diff, file ownership
 * scope, secret leaks, acceptance criteria, typecheck, tests, and build.
 */
export class VerificationEngine {
  private readonly git: GitService;

  constructor(git: GitService) {
    this.git = git;
  }

  async verifyTask(opts: VerifyOptions): Promise<VerificationReport> {
    const { project, task, worktreePath, onProgress } = opts;
    const startedAt = Date.now();
    const checks: VerificationCheck[] = [];

    const record = (check: Omit<VerificationCheck, 'id'>) => {
      checks.push({ id: randomUUID(), ...check });
      onProgress?.(check.name, check.status);
    };

    // 1. Git Diff Check
    onProgress?.('Git Diff Inspection', 'running');
    const diffStart = Date.now();
    const changedFiles = await this.git.changedFiles(worktreePath, project.defaultBranch);
    const review = task.worktreeName
      ? await this.git.reviewWorktree(project.rootPath, task.worktreeName, project.defaultBranch, task.ownedPaths)
      : null;
    const insertions = review?.totalInsertions ?? 0;
    const deletions = review?.totalDeletions ?? 0;

    record({
      name: 'Git Diff Inspection',
      category: 'diff',
      status: changedFiles.length > 0 ? 'passed' : 'warning',
      command: `git diff --name-status ${project.defaultBranch}...HEAD`,
      exitCode: 0,
      durationMs: Date.now() - diffStart,
      output: changedFiles.length
        ? changedFiles.map((f) => `M ${f}`).join('\n')
        : 'No file changes detected in worktree.',
      summary: changedFiles.length
        ? `${changedFiles.length} file(s) changed (+${insertions} / -${deletions})`
        : 'No files modified by agent.',
    });

    // 2. File Ownership Scope Check
    onProgress?.('File Ownership Scope', 'running');
    const scopeStart = Date.now();
    const scopeViolations = [
      ...new Set([
        ...changedFiles.filter((f) => !pathMatchesScope(f, task.ownedPaths)),
        // Renaming a file OUT of someone else's scope is still touching it.
        ...(review?.files ?? [])
          .filter((f) => f.from && !pathMatchesScope(f.from, task.ownedPaths))
          .map((f) => f.from as string),
      ]),
    ];
    record({
      name: 'File Ownership Scope',
      category: 'scope',
      status: scopeViolations.length === 0 ? 'passed' : 'failed',
      command: null,
      exitCode: scopeViolations.length === 0 ? 0 : 1,
      durationMs: Date.now() - scopeStart,
      output: scopeViolations.length
        ? `Owned scope: ${task.ownedPaths.join(', ')}\nOut-of-scope files:\n${scopeViolations.map((f) => `  - ${f}`).join('\n')}`
        : `All ${changedFiles.length} changed file(s) are inside owned scope (${task.ownedPaths.join(', ') || 'unrestricted'}).`,
      summary: scopeViolations.length === 0
        ? 'All modifications stay within assigned ownership.'
        : `${scopeViolations.length} file(s) modified outside assigned scope.`,
    });

    // 3. Secret & Credential Scan on Patch
    onProgress?.('Secret Scan', 'running');
    const secStart = Date.now();
    const patch = await this.git.fullPatch(worktreePath, project.defaultBranch);
    const addedLines = patch
      .split(/\r?\n/)
      .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
      .join('\n');
    const secretFindings = [...findSecretPatterns(addedLines), ...findExtraSecretPatterns(addedLines)];
    record({
      name: 'Secret Scan',
      category: 'security',
      status: secretFindings.length === 0 ? 'passed' : 'failed',
      command: null,
      exitCode: secretFindings.length === 0 ? 0 : 1,
      durationMs: Date.now() - secStart,
      output: secretFindings.length
        ? `Detected potential secret patterns in added lines: ${secretFindings.map((f) => (f.includes('[') ? 'credential pattern' : f)).join(', ')}`
        : 'No API keys, private keys, or token patterns detected in diff.',
      summary: secretFindings.length === 0
        ? 'Clean — no credentials detected in diff.'
        : `${secretFindings.length} potential secret pattern(s) found.`,
    });

    // 4. Acceptance Criteria Checks
    for (const criterion of task.acceptanceCriteria) {
      const label = `Criterion: ${criterion.text.slice(0, 48)}`;
      onProgress?.(label, 'running');
      const cStart = Date.now();
      if (criterion.command) {
        const res = await runShellCheck(worktreePath, criterion.command);
        record({
          name: label,
          category: 'criterion',
          status: res.exitCode === 0 ? 'passed' : 'failed',
          command: criterion.command,
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          output: res.output || `(exit ${res.exitCode})`,
          summary: res.exitCode === 0 ? 'Criterion command passed.' : `Command exited with code ${res.exitCode}.`,
        });
      } else if (criterion.expectFile) {
        try {
          const target = await resolveInside(worktreePath, criterion.expectFile);
          await access(target);
          record({
            name: label,
            category: 'criterion',
            status: 'passed',
            command: null,
            exitCode: 0,
            durationMs: Date.now() - cStart,
            output: `Verified existence of ${criterion.expectFile}.`,
            summary: `Expected file present: ${criterion.expectFile}`,
          });
        } catch {
          record({
            name: label,
            category: 'criterion',
            status: 'failed',
            command: null,
            exitCode: 1,
            durationMs: Date.now() - cStart,
            output: `Missing expected file: ${criterion.expectFile}`,
            summary: `Expected file missing: ${criterion.expectFile}`,
          });
        }
      } else {
        record({
          name: label,
          category: 'criterion',
          status: 'warning',
          command: null,
          exitCode: null,
          durationMs: Date.now() - cStart,
          output: 'Manual human review required (no automated command attached to this criterion).',
          summary: 'Requires human sign-off during review.',
        });
      }
    }

    // 5. Project Pipeline Commands (Typecheck, Test, Build, Regression)
    const pipeline: Array<{ category: VerificationCheck['category']; name: string; cmd: string | null }> = [
      { category: 'typecheck', name: 'Typecheck', cmd: project.verifyConfig.typecheckCmd },
      { category: 'test', name: 'Test Suite', cmd: project.verifyConfig.testCmd },
      { category: 'build', name: 'Build', cmd: project.verifyConfig.buildCmd },
      { category: 'regression', name: 'Regression Tests', cmd: project.verifyConfig.regressionCmd },
    ];

    for (const step of pipeline) {
      if (!step.cmd) {
        record({
          name: step.name,
          category: step.category,
          status: 'skipped',
          command: null,
          exitCode: null,
          durationMs: 0,
          output: 'Not configured for this project.',
          summary: 'Skipped (not configured).',
        });
        continue;
      }
      onProgress?.(step.name, 'running');
      const res = await runShellCheck(worktreePath, step.cmd);
      record({
        name: step.name,
        category: step.category,
        status: res.exitCode === 0 ? 'passed' : 'failed',
        command: step.cmd,
        exitCode: res.exitCode,
        durationMs: res.durationMs,
        output: res.output || `(exit ${res.exitCode})`,
        summary: res.exitCode === 0
          ? `Passed in ${res.durationMs}ms.`
          : `Failed with exit code ${res.exitCode}.`,
      });
    }

    const failed = checks.some((c) => c.status === 'failed');
    const completedAt = Date.now();
    return {
      id: randomUUID(),
      taskId: task.id,
      missionId: task.missionId,
      projectId: project.id,
      worktreeName: task.worktreeName,
      attempt: task.attempts,
      overallStatus: failed ? 'failed' : 'passed',
      checks,
      changedFiles,
      scopeViolations,
      secretFindings,
      insertions,
      deletions,
      durationMs: completedAt - startedAt,
      startedAt,
      completedAt,
    };
  }
}
