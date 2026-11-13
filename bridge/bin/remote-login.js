#!/usr/bin/env node
/**
 * Experimental Remote login/list CLI for Agent Cockpit.
 *
 *   node bin/remote-login.js login [--provider zhihu]
 *   node bin/remote-login.js list
 *   node bin/remote-login.js sessions --host <hostId> --workspace <workspaceId>
 *
 * Credentials are stored under ~/.pico-space-bridge/remote-client (or --data-dir).
 */
import { RemoteClient, DEFAULT_PROVIDER, DEFAULT_SERVER, defaultDataDir } from '../src/remote-client.js';

const log = (line) => process.stdout.write(`[${new Date().toISOString().slice(11, 19)}] ${line}\n`);

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith('--')) {
      args._.push(value);
      continue;
    }
    const key = value.slice(2);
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

const HELP = `DSH Remote login / discovery (experimental)

Usage:
  node bin/remote-login.js login [--provider zhihu] [--force]
  node bin/remote-login.js list
  node bin/remote-login.js workspaces --host <hostId>
  node bin/remote-login.js sessions --host <hostId> --workspace <workspaceId>

Options:
  --provider <id>    Remote login provider (default zhihu)
  --server <url>     Remote server (default ${DEFAULT_SERVER})
  --data-dir <dir>   client identity/credentials directory (default ${defaultDataDir()})
  --force            start a new QR login even when credentials exist
  --help             show this help
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args._.length === 0) {
    process.stdout.write(HELP);
    return;
  }
  const client = new RemoteClient({
    serverUrl: typeof args.server === 'string' ? args.server : DEFAULT_SERVER,
    dataDir: typeof args['data-dir'] === 'string' ? args['data-dir'] : defaultDataDir(),
    log,
  });
  const command = args._[0];
  try {
    await client.start();
    if (command === 'login') {
      const stored = await client.hasAuthorization();
      log(stored ? '已有 Remote 登录凭据；使用 --force 重新登录' : '需要登录 Remote 账号');
      if (!stored || args.force === true) {
        const provider = typeof args.provider === 'string' ? args.provider : DEFAULT_PROVIDER;
        const session = await client.startLogin(provider);
        process.stdout.write('\n请用浏览器打开下面的链接完成登录/授权：\n');
        process.stdout.write(`  ${session.scanUrl}\n\n`);
        log(`等待授权（${session.expiresIn}s 内有效）…`);
        const authorization = await client.waitLogin(session);
        log(`登录完成：${authorization?.account ?? authorization?.method ?? 'ok'}`);
      }
    }
    if (command === 'login' || command === 'list') {
      const devices = await client.devices();
      const list = Array.isArray(devices) ? devices : devices?.devices ?? [];
      log(`Remote 主机 ${list.length} 台`);
      for (const device of list) {
        const online = device.online === true ? 'online' : 'offline';
        log(`  ${device.hostId ?? device.deviceId ?? '?'}  ${device.name ?? '?'}  ${online}  harness=${device.harnessVersion ?? '?'}  plugin=${device.pluginVersion ?? '?'}`);
      }
      if (list.length === 0) log('没有可用主机：确认远端 DSH 已启用 Remote Host 并已登录同一账号');
      return;
    }
    if (command === 'workspaces') {
      const hostId = String(args.host ?? '');
      if (!hostId) throw new Error('--host is required');
      const result = await client.discoverWorkspaces(hostId);
      log('Workspaces:');
      for (const workspace of result.workspaces ?? []) {
        log(`  ${workspace.backend}  ${workspace.workspaceId}  ${workspace.path ?? workspace.title ?? ''}`);
      }
      if ((result.unavailable ?? []).length > 0) log(`unavailable: ${JSON.stringify(result.unavailable)}`);
      return;
    }
    if (command === 'sessions') {
      const hostId = String(args.host ?? '');
      const workspaceId = String(args.workspace ?? '');
      if (!hostId || !workspaceId) throw new Error('--host and --workspace are required');
      const result = await client.listSessions(hostId, workspaceId, { offset: 0, limit: 50 });
      log(JSON.stringify(result, null, 2));
      return;
    }
    throw new Error(`unknown command: ${command}`);
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  log(`FAILED: ${error?.code ? error.code + ': ' : ''}${error?.message ?? error}`);
  process.exitCode = 1;
});
