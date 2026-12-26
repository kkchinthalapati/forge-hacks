import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ApiWireFormat } from '@forge/protocol';
import { listScopedFiles, parseRelative, PathError, readScopedFile, resolveInside } from '../fs/pathGuard.ts';
import { buildAgentEnv, redactText } from './redact.ts';

const DEFAULT_MAX_TURNS = 16;
const DEFAULT_HTTP_TIMEOUT_MS = 60_000;
const DEFAULT_CMD_TIMEOUT_MS = 30_000;
const MAX_TOOL_OUTPUT_CHARS = 16_000;
const BLOCKED_INTERNAL_SEGMENTS = new Set(['.git', '.forge', 'node_modules']);

export interface ApiAgentRunnerUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  model: string;
}

export interface ApiAgentRunnerInput {
  providerId: string;
  wireFormat: ApiWireFormat;
  baseUrl: string;
  model: string;
  apiKey: string | null;
  cwd: string;
  briefMarkdown: string;
  oneLinePrompt: string;
  maxTurns?: number;
  httpTimeoutMs?: number;
  cmdTimeoutMs?: number;
  redactLiterals?: readonly string[];
  fetchFn?: typeof fetch;
  signal: AbortSignal;
  onOutput: (chunk: string) => void;
  onUsage?: (usage: ApiAgentRunnerUsage) => void;
}

export interface ApiAgentRunnerResult {
  exitCode: number;
  summary: string | null;
  usage: ApiAgentRunnerUsage;
  turns: number;
}

interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface LlmTurnResult {
  text: string;
  toolCalls: ToolCall[];
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

const TOOL_SPECS = [
  {
    name: 'list_files',
    description: 'List files and directories inside the task worktree (optional relative subdirectory).',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Optional relative directory path inside the worktree.' },
      },
      required: [],
    },
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file inside the task worktree.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside the worktree.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a UTF-8 text file inside the task worktree.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside the worktree.' },
        content: { type: 'string', description: 'Full UTF-8 file contents to write.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'run_command',
    description: 'Run a shell command inside the task worktree (e.g., tests, typecheck, build) with stripped host secrets.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute inside the worktree.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'finish_task',
    description: 'Call this when the task implementation and checks are complete to finish with a concise summary.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Concise summary of changes made and verification performed.' },
      },
      required: ['summary'],
    },
  },
] as const;

function buildSystemPrompt(): string {
  return [
    'You are an autonomous software engineering agent operating inside an isolated Git worktree for FORGE.',
    'Use the provided tools (list_files, read_file, write_file, run_command, finish_task) to inspect the repo, make scoped edits, run checks, and finish.',
    'Rules:',
    '- Stay strictly within the task worktree and owned file paths described in the brief.',
    '- Never read or write .git, .forge, or paths outside the worktree.',
    '- Run relevant tests/checks with run_command when appropriate.',
    '- When done, ALWAYS call finish_task(summary) with a concise summary of your work.',
  ].join('\n');
}

function safeJsonParse(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function killChild(child: ChildProcess): void {
  try {
    if (process.platform !== 'win32' && child.pid) {
      process.kill(-child.pid, 'SIGKILL');
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    try {
      child.kill();
    } catch {
      // Ignore if already exited
    }
  }
}

function runWorktreeCommand(
  cwd: string,
  command: string,
  timeoutMs: number,
  signal: AbortSignal,
  redactLiterals: readonly string[],
): Promise<{ exitCode: number; output: string }> {
  if (signal.aborted) {
    return Promise.resolve({ exitCode: 130, output: 'Aborted.' });
  }
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: buildAgentEnv(process.env, { CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const chunks: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    let aborted = false;

    const push = (buf: Buffer) => {
      if (size >= MAX_TOOL_OUTPUT_CHARS) return;
      const slice = buf.subarray(0, MAX_TOOL_OUTPUT_CHARS - size);
      chunks.push(slice);
      size += slice.length;
    };

    child.stdout?.on('data', push);
    child.stderr?.on('data', push);

    const onAbort = () => {
      aborted = true;
      killChild(child);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killChild(child);
    }, timeoutMs);
    timer.unref?.();

    const finish = (exitCode: number, extraNote?: string) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      const text = redactText(Buffer.concat(chunks).toString('utf8'), redactLiterals);
      resolve({
        exitCode,
        output: extraNote ? `${text}\n${extraNote}`.trim() : text,
      });
    };

    child.on('error', (err) => {
      finish(1, redactText(err.message, redactLiterals));
    });
    child.on('close', (code) => {
      if (aborted) finish(130, '[command aborted]');
      else if (timedOut) finish(124, '[command timed out]');
      else finish(code ?? 1);
    });
  });
}

async function executeWorktreeTool(
  cwd: string,
  call: ToolCall,
  cmdTimeoutMs: number,
  signal: AbortSignal,
  redactLiterals: readonly string[],
): Promise<{ ok: boolean; output: string; finishedSummary?: string }> {
  try {
    if (call.name === 'list_files') {
      const dir = typeof call.args.dir === 'string' && call.args.dir.trim() ? call.args.dir.trim() : null;
      const targetRoot = dir ? await resolveInside(cwd, dir) : cwd;
      const entries = await listScopedFiles(targetRoot, { maxEntries: 250 });
      const lines = entries.map((e) => (e.kind === 'dir' ? `${e.path}/` : `${e.path} (${e.size}B)`));
      return { ok: true, output: lines.length ? lines.join('\n') : '(empty directory)' };
    }

    if (call.name === 'read_file') {
      const rel = call.args.path;
      if (typeof rel !== 'string' || !rel.trim()) {
        return { ok: false, output: 'Error: path is required.' };
      }
      const res = await readScopedFile(cwd, rel, { maxBytes: MAX_TOOL_OUTPUT_CHARS });
      if (res.binary) {
        return { ok: false, output: `Error: ${res.path} is a binary file.` };
      }
      return {
        ok: true,
        output: res.truncated ? `${res.content}\n[truncated]` : res.content,
      };
    }

    if (call.name === 'write_file') {
      const rel = call.args.path;
      const content = call.args.content;
      if (typeof rel !== 'string' || !rel.trim()) {
        return { ok: false, output: 'Error: path is required.' };
      }
      if (typeof content !== 'string') {
        return { ok: false, output: 'Error: content must be a string.' };
      }
      const segments = parseRelative(rel);
      if (segments.length === 0) {
        throw new PathError('File path must not be empty');
      }
      if (segments.some((s) => BLOCKED_INTERNAL_SEGMENTS.has(s))) {
        throw new PathError('Access to internal directory is not allowed');
      }
      const abs = await resolveInside(cwd, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      const rechecked = await resolveInside(cwd, rel);
      await writeFile(rechecked, content, 'utf8');
      return { ok: true, output: `Wrote ${segments.join('/')} (${Buffer.byteLength(content, 'utf8')} bytes).` };
    }

    if (call.name === 'run_command') {
      const command = call.args.command;
      if (typeof command !== 'string' || !command.trim()) {
        return { ok: false, output: 'Error: command is required.' };
      }
      const res = await runWorktreeCommand(cwd, command.trim(), cmdTimeoutMs, signal, redactLiterals);
      return {
        ok: res.exitCode === 0,
        output: `exitCode=${res.exitCode}\n${res.output}`.slice(0, MAX_TOOL_OUTPUT_CHARS),
      };
    }

    if (call.name === 'finish_task') {
      const summary = typeof call.args.summary === 'string' && call.args.summary.trim()
        ? call.args.summary.trim()
        : 'Task completed.';
      return { ok: true, output: `Task finished: ${summary}`, finishedSummary: summary };
    }

    return { ok: false, output: `Unknown tool: ${call.name}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, output: `Tool error: ${redactText(msg, redactLiterals)}` };
  }
}

function createTurnSignal(parent: AbortSignal, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parent.reason ?? new Error('Aborted'));
  if (parent.aborted) {
    controller.abort(parent.reason ?? new Error('Aborted'));
  } else {
    parent.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error(`API request timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent.removeEventListener('abort', onParentAbort);
    },
  };
}

async function callOpenAiTurn(
  input: ApiAgentRunnerInput,
  messages: Array<Record<string, unknown>>,
): Promise<LlmTurnResult> {
  const fetchFn = input.fetchFn ?? fetch;
  const url = `${input.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (input.apiKey) {
    headers.Authorization = `Bearer ${input.apiKey}`;
  }
  if (input.providerId === 'openrouter-api') {
    headers['X-Title'] = 'FORGE';
  }
  const { signal, cleanup } = createTurnSignal(input.signal, input.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        model: input.model,
        messages,
        tools: TOOL_SPECS.map((t) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          },
        })),
        tool_choice: 'auto',
      }),
    });
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${rawText.slice(0, 400)}`);
    }
    const data = JSON.parse(rawText) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
    };
    const msg = data.choices?.[0]?.message;
    const text = typeof msg?.content === 'string' ? msg.content : '';
    const toolCalls: ToolCall[] = (msg?.tool_calls ?? [])
      .filter((tc) => Boolean(tc.function?.name))
      .map((tc, idx) => ({
        id: tc.id || `call_${idx}`,
        name: tc.function!.name!,
        args: safeJsonParse(tc.function?.arguments),
      }));
    const inputTokens = typeof data.usage?.prompt_tokens === 'number' ? data.usage.prompt_tokens : null;
    const outputTokens = typeof data.usage?.completion_tokens === 'number' ? data.usage.completion_tokens : null;
    const totalTokens =
      typeof data.usage?.total_tokens === 'number'
        ? data.usage.total_tokens
        : (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
    return { text, toolCalls, inputTokens, outputTokens, totalTokens };
  } finally {
    cleanup();
  }
}

async function callAnthropicTurn(
  input: ApiAgentRunnerInput,
  systemPrompt: string,
  messages: Array<Record<string, unknown>>,
): Promise<LlmTurnResult> {
  const fetchFn = input.fetchFn ?? fetch;
  const url = `${input.baseUrl.replace(/\/+$/, '')}/messages`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
  };
  if (input.apiKey) {
    headers['x-api-key'] = input.apiKey;
  }
  const { signal, cleanup } = createTurnSignal(input.signal, input.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        model: input.model,
        max_tokens: 4096,
        system: systemPrompt,
        messages,
        tools: TOOL_SPECS.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.parameters,
        })),
      }),
    });
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${rawText.slice(0, 400)}`);
    }
    const data = JSON.parse(rawText) as {
      content?: Array<{
        type?: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
      };
    };
    const blocks = data.content ?? [];
    const text = blocks
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text!)
      .join('\n');
    const toolCalls: ToolCall[] = blocks
      .filter((b) => b.type === 'tool_use' && typeof b.name === 'string')
      .map((b, idx) => ({
        id: b.id || `toolu_${idx}`,
        name: b.name!,
        args: safeJsonParse(b.input),
      }));
    const inputTokens = typeof data.usage?.input_tokens === 'number' ? data.usage.input_tokens : null;
    const outputTokens = typeof data.usage?.output_tokens === 'number' ? data.usage.output_tokens : null;
    const totalTokens = inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null;
    return { text, toolCalls, inputTokens, outputTokens, totalTokens };
  } finally {
    cleanup();
  }
}

async function callGeminiTurn(
  input: ApiAgentRunnerInput,
  systemPrompt: string,
  contents: Array<Record<string, unknown>>,
): Promise<LlmTurnResult> {
  const fetchFn = input.fetchFn ?? fetch;
  const base = input.baseUrl.replace(/\/+$/, '');
  const keyParam = input.apiKey ? `?key=${encodeURIComponent(input.apiKey)}` : '';
  const url = `${base}/models/${encodeURIComponent(input.model)}:generateContent${keyParam}`;
  const { signal, cleanup } = createTurnSignal(input.signal, input.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        tools: [
          {
            functionDeclarations: TOOL_SPECS.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            })),
          },
        ],
      }),
    });
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${rawText.slice(0, 400)}`);
    }
    const data = JSON.parse(rawText) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name?: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
      };
    };
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .filter((p) => typeof p.text === 'string')
      .map((p) => p.text!)
      .join('\n');
    const toolCalls: ToolCall[] = parts
      .filter((p) => Boolean(p.functionCall?.name))
      .map((p, idx) => ({
        id: `gemini_call_${idx}`,
        name: p.functionCall!.name!,
        args: safeJsonParse(p.functionCall?.args),
      }));
    const inputTokens = typeof data.usageMetadata?.promptTokenCount === 'number' ? data.usageMetadata.promptTokenCount : null;
    const outputTokens = typeof data.usageMetadata?.candidatesTokenCount === 'number' ? data.usageMetadata.candidatesTokenCount : null;
    const totalTokens =
      typeof data.usageMetadata?.totalTokenCount === 'number'
        ? data.usageMetadata.totalTokenCount
        : (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
    return { text, toolCalls, inputTokens, outputTokens, totalTokens };
  } finally {
    cleanup();
  }
}

export async function runApiAgentLoop(input: ApiAgentRunnerInput): Promise<ApiAgentRunnerResult> {
  const maxTurns = Math.max(1, Math.min(40, input.maxTurns ?? DEFAULT_MAX_TURNS));
  const cmdTimeoutMs = input.cmdTimeoutMs ?? DEFAULT_CMD_TIMEOUT_MS;
  const redactLiterals = [
    ...(input.redactLiterals ?? []),
    ...(input.apiKey && input.apiKey.length >= 6 ? [input.apiKey] : []),
  ];
  const emit = (line: string) => {
    input.onOutput(redactText(line, redactLiterals));
  };

  let accIn: number | null = null;
  let accOut: number | null = null;
  let accTotal: number | null = null;
  const addUsage = (turn: LlmTurnResult) => {
    if (turn.inputTokens !== null) accIn = (accIn ?? 0) + turn.inputTokens;
    if (turn.outputTokens !== null) accOut = (accOut ?? 0) + turn.outputTokens;
    if (turn.totalTokens !== null) accTotal = (accTotal ?? 0) + turn.totalTokens;
  };
  const currentUsage = (): ApiAgentRunnerUsage => ({
    inputTokens: accIn,
    outputTokens: accOut,
    totalTokens: accTotal ?? (accIn !== null && accOut !== null ? accIn + accOut : null),
    model: input.model,
  });

  const systemPrompt = buildSystemPrompt();
  const userPrompt = `${input.oneLinePrompt}\n\n---\n\n${input.briefMarkdown}`;

  const openAiMessages: Array<Record<string, unknown>> = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
  const anthropicMessages: Array<Record<string, unknown>> = [
    { role: 'user', content: userPrompt },
  ];
  const geminiContents: Array<Record<string, unknown>> = [
    { role: 'user', parts: [{ text: userPrompt }] },
  ];

  emit(`[api-runner] Starting ${input.providerId} (${input.wireFormat}, model=${input.model})\n`);

  let turns = 0;
  try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      if (input.signal.aborted) {
        emit('[api-runner] Session stopped by user.\n');
        const usage = currentUsage();
        input.onUsage?.(usage);
        return { exitCode: 130, summary: null, usage, turns };
      }

      turns = turn;
      let res: LlmTurnResult;
      if (input.wireFormat === 'openai') {
        res = await callOpenAiTurn(input, openAiMessages);
      } else if (input.wireFormat === 'anthropic') {
        res = await callAnthropicTurn(input, systemPrompt, anthropicMessages);
      } else {
        res = await callGeminiTurn(input, systemPrompt, geminiContents);
      }

      addUsage(res);

      if (res.text.trim()) {
        emit(`[turn ${turn}] ${res.text.trim()}\n`);
      }

      if (res.toolCalls.length === 0) {
        const summary = res.text.trim() || 'Completed API agent run.';
        emit(`[api-runner] Completed in ${turn} turn(s).\n`);
        const usage = currentUsage();
        input.onUsage?.(usage);
        return { exitCode: 0, summary, usage, turns };
      }

      // Append assistant message with tool calls to conversation history
      if (input.wireFormat === 'openai') {
        openAiMessages.push({
          role: 'assistant',
          content: res.text || null,
          tool_calls: res.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.args) },
          })),
        });
      } else if (input.wireFormat === 'anthropic') {
        const blocks: Array<Record<string, unknown>> = [];
        if (res.text) blocks.push({ type: 'text', text: res.text });
        for (const tc of res.toolCalls) {
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args });
        }
        anthropicMessages.push({ role: 'assistant', content: blocks });
      } else {
        const parts: Array<Record<string, unknown>> = [];
        if (res.text) parts.push({ text: res.text });
        for (const tc of res.toolCalls) {
          parts.push({ functionCall: { name: tc.name, args: tc.args } });
        }
        geminiContents.push({ role: 'model', parts });
      }

      const anthropicResults: Array<Record<string, unknown>> = [];
      const geminiResultParts: Array<Record<string, unknown>> = [];
      let finishedSummary: string | null = null;

      for (const tc of res.toolCalls) {
        if (input.signal.aborted) {
          emit('[api-runner] Session stopped by user.\n');
          const usage = currentUsage();
          input.onUsage?.(usage);
          return { exitCode: 130, summary: null, usage, turns };
        }
        emit(`[tool:${tc.name}] ${JSON.stringify(tc.args).slice(0, 240)}\n`);
        const outcome = await executeWorktreeTool(input.cwd, tc, cmdTimeoutMs, input.signal, redactLiterals);
        emit(`[tool:${tc.name}:result] ${outcome.ok ? 'ok' : 'error'} (${outcome.output.length} chars)\n`);

        if (outcome.finishedSummary) {
          finishedSummary = outcome.finishedSummary;
        }

        if (input.wireFormat === 'openai') {
          openAiMessages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: outcome.output,
          });
        } else if (input.wireFormat === 'anthropic') {
          anthropicResults.push({
            type: 'tool_result',
            tool_use_id: tc.id,
            content: outcome.output,
            is_error: !outcome.ok,
          });
        } else {
          geminiResultParts.push({
            functionResponse: {
              name: tc.name,
              response: { ok: outcome.ok, output: outcome.output },
            },
          });
        }
      }

      if (finishedSummary !== null) {
        emit(`[api-runner] Finished: ${finishedSummary}\n`);
        const usage = currentUsage();
        input.onUsage?.(usage);
        return { exitCode: 0, summary: finishedSummary, usage, turns };
      }

      if (input.wireFormat === 'anthropic') {
        anthropicMessages.push({ role: 'user', content: anthropicResults });
      } else if (input.wireFormat === 'gemini') {
        geminiContents.push({ role: 'user', parts: geminiResultParts });
      }
    }

    emit(`[api-runner] Reached max turns (${maxTurns}) without calling finish_task.\n`);
    const usage = currentUsage();
    input.onUsage?.(usage);
    return { exitCode: 1, summary: null, usage, turns };
  } catch (err) {
    const usage = currentUsage();
    input.onUsage?.(usage);
    if (input.signal.aborted) {
      emit('[api-runner] Aborted.\n');
      return { exitCode: 130, summary: null, usage, turns };
    }
    const msg = err instanceof Error ? err.message : String(err);
    emit(`[api-runner error] ${msg}\n`);
    return { exitCode: 1, summary: null, usage, turns };
  }
}
