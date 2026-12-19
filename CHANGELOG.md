# 更新记录

## v0.1.1 — 2026-12-19

- `/optimize-status` 新增本次运行已优化条数、最近一条的时间和引擎，一眼确认插件真的在工作
- 状态里明说：插件不会把 DeepSeek 加进 dsh 模型列表，没有 DeepSeek 不等于没装上

## v0.1.0 — 2026-12-18

首个版本。

- 挂 `agent/pre-step` 拦截点：发送文件和 prompt 后，模型看到之前自动优化成结构化任务 prompt（任务 / 上下文 / 要求 / 输出格式 / 验收标准）
- 附件（文件/图片）原样保留，只改写文本；prompt 里提到的文件路径自动进上下文
- 优化版末尾附原始需求供核对；同一条消息只优化一次
- 智能跳过：短回复、斜杠命令、系统注入消息不改；`!` 开头单条跳过，`!!` 开头强制优化
- 三档引擎：DeepSeek Flash 外部 API（蚂蚁数科 DTMaaS，`deepseek-v4.1-flash-1214`，Key 从环境变量 `PROMPT_OPTIMIZER_API_KEY` 读）/ dsh 当前会话模型 / 本地规则模板；`auto` 自动选，失败自动回退，不阻塞消息
- 斜杠命令：`/optimize`、`/optimize-on`、`/optimize-off`、`/optimize-status`
- 配置项：触发模式（always/prefix）、引擎、最小长度、详细程度、输出语言、是否保留原文、超时等
- 已在 dsh 0.3.0-rc.3 实测安装与挂载；mock 环境测试覆盖拦截、附件保留、注入消息不动、外部 API 与失败回退
