/**
 * Experimental writable Codex adapter.
 *
 * Talks to `codex app-server` (JSON-RPC over stdio) instead of writing files:
 *  - resumes an existing Codex thread by id and starts a turn for a headset prompt;
 *  - streams agent-message deltas, turn status, and token usage back to the bridge;
 *  - routes command/file-change approvals to the headset and sends the decision back;
 *  - interrupts the current turn for "stop".
 *
 * The read-only Codex file adapter remains the source of truth for session discovery
 * and history. This class only augments it with live actions/events.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const OUTPUT_MAX = 100_000;
const START_TIMEOUT_MS = 90_000;
const REQUEST_TIMEOUT_MS = 90_000;
const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
]);
const LEGACY_APPROVAL_METHODS = new Set(['execCommandApproval', 'applyPatchApproval']);

function clamp(text, max) {
  const value = String(text ?? '');
  return value.length <= max ? value : value.slice(0, max);
}

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
}

/**
 * Resolve the Codex executable without relying on a shell. The npm shim itself is
 * Node, so a native binary lookup keeps stdio JSON-RPC deterministic on Windows.
 * @returns {{command:string, shell:boolean, label:string}}
 */
export function resolveCodexCommand() {
  const override = process.env.PICO_CODEX_BIN || process.env.CODEX_BIN;
  if (override) {
    return {
      command: override,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(override),
      label: override,
    };
  }
  if (process.platform === 'win32') {
    const npmRoot = path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@openai', 'codex');
    const vendorRoot = path.join(npmRoot, 'node_modules', '@openai', 'codex-win32-x64', 'vendor');
    const direct = path.join(vendorRoot, 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
    if (fs.existsSync(direct)) return { command: direct, shell: false, label: direct };
    try {
      for (const target of fs.readdirSync(vendorRoot)) {
        const candidate = path.join(vendorRoot, target, 'bin', 'codex.exe');
        if (fs.existsSync(candidate)) return { command: candidate, shell: false, label: candidate };
      }
    } catch {
      /* fall through to the shim */
    }
    const cmd = path.join(process.env.APPDATA || '', 'npm', 'codex.cmd');
    if (fs.existsSync(cmd)) return { command: cmd, shell: true, label: 'codex.cmd' };
  }
  return { command: 'codex', shell: process.platform === 'win32', label: 'codex' };
}

export class CodexWritable {
  /**
   * @param {{log?:(line:string)=>void, command?:string, cwd?:string, approvalPolicy?:string,
   *   onEvent?:(event:object)=>void, onServerRequest?:(request:object)=>void}} [options]
   */
  constructor(options = {}) {
    this.log = typeof options.log === 'function' ? options.log : () => {};
    this.commandOverride = options.command;
    this.cwd = options.cwd || process.cwd();
    this.approvalPolicy = options.approvalPolicy || 'on-request';
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
    this.onServerRequest = typeof options.onServerRequest === 'function' ? options.onServerRequest : () => {};
    this.child = null;
    this.ready = false;
    this.closed = false;
    this.seq = 0;
    this.starting = null;
    this.pending = new Map();
    this.serverRequests = new Map();
    this.loadedThreads = new Set();
    this.turnByThread = new Map();
    this.stderrLines = 0;
  }

  /** True while a turn or approval is still in flight; false after completion. */
  get busy() {
    return this.turnByThread.size > 0 || this.serverRequests.size > 0;
  }

  async start() {
    if (this.ready) return this;
    if (this.starting) return this.starting;
    this.starting = this._start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async _start() {
    if (this.closed) throw new Error('Codex writable adapter is closed');
    const resolved = this.commandOverride
      ? {
          command: this.commandOverride,
          shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.commandOverride),
          label: this.commandOverride,
        }
      : resolveCodexCommand();
    this.log(`[codex] starting app-server (${resolved.label})`);
    this.loadedThreads.clear();
    this.turnByThread.clear();
    this.serverRequests.clear();
    const child = spawn(resolved.command, ['app-server', '--listen', 'stdio://'], {
      cwd: this.cwd,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: resolved.shell,
      windowsHide: true,
    });
    this.child = child;
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => this._handleLine(line));
    child.stderr.on('data', (data) => {
      if (this.stderrLines > 40) return;
      this.stderrLines += 1;
      const text = String(data).trim();
      if (text) this.log(`[codex] ${clamp(text, 240)}`);
    });
    child.on('error', (error) => {
      this._failAll(error);
      this.log(`[codex] app-server spawn failed: ${error.message}`);
    });
    child.on('exit', (code, signal) => {
      this.ready = false;
      this.child = null;
      const error = new Error(`codex app-server exited (${code ?? signal ?? 'unknown'})`);
      this._failAll(error);
      this.log(`[codex] app-server exited (${code ?? signal ?? 'unknown'})`);
    });
    const init = await this.request(
      'initialize',
      {
        clientInfo: { name: 'pico-agent-cockpit', version: '0.1.0' },
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
      START_TIMEOUT_MS,
    );
    this.notify('initialized');
    this.ready = true;
    this.log(`[codex] app-server ready (${init?.userAgent ?? 'unknown'})`);
    return this;
  }

  _write(message) {
    if (!this.child?.stdin?.writable) throw new Error('codex app-server stdin is not writable');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  notify(method, params = {}) {
    this._write({ method, params });
  }

  request(method, params = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex ${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (message) => {
          clearTimeout(timer);
          if (message.error) {
            const error = new Error(message.error.message || `codex ${method} failed`);
            error.code = message.error.code;
            reject(error);
          } else {
            resolve(message.result);
          }
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        this._write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  _handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id !== undefined && message.method === undefined) {
      const pending = this.pending.get(message.id);
      if (pending) {
        this.pending.delete(message.id);
        pending.resolve(message);
      }
      return;
    }
    if (message.id !== undefined && typeof message.method === 'string') {
      this._handleServerRequest(message);
      return;
    }
    if (typeof message.method === 'string') this._handleNotification(message);
  }

  _respond(id, result) {
    try {
      this._write({ id, result });
    } catch (error) {
      this.log(`[codex] response write failed: ${error.message}`);
    }
  }

  _respondError(id, message) {
    try {
      this._write({ id, error: { code: -32601, message } });
    } catch (error) {
      this.log(`[codex] error response write failed: ${error.message}`);
    }
  }

  _handleServerRequest(message) {
    const { id, method, params = {} } = message;
    const threadId = typeof params.threadId === 'string' ? params.threadId : null;
    if (APPROVAL_METHODS.has(method) && threadId) {
      const pendingId = `codex-${threadId}-${id}`;
      this.serverRequests.set(pendingId, { id, method, threadId });
      const command = typeof params.command === 'string' ? params.command : undefined;
      const reason = typeof params.reason === 'string'
        ? params.reason
        : method === 'item/fileChange/requestApproval'
          ? `请求修改文件${params.grantRoot ? `：${params.grantRoot}` : ''}`
          : 'Codex 请求执行命令';
      const pending = {
        id: pendingId,
        kind: 'approval',
        tool: 'Codex',
        ...(command ? { command } : {}),
        reason,
      };
      this.onServerRequest({ type: 'pending', agentId: `codex:${threadId}`, pending });
      return;
    }
    if (LEGACY_APPROVAL_METHODS.has(method)) {
      const conversationId = typeof params.conversationId === 'string'
        ? params.conversationId
        : typeof params.threadId === 'string'
          ? params.threadId
          : null;
      if (conversationId) {
        const pendingId = `codex-${conversationId}-${id}`;
        this.serverRequests.set(pendingId, { id, method, threadId: conversationId, legacy: true });
        this.onServerRequest({
          type: 'pending',
          agentId: `codex:${conversationId}`,
          pending: {
            id: pendingId,
            kind: 'approval',
            tool: 'Codex',
            command: typeof params.command === 'string' ? params.command : undefined,
            reason: 'Codex 请求批准操作',
          },
        });
        return;
      }
    }
    if (method === 'item/tool/requestUserInput') {
      // Questions are not surfaced yet; answer empty so the turn can continue or fail
      // with a normal model error instead of hanging the app-server.
      this._respond(id, { answers: {} });
      this.log('[codex] auto-answered unsupported requestUserInput with empty answers');
      return;
    }
    this._respondError(id, `unsupported server request: ${method}`);
    this.log(`[codex] declined unsupported server request: ${method}`);
  }

  _handleNotification(message) {
    const { method, params = {} } = message;
    if (method === 'turn/started' && typeof params.threadId === 'string') {
      const turnId = params.turn?.id;
      if (turnId) this.turnByThread.set(params.threadId, turnId);
      this.onEvent({ type: 'status', agentId: `codex:${params.threadId}`, status: 'running' });
      return;
    }
    if (method === 'turn/completed' && typeof params.threadId === 'string') {
      const turn = params.turn ?? {};
      const status = turn.status === 'completed' ? 'done' : turn.status === 'interrupted' ? 'idle' : 'idle';
      this.turnByThread.delete(params.threadId);
      const lastMessage = [...(turn.items ?? [])]
        .reverse()
        .find((item) => item?.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim());
      if (lastMessage) {
        this.onEvent({
          type: 'output',
          agentId: `codex:${params.threadId}`,
          text: lastMessage.text,
          at: Date.now(),
        });
      }
      this.onEvent({ type: 'status', agentId: `codex:${params.threadId}`, status });
      this.onEvent({ type: 'turn', agentId: `codex:${params.threadId}`, turn });
      return;
    }
    if (method === 'item/agentMessage/delta' && typeof params.threadId === 'string') {
      this.onEvent({
        type: 'delta',
        agentId: `codex:${params.threadId}`,
        text: typeof params.delta === 'string' ? params.delta : '',
        at: Date.now(),
      });
      return;
    }
    if (method === 'item/completed' && typeof params.threadId === 'string') {
      const item = params.item;
      if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
        this.onEvent({
          type: 'output',
          agentId: `codex:${params.threadId}`,
          text: item.text,
          at: Date.now(),
        });
      }
      return;
    }
    if (method === 'thread/status/changed' && typeof params.threadId === 'string') {
      const type = params.status?.type;
      if (type === 'active') {
        // The app-server may reopen the thread after a turn while MCP workers finish;
        // only surface active as "running" while a turn is actually in flight.
        if (this.turnByThread.has(params.threadId)) {
          this.onEvent({ type: 'status', agentId: `codex:${params.threadId}`, status: 'running' });
        }
      } else if (type === 'idle') {
        this.onEvent({ type: 'status', agentId: `codex:${params.threadId}`, status: 'done' });
      } else if (type === 'systemError') {
        this.onEvent({ type: 'error', agentId: `codex:${params.threadId}`, message: 'Codex thread error' });
      }
      return;
    }
    if (method === 'thread/tokenUsage/updated' && typeof params.threadId === 'string') {
      const raw = params.tokenUsage ?? {};
      const total = raw.total ?? {};
      const last = raw.last ?? {};
      const totalCached = count(total.cachedInputTokens);
      const lastCached = count(last.cachedInputTokens);
      this.onEvent({
        type: 'usage',
        agentId: `codex:${params.threadId}`,
        usage: {
          inputTokens: Math.max(0, count(total.inputTokens) - totalCached),
          outputTokens: count(total.outputTokens),
          cacheReadTokens: totalCached,
          cacheWriteTokens: count(total.cacheWriteInputTokens),
          lastInputTokens: Math.max(0, count(last.inputTokens) - lastCached),
          lastOutputTokens: count(last.outputTokens),
          lastCacheReadTokens: lastCached,
          lastCacheWriteTokens: count(last.cacheWriteInputTokens),
          contextUsed: count(last.inputTokens),
          ...(Number.isFinite(raw.modelContextWindow) && raw.modelContextWindow > 0
            ? { contextWindow: Math.trunc(raw.modelContextWindow) }
            : {}),
        },
      });
      return;
    }
    if (method === 'error' && typeof params.threadId === 'string') {
      this.onEvent({
        type: 'error',
        agentId: `codex:${params.threadId}`,
        message: typeof params.message === 'string' ? params.message : 'Codex turn error',
      });
    }
  }

  /** Ensure a stored Codex thread is loaded in the app-server. */
  async _resumeThread(threadId) {
    if (this.loadedThreads.has(threadId)) return;
    try {
      await this.request(
        'thread/resume',
        {
          threadId,
          excludeTurns: true,
          approvalPolicy: this.approvalPolicy,
        },
        START_TIMEOUT_MS,
      );
      this.loadedThreads.add(threadId);
    } catch (error) {
      const message = String(error?.message ?? error);
      if (/already has an active writer|thread-store conflict/i.test(message)) {
        throw new Error('该 Codex 会话正被另一个 Codex 客户端占用；请先关闭对应窗口，或选择其他 Codex 会话');
      }
      // A thread that is already loaded/active can still accept turn/start.
      if (/already|active|running/i.test(message)) {
        this.loadedThreads.add(threadId);
        return;
      }
      throw new Error(`Codex 会话无法恢复：${message}`);
    }
  }

  /**
   * Resume a thread and start a turn.
   * @param {string} threadId
   * @param {string} text
   * @returns {Promise<{turnId:string|null}>}
   */
  async startTurn(threadId, text) {
    await this.start();
    await this._resumeThread(threadId);
    const result = await this.request(
      'turn/start',
      {
        threadId,
        input: [{ type: 'text', text: String(text), text_elements: [] }],
        approvalPolicy: this.approvalPolicy,
      },
      REQUEST_TIMEOUT_MS,
    );
    const turnId = result?.turn?.id ?? null;
    if (turnId) this.turnByThread.set(threadId, turnId);
    this.onEvent({ type: 'status', agentId: `codex:${threadId}`, status: 'running' });
    return { turnId };
  }

  /** @param {string} threadId */
  async cancel(threadId) {
    await this.start();
    const turnId = this.turnByThread.get(threadId);
    if (!turnId) throw new Error('Codex 当前没有可中断的轮次');
    await this.request('turn/interrupt', { threadId, turnId }, REQUEST_TIMEOUT_MS);
    return { turnId };
  }

  /**
   * @param {string} threadId
   * @param {string} [pendingId]
   * @param {boolean} approve
   */
  async resolveApproval(threadId, pendingId, approve) {
    await this.start();
    let key = pendingId;
    if (!key) {
      key = [...this.serverRequests.entries()].find(([, entry]) => entry.threadId === threadId)?.[0];
    }
    const entry = key ? this.serverRequests.get(key) : undefined;
    if (!entry) throw new Error('Codex 没有待处理的审批');
    let result;
    if (entry.method === 'item/commandExecution/requestApproval' || entry.method === 'item/fileChange/requestApproval') {
      result = { decision: approve ? 'accept' : 'decline' };
    } else {
      result = { decision: approve ? 'approved' : { denied: { rejection: 'declined from headset' } } };
    }
    this._respond(entry.id, result);
    this.serverRequests.delete(key);
    this.onServerRequest({
      type: 'resolved',
      agentId: `codex:${threadId}`,
      pendingId: key,
    });
    return { pendingId: key, decision: approve ? 'accept' : 'decline' };
  }

  _failAll(error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this._failAll(new Error('Codex writable adapter closed'));
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.stdin.end();
        child.kill();
      } catch {
        /* ignore */
      }
    }
  }
}
