/**
 * Token pricing for the unified Usage model.
 *
 * DeepSeek prices are CNY / 1M tokens (official, with peak/idle tiers).
 * Claude and Codex prices are USD / 1M tokens; they are estimates because the
 * local session logs do not contain a billed amount. Unknown models are left
 * unpriced instead of borrowing another model's price.
 */

export const DEEPSEEK_PRICING = {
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

export const DEEPSEEK_MODEL_ALIASES = {
  'deepseek-flash': 'deepseek-flash',
  'deepseek-v4-flash': 'deepseek-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-flash',
  'deepseek-v4-pro': 'deepseek-v4-pro',
  'deepseek-pro': 'deepseek-v4-pro',
};

export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-flash';

export function normalizeDeepseekModel(model) {
  const key = String(model ?? '').trim().toLowerCase();
  return DEEPSEEK_MODEL_ALIASES[key] ?? (DEEPSEEK_PRICING[key] ? key : DEFAULT_DEEPSEEK_MODEL);
}

/** Beijing-time official DeepSeek pricing tier. */
export function deepseekTier(now = Date.now()) {
  const beijing = new Date(now + 8 * 3_600_000);
  const day = beijing.getUTCDay();
  const hour = beijing.getUTCHours() + beijing.getUTCMinutes() / 60;
  const weekday = day >= 1 && day <= 5;
  return weekday && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)) ? 'peak' : 'idle';
}

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
}

function round(value, digits = 4) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * DeepSeek-priced usage (CNY). Used by DSH and by Claude/Codex sessions routed
 * to a DeepSeek model through a proxy.
 * @returns {{cost:number|null,currency:string,note:string,model:string,contextWindow:number|null}}
 */
export function priceDeepseekUsage(usage, model) {
  const normalized = normalizeDeepseekModel(model);
  const pricing = DEEPSEEK_PRICING[normalized];
  const tier = deepseekTier();
  const hit = count(usage?.cacheReadTokens);
  const miss = count(usage?.inputTokens);
  const output = count(usage?.outputTokens);
  const cost =
    (hit / 1_000_000) * pricing.hit[tier] +
    (miss / 1_000_000) * pricing.miss[tier] +
    (output / 1_000_000) * pricing.output[tier];
  return {
    cost: round(cost),
    currency: 'CNY',
    note:
      `按 DeepSeek 官方 token 价估算（${tier === 'peak' ? '高峰' : '空闲'}时段；` +
      `${normalized}；会话累计口径）`,
    model: normalized,
    contextWindow: 128_000,
  };
}

const CLAUDE_PLANS = [
  {
    // claude-opus-4-1 / claude-opus-4-5 / any future opus-4.x
    match: /claude.*opus-4|opus-4/i,
    label: 'Claude Opus 4.x',
    input: 15,
    cacheWrite: 18.75,
    cacheRead: 1.5,
    output: 75,
    contextWindow: 200_000,
  },
  {
    match: /claude.*sonnet-4|sonnet-4/i,
    label: 'Claude Sonnet 4.x',
    input: 3,
    cacheWrite: 3.75,
    cacheRead: 0.3,
    output: 15,
    contextWindow: 200_000,
  },
  {
    match: /claude.*3[-.]7[-.]sonnet|3-7-sonnet/i,
    label: 'Claude 3.7 Sonnet',
    input: 3,
    cacheWrite: 3.75,
    cacheRead: 0.3,
    output: 15,
    contextWindow: 200_000,
  },
  {
    match: /claude.*haiku-4|haiku-4/i,
    label: 'Claude Haiku 4.x',
    input: 1,
    cacheWrite: 1.25,
    cacheRead: 0.1,
    output: 5,
    contextWindow: 200_000,
  },
  {
    match: /claude.*3[-.]5[-.]haiku|3-5-haiku/i,
    label: 'Claude 3.5 Haiku',
    input: 0.8,
    cacheWrite: 1,
    cacheRead: 0.08,
    output: 4,
    contextWindow: 200_000,
  },
];

/**
 * Claude Code usage priced in USD; unknown models are unpriced.
 * @returns {{cost:number|null,currency:string,note:string,model:string,contextWindow:number|null}}
 */
export function priceClaudeUsage(usage, model) {
  const name = String(model ?? '').trim();
  const normalized = name.toLowerCase();
  if (DEEPSEEK_MODEL_ALIASES[normalized] || DEEPSEEK_PRICING[normalized]) {
    return priceDeepseekUsage(usage, normalized);
  }
  const plan = CLAUDE_PLANS.find((entry) => entry.match.test(normalized));
  if (!plan) {
    return {
      cost: null,
      currency: 'USD',
      note: `模型 ${name || '未知'} 不在 Claude 价格表中；仅显示 token`,
      model: name,
      contextWindow: null,
    };
  }
  const input = count(usage?.inputTokens);
  const cacheWrite = count(usage?.cacheWriteTokens);
  const cacheRead = count(usage?.cacheReadTokens);
  const output = count(usage?.outputTokens);
  const cost =
    (input / 1_000_000) * plan.input +
    (cacheWrite / 1_000_000) * plan.cacheWrite +
    (cacheRead / 1_000_000) * plan.cacheRead +
    (output / 1_000_000) * plan.output;
  return {
    cost: round(cost),
    currency: 'USD',
    note:
      `按 ${plan.label} 公开价估算（USD；缓存写 1.25×输入、缓存读 0.1×输入；` +
      '不含批处理/长上下文附加费）',
    model: name,
    contextWindow: plan.contextWindow,
  };
}

const CODEX_PLANS = [
  {
    match: /gpt-5(?:[.-]|$).*codex|codex.*gpt-5/i,
    label: 'GPT-5 Codex',
    input: 1.25,
    cachedInput: 0.125,
    output: 10,
    contextWindow: 400_000,
  },
  {
    match: /gpt-5\.1|gpt-5(?:[.-]|$)/i,
    label: 'GPT-5',
    input: 1.25,
    cachedInput: 0.125,
    output: 10,
    contextWindow: 400_000,
  },
  {
    match: /gpt-5-mini/i,
    label: 'GPT-5 mini',
    input: 0.25,
    cachedInput: 0.025,
    output: 2,
    contextWindow: 400_000,
  },
  {
    match: /gpt-5-nano/i,
    label: 'GPT-5 nano',
    input: 0.05,
    cachedInput: 0.005,
    output: 0.4,
    contextWindow: 400_000,
  },
  {
    match: /o3(?:[.-]|$)/i,
    label: 'o3',
    input: 2,
    cachedInput: 0.5,
    output: 8,
    contextWindow: 200_000,
  },
  {
    match: /o4-mini/i,
    label: 'o4-mini',
    input: 1.1,
    cachedInput: 0.275,
    output: 4.4,
    contextWindow: 200_000,
  },
];

/**
 * Codex rollout usage priced in USD; unknown models are unpriced.
 * @returns {{cost:number|null,currency:string,note:string,model:string,contextWindow:number|null}}
 */
export function priceCodexUsage(usage, model) {
  const name = String(model ?? '').trim();
  const normalized = name.toLowerCase();
  if (DEEPSEEK_MODEL_ALIASES[normalized] || DEEPSEEK_PRICING[normalized]) {
    return priceDeepseekUsage(usage, normalized);
  }
  const plan = CODEX_PLANS.find((entry) => entry.match.test(normalized));
  if (!plan) {
    return {
      cost: null,
      currency: 'USD',
      note: `模型 ${name || '未知'} 不在 Codex 价格表中；仅显示 token`,
      model: name,
      contextWindow: null,
    };
  }
  const input = count(usage?.inputTokens);
  const cacheRead = count(usage?.cacheReadTokens);
  const output = count(usage?.outputTokens);
  const cost =
    (input / 1_000_000) * plan.input +
    (cacheRead / 1_000_000) * plan.cachedInput +
    (output / 1_000_000) * plan.output;
  return {
    cost: round(cost),
    currency: 'USD',
    note:
      `按 ${plan.label} 公开价估算（USD；缓存输入按 cached-input 价；` +
      '不含批处理/长上下文附加项）',
    model: name,
    contextWindow: plan.contextWindow,
  };
}

/**
 * Merge price/context/model metadata into a Usage object.
 * @param {object} usage
 * @param {{cost:number|null,currency:string,note:string,model:string,contextWindow:number|null}} quote
 * @param {{contextUsed?:number,lastUsage?:object}} [extra]
 */
export function applyQuote(usage, quote, extra = {}) {
  const result = { ...usage, model: quote.model || usage.model };
  if (quote.currency) result.costCurrency = quote.currency;
  if (quote.note) result.costNote = quote.note;
  if (quote.cost != null && quote.cost > 0) result.cost = quote.cost;
  if (quote.contextWindow) result.contextWindow = quote.contextWindow;
  const contextUsed = Number(extra.contextUsed);
  if (Number.isFinite(contextUsed) && contextUsed > 0) result.contextUsed = Math.trunc(contextUsed);
  const last = extra.lastUsage;
  if (last) {
    result.lastInputTokens = count(last.inputTokens);
    result.lastOutputTokens = count(last.outputTokens);
    result.lastCacheReadTokens = count(last.cacheReadTokens);
    result.lastCacheWriteTokens = count(last.cacheWriteTokens);
  }
  return result;
}
