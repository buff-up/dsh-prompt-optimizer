import assert from 'node:assert';
import { decide, optimizeLocally, finalizeOptimized, replaceMessageText, mentionedPaths } from '../lib/optimizer.js';
import { apply } from '../index.js';

const cfg = { mode: 'always', prefix: '!!', skipPrefix: '!', minLength: 12 };
assert.equal(decide('把这个登录页的报错修好顺便加记住我', cfg).action, 'optimize');
assert.equal(decide('!把这个登录页的报错修好', cfg).action, 'strip-skip-prefix');
assert.equal(decide('!!修好它', cfg).action, 'optimize');
assert.equal(decide('好的', cfg).action, 'skip');
assert.equal(decide('/goal 做点什么', cfg).action, 'skip');
assert.equal(decide('把这个登录页的报错修好顺便加记住我', { ...cfg, mode: 'prefix' }).action, 'skip');
assert.deepEqual(mentionedPaths('改 src/login.js 和 README.md'), ['src/login.js', 'README.md']);

const local = optimizeLocally({ prompt: '修登录', attachments: ['file: a.png'], paths: ['src/login.js'] });
assert(local.includes('# 优化后的任务') && local.includes('src/login.js'));
const final = finalizeOptimized(local, '修登录', true);
assert(final.includes('dsh-prompt-optimizer'));
assert(finalizeOptimized('# 优化后的任务\n\n改写版', '原始说法在这里', true).includes('原始需求'));
assert.equal(decide(final, cfg).action, 'skip');

const msg = { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '原' }, { type: 'file', name: 'a.txt' }] };
const replaced = replaceMessageText(msg, '新');
assert.equal(replaced.id, 'm1');
assert.equal(replaced.content[0].text, '新');
assert.equal(replaced.content[1].type, 'file');

// --- mock dsh ctx：验证 pre-step 拦截 + dsh llm 引擎 + 命令注册 ---
function mockCtx(llmStream) {
  const handlers = {};
  const commands = [];
  const ctx = {
    logger: { info() {}, warn() {} },
    on(event, fn) { handlers[event] = fn; },
    get(name) {
      if (name === 'llm') return { stream: llmStream };
      if (name === 'commands') return { register: (d) => commands.push(d) };
      return undefined;
    },
    inject(deps, cb) { cb(ctx); },
  };
  return { ctx, handlers, commands };
}

async function* fakeStream(opts) {
  assert.equal(opts.provider, 'deepseek');
  assert.equal(opts.model, 'deepseek-flash');
  yield { type: 'text-delta', index: 0, text: '# 优化后的任务\n\n## 任务\n修好登录报错并加记住我。' };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

{
  const { ctx, handlers, commands } = mockCtx(fakeStream);
  apply(ctx, { engine: 'dsh' });
  assert.deepEqual(commands.map((c) => c.name), ['optimize', 'optimize-on', 'optimize-off', 'optimize-status']);

  const userMsg = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '把登录报错修好，顺便加上记住我' }, { type: 'file', name: 'login.js' }] };
  const injected = { id: 's1', role: 'user', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '系统注入，不要动这条很长很长的上下文消息内容' }] };
  const payload = { messages: [userMsg, injected], turn: 1, step: 1, modelSelection: { provider: 'deepseek', model: 'deepseek-flash' } };
  const decision = await handlers['agent/pre-step'](payload, async () => ({ kind: 'enter', messages: payload.messages }));
  assert.equal(decision.kind, 'enter');
  assert(decision.messages[0].content[0].text.includes('# 优化后的任务'));
  assert(decision.messages[0].content[0].text.includes('原始需求'));
  assert.equal(decision.messages[0].content[1].type, 'file'); // 附件保留
  assert.equal(decision.messages[1].content[0].text, injected.content[0].text); // 注入消息不动

  // 同一消息 id 再次出现（后续 step）不重复优化
  const again = await handlers['agent/pre-step'](payload, async () => ({ kind: 'enter', messages: payload.messages }));
  assert.equal(again.messages[0].content[0].text, userMsg.content[0].text);

  // ! 跳过并去掉前缀
  const skipMsg = { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '!原样发这条，不要优化它' }] };
  const skipDecision = await handlers['agent/pre-step']({ messages: [skipMsg] }, async () => ({ kind: 'enter', messages: [skipMsg] }));
  assert.equal(skipDecision.messages[0].content[0].text, '原样发这条，不要优化它');

  // /optimize-off 后不再优化
  await commands.find((c) => c.name === 'optimize-off').handler({});
  const offMsg = { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '这条足够长但已经关闭了自动优化功能' }] };
  const offDecision = await handlers['agent/pre-step']({ messages: [offMsg] }, async () => ({ kind: 'enter', messages: [offMsg] }));
  assert.equal(offDecision.messages[0].content[0].text, offMsg.content[0].text);
}

// --- 外部 DeepSeek API 引擎（mock fetch） ---
{
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    assert(String(url).endsWith('/chat/completions'));
    const body = JSON.parse(opts.body);
    assert.equal(body.model, 'deepseek-v4.1-flash-1214');
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: '# 优化后的任务\n\n## 任务\n外部引擎结果' } }] }) };
  };
  try {
    const { ctx, handlers } = mockCtx(async function* () { throw new Error('不该走到 dsh 引擎'); });
    apply(ctx, { engine: 'deepseek-api', apiKey: 'test-key' });
    const m = { id: 'x1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我把这个功能做出来，要快' }] };
    const d = await handlers['agent/pre-step']({ messages: [m] }, async () => ({ kind: 'enter', messages: [m] }));
    assert(d.messages[0].content[0].text.includes('外部引擎结果'));
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// --- 引擎全挂时回退本地模板，不阻塞 ---
{
  const { ctx, handlers } = mockCtx(async function* () { throw new Error('llm down'); });
  apply(ctx, { engine: 'dsh' });
  const m = { id: 'y1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我把这个功能做出来，要快一点' }] };
  const d = await handlers['agent/pre-step']({ messages: [m], modelSelection: { provider: 'deepseek', model: 'deepseek-flash' } },
    async () => ({ kind: 'enter', messages: [m] }));
  assert(d.messages[0].content[0].text.includes('# 优化后的任务'));
}

// --- dsh 模型流挂起时超时回退，不卡住发送（一直思考的修复） ---
{
  const hanging = async function* () { await new Promise(() => {}); };
  const { ctx, handlers } = mockCtx(hanging);
  apply(ctx, { engine: 'dsh', timeoutMs: 100 });
  const m = { id: 'z1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我把这个功能做出来，要快一点' }] };
  const started = Date.now();
  const d = await handlers['agent/pre-step']({ messages: [m], modelSelection: { provider: 'deepseek', model: 'deepseek-flash' } },
    async () => ({ kind: 'enter', messages: [m] }));
  assert(Date.now() - started < 3000, '超时回退不应卡住');
  assert(d.messages[0].content[0].text.includes('# 优化后的任务'));
}

console.log('all tests passed');
