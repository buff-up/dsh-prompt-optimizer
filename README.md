# dsh-prompt-optimizer

![version](https://img.shields.io/badge/version-0.1.2-blue)
![license](https://img.shields.io/badge/license-MIT-green)
![dsh](https://img.shields.io/badge/DeepSeek%20Harness-plugin-orange)

**当前版本：v0.1.2**（2026-12-19，更新记录见 [CHANGELOG.md](CHANGELOG.md)）

DeepSeek Harness（dsh）插件：你附上文件、写完 prompt 点发送后，在模型看到之前，自动把粗糙需求优化成结构化任务 prompt（任务 / 上下文 / 要求 / 输出格式 / 验收标准），附件原样保留，原文附在末尾供核对。

dsh 有官方的 `agent/pre-step` 拦截点，所以这里是**真自动**：不用复制粘贴，发送即优化。

## 功能

- **发送即优化**：挂 `agent/pre-step`，用户消息进入模型前自动改写成结构化任务
- **附件保留**：文件/图片附件原样保留，只改写文本部分；prompt 里提到的文件路径会被识别进上下文
- **原文可核对**：优化版末尾附原始需求，冲突时以原文为准；同一条消息只优化一次
- **智能跳过**：短回复（「好的」「继续」）、斜杠命令、系统注入消息不改；`!` 开头单条跳过，`!!` 开头强制优化
- **三档引擎**：DeepSeek Flash 外部 API（蚂蚁数科 DTMaaS，`deepseek-v4.1-flash-1214`）/ dsh 当前会话模型 / 本地规则模板，`auto` 模式自动选，失败自动回退，绝不阻塞消息
- **斜杠命令**：`/optimize` 只看结果不发送，`/optimize-on`、`/optimize-off`、`/optimize-status` 控制开关与状态
- **可配置**：触发模式、引擎、详细程度、输出语言、是否保留原文等，见下方「配置」
- **纯 JS 无构建**：ESM 直接运行，唯一依赖 `@deepseek-ai/schemastery`（缺失时自动降级）

## 效果示例

你输入：

> 把登录报错修好，顺便加上记住我（附带 login.js）

模型实际收到（节选）：

> # 优化后的任务
> ## 任务
> 修复登录报错，并实现「记住我」功能……
> ## 要求
> - 先读相关文件和附件，定位报错根因再动手；最小改动，保持现有风格……
> - 信息不足时写明假设；完成后说明验证方式……
> ## 验收标准
> - 报错不再复现；「记住我」生效；任务范围外行为不被破坏……
>
> ---
> 原始需求（供核对）：把登录报错修好，顺便加上记住我

## 兼容性

- 已在 **dsh 0.3.0-rc.3**（2026-12-18 最新版）实测：`dsh plugin add` 安装成功、配置挂载正常、`dsh web` 启动无插件报错
- dsh 0.3.0-rc.3 要求 Node `^24.22.3 || >=26.13.1`，安装前先 `node -v` 确认
- dsh 仍是开发者预览版，接口可能变化；装不上或报错欢迎提 issue

## 安装

> ⚠️ **先确认你用的是哪个 profile**：插件只在装它的那个 profile 里生效，profile 之间互不相通。**桌面端用 `desktop` profile，`dsh web` 命令行用 `web` profile。**装错 profile 的表现是：没有 `/optimize` 命令、发送不优化（`/optimize` 会被当普通消息发给模型）。

**桌面端用户**（装到 `desktop` profile）：

```bash
dsh plugin --profile desktop add github:buff-up/dsh-prompt-optimizer
```

**`dsh web` 用户**（装到 `web` profile）：

```bash
dsh plugin --profile web add github:buff-up/dsh-prompt-optimizer
```

或用本地打包文件（把 `desktop`/`web` 换成你的 profile）：

```bash
dsh plugin --profile desktop add ./dsh-prompt-optimizer-0.1.2.tgz
```

装完**完全退出再重开** dsh（桌面端退出重开，或停掉 `dsh web` 重新运行）。验证是否挂上（profile 换成你的）：

```bash
dsh --profile desktop --dump-config | grep -A3 prompt-optimizer
```

重启后在对话里发 `/optimize-status`，能显示状态就是装对了。

装错 profile 不用卸载重装：直接再往正确的 profile 装一份就行，错的那份留着无害。想清掉的话（profile 换成装错的那个）：

```bash
dsh plugin --profile web remove dsh-prompt-optimizer
```

## 用法

正常发消息就行。每条足够长的用户消息都会先优化再交给模型；短回复（「好的」「继续」）、斜杠命令、系统注入消息不会动。

| 你输入 | 效果 |
|---|---|
| `把登录报错修好，顺便加上记住我`（可带附件） | 自动优化后发送 |
| `!原样发这条` | 跳过优化，去掉 `!` 原样发送 |
| `!!修好它` | 强制优化（短消息也优化） |
| `/optimize <需求>` | 只优化并显示结果，不发送 |
| `/optimize-off` / `/optimize-on` | 本次运行内关/开自动优化 |
| `/optimize-status` | 查看当前模式和引擎 |

## 引擎（默认 auto）

每条消息优化 = 多一次模型调用，按下面顺序选：

1. **deepseek-api**：OpenAI 兼容接口，默认蚂蚁数科 DTMaaS + `deepseek-v4.1-flash-1214`（DeepSeek 新的 Flash）。需要 Key，见下。
2. **dsh**：用 dsh 当前会话的模型（你在 dsh 里配的 DeepSeek），不用额外 Key。
3. **local**：本地规则模板，离线免费，质量差一些。

`auto`（默认）：配了外部 Key 就用便宜的 Flash，没配就用 dsh 当前模型；调用失败自动回退本地模板，绝不阻塞你的消息。

### 配外部 Key（可选，想用 Flash 省钱时）

Key 只从环境变量读，不写进任何文件。启动 dsh 前设置：

```bash
# macOS / Linux
PROMPT_OPTIMIZER_API_KEY=你的DTMaaS密钥 dsh web
```

```powershell
# Windows PowerShell
$env:PROMPT_OPTIMIZER_API_KEY="你的DTMaaS密钥"; dsh web
```

不要用曾经发在聊天里的旧 Key，在平台控制台新建一个。

## 配置

在你 profile 的 `cordis.patch.yml`（桌面端一般在 `~/.dsh/profiles/desktop/cordis.patch.yml`，web 在 `~/.dsh/profiles/web/cordis.patch.yml`）里用同一 id 覆盖，只写要改的字段：

```yaml
- id: prompt-optimizer
  config:
    mode: prefix        # always=每条都优化（默认）；prefix=只有 !! 开头才优化
    engine: auto        # auto / deepseek-api / dsh / local
    minLength: 12       # 短于这个长度不优化（!! 强制除外）
    keepOriginal: true  # 优化版末尾附原始需求
    detail: standard    # concise / standard / detailed
    language: zh        # zh / en
    # baseUrl: https://maas-api.antdigital.com/v1
    # model: deepseek-v4.1-flash-1214
    # apiKeyEnv: PROMPT_OPTIMIZER_API_KEY
```

改完重启 dsh 生效（或等热更新）。

## 隐私与费用

- 优化调用会把你的 prompt 和附件文件名发给所选引擎；附件内容本身不额外发送（它本来就在消息里给主模型看）。
- 用外部 API 时 prompt 会离开本机到 DTMaaS；介意就把 `engine` 设为 `dsh` 或 `local`。
- 自动优化每条消息多一次调用。介意余额：`mode: prefix` 改成手动 `!!` 触发，或单条用 `!` 跳过。

## 开发

```bash
npm test        # mock dsh ctx 跑拦截/引擎/回退测试
npm pack        # 打包 .tgz
```

纯 JS ESM，无构建步骤。唯一依赖 `@deepseek-ai/schemastery`（配置校验），缺失时自动降级为内置默认值。
