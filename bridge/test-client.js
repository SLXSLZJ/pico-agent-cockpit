#!/usr/bin/env node
/**
 * Bridge self-test client (Spatial Bridge Protocol v0).
 *
 * Connects to the daemon WS endpoint, validates hello/snapshot, optionally sends one action
 * (plus an app-level ping), prints a compact frame log, and exits 0 only when every expected
 * frame arrived. It is also the manual smoke tool for live write checks:
 *
 *   node test-client.js                                               # demo/live read snapshot
 *   node test-client.js --action refresh                              # action.round-trip
 *   node test-client.js --action new_task --payload "{\"text\":\"请只回复 OK\"}" --watch 9000
 *   node test-client.js --action send_message --agent "dsh:<sessionId>" --payload "{\"text\":\"hi\"}"
 *
 * Options:
 *   --url <ws url>      default ws://127.0.0.1:8765/ws?token=dev-token
 *   --token <token>     used when --url has no token query (default dev-token)
 *   --action <name>     optional action frame to send after the snapshot
 *   --agent <agentId>   optional agentId for the action
 *   --payload <json>    optional action payload JSON object
 *   --payload-file <p>  optional action payload JSON read from a file (avoids shell quoting)
 *   --watch <ms>        keep listening after action.result (default: 0 read-only, 6000 with action)
 *   --source <name>     only print agents with this source (dsh|claude-code|codex|mock)
 *   --agents <n>        max agents printed per snapshot (default 3)
 *   --quiet             only print the final summary
 * No cookie/token from DSH ever passes through this client.
 */
const DEFAULT_URL = 'ws://127.0.0.1:8765/ws';
const DEFAULT_TOKEN = 'dev-token';

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args[key] = next;
      index += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const quiet = args.quiet === true;
const sourceFilter = typeof args.source === 'string' ? args.source : '';
const printLimit = Math.max(0, Number(args.agents ?? 3) || 0);
const withAction = typeof args.action === 'string' && args.action.length > 0;
const watchMs = Number(args.watch ?? (withAction ? 6000 : 300));
const url = new URL(typeof args.url === 'string' ? args.url : DEFAULT_URL);
if (!url.searchParams.get('token')) url.searchParams.set('token', typeof args.token === 'string' ? args.token : DEFAULT_TOKEN);

let payload = {};
if (typeof args['payload-file'] === 'string') {
  try {
    payload = JSON.parse((await import('node:fs')).readFileSync(args['payload-file'], 'utf8'));
  } catch (error) {
    console.error(`[test-client] --payload-file is not valid JSON: ${error.code ?? error.name}`);
    process.exit(2);
  }
} else if (typeof args.payload === 'string') {
  try {
    payload = JSON.parse(args.payload);
  } catch {
    console.error('[test-client] --payload must be valid JSON');
    process.exit(2);
  }
}

const state = { hello: false, snapshot: false, snapshotAgents: 0, snapshotSources: {}, account: false, actionResult: null, actionSent: false, pong: false, errors: [] };
const deadline = setTimeout(() => finish('timeout'), 20_000);

const WebSocket = (await import('ws')).default;
const socket = new WebSocket(url.toString());

function print(line) {
  if (!quiet) console.log(line);
}

socket.on('open', () => {
  print(`[test-client] connected ${url.toString().replace(/token=[^&]+/, 'token=***')}`);
  socket.send(JSON.stringify({ type: 'hello', client: { name: 'bridge-test-client', version: '0.1.0' }, protocol: 1 }));
  socket.send(JSON.stringify({ type: 'ping', at: Date.now() }));
  if (!withAction) setTimeout(() => finish('read-only'), Math.max(150, watchMs));
});

socket.on('message', (data) => {
  let frame;
  try {
    frame = JSON.parse(data.toString());
  } catch {
    state.errors.push('non-json frame');
    return;
  }
  switch (frame.type) {
    case 'hello': {
      state.hello = true;
      print(`[test-client] hello: server=${frame.server?.name}@${frame.server?.version} protocol=${frame.protocol} mode=${frame.mode}`);
      break;
    }
    case 'snapshot': {
      state.snapshot = true;
      const agents = Array.isArray(frame.agents) ? frame.agents : [];
      state.snapshotAgents = agents.length;
      state.snapshotSources = {};
      for (const agent of agents) {
        const source = String(agent.source ?? 'unknown');
        state.snapshotSources[source] = (state.snapshotSources[source] ?? 0) + 1;
      }
      if (frame.account) state.account = true;
      print(`[test-client] snapshot: agents=${state.snapshotAgents} account=${frame.account ? 'yes' : 'no'} at=${frame.at}`);
      print(`[test-client] sources: ${Object.entries(state.snapshotSources).map(([source, count]) => `${source}=${count}`).join(' ') || 'none'}`);
      const visible = sourceFilter ? agents.filter((agent) => agent.source === sourceFilter) : agents;
      for (const agent of visible.slice(0, printLimit)) {
        const title = String(agent.title ?? '').slice(0, 24);
        const pending = Array.isArray(agent.pending) ? ` pending=${agent.pending.length}` : '';
        const usage = agent.usage ? ` in=${agent.usage.inputTokens ?? 0} out=${agent.usage.outputTokens ?? 0} cache=${agent.usage.cacheReadTokens ?? 0}` : '';
        print(`[test-client]   - ${agent.id} | ${agent.status} | ${title}${pending}${usage}`);
      }
      if (withAction && !state.actionSent) sendAction();
      break;
    }
    case 'agent.updated': {
      if (state.snapshot) {
        const agent = frame.agent ?? {};
        const output = agent.lastOutput?.text ? ` out="${String(agent.lastOutput.text).slice(0, 40)}"` : '';
        print(`[test-client] agent.updated: ${agent.id} -> ${agent.status}${output}`);
      }
      break;
    }
    case 'agent.removed': {
      print(`[test-client] agent.removed: ${frame.agentId}`);
      break;
    }
    case 'account.updated': {
      state.account = true;
      print(`[test-client] account.updated: ${frame.account?.profile?.name ?? '?'} balance=${JSON.stringify(frame.account?.balance ?? [])}`);
      break;
    }
    case 'toast': {
      print(`[test-client] toast(${frame.level}): ${frame.text}`);
      break;
    }
    case 'pong': {
      state.pong = true;
      print(`[test-client] pong at ${frame.at}`);
      break;
    }
    case 'action.result': {
      state.actionResult = frame;
      print(`[test-client] action.result id=${frame.id} ok=${frame.ok}${frame.error ? ` error=${frame.error}` : ''}${frame.data ? ` data=${JSON.stringify(frame.data)}` : ''}`);
      break;
    }
    default: {
      print(`[test-client] frame: ${frame.type}`);
    }
  }
});

function sendAction() {
  state.actionSent = true;
  const id = `test-${Date.now()}`;
  const frame = { type: 'action', id, action: args.action };
  if (typeof args.agent === 'string') frame.agentId = args.agent;
  frame.payload = payload;
  print(`[test-client] -> action ${args.action}${frame.agentId ? ` agent=${frame.agentId}` : ''} payload=${JSON.stringify(payload)}`);
  socket.send(JSON.stringify(frame));
  setTimeout(() => finish('watch-expired'), Math.max(500, watchMs));
}

socket.on('error', (error) => {
  state.errors.push(error?.message ?? 'socket error');
  finish('socket-error');
});

socket.on('close', (code, reason) => {
  state.errors.push(`closed code=${code}${reason?.length ? ` reason=${reason}` : ''}`);
  finish('closed');
});

let finished = false;
function finish(trigger) {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  try {
    socket.close();
  } catch {
    /* ignore */
  }
  const actionOk = !withAction || state.actionResult?.ok === true;
  const ok = state.hello && state.snapshot && actionOk && state.errors.filter((line) => !line.startsWith('closed')).length === 0;
  const summary = {
    trigger,
    ok,
    hello: state.hello,
    snapshotAgents: state.snapshotAgents,
    snapshotSources: state.snapshotSources,
    account: state.account,
    pong: state.pong,
    action: withAction ? { requested: args.action, received: Boolean(state.actionResult), ok: state.actionResult?.ok === true } : null,
    errors: state.errors,
  };
  console.log('[test-client] summary: ' + JSON.stringify(summary));
  process.exit(ok ? 0 : 1);
}
