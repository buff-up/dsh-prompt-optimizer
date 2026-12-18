// 纯逻辑：判断要不要优化、本地模板优化、拼给模型的改写指令。
// 不依赖 dsh，可单独测试。

export const MARKER = '<!--dsh-prompt-optimizer-->';

const ACKS = new Set([
'好', '好的', '可以', '行', '嗯', '继续', '谢谢', '谢了', 'ok', 'okay', 'yes', 'no',
'是的', '不是', '对', '不对', '就这样', '先这样', '停', '停止', '取消',
]);

export function messageText(message) {
const blocks = Array.isArray(message?.content)? message.content: [];
return blocks
.filter((b) => b && b.type === 'text' && typeof b.text === 'string')
.map((b) => b.text)
.join('\n')
.trim();
}

export function attachmentNames(message) {
const blocks = Array.isArray(message?.content)? message.content: [];
const names = [];
for (const b of blocks) {
if (!b || (b.type!== 'file' && b.type!== 'image')) continue;
const name = b.name || b.filename || b.fileName || b.path || b.title || b.attachment?.name || b.id;
names.push(name? `${b.type}: ${name}`: `${b.type} 附件`);
}
return names;
}

export function mentionedPaths(text) {
const found = new Set();
const re = /(?:^|[\s"'`(（【])((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,10}|[\w.-]+\.(?:js|ts|tsx|jsx|py|java|go|rs|c|cpp|h|cs|rb|php|swift|kt|html|css|json|md|yml|yaml|toml|sh|sql|vue|dart|lua))\b/g;
let m;
while ((m = re.exec(text))!== null && found.size < 10) found.add(m[1]);
return [...found];
}

export function isGenuineUserMessage(message) {
if (!message || message.role!== 'user') return false;
const kind = message.source?.kind;
return kind === undefined || kind === 'user';
}

/**
* 返回 { action: 'optimize'|'skip'|'strip-skip-prefix', text, force}
* text 是去掉触发/跳过前缀后的正文。
*/
export function decide(text, config) {
const raw = String(text || '').trim();
if (!raw) return { action: 'skip', text: raw};
if (raw.includes(MARKER) || raw.startsWith('# 优化后的任务')) return { action: 'skip', text: raw};
if (raw.startsWith('/')) return { action: 'skip', text: raw};

const skipPrefix = config.skipPrefix?? '!';
const forcePrefix = config.prefix?? '!!';

//!! 强制优化（先判它，因为它也以! 开头）
if (forcePrefix && raw.startsWith(forcePrefix)) {
const body = raw.slice(forcePrefix.length).trim();
return body? { action: 'optimize', text: body, force: true}: { action: 'skip', text: raw};
}
//! 跳过优化，但把! 去掉再发给模型
if (skipPrefix && raw.startsWith(skipPrefix) &&!raw.startsWith('!=')) {
const body = raw.slice(skipPrefix.length).trim();
return body? { action: 'strip-skip-prefix', text: body}: { action: 'skip', text: raw};
}

if (config.mode === 'prefix') return { action: 'skip', text: raw};
if (ACKS.has(raw.toLowerCase())) return { action: 'skip', text: raw};
if (raw.length < (config.minLength?? 12)) return { action: 'skip', text: raw};
return { action: 'optimize', text: raw, force: false};
}

export function optimizeLocally({ prompt, attachments = [], paths = [], language = 'zh', detail = 'standard'}) {
const task = String(prompt || '').trim();
if (!task) throw new Error('prompt 为空');
const en = language === 'en';
const lines = [];
if (en) {
lines.push('# Optimized task', '', '## Task', task, '');
if (attachments.length || paths.length) {
lines.push('## Context');
attachments.forEach((a) => lines.push(`- Attached: ${a}`));
paths.forEach((p) => lines.push(`- Mentioned file: \`${p}\``));
lines.push('');
}
lines.push('## Requirements',
'- Read the relevant files and attachments before changing anything.',
'- Make the smallest change that fully solves the task; keep existing style and structure.',
'- State your assumptions instead of silently guessing; only ask when truly blocked.',
'- Verify the result (tests, run, or manual check) and report how.', '',
'## Output', '1. What you understood and your plan', '2. Files changed and why', '3. Verification result', '',
'## Acceptance criteria', '- The task is fully done.', '- Nothing outside the task scope is broken.');
return lines.join('\n');
}
lines.push('# 优化后的任务', '', '## 任务', task, '');
if (attachments.length || paths.length) {
lines.push('## 上下文');
attachments.forEach((a) => lines.push(`- 已附带：${a}`));
paths.forEach((p) => lines.push(`- 提到的文件：\`${p}\``));
lines.push('');
}
lines.push('## 要求',
'- 先读相关文件和附件，理解现有实现再动手。',
'- 做能完整解决问题的最小改动，保持现有代码风格和目录结构，不要顺手重构无关部分。',
'- 信息不足时写明你的假设再继续，只有真正阻塞时才停下来问我。');
if (detail === 'detailed') lines.push('- 动手前先列出打算改的文件和理由；每完成一步说明进度。');
if (detail === 'concise') lines.push('- 回答尽量简洁，只说结论、改动和验证结果。');
lines.push('- 完成后验证结果（测试、运行或手动检查），并说明验证方式。', '',
'## 输出格式', '1. 你的理解和计划', '2. 实际修改的文件和每处改动的原因', '3. 验证方式和结果', '',
'## 验收标准', '- 上面的任务完整做完，不是只做一部分。', '- 任务范围外的现有行为不被破坏。');
return lines.join('\n');
}

export function buildRewriteMessages({ prompt, attachments = [], paths = [], language = 'zh', detail = 'standard'}) {
const langName = language === 'en'? 'English': '中文';
const detailName = { concise: '简洁', standard: '标准', detailed: '详细'}[detail] || '标准';
const system = [
'你是一个 prompt 优化器，专门把用户粗糙的一句话需求，改写成给 AI 编程 Agent（DeepSeek Harness）执行的结构化任务 prompt。',
'铁律：',
'1. 只输出优化后的 prompt 本身，不要执行任务，不要解释你改了什么，不要加开场白或结尾。',
'2. 保留用户原意，不编造用户没提的功能、文件、参数或业务规则；缺失但关键的信息写成「待确认」，或要求 Agent 写明假设。',
`3. 用${langName}输出，详细程度：${detailName}。第一行固定为「# 优化后的任务」。`,
'4. 结构固定为：## 任务 / ## 上下文（有附件或文件时才写）/ ## 要求 / ## 输出格式 / ## 验收标准。',
'5. 要求里必须包含：先读相关文件和附件再动手、最小改动、保持现有风格、信息不足时写明假设、完成后说明验证方式。纯问答/解释类需求则要求只回答不改文件。',
'6. 用户的追问、纠正、补充类消息也要保留其语境指向（比如「刚才那个」不要改写成一个新任务）。',
].join('\n');
const parts = [`\n${String(prompt || '').trim()}`];
if (attachments.length) parts.push(`\n${attachments.map((a) => `- ${a}`).join('\n')}\n（附件内容 Agent 能直接看到，你不要编造附件内容。）`);
if (paths.length) parts.push(`\n${paths.map((p) => `- ${p}`).join('\n')}`);
return { system, user: parts.join('\n\n')};
}

export function finalizeOptimized(optimized, original, keepOriginal = true) {
let text = String(optimized || '').trim();
if (!text.startsWith('# 优化后的任务') &&!text.startsWith('# Optimized task')) {
text = `# 优化后的任务\n\n${text}`;
}
if (keepOriginal && original &&!text.includes(original.trim())) {
text += `\n\n---\n原始需求（供核对；如与上面冲突，以原始需求为准）：\n${original.trim()}`;
}
return `${text}\n${MARKER}`;
}

/** 用新文本替换消息里的 text 块，附件等非文本块原样保留，id/source 不变。 */
export function replaceMessageText(message, newText) {
const blocks = Array.isArray(message.content)? message.content: [];
const out = [];
let placed = false;
for (const b of blocks) {
if (b && b.type === 'text') {
if (!placed) { out.push({...b, text: newText}); placed = true;}
// 其余 text 块已合并进新文本，丢弃
} else {
out.push(b);
}
}
if (!placed) out.unshift({ type: 'text', text: newText});
return {...message, content: out};
}
