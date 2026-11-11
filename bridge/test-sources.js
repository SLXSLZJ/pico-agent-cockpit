#!/usr/bin/env node
/**
 * Read-only source self-test for the Claude Code and Codex adapters.
 *
 * Scans the real homes through the same code the bridge uses, prints the normalized Agent
 * rows (title truncated, lastOutput reduced to a character count) and exits 0 only when every
 * enabled source connected and produced at least one agent.
 *
 *   node test-sources.js
 *   node test-sources.js --sources claude --limit 5
 *   node test-sources.js --claude-home "C:\tmp\claude-fixture" --codex-home "C:\tmp\codex-fixture"
 *   node test-sources.js --json
 *
 * No prompt body, cookie or token is printed. The JSON form is sanitized the same way.
 */
import os from 'node:os';
import path from 'node:path';
import { ClaudeAdapter } from './src/claude.js';
import { CodexAdapter } from './src/codex.js';

const HOME = os.homedir();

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
const asJson = args.json === true;
const limit = Math.max(1, Number(args.limit ?? 3) || 3);
const requested = (typeof args.sources === 'string' ? args.sources : 'claude,codex')
  .split(',')
  .map((item) => item.trim().toLowerCase())
  .filter(Boolean);
const adapters = {
  claude: new ClaudeAdapter({ home: String(args['claude-home'] ?? path.join(HOME, '.claude')) }),
  codex: new CodexAdapter({ home: String(args['codex-home'] ?? path.join(HOME, '.codex')) }),
};

const result = { sources: {}, agents: [] };
let ok = true;
for (const name of requested) {
  const adapter = adapters[name];
  if (!adapter) {
    if (!asJson) console.log(`[test-sources] ${name}: unknown source (expected claude|codex)`);
    result.sources[name] = { connected: false, count: 0, lastError: 'unknown-source' };
    ok = false;
    continue;
  }
  const startedAt = Date.now();
  let agents = [];
  try {
    agents = await adapter.scan();
  } catch (error) {
    const message = String(error?.code ?? error?.name ?? 'scan-failed');
    if (!asJson) console.log(`[test-sources] ${name}: scan threw ${message}`);
    result.sources[name] = { connected: false, count: 0, lastError: message };
    ok = false;
    continue;
  }
  const health = adapter.getHealth();
  const counts = {};
  for (const agent of agents) counts[agent.status] = (counts[agent.status] ?? 0) + 1;
  if (!asJson) {
    console.log(
      `[test-sources] ${name}: connected=${health.connected} count=${agents.length} scan=${Date.now() - startedAt}ms ` +
        `statuses=${JSON.stringify(counts)} lastError=${health.lastError ? JSON.stringify(health.lastError) : 'null'}`,
    );
  }
  if (health.connected !== true) ok = false;
  if (agents.length === 0) ok = false;
  result.sources[name] = { connected: health.connected, count: agents.length, statuses: counts, lastError: health.lastError };
  for (const agent of agents.slice(0, limit)) {
    const title = truncate(agent.title, 40);
    const outputChars = agent.lastOutput?.text ? [...String(agent.lastOutput.text)].length : 0;
    const usage = agent.usage ?? {};
    if (!asJson) {
      console.log(
        `[test-sources]   - ${agent.id} | ${agent.status} | ${title} | outChars=${outputChars} ` +
          `| in=${usage.inputTokens ?? 0} out=${usage.outputTokens ?? 0} cache=${usage.cacheReadTokens ?? 0}`,
      );
    }
    result.agents.push({
      id: agent.id,
      source: agent.source,
      status: agent.status,
      title,
      cwd: agent.cwd ?? null,
      outputChars,
      usage,
      updatedAt: agent.updatedAt,
      capabilities: agent.capabilities,
    });
  }
}

if (asJson) {
  console.log(JSON.stringify({ ok, at: Date.now(), ...result }, null, 2));
} else {
  console.log(`[test-sources] summary: ${JSON.stringify({ ok, sources: result.sources })}`);
}
process.exit(ok ? 0 : 1);

function truncate(value, max) {
  const chars = [...String(value ?? '')];
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max).join('')}…`;
}
