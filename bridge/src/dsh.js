/**
 * DSH Web API client (verified against DSH 0.2.2-rc.1).
 *
 * All Remote calls use the unified unary envelope:
 *   POST /api/<namespace>/<method>
 *   {type:"client-request", rpcId, method, payload:{args:{...}}}
 * and answer with {type:"server-response", rpcId, result:{ok:true,value} | {ok:false,error:{code,message,details}}}.
 *
 * Real-time events ride one WebSocket at `/api/remote.mux`; opening the logical stream
 * `$events` yields ready/waterfall/cancel/emit values. Approval and question waterfalls are
 * answered with `POST /api/$events/result {clientId, eventId, outcome:{kind:"result", value}}`.
 *
 * Everything here is metadata-only logging: no cookie, token, prompt text or payload bodies.
 */
import crypto from 'node:crypto';
import WebSocket from 'ws';

export class DshRpcError extends Error {
  constructor(endpoint, code, message, details) {
    super(`${endpoint} failed: ${code}${message ? ` (${message})` : ''}`);
    this.name = 'DshRpcError';
    this.endpoint = endpoint;
    this.code = code;
    this.details = details;
  }
}

const truncate = (value, max) => {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/**
 * Unary RPC client for the DSH Web gateway.
 */
export class DshClient {
  /**
   * @param {{baseUrl:string, authority:string, cookie:string, clientVersion:string, timeoutMs?:number, log?:(line:string)=>void}} options
   */
  constructor({ baseUrl, authority, cookie, clientVersion = '0.2.2-bridge', timeoutMs = 15_000, log = () => {} }) {
    this.baseUrl = baseUrl;
    this.authority = authority;
    this.cookie = cookie; // memory only; never logged
    this.clientVersion = clientVersion;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.clientInfo = {
      version: clientVersion,
      locale: 'zh-CN',
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    };
    this._rpcSeq = 0;
  }

  /**
   * @param {string} endpoint "<namespace>/<method>"
   * @param {object} args named wire arguments
   * @returns {Promise<any>} the decoded business value
   */
  async rpc(endpoint, args = {}) {
    const rpcId = `bridge-${++this._rpcSeq}-${crypto.randomBytes(3).toString('hex')}`;
    const body = JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } });
    let response;
    try {
      response = await fetch(`${this.baseUrl}/api/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: this.cookie },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new DshRpcError(endpoint, 'network', error.cause?.code ?? error.name);
    }
    const text = await response.text();
    let envelope;
    try {
      envelope = JSON.parse(text);
    } catch {
      throw new DshRpcError(endpoint, `http-${response.status}`, truncate(text, 120));
    }
    const result = envelope?.result;
    if (!result || typeof result.ok !== 'boolean') {
      throw new DshRpcError(endpoint, 'bad-envelope', 'response carried no result envelope');
    }
    if (!result.ok) {
      const error = result.error ?? {};
      throw new DshRpcError(endpoint, error.code ?? 'unknown', truncate(error.message, 300), error.details);
    }
    return result.value;
  }

  /** @returns {Promise<string>} DSH release version parsed from the boot HTML, or "unknown". */
  async fetchVersion() {
    try {
      const response = await fetch(`${this.baseUrl}/`, {
        headers: { cookie: this.cookie, accept: 'text/html' },
        signal: AbortSignal.timeout(8_000),
      });
      const html = await response.text();
      const release = html.match(/"release":\{"version":"([^"]+)"/);
      if (release) return release[1];
      const boot = html.match(/"version":"([0-9]+\.[0-9]+\.[0-9]+[^"]*)"/);
      return boot ? boot[1] : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  /** @returns {Promise<Array<object>>} raw session/list items */
  async listSessions() {
    const value = await this.rpc('session/list', { _request: {} });
    return Array.isArray(value?.items) ? value.items : [];
  }

  /**
   * Read account profile + balances. Missing credentials degrade to a partial account.
   * @returns {Promise<{profile:object|null, balance:Array<{currency:string,amount:number}>, bonusWallets:Array<{currency:string,amount:number}>, errors:string[]}>}
   */
  async fetchAccountParts() {
    const client = this.clientInfo;
    const errors = [];
    const settle = async (endpoint, args, mapper) => {
      try {
        return mapper(await this.rpc(endpoint, args));
      } catch (error) {
        errors.push(error instanceof DshRpcError ? `${error.endpoint}:${error.code}` : String(error.message));
        return null;
      }
    };
    const [profile, balance] = await Promise.all([
      settle('account/getProfile', { client }, (value) => (value?.status === 'ready' ? value.value : null)),
      settle('account/getBalance', { client }, (value) => {
        if (value?.status !== 'ready') return null;
        const wallets = Array.isArray(value.value) ? value.value : [];
        const bonus = Array.isArray(value.bonusWallets) ? value.bonusWallets : [];
        return {
          balance: wallets.map((wallet) => ({
            currency: String(wallet?.currency ?? 'CNY'),
            amount: roundMoney(wallet?.balance),
          })),
          bonusWallets: bonus.map((wallet) => ({
            currency: String(wallet?.currency ?? 'CNY'),
            amount: roundMoney(wallet?.balance),
          })),
        };
      }),
    ]);
    return {
      profile,
      balance: balance?.balance ?? [],
      bonusWallets: balance?.bonusWallets ?? [],
      errors,
    };
  }

  /**
   * @param {{cwd:string, agentPreset?:string}} request
   * @returns {Promise<{sessionId:string, agentPreset?:string}>}
   */
  async createSession({ cwd, agentPreset }) {
    const request = { cwd };
    if (agentPreset) request.agentPreset = agentPreset;
    return this.rpc('session/create', { request });
  }

  /**
   * @param {{sessionId:string, text:string}} request
   * @returns {Promise<{requestId:string, accepted:boolean}>}
   */
  async prompt({ sessionId, text }) {
    const requestId = `bridge-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const value = await this.rpc('session/prompt', {
      request: { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] },
    });
    return { requestId, accepted: value?.accepted === true };
  }

  /** @param {string} sessionId @returns {Promise<any>} */
  async cancel(sessionId) {
    return this.rpc('session/cancel', { request: { sessionId } });
  }

  /**
   * Settle one forwarded Remote Event (approval / question waterfall).
   * Wire args are exactly {clientId, eventId, outcome}; ``outcome.value`` is the waterfall return value.
   * @param {{clientId:string, eventId:string, value:any}} request
   * @returns {Promise<void>}
   */
  async resolveRemoteEvent({ clientId, eventId, value }) {
    if (!clientId) throw new DshRpcError('$events/result', 'no-client-id', 'event stream is not connected');
    await this.rpc('$events/result', { clientId, eventId, outcome: { kind: 'result', value } });
  }

  /**
   * RPC channel for continued user questions (fallback when no live waterfall is held).
   * @param {{agentId:string, callId:string, answers:Array<object>}} request
   * @returns {Promise<any>}
   */
  async answerQuestion({ agentId, callId, answers }) {
    return this.rpc('userQuestions/answer', {
      agent: agentId,
      callId,
      answer: { answers },
    });
  }

  /**
   * Read one cold-safe, message-aligned history page from a Session log.
   *
   * @param {string} sessionId
   * @param {{beforeSeq?:number,maxMessages?:number}} [options]
   *   `beforeSeq` is an exclusive backward cursor (pass the first seq of the previous page).
   * @returns {Promise<{cursor:number,records:Array<object>,hasMore:boolean}>}
   */
  async sessionPage(sessionId, { beforeSeq, maxMessages = 40 } = {}) {
    const request = {
      address: { kind: 'session', sessionId },
      maxMessages,
    };
    if (Number.isFinite(beforeSeq)) request.beforeSeq = beforeSeq;
    return this.rpc('session/page', { request });
  }

  /**
   * Cheap read of the most recent assistant message for one session (session/wait with a 1ms budget).
   * @param {string} sessionId
   * @returns {Promise<{text:string, at:number}|null>}
   */
  async lastAssistantOutput(sessionId) {
    let value;
    try {
      value = await this.rpc('session/wait', {
        // 运行中的会话可能连续很多 tool-call；向前多取几条才能找到上一段 text 输出。
        request: { sessionId, timeoutMs: 1, maxMessages: 24 },
      });
    } catch {
      return null;
    }
    const records = Array.isArray(value?.output?.records) ? value.output.records : [];
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const event = records[index]?.event;
      if (!event || event.type !== 'assistant/message') continue;
      const content = event.data?.message?.content;
      if (!Array.isArray(content)) continue;
      const text = content
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n')
        .trim();
      if (text.length === 0) continue;
      // 头显要完整阅读输出；只保留一个防异常日志的兜底上限（10 万字符）。
      return { text: truncate(text, 100_000), at: Number(event.time) || Date.now() };
    }
    return null;
  }
}

/** @param {string|number|undefined} raw @returns {number} */
function roundMoney(raw) {
  const value = Number.parseFloat(String(raw ?? ''));
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

const EVENT_RETRY_BASE_MS = 1_000;
const EVENT_RETRY_MAX_MS = 30_000;
const EVENT_MAX_ATTEMPTS = 50;
const EVENT_STABLE_MS = 30_000;

/**
 * Long-lived `/api/remote.mux` client subscribed to the gateway `$events` stream.
 * Emits metadata callbacks only; payloads are interpreted by the caller.
 *
 * Resilience contract:
 *  - one socket at a time; each close schedules exactly one reconnect;
 *  - exponential backoff from 1s, capped at 30s (configurable for tests only);
 *  - at most `maxAttempts` consecutive failures, then `exhausted=true` and no more retries;
 *  - `getStatus()` never throws and is what /health reports while DSH or the stream is down.
 */
export class DshEventStream {
  /**
   * @param {{
   *   wsBaseUrl:string, cookie:string,
   *   onReady:(clientId:string)=>void,
   *   onWaterfall:(frame:object)=>void,
   *   onCancel:(eventId:string)=>void,
   *   onEmit:(event:string,args:any[])=>void,
   *   log?:(line:string)=>void,
   *   retryBaseMs?:number, retryMaxMs?:number, maxAttempts?:number, stableMs?:number,
   * }} options
   */
  constructor({
    wsBaseUrl,
    cookie,
    onReady,
    onWaterfall,
    onCancel,
    onEmit,
    log = () => {},
    retryBaseMs = EVENT_RETRY_BASE_MS,
    retryMaxMs = EVENT_RETRY_MAX_MS,
    maxAttempts = EVENT_MAX_ATTEMPTS,
    stableMs = EVENT_STABLE_MS,
  }) {
    this.url = `${wsBaseUrl}/api/remote.mux`;
    this.cookie = cookie;
    this.onReady = onReady;
    this.onWaterfall = onWaterfall;
    this.onCancel = onCancel;
    this.onEmit = onEmit;
    this.log = log;
    this.retryBaseMs = Math.max(100, Number(retryBaseMs) || EVENT_RETRY_BASE_MS);
    this.retryMaxMs = Math.max(this.retryBaseMs, Number(retryMaxMs) || EVENT_RETRY_MAX_MS);
    this.maxAttempts = Math.max(1, Number(maxAttempts) || EVENT_MAX_ATTEMPTS);
    this.stableMs = Math.max(0, Number(stableMs) || 0);
    this.ws = null;
    this.started = false;
    this.stopped = false;
    this.closedByUs = false;
    this.exhausted = false;
    this.retryDelayMs = this.retryBaseMs;
    this.clientId = null;
    this.reconnectTimer = null;
    this.stableTimer = null;
    this.nextRetryAt = null;
    this.attempts = 0;
    this.lastEventAt = null;
    this.lastReadyAt = null;
    this.lastError = null;
  }

  get connected() {
    return this.clientId !== null;
  }

  /** @returns {{connected:boolean,connecting:boolean,stopped:boolean,exhausted:boolean,attempts:number,maxAttempts:number,retryDelayMs:number,nextRetryAt:number|null,lastEventAt:number|null,lastReadyAt:number|null,lastError:string|null}} */
  getStatus() {
    return {
      connected: this.clientId !== null,
      connecting: this.ws !== null && this.clientId === null,
      stopped: this.stopped,
      exhausted: this.exhausted,
      attempts: this.attempts,
      maxAttempts: this.maxAttempts,
      retryDelayMs: this.retryDelayMs,
      nextRetryAt: this.nextRetryAt,
      lastEventAt: this.lastEventAt,
      lastReadyAt: this.lastReadyAt,
      lastError: this.lastError,
    };
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.closedByUs = false;
    this.exhausted = false;
    this.attempts = 0;
    this.retryDelayMs = this.retryBaseMs;
    this.nextRetryAt = null;
    this._connect();
  }

  stop() {
    this.started = false;
    this.stopped = true;
    this.closedByUs = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.reconnectTimer = null;
    this.stableTimer = null;
    this.nextRetryAt = null;
    this.clientId = null;
    const socket = this.ws;
    this.ws = null;
    if (!socket) return;
    try {
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      else socket.close(1000, 'bridge stopping');
    } catch {
      try {
        socket.terminate();
      } catch {
        /* ignore */
      }
    }
  }

  _connect() {
    if (this.stopped || this.exhausted) return;
    if (this.attempts >= this.maxAttempts) {
      this._giveUp(`retry budget ${this.maxAttempts} used`);
      return;
    }
    this.nextRetryAt = null;
    let socket;
    try {
      socket = new WebSocket(this.url, { headers: { cookie: this.cookie } });
    } catch (error) {
      this.lastError = `construct:${error?.message ?? error}`;
      this._scheduleReconnect(this.lastError);
      return;
    }
    this.ws = socket;
    socket.on('open', () => {
      if (this.ws !== socket) return;
      try {
        socket.send(JSON.stringify({ type: 'open', streamId: 'bridge-events', endpoint: '$events', payload: { args: {} } }));
      } catch (error) {
        this.lastError = `subscribe:${error?.message ?? error}`;
        this.log(`[dsh:events] subscribe failed (${this.lastError})`);
      }
    });
    socket.on('message', (data) => {
      if (this.ws !== socket) return;
      this.lastEventAt = Date.now();
      this._onMessage(data);
    });
    socket.on('error', (error) => {
      if (this.ws !== socket) return;
      this.lastError = String(error?.code ?? error?.message ?? 'unknown').slice(0, 120);
      this.log(`[dsh:events] socket error (${this.lastError})`);
    });
    socket.on('close', (code, reason) => {
      if (this.ws !== socket) return;
      const hadClient = this.clientId !== null;
      this.clientId = null;
      this.ws = null;
      if (this.stableTimer) clearTimeout(this.stableTimer);
      this.stableTimer = null;
      if (hadClient) {
        this.log('[dsh:events] stream closed after being ready; clearing pending interactions');
        this.onCancel?.('');
      }
      if (this.stopped || this.closedByUs) {
        this.nextRetryAt = null;
        return;
      }
      const detail = `code ${code}${reason?.length ? `, ${truncate(reason, 40)}` : ''}`;
      this._scheduleReconnect(detail);
    });
  }

  /** @param {string} detail */
  _scheduleReconnect(detail) {
    if (this.stopped || this.closedByUs || this.exhausted) return;
    this.attempts += 1;
    if (this.attempts >= this.maxAttempts) {
      this._giveUp(`${detail}; ${this.attempts} consecutive failure(s)`);
      return;
    }
    const delay = Math.min(this.retryDelayMs, this.retryMaxMs);
    this.nextRetryAt = Date.now() + delay;
    this.log(`[dsh:events] disconnected (${detail}); reconnect ${this.attempts}/${this.maxAttempts} in ${delay}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, delay);
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref();
    this.retryDelayMs = Math.min(delay * 2, this.retryMaxMs);
  }

  /** @param {string} reason */
  _giveUp(reason) {
    this.exhausted = true;
    this.nextRetryAt = null;
    if (!this.lastError) this.lastError = 'exhausted';
    this.log(`[dsh:events] giving up after ${this.attempts} failed attempt(s) (${truncate(reason, 120)}); /health reports events.exhausted=true, restart the bridge to retry`);
  }

  _onMessage(data) {
    let frame;
    try {
      frame = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (frame?.type === 'item' && frame.streamId === 'bridge-events') {
      const value = frame.value;
      if (!value || typeof value !== 'object') return;
      if (value.type === 'ready') {
        this.clientId = String(value.clientId ?? '');
        this.lastError = null;
        if (this.stableTimer) clearTimeout(this.stableTimer);
        this.stableTimer = null;
        if (this.stableMs > 0) {
          // Do not forgive earlier failures until this connection has proven stable;
          // otherwise a flapping gateway would reset the attempt budget forever.
          this.stableTimer = setTimeout(() => {
            this.stableTimer = null;
            this.attempts = 0;
            this.retryDelayMs = this.retryBaseMs;
          }, this.stableMs);
          if (typeof this.stableTimer.unref === 'function') this.stableTimer.unref();
        } else {
          this.attempts = 0;
          this.retryDelayMs = this.retryBaseMs;
        }
        this.exhausted = false;
        this.nextRetryAt = null;
        this.lastReadyAt = Date.now();
        this.lastEventAt = Date.now();
        this.log('[dsh:events] $events stream ready');
        this.onReady?.(this.clientId);
        return;
      }
      if (value.type === 'waterfall') {
        this.onWaterfall?.(value);
        return;
      }
      if (value.type === 'cancel') {
        this.onCancel?.(String(value.eventId ?? ''));
        return;
      }
      if (value.type === 'emit') {
        const args = Array.isArray(value.args) ? value.args : [];
        this.onEmit?.(String(value.event ?? ''), args);
      }
      return;
    }
    if (frame?.type === 'error') {
      this.log(`[dsh:events] stream error ${truncate(frame.error?.code, 60) ?? 'unknown'}`);
    }
  }
}
