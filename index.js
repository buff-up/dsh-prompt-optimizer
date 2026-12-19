// dsh-prompt-optimizer
// 在 agent/pre-step 拦截用户消息：模型看到之前，先把粗糙 prompt 优化成结构化任务。
// 引擎：auto（有外部 Key 走 DeepSeek Flash API，否则走 dsh 当前模型）/ deepseek-api / dsh / local。
// 任何失败都回退本地模板或原文，绝不阻塞用户消息。

import {
  decide, optimizeLocally, buildRewriteMessages, finalizeOptimized,
  messageText, attachmentNames, mentionedPaths, isGenuineUserMessage, replaceMessageText,
} from './lib/optimizer.js';

export const name = 'prompt-optimizer';

const DEFAULTS = {
  enabled: true,
  mode: 'always', // always: 每条合格消息都优化 | prefix: 只有 !! 开头才优化
  prefix: '!!',
  skipPrefix: '!',
  minLength: 12,
  engine: 'auto', // auto | deepseek-api | dsh | local
  baseUrl: 'https://maas-api.antdigital.com/v1',
  model: 'deepseek-v4.1-flash-1214',
  apiKey: '',
  apiKeyEnv: 'PROMPT_OPTIMIZER_API_KEY',
  provider: '', // engine=dsh 时可指定 provider，空 = 用当前会话的
  dshModel: '', // engine=dsh 时可指定模型，空 = 用当前会话的
  language: 'zh',
  detail: 'standard',
  keepOriginal: true,
  maxTokens: 1200,
  timeoutMs: 30000,
};

// Config schema（Schemastery）。依赖缺失时降级为无 schema，apply 里自己填默认值。
let Schema = null;
try {
  Schema = (await import('@deepseek-ai/schemastery')).default;
} catch { /* 本地单测 / 手工拷贝安装时可能没有，降级处理 */ }

export const Config = Schema ? Schema.object({
  enabled: Schema.boolean().default(DEFAULTS.enabled),
  mode: Schema.union(['always', 'prefix']).default(DEFAULTS.mode),
  prefix: Schema.string().default(DEFAULTS.prefix),
  skipPrefix: Schema.string().default(DEFAULTS.skipPrefix),
  minLength: Schema.number().default(DEFAULTS.minLength),
  engine: Schema.union(['auto', 'deepseek-api', 'dsh', 'local']).default(DEFAULTS.engine),
  baseUrl: Schema.string().default(DEFAULTS.baseUrl),
  model: Schema.string().default(DEFAULTS.model),
  apiKey: Schema.string().default(''),
  apiKeyEnv: Schema.string().default(DEFAULTS.apiKeyEnv),
  provider: Schema.string().default(''),
  dshModel: Schema.string().default(''),
  language: Schema.union(['zh', 'en']).default(DEFAULTS.language),
  detail: Schema.union(['concise', 'standard', 'detailed']).default(DEFAULTS.detail),
  keepOriginal: Schema.boolean().default(DEFAULTS.keepOriginal),
  maxTokens: Schema.number().default(DEFAULTS.maxTokens),
  timeoutMs: Schema.number().default(DEFAULTS.timeoutMs),
}) : undefined;

function log(ctx, level, msg) {
  try {
    const logger = ctx.logger;
    if (logger && typeof logger[level] === 'function') logger[level](`[prompt-optimizer] ${msg}`);
    else console.log(`[prompt-optimizer] ${msg}`);
  } catch { /* 日志失败不影响功能 */ }
}

function resolveApiKey(config) {
  if (config.apiKey) return config.apiKey;
  const envName = config.apiKeyEnv || DEFAULTS.apiKeyEnv;
  return (typeof process !== 'undefined' && process.env && process.env[envName]) || '';
}

async function callExternalApi(config, system, user, signal) {
  const apiKey = resolveApiKey(config);
  if (!apiKey) throw new Error(`没有 API Key（环境变量 ${config.apiKeyEnv} 未设置）`);
  const baseUrl = String(config.baseUrl || DEFAULTS.baseUrl).replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs || DEFAULTS.timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: config.model || DEFAULTS.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0.3,
        max_tokens: config.maxTokens || DEFAULTS.maxTokens,
      }),
      signal: controller.signal,
    });
    const text = await resp.text();
    if (!resp.ok) throw new Error(`接口返回 ${resp.status}：${text.slice(0, 160)}`);
    const content = JSON.parse(text)?.choices?.[0]?.message?.content;
    if (!content || !String(content).trim()) throw new Error('接口返回空内容');
    return String(content).trim();
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener?.('abort', onAbort);
  }
}

async function callDshLlm(ctx, config, system, user, payload, signal) {
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm;
  if (!llm || typeof llm.stream !== 'function') throw new Error('dsh llm 服务不可用');
  const selection = payload?.modelSelection || {};
  const provider = config.provider || selection.provider || payload?.agent?.options?.provider;
  const model = config.dshModel || selection.model || payload?.agent?.options?.model;
  if (!provider || !model) throw new Error('拿不到当前会话的 provider/model');
  let out = '';
  // dsh 模型流也必须有超时：provider 连不上时流可能一直不返回，
  // 没有超时就会卡在 pre-step，界面表现为「一直思考」。超时后回退本地模板。
  const timeoutMs = config.timeoutMs || DEFAULTS.timeoutMs;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`dsh 模型优化超时（${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);
  });
  try {
    const stream = llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      temperature: 0.3,
      maxTokens: config.maxTokens || DEFAULTS.maxTokens,
      signal: controller.signal,
    });
    const iterator = stream[Symbol.asyncIterator]();
    for (;;) {
      const { value: chunk, done } = await Promise.race([iterator.next(), timeout]);
      if (done) break;
      if (!chunk) continue;
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text;
      else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && !out) out = chunk.block.text || '';
      else if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
        throw new Error(`dsh 模型调用失败：${chunk.reason?.failure?.message || chunk.reason.kind}`);
      }
    }
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener?.('abort', onAbort);
  }
  if (!out.trim()) throw new Error('dsh 模型返回空内容');
  return out.trim();
}

export async function optimizePrompt(ctx, config, { prompt, attachments = [], payload = null, signal = undefined }) {
  const paths = mentionedPaths(prompt);
  const local = () => optimizeLocally({
    prompt, attachments, paths, language: config.language, detail: config.detail,
  });
  if (config.engine === 'local') return { text: local(), engine: 'local' };

  const { system, user } = buildRewriteMessages({
    prompt, attachments, paths, language: config.language, detail: config.detail,
  });

  const attempts = [];
  if (config.engine === 'deepseek-api') attempts.push('deepseek-api');
  else if (config.engine === 'dsh') attempts.push('dsh');
  else { // auto：有外部 Key 优先用便宜的 Flash，否则用 dsh 当前模型
    if (resolveApiKey(config)) attempts.push('deepseek-api', 'dsh');
    else attempts.push('dsh');
  }

  let lastError = null;
  for (const engine of attempts) {
    try {
      const text = engine === 'deepseek-api'
        ? await callExternalApi(config, system, user, signal)
        : await callDshLlm(ctx, config, system, user, payload, signal);
      return { text, engine };
    } catch (err) {
      lastError = err;
      log(ctx, 'warn', `${engine} 优化失败，尝试回退：${err?.message || err}`);
      if (signal?.aborted) break;
    }
  }
  return { text: local(), engine: 'local', error: lastError };
}

export function apply(ctx, configInput = {}) {
  const config = { ...DEFAULTS, ...(configInput || {}) };
  const state = { enabled: config.enabled !== false, optimizedCount: 0, lastEngine: '', lastAt: '' };
  const seen = new Set(); // 已处理过的消息 id，避免同一消息在后续 step 重复优化

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    try {
      if (!state.enabled) return decision;
      if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision;

      let changed = false;
      const messages = [];
      for (const message of decision.messages) {
        if (!isGenuineUserMessage(message) || (message.id && seen.has(message.id))) {
          messages.push(message);
          continue;
        }
        if (message.id) seen.add(message.id);
        const { action, text } = decide(messageText(message), config);
        if (action === 'skip') { messages.push(message); continue; }
        if (action === 'strip-skip-prefix') {
          messages.push(replaceMessageText(message, text));
          changed = true;
          continue;
        }
        const { text: optimized, engine } = await optimizePrompt(ctx, config, {
          prompt: text,
          attachments: attachmentNames(message),
          payload,
          signal: payload?.signal,
        });
        messages.push(replaceMessageText(message, finalizeOptimized(optimized, text, config.keepOriginal)));
        changed = true;
        state.optimizedCount += 1;
        state.lastEngine = engine;
        state.lastAt = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        log(ctx, 'info', `已优化一条 prompt（引擎：${engine}，累计 ${state.optimizedCount} 条）`);
      }
      return changed ? { ...decision, messages } : decision;
    } catch (err) {
      log(ctx, 'warn', `优化出错，放行原文：${err?.message || err}`);
      return decision;
    }
  });

  const registerCommands = (scoped) => {
    const commands = typeof scoped.get === 'function' ? scoped.get('commands') : scoped.commands;
    if (!commands || typeof commands.register !== 'function') return;
    const defs = [
      {
        name: 'optimize',
        description: '只优化这段 prompt 并显示结果，不发送（正常发送会自动优化）',
        input: { hint: '<要优化的 prompt>', attachments: true },
        handler: async ({ rawInput, signal, attachments }) => {
          const prompt = String(rawInput || '').trim();
          if (!prompt) return { kind: 'error', text: '用法：/optimize <你的需求>' };
          const names = (attachments || []).map((a) => `${a.type}: ${a.name || a.filename || a.id || '附件'}`);
          const { text, engine } = await optimizePrompt(ctx, config, { prompt, attachments: names, signal });
          return { kind: 'success', text: `（引擎：${engine}）\n\n${finalizeOptimized(text, prompt, config.keepOriginal)}` };
        },
      },
      {
        name: 'optimize-on',
        description: '开启 prompt 自动优化',
        handler: async () => { state.enabled = true; return { kind: 'success', text: 'Prompt 自动优化已开启。' }; },
      },
      {
        name: 'optimize-off',
        description: '关闭 prompt 自动优化（本次运行内有效）',
        handler: async () => { state.enabled = false; return { kind: 'success', text: 'Prompt 自动优化已关闭。单条跳过也可以在消息开头加 !' }; },
      },
      {
        name: 'optimize-status',
        description: '查看 prompt 自动优化状态',
        handler: async () => ({
          kind: 'success',
          text: [
            `自动优化：${state.enabled ? '开' : '关'}`,
            `模式：${config.mode === 'prefix' ? `只有 ${config.prefix} 开头才优化` : '每条合格消息都优化'}（${config.skipPrefix} 开头跳过，${config.prefix} 开头强制）`,
            `引擎：${config.engine}${config.engine !== 'local' && config.engine !== 'dsh' ? `，外部模型 ${config.model}` : ''}`,
            `外部 Key：${resolveApiKey(config) ? '已配置' : `未配置（环境变量 ${config.apiKeyEnv}），auto 模式会用 dsh 当前模型`}`,
            state.optimizedCount
              ? `本次运行已优化：${state.optimizedCount} 条（最近一条 ${state.lastAt}，引擎 ${state.lastEngine}）`
              : '本次运行已优化：0 条（发一条 12 字以上的正常消息后，再看这里；短回复和斜杠命令默认不优化）',
            '注：插件不会把 DeepSeek 加进 dsh 的模型列表，模型列表里没有 DeepSeek 不等于插件没装上。',
          ].join('\n'),
        }),
      },
    ];
    for (const def of defs) {
      try { commands.register(def); } catch (err) {
        log(ctx, 'warn', `命令 /${def.name} 注册失败（可能重名）：${err?.message || err}`);
      }
    }
  };

  // commands 是可选服务：有就注册斜杠命令，没有也不影响自动优化。
  try {
    if (typeof ctx.inject === 'function') ctx.inject(['commands'], registerCommands);
    else registerCommands(ctx);
  } catch {
    try { registerCommands(ctx); } catch { /* 忽略 */ }
  }

  log(ctx, 'info', `已加载（模式 ${config.mode}，引擎 ${config.engine}，${state.enabled ? '开启' : '关闭'}）`);
}
