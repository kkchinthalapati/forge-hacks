import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import type {
  CheckStatus,
  Project,
  Task,
  VerificationCheck,
  VerificationOverallStatus,
  VerificationReport,
} from '@forge/protocol';
import { resolveInside } from '../fs/pathGuard.ts';
import { GitService, pathMatchesScope } from '../git/gitService.ts';
import { buildAgentEnv, detectSecrets, redactText } from '../runtime/redact.ts';

const MAX_OUTPUT = 16_000;
const CMD_TIMEOUT_MS = 120_000;

export function findExtraSecretPatterns(text: string): string[] {
  return detectSecrets(text);
}

export function computeConfigDigest(project: Project, task: Task): string {
  const payload = {
    verifyConfig: {
      typecheckCmd: project.verifyConfig.typecheckCmd ?? null,
      testCmd: project.verifyConfig.testCmd ?? null,
      buildCmd: project.verifyConfig.buildCmd ?? null,
      regressionCmd: project.verifyConfig.regressionCmd ?? null,
    },
    ownedPaths: [...task.ownedPaths].map((p) => p.trim()).filter(Boolean).sort(),
    acceptanceCriteria: task.acceptanceCriteria.map((c) => ({
      text: c.text.trim(),
      command: c.command ?? null,
      expectFile: c.expectFile ?? null,
    })),
    title: task.title.trim(),
    description: task.description.trim(),
    providerId: task.providerId,
    dependsOn: [...task.dependsOn].sort(),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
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
      const text = redactText(Buffer.concat(chunks).toString('utf8'));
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
  /** Whether a command already fails on a given base commit. A commit never changes, so the answer is reusable. */
  private readonly baselineFailures = new Map<string, Promise<{ fails: boolean; output: string }>>();

  constructor(git: GitService) {
    this.git = git;
  }

  /**
   * Runs a failed command again on the untouched base commit. A task cannot repair
   * a suite that was red before it started, so that case goes to a person instead
   * of using up repair attempts.
   */
  private async failsOnBase(rootPath: string, baseCommit: string, command: string): Promise<{ fails: boolean; output: string }> {
    const key = `${rootPath}\0${baseCommit}\0${command}`;
    let pending = this.baselineFailures.get(key);
    if (!pending) {
      pending = this.git.withBaselineCheckout(rootPath, baseCommit, async (checkout) => {
        const res = await runShellCheck(checkout, command);
        // Timeouts and missing commands say nothing about the code on the base commit.
        const inconclusive = [124, 126, 127, 9009].includes(res.exitCode);
        return { fails: res.exitCode !== 0 && !inconclusive, output: res.output };
      });
      this.baselineFailures.set(key, pending);
      pending.catch(() => this.baselineFailures.delete(key));
      if (this.baselineFailures.size > 50) this.baselineFailures.delete(this.baselineFailures.keys().next().value as string);
    }
    // If the comparison itself cannot run, the original failure stands.
    return pending.catch(() => ({ fails: false, output: '' }));
  }

  async verifyTask(opts: VerifyOptions): Promise<VerificationReport> {
    const { project, task, worktreePath, onProgress } = opts;
    const startedAt = Date.now();
    const checks: VerificationCheck[] = [];
    const incompleteReasons: string[] = [];

    const record = (check: Omit<VerificationCheck, 'id'>) => {
      checks.push({ id: randomUUID(), ...check });
      onProgress?.(check.name, check.status);
    };

    // Capture deterministic snapshot BEFORE running any verification commands
    const beforeSnapshot = await this.git.computeWorktreeSnapshot(worktreePath, project.defaultBranch);
    const configDigest = computeConfigDigest(project, task);

    // 1. Git Diff Check
    onProgress?.('Git Diff Inspection', 'running');
    const diffStart = Date.now();
    const changedFiles = beforeSnapshot.changedFiles;
    const review = task.worktreeName
      ? await this.git.reviewWorktree(project.rootPath, task.worktreeName, project.defaultBranch, task.ownedPaths)
      : null;
    const insertions = review?.totalInsertions ?? 0;
    const deletions = review?.totalDeletions ?? 0;

    if (changedFiles.length === 0) {
      incompleteReasons.push('No file changes detected in worktree (empty diff).');
    }

    record({
      name: 'Git Diff Inspection',
      category: 'diff',
      status: changedFiles.length > 0 ? 'passed' : 'incomplete',
      command: `git diff --name-status ${project.defaultBranch}...HEAD`,
      exitCode: 0,
      durationMs: Date.now() - diffStart,
      output: changedFiles.length
        ? changedFiles.map((f) => `M ${f}`).join('\n')
        : 'No file changes detected in worktree. Empty diff requires explicit human review.',
      summary: changedFiles.length
        ? `${changedFiles.length} file(s) changed (+${insertions} / -${deletions})`
        : 'No files modified — incomplete evidence.',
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
    const secretFindings = detectSecrets(addedLines);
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
        incompleteReasons.push(`Manual acceptance criterion requires human review: ${criterion.text.slice(0, 120)}`);
        record({
          name: label,
          category: 'criterion',
          status: 'incomplete',
          command: null,
          exitCode: null,
          durationMs: Date.now() - cStart,
          output: 'Manual human review required (no automated command attached to this criterion).',
          summary: 'Incomplete — requires explicit human sign-off.',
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

    let ranPipelineCount = 0;
    let ranTestSuite = false;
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
      ranPipelineCount += 1;
      if (step.category === 'test' || step.category === 'regression') ranTestSuite = true;
      onProgress?.(step.name, 'running');
      const res = await runShellCheck(worktreePath, step.cmd);
      const baseline = res.exitCode === 0
        ? null
        : await this.failsOnBase(project.rootPath, beforeSnapshot.baseCommit, step.cmd);
      if (baseline?.fails) {
        const base = `${project.defaultBranch} (${beforeSnapshot.baseCommit.slice(0, 7)})`;
        incompleteReasons.push(`${step.name} fails here, but it also fails on ${base} without this task's changes.`);
        record({
          name: step.name,
          category: step.category,
          status: 'incomplete',
          command: step.cmd,
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          output: `${res.output || `(exit ${res.exitCode})`}\n\n--- Same command on ${base}, without this task ---\n${baseline.output || '(no output)'}`,
          summary: `Already failing on ${project.defaultBranch}. Compare both runs before signing off.`,
        });
        continue;
      }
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

    const hasAutomatedCriterion = task.acceptanceCriteria.some((c) => Boolean(c.command));
    if (ranPipelineCount === 0) {
      incompleteReasons.push('No automated pipeline commands configured (typecheck, test, build, or regression).');
    } else if (!ranTestSuite && !hasAutomatedCriterion) {
      incompleteReasons.push('No automated test suite or test criterion ran.');
    }

    // 6. Detect mutation of the worktree or base branch movement during verification
    const afterSnapshot = await this.git.computeWorktreeSnapshot(worktreePath, project.defaultBranch);
    const mutatedDuringVerification =
      afterSnapshot.contentDigest !== beforeSnapshot.contentDigest ||
      afterSnapshot.baseCommit !== beforeSnapshot.baseCommit;
    if (mutatedDuringVerification) {
      const reasons: string[] = [];
      if (afterSnapshot.contentDigest !== beforeSnapshot.contentDigest) {
        reasons.push(`worktree content changed (${beforeSnapshot.contentDigest.slice(0, 12)} → ${afterSnapshot.contentDigest.slice(0, 12)})`);
      }
      if (afterSnapshot.baseCommit !== beforeSnapshot.baseCommit) {
        reasons.push(`base branch '${project.defaultBranch}' moved (${beforeSnapshot.baseCommit.slice(0, 12)} → ${afterSnapshot.baseCommit.slice(0, 12)})`);
      }
      const detail = `Verification invalidated: ${reasons.join('; ')}.`;
      incompleteReasons.push(detail);
      record({
        name: 'Worktree Snapshot Integrity',
        category: 'security',
        status: 'failed',
        command: null,
        exitCode: 1,
        durationMs: 0,
        output: detail,
        summary: 'Files or base changed during verification.',
      });
    }

    const failed = checks.some((c) => c.status === 'failed');
    const incomplete = checks.some((c) => c.status === 'incomplete') || incompleteReasons.length > 0;
    const overallStatus: VerificationOverallStatus = failed
      ? 'failed'
      : incomplete
        ? 'incomplete'
        : 'passed';
    const completedAt = Date.now();
    return {
      id: randomUUID(),
      taskId: task.id,
      missionId: task.missionId,
      projectId: project.id,
      worktreeName: task.worktreeName,
      attempt: task.attempts,
      overallStatus,
      checks,
      changedFiles,
      scopeViolations,
      secretFindings,
      insertions,
      deletions,
      durationMs: completedAt - startedAt,
      startedAt,
      completedAt,
      baseBranch: beforeSnapshot.baseBranch,
      baseCommit: beforeSnapshot.baseCommit,
      headCommit: beforeSnapshot.headCommit,
      treeHash: beforeSnapshot.treeHash,
      contentDigest: beforeSnapshot.contentDigest,
      configDigest,
      stale: mutatedDuringVerification,
      staleReason: mutatedDuringVerification ? 'Worktree or base branch mutated during verification.' : null,
      manualSignOffRequired: overallStatus === 'incomplete',
      manualSignedOffBy: null,
      manualSignedOffAt: null,
      manualSignOffNote: null,
      incompleteReasons,
      waivedChecks: [],
      mutatedDuringVerification,
    };
  }
}
