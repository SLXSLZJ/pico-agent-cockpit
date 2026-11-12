/**
 * Demo engine (--mode demo): no DSH needed. Three scripted mock agents advance
 * running -> waiting_approval / waiting_answer -> done on a timer and answer every
 * action with a mock receipt, so the headset app can be demoed on a bare PC.
 */
import { AgentRegistry, clampText, sortAgents } from './registry.js';

const MOCK_ACCOUNT_BASE = {
  provider: 'dsh',
  profile: { name: 'Demo 用户', contactMasked: '138****0000' },
  balance: [{ currency: 'CNY', amount: 31.06 }],
  bonusWallets: [{ currency: 'CNY', amount: 0 }],
};

const CONTEXT_WINDOW = 128_000;

/** @param {{id:string,title:string,cwd:string,usage:object}} base @returns {object} */
function makeAgent({ id, title, cwd, usage }) {
  return {
    id,
    source: 'mock',
    title,
    cwd,
    status: 'idle',
    usage,
    capabilities: { send: true, approve: true, cancel: true, upload: false },
    updatedAt: Date.now(),
  };
}

function usageBase(inputTokens, outputTokens, cacheReadTokens, contextUsed) {
  return { inputTokens, outputTokens, cacheReadTokens, contextUsed, contextWindow: CONTEXT_WINDOW };
}

/**
 * Scripted phases per mock agent. `wait_approval` / `wait_answer` pause the script until the
 * matching action arrives; `done` ends one cycle and the script restarts after a pause.
 */
const SCENARIOS = [
  {
    id: 'mock:login-refactor',
    title: '重构登录流程 UI',
    cwd: 'D:\\work\\demo-app',
    usage: usageBase(3_200, 1_480, 12_000, 9_600),
    phases: [
      { status: 'running', title: '解析需求与现有代码', usage: { inputTokens: 1_200, outputTokens: 260, cacheReadTokens: 4_000, contextUsed: 11_000 } },
      { status: 'running', title: '生成组件改造方案', usage: { inputTokens: 2_100, outputTokens: 620, cacheReadTokens: 8_000, contextUsed: 14_200 } },
      { status: 'running', title: '运行单元测试', usage: { inputTokens: 900, outputTokens: 180, cacheReadTokens: 2_000, contextUsed: 15_100 } },
      {
        status: 'waiting_approval',
        usage: { inputTokens: 400, outputTokens: 120, cacheReadTokens: 1_000, contextUsed: 15_600 },
        pending: [{ kind: 'approval', tool: 'shell', command: 'npm test -- --runInBand', reason: '需要执行命令验证登录流程改动' }],
      },
      { status: 'running', title: '验证重构结果', usage: { inputTokens: 1_600, outputTokens: 540, cacheReadTokens: 6_000, contextUsed: 18_900 } },
      { status: 'done', lastOutput: '已完成登录流程重构：5 个用例通过，2 个文件更新。' },
    ],
  },
  {
    id: 'mock:payment-review',
    title: '审查支付接口异常处理',
    cwd: 'D:\\work\\demo-api',
    usage: usageBase(1_800, 720, 5_200, 7_000),
    phases: [
      { status: 'running', title: '扫描支付接口错误分支', usage: { inputTokens: 800, outputTokens: 200, cacheReadTokens: 2_400, contextUsed: 8_400 } },
      { status: 'running', title: '对比重试与幂等策略', usage: { inputTokens: 1_100, outputTokens: 340, cacheReadTokens: 3_800, contextUsed: 10_200 } },
      {
        status: 'waiting_approval',
        usage: { inputTokens: 300, outputTokens: 90, cacheReadTokens: 800, contextUsed: 10_800 },
        pending: [{ kind: 'approval', tool: 'write', command: 'src/api/pay.ts', reason: '需要写入文件补充异常处理' }],
      },
      { status: 'running', title: '应用异常处理改动', usage: { inputTokens: 1_000, outputTokens: 380, cacheReadTokens: 3_200, contextUsed: 12_600 } },
      { status: 'done', lastOutput: '支付接口异常处理审查完成：补 3 处重试边界，1 个幂等风险已记录。' },
    ],
  },
  {
    id: 'mock:bridge-tests',
    title: '为桥接协议补集成测试',
    cwd: 'D:\\work\\pico-bridge',
    usage: usageBase(2_400, 1_050, 7_400, 8_200),
    phases: [
      { status: 'running', title: '梳理 WS 帧与回执路径', usage: { inputTokens: 1_000, outputTokens: 240, cacheReadTokens: 3_000, contextUsed: 9_400 } },
      {
        status: 'waiting_answer',
        usage: { inputTokens: 500, outputTokens: 160, cacheReadTokens: 1_400, contextUsed: 10_000 },
        pending: [{
          kind: 'question',
          questions: [{
            id: 'q1',
            header: '选择测试范围',
            options: [{ label: '仅单元测试' }, { label: '含端到端联调' }],
            multiSelect: false,
          }],
        }],
      },
      { status: 'running', title: '生成测试用例', usage: { inputTokens: 1_300, outputTokens: 420, cacheReadTokens: 4_200, contextUsed: 12_200 } },
      { status: 'done', lastOutput: '已补 7 个集成测试用例（握手、快照、动作回执、心跳）。' },
    ],
  },
];

const NEXT_CYCLE_MS = 8_000;

export class MockEngine {
  /**
   * @param {{stepMs?:number, log?:(line:string)=>void}} [options]
   */
  constructor({ stepMs = 4_000, log = () => {} } = {}) {
    this.mode = 'demo';
    this.stepMs = stepMs;
    this.log = log;
    this.registry = new AgentRegistry({ log });
    this._handlers = new Set();
    this._timers = new Set();
    this._states = new Map();
    this._accountTimer = null;
    this._usageToday = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
    this._accountTimer = null;
    this._lastAccountSignature = '';
    this._started = false;
    this._taskSeq = 0;
    this._agents = new Map();
  }

  /** @param {(frame:object)=>void} handler @returns {()=>void} */
  on(handler) {
    this._handlers.add(handler);
    return () => this._handlers.delete(handler);
  }

  async start() {
    if (this._started) return;
    this._started = true;
    for (const [index, scenario] of SCENARIOS.entries()) {
      const agent = makeAgent({ id: scenario.id, title: scenario.title, cwd: scenario.cwd, usage: { ...scenario.usage } });
      agent.status = 'idle';
      this._agents.set(agent.id, agent);
      this.registry.upsert(agent);
      this._states.set(agent.id, { scenario, phaseIndex: 0, paused: false, timer: null });
      this._schedule(() => this._advance(agent.id), 300 + index * 500);
    }
    this._emitAccount(true);
    this._accountTimer = setInterval(() => this._emitAccount(false), 15_000);
    this._schedule(() => this._emit({ type: 'toast', level: 'info', text: '演示模式：3 个 Mock Agent 正在运行，可体验全部动作。' }), 800);
    this.log(`[demo] mock engine started: ${SCENARIOS.length} scripted agents, step ${this.stepMs}ms`);
  }

  async stop() {
    this._started = false;
    for (const timer of this._timers) clearTimeout(timer);
    this._timers.clear();
    if (this._accountTimer) clearInterval(this._accountTimer);
    this._accountTimer = null;
    for (const state of this._states.values()) state.timer = null;
    this.registry.dispose();
  }

  /** @returns {{version:string, connected:boolean, events:object}} */
  getHealth() {
    return {
      version: 'mock-0.1.0',
      connected: false,
      events: {
        connected: false,
        lastEventAt: null,
        lastReadyAt: null,
        reconnectAttempts: 0,
        maxAttempts: 0,
        retryDelayMs: 0,
        nextRetryAt: null,
        exhausted: false,
        lastError: 'demo mode has no DSH event stream',
      },
    };
  }

  /** @returns {object|null} */
  getAccount() {
    return this._account;
  }

  /** @returns {Array<object>} */
  getAgents() {
    return this.registry.snapshot();
  }

  /** @param {object} frame protocol `action` frame */
  async handleAction(frame) {
    const action = String(frame?.action ?? '');
    const payload = frame?.payload && typeof frame.payload === 'object' ? frame.payload : {};
    const agentId = typeof frame?.agentId === 'string' ? frame.agentId : '';
    switch (action) {
      case 'send_message': {
        const agent = this._agents.get(agentId);
        if (!agent) return { ok: false, error: `unknown agentId: ${agentId || '(empty)'}` };
        const text = typeof payload.text === 'string' ? payload.text.trim() : '';
        if (!text) return { ok: false, error: 'payload.text is required' };
        if (agent.status === 'waiting_approval' || agent.status === 'waiting_answer') {
          agent.lastOutput = { text: '指令已排队，等待当前交互处理。', at: Date.now() };
        } else {
          agent.status = 'running';
          agent.lastOutput = { text: `已收到指令：${clampText(text, 40)}`, at: Date.now() };
        }
        agent.updatedAt = Date.now();
        this.registry.upsert(agent);
        return { ok: true, data: { agentId, queued: true } };
      }
      case 'cancel': {
        const agent = this._agents.get(agentId);
        if (!agent) return { ok: false, error: `unknown agentId: ${agentId || '(empty)'}` };
        this._pause(agentId);
        agent.status = 'done';
        agent.currentTask = undefined;
        delete agent.pending;
        agent.lastOutput = { text: '已取消当前任务。', at: Date.now() };
        agent.updatedAt = Date.now();
        agent.capabilities = { ...agent.capabilities, cancel: false };
        this.registry.setPending(agentId, []);
        this.registry.upsert(agent);
        return { ok: true, data: { agentId, cancelled: true } };
      }
      case 'approve':
      case 'reject': {
        const agent = this._agents.get(agentId);
        if (!agent) return { ok: false, error: `unknown agentId: ${agentId || '(empty)'}` };
        const pendingId = String(payload.pendingId ?? '');
        const pending = this.registry.pendingFor(agentId);
        const approval = pending.find((entry) => entry.kind === 'approval');
        if (!approval) return { ok: false, error: 'no pending approval for this agent' };
        if (pendingId && approval.id !== pendingId) return { ok: false, error: `pendingId mismatch: ${pendingId}` };
        this.registry.setPending(agentId, pending.filter((entry) => entry !== approval));
        const approved = action === 'approve';
        agent.lastOutput = {
          text: approved ? '审批通过，继续执行。' : '审批被拒绝，任务已停止。',
          at: Date.now(),
        };
        agent.updatedAt = Date.now();
        if (approved) {
          agent.status = 'running';
          this.registry.upsert(agent);
          this._resume(agentId);
        } else {
          this._pause(agentId);
          agent.status = 'done';
          delete agent.currentTask;
          this.registry.upsert(agent);
        }
        return { ok: true, data: { agentId, pendingId: approval.id, decision: approved ? 'allowed-once' : 'rejected' } };
      }
      case 'answer': {
        const agent = this._agents.get(agentId);
        if (!agent) return { ok: false, error: `unknown agentId: ${agentId || '(empty)'}` };
        const pending = this.registry.pendingFor(agentId);
        const question = pending.find((entry) => entry.kind === 'question');
        if (!question) return { ok: false, error: 'no pending question for this agent' };
        const answers = Array.isArray(payload.answers) ? payload.answers : [];
        if (answers.length === 0) return { ok: false, error: 'payload.answers is required' };
        this.registry.setPending(agentId, pending.filter((entry) => entry !== question));
        agent.status = 'running';
        agent.updatedAt = Date.now();
        agent.lastOutput = { text: `已收到回答（${answers.length} 项），继续执行。`, at: Date.now() };
        this.registry.upsert(agent);
        this._resume(agentId);
        return { ok: true, data: { agentId, answered: answers.length } };
      }
      case 'new_task': {
        const text = typeof payload.text === 'string' ? payload.text.trim() : '';
        if (!text) return { ok: false, error: 'payload.text is required' };
        const agentIdNew = `mock:task-${++this._taskSeq}`;
        const agent = makeAgent({ id: agentIdNew, title: clampText(text, 40), cwd: payload.cwd || 'D:\\work\\demo-task', usage: usageBase(0, 0, 0, 0) });
        agent.status = 'running';
        agent.currentTask = { id: 'turn-1', title: '处理新任务', progress: 0.3 };
        agent.lastOutput = { text: '新任务已创建，正在执行。', at: Date.now() };
        agent.updatedAt = Date.now();
        this._agents.set(agentIdNew, agent);
        this.registry.upsert(agent);
        this._emit({ type: 'toast', level: 'info', text: `已创建 Mock 任务：${clampText(text, 24)}` });
        this._schedule(() => {
          agent.status = 'done';
          delete agent.currentTask;
          agent.lastOutput = { text: '新任务已完成（mock）。', at: Date.now() };
          agent.updatedAt = Date.now();
          this.registry.upsert(agent);
        }, this.stepMs * 2);
        return { ok: true, data: { agentId: agentIdNew, created: true } };
      }
      case 'refresh': {
        return { ok: true, data: { agents: this.registry.size, refreshedAt: Date.now() } };
      }
      default:
        return { ok: false, error: `unknown action: ${action || '(empty)'}` };
    }
  }

  _advance(agentId) {
    const state = this._states.get(agentId);
    if (!state || state.paused || !this._started) return;
    const agent = this._agents.get(agentId);
    if (!agent) return;
    const phase = state.scenario.phases[state.phaseIndex];
    if (phase.usage) {
      agent.usage = {
        inputTokens: (agent.usage?.inputTokens ?? 0) + (phase.usage.inputTokens ?? 0),
        outputTokens: (agent.usage?.outputTokens ?? 0) + (phase.usage.outputTokens ?? 0),
        cacheReadTokens: (agent.usage?.cacheReadTokens ?? 0) + (phase.usage.cacheReadTokens ?? 0),
        contextUsed: phase.usage.contextUsed ?? agent.usage?.contextUsed,
        contextWindow: CONTEXT_WINDOW,
      };
      this._usageToday.inputTokens += phase.usage.inputTokens ?? 0;
      this._usageToday.outputTokens += phase.usage.outputTokens ?? 0;
      this._usageToday.cacheReadTokens += phase.usage.cacheReadTokens ?? 0;
    }
    agent.status = phase.status;
    agent.updatedAt = Date.now();
    if (phase.status === 'waiting_approval' || phase.status === 'waiting_answer') {
      delete agent.currentTask;
      agent.capabilities = { ...agent.capabilities, cancel: true };
      const pending = phase.pending.map((entry, index) => ({
        id: `evt-${agentId}-${state.phaseIndex}-${index}`,
        createdAt: Date.now(),
        ...entry,
      }));
      this.registry.setPending(agentId, pending);
      this.registry.upsert(agent);
      state.paused = true;
      this._emit({ type: 'toast', level: 'warn', text: `${agent.title}：需要${phase.status === 'waiting_approval' ? '审批' : '回答'}` });
      this._emit({
        type: 'notification',
        id: `mock:${agentId}:${phase.status}:${Date.now()}`,
        kind: phase.status,
        level: 'warn',
        agentId,
        title: agent.title,
        body: phase.pending?.[0]?.reason || phase.pending?.[0]?.command || '演示 Agent 需要你的处理。',
        at: Date.now(),
      });
      return;
    }
    if (phase.status === 'done') {
      agent.currentTask = undefined;
      delete agent.pending;
      agent.capabilities = { ...agent.capabilities, cancel: false };
      if (typeof phase.lastOutput === 'string') agent.lastOutput = { text: phase.lastOutput, at: Date.now() };
      this.registry.upsert(agent);
      if (typeof phase.lastOutput === 'string') {
        this._emit({
          type: 'notification',
          id: `mock:${agentId}:completed:${Date.now()}`,
          kind: 'agent_completed',
          level: 'info',
          agentId,
          title: agent.title,
          body: clampText(phase.lastOutput, 180),
          at: Date.now(),
        });
      }
      state.phaseIndex = 0;
      state.paused = false;
      state.timer = this._schedule(() => {
        const current = this._agents.get(agentId);
        if (!current) return;
        current.status = 'running';
        current.updatedAt = Date.now();
        current.lastOutput = { text: '开始新一轮演示任务…', at: Date.now() };
        this.registry.upsert(current);
        this._advance(agentId);
      }, NEXT_CYCLE_MS);
      this._emitAccount(false);
      return;
    }
    agent.currentTask = { id: `turn-${agentId}-${state.phaseIndex}`, title: phase.title, progress: Math.min(0.9, 0.2 + state.phaseIndex * 0.2) };
    this.registry.upsert(agent);
    state.phaseIndex += 1;
    state.timer = this._schedule(() => this._advance(agentId), this.stepMs);
  }

  _pause(agentId) {
    const state = this._states.get(agentId);
    if (!state) return;
    state.paused = true;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
  }

  _resume(agentId) {
    const state = this._states.get(agentId);
    if (!state) return;
    state.paused = false;
    state.phaseIndex = Math.min(state.phaseIndex + 1, state.scenario.phases.length - 1);
    state.timer = this._schedule(() => this._advance(agentId), Math.floor(this.stepMs * 0.6));
  }

  _schedule(callback, delayMs) {
    const timer = setTimeout(() => {
      this._timers.delete(timer);
      callback();
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    this._timers.add(timer);
    return timer;
  }

  _emit(frame) {
    for (const handler of this._handlers) {
      try {
        handler(frame);
      } catch (error) {
        this.log(`[demo] subscriber failed: ${error?.message ?? error}`);
      }
    }
  }

  _emitAccount(force) {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const account = {
      ...MOCK_ACCOUNT_BASE,
      usageToday: {
        inputTokens: this._usageToday.inputTokens,
        outputTokens: this._usageToday.outputTokens,
        cacheReadTokens: this._usageToday.cacheReadTokens,
        sessions: this._agents.size,
        cost: null,
        costAvailable: false,
        approximate: true,
        basis: 'demo: cumulative mock token totals; no pricing model',
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'local',
        utcOffsetMinutes: -new Date().getTimezoneOffset(),
        dayStart: startOfDay.toISOString(),
      },
      updatedAt: Date.now(),
    };
    this._account = account;
    const signature = JSON.stringify({ ...account, updatedAt: 0 });
    if (!force && signature === this._lastAccountSignature) return;
    this._lastAccountSignature = signature;
    this._emit({ type: 'account.updated', account });
  }
}

export { sortAgents };
