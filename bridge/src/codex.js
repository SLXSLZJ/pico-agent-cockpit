/**
 * OpenAI Codex CLI/Desktop read-only adapter (Spatial Bridge Protocol v0 §3).
 *
 * Reads only files that Codex itself writes:
 *
 *   <home>/sessions/YYYY/MM/DD/rollout-*.jsonl(.zst)   response_item / event_msg / token usage
 *   <home>/session_index.jsonl                         thread id -> display title
 *
 * Records used:
 *  - `session_meta`            thread/session id, cwd
 *  - `response_item:message`   role user/assistant, content parts input_text/output_text
 *  - `response_item:reasoning` summary/content text (fallback lastOutput)
 *  - `event_msg:task_started|task_complete`  turn boundary; task_complete.last_agent_message
 *  - `token_usage_record`      thread_token_usage (cumulative) preferred over per-turn usage
 *  - `token_usage_record` / `event_msg:token_count` also expose last_token_usage and
 *    model_context_window when present; the adapter exposes the last call as last*
 *  - cost is estimated from the model's public USD price table; unknown models are unpriced
 *
 * .zst rollouts are decompressed with Node's built-in zstd (Node >= 22.15/24). When zstd is not
 * available the compressed files are skipped and the reason is reported in /health.sources.codex,
 * never thrown. Parse failures degrade to the previous cached summary.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { clampText, sortAgents } from './registry.js';
import { applyQuote, priceCodexUsage } from './pricing.js';

const TITLE_MAX = 80;
const OUTPUT_MAX = 600;
const RUNNING_WINDOW_MS = 15 * 60_000;
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ROLLOUT_PATTERN = /^rollout-.*\.jsonl(\.zst)?$/;

export class CodexAdapter {
  /**
   * @param {{home?:string, log?:(line:string)=>void}} [options]
   */
  constructor({ home = path.join(os.homedir(), '.codex'), log = () => {} } = {}) {
    this.name = 'codex';
    this.source = 'codex';
    this.home = home;
    this.log = log;
    this._rollouts = new Map();
    this._index = { mtimeMs: -1, size: -1, titles: new Map() };
    this._connected = false;
    this._lastError = null;
    this._lastScanAt = null;
  }

  /** @returns {{enabled:boolean, connected:boolean, lastEventAt:number|null, lastError:string|null}} */
  getHealth() {
    return {
      enabled: true,
      connected: this._connected,
      lastEventAt: this._lastScanAt,
      lastError: this._lastError,
    };
  }

  /**
   * Scan all Codex rollouts.
   * @returns {Promise<Array<object>>} unified Agent rows (sorted, never throws)
   */
  async scan() {
    const errors = [];
    const titles = this._readIndex(errors);
    let files = [];
    try {
      files = listFiles(path.join(this.home, 'sessions'), (name) => ROLLOUT_PATTERN.test(name));
    } catch (error) {
      if (error?.code !== 'ENOENT') errors.push(`sessions:${error.code ?? 'error'}`);
    }

    const seen = new Set();
    const byId = new Map();
    let parsed = 0;
    for (const file of files) {
      seen.add(file);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch (error) {
        errors.push(`stat:${error.code ?? 'error'}`);
        continue;
      }
      const cached = this._rollouts.get(file);
      let thread = cached?.thread ?? null;
      if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
        try {
          thread = parseRollout(file, stat);
          this._rollouts.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, thread });
        } catch (error) {
          errors.push(`rollout:${error?.code ?? error?.name ?? 'error'}`);
          // keep the previous cached summary instead of dropping the agent
        }
      }
      if (!thread) continue;
      parsed += 1;
      const previous = byId.get(thread.threadId);
      if (!previous || thread.updatedAt >= previous.updatedAt) byId.set(thread.threadId, thread);
    }
    for (const file of [...this._rollouts.keys()]) if (!seen.has(file)) this._rollouts.delete(file);

    const agents = [...byId.values()].map((thread) => toAgent(thread, titles.get(thread.threadId)));
    const homeExists = isDirectory(this.home);
    const sessionsDirExists = isDirectory(path.join(this.home, 'sessions'));
    if (!homeExists) errors.unshift(`home-not-found:${this.home}`);
    else if (!sessionsDirExists) errors.unshift(`sessions-dir-missing:${path.join(this.home, 'sessions')}`);
    this._connected = homeExists && sessionsDirExists && (files.length === 0 || parsed > 0);
    this._lastScanAt = Date.now();
    const nextError = errors.length === 0 ? null : clampText(`${errors.length} issue(s): ${errors[0]}`, 200);
    if (nextError && nextError !== this._lastError) this.log(`[codex] scan degraded (${nextError})`);
    this._lastError = nextError;
    return sortAgents(agents);
  }

  /**
   * @param {string[]} errors collector for non-fatal problems
   * @returns {Map<string, string>} thread id -> display name
   */
  _readIndex(errors) {
    const file = path.join(this.home, 'session_index.jsonl');
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (error) {
      if (error?.code !== 'ENOENT') errors.push(`session-index:${error.code ?? 'error'}`);
      return this._index.titles;
    }
    if (stat.mtimeMs === this._index.mtimeMs && stat.size === this._index.size) return this._index.titles;
    const titles = new Map();
    try {
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (!line) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry?.id && typeof entry.thread_name === 'string' && entry.thread_name.trim()) {
          titles.set(String(entry.id), entry.thread_name.trim());
        }
      }
      this._index = { mtimeMs: stat.mtimeMs, size: stat.size, titles };
      return titles;
    } catch (error) {
      errors.push(`session-index:${error.code ?? 'read'}`);
      return this._index.titles;
    }
  }
}

/**
 * @param {string} file absolute rollout path (.jsonl or .jsonl.zst)
 * @param {import('node:fs').Stats} stat
 * @returns {object} compact per-thread summary
 */
function parseRollout(file, stat) {
  const text = readRolloutText(file);
  let threadId = threadIdFromName(file);
  let cwd = null;
  let firstUser = null;
  let lastAssistant = null;
  let lastReasoning = null;
  let lastRole = null;
  let lastStart = 0;
  let lastComplete = 0;
  let usage = null;
  let lastUsage = null;
  let model = null;
  let modelContextWindow = 0;
  let lastTs = 0;

  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const at = typeof record?.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN;
    if (Number.isFinite(at) && at > lastTs) lastTs = at;
    const payload = record?.payload && typeof record.payload === 'object' ? record.payload : {};
    if (typeof payload.model === 'string' && payload.model.trim()) model = payload.model.trim();
    if (Number.isFinite(payload.model_context_window) && payload.model_context_window > 0) {
      modelContextWindow = Math.trunc(payload.model_context_window);
    }
    if (Number.isFinite(payload.info?.model_context_window) && payload.info.model_context_window > 0) {
      modelContextWindow = Math.trunc(payload.info.model_context_window);
    }

    if (record?.type === 'session_meta') {
      threadId = String(payload.id ?? payload.session_id ?? threadId ?? '');
      if (typeof payload.cwd === 'string' && payload.cwd.length > 0) cwd = payload.cwd;
      if (typeof payload.model === 'string' && payload.model.trim()) model = payload.model.trim();
      continue;
    }
    if (record?.type === 'event_msg') {
      if (payload.type === 'task_started') {
        lastStart = Math.max(lastStart, Number.isFinite(at) ? at : toMillis(payload.started_at));
        lastRole = 'user';
      } else if (payload.type === 'task_complete') {
        lastComplete = Math.max(lastComplete, Number.isFinite(at) ? at : toMillis(payload.completed_at));
        lastRole = 'assistant';
        const message = payload.last_agent_message;
        if (typeof message === 'string' && message.trim()) {
          const messageAt = Number.isFinite(at) ? at : toMillis(payload.completed_at) || lastTs;
          if (!lastAssistant || messageAt >= (lastAssistant.at || 0)) lastAssistant = { text: message.trim(), at: messageAt };
        }
      } else if (payload.type === 'token_count') {
        const total = payload.info?.total_token_usage ?? payload.thread_token_usage ?? payload.usage;
        if (total && typeof total === 'object') usage = total;
        const last = payload.info?.last_token_usage ?? payload.last_token_usage;
        if (last && typeof last === 'object') lastUsage = last;
        if (Number.isFinite(payload.info?.model_context_window)) {
          modelContextWindow = Math.trunc(payload.info.model_context_window);
        }
      }
      continue;
    }
    if (record?.type === 'response_item') {
      if (payload.type === 'message') {
        const body = contentText(payload.content);
        if (payload.role === 'user') {
          lastRole = 'user';
          if (firstUser === null && isRealUserText(body)) firstUser = body;
        } else if (payload.role === 'assistant') {
          lastRole = 'assistant';
          if (body && (!lastAssistant || !Number.isFinite(at) || at >= (lastAssistant.at || 0))) {
            lastAssistant = { text: body, at: Number.isFinite(at) ? at : 0 };
          }
        }
      } else if (payload.type === 'reasoning') {
        const body = reasoningText(payload);
        if (body) lastReasoning = { text: body, at: Number.isFinite(at) ? at : 0 };
      }
      continue;
    }
    if (record?.type === 'token_usage_record') {
      const recordUsage = payload.thread_token_usage ?? payload.usage ?? payload.info?.total_token_usage;
      if (recordUsage && typeof recordUsage === 'object') usage = recordUsage;
      const recordLast = payload.last_token_usage ?? payload.info?.last_token_usage;
      if (recordLast && typeof recordLast === 'object') lastUsage = recordLast;
    }
  }

  if (!threadId) throw Object.assign(new Error('thread-id-missing'), { code: 'thread-id-missing' });
  return {
    threadId,
    cwd,
    firstUser,
    lastAssistant,
    lastReasoning,
    lastRole,
    lastStart,
    lastComplete,
    usage,
    lastUsage,
    model,
    modelContextWindow,
    updatedAt: Math.trunc(Math.max(lastTs, stat.mtimeMs)),
  };
}

/** @param {object} thread @param {string|undefined} indexTitle */
function toAgent(thread, indexTitle) {
  const status = statusOf(thread);
  const title = clampText(indexTitle || thread.firstUser || basename(thread.cwd) || thread.threadId, TITLE_MAX);
  const mappedUsage = usageOf(thread.usage);
  const lastUsage = thread.lastUsage ? usageOf(thread.lastUsage) : null;
  const quote = priceCodexUsage(mappedUsage, thread.model);
  const contextUsed = thread.lastUsage ? toCount(thread.lastUsage.input_tokens) : 0;
  const usage = applyQuote(mappedUsage, quote, { contextUsed, lastUsage });
  if (thread.modelContextWindow > 0) usage.contextWindow = thread.modelContextWindow;
  const agent = {
    id: `codex:${thread.threadId}`,
    source: 'codex',
    title,
    status,
    usage,
    capabilities: { send: false, approve: false, cancel: false, upload: false },
    updatedAt: thread.updatedAt,
  };
  if (typeof thread.cwd === 'string' && thread.cwd.length > 0) agent.cwd = thread.cwd;
  const output = thread.lastAssistant || thread.lastReasoning;
  if (output) {
    agent.lastOutput = { text: clampText(output.text, OUTPUT_MAX), at: Math.trunc(output.at || thread.updatedAt) };
  }
  return agent;
}

/**
 * A task_started newer than the last task_complete means a live turn. Stale unmatched starts
 * (e.g. a killed CLI) are reported as idle instead of pinning the agent at "running" forever.
 * @param {object} thread @returns {string}
 */
function statusOf(thread) {
  const fresh = Date.now() - thread.updatedAt <= RUNNING_WINDOW_MS;
  if (thread.lastStart > thread.lastComplete) return fresh ? 'running' : 'idle';
  if (thread.lastComplete > 0) return 'done';
  if (thread.lastRole === 'user' && fresh) return 'running';
  return 'idle';
}

/** @param {object|undefined} raw @returns {{inputTokens:number,outputTokens:number,cacheReadTokens:number,cacheWriteTokens:number}} */
function usageOf(raw) {
  if (!raw || typeof raw !== 'object') {
    return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  }
  const cached = toCount(raw.cached_input_tokens);
  // Codex input_tokens includes cached tokens; the unified model wants uncached input.
  return {
    inputTokens: Math.max(0, toCount(raw.input_tokens) - cached),
    outputTokens: toCount(raw.output_tokens),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
  };
}

/** @param {string} file @returns {string} decoded UTF-8 JSONL text */
function readRolloutText(file) {
  const buffer = fs.readFileSync(file);
  if (!file.endsWith('.zst')) return buffer.toString('utf8');
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw Object.assign(new Error('zstd-unavailable (requires Node >= 22.15)'), { code: 'zstd-unavailable' });
  }
  try {
    return zlib.zstdDecompressSync(buffer).toString('utf8');
  } catch (firstError) {
    const frames = splitZstdFrames(buffer);
    if (frames.length > 1) {
      try {
        return frames.map((frame) => zlib.zstdDecompressSync(frame).toString('utf8')).join('');
      } catch {
        /* fall through to the original error */
      }
    }
    throw firstError;
  }
}

/** Split a concatenated zstd stream on frame magic (fallback for multi-frame files). */
function splitZstdFrames(buffer) {
  const offsets = [];
  for (let index = 0; index + 4 <= buffer.length; index += 1) {
    if (
      buffer[index] === ZSTD_MAGIC[0] &&
      buffer[index + 1] === ZSTD_MAGIC[1] &&
      buffer[index + 2] === ZSTD_MAGIC[2] &&
      buffer[index + 3] === ZSTD_MAGIC[3]
    ) {
      offsets.push(index);
    }
  }
  if (offsets.length <= 1) return [buffer];
  const frames = [];
  for (let index = 0; index < offsets.length; index += 1) {
    frames.push(buffer.subarray(offsets[index], offsets[index + 1] ?? buffer.length));
  }
  return frames;
}

/** @param {unknown} content @returns {string} */
function contentText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && typeof part.text === 'string' && ['input_text', 'output_text', 'text'].includes(part.type))
    .map((part) => part.text)
    .join('\n')
    .trim();
}

/** @param {object} payload @returns {string} */
function reasoningText(payload) {
  const parts = [...(Array.isArray(payload.summary) ? payload.summary : []), ...(Array.isArray(payload.content) ? payload.content : [])];
  return parts
    .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
    .join('\n')
    .trim();
}

/** Codex stores context/AGENTS.md preambles as user messages; skip them for the title. */
function isRealUserText(text) {
  if (!text) return false;
  if (text.startsWith('<')) return false;
  if (text.startsWith('#')) return false;
  if (text.startsWith('Caveat:')) return false;
  if (text.startsWith('You are Codex')) return false;
  return true;
}

/** @param {string} file @returns {string|null} */
function threadIdFromName(file) {
  const match = path.basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return match ? match[1] : null;
}

/** @param {unknown} value epoch seconds or milliseconds @returns {number} */
function toMillis(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return number < 1e12 ? Math.trunc(number * 1000) : Math.trunc(number);
}

/** @param {string|undefined} value @returns {string} */
function basename(value) {
  if (!value) return '';
  return String(value).split(/[\\/]/).filter(Boolean).pop() ?? '';
}

/** @param {unknown} value @returns {number} */
function toCount(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
}

/** @param {string} dir @returns {boolean} */
function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** @param {string} dir @param {(name:string)=>boolean} predicate @returns {string[]} */
function listFiles(dir, predicate) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full, predicate));
    else if (entry.isFile() && predicate(entry.name)) files.push(full);
  }
  return files;
}
