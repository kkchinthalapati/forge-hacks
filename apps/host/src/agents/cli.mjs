#!/usr/bin/env node
// Scoped `forge` CLI placed on every agent session's PATH.
// Communicates solely with /api/agent/* using the per-session fa_ token.
// Never exposes user tokens, files outside worktree, or destructive git operations.

const API = process.env.FORGE_API || process.env.FORGE_HOST_URL;
const HOOK_URL = process.env.FORGE_HOOK_URL;
const TOKEN = process.env.FORGE_AGENT_TOKEN;

const HELP = `forge - coordinate with FORGE, teammates, and humans

  forge context                         Show your scoped task brief
  forge whoami                          Show your session identity and task
  forge agents                          List active agents in the project
  forge tasks                           List tasks in the project
  forge send <to> <text...> [--kind k]  Send a message (to: human|all|taskId|sessionId; supports @mentions)
  forge inbox [--peek]                  Check incoming messages and repair feedback
  forge done <summary...>               Report your work complete (triggers verification)
  forge blocked <reason...>             Report a blocker to humans
  forge decide <title...> --desc <text> Record a project decision in shared context
  forge hook <PreToolUse|PostToolUse|Stop> [--tool X] [--path X] [--cmd X] [--summary X] [--content X] [--wait-ms N]
                                        Evaluate a live FORGE hook (exit 0=allow, 2=deny, 3=ask)
  forge handoff --to <name> [--kind human|agent] --summary <text> [--decisions <text>]
                                        Pass the baton with summary and decisions
`;

const BOOLEAN_FLAGS = new Set(['peek']);
const KNOWN_FLAGS = new Set([
  'peek',
  'kind',
  'desc',
  'tool',
  'path',
  'cmd',
  'summary',
  'content',
  'wait-ms',
  'to',
  'decisions',
]);

function fail(msg, code = 1) {
  process.stderr.write(`forge: ${msg}\n`);
  process.exit(code);
}

function isKnownFlagToken(token) {
  if (!token || !token.startsWith('--')) return false;
  const raw = token.slice(2);
  const eq = raw.indexOf('=');
  const name = eq === -1 ? raw : raw.slice(0, eq);
  return KNOWN_FLAGS.has(name);
}

function parse(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }
      const k = a.slice(2);
      if (BOOLEAN_FLAGS.has(k)) {
        flags[k] = true;
      } else if (k === 'desc') {
        const next = argv[i + 1];
        if (next === undefined || isKnownFlagToken(next)) {
          flags[k] = '';
        } else if (/\s/.test(next)) {
          // Quoted multi-word description passed as a single token: preserve verbatim (even if it contains --flags).
          flags[k] = argv[++i];
        } else {
          // Unquoted multi-word description: stop only at known forge CLI flags, not arbitrary --tokens like --test.
          const parts = [];
          while (i + 1 < argv.length && argv[i + 1] !== '--' && !isKnownFlagToken(argv[i + 1])) {
            parts.push(argv[++i]);
          }
          flags[k] = parts.join(' ').trim();
        }
      } else if (KNOWN_FLAGS.has(k)) {
        flags[k] = argv[++i] ?? '';
      } else {
        // Unknown --flag stays untouched as positional text if unparsed
        rest.push(a);
      }
    } else {
      rest.push(a);
    }
  }
  return { flags, rest };
}

function normalizeHookEvent(raw) {
  if (!raw) return null;
  switch (String(raw).toLowerCase()) {
    case 'pretooluse':
    case 'pre_tool_use':
      return 'PreToolUse';
    case 'posttooluse':
    case 'post_tool_use':
      return 'PostToolUse';
    case 'stop':
      return 'Stop';
    default:
      return null;
  }
}

async function call(method, route, body, timeoutMs = 10_000, fullUrl = null) {
  const url = fullUrl ?? (API ? API.replace(/\/+$/, '') + route : null);
  if (!url || !TOKEN) fail('FORGE_API (or FORGE_HOST_URL) and FORGE_AGENT_TOKEN are not set.');
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { 'x-forge-agent-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    fail(`cannot reach FORGE host at ${url}: ${err?.message ?? err}`);
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try { msg = JSON.parse(text).error ?? text; } catch {}
    fail(msg || `HTTP ${res.status}`);
  }
  return (res.headers.get('content-type') ?? '').includes('json') ? JSON.parse(text) : text;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const { flags, rest } = parse(args);
  const text = rest.join(' ').trim();
  switch (cmd) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      return void process.stdout.write(HELP);
    case 'context':
      return void process.stdout.write(String(await call('GET', '/api/agent/context')));
    case 'whoami': {
      const me = await call('GET', '/api/agent/me');
      const session = me?.session;
      console.log(session ? `${session.name} (${session.id.slice(0, 8)})` : 'Unknown session');
      console.log(me?.task ? `Task: ${me.task.title} [${me.task.status}]` : 'No task assigned.');
      return;
    }
    case 'agents': {
      const list = await call('GET', '/api/agent/agents');
      for (const a of list) console.log(`${a.id.slice(0, 8)}  ${a.state.padEnd(16)} ${a.name}  [${a.branchName ?? '-'}]`);
      return;
    }
    case 'tasks': {
      const list = await call('GET', '/api/agent/tasks');
      for (const t of list) console.log(`${t.id.slice(0, 8)}  ${t.status.padEnd(16)} ${t.title}`);
      return;
    }
    case 'send': {
      const [to, ...words] = rest;
      if (!to || !words.length) fail('usage: forge send <to> <text...>', 2);
      await call('POST', '/api/agent/send', { to, kind: flags.kind || 'message', body: words.join(' ') });
      return console.log('Sent.');
    }
    case 'inbox': {
      const list = await call('GET', `/api/agent/inbox${flags.peek ? '?peek=1' : ''}`);
      if (!list.length) return console.log('Inbox empty.');
      for (const m of list) console.log(`[${m.kind}] ${m.fromName}: ${m.body}`);
      return;
    }
    case 'done':
      if (!text) fail('usage: forge done <summary...>', 2);
      await call('POST', '/api/agent/done', { summary: text });
      return console.log('Reported complete. Independent verification queued.');
    case 'blocked':
      if (!text) fail('usage: forge blocked <reason...>', 2);
      await call('POST', '/api/agent/blocked', { reason: text });
      return console.log('Blocker reported.');
    case 'decide':
      if (!text || !flags.desc) fail('usage: forge decide <title...> --desc <text>', 2);
      await call('POST', '/api/agent/decide', { title: text, body: flags.desc });
      return console.log('Decision recorded.');
    case 'hook': {
      const eventType = normalizeHookEvent(rest[0]);
      if (!eventType) fail('usage: forge hook <PreToolUse|PostToolUse|Stop> [--tool X] [--path X] [--cmd X] [--summary X] [--content X] [--wait-ms N]', 2);
      const waitMs = flags['wait-ms'] !== undefined ? Number(flags['wait-ms']) : undefined;
      const body = {
        eventType,
        ...(flags.tool ? { toolName: flags.tool } : {}),
        ...(flags.path ? { targetPath: flags.path } : {}),
        ...(flags.cmd ? { command: flags.cmd } : {}),
        ...(flags.summary ? { summary: flags.summary } : {}),
        ...(flags.content ? { content: flags.content } : {}),
        ...(Number.isFinite(waitMs) && waitMs > 0 ? { waitForApprovalMs: Math.floor(waitMs) } : {}),
      };
      const hookUrl = HOOK_URL ? `${HOOK_URL.replace(/\/+$/, '')}/${eventType}` : null;
      const timeoutMs = Number.isFinite(waitMs) && waitMs > 0 ? Math.max(10_000, Math.floor(waitMs) + 5_000) : 10_000;
      const res = await call('POST', `/api/hooks/${eventType}`, body, timeoutMs, hookUrl);
      console.log(typeof res === 'string' ? res : JSON.stringify(res, null, 2));
      const decision = res?.decision;
      if (decision === 'deny') process.exit(2);
      if (decision === 'ask') process.exit(3);
      return;
    }
    case 'handoff': {
      const toName = flags.to;
      const summary = flags.summary;
      if (!toName || !summary) {
        fail('usage: forge handoff --to <name> [--kind human|agent] --summary <text> [--decisions <text>]', 2);
      }
      const toKind = flags.kind === 'agent' ? 'agent' : 'human';
      const decisions = flags.decisions
        ? String(flags.decisions).split(/\s*[;\n]\s*/).map((d) => d.trim()).filter(Boolean)
        : [];
      const res = await call('POST', '/api/agent/handoff', {
        toName,
        toKind,
        summary,
        decisions,
      });
      console.log(typeof res === 'string' ? res : `Handoff recorded to ${toName} (${toKind}).`);
      return;
    }
    default:
      fail(`unknown command "${cmd}". Run forge help.`, 2);
  }
}

main().catch((err) => fail(err.message));
