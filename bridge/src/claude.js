/**
 * Claude Code read-only adapter (Spatial Bridge Protocol v0 §3).
 *
 * Reads only files that Claude Code itself writes:
 *
 *   <home>/projects/<path-slug>/<sessionId>.jsonl   user/assistant turns, usage, ai-title
 *   <home>/sessions/<pid>.json                      pid / sessionId / cwd / status / updatedAt
 *
 * The adapter is poll-friendly: every scan stats the files and re-parses only the ones whose
 * size/mtime changed. Any read/parse failure degrades to the previous cached summary; scan()
 * never throws, so a missing/broken Claude install cannot take the bridge down.
 *
 * Mapping notes:
 *  - title: latest `ai-title.aiTitle`, else first real user message, else cwd basename.
 *  - status: session metadata `status=idle` -> idle; live pid + recent file activity -> running;
 *            otherwise a trailing assistant message -> done, anything else -> idle.
 *  - usage: per-message usage summed over distinct assistant message ids (session lifetime);
 *            input_tokens is uncached input, cache_creation_input_tokens is cacheWriteTokens,
 *            cache_read_input_tokens is cacheReadTokens. The last API call is exposed as last*.
 *            Cost is an estimate from the model's public USD price table; unknown models are
 *            left unpriced (never borrow another model's price).
 *  - capabilities are all false: this source is read-only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clampText, sortAgents } from './registry.js';
import { applyQuote, priceClaudeUsage } from './pricing.js';

const TITLE_MAX = 80;
const OUTPUT_MAX = 600;
const RUNNING_WINDOW_MS = 5 * 60_000;

export class ClaudeAdapter {
  /**
   * @param {{home?:string, log?:(line:string)=>void}} [options]
   */
  constructor({ home = path.join(os.homedir(), '.claude'), log = () => {} } = {}) {
    this.name = 'claude';
    this.source = 'claude-code';
    this.home = home;
    this.log = log;
    this._files = new Map();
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
   * Scan all Claude Code sessions.
   * @returns {Promise<Array<object>>} unified Agent rows (sorted, never throws)
   */
  async scan() {
    const errors = [];
    const sessions = this._readSessionRecords(errors);
    let files = [];
    try {
      files = listFiles(path.join(this.home, 'projects'), (name) => name.endsWith('.jsonl'));
    } catch (error) {
      if (error?.code !== 'ENOENT') errors.push(`projects:${error.code ?? 'error'}`);
    }

    const seen = new Set();
    const byId = new Map();
    for (const file of files) {
      seen.add(file);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch (error) {
        errors.push(`stat:${error.code ?? 'error'}`);
        continue;
      }
      const cached = this._files.get(file);
      let session = cached?.session ?? null;
      if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
        try {
          session = parseSessionFile(file, stat);
          this._files.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, session });
        } catch (error) {
          errors.push(`read:${error.code ?? 'error'}`);
          // keep the previous cached summary instead of dropping the agent
        }
      }
      if (!session) continue;
      byId.set(`claude-code:${session.sessionId}`, toAgent(session, sessions.get(session.sessionId), stat));
    }
    for (const file of [...this._files.keys()]) if (!seen.has(file)) this._files.delete(file);

    // Session metadata can exist before/without a readable project JSONL (fresh idle session).
    for (const [sessionId, meta] of sessions) {
      const id = `claude-code:${sessionId}`;
      if (!byId.has(id)) byId.set(id, metaOnlyAgent(sessionId, meta));
    }

    const homeExists = isDirectory(this.home);
    if (!homeExists) errors.unshift(`home-not-found:${this.home}`);
    this._connected = homeExists;
    this._lastScanAt = Date.now();
    const nextError = errors.length === 0 ? null : clampText(`${errors.length} issue(s): ${errors[0]}`, 200);
    if (nextError && nextError !== this._lastError) this.log(`[claude] scan degraded (${nextError})`);
    this._lastError = nextError;
    return sortAgents([...byId.values()]);
  }

  /**
   * @param {string[]} errors collector for non-fatal problems
   * @returns {Map<string, object>} sessionId -> ~/.claude/sessions/<pid>.json record
   */
  _readSessionRecords(errors) {
    const records = new Map();
    const dir = path.join(this.home, 'sessions');
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (error) {
      if (error?.code !== 'ENOENT') errors.push(`sessions:${error.code ?? 'error'}`);
      return records;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const record = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (record?.sessionId) records.set(String(record.sessionId), record);
      } catch (error) {
        errors.push(`session-meta:${error.code ?? 'parse'}`);
      }
    }
    return records;
  }
}

/**
 * @param {string} file absolute JSONL path
 * @param {import('node:fs').Stats} stat
 * @returns {object} compact per-session summary (no raw prompt beyond the title candidate)
 */
function parseSessionFile(file, stat) {
  const text = fs.readFileSync(file, 'utf8');
  let sessionId = path.basename(file, '.jsonl');
  let cwd = null;
  let aiTitle = null;
  let firstUser = null;
  let lastAssistant = null;
  let lastRole = null;
  let lastTs = 0;
  let model = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let lastUsage = null;
  const countedMessages = new Set();

  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.sessionId) sessionId = String(entry.sessionId);
    if (typeof entry?.cwd === 'string' && entry.cwd.length > 0) cwd = entry.cwd;
    if (entry?.type === 'ai-title' && typeof entry.aiTitle === 'string' && entry.aiTitle.trim()) {
      aiTitle = entry.aiTitle.trim();
      continue;
    }
    const at = typeof entry?.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN;
    if (Number.isFinite(at) && at > lastTs) lastTs = at;
    if (entry?.isSidechain === true) continue;

    if (entry?.type === 'user' && entry?.message?.role === 'user') {
      if (entry.isMeta === true) continue;
      const userText = messageText(entry.message.content);
      if (!isRealUserText(userText)) continue;
      lastRole = 'user';
      if (firstUser === null) firstUser = userText;
      continue;
    }
    if (entry?.type === 'assistant' && entry?.message?.role === 'assistant') {
      lastRole = 'assistant';
      if (typeof entry.message.model === 'string' && entry.message.model.trim()) {
        model = entry.message.model.trim();
      }
      const assistantText = messageText(entry.message.content);
      if (assistantText) {
        lastAssistant = { text: assistantText, at: Number.isFinite(at) ? at : 0 };
      }
      const usage = entry.message?.usage;
      if (usage && typeof usage === 'object') {
        // Claude Code may split one API message across multiple transcript rows
        // (thinking/text/tool-use) with the same message id; count usage once.
        const messageId = typeof entry.message.id === 'string' ? entry.message.id : '';
        const firstSeen = !messageId || !countedMessages.has(messageId);
        if (messageId) countedMessages.add(messageId);
        if (firstSeen) {
          const current = {
            inputTokens: toCount(usage.input_tokens),
            outputTokens: toCount(usage.output_tokens),
            cacheReadTokens: toCount(usage.cache_read_input_tokens),
            cacheWriteTokens: toCount(usage.cache_creation_input_tokens),
          };
          inputTokens += current.inputTokens;
          outputTokens += current.outputTokens;
          cacheReadTokens += current.cacheReadTokens;
          cacheWriteTokens += current.cacheWriteTokens;
          lastUsage = current;
        }
      }
    }
  }

  return {
    sessionId,
    cwd,
    aiTitle,
    firstUser,
    lastAssistant,
    lastRole,
    lastTs,
    model,
    updatedAt: Math.max(lastTs, stat.mtimeMs),
    usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens },
    lastUsage,
  };
}

/** @param {object} session @param {object|undefined} meta @param {import('node:fs').Stats} stat */
function toAgent(session, meta, stat) {
  const status = statusOf(session, meta, stat);
  const quote = priceClaudeUsage(session.usage, session.model);
  const contextUsed = session.lastUsage
    ? session.lastUsage.inputTokens + session.lastUsage.cacheReadTokens + session.lastUsage.cacheWriteTokens
    : 0;
  const usage = applyQuote(session.usage, quote, { contextUsed, lastUsage: session.lastUsage });
  const agent = {
    id: `claude-code:${session.sessionId}`,
    source: 'claude-code',
    title: clampText(session.aiTitle || session.firstUser || basename(session.cwd) || session.sessionId, TITLE_MAX),
    status,
    usage,
    capabilities: { send: false, approve: false, cancel: false, upload: false },
    updatedAt: Math.trunc(Math.max(session.updatedAt, Number(meta?.updatedAt) || 0, stat.mtimeMs)),
  };
  const cwd = session.cwd || meta?.cwd;
  if (typeof cwd === 'string' && cwd.length > 0) agent.cwd = cwd;
  if (session.lastAssistant) {
    agent.lastOutput = {
      text: clampText(session.lastAssistant.text, OUTPUT_MAX),
      at: Math.trunc(session.lastAssistant.at || agent.updatedAt),
    };
  }
  return agent;
}

/** @param {string} sessionId @param {object} meta */
function metaOnlyAgent(sessionId, meta) {
  const updatedAt = Number(meta?.updatedAt) || Date.now();
  const status = statusOf({ lastRole: null, lastTs: 0, updatedAt }, meta, { mtimeMs: updatedAt });
  const agent = {
    id: `claude-code:${sessionId}`,
    source: 'claude-code',
    title: clampText(basename(meta?.cwd) || sessionId, TITLE_MAX),
    status,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costCurrency: 'USD',
    },
    capabilities: { send: false, approve: false, cancel: false, upload: false },
    updatedAt: Math.trunc(updatedAt),
  };
  if (typeof meta?.cwd === 'string' && meta.cwd.length > 0) agent.cwd = meta.cwd;
  return agent;
}

/**
 * status=idle wins; a live pid with recent activity means running; otherwise the last message
 * role decides (assistant -> done, nothing -> idle).
 * @param {object} session @param {object|undefined} meta @param {{mtimeMs:number}} stat
 * @returns {string}
 */
function statusOf(session, meta, stat) {
  const metaStatus = typeof meta?.status === 'string' ? meta.status.toLowerCase() : '';
  if (metaStatus === 'idle') return 'idle';
  const alive = meta?.pid !== undefined && isProcessAlive(Number(meta.pid));
  const reference = Math.max(stat.mtimeMs, Number(meta?.updatedAt) || 0, session.lastTs || 0);
  const recent = Date.now() - reference <= RUNNING_WINDOW_MS;
  if (alive && (recent || ['running', 'busy', 'active', 'working'].includes(metaStatus))) return 'running';
  if (session.lastRole === 'assistant') return 'done';
  return 'idle';
}

/** @param {number} pid @returns {boolean} */
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** @param {unknown} content @returns {string} */
function messageText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

/** Skip local-command / system-reminder payloads that Claude Code stores as user messages. */
function isRealUserText(text) {
  if (!text) return false;
  if (text.startsWith('<')) return false;
  if (text.startsWith('Caveat:')) return false;
  return true;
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
