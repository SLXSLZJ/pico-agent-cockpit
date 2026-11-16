/**
 * Unified Agent model + registry with 100 ms coalescing (Spatial Bridge Protocol v0 §3, §7).
 *
 * The registry is transport-agnostic: engines push whole Agent objects, the registry diffs them
 * against what was last emitted and hands server→client frames ({type:"agent.updated"|"agent.removed"})
 * to its subscribers. Same-agent updates inside the merge window collapse into one frame.
 */

export const AGENT_STATUSES = ['running', 'waiting_approval', 'waiting_answer', 'done', 'error', 'idle', 'unavailable'];

/** Status priority for snapshots: humans-first (pending), then live work, then history, then unavailable. */
const STATUS_RANK = {
  waiting_approval: 0,
  waiting_answer: 0,
  running: 1,
  error: 2,
  done: 3,
  idle: 4,
  unavailable: 5,
};

const DONE_WINDOW_MS = 15 * 60_000;

/** Clamp a display string without splitting surrogate pairs. */
export function clampText(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`;
}

/**
 * @param {Array<object>} agents
 * @returns {Array<object>} sorted copy (pending first, then running, then recency)
 */
export function sortAgents(agents) {
  return [...agents].sort((left, right) => {
    const rank = (STATUS_RANK[left.status] ?? 9) - (STATUS_RANK[right.status] ?? 9);
    if (rank !== 0) return rank;
    return (right.updatedAt ?? 0) - (left.updatedAt ?? 0);
  });
}

/**
 * Map one raw `session/list` item to the unified Agent model.
 * @param {object} item raw DSH session/list entry
 * @param {{pending?:Array<object>, lastOutput?:{text:string,at:number}|null, now?:number}} [overlay]
 * @returns {object} Agent
 */
export function mapDshSessionItem(item, overlay = {}) {
  const sessionId = String(item?.sessionId ?? '');
  const values = item?.projections?.values ?? {};
  const pending = Array.isArray(overlay.pending) ? overlay.pending : [];
  const lastOutput = overlay.lastOutput ?? null;
  const now = overlay.now ?? Date.now();
  const turns = Array.isArray(values.turnOutline) ? values.turnOutline : [];
  const lastTurn = turns[turns.length - 1];
  const lastUserInput = lastTurn?.prompt ? clampText(lastTurn.prompt, 50_000) : undefined;
  const turnCount =
    Number(values.sessionStats?.turns) || Number(lastTurn?.turn) || undefined;

  const title = clampText(
    values.title ||
      lastTurn?.prompt ||
      (item?.cwd ? String(item.cwd).split(/[\\/]/).filter(Boolean).pop() : '') ||
      sessionId,
    80,
  );

  const status = statusOf(item, pending, lastOutput, now);
  const usage = usageOf(values);
  const migrationRequired = item?.formatStatus === 'migration-required';
  const agent = {
    id: `dsh:${sessionId}`,
    source: 'dsh',
    title,
    status,
    currentTask: currentTaskOf(item, status, values),
    // 迁移不可用的会话没有「最近输出」——不要把它伪装成输出，单独放 unavailableReason。
    lastOutput: lastOutput ?? undefined,
    lastUserInput: migrationRequired ? undefined : lastUserInput,
    turnCount: migrationRequired ? undefined : turnCount,
    unavailableReason: migrationRequired
      ? '该会话由旧版 DSH（0.1.7）创建；在 DSH 桌面版中打开该会话即可自动完成迁移，之后点刷新就能在这里查看。'
      : undefined,
    usage,
    capabilities: {
      send: !migrationRequired,
      approve: !migrationRequired,
      cancel: !migrationRequired && Boolean(item?.running),
      upload: false,
    },
    updatedAt: Number(item?.updatedAt) || now,
  };
  if (typeof item?.cwd === 'string' && item.cwd.length > 0) agent.cwd = item.cwd;
  if (pending.length > 0) agent.pending = pending;
  return stripUndefined(agent);
}

/** @returns {string} protocol status derived from list flags + pending overlay */
function statusOf(item, pending, lastOutput, now) {
  if (item?.formatStatus === 'migration-required') return 'unavailable';
  if (pending.some((entry) => entry.kind === 'approval')) return 'waiting_approval';
  if (pending.some((entry) => entry.kind === 'question')) return 'waiting_answer';
  if (item?.running === true) return 'running';
  if (item?.blank === true) return 'idle';
  const updatedAt = Number(item?.updatedAt) || 0;
  if (lastOutput || now - updatedAt <= DONE_WINDOW_MS) return 'done';
  return 'idle';
}

/** @returns {{inputTokens:number,outputTokens:number,cacheReadTokens:number,cacheWriteTokens:number,model?:string,contextUsed?:number,contextWindow?:number}} */
function usageOf(values) {
  const tokenUsage = values?.tokenUsage ?? {};
  const pressure = values?.contextPressure ?? {};
  const usage = {
    inputTokens: toCount(tokenUsage.uncachedInputTokens),
    outputTokens: toCount(tokenUsage.outputTokens),
    cacheReadTokens: toCount(tokenUsage.cacheReadTokens),
    cacheWriteTokens: 0,
  };
  const selection = values?.modelSelection;
  const model = selection?.next?.model ?? selection?.lastUsed?.model;
  if (typeof model === 'string' && model.trim()) usage.model = model.trim();
  if (Number.isFinite(pressure.pressureTokens)) usage.contextUsed = Math.trunc(pressure.pressureTokens);
  if (Number.isFinite(pressure.contextWindow)) usage.contextWindow = Math.trunc(pressure.contextWindow);
  return usage;
}

function toCount(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
}

function currentTaskOf(item, status, values) {
  if (status !== 'running' && status !== 'waiting_approval' && status !== 'waiting_answer') return undefined;
  const outline = Array.isArray(values?.turnOutline) ? values.turnOutline : [];
  const last = outline[outline.length - 1];
  if (!last) return undefined;
  return { id: `turn-${last.turn ?? 0}`, title: clampText(last.prompt || values?.title || '执行中', 80) };
}

function stripUndefined(object) {
  for (const key of Object.keys(object)) {
    if (object[key] === undefined) delete object[key];
  }
  return object;
}

/**
 * Registry that owns the current Agent set and emits coalesced deltas.
 */
export class AgentRegistry {
  /**
   * @param {{mergeMs?:number, log?:(line:string)=>void}} [options]
   */
  constructor({ mergeMs = 100, log = () => {} } = {}) {
    this.mergeMs = mergeMs;
    this.log = log;
    this._agents = new Map();
    this._pending = new Map();
    this._sent = new Map();
    this._dirty = new Set();
    this._removed = new Set();
    this._handlers = new Set();
    this._timer = null;
  }

  /** @param {(frame:object)=>void} handler @returns {()=>void} unsubscribe */
  on(handler) {
    this._handlers.add(handler);
    return () => this._handlers.delete(handler);
  }

  /** @returns {number} */
  get size() {
    return this._agents.size;
  }

  /** @param {string} id @returns {object|undefined} */
  get(id) {
    return this._agents.get(id);
  }

  /** @returns {Array<object>} current agents (insertion order) */
  list() {
    return [...this._agents.values()];
  }

  /** @returns {Array<object>} sorted snapshot copy */
  snapshot() {
    return sortAgents([...this._agents.values()].map((agent) => this._withPending(agent)));
  }

  /** @param {object} agent */
  upsert(agent) {
    if (!agent?.id) return;
    this._agents.set(agent.id, agent);
    this._removed.delete(agent.id);
    this._dirty.add(agent.id);
    this._schedule();
  }

  /** @param {Array<object>} agents */
  upsertMany(agents) {
    for (const agent of agents) this.upsert(agent);
  }

  /**
   * Replace the whole set (poll result). Agents missing from the new set are removed.
   * @param {Array<object>} agents
   */
  replaceAll(agents) {
    const next = new Map();
    for (const agent of agents) if (agent?.id) next.set(agent.id, agent);
    for (const id of this._agents.keys()) if (!next.has(id)) this._removed.add(id);
    this._agents = next;
    for (const id of next.keys()) {
      this._removed.delete(id);
      this._dirty.add(id);
    }
    this._schedule();
  }

  /** @param {string} id */
  remove(id) {
    if (!this._agents.has(id)) return;
    this._agents.delete(id);
    this._pending.delete(id);
    this._removed.add(id);
    this._dirty.delete(id);
    this._schedule();
  }

  /**
   * Patch one stored agent without rebuilding it from a poll.
   * @param {string} id
   * @param {object|((agent:object)=>object|null)} patch object merged shallowly, or updater
   */
  patch(id, patch) {
    const current = this._agents.get(id);
    if (!current) return;
    const next = typeof patch === 'function' ? patch(current) : { ...current, ...patch };
    if (!next) return;
    this._agents.set(id, next);
    this._dirty.add(id);
    this._schedule();
  }

  /**
   * Attach pending interactions to one agent ([] clears them).
   * @param {string} id
   * @param {Array<object>} pending
   */
  setPending(id, pending) {
    const list = Array.isArray(pending) ? pending : [];
    if (list.length === 0) this._pending.delete(id);
    else this._pending.set(id, list);
    if (this._agents.has(id)) {
      this._dirty.add(id);
      this._schedule();
    }
  }

  /** @param {string} id @returns {Array<object>} */
  pendingFor(id) {
    return this._pending.get(id) ?? [];
  }

  /** @returns {Map<string, Array<object>>} */
  pendingMap() {
    return this._pending;
  }

  /** Force a synchronous flush (tests, shutdown). */
  flushNow() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._flush();
  }

  dispose() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    this._handlers.clear();
  }

  _withPending(agent) {
    const pending = this._pending.get(agent.id);
    return pending && pending.length > 0 ? { ...agent, pending } : agent;
  }

  _schedule() {
    if (this._timer || this._handlers.size === 0) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this._flush();
    }, this.mergeMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  _flush() {
    const at = Date.now();
    for (const id of this._removed) {
      if (this._sent.has(id)) {
        this._sent.delete(id);
        this._dispatch({ type: 'agent.removed', agentId: id });
      }
    }
    this._removed.clear();
    for (const id of this._dirty) {
      const stored = this._agents.get(id);
      if (!stored) continue;
      const agent = this._withPending(stored);
      let signature;
      try {
        signature = JSON.stringify(agent);
      } catch {
        continue;
      }
      if (this._sent.get(id) === signature) continue;
      this._sent.set(id, signature);
      this._dispatch({ type: 'agent.updated', agent, at });
    }
    this._dirty.clear();
  }

  _dispatch(frame) {
    for (const handler of this._handlers) {
      try {
        handler(frame);
      } catch (error) {
        this.log(`[registry] subscriber failed: ${error?.message ?? error}`);
      }
    }
  }
}

export { DONE_WINDOW_MS };
