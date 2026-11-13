/**
 * Experimental DSH Remote client for Agent Cockpit.
 *
 * Uses the published `ds-harness-remote` package's public ClientModeRuntime to
 * reach remote DSH hosts over the Remote Relay/P2P transport. This module is
 * intentionally separate from the local DSH transport: it is used by the
 * remote-login/remote-list CLI first, and can later feed a Remote source adapter.
 *
 * Authentication: Remote account login via QR (provider default zhihu), or an
 * existing identity/credential store in the bridge data directory.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_SERVER = 'https://dsh.r2049.cn';
const DEFAULT_PROVIDER = 'zhihu';

function defaultDataDir() {
  return path.join(os.homedir(), '.pico-space-bridge', 'remote-client');
}

function makeLogger(log) {
  return {
    info: (...args) => log('[remote] ' + args.map(String).join(' ')),
    warn: (...args) => log('[remote] warn: ' + args.map(String).join(' ')),
    error: (...args) => log('[remote] error: ' + args.map(String).join(' ')),
    debug: () => {},
  };
}

/** Minimal local DSH gateway placeholder; ClientModeRuntime only installs its switch. */
function makeGatewayStub() {
  return {
    invoke: async () => {
      throw new Error('local DSH gateway is not available in the remote client');
    },
    stream: undefined,
    dispatchRpc: undefined,
    openWireStream: undefined,
  };
}

export class RemoteClient {
  /**
   * @param {{serverUrl?:string, deviceName?:string, dataDir?:string, log?:(line:string)=>void}} [options]
   */
  constructor(options = {}) {
    this.options = options;
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.serverUrl = String(options.serverUrl ?? DEFAULT_SERVER);
    this.deviceName = String(options.deviceName ?? 'PICO Agent Cockpit');
    this.dataDir = options.dataDir ? String(options.dataDir) : defaultDataDir();
    this.runtime = null;
    this.modules = null;
  }

  async start() {
    if (this.runtime) return this;
    fs.mkdirSync(this.dataDir, { recursive: true });
    const modules = await import('ds-harness-remote');
    const { resolveConfig, IdentityStore, ClientServerApi, ServerCredentialStore, ClientModeRuntime } = modules;
    const config = resolveConfig({
      role: 'client',
      serverUrl: this.serverUrl,
      deviceName: this.deviceName,
      terminal: { enabled: false },
      remoteTools: { enabled: true },
      logLevel: 'info',
    });
    const identities = new IdentityStore({ directory: this.dataDir, role: 'client' });
    const server = new ClientServerApi(this.serverUrl, new ServerCredentialStore(identities.directory));
    this.modules = { modules, config, identities, server };
    this.runtime = new ClientModeRuntime(
      config,
      identities,
      server,
      makeGatewayStub(),
      makeLogger(this.log),
      undefined,
      async () => undefined, // Force Relay if WebRTC runtime is unavailable in Node.
    );
    await this.runtime.start();
    return this;
  }

  hasAuthorization() {
    return this.modules?.server?.hasStoredAuthorization?.() ?? Promise.resolve(false);
  }

  /** @param {string} [provider] @returns {Promise<{qrId:string,scanUrl:string,expiresIn:number}>} */
  async startLogin(provider = DEFAULT_PROVIDER) {
    await this.start();
    return this.runtime.startClientOAuthQrLogin(provider);
  }

  /**
   * Poll one login step.
   * @param {{qrId:string}} session
   */
  async pollLogin(session) {
    if (!this.runtime) throw new Error('Remote client is not started');
    return this.runtime.pollClientOAuthQrLogin(session.qrId);
  }

  /** @param {{timeoutMs?:number, intervalMs?:number, onPending?:()=>void}} [options] */
  async waitLogin(session, options = {}) {
    const timeoutMs = Math.max(5_000, Number(options.timeoutMs ?? 10 * 60_000));
    const intervalMs = Math.max(1_000, Number(options.intervalMs ?? 2_500));
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      const result = await this.pollLogin(session);
      if (result.status === 'complete') return result.authorization;
      if (result.status === 'expired') throw new Error('Remote QR login expired; run remote login again');
      options.onPending?.();
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    throw new Error('Remote QR login timed out; run remote login again');
  }

  async devices() {
    await this.start();
    return this.runtime.devices();
  }

  /** @returns {Promise<{workspaces:Array<object>,unavailable:Array<object>}>} */
  async discoverWorkspaces(hostId) {
    await this.start();
    return this.runtime.discoverToolWorkspaces(hostId, AbortSignal.timeout(30_000));
  }

  async listSessions(hostId, workspaceId, { offset = 0, limit = 50 } = {}) {
    await this.start();
    return this.runtime.runSessionTool(
      'remote_list_sessions',
      { hostId, backend: 'harness', workspaceId, offset, limit },
      AbortSignal.timeout(45_000),
    );
  }

  async readSession(hostId, workspaceId, sessionId, { maxMessages = 20 } = {}) {
    await this.start();
    return this.runtime.runSessionTool(
      'remote_read_session',
      { hostId, backend: 'harness', workspaceId, sessionId, maxMessages },
      AbortSignal.timeout(45_000),
    );
  }

  async sendMessage(hostId, workspaceId, sessionId, message, operationId) {
    await this.start();
    return this.runtime.runSessionTool(
      'remote_send_message',
      {
        hostId,
        backend: 'harness',
        workspaceId,
        sessionId,
        operationId: operationId ?? `cockpit-${Date.now().toString(36)}`,
        message,
      },
      AbortSignal.timeout(45_000),
    );
  }

  async close() {
    await this.runtime?.close?.().catch(() => {});
    this.runtime = null;
  }
}

export { DEFAULT_PROVIDER, DEFAULT_SERVER, defaultDataDir };
