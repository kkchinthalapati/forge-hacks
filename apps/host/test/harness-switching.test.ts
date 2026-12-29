import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ForgeDb, generateToken } from '../src/db/database.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import {
  extractVersionString,
  findProvider,
  probeVersion,
  PROVIDERS,
  simulatorScriptPath,
} from '../src/runtime/providers.ts';
import { buildAgentEnv, redactText } from '../src/runtime/redact.ts';
import { resolveExecutable } from '../src/runtime/resolveExecutable.ts';
import { SessionManager, type StartSessionInput } from '../src/runtime/sessionManager.ts';
import { ensureForgeShims } from '../src/runtime/shims.ts';
import { createServer } from '../src/server.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const temps: string[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

function initGitRepo(dir: string): void {
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'forge-harness-test', type: 'module', scripts: { test: 'node --test' } }),
    'utf8',
  );
  writeFileSync(path.join(dir, 'app.js'), 'export const ok = true;\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@forge.local'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

function createProviderStubBin(commandName: string, scriptBody: string): { binDir: string; restorePath: () => void } {
  const binDir = makeTempDir('forge-harness-bin-');
  const scriptPath = path.join(binDir, `${commandName}-stub.mjs`);
  writeFileSync(scriptPath, scriptBody, 'utf8');

  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, `${commandName}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
  } else {
    const shPath = path.join(binDir, commandName);
    writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
    chmodSync(shPath, 0o755);
  }

  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const prevPath = process.env[pathKey];
  process.env[pathKey] = `${binDir}${path.delimiter}${prevPath ?? ''}`;
  return {
    binDir,
    restorePath: () => {
      if (prevPath === undefined) {
        delete process.env[pathKey];
      } else {
        process.env[pathKey] = prevPath;
      }
    },
  };
}

const LONG_RUNNING_PROVIDER_STUB = [
  'const args = process.argv.slice(2);',
  "if (args.includes('--version')) { console.log('stub 1.0.0'); process.exit(0); }",
  "if (args[0] === 'auth' || args[0] === 'login') { console.log('logged in'); process.exit(0); }",
  'setInterval(() => {}, 1000);',
  '',
].join('\n');

/**
 * Isolates PATH to essential runtime tools (node, git, cmd.exe/taskkill) plus optional
 * extra bin dirs so `createMission()` / `refreshProviders()` never stall probing global CLIs.
 */
function isolatePathForGitAndStubs(extraDirs: string[] = []): () => void {
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const prevPath = process.env[pathKey];
  const gitExe = resolveExecutable('git');
  const dirs = [
    ...extraDirs,
    path.dirname(process.execPath),
    ...(gitExe ? [path.dirname(gitExe)] : []),
    ...(process.platform === 'win32'
      ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')]
      : ['/usr/bin', '/bin']),
  ];
  const unique = [...new Set(dirs.filter(Boolean))];
  process.env[pathKey] = unique.join(path.delimiter);
  return () => {
    if (prevPath === undefined) {
      delete process.env[pathKey];
    } else {
      process.env[pathKey] = prevPath;
    }
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function setupHost(withRepo = true) {
  const dataDir = makeTempDir('forge-pr2-data-');
  const repoDir = withRepo ? makeTempDir('forge-pr2-repo-') : null;
  if (repoDir) initGitRepo(repoDir);

  const db = new ForgeDb(':memory:');
  const git = new GitService();
  const sessions = new SessionManager();
  const verifier = new VerificationEngine(git);
  const binDir = ensureForgeShims(dataDir);
  const ownerToken = 'owner-pr2-test-token-1234567890';
  const orch = new OrchestrationService({
    db,
    git,
    sessions,
    verifier,
    binDir,
    apiUrl: 'http://127.0.0.1:0',
    enableSimulator: true,
  });
  const server = await createServer({
    orchestration: orch,
    ownerToken,
    clientDistDir: path.join(dataDir, 'nonexistent-dist'),
  });

  const cleanup = async () => {
    await server.close();
    await orch.closeAndWait(3000);
    db.close();
  };

  return { dataDir, repoDir, db, git, sessions, orch, server, ownerToken, cleanup };
}

afterEach(() => {
  while (temps.length) {
    const d = temps.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows handle delays
    }
  }
});

describe('PR 2 CLI adapters, version probing & custom API env passthrough', () => {
  it('configures non-interactive arg builders for all curated providers without sandbox bypass flags', () => {
    const prompt = 'Read .forge/agents/abcd1234.md and implement feature';

    const agy = findProvider('agy')!;
    expect(agy.supportsBriefArg).toBe(true);
    expect(agy.briefArgs?.(prompt)).toEqual([
      '-p',
      prompt,
      '--mode',
      'accept-edits',
      '--settings',
      '{"permissions":{"allow":["command(*)"]}}',
    ]);

    const copilot = findProvider('copilot')!;
    expect(copilot.supportsBriefArg).toBe(true);
    expect(copilot.briefArgs?.(prompt)).toEqual(['-p', prompt, '--allow-all-tools', '--no-ask-user', '--no-color']);

    const codex = findProvider('codex')!;
    expect(codex.supportsBriefArg).toBe(true);
    expect(codex.briefArgs?.(prompt)).toEqual(['exec', '--sandbox', 'workspace-write', prompt]);
    expect(codex.briefArgs?.(prompt)).not.toContain('--dangerously-bypass-approvals-and-sandbox');

    const claude = findProvider('claude')!;
    const rules = (rule: string) => (process.platform === 'win32' ? `Bash(${rule}),PowerShell(${rule})` : `Bash(${rule})`);
    expect(claude.supportsBriefArg).toBe(true);
    expect(claude.briefArgs?.(prompt)).toEqual(['-p', prompt, '--permission-mode', 'acceptEdits', `--allowedTools=${rules('forge:*')}`]);
    expect(claude.briefArgs?.(prompt)).not.toContain('--dangerously-skip-permissions');
    // The project's own checks are allowed exactly; anything that could widen the rule is dropped.
    expect(claude.briefArgs?.(prompt, ['npm test', 'npm test', 'a),Bash(rm:*', 'npm run *', 'npm test && rm -rf x']).at(-1))
      .toBe(`--allowedTools=${rules('forge:*')},${rules('npm test')}`);

    const gemini = findProvider('gemini')!;
    expect(gemini.supportsBriefArg).toBe(true);
    expect(gemini.briefArgs?.(prompt)).toEqual(['--prompt-interactive', prompt]);

    const sim = findProvider('simulator')!;
    expect(sim.supportsBriefArg).toBe(true);
    expect(sim.briefArgs?.(prompt)).toEqual([simulatorScriptPath(), prompt]);

    expect(PROVIDERS.map((p) => p.id)).toEqual(['simulator', 'claude', 'codex', 'gemini', 'agy', 'copilot']);
  });

  it('passes through provider-scoped custom API/BYOK env keys while strictly stripping FORGE_* and unrelated secrets', () => {
    const parentEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      FORGE_TOKEN: 'owner-secret-token-should-strip',
      FORGE_API_SECRET: 'forge-internal-secret',
      AWS_SECRET_ACCESS_KEY: 'aws-unrelated-secret',
      ANTHROPIC_API_KEY: 'sk-' + 'anttest'.repeat(4),
      ANTHROPIC_BASE_URL: 'https://proxy.anthropic.local',
      ANTHROPIC_AUTH_TOKEN: 'custom-anthropic-auth-token-1234',
      ANTHROPIC_MODEL: 'claude-sonnet-4-5',
      OPENAI_API_KEY: 'sk-' + 'openaitest'.repeat(3),
      OPENAI_BASE_URL: 'https://proxy.openai.local/v1',
      OPENAI_ORG_ID: 'org-123',
      OPENAI_PROJECT: 'proj-456',
      GEMINI_API_KEY: 'AIza' + 'SyTestKey'.repeat(4),
      GEMINI_BASE_URL: 'https://proxy.gemini.local',
      GOOGLE_API_KEY: 'AIza' + 'SyGoogleK'.repeat(4),
      COPILOT_GITHUB_TOKEN: 'ghp_' + 'c'.repeat(34),
      GH_TOKEN: 'ghp_' + 'g'.repeat(34),
      GITHUB_TOKEN: 'ghp_' + 'h'.repeat(34),
      COPILOT_PROVIDER_BASE_URL: 'https://proxy.copilot.local',
      COPILOT_PROVIDER_API_KEY: 'copilot-byok-key-1234567890',
    };

    const claudeEnv = buildAgentEnv(parentEnv, { FORGE_AGENT_TOKEN: 'fa_scoped' }, {
      allowKeys: findProvider('claude')!.allowedEnvKeys,
    });
    expect(claudeEnv.ANTHROPIC_API_KEY).toBe(parentEnv.ANTHROPIC_API_KEY);
    expect(claudeEnv.ANTHROPIC_BASE_URL).toBe(parentEnv.ANTHROPIC_BASE_URL);
    expect(claudeEnv.ANTHROPIC_AUTH_TOKEN).toBe(parentEnv.ANTHROPIC_AUTH_TOKEN);
    expect(claudeEnv.ANTHROPIC_MODEL).toBe(parentEnv.ANTHROPIC_MODEL);
    expect(claudeEnv.OPENAI_API_KEY).toBeUndefined();
    expect(claudeEnv.GH_TOKEN).toBeUndefined();
    expect(claudeEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(claudeEnv.FORGE_TOKEN).toBeUndefined();
    expect(claudeEnv.FORGE_API_SECRET).toBeUndefined();
    expect(claudeEnv.FORGE_AGENT_TOKEN).toBe('fa_scoped');

    const codexEnv = buildAgentEnv(parentEnv, {}, { allowKeys: findProvider('codex')!.allowedEnvKeys });
    expect(codexEnv.OPENAI_API_KEY).toBe(parentEnv.OPENAI_API_KEY);
    expect(codexEnv.OPENAI_BASE_URL).toBe(parentEnv.OPENAI_BASE_URL);
    expect(codexEnv.OPENAI_ORG_ID).toBe(parentEnv.OPENAI_ORG_ID);
    expect(codexEnv.OPENAI_PROJECT).toBe(parentEnv.OPENAI_PROJECT);
    expect(codexEnv.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(codexEnv.FORGE_TOKEN).toBeUndefined();

    const geminiEnv = buildAgentEnv(parentEnv, {}, { allowKeys: findProvider('gemini')!.allowedEnvKeys });
    expect(geminiEnv.GEMINI_API_KEY).toBe(parentEnv.GEMINI_API_KEY);
    expect(geminiEnv.GEMINI_BASE_URL).toBe(parentEnv.GEMINI_BASE_URL);
    expect(geminiEnv.GOOGLE_API_KEY).toBe(parentEnv.GOOGLE_API_KEY);
    expect(geminiEnv.OPENAI_BASE_URL).toBeUndefined();

    const copilotEnv = buildAgentEnv(parentEnv, {}, { allowKeys: findProvider('copilot')!.allowedEnvKeys });
    expect(copilotEnv.COPILOT_GITHUB_TOKEN).toBe(parentEnv.COPILOT_GITHUB_TOKEN);
    expect(copilotEnv.GH_TOKEN).toBe(parentEnv.GH_TOKEN);
    expect(copilotEnv.GITHUB_TOKEN).toBe(parentEnv.GITHUB_TOKEN);
    expect(copilotEnv.COPILOT_PROVIDER_BASE_URL).toBe(parentEnv.COPILOT_PROVIDER_BASE_URL);
    expect(copilotEnv.COPILOT_PROVIDER_API_KEY).toBe(parentEnv.COPILOT_PROVIDER_API_KEY);
    expect(copilotEnv.FORGE_TOKEN).toBeUndefined();
    expect(copilotEnv.ANTHROPIC_API_KEY).toBeUndefined();

    // Even if FORGE_TOKEN were mistakenly added to allowKeys, FORGE_* stripping remains strict
    const strictCheck = buildAgentEnv(parentEnv, {}, { allowKeys: ['FORGE_TOKEN'] });
    expect(strictCheck.FORGE_TOKEN).toBeUndefined();
  });

  it('redacts custom *_TOKEN and *_API_KEY values in output text', () => {
    const raw = [
      'ANTHROPIC_AUTH_TOKEN=' + 'myCustomAuth' + 'Token12345678',
      'COPILOT_PROVIDER_API_KEY=' + 'customProvider' + 'Key987654321',
      'GH_TOKEN=' + 'customGhToken' + '1234567890ab',
    ].join('\n');
    const redacted = redactText(raw);
    expect(redacted).not.toContain('myCustomAuthToken12345678');
    expect(redacted).not.toContain('customProviderKey987654321');
    expect(redacted).not.toContain('customGhToken1234567890ab');
    expect(redacted).toContain('[redacted]');
  });

  it('extracts version strings across multiline, ANSI-colored, and stderr outputs', async () => {
    expect(extractVersionString('\u001b[32mGitHub Copilot CLI 1.0.68.\u001b[0m\nRun copilot update\n', '')).toBe(
      'GitHub Copilot CLI 1.0.68',
    );
    expect(extractVersionString('tool 3.2.1...;', '')).toBe('tool 3.2.1');
    expect(extractVersionString('', 'Notice: loading\n1.5.26\n')).toBe('1.5.26');
    expect(extractVersionString('', 'Error: unknown flag', false)).toBeNull();

    // Live probe against a stubbed .cmd / shell binary
    const stub = createProviderStubBin('fakecli', 'console.error("CLI banner");\nconsole.log("fakecli 2.4.1");\n');
    try {
      const binPath = path.join(stub.binDir, process.platform === 'win32' ? 'fakecli.cmd' : 'fakecli');
      const version = await probeVersion(binPath, 5000);
      expect(version).toBe('fakecli 2.4.1');
    } finally {
      stub.restorePath();
    }
  });
});

describe('PR 2 live provider refresh endpoints', () => {
  it('supports GET /api/providers (cached & ?refresh=1) and POST /api/providers/refresh with live change notification', async () => {
    const emptyBin = makeTempDir('forge-empty-bin-');
    const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    const prevPath = process.env[pathKey];
    // Isolate PATH (keeping system dir for cmd.exe / /bin/sh) so live refresh probes stay fast and deterministic
    const sysDir = process.platform === 'win32'
      ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
      : '/usr/bin:/bin';
    process.env[pathKey] = `${emptyBin}${path.delimiter}${sysDir}`;

    const h = await setupHost(false);
    try {
      const reasons: string[] = [];
      h.orch.on('changed', (_projectId, reason) => reasons.push(reason));

      // Unauthorized request rejected
      const unauth = await h.server.inject({ method: 'GET', url: '/api/providers' });
      expect(unauth.statusCode).toBe(401);

      // Initial GET populates cache without spurious refresh broadcast
      const res1 = await h.server.inject({
        method: 'GET',
        url: '/api/providers',
        headers: { authorization: `Bearer ${h.ownerToken}` },
      });
      expect(res1.statusCode).toBe(200);
      const body1 = res1.json() as { providers: Array<{ id: string; installed: boolean; version: string | null }> };
      expect(Array.isArray(body1.providers)).toBe(true);
      expect(body1.providers.some((p) => p.id === 'simulator' && p.installed)).toBe(true);
      expect(body1.providers.find((p) => p.id === 'copilot')?.installed).toBe(false);
      expect(reasons).not.toContain('providers-refreshed');

      // GET /api/providers?refresh=1 re-probes and emits providers-refreshed
      const res2 = await h.server.inject({
        method: 'GET',
        url: '/api/providers?refresh=1',
        headers: { authorization: `Bearer ${h.ownerToken}` },
      });
      expect(res2.statusCode).toBe(200);
      expect((res2.json() as { providers: unknown[] }).providers.length).toBeGreaterThanOrEqual(6);
      expect(reasons).toContain('providers-refreshed');

      // Install a stubbed copilot binary on PATH and confirm POST /api/providers/refresh detects it live
      const stub = createProviderStubBin('copilot', 'console.log("GitHub Copilot CLI 1.0.68.");\n');
      try {
        const beforeCount = reasons.filter((r) => r === 'providers-refreshed').length;
        const res3 = await h.server.inject({
          method: 'POST',
          url: '/api/providers/refresh',
          headers: { authorization: `Bearer ${h.ownerToken}` },
        });
        expect(res3.statusCode).toBe(200);
        const body3 = res3.json() as { providers: Array<{ id: string; installed: boolean; version: string | null }> };
        const copilot = body3.providers.find((p) => p.id === 'copilot');
        expect(copilot?.installed).toBe(true);
        expect(copilot?.version).toBe('GitHub Copilot CLI 1.0.68');
        expect(reasons.filter((r) => r === 'providers-refreshed').length).toBe(beforeCount + 1);
      } finally {
        stub.restorePath();
      }
    } finally {
      if (prevPath === undefined) {
        delete process.env[pathKey];
      } else {
        process.env[pathKey] = prevPath;
      }
      await h.cleanup();
    }
  });
});

describe('PR 2 harness switching on retry and handoff', () => {
  it('switches provider on POST /api/tasks/:id/retry, logs switch note, rejects invalid providerId with 400, and supports empty body', async () => {
    const restoreIsolatedPath = isolatePathForGitAndStubs();
    const h = await setupHost(true);
    try {
      const project = await h.orch.addProject({ rootPath: h.repoDir!, name: 'retry-switch' });
      const { mission } = await h.orch.createMission({
        projectId: project.id,
        title: 'Retry harness switch',
        objective: 'Test retry with provider override',
        acceptanceCriteria: [],
        autoPropose: false,
      });
      const task = await h.orch.addManualTask(mission.id, {
        title: 'Switchable task',
        providerId: 'claude',
        ownedPaths: ['app.js'],
      });
      h.db.upsertTask({ ...task, status: 'failed', error: 'Previous failure' });

      // Invalid providerId returns 400 and leaves task unchanged
      const badRes = await h.server.inject({
        method: 'POST',
        url: `/api/tasks/${task.id}/retry`,
        headers: { authorization: `Bearer ${h.ownerToken}` },
        payload: { providerId: 'nonexistent-harness' },
      });
      expect(badRes.statusCode).toBe(400);
      expect(h.db.getTask(task.id)?.providerId).toBe('claude');
      expect(h.db.getTask(task.id)?.status).toBe('failed');

      // Valid providerId switches harness and logs room activity note
      const switchRes = await h.server.inject({
        method: 'POST',
        url: `/api/tasks/${task.id}/retry`,
        headers: { authorization: `Bearer ${h.ownerToken}` },
        payload: { providerId: 'copilot' },
      });
      expect(switchRes.statusCode).toBe(200);
      const updated = switchRes.json() as { providerId: string; status: string };
      expect(updated.providerId).toBe('copilot');
      expect(updated.status).toBe('queued');

      const messages = h.db.listMessages(project.id);
      expect(messages.some((m) => m.taskId === task.id && m.body.includes('claude -> copilot'))).toBe(true);

      // Empty-body retry remains 100% backward-compatible and keeps current providerId
      h.db.upsertTask({ ...h.db.getTask(task.id)!, status: 'failed', error: 'Transient error' });
      const emptyRes = await h.server.inject({
        method: 'POST',
        url: `/api/tasks/${task.id}/retry`,
        headers: { authorization: `Bearer ${h.ownerToken}` },
      });
      expect(emptyRes.statusCode).toBe(200);
      expect((emptyRes.json() as { providerId: string; status: string }).providerId).toBe('copilot');
      expect((emptyRes.json() as { providerId: string; status: string }).status).toBe('queued');
    } finally {
      await h.cleanup();
      restoreIsolatedPath();
    }
  }, 45_000);

  it('keeps POST /api/handoffs record-only by default and performs live harness switch when switchHarness=true', async () => {
    const restoreIsolatedPath = isolatePathForGitAndStubs();
    const h = await setupHost(true);
    const claudeStub = createProviderStubBin('claude', LONG_RUNNING_PROVIDER_STUB);
    const copilotStub = createProviderStubBin('copilot', LONG_RUNNING_PROVIDER_STUB);

    try {
      const project = await h.orch.addProject({ rootPath: h.repoDir!, name: 'handoff-switch' });
      const { mission } = await h.orch.createMission({
        projectId: project.id,
        title: 'Live handoff mission',
        objective: 'Switch active harness mid-task while keeping worktree',
        acceptanceCriteria: [],
        autoPropose: false,
      });
      await h.orch.approveMission(mission.id, 'host');
      const task = await h.orch.addManualTask(mission.id, {
        title: 'Baton task',
        providerId: 'claude',
        ownedPaths: ['app.js'],
      });

      // Wait for initial claude session to launch in its isolated worktree
      await waitFor(() => {
        const t = h.db.getTask(task.id);
        return Boolean(t?.status === 'running' && t.sessionId && t.worktreePath && h.sessions.isRunning(t.sessionId));
      });

      const beforeTask = h.db.getTask(task.id)!;
      const oldSessionId = beforeTask.sessionId!;
      const originalWorktree = beforeTask.worktreePath!;
      const originalBranch = beforeTask.branchName!;

      // Default handoff (switchHarness omitted / false) stays record-only
      const recordOnlyRes = await h.server.inject({
        method: 'POST',
        url: '/api/handoffs',
        headers: { authorization: `Bearer ${h.ownerToken}` },
        payload: {
          projectId: project.id,
          taskId: task.id,
          toName: 'copilot',
          toKind: 'agent',
          summary: 'Status checkpoint only, do not switch yet',
        },
      });
      expect(recordOnlyRes.statusCode).toBe(200);
      expect(h.sessions.isRunning(oldSessionId)).toBe(true);
      expect(h.db.getTask(task.id)?.providerId).toBe('claude');
      expect(h.db.getTask(task.id)?.sessionId).toBe(oldSessionId);

      // Invalid target provider with switchHarness=true returns 400 and leaves session running
      const invalidSwitchRes = await h.server.inject({
        method: 'POST',
        url: '/api/handoffs',
        headers: { authorization: `Bearer ${h.ownerToken}` },
        payload: {
          projectId: project.id,
          taskId: task.id,
          toName: 'unknown-cli',
          toKind: 'agent',
          toProvider: 'unknown-cli',
          summary: 'Should reject',
          switchHarness: true,
        },
      });
      expect(invalidSwitchRes.statusCode).toBe(400);
      expect(h.sessions.isRunning(oldSessionId)).toBe(true);

      // Track next session launch
      const launchedInputs: StartSessionInput[] = [];
      const origStart = h.sessions.start.bind(h.sessions);
      vi.spyOn(h.sessions, 'start').mockImplementation((input) => {
        launchedInputs.push(input);
        return origStart(input);
      });

      // Live handoff with switchHarness=true stops old session, switches providerId, preserves worktree, and launches copilot
      const switchRes = await h.server.inject({
        method: 'POST',
        url: '/api/handoffs',
        headers: { authorization: `Bearer ${h.ownerToken}` },
        payload: {
          projectId: project.id,
          taskId: task.id,
          toName: 'GitHub Copilot',
          toKind: 'agent',
          toProvider: 'copilot',
          summary: 'Handing off auth refactor to Copilot in same worktree',
          decisions: ['Keep app.js exports stable'],
          switchHarness: true,
        },
      });
      expect(switchRes.statusCode).toBe(200);

      // Old session must be stopped
      expect(h.sessions.isRunning(oldSessionId)).toBe(false);

      // Wait for new copilot session to launch on the same worktree/branch
      await waitFor(() => {
        const t = h.db.getTask(task.id);
        return Boolean(
          t?.status === 'running'
          && t.providerId === 'copilot'
          && t.sessionId
          && t.sessionId !== oldSessionId
          && h.sessions.isRunning(t.sessionId),
        );
      });

      const afterTask = h.db.getTask(task.id)!;
      expect(afterTask.providerId).toBe('copilot');
      expect(afterTask.worktreePath).toBe(originalWorktree);
      expect(afterTask.branchName).toBe(originalBranch);
      expect(afterTask.sessionId).not.toBe(oldSessionId);

      expect(launchedInputs.length).toBeGreaterThanOrEqual(1);
      const relaunched = launchedInputs[launchedInputs.length - 1]!;
      expect(relaunched.providerId).toBe('copilot');
      expect(relaunched.cwd).toBe(originalWorktree);
      expect(relaunched.briefMarkdown).toContain('Handing off auth refactor to Copilot in same worktree');
      expect(relaunched.briefMarkdown).toContain('Keep app.js exports stable');

      // Also verify /api/agent/handoff accepts switchHarness=true via toAgent
      const secondSessionId = afterTask.sessionId!;
      const agentToken = generateToken('fa');
      h.db.saveAgentToken(agentToken, secondSessionId, project.id, task.id);

      const agentSwitchRes = await h.server.inject({
        method: 'POST',
        url: '/api/agent/handoff',
        headers: { 'x-forge-agent-token': agentToken },
        payload: {
          toName: 'Claude Code',
          toKind: 'agent',
          toAgent: 'claude',
          summary: 'Passing back to Claude for final polish',
          switchHarness: true,
        },
      });
      expect(agentSwitchRes.statusCode).toBe(200);
      expect(h.sessions.isRunning(secondSessionId)).toBe(false);

      await waitFor(() => {
        const t = h.db.getTask(task.id);
        return Boolean(
          t?.status === 'running'
          && t.providerId === 'claude'
          && t.sessionId
          && t.sessionId !== secondSessionId,
        );
      });
      expect(h.db.getTask(task.id)?.worktreePath).toBe(originalWorktree);
    } finally {
      await h.cleanup();
      copilotStub.restorePath();
      claudeStub.restorePath();
      restoreIsolatedPath();
    }
  }, 45_000);
});
