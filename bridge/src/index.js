#!/usr/bin/env node
/**
 * PICO Spatial Bridge — PC side daemon.
 *
 *   node src/index.js --mode live|demo --host 127.0.0.1 --port 8765 --token dev-token
 *
 * live mode talks to the running DSH Web instance (0.2.2-rc.1 verified):
 *   - auth: --dsh-token <launch-url-or-token> exchange first, else derive the owner cookie offline
 *   - read: session/list -> unified Agent model; account/getProfile + getBalance -> Account
 *   - push: /api/remote.mux "$events" for live status and approval/question waterfalls
 *   - write: session/prompt, session/cancel, $events/result (approve/reject/answer), session/create (new_task)
 *
 * demo mode needs no DSH: three scripted mock agents advance running -> waiting_* -> done.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { authenticate, AuthError, normalizeDshUrl, defaultCredentialsPath } from './auth.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { CodexWritable } from './codex-writable.js';
import { assessDshVersion, computeCompatStatus, emptyFeatures, TESTED_DSH_VERSIONS } from './compat.js';
import { DshClient, DshEventStream, DshRpcError } from './dsh.js';
import { discoverDshUrl } from './dsh-discovery.js';
import { parseTurns } from './history.js';import { AgentRegistry, clampText, mapDshSessionItem, sortAgents } from './registry.js';
import { MockEngine } from './mock.js';
import { DEFAULT_DISCOVERY_PORT, DiscoveryResponder, PairingManager } from './pairing.js';
import { runSelfTest } from './selftest.js';
import { BridgeServer, SERVER_NAME, SERVER_VERSION, PROTOCOL_VERSION } from './server.js';
import { openSshTunnel, SshTunnelError } from './ssh-tunnel.js';

const LIVE_POLL_MS = 10_000;
const ACCOUNT_POLL_MS = 60_000;
const SOURCE_POLL_MS = 1_500;
const MAX_AGENTS = 0;
const MERGE_MS = 100;
const SNAPSHOT_MS = 30_000;
const DEMO_STEP_MS = 4_000;
const OUTPUT_ENRICH_LIMIT = 8;
const CODEX_OUTPUT_MAX = 100_000;
const CONTEXT_ENRICH_LIMIT = 6;
const CONTEXT_CACHE_MS = 60_000;
const HISTORY_CACHE_MS = 30_000;
const DEFAULT_PRESET = 'minimal';
const EVENT_MAX_ATTEMPTS = 50;
const READ_ONLY_SOURCE_PREFIXES = ['claude-code:'];

/**
 * DeepSeek 官方价格（2026-11，单位：元 / 百万 tokens；空闲时段为高峰价的一半）。
 * 来源：https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
 *
 * 注意：DeepSeek Harness 默认使用 deepseek-flash（V4.1-Flash），不是 pro。
 * 桥默认按会话 projections 里的实际模型自动选价（PICO_COST_MODEL=auto）。
 */
const DEFAULT_COST_MODEL = 'deepseek-flash';
const PRICING = {
  'deepseek-v4-pro': {
    hit: { idle: 0.15, peak: 0.30 },
    miss: { idle: 4.5, peak: 9.0 },
    output: { idle: 13.5, peak: 27.0 },
  },
  'deepseek-flash': {
    hit: { idle: 0.02, peak: 0.04 },
    miss: { idle: 1.0, peak: 2.0 },
    output: { idle: 4.0, peak: 8.0 },
  },
};
const MODEL_ALIASES = {
  'deepseek-flash': 'deepseek-flash',
  'deepseek-v4-flash': 'deepseek-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-flash',
  'deepseek-v4-pro': 'deepseek-v4-pro',
  'deepseek-pro': 'deepseek-v4-pro',
};

/** @param {string} model @returns {string} */
function normalizeCostModel(model) {
  const key = String(model ?? '').trim().toLowerCase();
  return MODEL_ALIASES[key] ?? (PRICING[key] ? key : DEFAULT_COST_MODEL);
}

/** @param {string} value @returns {string[]|null} */
function parseSources(value) {
  const valid = ['dsh', 'claude', 'codex'];
  if (value === undefined) return ['dsh'];
  if (value === true) return null;
  const list = [...new Set(String(value).split(',').map((item) => item.trim().toLowerCase()).filter(Boolean))];
  if (list.length === 0 || list.some((item) => !valid.includes(item))) return null;
  return list;
}

const log = (line) => {
  const stamp = new Date().toISOString().slice(11, 19);
  process.stdout.write(`[${stamp}] ${line}\n`);
};

/** 去掉 Markdown 标记，生成适合通知卡的纯文本摘要。 */
function notificationSummary(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const plain = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)]\([^)]*\)/g, '$1')
    .replace(/^[ \t]*#+[ \t]*/gm, '')
    .replace(/[*_~>#-]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
  return clampText(plain, 180);
}

/**
 * Live engine: DSH session/list + events -> unified model, plus write actions.
 */
class LiveEngine {
  constructor(options) {
    this.mode = 'live';
    this.options = options;
    this.registry = new AgentRegistry({ mergeMs: options.mergeMs, log });
    this._handlers = new Set();
    this._outputCache = new Map();
    this._lastOutputAt = new Map();
    this._contextCache = new Map();
    this._historyCache = new Map();
    this._prevRunning = new Set();
    this._notifiedIds = new Set();
    this._lastLogSignature = '';
    this._lastErrorCode = '';
    this._lastItems = [];
    this._pendingActionRefresh = null;
    this._outputBatch = new Set();
    this._outputTimer = null;
    this._refreshTimer = null;
    this._refreshing = false;
    this._refreshQueued = false;
    this._pollTimer = null;
    this._accountTimer = null;
    this.connected = false;
    this.version = 'unknown';
    this.compat = null;
    this.auth = null;
    this.dsh = null;
    this.events = null;
    this.account = null;
    this._accountSignature = '';
    this.startedAt = Date.now();
    this.defaultCwd = options.defaultCwd;
    this.agentPreset = options.agentPreset;
    this.costModel = options.costModel || process.env.PICO_COST_MODEL || 'auto';
    this.costTierOverride = options.costTier || process.env.PICO_COST_TIER || 'auto';
    this._modelBySession = new Map();
    this.maxAgents = options.maxAgents;
    this.sources = Array.isArray(options.sources) && options.sources.length > 0 ? options.sources : ['dsh'];
    this._fileSources = new Map();
    this._sourceTimer = null;
    this._sourceScanning = false;
    this._sourceScanQueued = false;
    this._dshError = null;
    this._sshTunnel = null;
    this.sshInfo = null;
    this._codexWritable = null;
    this._codexOverlay = new Map();
    this._codexBin = options.codexBin;
    this._codexApproval = options.codexApproval || 'on-request';
    this._codexReleaseTimer = null;
    if (this.sources.includes('claude')) {
      this._fileSources.set('claude', {
        adapter: new ClaudeAdapter({ home: options.claudeHome, log }),
        agents: new Map(),
        signatures: new Map(),
        health: { enabled: true, connected: false, lastEventAt: null, lastError: 'not scanned yet' },
      });
    }
    if (this.sources.includes('codex')) {
      this._fileSources.set('codex', {
        adapter: new CodexAdapter({ home: options.codexHome, log }),
        agents: new Map(),
        signatures: new Map(),
        health: { enabled: true, connected: false, lastEventAt: null, lastError: 'not scanned yet' },
      });
    }
  }

  /** @param {(frame:object)=>void} handler @returns {()=>void} */
  on(handler) {
    this._handlers.add(handler);
    return () => this._handlers.delete(handler);
  }

  async start() {
    if (this.sources.includes('dsh')) {
      try {
        if (this.options.ssh) {
          const ssh = this.options.ssh;
          if (ssh.startCommand && this.options.dshToken) {
            log('[ssh] --ssh-start ignored because --dsh-token was provided');
          }
          this._sshTunnel = await openSshTunnel({
            host: ssh.host,
            port: ssh.port,
            username: ssh.user,
            password: ssh.password,
            privateKeyPath: ssh.keyPath,
            passphrase: ssh.passphrase,
            hostFingerprint: ssh.fingerprint,
            remoteHost: ssh.remoteHost,
            remotePort: ssh.remotePort,
            startCommand: ssh.startCommand && !this.options.dshToken ? ssh.startCommand : null,
            startTimeoutMs: ssh.startTimeoutMs,
            log,
          });
          if (this._sshTunnel.token) this.options.dshToken = this._sshTunnel.token;
          this.options.dshUrl = `http://127.0.0.1:${this._sshTunnel.port}`;
          this.sshInfo = {
            host: ssh.host,
            port: ssh.port,
            user: ssh.user,
            remoteHost: ssh.remoteHost,
            remotePort: ssh.remotePort,
            localPort: this._sshTunnel.port,
            fingerprint: this._sshTunnel.fingerprint,
            managed: this._sshTunnel.managed,
          };
          log(`[ssh] DSH via ${ssh.user}@${ssh.host}:${ssh.port} -> ${ssh.remoteHost}:${ssh.remotePort}`);
        }
        await this._startDsh();
      } catch (error) {
        this._dshError = clampText(error?.message ?? error?.code ?? 'DSH unavailable', 200);
        this.connected = false;
        if (this.sources.length === 1) throw error;
        log(`[live] DSH unavailable (${error?.code ?? error?.name ?? 'error'}); continuing with read-only sources: ${this._fileSourceNames().join(', ')}`);
      }
    }
    await this._scanSources({ initial: true });
    this._sourceTimer = setInterval(() => void this._scanSources(), this.options.sourcePollMs);
    if (this._sourceTimer.unref) this._sourceTimer.unref();
  }

  async _startDsh() {
    if (this.options.dshAuto) {
      const found = await discoverDshUrl({ explicitUrl: 'auto', log });
      this.options.dshUrl = found.url;
      log(`[auth] DSH endpoint: ${found.url} (${found.source})`);
    }
    this.auth = await authenticate({
      dshUrl: this.options.dshUrl,
      dshToken: this.options.dshToken,
      credentialsPath: this.options.credentialsPath,
      log,
    });
    this.dsh = new DshClient({
      baseUrl: this.auth.baseUrl,
      authority: this.auth.authority,
      cookie: this.auth.cookie,
      clientVersion: `pico-bridge/${SERVER_VERSION}`,
      log,
    });
    this.version = await this.dsh.fetchVersion();
    const versionAssessment = assessDshVersion(this.version);
    this.compat = {
      dshVersion: this.version,
      version: versionAssessment,
      features: emptyFeatures(),
      checkedAt: Date.now(),
    };
    this.compat.features.auth = true;
    if (versionAssessment.status !== 'ok') {
      log(`[compat] DSH ${this.version} is ${versionAssessment.status}: ${versionAssessment.reason}`);
    }
    log(`[live] DSH ${this.version} at ${this.auth.baseUrl} (auth via ${this.auth.via})`);
    await this.refresh({ initial: true });
    await this._fetchAccount({ initial: true });
    this._startEvents();
    this._pollTimer = setInterval(() => void this.refresh(), this.options.pollMs);
    if (this._pollTimer.unref) this._pollTimer.unref();
    this._accountTimer = setInterval(() => void this._fetchAccount({}), this.options.accountPollMs);
    if (this._accountTimer.unref) this._accountTimer.unref();
  }

  async stop() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    if (this._accountTimer) clearInterval(this._accountTimer);
    if (this._sourceTimer) clearInterval(this._sourceTimer);
    this._pollTimer = null;
    this._accountTimer = null;
    this._sourceTimer = null;
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
    if (this._outputTimer) clearTimeout(this._outputTimer);
    this._refreshTimer = null;
    this._outputTimer = null;
    this.events?.stop();
    this.events = null;
    this.registry.dispose();
    if (this._codexReleaseTimer) {
      clearTimeout(this._codexReleaseTimer);
      this._codexReleaseTimer = null;
    }
    await this._codexWritable?.close();
    this._codexWritable = null;
    if (this._sshTunnel) {
      await this._sshTunnel.close().catch(() => {});
      this._sshTunnel = null;
    }
  }

  /** @returns {string[]} */
  _fileSourceNames() {
    return [...this._fileSources.keys()];
  }

  /**
   * Poll every enabled file adapter, diff its agents against the previous scan and push
   * agent.updated / agent.removed frames through the engine broadcaster.
   * @param {{initial?:boolean}} [options]
   */
  async _scanSources(options = {}) {
    if (this._fileSources.size === 0) return;
    if (this._sourceScanning) {
      this._sourceScanQueued = true;
      return;
    }
    this._sourceScanning = true;
    try {
      for (const [name, state] of this._fileSources) {
        let agents = [];
        try {
          agents = await state.adapter.scan();
        } catch (error) {
          state.health = {
            ...state.health,
            connected: false,
            lastError: clampText(error?.message ?? 'scan failed', 160),
          };
          log(`[${name}] scan failed (${error?.code ?? error?.name ?? 'error'})`);
          continue;
        }
        const previousAgents = state.agents;
        const next = new Map();
        for (const agent of agents) {
          if (!agent?.id) continue;
          next.set(agent.id, name === 'codex' ? this._mergeCodexOverlay(agent) : agent);
        }
        const changed = [];
        for (const [id, agent] of next) {
          let signature;
          try {
            signature = JSON.stringify(agent);
          } catch {
            continue;
          }
          if (state.signatures.get(id) === signature) continue;
          state.signatures.set(id, signature);
          changed.push(agent);
        }
        const removed = [];
        for (const id of state.agents.keys()) {
          if (next.has(id)) continue;
          removed.push(id);
          state.signatures.delete(id);
        }
        state.agents = next;
        this._detectNotifications(previousAgents, changed, { initial: options.initial === true });
        for (const agent of changed) this._emit({ type: 'agent.updated', agent, at: Date.now() });
        for (const id of removed) this._emit({ type: 'agent.removed', agentId: id });
        state.health = { ...state.adapter.getHealth(), count: next.size };
        if (changed.length > 0 || removed.length > 0) {
          state.health.lastEventAt = Date.now();
          log(`[${name}] scan ok: ${next.size} agents (${changed.length} updated, ${removed.length} removed)`);
        } else if (options.initial) {
          log(`[${name}] initial scan: ${next.size} agents${state.health.connected === true ? '' : ' (degraded)'}`);
        }
      }
    } finally {
      this._sourceScanning = false;
      if (this._sourceScanQueued) {
        this._sourceScanQueued = false;
        setTimeout(() => void this._scanSources(), 250).unref?.();
      }
    }
  }

  /** @returns {{version:string, connected:boolean, events:object, sources:object, degraded:boolean, uptime:number}} */
  getHealth() {
    const eventStatus = this.events?.getStatus();
    const dshEnabled = this.sources.includes('dsh');
    const sources = {
      dsh: {
        enabled: dshEnabled,
        connected: dshEnabled && this.connected === true,
        version: this.version,
        lastEventAt: eventStatus?.lastEventAt ?? null,
        count: this.registry.size,
        lastError: dshEnabled ? (this._dshError ?? eventStatus?.lastError ?? null) : null,
      },
    };
    for (const name of ['claude', 'codex']) {
      const state = this._fileSources.get(name);
      sources[name] = state
        ? { ...state.health, count: state.agents.size }
        : { enabled: false, connected: false, lastEventAt: null, count: 0, lastError: null };
      if (name === 'codex') sources[name].writable = Boolean(this._codexWritable?.ready);
    }
    const fileDegraded = [...this._fileSources.values()].some((state) => state.health.connected !== true);
    const degraded = dshEnabled
      ? this.connected !== true || eventStatus?.connected !== true || fileDegraded
      : fileDegraded;
    const compat = this.compat
      ? {
          dshVersion: this.compat.dshVersion,
          testedVersions: TESTED_DSH_VERSIONS,
          versionStatus: this.compat.version.status,
          status: computeCompatStatus(this.compat.version.status, {
            ...this.compat.features,
            events: eventStatus ? eventStatus.connected === true : null,
          }),
          features: {
            ...this.compat.features,
            events: eventStatus ? eventStatus.connected === true : null,
          },
          note: this.compat.version.reason,
          checkedAt: this.compat.checkedAt,
        }
      : null;
    return {
      version: this.version,
      connected: this.connected === true,
      uptime: Math.floor((Date.now() - this.startedAt) / 1000),
      sources,
      ssh: this.sshInfo,
      degraded,
      compat,
      events: eventStatus
        ? {
            connected: eventStatus.connected === true,
            lastEventAt: eventStatus.lastEventAt ?? null,
            lastReadyAt: eventStatus.lastReadyAt ?? null,
            reconnectAttempts: eventStatus.attempts,
            maxAttempts: eventStatus.maxAttempts,
            retryDelayMs: eventStatus.retryDelayMs,
            nextRetryAt: eventStatus.nextRetryAt ?? null,
            exhausted: eventStatus.exhausted === true,
            lastError: eventStatus.lastError ?? null,
          }
        : { connected: false, lastEventAt: null, lastReadyAt: null, reconnectAttempts: 0, maxAttempts: 0, retryDelayMs: 0, nextRetryAt: null, exhausted: false, lastError: dshEnabled ? 'event stream not started' : 'DSH source disabled' },
    };
  }

  /** @returns {object|null} */
  getAccount() {
    return this.account;
  }

  /** @returns {Array<object>} merged DSH + read-only file agents, sorted and capped */
  getAgents() {
    const agents = [...this.registry.snapshot()];
    for (const state of this._fileSources.values()) agents.push(...state.agents.values());
    const sorted = sortAgents(agents);
    return this.maxAgents > 0 ? sorted.slice(0, this.maxAgents) : sorted;
  }

  /**
   * One-step conversation history for the headset pager.
   *
   * offset=1 → the most recent completed turn before the live card (or the latest
   * completed turn when the current turn is still open); offset=2 → one turn older.
   * Returns one {turn,prompt,response} pair plus hasMore.
   * @param {string} agentId
   * @param {number} [offset]
   */
  async getHistory(agentId, offset = 1) {
    if (!this.dsh || typeof agentId !== 'string' || !agentId.startsWith('dsh:')) {
      return { turns: [], total: 0, hasMore: false, offset, loadedTurns: [] };
    }
    const sessionId = agentId.slice('dsh:'.length);
    const requested = Math.max(0, Math.trunc(Number(offset) || 0));
    let cache = this._historyCache.get(sessionId);
    if (!cache || Date.now() - cache.at > HISTORY_CACHE_MS) {
      cache = { records: [], oldestSeq: null, hasMore: true, at: Date.now() };
      this._historyCache.set(sessionId, cache);
    }

    // offset=0: metadata only (total + already-loaded turn numbers) for the rail.
    if (requested === 0) {
      if (cache.records.length === 0 && cache.hasMore) {
        await this._fetchHistoryPage(sessionId, cache).catch(() => false);
      }
      // 预取最近约 20 轮，让滑轨上「已加载」区域与 DSH 的观感一致。
      let preloadPages = 0;
      let parsed = parseTurns(cache.records);
      while (preloadPages < 6 && parsed.turns.length < 20 && cache.hasMore) {
        const fetched = await this._fetchHistoryPage(sessionId, cache).catch(() => false);
        if (!fetched) break;
        parsed = parseTurns(cache.records);
        preloadPages += 1;
      }
      cache.at = Date.now();
      return {
        turns: [],
        total: parsed.turns.length,
        hasMore: cache.hasMore === true,
        offset: 0,
        openTurn: parsed.openTurn,
        loadedTurns: parsed.turns.map((turn) => turn.turn),
      };
    }

    let parsed = parseTurns(cache.records);
    let pageFetches = 0;
    while (pageFetches < 30) {
      const skip = parsed.openTurn ? 0 : 1;
      const targetIndex = parsed.turns.length - 1 - skip - (requested - 1);
      if (targetIndex >= 0 || !cache.hasMore) break;
      const fetched = await this._fetchHistoryPage(sessionId, cache);
      if (!fetched) break;
      parsed = parseTurns(cache.records);
      pageFetches += 1;
    }
    cache.at = Date.now();

    const skip = parsed.openTurn ? 0 : 1;
    const targetIndex = parsed.turns.length - 1 - skip - (requested - 1);
    if (targetIndex < 0) {
      return {
        turns: [],
        total: parsed.turns.length,
        hasMore: cache.hasMore === true,
        offset: requested,
        loadedTurns: parsed.turns.map((turn) => turn.turn),
      };
    }
    const turn = parsed.turns[targetIndex];
    return {
      turns: [
        {
          turn: turn.turn,
          prompt: clampText(turn.prompt, 50_000),
          response: clampText(turn.response, 50_000),
          at: turn.at || null,
        },
      ],
      total: parsed.turns.length,
      hasMore: targetIndex > 0 || cache.hasMore === true,
      offset: requested,
      openTurn: parsed.openTurn,
      loadedTurns: parsed.turns.map((turn) => turn.turn),
    };
  }

  /** @param {string} sessionId @param {object} cache @returns {Promise<boolean>} */
  async _fetchHistoryPage(sessionId, cache) {
    const page = await this.dsh.sessionPage(sessionId, {
      beforeSeq: Number.isFinite(cache.oldestSeq) ? cache.oldestSeq : undefined,
      maxMessages: 120,
    });
    const records = Array.isArray(page?.records) ? page.records : [];
    const seqs = records.map((record) => Number(record?.event?.seq)).filter(Number.isFinite);
    if (seqs.length === 0) {
      cache.hasMore = false;
      return false;
    }
    const firstSeq = Math.min(...seqs);
    if (Number.isFinite(cache.oldestSeq) && firstSeq >= cache.oldestSeq) {
      cache.hasMore = false;
      return false;
    }
    const existing = new Set(cache.records.map((record) => record?.event?.seq));
    const prepend = records.filter((record) => !existing.has(record?.event?.seq));
    cache.records = [...prepend, ...cache.records];
    cache.oldestSeq = firstSeq;
    cache.hasMore = page?.hasMore !== false && cache.records.length < 20_000;
    if (cache.records.length > 24_000) cache.records = cache.records.slice(-24_000);
    return true;
  }

  /**
   * Full reconcile against session/list.
   * @param {{initial?:boolean}} [options]
   */
  /**
   * 检测 Agent 状态变化并推送头显通知：
   * - running/waiting_* -> done 且产生新输出：完成通知
   * - 新出现 pending：待审批/待回答通知
   * - 新进入 error：错误通知
   * 首次快照不通知，避免重连后对历史会话刷屏。
   * @param {Map<string,object>} previousAgents
   * @param {Array<object>} agents
   * @param {{initial?:boolean}} [options]
   */
  _detectNotifications(previousAgents, agents, options = {}) {
    if (options.initial || !(previousAgents instanceof Map)) return;
    for (const agent of agents) {
      if (!agent?.id) continue;
      const previous = previousAgents.get(agent.id);
      if (!previous) continue;
      const previousPending = Array.isArray(previous.pending) ? previous.pending.length : 0;
      const nextPending = Array.isArray(agent.pending) ? agent.pending.length : 0;
      let kind = null;
      let level = 'info';
      let body = '';
      let at = agent.updatedAt || Date.now();
      if (nextPending > 0 && previousPending === 0) {
        const first = agent.pending[0] ?? {};
        const waitingAnswer = first.kind === 'question' || first.kind === 'answer' || agent.status === 'waiting_answer';
        kind = waitingAnswer ? 'waiting_answer' : 'waiting_approval';
        level = 'warn';
        body = first.reason || first.command || first.tool || (waitingAnswer ? 'Agent 有一个问题需要回答。' : 'Agent 有一个操作需要批准。');
      } else if (previous.status !== 'error' && agent.status === 'error') {
        kind = 'error';
        level = 'alert';
        body = notificationSummary(agent.lastOutput?.text) || 'Agent 进入错误状态。';
      } else if (
        previous.status !== 'done' &&
        agent.status === 'done' &&
        ['running', 'waiting_approval', 'waiting_answer'].includes(previous.status)
      ) {
        kind = 'agent_completed';
        level = 'info';
        body = notificationSummary(agent.lastOutput?.text) || 'Agent 已完成本轮输出。';
        at = agent.lastOutput?.at || at;
      }
      if (!kind) continue;
      const id = `${agent.id}:${kind}:${at}`;
      if (this._notifiedIds.has(id)) continue;
      this._notifiedIds.add(id);
      if (this._notifiedIds.size > 200) {
        const oldest = this._notifiedIds.values().next().value;
        if (oldest) this._notifiedIds.delete(oldest);
      }
      this._emit({
        type: 'notification',
        id,
        kind,
        level,
        agentId: agent.id,
        title: agent.title || 'Agent',
        body: clampText(body, 180),
        at: Date.now(),
      });
    }
  }

  async refresh(options = {}) {
    if (!this.dsh) return;
    if (this._refreshing) {
      this._refreshQueued = true;
      return;
    }
    this._refreshing = true;
    try {
      const items = await this.dsh.listSessions();
      this.connected = true;
      this._lastItems = items;
      if (this.compat) this.compat.features.sessionList = true;
      const now = Date.now();
      const currentRunning = new Set(items.filter((item) => item.running === true).map((item) => `dsh:${String(item.sessionId)}`));
      for (const id of this._prevRunning) if (!currentRunning.has(id)) this._outputCache.delete(id);
      this._prevRunning = currentRunning;
      const pendingMap = this.registry.pendingMap();
      let agents = items.map((item) => {
        const id = `dsh:${String(item.sessionId)}`;
        const cached = this._outputCache.get(id);
        const lastOutput =
          cached && cached.key === item.updatedAt && !item.running ? cached.output : undefined;
        return mapDshSessionItem(item, {
          pending: pendingMap.get(id) ?? [],
          lastOutput: lastOutput ?? undefined,
          now,
        });
      });
      agents = sortAgents(agents);
      const mapped = this.maxAgents > 0 ? agents.slice(0, this.maxAgents) : agents;
      const previousAgents = new Map(this.registry.snapshot().map((agent) => [agent.id, agent]));
      await this._enrichOutputs(mapped);
      await this._enrichContext(mapped);
      this._applyCosts(mapped);
      this.registry.replaceAll(mapped);
      this._detectNotifications(previousAgents, mapped, { initial: options.initial === true });
      this._pruneOutputCache(items);
      if (options.initial || this._lastLogSignature !== signatureOfList(items)) {
        this._lastLogSignature = signatureOfList(items);
        const running = items.filter((item) => item.running === true).length;
        log(`[live] session/list ok: ${items.length} sessions (running ${running}), mapped ${mapped.length} agents`);
      }
      this._refreshQueued = false;
    } catch (error) {
      this.connected = false;
      if (this.compat) this.compat.features.sessionList = false;
      const code = error instanceof DshRpcError ? `${error.endpoint}:${error.code}` : error?.code ?? error?.name;
      if (this._lastErrorCode !== code) {
        this._lastErrorCode = code;
        log(`[live] session/list failed (${code}); keeping last snapshot, ${this.events?.connected ? 'event stream still connected' : 'will retry on next poll'}`);
      }
    } finally {
      this._refreshing = false;
      if (this._refreshQueued) {
        this._refreshQueued = false;
        this._scheduleRefresh(150);
      }
    }
  }

  /**
   * Fill lastOutput for the agents a headset is most likely to look at:
   * every running agent plus the most recent still-unenriched ones.
   * @param {Array<object>} agents sorted selected agents (mutated in place)
   */
  async _enrichOutputs(agents) {
    const targets = [];
    let extra = 0;
    for (const agent of agents) {
      const id = agent.id;
      if (agent.status === 'running' || agent.status === 'waiting_approval' || agent.status === 'waiting_answer') {
        targets.push(id);
      } else if (extra < OUTPUT_ENRICH_LIMIT && !this._outputCache.has(id)) {
        targets.push(id);
        extra += 1;
      }
      if (targets.length >= OUTPUT_ENRICH_LIMIT + 12) break;
    }
    if (targets.length === 0) return;
    const results = await Promise.allSettled(
      targets.map(async (id) => {
        const sessionId = id.slice('dsh:'.length);
        const output = await this.dsh.lastAssistantOutput(sessionId);
        return { id, output };
      }),
    );
    const outputs = new Map();
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value.output) outputs.set(result.value.id, result.value.output);
    }
    for (const agent of agents) {
      const output = outputs.get(agent.id);
      if (!output) continue;
      agent.lastOutput = output;
      const item = this._lastItems.find((entry) => `dsh:${String(entry.sessionId)}` === agent.id);
      this._outputCache.set(agent.id, { key: item?.updatedAt, output });
      this._lastOutputAt.set(agent.id, Date.now());
    }
  }

  /**
   * Enrich context-window pressure for the sessions a headset is most likely to look at.
   *
   * `session/list` only carries cached projections for cold sessions and no context pressure;
   * a readable/attached session must be queried through `session/projections` instead.
   * @param {Array<object>} agents sorted agents (mutated in place)
   */
  async _enrichContext(agents) {
    if (!this.dsh) return;
    const now = Date.now();
    const targets = [];
    for (const agent of agents) {
      if (!agent.id?.startsWith('dsh:')) continue;
      const cached = this._contextCache.get(agent.id);
      if (cached) {
        if (now - cached.at < CONTEXT_CACHE_MS) {
          this._applyContext(agent, cached.contextUsed, cached.contextWindow);
          if (cached.lastUserInput) agent.lastUserInput = cached.lastUserInput;
          if (cached.turnCount) agent.turnCount = cached.turnCount;
          continue;
        }
        this._contextCache.delete(agent.id);
      }
      const isActive = agent.status === 'running' || agent.status === 'waiting_approval' || agent.status === 'waiting_answer';
      if (isActive || targets.length < CONTEXT_ENRICH_LIMIT) targets.push(agent);
      if (targets.length >= CONTEXT_ENRICH_LIMIT + 2) break;
    }
    if (targets.length === 0) return;

    const results = await Promise.allSettled(
      targets.map(async (agent) => {
        const sessionId = agent.id.slice('dsh:'.length);
        const projections = await this.dsh.rpc('session/projections', { request: { sessionId } });
        return { agent, projections };
      }),
    );
    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      const { agent, projections } = result.value;
      if (projections?.kind !== 'sequenced') continue;
      if (this.compat) this.compat.features.projections = true;
      const sessionId = agent.id.slice('dsh:'.length);
      const modelSelection = projections?.values?.modelSelection;
      const model = modelSelection?.next?.model ?? modelSelection?.lastUsed?.model;
      if (model) this._modelBySession.set(sessionId, normalizeCostModel(model));
      // session/list 的缓存投影通常不带 turnOutline；这里从实时 projections 补「最近一轮用户指令」。
      const turns = Array.isArray(projections?.values?.turnOutline) ? projections.values.turnOutline : [];
      const lastPrompt = turns[turns.length - 1]?.prompt;
      const lastUserInput = typeof lastPrompt === 'string' && lastPrompt.trim()
        ? clampText(lastPrompt, 50_000)
        : undefined;
      if (lastUserInput) agent.lastUserInput = lastUserInput;
      const turnCount =
        Number(projections?.values?.sessionStats?.turns) || Number(turns[turns.length - 1]?.turn) || undefined;
      if (turnCount) agent.turnCount = turnCount;
      const pressure = projections?.values?.contextPressure;
      if (!pressure) continue;
      const contextUsed = Number(pressure.pressureTokens);
      const contextWindow = Number(pressure.contextWindow);
      if (!Number.isFinite(contextUsed) || !Number.isFinite(contextWindow) || contextWindow <= 0) continue;
      this._applyContext(agent, Math.max(0, Math.trunc(contextUsed)), Math.max(0, Math.trunc(contextWindow)));
      this._contextCache.set(agent.id, {
        at: now,
        contextUsed: Math.max(0, Math.trunc(contextUsed)),
        contextWindow: Math.max(0, Math.trunc(contextWindow)),
        lastUserInput,
        turnCount,
      });
    }
  }

  /** @param {string} sessionId @returns {string} */
  _modelForSession(sessionId) {
    if (this.costModel && this.costModel !== 'auto') return normalizeCostModel(this.costModel);
    return normalizeCostModel(this._modelBySession.get(String(sessionId)) ?? DEFAULT_COST_MODEL);
  }

  /**
   * Attach per-agent estimated cost after context enrichment has revealed each session's model.
   * @param {Array<object>} agents
   */
  _applyCosts(agents) {
    for (const agent of agents) {
      if (agent.source !== 'dsh' || !agent.usage) continue;
      const sessionId = agent.id.slice('dsh:'.length);
      const model = this._modelForSession(sessionId);
      const cost = this._computeCost(agent.usage, model);
      if (cost == null) continue;
      const tier = this._costTier();
      const modelLabel = this.costModel === 'auto' ? model : normalizeCostModel(this.costModel);
      agent.usage = {
        ...agent.usage,
        cost,
        costCurrency: 'CNY',
        model: agent.usage.model ?? modelLabel,
        cacheWriteTokens: agent.usage.cacheWriteTokens ?? 0,
        costNote:
          `按 DeepSeek 官方 token 价估算（${tier === 'peak' ? '高峰' : '空闲'}时段；` +
          `${modelLabel}；会话累计口径，可能高于今日实际；节假日未细分）`,
      };
    }
  }

  /** @param {object} agent @param {number} contextUsed @param {number} contextWindow */
  _applyContext(agent, contextUsed, contextWindow) {
    if (!Number.isFinite(contextUsed) || !Number.isFinite(contextWindow) || contextWindow <= 0) return;
    agent.usage = { ...(agent.usage ?? {}), contextUsed, contextWindow };
  }

  /** Drop cache rows for sessions no longer listed. @param {Array<object>} items */
  _pruneOutputCache(items) {
    if (this._outputCache.size <= items.length + 32) return;
    const live = new Set(items.map((item) => `dsh:${String(item.sessionId)}`));
    for (const id of this._outputCache.keys()) if (!live.has(id)) this._outputCache.delete(id);
  }

  /** @param {object} options */
  async _fetchAccount({ initial = false } = {}) {
    try {
      const parts = await this.dsh.fetchAccountParts();
      const usageToday = {
        ...this._usageToday(),
        ...this._costEstimate(parts.balance),
      };
      const account = {
        provider: 'dsh',
        profile: parts.profile
          ? { name: clampText(parts.profile.name ?? 'DSH 用户', 40), contactMasked: String(parts.profile.contact ?? '') }
          : { name: 'DSH 用户' },
        balance: parts.balance,
        bonusWallets: parts.bonusWallets,
        usageToday,
        updatedAt: Date.now(),
      };
      this.account = account;
      if (this.compat) this.compat.features.account = true;
      const signature = JSON.stringify({ ...account, updatedAt: 0 });
      if (initial || signature !== this._accountSignature) {
        this._accountSignature = signature;
        this._emit({ type: 'account.updated', account });
        log(`[live] account ok: profile=${parts.profile ? 'yes' : 'no'}, wallets=${parts.balance.length}${parts.errors.length ? `, partial (${parts.errors.join(',')})` : ''}`);
      }
    } catch (error) {
      if (this.compat) this.compat.features.account = false;
      const code = error instanceof DshRpcError ? `${error.endpoint}:${error.code}` : error?.message;
      log(`[live] account fetch failed (${String(code).slice(0, 80)})`);
    }
  }

  /** @returns {'idle'|'peak'} 官方计费时段（北京时间工作日 9-12、14-18 为高峰） */
  _costTier(now = Date.now()) {
    if (this.costTierOverride === 'peak' || this.costTierOverride === 'idle') return this.costTierOverride;
    const beijing = new Date(now + 8 * 3_600_000);
    const day = beijing.getUTCDay();
    const hour = beijing.getUTCHours() + beijing.getUTCMinutes() / 60;
    const weekday = day >= 1 && day <= 5;
    const peak = weekday && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
    return peak ? 'peak' : 'idle';
  }

  /** @param {string} [model] @returns {{hit:object,miss:object,output:object}} */
  _pricing(model) {
    return PRICING[normalizeCostModel(model ?? DEFAULT_COST_MODEL)] ?? PRICING[DEFAULT_COST_MODEL];
  }

  /**
   * Token-priced cost estimate for one usage block.
   * @param {{inputTokens?:number,outputTokens?:number,cacheReadTokens?:number}} usage
   * @param {string} [model] actual model id (defaults to the configured cost model)
   * @returns {number|null}
   */
  _computeCost(usage, model) {
    if (!usage) return null;
    const pricing = this._pricing(model);
    const tier = this._costTier();
    const hit = Number(usage.cacheReadTokens) || 0;
    const miss = Number(usage.inputTokens) || 0;
    const output = Number(usage.outputTokens) || 0;
    const cost =
      (hit / 1_000_000) * pricing.hit[tier] +
      (miss / 1_000_000) * pricing.miss[tier] +
      (output / 1_000_000) * pricing.output[tier];
    return Number(cost.toFixed(4));
  }

  /**
   * Estimate today's spend from the CNY wallet delta.
   *
   * Kept as a secondary cross-check; the primary cost comes from token pricing
   * (`_computeCost`) because DSH exposes no per-turn billing.
   * @param {Array<{currency?:string,amount?:number}>} balance
   */
  _costEstimate(balance) {
    const cny = Array.isArray(balance) ? balance.find((wallet) => wallet?.currency === 'CNY') : null;
    const current = Number(cny?.amount);
    if (!Number.isFinite(current)) {
      return { balanceEstimate: null, balanceEstimateSource: 'balance-delta', balanceEstimateNote: 'DSH 未返回人民币余额' };
    }
    const dayKey = this._localDayKey();
    let state = this._readAccountState();
    if (!state || state.day !== dayKey || !Number.isFinite(state.startBalance)) {
      state = { day: dayKey, startBalance: current, startedAt: Date.now() };
      this._writeAccountState(state);
    }
    return {
      balanceEstimate: Math.max(0, Number((Number(state.startBalance) - current).toFixed(2))),
      balanceEstimateSource: 'balance-delta',
      balanceEstimateNote: '余额差额交叉校验：今日首次观测余额 − 当前余额（桥重启后重新起算）',
    };
  }

  /** @returns {string} local YYYY-MM-DD */
  _localDayKey() {
    const date = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  /** @returns {string} */
  _accountStatePath() {
    return path.join(os.homedir(), '.pico-space-bridge', 'account-day.json');
  }

  /** @returns {object|null} */
  _readAccountState() {
    try {
      return JSON.parse(fs.readFileSync(this._accountStatePath(), 'utf8'));
    } catch {
      return null;
    }
  }

  /** @param {object} state */
  _writeAccountState(state) {
    try {
      const file = this._accountStatePath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(state));
    } catch {
      // estimation is best-effort only
    }
  }

  /**
   * Local-midnight aggregation over sessions updated today.
   *
   * Caveat: `tokenUsage` is a per-Session cumulative projection, not a per-day ledger, so a
   * session that started yesterday and is still active contributes its lifetime tokens.
   * Cost uses DeepSeek's public token prices, picking each session's actual model when known.
   * @returns {object} approximate usage summary for the current local day
   */
  _usageToday() {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const since = startOfDay.getTime();
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let sessions = 0;
    let cost = 0;
    for (const item of this._lastItems) {
      if ((Number(item.updatedAt) || 0) < since) continue;
      const usage = item.projections?.values?.tokenUsage ?? {};
      const sessionUsage = {
        inputTokens: Number(usage.uncachedInputTokens) || 0,
        outputTokens: Number(usage.outputTokens) || 0,
        cacheReadTokens: Number(usage.cacheReadTokens) || 0,
      };
      inputTokens += sessionUsage.inputTokens;
      outputTokens += sessionUsage.outputTokens;
      cacheReadTokens += sessionUsage.cacheReadTokens;
      sessions += 1;
      cost += this._computeCost(sessionUsage, this._modelForSession(item.sessionId)) ?? 0;
    }
    const tier = this._costTier();
    const modelLabel = this.costModel === 'auto'
      ? '按每个会话实际模型自动选价（当前 DSH 为 deepseek-flash）'
      : `模型 ${normalizeCostModel(this.costModel)}`;
    return {
      inputTokens: Math.trunc(inputTokens),
      outputTokens: Math.trunc(outputTokens),
      cacheReadTokens: Math.trunc(cacheReadTokens),
      sessions,
      cost: Number(cost.toFixed(4)),
      costAvailable: true,
      costSource: 'token-pricing',
      costNote: `按 DeepSeek 官方 token 价估算（${tier === 'peak' ? '高峰' : '空闲'}时段；${modelLabel}；` +
        '会话累计口径，可能高于今日实际；节假日未细分）',
      approximate: true,
      basis: 'session/list tokenUsage summed for sessions with updatedAt >= local midnight; tokenUsage is per-session cumulative',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'local',
      utcOffsetMinutes: -new Date().getTimezoneOffset(),
      dayStart: new Date(since).toISOString(),
    };
  }

  _startEvents() {
    this.events = new DshEventStream({
      wsBaseUrl: this.auth.wsBaseUrl,
      cookie: this.auth.cookie,
      maxAttempts: this.options.eventsMaxAttempts,
      onReady: () => {
        if (this.compat) this.compat.features.events = true;
        log('[live] $events stream connected: live status + approval/question forwarding enabled');
        this._scheduleRefresh(200);
      },
      onWaterfall: (frame) => this._onWaterfall(frame),
      onCancel: (eventId) => this._onCancel(eventId),
      onEmit: (event, args) => this._onEmit(event, args),
      log,
    });
    this.events.start();
  }

  /** @param {object} frame waterfall frame from the gateway */
  _onWaterfall(frame) {
    const sessionId = String(frame.agentId ?? '');
    if (!sessionId) return;
    const agentId = `dsh:${sessionId}`;
    const event = String(frame.event ?? '');
    let entry = null;
    try {
      if (event === 'approval/request') {
        const request = frame.request ?? {};
        entry = {
          id: String(frame.eventId),
          kind: 'approval',
          createdAt: Date.now(),
        };
        if (request.toolName) entry.tool = clampText(request.toolName, 40);
        if (request.reason) entry.reason = clampText(request.reason, 200);
        if (request.callId) entry.command = clampText(request.callId, 120);
      } else if (event === 'user-questions/request') {
        const request = frame.request ?? {};
        const questions = Array.isArray(request.questions) ? request.questions : [];
        entry = {
          id: String(frame.eventId),
          kind: 'question',
          createdAt: Date.now(),
          questions: questions.map((question) => ({
            id: String(question.id ?? ''),
            header: clampText(question.header ?? question.question ?? '问题', 80),
            options: Array.isArray(question.options)
              ? question.options.map((option) => ({ label: clampText(option.label ?? option, 60) }))
              : [],
            multiSelect: question.multiSelect === true,
          })),
        };
        if (request.wait?.callId) entry.callId = String(request.wait.callId);
      }
    } catch {
      entry = null;
    }
    if (!entry) return;
    const pending = this.registry.pendingFor(agentId).filter((item) => item.id !== entry.id);
    pending.push(entry);
    this.registry.setPending(agentId, pending);
    log(`[live] pending ${entry.kind} for ${agentId} (${pending.length} pending)`);
    if (!this.registry.get(agentId)) this._scheduleRefresh(250);
  }

  /** @param {string} eventId gateway cancellation id, empty string when the whole stream dropped */
  _onCancel(eventId) {
    const pendingMap = this.registry.pendingMap();
    const touched = [];
    for (const [agentId, pending] of [...pendingMap.entries()]) {
      const next = eventId ? pending.filter((entry) => entry.id !== eventId) : [];
      if (next.length === pending.length) continue;
      this.registry.setPending(agentId, next);
      touched.push(agentId);
      const agent = this.registry.get(agentId);
      if (agent && next.length === 0 && String(agent.status).startsWith('waiting_')) {
        this.registry.patch(agentId, { status: 'running', capabilities: { ...agent.capabilities, cancel: true } });
      }
    }
    if (!eventId && touched.length > 0) log(`[live] event stream lost: cleared ${touched.length} stale pending interaction(s), reconciling`);
    if (touched.length > 0) this._scheduleRefresh(eventId ? 400 : 800);
  }

  /** @param {string} event @param {any[]} args */
  _onEmit(event, args) {
    if (event === 'api-session/status') {
      const sessionId = String(args[0] ?? '');
      const running = args[1] === true;
      const agentId = `dsh:${sessionId}`;
      const agent = this.registry.get(agentId);
      if (!agent) {
        this._scheduleRefresh(300);
        return;
      }
      const pending = this.registry.pendingFor(agentId);
      const status = running
        ? 'running'
        : pending.some((entry) => entry.kind === 'approval')
          ? 'waiting_approval'
          : pending.some((entry) => entry.kind === 'question')
            ? 'waiting_answer'
            : 'done';
      this.registry.patch(agentId, {
        status,
        usage: agent.usage,
        capabilities: { ...agent.capabilities, cancel: running },
      });
      if (!running) this._queueOutputRefresh(sessionId);
      this._scheduleRefresh(500);
      return;
    }
    if (event === 'api-session/error') {
      const sessionId = String(args[0] ?? '');
      const agentId = `dsh:${sessionId}`;
      const message = clampText(args[1] ?? '未知错误', 200);
      if (this.registry.get(agentId)) {
        this.registry.patch(agentId, {
          status: 'error',
          lastOutput: { text: `运行出错：${message}`, at: Date.now() },
        });
      }
      log(`[live] session error reported for ${agentId}`);
      this._scheduleRefresh(800);
      return;
    }
    if (event === 'api-session/activity') {
      const sessionId = String(args[0] ?? '');
      this._queueOutputRefresh(sessionId);
      return;
    }
    if (event === 'api-session/added') {
      this._scheduleRefresh(500);
    }
  }

  /** @param {string} sessionId */
  _queueOutputRefresh(sessionId) {
    if (!sessionId) return;
    this._outputBatch.add(sessionId);
    if (this._outputTimer) return;
    this._outputTimer = setTimeout(() => {
      this._outputTimer = null;
      const batch = [...this._outputBatch];
      this._outputBatch.clear();
      for (const id of batch) {
        const agentId = `dsh:${id}`;
        if (!this.registry.get(agentId)) continue;
        void this._refreshOutput(id);
      }
    }, 400);
    if (typeof this._outputTimer.unref === 'function') this._outputTimer.unref();
  }

  /** @param {string} sessionId */
  async _refreshOutput(sessionId) {
    const agentId = `dsh:${sessionId}`;
    const output = await this.dsh.lastAssistantOutput(sessionId);
    if (!output) return;
    this.registry.patch(agentId, (agent) => ({ ...agent, lastOutput: output, updatedAt: Math.max(agent.updatedAt, output.at) }));
    const item = this._lastItems.find((entry) => String(entry.sessionId) === sessionId);
    this._outputCache.set(agentId, { key: item?.updatedAt, output });
    log('[live] lastOutput refreshed for one session');
  }

  _scheduleRefresh(delayMs) {
    if (this._refreshTimer) return;
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      void this.refresh();
    }, delayMs);
    if (typeof this._refreshTimer.unref === 'function') this._refreshTimer.unref();
  }

  /** @param {object} frame */
  _emit(frame) {
    for (const handler of this._handlers) {
      try {
        handler(frame);
      } catch (error) {
        log(`[live] subscriber failed: ${error?.message ?? error}`);
      }
    }
  }

  /**
   * Merge a live Codex app-server overlay into a file-adapter agent.
   * @param {object} agent
   * @returns {object}
   */
  _mergeCodexOverlay(agent) {
    const overlay = this._codexOverlay.get(agent.id);
    if (!overlay) return agent;
    if (overlay.expiresAt && Date.now() > overlay.expiresAt && !(overlay.pending?.length > 0)) {
      this._codexOverlay.delete(agent.id);
      return agent;
    }
    const pending = overlay.pending?.length ? overlay.pending : agent.pending;
    const merged = {
      ...agent,
      ...(overlay.status ? { status: overlay.status } : {}),
      ...(overlay.lastOutput ? { lastOutput: overlay.lastOutput } : {}),
      ...(overlay.usage ? { usage: { ...(agent.usage ?? {}), ...overlay.usage } } : {}),
      ...(pending?.length ? { pending } : {}),
      capabilities: { ...agent.capabilities, send: true, approve: true, cancel: true },
      updatedAt: Math.max(Number(agent.updatedAt) || 0, Number(overlay.updatedAt) || 0),
    };
    if (pending?.length) merged.status = 'waiting_approval';
    return merged;
  }

  /** @param {string} agentId */
  _publishCodexOverlay(agentId) {
    const state = this._fileSources.get('codex');
    const current = state?.agents.get(agentId);
    if (!state || !current) return;
    const merged = this._mergeCodexOverlay(current);
    state.agents.set(agentId, merged);
    state.signatures.set(agentId, JSON.stringify(merged));
    this._emit({ type: 'agent.updated', agent: merged, at: Date.now() });
  }

  /** @param {object} event */
  _onCodexWritable(event) {
    const agentId = event?.agentId;
    if (typeof agentId !== 'string' || !agentId.startsWith('codex:')) return;
    const now = Date.now();
    const overlay = this._codexOverlay.get(agentId) ?? {};
    overlay.updatedAt = now;
    if (event.type === 'pending') {
      overlay.pending = [event.pending];
      overlay.status = 'waiting_approval';
      overlay.expiresAt = 0;
      log(`[codex] approval requested for ${agentId}`);
    } else if (event.type === 'resolved') {
      overlay.pending = [];
      overlay.status = 'running';
      log(`[codex] approval resolved for ${agentId}`);
    } else if (event.type === 'status') {
      overlay.status = event.status;
      if (event.status === 'done' || event.status === 'idle') {
        overlay.expiresAt = now + 60_000;
        overlay.pending = [];
      } else {
        overlay.expiresAt = 0;
      }
    } else if (event.type === 'delta') {
      const previous = overlay.lastOutput?.text ?? '';
      const nextText = clampText(previous + String(event.text ?? ''), CODEX_OUTPUT_MAX);
      overlay.lastOutput = { text: nextText, at: now };
    } else if (event.type === 'output') {
      overlay.lastOutput = { text: clampText(event.text, CODEX_OUTPUT_MAX), at: event.at ?? now };
    } else if (event.type === 'usage') {
      overlay.usage = event.usage;
    } else if (event.type === 'error') {
      log(`[codex] agent error: ${clampText(event.message ?? 'error', 160)}`);
      overlay.status = 'idle';
      overlay.expiresAt = now + 10_000;
      this._scheduleCodexRelease();
    } else if (event.type === 'turn') {
      const turn = event.turn ?? {};
      if (turn.status === 'failed') {
        log(`[codex] turn failed: ${clampText(turn.error?.message ?? 'unknown', 160)}`);
      }
    }
    if (event.type === 'status' && (event.status === 'done' || event.status === 'idle')) {
      this._scheduleCodexRelease();
    }
    this._codexOverlay.set(agentId, overlay);
    this._publishCodexOverlay(agentId);
  }

  /**
   * Codex app-server keeps an exclusive thread-store writer for as long as its
   * process is alive, even after thread/unsubscribe. Stop it after a short idle
   * window so Codex Desktop/TUI can reopen the session; the next headset command
   * starts a fresh app-server and resumes the thread.
   */
  _scheduleCodexRelease() {
    if (this._codexReleaseTimer) clearTimeout(this._codexReleaseTimer);
    this._codexReleaseTimer = setTimeout(async () => {
      this._codexReleaseTimer = null;
      const codex = this._codexWritable;
      if (!codex) return;
      if (codex.busy) {
        this._scheduleCodexRelease();
        return;
      }
      this._codexWritable = null;
      await codex.close().catch(() => {});
      log('[codex] app-server stopped; thread writer released for Codex Desktop/TUI');
    }, 8_000);
  }

  async _ensureCodexWritable() {
    if (!this._fileSources.has('codex')) throw new Error('Codex source is not enabled (--sources)');
    if (this._codexReleaseTimer) {
      clearTimeout(this._codexReleaseTimer);
      this._codexReleaseTimer = null;
    }
    if (!this._codexWritable) {
      this._codexWritable = new CodexWritable({
        log,
        command: this._codexBin,
        cwd: this.defaultCwd,
        approvalPolicy: this._codexApproval,
        onEvent: (event) => this._onCodexWritable(event),
      });
    }
    await this._codexWritable.start();
    return this._codexWritable;
  }

  /**
   * @param {string} action
   * @param {object} payload
   * @param {string} agentId
   * @returns {Promise<{ok:boolean,error?:string,data?:object}>}
   */
  async _handleCodexAction(action, payload, agentId) {
    const threadId = agentId.slice('codex:'.length);
    if (!threadId) return { ok: false, error: 'agentId is required' };
    try {
      if (action === 'refresh') {
        await this._scanSources();
        return { ok: true, data: { agents: this.getAgents().length, at: Date.now() } };
      }
      const codex = await this._ensureCodexWritable();
      if (action === 'send_message') {
        const text = typeof payload.text === 'string' ? payload.text.trim() : '';
        if (!text) return { ok: false, error: 'payload.text is required' };
        const overlay = this._codexOverlay.get(agentId) ?? {};
        overlay.status = 'running';
        overlay.updatedAt = Date.now();
        overlay.expiresAt = 0;
        this._codexOverlay.set(agentId, overlay);
        this._publishCodexOverlay(agentId);
        const result = await codex.startTurn(threadId, text);
        log(`[codex] turn/start accepted for ${agentId}`);
        setTimeout(() => void this._scanSources(), 600).unref?.();
        return { ok: true, data: { agentId, accepted: true, turnId: result.turnId } };
      }
      if (action === 'cancel') {
        const result = await codex.cancel(threadId);
        log(`[codex] turn/interrupt accepted for ${agentId}`);
        return { ok: true, data: { agentId, cancelled: true, turnId: result.turnId } };
      }
      if (action === 'approve' || action === 'reject') {
        const result = await codex.resolveApproval(
          threadId,
          typeof payload.pendingId === 'string' ? payload.pendingId : undefined,
          action === 'approve',
        );
        this._scheduleRefresh(300);
        return { ok: true, data: { agentId, pendingId: result.pendingId, decision: result.decision } };
      }
      if (action === 'answer') {
        return { ok: false, error: 'Codex questions are not supported yet' };
      }
      return { ok: false, error: `unknown Codex action: ${action}` };
    } catch (error) {
      log(`[codex] action ${action} failed: ${clampText(error?.message ?? error, 160)}`);
      const overlay = this._codexOverlay.get(agentId);
      if (overlay && overlay.status === 'running') {
        overlay.status = 'idle';
        overlay.updatedAt = Date.now();
        overlay.expiresAt = Date.now() + 10_000;
        this._publishCodexOverlay(agentId);
      }
      return { ok: false, error: clampText(error?.message ?? 'Codex action failed', 300) };
    }
  }

  /**
   * Translate one headset action into DSH calls.
   * @param {object} frame protocol action frame
   * @returns {Promise<{ok:boolean,error?:string,data?:object}>}
   */
  async handleAction(frame) {
    const action = String(frame?.action ?? '');
    const payload = frame?.payload && typeof frame.payload === 'object' ? frame.payload : {};
    const agentId = typeof frame?.agentId === 'string' ? frame.agentId : '';
    if (agentId.startsWith('codex:')) {
      return this._handleCodexAction(action, payload, agentId);
    }
    const sessionIdOf = (id) => (id.startsWith('dsh:') ? id.slice('dsh:'.length) : id);
    const readOnlySource = READ_ONLY_SOURCE_PREFIXES.find((prefix) => agentId.startsWith(prefix));
    if (readOnlySource) {
      const source = readOnlySource.slice(0, -1);
      return { ok: false, error: `agent ${agentId} is from the read-only ${source} source; actions are not supported` };
    }
    if (!this.dsh && action !== 'refresh') {
      return { ok: false, error: 'DSH source is not enabled (--sources); only refresh is available' };
    }
    try {
      switch (action) {
        case 'send_message': {
          const text = typeof payload.text === 'string' ? payload.text.trim() : '';
          if (!agentId) return { ok: false, error: 'agentId is required' };
          if (!text) return { ok: false, error: 'payload.text is required' };
          if (!this.registry.get(agentId)) return { ok: false, error: `unknown agentId: ${agentId}` };
          const sessionId = sessionIdOf(agentId);
          const result = await this.dsh.prompt({ sessionId, text });
          this._scheduleRefresh(400);
          if (!result.accepted) return { ok: false, error: 'session/prompt was not accepted' };
          log('[live] session/prompt accepted');
          return { ok: true, data: { agentId, accepted: result.accepted, requestId: result.requestId } };
        }
        case 'cancel': {
          if (!agentId) return { ok: false, error: 'agentId is required' };
          const sessionId = sessionIdOf(agentId);
          await this.dsh.cancel(sessionId);
          this._scheduleRefresh(400);
          log(`[live] session/cancel accepted for ${agentId}`);
          return { ok: true, data: { agentId, cancelled: true } };
        }
        case 'approve':
        case 'reject': {
          if (!agentId) return { ok: false, error: 'agentId is required' };
          const pending = this.registry.pendingFor(agentId);
          const approval = payload.pendingId
            ? pending.find((entry) => entry.id === String(payload.pendingId))
            : pending.find((entry) => entry.kind === 'approval');
          if (!approval) return { ok: false, error: 'no pending approval for this agent' };
          if (!this.events?.connected || !this.events.clientId) {
            return { ok: false, error: 'DSH event stream is not connected; approval cannot be settled' };
          }
          const value = action === 'approve' ? 'allowed-once' : 'rejected';
          await this.dsh.resolveRemoteEvent({ clientId: this.events.clientId, eventId: approval.id, value });
          this._settlePending(agentId, approval.id);
          this._scheduleRefresh(300);
          log(`[live] $events/result ${value === 'allowed-once' ? 'allowed-once' : 'rejected'} accepted for ${agentId}`);
          return { ok: true, data: { agentId, pendingId: approval.id, decision: value } };
        }
        case 'answer': {
          if (!agentId) return { ok: false, error: 'agentId is required' };
          const answers = Array.isArray(payload.answers) ? payload.answers : [];
          if (answers.length === 0) return { ok: false, error: 'payload.answers is required' };
          const pending = this.registry.pendingFor(agentId);
          const question = payload.pendingId
            ? pending.find((entry) => entry.id === String(payload.pendingId))
            : pending.find((entry) => entry.kind === 'question');
          if (!question) return { ok: false, error: 'no pending question for this agent' };
          const normalized = answers.map((answer) => ({
            id: String(answer.id ?? ''),
            selected: Array.isArray(answer.selected) ? answer.selected.map((label) => String(label)) : [],
            ...(typeof answer.custom === 'string' ? { custom: answer.custom } : {}),
          }));
          if (this.events?.connected && this.events.clientId) {
            await this.dsh.resolveRemoteEvent({
              clientId: this.events.clientId,
              eventId: question.id,
              value: { answers: normalized },
            });
          } else if (question.callId) {
            await this.dsh.answerQuestion({ agentId: sessionIdOf(agentId), callId: question.callId, answers: normalized });
          } else {
            return { ok: false, error: 'question has no answer channel (no event stream, no callId)' };
          }
          this._settlePending(agentId, question.id);
          this._scheduleRefresh(300);
          log(`[live] question answered for ${agentId} (${normalized.length} answers)`);
          return { ok: true, data: { agentId, pendingId: question.id, answered: normalized.length } };
        }
        case 'new_task': {
          const text = typeof payload.text === 'string' ? payload.text.trim() : '';
          if (!text) return { ok: false, error: 'payload.text is required' };
          const cwd = typeof payload.cwd === 'string' && payload.cwd.length > 0 ? payload.cwd : this.defaultCwd;
          const created = await this.dsh.createSession({ cwd, agentPreset: this.agentPreset });
          const sessionId = String(created.sessionId);
          const newAgentId = `dsh:${sessionId}`;
          this.registry.upsert({
            id: newAgentId,
            source: 'dsh',
            title: clampText(text, 80),
            cwd,
            status: 'running',
            currentTask: { id: 'turn-0', title: clampText(text, 80) },
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
            capabilities: { send: true, approve: true, cancel: true, upload: false },
            updatedAt: Date.now(),
          });
          const prompt = await this.dsh.prompt({ sessionId, text });
          this._scheduleRefresh(500);
          if (!prompt.accepted) return { ok: false, error: 'session/prompt was not accepted' };
          log('[live] session/create + session/prompt accepted');
          return { ok: true, data: { agentId: newAgentId, sessionId, accepted: prompt.accepted, requestId: prompt.requestId } };
        }
        case 'refresh': {
          await this.refresh();
          await this._scanSources();
          const counts = {};
          for (const [name, state] of this._fileSources) counts[name] = state.agents.size;
          return { ok: true, data: { agents: this.getAgents().length, dshSessions: this._lastItems.length, sources: counts, at: Date.now() } };
        }
        default:
          return { ok: false, error: `unknown action: ${action || '(empty)'}` };
      }
    } catch (error) {
      const code = error instanceof DshRpcError ? error.code : error?.code;
      const message = error instanceof DshRpcError ? error.message : error?.message;
      log(`[live] action ${action} failed (${String(code ?? 'error').slice(0, 60)})`);
      return { ok: false, error: clampText(`${code ? `${code}: ` : ''}${message ?? 'action failed'}`, 300) };
    }
  }

  /** @param {string} agentId @param {string} pendingId */
  _settlePending(agentId, pendingId) {
    const next = this.registry.pendingFor(agentId).filter((entry) => entry.id !== pendingId);
    this.registry.setPending(agentId, next);
    const agent = this.registry.get(agentId);
    if (agent && next.length === 0 && String(agent.status).startsWith('waiting_')) {
      this.registry.patch(agentId, { status: 'running', capabilities: { ...agent.capabilities, cancel: true } });
    }
  }
}

/** @param {Array<object>} items @returns {string} metadata-only signature for log throttling */
function signatureOfList(items) {
  return `${items.length}:${items.filter((item) => item.running === true).length}`;
}

/**
 * @param {string[]} argv
 * @returns {Record<string, string|boolean>}
 */
function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      args._ = [...(Array.isArray(args._) ? args._ : []), token];
      continue;
    }
    const body = token.slice(2);
    const equalsAt = body.indexOf('=');
    if (equalsAt >= 0) {
      args[camel(body.slice(0, equalsAt))] = body.slice(equalsAt + 1);
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      args[camel(body)] = next;
      index += 1;
    } else {
      args[camel(body)] = true;
    }
  }
  return args;
}

function camel(key) {
  return key.replace(/-([a-z0-9])/g, (_, char) => char.toUpperCase());
}

/** Parse "user@host[:port]" for --ssh. @returns {{user:string,host:string,port:number}|null} */
function parseSshTarget(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  const at = raw.lastIndexOf('@');
  if (at <= 0) return null;
  const user = raw.slice(0, at).trim();
  let rest = raw.slice(at + 1).trim();
  let port = 22;
  const match = rest.match(/^(.*):(\d+)$/);
  if (match) {
    rest = match[1];
    port = Number(match[2]);
  }
  if (!user || !rest || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { user, host: rest, port };
}

const HELP = `PICO Spatial Bridge ${SERVER_VERSION} — PC daemon for the headset agent cockpit.

Usage:
  node src/index.js [options]

Options:
  --mode <live|demo>        live = DSH and/or read-only sources (default), demo = scripted mock agents
  --sources <list>          comma list of dsh,claude,codex (default dsh; e.g. dsh,claude,codex)
  --host <ip>               bind address (default 127.0.0.1; use 0.0.0.0 only for the emulator)
  --port <port>             WS/HTTP port (default 8765)
  --token <dev-token>       dev token required by ws://<host>:<port>/ws?token=... (default dev-token)
  --dsh-url <url>           DSH Web base URL (default auto-detect; explicit URL also accepted)
  --dsh-token <token|url>   DSH launch token or launch URL; exchanged for the owner cookie first
  --launch-token <token>    alias of --dsh-token
  --ssh <user@host[:port]>  reach a remote DSH through an SSH local tunnel
  --ssh-start               start DSH on the remote host via SSH (default: dsh web --no-open)
  --ssh-command <command>   custom remote start command (implies --ssh-start)
  --ssh-start-timeout <ms>  wait for the remote DSH launch URL (default 30000)
  --ssh-key <path>          SSH private key file (or use --ssh-password / PICO_SSH_PASSWORD)
  --ssh-password <password> SSH password (prefer the PICO_SSH_PASSWORD environment variable)
  --ssh-passphrase <text>   private-key passphrase, if any
  --ssh-fingerprint <SHA256:...> expected remote host-key fingerprint (recommended on first use)
  --ssh-remote-port <port>  remote DSH port behind SSH (default 10039)
  --credentials <path>      DSH credentials YAML (default ~/.dsh/.credentials.yaml)
  --claude-home <dir>       Claude Code home (default ~/.claude)
  --codex-home <dir>        Codex home (default ~/.codex)
  --codex-bin <path>        Codex executable for writable app-server (default: auto-detect)
  --codex-approval <mode>   Codex approval policy: on-request (default), untrusted, never, granular
  --source-poll-ms <ms>     read-only file adapter scan interval (default 1500)
  --poll-ms <ms>            live session/list poll interval (default 10000)
  --account-poll-ms <ms>    live account poll interval (default 60000)
  --events-max-attempts <n> max consecutive $events reconnect attempts before giving up (default 50)
  --snapshot-ms <ms>        periodic full snapshot broadcast (default 30000; 0 = connect-only snapshots)
  --max-agents <n>          max agents per snapshot (default 0 = all; >0 caps snapshots and may drop older rows)
  --merge-ms <ms>           per-agent event coalescing window (default 100)
  --step-ms <ms>            demo script step interval (default 4000)
  --default-cwd <dir>       new_task session cwd (default %TEMP%\\agent-cockpit-test)
  --agent-preset <name>     new_task agent preset (default minimal)
  --pin <4digits>           fixed pairing PIN (default: random, printed on startup)
  --pair-port <udp>         UDP discovery port (default 8766)
  --no-pairing              disable PIN pairing; only --token connections are accepted
  --self-test               probe the local DSH (version/list/projections/account/events) and exit
  --help                    print this help

Security:
  The DSH owner cookie and launch token stay in memory and are never printed or persisted.
  This spike transport is plaintext WS and must stay on loopback / a trusted local network.
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  const mode = String(args.mode ?? 'live');
  if (mode !== 'live' && mode !== 'demo') {
    log(`invalid --mode ${mode} (expected live|demo)`);
    process.exitCode = 2;
    return;
  }
  const host = String(args.host ?? '127.0.0.1');
  const port = Number.parseInt(String(args.port ?? 8765), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    log('invalid --port');
    process.exitCode = 2;
    return;
  }
  const tokenArg = args.token ?? args.devToken ?? 'dev-token';
  const token = typeof tokenArg === 'string' && tokenArg.length > 0 ? tokenArg : 'dev-token';
  const sources = parseSources(args.sources);
  if (!sources) {
    log(`invalid --sources ${args.sources === true ? '(empty)' : String(args.sources)} (expected a comma list of dsh,claude,codex)`);
    process.exitCode = 2;
    return;
  }
  if (mode === 'demo' && (args.dshToken || args.launchToken)) log('[demo] --dsh-token ignored in demo mode');
  if (mode === 'demo' && args.sources !== undefined) log('[demo] --sources ignored in demo mode');
  const sshTarget = args.ssh === undefined ? null : parseSshTarget(args.ssh);
  if (args.ssh !== undefined && !sshTarget) {
    log('invalid --ssh (expected user@host[:port]); example: --ssh me@192.168.1.20');
    process.exitCode = 2;
    return;
  }
  if (sshTarget && mode !== 'live') {
    log('[ssh] --ssh is only used in live mode; ignoring it');
  }
  const sshStartCommand = typeof args.sshCommand === 'string' && args.sshCommand.trim()
    ? args.sshCommand.trim()
    : args.sshStart === true
      ? 'dsh web --no-open'
      : null;
  const ssh = sshTarget && mode === 'live'
    ? {
        ...sshTarget,
        password: typeof args.sshPassword === 'string' ? args.sshPassword : process.env.PICO_SSH_PASSWORD,
        keyPath: typeof args.sshKey === 'string' ? args.sshKey : undefined,
        passphrase: typeof args.sshPassphrase === 'string' ? args.sshPassphrase : undefined,
        fingerprint: typeof args.sshFingerprint === 'string' ? args.sshFingerprint : undefined,
        remoteHost: '127.0.0.1',
        remotePort: numberArg(args.sshRemotePort, 10039),
        startCommand: sshStartCommand,
        startTimeoutMs: numberArg(args.sshStartTimeout, 30_000),
      }
    : null;
  const dshToken = typeof (args.dshToken ?? args.launchToken) === 'string'
    ? (args.dshToken ?? args.launchToken)
    : undefined;
  if (ssh && !dshToken && !ssh.startCommand) {
    log('[ssh] remote DSH requires --dsh-token "<launch-url-or-token from the remote DSH>" or --ssh-start');
    log('[ssh] on the remote PC: start DSH, copy its launch URL, or use --ssh-start to launch it through SSH');
    process.exitCode = 2;
    return;
  }
  if (ssh && !ssh.password && !ssh.keyPath) {
    log('[ssh] authentication required: pass --ssh-key <path>, --ssh-password <password>, or set PICO_SSH_PASSWORD');
    process.exitCode = 2;
    return;
  }
  const options = {
    host,
    port,
    token,
    mode,
    sources,
    sourcePollMs: Math.max(500, numberArg(args.sourcePollMs, SOURCE_POLL_MS)),
    claudeHome: String(args.claudeHome ?? path.join(os.homedir(), '.claude')),
    codexHome: String(args.codexHome ?? path.join(os.homedir(), '.codex')),
    codexBin: typeof args.codexBin === 'string' ? args.codexBin : undefined,
    codexApproval: typeof args.codexApproval === 'string' ? args.codexApproval : 'on-request',
    pollMs: Math.max(1_000, numberArg(args.pollMs, LIVE_POLL_MS)),
    accountPollMs: Math.max(5_000, numberArg(args.accountPollMs, ACCOUNT_POLL_MS)),
    eventsMaxAttempts: Math.max(1, numberArg(args.eventsMaxAttempts, EVENT_MAX_ATTEMPTS)),
    snapshotMs: numberArg(args.snapshotMs, SNAPSHOT_MS),
    maxAgents: numberArg(args.maxAgents, MAX_AGENTS),
    mergeMs: Math.max(10, numberArg(args.mergeMs, MERGE_MS)),
    stepMs: Math.max(500, numberArg(args.stepMs, DEMO_STEP_MS)),
    dshUrl: String(args.dshUrl ?? 'auto'),
    dshAuto: !ssh && (args.dshUrl === undefined || args.dshUrl === 'auto' || args.dshUrl === true),
    dshToken,
    ssh,
    credentialsPath: typeof args.credentials === 'string' ? args.credentials : defaultCredentialsPath(),
    defaultCwd: String(args.defaultCwd ?? path.join(os.tmpdir(), 'agent-cockpit-test')),
    agentPreset: String(args.agentPreset ?? DEFAULT_PRESET),
  };

  if (args.selfTest) {
    let tunnel = null;
    let selfTestUrl = options.dshUrl;
    try {
      if (options.dshAuto) {
        const found = await discoverDshUrl({ explicitUrl: 'auto', log });
        selfTestUrl = found.url;
      }
      if (ssh) {
        tunnel = await openSshTunnel({
          host: ssh.host,
          port: ssh.port,
          username: ssh.user,
          password: ssh.password,
          privateKeyPath: ssh.keyPath,
          passphrase: ssh.passphrase,
          hostFingerprint: ssh.fingerprint,
          remoteHost: ssh.remoteHost,
          remotePort: ssh.remotePort,
          startCommand: ssh.startCommand && !options.dshToken ? ssh.startCommand : null,
          startTimeoutMs: ssh.startTimeoutMs,
          log,
        });
        selfTestUrl = `http://127.0.0.1:${tunnel.port}`;
        if (tunnel.token) options.dshToken = tunnel.token;
      }
      const result = await runSelfTest({
        dshUrl: selfTestUrl,
        dshToken: options.dshToken,
        credentialsPath: options.credentialsPath,
      });
      process.exitCode = result.exitCode;
    } catch (error) {
      log(`[ssh] ${error?.message ?? error}`);
      process.exitCode = 2;
    } finally {
      await tunnel?.close().catch(() => {});
    }
    return;
  }

  const pairingEnabled = args.noPairing !== true;
  const pairPort = Math.min(65535, Math.max(1, numberArg(args.pairPort, DEFAULT_DISCOVERY_PORT)));
  if (pairingEnabled && args.pin !== undefined && !/^\d{4}$/.test(String(args.pin))) {
    log('[pair] --pin must be exactly 4 digits; using a random PIN instead');
  }
  const pairing = pairingEnabled
    ? new PairingManager({
        devToken: token,
        pin: typeof args.pin === 'string' ? args.pin : undefined,
        log,
      })
    : null;

  let engine;
  if (mode === 'demo') {
    engine = new MockEngine({ stepMs: options.stepMs, log });
    await engine.start();
  } else {
    engine = new LiveEngine(options);
    try {
      await engine.start();
    } catch (error) {
      if (error instanceof SshTunnelError) {
        log(`[ssh] ${error.message}`);
      } else if (error instanceof AuthError) {
        log(`[auth] ${error.message}`);
        log(options.ssh
          ? '[auth] hint: pass the remote DSH launch URL/token as --dsh-token'
          : '[auth] hint: start DSH with its web entry and pass --dsh-token "<launch url>", or run where ~/.dsh/.credentials.yaml exists');
      } else {
        log(`[live] startup failed: ${error?.message ?? error}`);
      }
      await engine.stop().catch(() => {});
      process.exitCode = 1;
      return;
    }
  }

  const server = new BridgeServer({
    host: options.host,
    port: options.port,
    token: options.token,
    engine,
    snapshotMs: options.snapshotMs,
    pairing,
    log,
  });
  try {
    await server.start();
  } catch (error) {
    log(`[server] failed to listen on ${options.host}:${options.port} (${error?.code ?? error?.message}); is another bridge running?`);
    await engine.stop();
    process.exitCode = 1;
    return;
  }

  const health = engine.getHealth();
  const wsUrl = `ws://${displayHost(options.host)}:${options.port}/ws?token=${token}`;
  const httpUrl = `http://${displayHost(options.host)}:${options.port}/health`;

  let discovery = null;
  if (pairing) {
    discovery = new DiscoveryResponder({
      port: pairPort,
      httpPort: options.port,
      wsPort: options.port,
      name: os.hostname(),
      version: SERVER_VERSION,
      log,
    });
    await discovery.start();
  }
  const dshEnabled = mode === 'live' && options.sources.includes('dsh');
  const fileLine = mode === 'live'
    ? ['claude', 'codex']
        .filter((name) => health.sources?.[name]?.enabled)
        .map((name) => `${name}=${health.sources[name].count}`)
        .join(', ')
    : '';
  const lanLines = options.host === '0.0.0.0'
    ? lanAddresses().map((address) => `  LAN       : ws://${address}:${options.port}/ws?token=${token}  (dev only, trusted network)`)
    : [];
  process.stdout.write(
    [
      '',
      '================ PICO Spatial Bridge ================',
      `  mode      : ${mode}`,
      `  WS        : ${wsUrl}`,
      `  health    : ${httpUrl}`,
      `  protocol  : ${PROTOCOL_VERSION} (Spatial Bridge v0)`,
      mode === 'live' ? `  sources   : ${options.sources.join(',')}` : `  demo      : ${engine.registry.size} mock agents, step ${options.stepMs}ms`,
      mode === 'live'
        ? dshEnabled
          ? `  DSH       : ${normalizeDshUrl(options.dshUrl).baseUrl} — ${health.connected ? 'connected' : 'unavailable'}, version ${health.version}`
          : `  DSH       : disabled (--sources ${options.sources.join(',')})`
        : `  events    : n/a (demo has no DSH event stream)`,
      health.ssh
        ? `  SSH       : ${health.ssh.user}@${health.ssh.host}:${health.ssh.port} -> ${health.ssh.remoteHost}:${health.ssh.remotePort} (tunnel 127.0.0.1:${health.ssh.localPort})`
        : null,
      health.ssh
        ? `  SSH host  : ${health.ssh.fingerprint ?? 'unverified (pin it with --ssh-fingerprint on first use)'}`
        : null,
      health.ssh?.managed
        ? '  SSH start : managed (remote DSH launched by bridge)'
        : null,
      mode === 'live' && dshEnabled && health.compat
        ? `  compat    : ${health.compat.status} (tested ${health.compat.testedVersions.join(', ')})`
        : null,
      mode === 'live'
        ? dshEnabled
          ? `  events    : ${health.events?.connected ? 'connected' : health.events?.exhausted ? 'exhausted (see /health)' : health.sources?.dsh?.connected ? 'connecting…' : 'n/a (DSH unavailable)'}`
          : `  events    : n/a (DSH source disabled)`
        : null,
      mode === 'live' ? `  files     : ${fileLine || 'none'} (poll ${options.sourcePollMs}ms)` : null,
      pairing
        ? `  pair code : ${pairing.pinInfo.pin}  (headset: Connect -> enter PIN; parent window must stay open)`
        : '  pair code : disabled (--no-pairing)',
      pairing ? `  discovery : UDP ${pairPort}` : null,
      `  host bind : ${options.host}${options.host === '0.0.0.0' ? '  (LAN visible: dev use only)' : ''}`,
      `  emulator  : from the Android emulator use 10.0.2.2:${options.port}${options.host === '0.0.0.0' ? '' : ' (or start with --host 0.0.0.0)'}`,
      ...lanLines,
      '  notes     : dev token + plaintext WS; owner cookie kept in memory only',
      '=====================================================',
      '',
    ].filter((line) => line !== null).join('\n'),
  );

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    log(`[main] ${signal} received, shutting down`);
    discovery?.stop();
    pairing?.stop();
    await server.stop();
    await engine.stop();
    process.exitCode = 0;
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

function numberArg(value, fallback) {
  if (value === undefined || value === true) return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : fallback;
}

function displayHost(host) {
  if (host === '0.0.0.0' || host === '::') return '127.0.0.1';
  return host;
}

/** @returns {string[]} non-internal IPv4 addresses for real-device pairing hints */
function lanAddresses() {
  const addresses = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry?.family === 'IPv4' && entry.internal === false) addresses.push(entry.address);
    }
  }
  return addresses.slice(0, 3);
}

main().catch((error) => {
  log(`[main] fatal: ${error?.message ?? error}`);
  process.exitCode = 1;
});
