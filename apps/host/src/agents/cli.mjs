#!/usr/bin/env node
// Scoped `forge` CLI placed on every agent session's PATH.
// Communicates solely with /api/agent/* using the per-session fa_ token.
// Never exposes user tokens, files outside worktree, or destructive git operations.

const API = process.env.FORGE_API;
const TOKEN = process.env.FORGE_AGENT_TOKEN;

const HELP = `forge - coordinate with FORGE, teammates, and humans

  forge context                         Show your scoped task brief
  forge whoami                          Show your session identity and task
  forge agents                          List active agents in the project
  forge tasks                           List tasks in the project
  forge send <to> <text...> [--kind k]  Send a message (to: human|all|taskId|sessionId)
  forge inbox [--peek]                  Check incoming messages and repair feedback
  forge done <summary...>               Report your work complete (triggers verification)
  forge blocked <reason...>             Report a blocker to humans
  forge decide <title...> --desc <text> Record a project decision in shared context
`;

function fail(msg, code = 1) {
  process.stderr.write(`forge: ${msg}\n`);
  process.exit(code);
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
      if (k === 'peek') {
        flags[k] = true;
      } else if (k === 'desc') {
        // Consume all subsequent tokens until the next --flag so unquoted multi-word descriptions work.
        const parts = [];
        while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
          parts.push(argv[++i]);
        }
        flags[k] = parts.join(' ').trim();
      } else {
        flags[k] = argv[++i] ?? '';
      }
    } else {
      rest.push(a);
    }
  }
  return { flags, rest };
}

async function call(method, route, body) {
  if (!API || !TOKEN) fail('FORGE_API and FORGE_AGENT_TOKEN are not set.');
  let res;
  try {
    res = await fetch(API + route, {
      method,
      headers: { 'x-forge-agent-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    fail(`cannot reach FORGE host at ${API}: ${err?.message ?? err}`);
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
    default:
      fail(`unknown command "${cmd}". Run forge help.`, 2);
  }
}

main().catch((err) => fail(err.message));
