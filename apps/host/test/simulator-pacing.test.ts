import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApprovalRequest, ApprovalStatus, HookEvent, HookPolicy } from '@forge/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HookEngine,
  formatPolicyDefaults,
  normalizeHookPayload,
  type HookApprovalInput,
} from '../src/hooks/index.ts';
import { SessionManager } from '../src/runtime/sessionManager.ts';

const SIMULATOR_PATH = fileURLToPath(new URL('../src/agents/simulator.mjs', import.meta.url));

const temps: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function runSimulator(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string; elapsedMs: number }> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SIMULATOR_PATH], {
      cwd,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('close', (status) => {
      resolve({ status, stdout, stderr, elapsedMs: Date.now() - startedAt });
    });
  });
}

interface SimulatorHookServer {
  url: string;
  approvals: ApprovalRequest[];
  hookRequests: Array<{ eventType: string; body: Record<string, unknown> }>;
  doneCalls: number;
  resolveApproval: (approvalId: string, status: ApprovalStatus) => void;
  close: () => Promise<void>;
}

async function startSimulatorHookServer(options?: {
  onApprovalCreated?: (approval: ApprovalRequest, resolveApproval: (id: string, status: ApprovalStatus) => void) => void;
}): Promise<SimulatorHookServer> {
  const policies: HookPolicy[] = formatPolicyDefaults('proj-sim');
  const events: HookEvent[] = [];
  const approvals: ApprovalRequest[] = [];
  const hookRequests: Array<{ eventType: string; body: Record<string, unknown> }> = [];
  let doneCalls = 0;

  const pendingWaiters = new Map<string, (status: ApprovalStatus | 'timeout') => void>();

  const resolveApproval = (approvalId: string, status: ApprovalStatus) => {
    const target = approvals.find((a) => a.id === approvalId);
    if (target) {
      target.status = status;
      target.decidedAt = Date.now();
    }
    const waiter = pendingWaiters.get(approvalId);
    if (waiter) {
      pendingWaiters.delete(approvalId);
      waiter(status);
    }
  };

  const engine = new HookEngine({
    getPolicies: () => policies.map((p) => ({ ...p })),
    updatePolicy: (ruleKey) => {
      const found = policies.find((p) => p.ruleKey === ruleKey);
      if (!found) throw new Error(`Unknown policy: ${ruleKey}`);
      return { ...found };
    },
    getTaskContext: (taskId) => ({
      taskId,
      missionId: 'mission-sim',
      projectId: 'proj-sim',
      title: 'Pacing test task',
      ownedPaths: ['src/**'],
      activeSiblingTasks: [],
    }),
    saveEvent: (event) => {
      events.push(event);
      return event;
    },
    createApproval: (req: HookApprovalInput) => {
      const approval: ApprovalRequest = {
        id: randomUUID(),
        projectId: req.projectId ?? 'proj-sim',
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
      options?.onApprovalCreated?.(approval, resolveApproval);
      return approval;
    },
    waitForApproval: (approvalId, timeoutMs) =>
      new Promise<ApprovalStatus | 'timeout'>((resolve) => {
        const existing = approvals.find((a) => a.id === approvalId);
        if (existing && existing.status !== 'pending') {
          resolve(existing.status);
          return;
        }
        const timer = setTimeout(() => {
          pendingWaiters.delete(approvalId);
          resolve('timeout');
        }, timeoutMs);
        pendingWaiters.set(approvalId, (status) => {
          clearTimeout(timer);
          resolve(status);
        });
      }),
    emitEvent: () => {},
  });

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      res.setHeader('content-type', 'application/json');

      if (req.url === '/api/agent/me') {
        res.end(
          JSON.stringify({
            session: { id: 'sess-sim-1', name: 'Simulator' },
            task: {
              id: 'task-pacing-1',
              missionId: 'mission-sim',
              projectId: 'proj-sim',
              title: 'Pacing test task',
              description: 'Verify demo approval pacing',
              ownedPaths: ['src/**'],
              attempts: 1,
              maxAttempts: 2,
              acceptanceCriteria: [],
            },
          }),
        );
        return;
      }

      if (req.url === '/api/agent/done') {
        doneCalls += 1;
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.url?.startsWith('/api/hooks/')) {
        const eventType = req.url.slice('/api/hooks/'.length).split('?')[0] ?? 'PreToolUse';
        hookRequests.push({ eventType, body });
        const normalized = normalizeHookPayload(body, eventType as 'PreToolUse' | 'PostToolUse' | 'Stop');
        const decision = await engine.evaluate(normalized);
        res.end(JSON.stringify(decision));
        return;
      }

      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };

  return {
    url: `http://127.0.0.1:${addr.port}`,
    approvals,
    hookRequests,
    get doneCalls() {
      return doneCalls;
    },
    resolveApproval,
    close: () =>
      new Promise<void>((resolve) => {
        for (const [, waiter] of pendingWaiters) waiter('timeout');
        pendingWaiters.clear();
        server.close(() => resolve());
      }),
  };
}

describe('Simulator demo pacing & live Needs-You approval flow', () => {
  it('completes unattended within the short configured grace window while still emitting Needs-You approval', async () => {
    const wt = makeTempDir('forge-sim-unattended-');
    mkdirSync(path.join(wt, 'src'), { recursive: true });
    writeFileSync(path.join(wt, 'package.json'), JSON.stringify({ name: 'pacing-app' }));

    const srv = await startSimulatorHookServer();
    try {
      const result = await runSimulator(wt, {
        ...process.env,
        FORGE_HOST_URL: srv.url,
        FORGE_AGENT_TOKEN: 'sim-test-token-unattended',
        FORGE_SIMULATOR_APPROVAL_WAIT_MS: '400',
      });

      expect(result.status).toBe(0);
      expect(srv.doneCalls).toBe(1);

      const shellHook = srv.hookRequests.find(
        (h) => h.eventType === 'PreToolUse' && typeof h.body.command === 'string',
      );
      expect(shellHook).toBeDefined();
      expect(shellHook?.body.command).toBe('npm install --dry-run');
      expect(shellHook?.body.waitForApprovalMs).toBe(400);

      // Needs-You approval request was created so the UI banner appears.
      expect(srv.approvals).toHaveLength(1);
      expect(srv.approvals[0]?.status).toBe('pending');

      // Finished rapidly after the 400ms grace window (well under 8s, not 20s/45s).
      expect(result.elapsedMs).toBeGreaterThanOrEqual(350);
      expect(result.elapsedMs).toBeLessThan(8_000);
      expect(result.stdout).toContain('grace window (400ms) elapsed');
      expect(srv.hookRequests.some((h) => h.eventType === 'Stop')).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it('unblocks and continues immediately when approved live without waiting for the timer', async () => {
    const wt = makeTempDir('forge-sim-live-');
    mkdirSync(path.join(wt, 'src'), { recursive: true });
    writeFileSync(path.join(wt, 'package.json'), JSON.stringify({ name: 'pacing-app' }));

    let approvalTriggeredAt = 0;
    const srv = await startSimulatorHookServer({
      onApprovalCreated: (approval, resolveApproval) => {
        approvalTriggeredAt = Date.now();
        setTimeout(() => {
          resolveApproval(approval.id, 'approved');
        }, 150);
      },
    });

    try {
      const result = await runSimulator(wt, {
        ...process.env,
        FORGE_HOST_URL: srv.url,
        FORGE_AGENT_TOKEN: 'sim-test-token-live',
        FORGE_SIMULATOR_APPROVAL_WAIT_MS: '10000',
      });

      expect(result.status).toBe(0);
      expect(srv.doneCalls).toBe(1);
      expect(approvalTriggeredAt).toBeGreaterThan(0);

      const shellHook = srv.hookRequests.find(
        (h) => h.eventType === 'PreToolUse' && typeof h.body.command === 'string',
      );
      expect(shellHook?.body.waitForApprovalMs).toBe(10_000);

      expect(srv.approvals).toHaveLength(1);
      expect(srv.approvals[0]?.status).toBe('approved');

      // Must unblock immediately upon live approval rather than waiting for the 10s timer.
      expect(result.elapsedMs).toBeLessThan(8_000);
      expect(result.stdout).toContain('shell command approved by hook/human: npm install --dry-run');
      expect(srv.hookRequests.some((h) => h.eventType === 'Stop')).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it('defaults to a 20000ms grace window and forwards FORGE_SIMULATOR_APPROVAL_WAIT_MS via SessionManager', async () => {
    const wt = makeTempDir('forge-sim-default-');
    mkdirSync(path.join(wt, 'src'), { recursive: true });
    writeFileSync(path.join(wt, 'package.json'), JSON.stringify({ name: 'pacing-app' }));

    // 1. Default value check (unset env -> 20000ms), approved immediately so test stays fast.
    const srvDefault = await startSimulatorHookServer({
      onApprovalCreated: (approval, resolveApproval) => {
        setTimeout(() => resolveApproval(approval.id, 'approved'), 50);
      },
    });
    try {
      const cleanEnv = { ...process.env };
      delete cleanEnv.FORGE_SIMULATOR_APPROVAL_WAIT_MS;
      const result = await runSimulator(wt, {
        ...cleanEnv,
        FORGE_HOST_URL: srvDefault.url,
        FORGE_AGENT_TOKEN: 'sim-test-token-default',
      });
      expect(result.status).toBe(0);
      const shellHook = srvDefault.hookRequests.find(
        (h) => h.eventType === 'PreToolUse' && typeof h.body.command === 'string',
      );
      expect(shellHook?.body.waitForApprovalMs).toBe(20_000);
    } finally {
      await srvDefault.close();
    }

    // 2. SessionManager forwards FORGE_SIMULATOR_APPROVAL_WAIT_MS to simulator sessions.
    const prevWait = process.env.FORGE_SIMULATOR_APPROVAL_WAIT_MS;
    process.env.FORGE_SIMULATOR_APPROVAL_WAIT_MS = '350';
    const srvMgr = await startSimulatorHookServer();
    const manager = new SessionManager();
    try {
      const exitPromise = new Promise<number | null>((resolve) => {
        manager.once('exit', (_session, code) => resolve(code));
      });
      manager.start({
        projectId: 'proj-sim',
        missionId: 'mission-sim',
        taskId: 'task-pacing-1',
        name: 'Sim Pacing',
        providerId: 'simulator',
        cwd: wt,
        worktreeName: null,
        branchName: 'forge/pacing',
        briefMarkdown: '# Brief',
        oneLinePrompt: 'Run pacing check',
        agentToken: 'sim-test-token-mgr',
        apiUrl: srvMgr.url,
        binDir: wt,
      });
      const exitCode = await exitPromise;
      expect(exitCode).toBe(0);
      const shellHook = srvMgr.hookRequests.find(
        (h) => h.eventType === 'PreToolUse' && typeof h.body.command === 'string',
      );
      expect(shellHook?.body.waitForApprovalMs).toBe(350);
    } finally {
      manager.stopAll();
      if (prevWait === undefined) delete process.env.FORGE_SIMULATOR_APPROVAL_WAIT_MS;
      else process.env.FORGE_SIMULATOR_APPROVAL_WAIT_MS = prevWait;
      await srvMgr.close();
    }
  });
});
