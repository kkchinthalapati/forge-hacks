import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ApprovalRequest,
  ApprovalStatus,
  HookEvent,
  HookPolicy,
  UpdateHookPolicyRequest,
} from '@forge/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HookEngine,
  buildClaudeHookSettings,
  formatClaudeHookDecision,
  formatPolicyDefaults,
  normalizeHookPayload,
  type HookApprovalInput,
  type HookOverlapNotice,
  type HookTaskContext,
} from '../src/hooks/index.ts';
import { buildAgentBrief, sessionBriefFileName } from '../src/agents/brief.ts';
import {
  buildAgentEnv,
  detectSecrets,
  findSecretPatterns,
  redactText,
  redactValue,
} from '../src/runtime/redact.ts';

const temps: string[] = [];
function makeTempDir(prefix: string): string {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeHarness(options?: {
  taskContext?: HookTaskContext | null;
  waitResult?: ApprovalStatus | 'timeout';
  onVerify?: (taskId: string) => void;
  onOverlap?: (notice: HookOverlapNotice) => void;
}) {
  const policies: HookPolicy[] = formatPolicyDefaults('proj-1');
  const events: HookEvent[] = [];
  const emittedEvents: HookEvent[] = [];
  const approvals: ApprovalRequest[] = [];
  const verifiedTaskIds: string[] = [];
  const overlapNotices: HookOverlapNotice[] = [];

  const updatePolicy = (ruleKey: string, patch: UpdateHookPolicyRequest): HookPolicy => {
    const target = policies.find((p) => p.ruleKey === ruleKey);
    if (!target) throw new Error(`Policy not found: ${ruleKey}`);
    if (patch.enabled !== undefined) target.enabled = patch.enabled;
    if (patch.action !== undefined) target.action = patch.action;
    if (patch.name !== undefined) target.name = patch.name;
    if (patch.description !== undefined) target.description = patch.description;
    target.updatedAt = Date.now();
    return { ...target };
  };

  const engine = new HookEngine({
    getPolicies: () => policies.map((p) => ({ ...p })),
    updatePolicy,
    getTaskContext: () => options?.taskContext ?? null,
    saveEvent: (event) => {
      events.push(event);
      return event;
    },
    createApproval: (req: HookApprovalInput) => {
      const approval: ApprovalRequest = {
        id: randomUUID(),
        projectId: req.projectId ?? 'proj-1',
        missionId: req.missionId,
        taskId: req.taskId,
        sessionId: req.sessionId,
        kind: req.kind,
        title: req.title,
        description: req.description,
        status: 'pending',
        requestedBy: req.requestedBy,
        decidedBy: null,
        decisionNote: null,
        toolName: req.toolName,
        targetPath: req.targetPath,
        command: req.command,
        hookEventId: req.hookEventId,
        createdAt: Date.now(),
        decidedAt: null,
      };
      approvals.push(approval);
      return approval;
    },
    waitForApproval: async () => options?.waitResult ?? 'timeout',
    emitEvent: (ev) => emittedEvents.push(ev),
    triggerVerification: (taskId) => {
      verifiedTaskIds.push(taskId);
      options?.onVerify?.(taskId);
    },
    postOverlapNotice: (notice) => {
      overlapNotices.push(notice);
      options?.onOverlap?.(notice);
    },
    redactLiterals: ['fa' + '_super_secret_session_token_987654'],
  });

  return { engine, policies, events, emittedEvents, approvals, verifiedTaskIds, overlapNotices };
}

describe('Unified secret detection & redaction', () => {
  it('detects and redacts all canonical secret classes without echoing raw values', () => {
    const samples: Array<{ label: string; value: string }> = [
      { label: 'JWT', value: ['eyJ' + 'a'.repeat(14), 'b'.repeat(14), 'c'.repeat(14)].join('.') },
      { label: 'Bearer token', value: 'Bearer ' + 'A'.repeat(28) },
      { label: 'Stripe live key', value: 'sk' + '_live_' + '9'.repeat(20) },
      { label: 'npm token', value: 'npm' + '_' + 'z'.repeat(32) },
      { label: 'GitHub token', value: 'ghp' + '_' + 'k'.repeat(32) },
      { label: 'AWS Access Key', value: 'AKIA' + '1234567890ABCDEF' },
      { label: 'OpenAI/Anthropic-like key', value: 'sk-' + 'abc123def456ghi789jkl012' },
      { label: 'Database URL with password', value: 'postgres://admin:' + 's3cr3tpass@db.internal:5432/app' },
      { label: 'PGP private key block', value: '-----BEGIN PGP ' + 'PRIVATE KEY BLOCK-----' },
      { label: 'Private Key Block', value: '-----BEGIN RSA ' + 'PRIVATE KEY-----' },
      { label: 'Generic secret assignment', value: 'api_key = "' + 'Abcdef1234567890xyz"' },
    ];

    for (const s of samples) {
      const detected = detectSecrets(s.value);
      expect(detected, s.label).toContain(s.label);
      expect(findSecretPatterns(s.value), s.label).toContain(s.label);
      const redacted = redactText(s.value);
      expect(redacted, s.label).toContain('[redacted]');
      expect(redacted, s.label).not.toContain(s.value);
    }

    const nested = redactValue({ a: { token: 'ghp_' + 'x'.repeat(32) }, list: ['Bearer ' + 'B'.repeat(24)] });
    expect(JSON.stringify(nested)).not.toContain('ghp_');
    expect(JSON.stringify(nested)).not.toContain('Bearer BBBB');
  });

  it('buildAgentEnv strips FORGE_* and unapproved keys cleanly', () => {
    const env = buildAgentEnv(
      { FORGE_TOKEN: 'owner-secret', OPENAI_API_KEY: 'sk-test-1234', PATH: '/bin' },
      { FORGE_AGENT_TOKEN: 'fa_child' },
      { allowKeys: ['OPENAI_API_KEY'] },
    );
    expect(env.FORGE_TOKEN).toBeUndefined();
    expect(env.FORGE_AGENT_TOKEN).toBe('fa_child');
    expect(env.OPENAI_API_KEY).toBe('sk-test-1234');
    expect(env.PATH).toBe('/bin');
  });
});

describe('HookEngine policies & decisions', () => {
  it('enforces ownedPaths with segment-aware globs and blocks path traversal', async () => {
    const { engine } = makeHarness({
      taskContext: {
        taskId: 'task-1',
        missionId: 'm-1',
        projectId: 'proj-1',
        ownedPaths: ['src/*.ts', 'docs/**'],
        worktreePath: '/repo/wt1',
        activeSiblingTasks: [],
      },
    });

    const allowedSingle = await engine.evaluate(
      normalizeHookPayload({ taskId: 'task-1', toolName: 'Write', targetPath: 'src/index.ts' }, 'PreToolUse'),
    );
    expect(allowedSingle.decision).toBe('allow');

    const allowedDeep = await engine.evaluate(
      normalizeHookPayload({ taskId: 'task-1', toolName: 'Write', targetPath: 'docs/sub/guide.md' }, 'PreToolUse'),
    );
    expect(allowedDeep.decision).toBe('allow');

    const deniedNested = await engine.evaluate(
      normalizeHookPayload({ taskId: 'task-1', toolName: 'Write', targetPath: 'src/deep/file.ts' }, 'PreToolUse'),
    );
    expect(deniedNested.decision).toBe('deny');
    expect(deniedNested.matchedRuleKeys).toContain('enforce-owned-paths');

    const deniedTraversal = await engine.evaluate(
      normalizeHookPayload({ taskId: 'task-1', toolName: 'Write', targetPath: '../secrets/env' }, 'PreToolUse'),
    );
    expect(deniedTraversal.decision).toBe('deny');

    const deniedAbsEscape = await engine.evaluate(
      normalizeHookPayload({ taskId: 'task-1', toolName: 'Write', targetPath: '/etc/passwd' }, 'PreToolUse'),
    );
    expect(deniedAbsEscape.decision).toBe('deny');
  });

  it('pauses on dangerous shell commands and maps approved/denied/timeout outcomes', async () => {
    const approvedHarness = makeHarness({ waitResult: 'approved' });
    const approved = await approvedHarness.engine.evaluate(
      normalizeHookPayload(
        { taskId: 't1', toolName: 'Bash', command: 'npm install lodash', waitForApprovalMs: 1000 },
        'PreToolUse',
      ),
    );
    expect(approved.decision).toBe('allow');
    expect(approved.approvalId).toBeTruthy();
    expect(approvedHarness.approvals[0]?.kind).toBe('agent-action');
    expect(approvedHarness.approvals[0]?.hookEventId).toBe(approved.event.id);
    expect(approvedHarness.events.some((e) => e.eventType === 'Approval' && e.decision === 'allow')).toBe(true);

    const deniedHarness = makeHarness({ waitResult: 'denied' });
    const denied = await deniedHarness.engine.evaluate(
      normalizeHookPayload(
        { taskId: 't1', toolName: 'Bash', command: 'rm -rf /tmp/foo', waitForApprovalMs: 1000 },
        'PreToolUse',
      ),
    );
    expect(denied.decision).toBe('deny');
    expect(deniedHarness.events.some((e) => e.eventType === 'Approval' && e.decision === 'deny')).toBe(true);

    const timeoutHarness = makeHarness({ waitResult: 'timeout' });
    const timedOut = await timeoutHarness.engine.evaluate(
      normalizeHookPayload(
        { taskId: 't1', toolName: 'Bash', command: 'git push origin main', waitForApprovalMs: 500 },
        'PreToolUse',
      ),
    );
    expect(timedOut.decision).toBe('ask');
    expect(timeoutHarness.events.some((e) => e.eventType === 'Approval' && e.decision === 'ask')).toBe(true);
  });

  it('detects overlapping edits against active sibling tasks and emits Overlap event', async () => {
    const { engine, events, overlapNotices } = makeHarness({
      taskContext: {
        taskId: 'task-a',
        missionId: 'm-1',
        projectId: 'proj-1',
        ownedPaths: ['src/**'],
        activeSiblingTasks: [
          { id: 'task-b-1234', title: 'Auth refactor', ownedPaths: ['src/auth/**'] },
          { id: 'task-c-5678', title: 'Docs', ownedPaths: ['docs/**'] },
        ],
      },
      waitResult: 'timeout',
    });

    const res = await engine.evaluate(
      normalizeHookPayload({ taskId: 'task-a', toolName: 'Edit', targetPath: 'src/auth/login.ts' }, 'PreToolUse'),
    );
    expect(res.decision).toBe('ask');
    expect(res.matchedRuleKeys).toContain('warn-overlapping-edits');
    expect(res.overlappingTaskIds).toEqual(['task-b-1234']);
    expect(events.some((e) => e.eventType === 'Overlap')).toBe(true);
    expect(overlapNotices).toHaveLength(1);
    expect(overlapNotices[0]?.overlappingTaskIds).toEqual(['task-b-1234']);
  });

  it('blocks and redacts leaked secrets on PostToolUse so raw secrets never persist', async () => {
    const jwt = ['eyJ' + 'a'.repeat(14), 'b'.repeat(14), 'c'.repeat(14)].join('.');
    const stripe = 'sk' + '_live_' + '1234567890abcdef1234';
    const dbUrl = 'postgresql://user:' + 'SuperSecret99@host:5432/db';
    const bearer = 'Bearer ' + 'Z'.repeat(30);

    const { engine, events } = makeHarness();
    const res = await engine.evaluate(
      normalizeHookPayload(
        {
          tool_name: 'Bash',
          tool_input: { command: `curl -H "${bearer}"` },
          tool_response: { stdout: `${jwt}\n${stripe}\n${dbUrl}` },
        },
        'PostToolUse',
      ),
    );

    expect(res.decision).toBe('deny');
    expect(res.matchedRuleKeys).toContain('block-leaked-secrets');
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(jwt);
    expect(serialized).not.toContain(stripe);
    expect(serialized).not.toContain('SuperSecret99');
    expect(serialized).not.toContain('Z'.repeat(30));
    expect(serialized).toContain('[redacted]');
  });

  it('triggers verification on Stop when auto-verify-on-stop is enabled', async () => {
    const { engine, verifiedTaskIds } = makeHarness();
    const res = await engine.evaluate(
      normalizeHookPayload({ taskId: 'task-verify-1', summary: 'Finished edits' }, 'Stop'),
    );
    expect(res.decision).toBe('allow');
    expect(res.matchedRuleKeys).toContain('auto-verify-on-stop');
    expect(verifiedTaskIds).toEqual(['task-verify-1']);
  });

  it('flips behavior live when a policy is toggled off', async () => {
    const { engine } = makeHarness();
    const before = await engine.evaluate(
      normalizeHookPayload({ toolName: 'Bash', command: 'npm install express' }, 'PreToolUse'),
    );
    expect(before.decision).toBe('ask');

    engine.updatePolicy('approve-shell-commands', { enabled: false });

    const after = await engine.evaluate(
      normalizeHookPayload({ toolName: 'Bash', command: 'npm install express' }, 'PreToolUse'),
    );
    expect(after.decision).toBe('allow');
  });
});

describe('Claude Code adapter & brief helpers', () => {
  it('normalizes Claude Code HTTP payloads and builds valid settings JSON', () => {
    const normalized = normalizeHookPayload({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-123',
      tool_name: 'Edit',
      tool_input: { file_path: 'src/app.ts', content: 'export const x = 1;' },
      cwd: '/tmp/repo',
    });
    expect(normalized.eventType).toBe('PreToolUse');
    expect(normalized.sessionId).toBe('sess-123');
    expect(normalized.toolName).toBe('Edit');
    expect(normalized.targetPath).toBe('src/app.ts');
    expect(normalized.content).toBe('export const x = 1;');

    const bundle = buildClaudeHookSettings('http://127.0.0.1:4242/', 'proj 1');
    const parsed = JSON.parse(bundle.snippet);
    expect(parsed.hooks.PreToolUse[0].hooks[0].url).toBe(
      'http://127.0.0.1:4242/api/hooks/PreToolUse?projectId=proj%201',
    );
    expect(parsed.hooks.PostToolUse[0].hooks[0].headers['x-forge-agent-token']).toBe('$FORGE_AGENT_TOKEN');
    expect(parsed.hooks.Stop[0].hooks[0].url).toContain('/api/hooks/Stop');

    const { engine } = makeHarness();
    return engine.evaluate(normalized).then((res) => {
      const formatted = formatClaudeHookDecision(res);
      expect((formatted.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('allow');
    });
  });

  it('produces collision-safe session brief names and documents new CLI commands', () => {
    expect(sessionBriefFileName('abcdef12-3456-7890')).toBe('abcdef12.md');
    const brief = buildAgentBrief({
      project: { id: 'p1', name: 'Demo', rootPath: '/r', defaultBranch: 'main', isGitRepo: true, verifyConfig: { typecheckCmd: null, testCmd: null, buildCmd: null, regressionCmd: null, autoVerify: true, autoRepair: true, maxRepairAttempts: 2 }, createdAt: 1, updatedAt: 1 },
      mission: null,
      task: { id: 't1', missionId: 'm1', projectId: 'p1', title: 'Task', description: 'Desc', status: 'running', priority: 'normal', providerId: 'simulator', dependsOn: [], ownedPaths: ['src/**'], acceptanceCriteria: [], worktreeName: null, worktreePath: null, branchName: 'forge/t1', sessionId: 'abcdef12-3456', attempts: 1, maxAttempts: 2, summary: null, error: null, latestVerificationId: null, mergedAt: null, mergedCommit: null, createdAt: 1, updatedAt: 1 },
      allTasks: [],
      context: [],
      messages: [],
      lastVerification: null,
      sessionId: 'abcdef12-3456',
      hookUrl: 'http://127.0.0.1:4242/api/hooks',
    });
    expect(brief).toContain('.forge/agents/abcdef12.md');
    expect(brief).toContain('forge hook');
    expect(brief).toContain('forge handoff');
    expect(brief).toContain('@mentions');
    expect(brief).toContain('FORGE_HOOK_URL');
  });
});

function runNode(scriptPath: string, args: string[], opts: { cwd?: string; env: NodeJS.ProcessEnv }): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: opts.cwd,
      env: opts.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c) => { stdout += String(c); });
    child.stderr?.on('data', (c) => { stderr += String(c); });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

describe('forge CLI & simulator integration', () => {
  it('supports quoted/multi-word --desc with unknown flags, hook, handoff, and inbox --peek', async () => {
    const cliPath = fileURLToPath(new URL('../src/agents/cli.mjs', import.meta.url));
    const received: Array<{ method: string; url: string; body: unknown }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        received.push({ method: req.method ?? '', url: req.url ?? '', body: raw ? JSON.parse(raw) : null });
        res.setHeader('content-type', 'application/json');
        if (req.url?.startsWith('/api/agent/inbox')) {
          res.end(JSON.stringify([]));
        } else if (req.url?.startsWith('/api/hooks/PreToolUse')) {
          res.end(JSON.stringify({ decision: 'allow', reason: 'ok' }));
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const env = { ...process.env, FORGE_API: `http://127.0.0.1:${addr.port}`, FORGE_AGENT_TOKEN: 'fa_test_token_1234567890' };

    try {
      const decide = await runNode(cliPath, ['decide', 'TestRunner', '--desc', 'run', 'node', '--test', 'safely'], { env });
      expect(decide.status).toBe(0);
      expect(received[0]?.body).toEqual({ title: 'TestRunner', body: 'run node --test safely' });

      const peek = await runNode(cliPath, ['inbox', '--peek'], { env });
      expect(peek.status).toBe(0);
      expect(received[1]?.url).toBe('/api/agent/inbox?peek=1');

      const hook = await runNode(cliPath, ['hook', 'PreToolUse', '--tool', 'Write', '--path', 'src/a.ts', '--summary', 'check'], { env });
      expect(hook.status).toBe(0);
      expect(received[2]?.url).toBe('/api/hooks/PreToolUse');
      expect((received[2]?.body as Record<string, unknown>).targetPath).toBe('src/a.ts');

      const handoff = await runNode(cliPath, ['handoff', '--to', 'alice', '--kind', 'human', '--summary', 'Passing baton', '--decisions', 'd1; d2'], { env });
      expect(handoff.status).toBe(0);
      expect(received[3]?.url).toBe('/api/agent/handoff');
      expect(received[3]?.body).toEqual({ toName: 'alice', toKind: 'human', summary: 'Passing baton', decisions: ['d1', 'd2'] });
    } finally {
      server.close();
    }
  });

  it('simulator enforces expectFile bounds and emits PreToolUse/PostToolUse/Stop hooks', async () => {
    const simPath = fileURLToPath(new URL('../src/agents/simulator.mjs', import.meta.url));
    const wt = makeTempDir('forge-sim-');
    mkdirSync(path.join(wt, 'src'), { recursive: true });
    writeFileSync(path.join(wt, 'package.json'), JSON.stringify({ name: 'other-app' }));

    const hooksSeen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/agent/me') {
          res.end(JSON.stringify({
            session: { id: 's1', name: 'Sim' },
            task: {
              id: 'task-sim-1',
              missionId: 'm1',
              projectId: 'p1',
              title: 'Safe task',
              description: 'Verify bounds',
              ownedPaths: ['src/**'],
              attempts: 1,
              maxAttempts: 2,
              acceptanceCriteria: [
                { id: 'c1', text: 'inside', expectFile: 'src/ok.js' },
                { id: 'c2', text: 'escape', expectFile: '../escaped.js' },
                { id: 'c3', text: 'outside scope', expectFile: 'docs/nope.js' },
              ],
            },
          }));
          return;
        }
        if (req.url?.startsWith('/api/hooks/')) {
          hooksSeen.push({ url: req.url, body });
          res.end(JSON.stringify({ decision: req.url.endsWith('PreToolUse') && body.command ? 'deny' : 'allow', reason: 'test' }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    try {
      const run = await runNode(simPath, [], {
        cwd: wt,
        env: { ...process.env, FORGE_HOST_URL: `http://127.0.0.1:${addr.port}`, FORGE_AGENT_TOKEN: 'fa_sim_token_1234567890' },
      });
      expect(run.status).toBe(0);
      expect(existsSync(path.join(wt, 'src', 'ok.js'))).toBe(true);
      expect(existsSync(path.join(path.dirname(wt), 'escaped.js'))).toBe(false);
      expect(existsSync(path.join(wt, 'docs', 'nope.js'))).toBe(false);
      expect(hooksSeen.some((h) => h.url === '/api/hooks/PreToolUse')).toBe(true);
      expect(hooksSeen.some((h) => h.url === '/api/hooks/PreToolUse' && typeof h.body.command === 'string' && typeof h.body.waitForApprovalMs === 'number')).toBe(true);
      expect(hooksSeen.some((h) => h.url === '/api/hooks/PostToolUse')).toBe(true);
      expect(hooksSeen.some((h) => h.url === '/api/hooks/Stop')).toBe(true);
    } finally {
      server.close();
    }
  });
});
