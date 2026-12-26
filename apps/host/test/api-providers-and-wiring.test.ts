import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProviderRegistry, initProviderRegistryTables } from '../src/automation/providerRegistry.ts';
import { ForgeDb } from '../src/db/database.ts';
import { GitService } from '../src/git/gitService.ts';
import { OrchestrationService } from '../src/orchestration/orchestrationService.ts';
import { ProviderCredentialStore } from '../src/runtime/providerCredentials.ts';
import { resolveExecutable } from '../src/runtime/resolveExecutable.ts';
import { buildWinCmdLine, quoteWinCmdArg, SessionManager } from '../src/runtime/sessionManager.ts';
import { ensureForgeShims } from '../src/runtime/shims.ts';
import { createServer } from '../src/server.ts';
import { VerificationEngine } from '../src/verification/verificationEngine.ts';

const temps: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

function initGitRepo(dir: string): void {
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'api-runner-demo', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
    'utf8',
  );
  writeFileSync(path.join(dir, 'src', 'app.js'), 'export const version = 1;\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'FORGE Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@forge.local'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
}

function createStubBin(commandName: string, scriptBody: string): { binDir: string; restorePath: () => void } {
  const binDir = makeTempDir('forge-api-stub-bin-');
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
      if (prevPath === undefined) delete process.env[pathKey];
      else process.env[pathKey] = prevPath;
    },
  };
}

function isolatePath(extraDirs: string[] = []): () => void {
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
  process.env[pathKey] = [...new Set(dirs.filter(Boolean))].join(path.delimiter);
  return () => {
    if (prevPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = prevPath;
  };
}

async function startMockServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      handler(req, Buffer.concat(chunks).toString('utf8'), res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanups.push(close);
  return { url: `http://127.0.0.1:${port}`, close };
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, intervalMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function setupHost(opts: { withRepo?: boolean; enableSimulator?: boolean } = {}) {
  const dataDir = makeTempDir('forge-pr1-data-');
  const repoDir = opts.withRepo !== false ? makeTempDir('forge-pr1-repo-') : null;
  if (repoDir) initGitRepo(repoDir);

  const db = new ForgeDb(':memory:');
  const git = new GitService();
  const sessions = new SessionManager();
  const verifier = new VerificationEngine(git);
  const binDir = ensureForgeShims(dataDir);
  const ownerToken = 'owner-pr1-test-token-synthetic-0001';
  const orch = new OrchestrationService({
    db,
    git,
    sessions,
    verifier,
    binDir,
    apiUrl: 'http://127.0.0.1:0',
    enableSimulator: opts.enableSimulator ?? true,
  });
  const server = await createServer({
    orchestration: orch,
    ownerToken,
    clientDistDir: path.join(dataDir, 'nonexistent-dist'),
    dataDir,
  });

  const cleanup = async () => {
    await server.close();
    await orch.closeAndWait(3000);
    db.close();
  };
  cleanups.push(cleanup);

  return { dataDir, repoDir, db, git, sessions, orch, server, ownerToken, cleanup };
}

afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch {
      // Best-effort cleanup
    }
  }
  while (temps.length) {
    try {
      rmSync(temps.pop()!, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    } catch {
      // Ignore transient Windows handle locks
    }
  }
});

describe('Encrypted local provider credential store & routes', () => {
  it('encrypts API keys at rest in SQLite, returns only masked previews, and supports connectivity tests', async () => {
    const restorePath = isolatePath();
    cleanups.push(restorePath);

    const secretVal = 'forge-test-key-value-001';
    const mock = await startMockServer((req, _body, res) => {
      if (req.url === '/v1/models') {
        const auth = req.headers.authorization ?? '';
        if (auth === `Bearer ${secretVal}`) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'gpt-4.1-mini' }, { id: 'gpt-4.1' }] }));
          return;
        }
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const h = await setupHost({ withRepo: false });

    // Save config via PUT /api/providers/:id/config
    const putRes = await h.server.inject({
      method: 'PUT',
      url: '/api/providers/openai-api/config',
      headers: { authorization: `Bearer ${h.ownerToken}` },
      payload: {
        apiKey: secretVal,
        baseUrl: `${mock.url}/v1`,
        defaultModel: 'gpt-4.1-mini',
        extraEnv: { CUSTOM_TRACE_MODE: 'verbose' },
      },
    });
    expect(putRes.statusCode).toBe(200);
    const putBody = putRes.json<{ config: { providerId: string; hasApiKey: boolean; keyPreview: string; baseUrl: string; defaultModel: string; extraEnvKeys: string[] } }>();
    expect(putBody.config.providerId).toBe('openai-api');
    expect(putBody.config.hasApiKey).toBe(true);
    expect(putBody.config.keyPreview).toBe('••••-001');
    expect(putBody.config.baseUrl).toBe(`${mock.url}/v1`);
    expect(putBody.config.extraEnvKeys).toEqual(['CUSTOM_TRACE_MODE']);
    expect(putRes.body).not.toContain(secretVal);

    // Verify raw SQLite row does NOT contain plaintext API key
    const rawRow = h.db.rawDb().prepare('SELECT * FROM provider_credentials WHERE provider_id = ?').get('openai-api') as Record<string, unknown>;
    expect(rawRow).toBeDefined();
    expect(String(rawRow.encrypted_api_key)).toBeTruthy();
    expect(String(rawRow.encrypted_api_key)).not.toContain(secretVal);
    expect(String(rawRow.iv)).toBeTruthy();
    expect(String(rawRow.auth_tag)).toBeTruthy();

    // GET /api/providers/configs returns masked metadata only
    const listRes = await h.server.inject({
      method: 'GET',
      url: '/api/providers/configs',
      headers: { authorization: `Bearer ${h.ownerToken}` },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).not.toContain(secretVal);
    expect(listRes.json<{ configs: Array<{ providerId: string; hasApiKey: boolean }> }>().configs[0]?.hasApiKey).toBe(true);

    // Updating model without apiKey preserves existing encrypted key
    const patchRes = await h.server.inject({
      method: 'PUT',
      url: '/api/providers/openai-api/config',
      headers: { authorization: `Bearer ${h.ownerToken}` },
      payload: { defaultModel: 'gpt-4.1' },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json<{ config: { hasApiKey: boolean; defaultModel: string } }>().config.hasApiKey).toBe(true);
    expect(patchRes.json<{ config: { defaultModel: string } }>().config.defaultModel).toBe('gpt-4.1');

    // Connectivity test succeeds against mock server
    const testRes = await h.server.inject({
      method: 'POST',
      url: '/api/providers/openai-api/test',
      headers: { authorization: `Bearer ${h.ownerToken}` },
    });
    expect(testRes.statusCode).toBe(200);
    const testBody = testRes.json<{ ok: boolean; status: string; modelsCount: number }>();
    expect(testBody.ok).toBe(true);
    expect(testBody.status).toBe('ready');
    expect(testBody.modelsCount).toBe(2);
    expect(testRes.body).not.toContain(secretVal);

    // DELETE clears config and marks provider unavailable again
    const delRes = await h.server.inject({
      method: 'DELETE',
      url: '/api/providers/openai-api/config',
      headers: { authorization: `Bearer ${h.ownerToken}` },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json<{ deleted: boolean }>().deleted).toBe(true);

    const afterList = await h.server.inject({
      method: 'GET',
      url: '/api/providers/configs',
      headers: { authorization: `Bearer ${h.ownerToken}` },
    });
    expect(afterList.json<{ configs: unknown[] }>().configs).toEqual([]);
  });
});

describe('ProviderRegistry.runProbe() readiness fix & Windows cmd quoting', () => {
  it('runs authProbeArgs on real CLI probes and reaches status=ready instead of failing with 409', async () => {
    const stub = createStubBin(
      'claude',
      [
        'const args = process.argv.slice(2);',
        "if (args.includes('--version')) { console.log('claude 2.5.0'); process.exit(0); }",
        "if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'oauth' })); process.exit(0); }",
        'process.exit(0);',
      ].join('\n'),
    );
    const restoreIsolated = isolatePath([stub.binDir]);
    cleanups.push(() => {
      restoreIsolated();
      stub.restorePath();
    });

    const db = new ForgeDb(':memory:');
    cleanups.push(() => db.close());
    initProviderRegistryTables(db.rawDb());
    const registry = new ProviderRegistry(db.rawDb(), { env: process.env });

    const claude = await registry.getProvider('claude');
    expect(claude).toBeDefined();
    expect(claude?.installed).toBe(true);
    expect(claude?.authenticated).toBe(true);
    expect(claude?.status).toBe('ready');

    const usable = await registry.assertProviderUsable('claude', { allowSimulator: false });
    expect(usable.id).toBe('claude');
  });

  it('safely quotes multi-word prompts and JSON flags for Windows cmd.exe', () => {
    expect(quoteWinCmdArg('simple-flag')).toBe('simple-flag');
    expect(quoteWinCmdArg('Read .forge/agents/brief.md and fix bug')).toBe('"Read .forge/agents/brief.md and fix bug"');
    expect(quoteWinCmdArg('{"permissions":{"allow":["command(*)"]}}')).toBe(
      '"{""permissions"":{""allow"":[""command(*)""]}}"',
    );
    const cmdLine = buildWinCmdLine('C:\\Program Files\\agy\\agy.cmd', [
      '-p',
      'Fix bug & verify',
      '--settings',
      '{"permissions":{"allow":["command(*)"]}}',
    ]);
    expect(cmdLine.startsWith('""C:\\Program Files\\agy\\agy.cmd"')).toBe(true);
    expect(cmdLine.endsWith('"')).toBe(true);
    expect(cmdLine).toContain('"Fix bug & verify"');
  });
});

describe('Direct API-Key Agent Runner (OpenAI, Anthropic, Gemini) + full mission lifecycle', () => {
  it('runs OpenAI-compatible tool loop end-to-end (list_files -> write_file -> run_command -> finish_task), verifies, merges, and records usage', async () => {
    const restorePath = isolatePath();
    cleanups.push(restorePath);

    let turn = 0;
    const seenToolResults: string[] = [];
    const mock = await startMockServer((req, body, res) => {
      if (req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(body) as { messages: Array<{ role: string; content?: string }> };
        for (const m of parsed.messages) {
          if (m.role === 'tool' && typeof m.content === 'string') {
            seenToolResults.push(m.content);
          }
        }
        turn += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (turn === 1) {
          // Turn 1: list files + test path traversal rejection
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: 'Inspecting repository files.',
                    tool_calls: [
                      { id: 'c1', type: 'function', function: { name: 'list_files', arguments: '{}' } },
                      { id: 'c2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: '../escape.txt' }) } },
                      { id: 'c3', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: '.git/evil', content: 'nope' }) } },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
            }),
          );
          return;
        }
        if (turn === 2) {
          // Turn 2: write scoped file + run verification command
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: 'Updating src/app.js and running test.',
                    tool_calls: [
                      {
                        id: 'c4',
                        type: 'function',
                        function: {
                          name: 'write_file',
                          arguments: JSON.stringify({ path: 'src/app.js', content: 'export const version = 2;\nexport const apiDriven = true;\n' }),
                        },
                      },
                      {
                        id: 'c5',
                        type: 'function',
                        function: { name: 'run_command', arguments: JSON.stringify({ command: 'node -e "console.log(process.env.FORGE_AGENT_TOKEN || \'clean\')"' }) },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 180, completion_tokens: 45, total_tokens: 225 },
            }),
          );
          return;
        }
        // Turn 3: finish task
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'All checks green.',
                  tool_calls: [
                    {
                      id: 'c6',
                      type: 'function',
                      function: { name: 'finish_task', arguments: JSON.stringify({ summary: 'Updated src/app.js via Direct API Runner.' }) },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const h = await setupHost({ withRepo: true });
    const secretVal = 'forge-test-openai-secret-998877';

    // Configure openai-api with encrypted key & local mock baseUrl
    const cfgRes = await h.server.inject({
      method: 'PUT',
      url: '/api/providers/openai-api/config',
      headers: { authorization: `Bearer ${h.ownerToken}` },
      payload: { apiKey: secretVal, baseUrl: `${mock.url}/v1`, defaultModel: 'gpt-4.1-mini' },
    });
    expect(cfgRes.statusCode).toBe(200);

    const project = await h.orch.addProject({
      rootPath: h.repoDir!,
      name: 'api-runner-project',
      verifyConfig: {
        typecheckCmd: null,
        testCmd: 'node -e "process.exit(0)"',
        buildCmd: null,
        regressionCmd: null,
        autoVerify: true,
        autoRepair: false,
        maxRepairAttempts: 1,
      },
    });
    const { mission } = await h.orch.createMission({
      projectId: project.id,
      title: 'API Mission',
      objective: 'Update src/app.js using openai-api',
      acceptanceCriteria: [],
      autoPropose: false,
    });
    const task = await h.orch.addManualTask(mission.id, {
      title: 'Update app via API',
      ownedPaths: ['src/**'],
      providerId: 'openai-api',
    });

    await h.orch.approveMission(mission.id, 'host');

    // Wait for API agent loop + automatic verification to reach review
    await waitFor(() => h.db.getTask(task.id)?.status === 'review', 20_000);

    const reviewed = h.db.getTask(task.id)!;
    expect(reviewed.latestVerificationId).toBeTruthy();
    const report = h.db.getVerification(reviewed.latestVerificationId!)!;
    expect(report.overallStatus).toBe('passed');

    // Verify path traversal & .git writes were rejected and host env stripped
    expect(seenToolResults.some((r) => /Tool error:.*"\.\."/i.test(r))).toBe(true);
    expect(seenToolResults.some((r) => /Tool error:.*internal directory/i.test(r))).toBe(true);
    expect(seenToolResults.some((r) => r.includes('clean'))).toBe(true);

    // Verify session output never leaked raw secret
    const sess = h.sessions.get(reviewed.sessionId!)!;
    expect(sess.outputTail).not.toContain(secretVal);

    // Verify token usage was recorded in RoutingBudgetService usage ledger
    const usageRes = await h.server.inject({
      method: 'GET',
      url: `/api/agents-auto/usage?projectId=${project.id}&missionId=${mission.id}`,
      headers: { authorization: `Bearer ${h.ownerToken}` },
    });
    expect(usageRes.statusCode).toBe(200);
    const entries = usageRes.json<{ entries: Array<{ status: string; totalTokens: number | null; providerId: string }> }>().entries;
    const reported = entries.find((e) => e.providerId === 'openai-api' && e.status === 'reported');
    expect(reported).toBeDefined();
    expect(reported?.totalTokens).toBe(500);

    // Explicit human merge succeeds and delivers file to main repo
    const merged = await h.orch.mergeTask(task.id, true, 'merge api task', 'host', {
      expectedContentDigest: report.contentDigest!,
      expectedBaseCommit: report.baseCommit!,
    });
    expect(merged.task.status).toBe('done');
    expect(readFileSync(path.join(h.repoDir!, 'src', 'app.js'), 'utf8')).toContain('apiDriven = true');
  }, 30_000);

  it('supports Anthropic Messages and Gemini generateContent wire formats plus AbortController cancellation', async () => {
    const restorePath = isolatePath();
    cleanups.push(restorePath);

    let anthropicTurn = 0;
    let geminiTurn = 0;
    const mock = await startMockServer((req, _body, res) => {
      if (req.url === '/anthropic/messages') {
        anthropicTurn += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (anthropicTurn === 1) {
          res.end(
            JSON.stringify({
              content: [
                { type: 'text', text: 'Writing anthropic file.' },
                {
                  type: 'tool_use',
                  id: 'toolu_1',
                  name: 'write_file',
                  input: { path: 'src/anthropic.txt', content: 'hello from anthropic\n' },
                },
              ],
              usage: { input_tokens: 50, output_tokens: 20 },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            content: [
              { type: 'tool_use', id: 'toolu_2', name: 'finish_task', input: { summary: 'Anthropic done' } },
            ],
            usage: { input_tokens: 40, output_tokens: 10 },
          }),
        );
        return;
      }
      if (req.url?.startsWith('/gemini/models/')) {
        geminiTurn += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (geminiTurn === 1) {
          res.end(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      { functionCall: { name: 'write_file', args: { path: 'src/gemini.txt', content: 'hello from gemini\n' } } },
                    ],
                  },
                },
              ],
              usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 15, totalTokenCount: 75 },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ functionCall: { name: 'finish_task', args: { summary: 'Gemini done' } } }],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 10, totalTokenCount: 40 },
          }),
        );
        return;
      }
      if (req.url === '/slow/chat/completions') {
        // Intentionally never respond until aborted
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const cwd = makeTempDir('forge-wire-wt-');
    const binDir = makeTempDir('forge-wire-bin-');
    const db = new ForgeDb(':memory:');
    cleanups.push(() => db.close());
    const creds = new ProviderCredentialStore(db.rawDb());
    creds.upsertConfig('anthropic-api', { apiKey: 'forge-test-anth-key-001', baseUrl: `${mock.url}/anthropic` });
    creds.upsertConfig('gemini-api', { apiKey: 'forge-test-gem-key-001', baseUrl: `${mock.url}/gemini` });
    creds.upsertConfig('openai-api', { apiKey: 'forge-test-slow-key-001', baseUrl: `${mock.url}/slow` });

    const sessions = new SessionManager();
    sessions.setCredentialStore(creds);

    // Anthropic run
    const anthExit = new Promise<number | null>((resolve) => sessions.once('exit', (_s, code) => resolve(code)));
    sessions.start({
      projectId: 'p1',
      missionId: null,
      taskId: null,
      name: 'anth-test',
      providerId: 'anthropic-api',
      cwd,
      worktreeName: null,
      branchName: null,
      briefMarkdown: '# test',
      oneLinePrompt: 'write anthropic file',
      agentToken: 'forge-agent-tok-001',
      apiUrl: 'http://127.0.0.1:0',
      binDir,
    });
    expect(await anthExit).toBe(0);
    expect(readFileSync(path.join(cwd, 'src', 'anthropic.txt'), 'utf8')).toContain('hello from anthropic');

    // Gemini run
    const gemExit = new Promise<number | null>((resolve) => sessions.once('exit', (_s, code) => resolve(code)));
    sessions.start({
      projectId: 'p1',
      missionId: null,
      taskId: null,
      name: 'gem-test',
      providerId: 'gemini-api',
      cwd,
      worktreeName: null,
      branchName: null,
      briefMarkdown: '# test',
      oneLinePrompt: 'write gemini file',
      agentToken: 'forge-agent-tok-002',
      apiUrl: 'http://127.0.0.1:0',
      binDir,
    });
    expect(await gemExit).toBe(0);
    expect(readFileSync(path.join(cwd, 'src', 'gemini.txt'), 'utf8')).toContain('hello from gemini');

    // AbortController cancellation via stopAndWait
    const slowSession = sessions.start({
      projectId: 'p1',
      missionId: null,
      taskId: null,
      name: 'slow-cancel-test',
      providerId: 'openai-api',
      cwd,
      worktreeName: null,
      branchName: null,
      briefMarkdown: '# test',
      oneLinePrompt: 'hang until aborted',
      agentToken: 'forge-agent-tok-003',
      apiUrl: 'http://127.0.0.1:0',
      binDir,
    });
    expect(sessions.isRunning(slowSession.id)).toBe(true);
    const stopped = await sessions.stopAndWait(slowSession.id, 3000);
    expect(stopped).toBe(true);
    expect(sessions.isRunning(slowSession.id)).toBe(false);
    expect(sessions.get(slowSession.id)?.state).toBe('stopped');
  });
});

describe('Custom CLI adapter execution, CLI->API harness switching, budget gate & automation dispatch', () => {
  it('spawns a DB-registered custom CLI adapter and supports CLI-to-API harness switching', async () => {
    const customStub = createStubBin(
      'custom-coder-bin',
      [
        'import { writeFileSync } from "node:fs";',
        'const args = process.argv.slice(2);',
        "if (args.includes('--version')) { console.log('custom-coder 1.0.0'); process.exit(0); }",
        'writeFileSync("src/custom-out.txt", "args=" + args.join("|") + "\\n");',
        'console.log("custom adapter ok");',
        'process.exit(0);',
      ].join('\n'),
    );
    const restorePath = isolatePath([customStub.binDir]);
    cleanups.push(() => {
      restorePath();
      customStub.restorePath();
    });

    const h = await setupHost({ withRepo: true });

    // Register custom CLI adapter via /api/agents-auto/adapters
    const createAdapterRes = await h.server.inject({
      method: 'POST',
      url: '/api/agents-auto/adapters',
      headers: { authorization: `Bearer ${h.ownerToken}` },
      payload: {
        id: 'my-custom-cli',
        name: 'My Custom CLI',
        command: 'custom-coder-bin',
        argsTemplate: ['--brief', '{briefPath}', '{prompt}'],
        capabilities: ['code'],
        permissions: { allowNetwork: false, allowShell: true, allowFileWrite: true, ownedPathsOnly: true },
      },
    });
    expect(createAdapterRes.statusCode).toBe(201);

    const project = await h.orch.addProject({
      rootPath: h.repoDir!,
      name: 'custom-adapter-proj',
      verifyConfig: {
        typecheckCmd: null,
        testCmd: 'node -e "process.exit(0)"',
        buildCmd: null,
        regressionCmd: null,
        autoVerify: true,
        autoRepair: false,
        maxRepairAttempts: 1,
      },
    });
    const { mission } = await h.orch.createMission({
      projectId: project.id,
      title: 'Custom Adapter Mission',
      objective: 'Run custom CLI adapter',
      acceptanceCriteria: [],
      autoPropose: false,
    });
    const task = await h.orch.addManualTask(mission.id, {
      title: 'Custom CLI task',
      ownedPaths: ['src/**'],
      providerId: 'my-custom-cli',
    });

    await h.orch.approveMission(mission.id, 'host');
    await waitFor(() => {
      const s = h.db.getTask(task.id)?.status;
      return Boolean(s && s !== 'queued' && s !== 'running' && s !== 'verifying');
    }, 15_000);

    const doneTask = h.db.getTask(task.id)!;
    expect(doneTask.status, `task error=${doneTask.error} tail=${doneTask.sessionId ? h.sessions.get(doneTask.sessionId)?.outputTail : ''}`).toBe('review');
    const outFile = path.join(doneTask.worktreePath!, 'src', 'custom-out.txt');
    expect(existsSync(outFile)).toBe(true);
    expect(readFileSync(outFile, 'utf8')).toContain('--brief|');

    // Harness switch from CLI provider to API provider via retryTask
    const switchedTask = await h.orch.addManualTask(mission.id, {
      title: 'Switchable CLI->API task',
      ownedPaths: ['src/**'],
      providerId: 'claude',
    });
    h.db.upsertTask({ ...switchedTask, status: 'failed' });
    const retried = await h.orch.retryTask(switchedTask.id, 'openai-api', 'host');
    expect(retried.providerId).toBe('openai-api');
  }, 25_000);

  it('enforces mission budget pause in OrchestrationService.tick() and dispatches approved automation runs via onDispatchRun', async () => {
    const restorePath = isolatePath();
    cleanups.push(restorePath);

    const h = await setupHost({ withRepo: true, enableSimulator: true });
    const project = await h.orch.addProject({ rootPath: h.repoDir!, name: 'budget-auto-proj' });
    const { mission } = await h.orch.createMission({
      projectId: project.id,
      title: 'Budgeted Mission',
      objective: 'Test budget gating',
      acceptanceCriteria: [],
      autoPropose: false,
    });
    await h.orch.approveMission(mission.id, 'host');

    // Configure strict mission budget ($0.10) and record $0.25 usage to pause budget
    const putBudget = await h.server.inject({
      method: 'PUT',
      url: `/api/agents-auto/budgets/${mission.id}`,
      headers: { authorization: `Bearer ${h.ownerToken}` },
      payload: { projectId: project.id, maxCostUsd: 0.1 },
    });
    expect(putBudget.statusCode).toBe(200);

    const recUsage = await h.server.inject({
      method: 'POST',
      url: '/api/agents-auto/usage',
      headers: { authorization: `Bearer ${h.ownerToken}` },
      payload: { projectId: project.id, missionId: mission.id, providerId: 'openai-api', costUsd: 0.25, totalTokens: 1000 },
    });
    expect(recUsage.statusCode).toBe(201);

    // Add a queued task — tick() MUST NOT launch it while mission budget is paused
    const gatedTask = await h.orch.addManualTask(mission.id, {
      title: 'Budget-gated task',
      ownedPaths: ['src/**'],
      providerId: 'simulator',
    });
    await h.orch.tick(project.id);
    expect(h.db.getTask(gatedTask.id)?.status).toBe('queued');
    expect(h.db.getTask(gatedTask.id)?.sessionId).toBeNull();

    // Automation run dispatch: create schedule with simulator opt-in, force due, tick, and approve
    const schedRes = await h.server.inject({
      method: 'POST',
      url: '/api/agents-auto/schedules',
      headers: { authorization: `Bearer ${h.ownerToken}` },
      payload: {
        projectId: project.id,
        name: 'Nightly check',
        kind: 'interval',
        expression: 'every 1m',
        requiresApproval: true,
        allowSimulator: true,
        providerId: 'simulator',
        prompt: 'Verify repo status',
      },
    });
    expect(schedRes.statusCode).toBe(201);
    const schedId = schedRes.json<{ schedule: { id: string } }>().schedule.id;

    // Backdate next_run_at so schedule is immediately due
    h.db.rawDb().prepare('UPDATE aa_schedules SET next_run_at = ? WHERE id = ?').run(Date.now() - 1000, schedId);

    const tickRes = await h.server.inject({
      method: 'POST',
      url: '/api/agents-auto/schedules/tick',
      headers: { authorization: `Bearer ${h.ownerToken}` },
    });
    expect(tickRes.statusCode).toBe(200);
    const results = tickRes.json<{ results: Array<{ run: { id: string; status: string } | null }> }>().results;
    expect(results[0]?.run?.status).toBe('pending-approval');
    const runId = results[0]!.run!.id;

    const approveRes = await h.server.inject({
      method: 'POST',
      url: `/api/agents-auto/runs/${runId}/approve`,
      headers: { authorization: `Bearer ${h.ownerToken}` },
    });
    expect(approveRes.statusCode).toBe(200);
    const approvedRun = approveRes.json<{ run: { status: string; summary: string } }>().run;
    expect(approvedRun.status).toBe('completed');
    expect(approvedRun.summary).toContain('Dispatched task');
  }, 20_000);
});
