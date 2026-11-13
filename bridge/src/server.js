/**
 * WebSocket + HTTP server implementing Spatial Bridge Protocol v0 on the PC side.
 *
 * Endpoints:
 *   ws://<host>:<port>/ws?token=<devToken>   — protocol frames (hello/snapshot/agent.updated/... )
 *   GET http://<host>:<port>/health          — {ok, mode, uptime, dshVersion, dsh:{version,connected},
 *                                               events:{...}, sources:{dsh,claude,codex}, degraded}
 *
 * Spike transport only: plaintext WS, fixed dev token, loopback by default. Do not expose publicly.
 */
import http from 'node:http';
import os from 'node:os';
import { WebSocketServer } from 'ws';
import { DISCOVERY_SERVICE } from './pairing.js';

export const SERVER_NAME = 'pico-space-bridge';
export const SERVER_VERSION = '0.1.0';
export const PROTOCOL_VERSION = 1;

const HEARTBEAT_MS = 15_000;
const ACTION_TIMEOUT_MS = 20_000;

/**
 * @typedef {{mode:string, registry:object, getAccount:()=>object|null,
 *   getHealth:()=>({version:string,connected:boolean,events?:object|null,uptime?:number}),
 *   getAgents:()=>Array<object>, handleAction:(frame:object)=>Promise<object>, on:(cb:(frame:object)=>void)=>()=>void}} Engine
 */

export class BridgeServer {
  /**
   * @param {{
   *   host:string, port:number, token:string, engine:Engine,
   *   snapshotMs?:number, log?:(line:string)=>void,
   *   pairing?:object|null,
   * }} options
   */
  constructor({ host, port, token, engine, snapshotMs = 30_000, log = () => {}, pairing = null }) {
    this.host = host;
    this.port = port;
    this.token = token;
    this.engine = engine;
    this.snapshotMs = snapshotMs;
    this.log = log;
    this.pairing = pairing;
    this.mode = engine.mode;
    this.startedAt = 0;
    this.httpServer = null;
    this.wss = null;
    this._heartbeatTimer = null;
    this._snapshotTimer = null;
    this._unsubs = [];
    this._connectionSeq = 0;
    this._actionSeq = 0;
  }

  get uptimeSeconds() {
    return this.startedAt === 0 ? 0 : Math.floor((Date.now() - this.startedAt) / 1000);
  }

  async start() {
    this.httpServer = http.createServer((req, res) => void this._handleHttp(req, res));
    this.httpServer.on('error', (error) => {
      this.log(`[server] http error: ${error?.code ?? error?.message ?? 'unknown'}`);
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
    this.httpServer.on('upgrade', (req, socket, head) => this._handleUpgrade(req, socket, head));

    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      this.httpServer.once('error', onError);
      this.httpServer.listen(this.port, this.host, () => {
        this.httpServer.off('error', onError);
        resolve();
      });
    });
    this.startedAt = Date.now();
    this._unsubs.push(this.engine.registry.on((frame) => this._broadcast(frame)));
    this._unsubs.push(this.engine.on((frame) => this._broadcast(frame)));
    this._heartbeatTimer = setInterval(() => this._heartbeat(), HEARTBEAT_MS);
    if (this._heartbeatTimer.unref) this._heartbeatTimer.unref();
    if (this.snapshotMs > 0) {
      this._snapshotTimer = setInterval(() => {
        if (this.wss.clients.size > 0) this._broadcastSnapshot();
      }, this.snapshotMs);
      if (this._snapshotTimer.unref) this._snapshotTimer.unref();
    }
    this.log(`[server] listening on ws://${this.host}:${this.port}/ws (mode ${this.mode})`);
  }

  async stop() {
    for (const unsubscribe of this._unsubs) unsubscribe();
    this._unsubs = [];
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    if (this._snapshotTimer) clearInterval(this._snapshotTimer);
    this._heartbeatTimer = null;
    this._snapshotTimer = null;
    for (const client of this.wss?.clients ?? []) {
      try {
        client.close(1001, 'bridge shutting down');
      } catch {
        /* ignore */
      }
    }
    await new Promise((resolve) => {
      if (!this.wss) return resolve();
      this.wss.close(() => resolve());
    });
    await new Promise((resolve) => {
      if (!this.httpServer) return resolve();
      this.httpServer.close(() => resolve());
    });
    this.wss = null;
    this.httpServer = null;
    this.log('[server] stopped');
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  _handleHttp(req, res) {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (req.method === 'POST' && url.pathname === '/pair') {
      void this._handlePair(req, res);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/pair/info') {
      const pairingHealth = this.pairing?.getHealth?.() ?? null;
      this._json(res, 200, {
        ok: true,
        service: DISCOVERY_SERVICE,
        protocol: PROTOCOL_VERSION,
        name: os.hostname(),
        version: SERVER_VERSION,
        pinRequired: Boolean(this.pairing),
        devices: pairingHealth?.devices ?? 0,
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/history') {
      void this._handleHistory(req, res, url);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      const engineHealth = this.engine.getHealth() ?? {};
      const events = engineHealth.events ?? null;
      const sources = engineHealth.sources ?? null;
      const health = {
        ok: true,
        mode: this.mode,
        uptime: this.uptimeSeconds,
        dshVersion: engineHealth.version ?? 'unknown',
        dsh: {
          version: engineHealth.version ?? 'unknown',
          connected: engineHealth.connected === true,
        },
        events,
        ...(sources ? { sources } : {}),
        ssh: engineHealth.ssh ?? null,
        ...(engineHealth.compat ? { compat: engineHealth.compat } : {}),
        pairing: this.pairing?.getHealth?.() ?? null,
        degraded:
          engineHealth.degraded ??
          (this.mode === 'live' && (engineHealth.connected !== true || events?.connected !== true)),
        at: Date.now(),
      };
      this._json(res, 200, health);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      this._json(res, 200, {
        name: SERVER_NAME,
        version: SERVER_VERSION,
        protocol: PROTOCOL_VERSION,
        mode: this.mode,
        wsPath: '/ws',
        healthPath: '/health',
      });
      return;
    }
    this._json(res, 404, { ok: false, error: 'not found' });
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  /**
   * One previous conversation turn for the headset pager.
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {URL} url
   */
  async _handleHistory(req, res, url) {
    const token = url.searchParams.get('token') ?? '';
    const validToken = token === this.token || this.pairing?.isValidToken?.(token) === true;
    if (!validToken) {
      this._json(res, 401, { ok: false, error: 'unauthorized', message: 'token 无效' });
      return;
    }
    const agentId = String(url.searchParams.get('agentId') ?? '');
    const offset = Math.max(0, Math.trunc(Number(url.searchParams.get('offset') ?? '1') || 1));
    if (!agentId) {
      this._json(res, 400, { ok: false, error: 'invalid_request', message: '缺少 agentId' });
      return;
    }
    try {
      const result = await this.engine.getHistory?.(agentId, offset);
      if (!result) {
        this._json(res, 404, { ok: false, error: 'history_unavailable', message: '此来源不支持历史对话' });
        return;
      }
      this._json(res, 200, { ok: true, ...result });
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error);
      this.log(`[history] ${agentId} offset=${offset} failed (${code.slice(0, 100)})`);
      this._json(res, 502, { ok: false, error: 'history_failed', message: '读取历史对话失败，请稍后重试' });
    }
  }

  async _handlePair(req, res) {
    if (!this.pairing) {
      this._json(res, 404, { ok: false, error: 'pairing_disabled', message: '此桥未启用配对，请使用 token 连接' });
      return;
    }
    const body = await this._readJsonBody(req);
    if (!body) {
      this._json(res, 400, { ok: false, error: 'invalid_body', message: '请求格式错误' });
      return;
    }
    const result = this.pairing.pair({ pin: body.pin, name: body.name });
    if (result.ok) {
      this._json(res, 200, {
        ok: true,
        token: result.token,
        name: result.name,
        wsPort: this.port,
        server: { name: SERVER_NAME, version: SERVER_VERSION },
      });
      return;
    }
    this.log(`[pair] 配对失败：${result.error}（${req.socket.remoteAddress ?? 'unknown'}）`);
    this._json(res, result.status ?? 400, {
      ok: false,
      error: result.error,
      message: result.message,
    });
  }

  /** @param {http.IncomingMessage} req @param {number} maxBytes */
  _readJsonBody(req, maxBytes = 4096) {
    return new Promise((resolve) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          resolve(null);
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          resolve(null);
        }
      });
      req.on('error', () => resolve(null));
    });
  }

  _json(res, status, body) {    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
    });
    res.end(text);
  }

  _handleUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this._handleConnection(ws, req, url);
    });
  }

  /**
   * @param {import('ws').WebSocket} ws
   * @param {http.IncomingMessage} req
   * @param {URL} url
   */
  _handleConnection(ws, req, url) {
    const connectionId = ++this._connectionSeq;
    const token = url.searchParams.get('token') ?? '';
    const validToken = token === this.token || this.pairing?.isValidToken?.(token) === true;
    if (!validToken) {
      this.log(`[server] rejected connection #${connectionId}: bad token`);
      ws.close(4401, 'invalid token');
      return;
    }
    ws.isAlive = true;
    ws.connectionId = connectionId;
    ws.clientName = 'unknown';
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('message', (data) => {
      void this._handleMessage(ws, data);
    });
    ws.on('close', (code) => {
      this.log(`[server] client #${connectionId} (${ws.clientName}) disconnected (code ${code})`);
    });
    ws.on('error', (error) => {
      this.log(`[server] client #${connectionId} socket error (${error?.code ?? error?.message ?? 'unknown'})`);
    });
    this._send(ws, {
      type: 'hello',
      server: { name: SERVER_NAME, version: SERVER_VERSION },
      protocol: PROTOCOL_VERSION,
      mode: this.mode,
    });
    this._sendSnapshot(ws);
    this.log(`[server] client #${connectionId} connected (agents ${this.engine.getAgents().length})`);
  }

  /**
   * @param {import('ws').WebSocket} ws
   * @param {import('ws').RawData} data
   */
  async _handleMessage(ws, data) {
    let frame;
    try {
      frame = JSON.parse(data.toString());
    } catch {
      this._send(ws, { type: 'toast', level: 'warn', text: 'invalid JSON frame' });
      return;
    }
    if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') {
      this._send(ws, { type: 'toast', level: 'warn', text: 'frame requires a type' });
      return;
    }
    if (frame.type === 'hello') {
      const client = frame.client && typeof frame.client === 'object' ? frame.client : {};
      ws.clientName = `${String(client.name ?? 'client').slice(0, 24)}@${String(client.version ?? '?').slice(0, 16)}`;
      this.log(`[server] client #${ws.connectionId} hello: ${ws.clientName}`);
      if (Number(frame.protocol) !== PROTOCOL_VERSION) {
        this._send(ws, { type: 'toast', level: 'warn', text: `protocol ${String(frame.protocol)} != server protocol ${PROTOCOL_VERSION}` });
      }
      return;
    }
    if (frame.type === 'ping') {
      this._send(ws, { type: 'pong', at: Date.now() });
      return;
    }
    if (frame.type === 'action') {
      await this._handleAction(ws, frame);
      return;
    }
    this._send(ws, { type: 'toast', level: 'warn', text: `unsupported frame type: ${frame.type.slice(0, 40)}` });
  }

  /**
   * @param {import('ws').WebSocket} ws
   * @param {object} frame
   */
  async _handleAction(ws, frame) {
    const id = typeof frame.id === 'string' ? frame.id : `srv-${++this._actionSeq}`;
    if (typeof frame.action !== 'string' || frame.action.length === 0) {
      this._send(ws, { type: 'action.result', id, ok: false, error: 'action is required' });
      return;
    }
    let result;
    try {
      result = await withTimeout(this.engine.handleAction(frame), ACTION_TIMEOUT_MS);
    } catch (error) {
      result = { ok: false, error: error?.message ? String(error.message).slice(0, 300) : 'action failed' };
    }
    const receipt = { type: 'action.result', id, ok: result?.ok === true };
    if (receipt.ok === false) receipt.error = result?.error ?? 'action failed';
    else if (result?.data !== undefined) receipt.data = result.data;
    this._send(ws, receipt);
    this.log(`[server] action ${frame.action}${frame.agentId ? ` (${frame.agentId})` : ''} -> ${receipt.ok ? 'ok' : 'failed'}`);
    if (frame.action === 'refresh') this._sendSnapshot(ws);
  }

  _send(ws, frame) {
    if (ws.readyState !== ws.OPEN) return;
    try {
      ws.send(JSON.stringify(frame));
    } catch (error) {
      this.log(`[server] send failed: ${error?.message ?? error}`);
    }
  }

  _broadcast(frame) {
    const text = JSON.stringify(frame);
    for (const client of this.wss?.clients ?? []) {
      if (client.readyState !== client.OPEN) continue;
      try {
        client.send(text);
      } catch {
        /* per-client send failure is handled by close */
      }
    }
  }

  _snapshotFrame() {
    const frame = { type: 'snapshot', agents: this.engine.getAgents(), at: Date.now() };
    const account = this.engine.getAccount();
    if (account) frame.account = account;
    return frame;
  }

  _sendSnapshot(ws) {
    this._send(ws, this._snapshotFrame());
  }

  _broadcastSnapshot() {
    this._broadcast(this._snapshotFrame());
  }

  _heartbeat() {
    for (const client of this.wss?.clients ?? []) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      try {
        client.ping();
      } catch {
        /* ignore */
      }
    }
  }
}

function withTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`action timeout after ${timeoutMs}ms`)), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
