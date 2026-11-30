# wuxigpt 公司网页版（WorkMate）协议实测报告

- 站点：`https://wuxigpt.wuxiapptec.com/chat`
- 日期：2026-11-26（全部结论为当日实测，非推测）
- 目的：为本机「网页模型 → API」工具（`.runtime/wuxigpt-adapter`，8788）确定上游协议边界，判断各类 AI 编程工具能否接入、还差什么
- 探针脚本与原始帧：`.runtime/protocol-probe/`（`probe-live.mjs`、`analyze-models.mjs`、`probe-chat.mjs`、`probe-long.mjs`、`raw-*.sse`、`model-version.raw.json`）
- 本报告取代 `notes/wuxigpt-protocol.md`（该文为早期结论，仍可作背景）

---

## 0. 结论摘要

1. **网页版不是 OpenAI 兼容协议。** 它是自定义 REST + 自定义 SSE（`StreamV2`）：请求 `multipart/form-data`、`modelId` 在 query、消息为单个 `prompt` 字符串；响应 SSE 里虽然夹带 OpenAI 风格 chunk，但事件层（`chatId/ping/dataItem/close/error`）、错误语义（**HTTP 200 + in-band error**）、用量（只在 `dataItem`）、工具调用（**不存在**）都与 OpenAI 标准不同。**必须经过适配层**，这正是 8788 的定位。
2. **鉴权是 ADFS 联邦登录后的 `access_token` Cookie（HttpOnly）**，无 API Key、无 OAuth2 token 端点；有效期约 24h，过期只能重新浏览器登录。
3. **会话是有状态服务端会话（Subject）**：`POST /api/Subject` 建会话，同一 `subjectId` 续聊即保留上下文与系统提示；适配层目前按 session 复用 subject、只发增量消息，实测有效。
4. **模型身份**：`wuxi-gpt-6.1-sol` 服务侧 `model` 字段返回 `gpt-6.1-sol-AGENT0001198`；模型自报身份不可信（实测自报 “ChatGPT（版本号未知）”）。**身份以 `model` 字段与 `dataItem.gptModel` 为准。**
5. **能力边界**：无原生 function calling；**思考过程（`delta.reasoning_content`）在部分模型上确实流出**——前端 bundle 的 `parseStreamEvent` 明确读取 `reasoning_content`，实测 `ali-deepseek-v4.1-flash`（effort=medium）流出 367 字符、`ali-qwen3.7-plus`（effort=true）流出 580 字符；而 GPT 系（`wuxi-gpt-5.6-terra` effort=medium、`wuxi-gpt-6-astra` effort=high）**不流出**，Web UI 的“正在思考......”只是等待占位文案。`reasoningEffort` 需同时走 **query 参数与表单字段**；无请求级 temperature/stop/max_tokens；system prompt 通过 `Subject.systemRole` **确实生效**（BANANA 实测）；图片走 `imageFile`；联网搜索模型把引用以内联 markdown 链接返回，无结构化 annotations。
6. **长上下文实测通过**：209 KB prompt → `promptTokens=50934`，尾部 needle 精准召回，耗时 6.6s（该模型标称 800k/128k）。
7. **模型目录以 `/api/model-version` 为准**：pc 端 50 条、23 条启用。适配器当前硬编码的 5 个 modelId 中，**2 个与真实目录不符**（`wuxi-deepseek-v4-flash`、`wuxi-gemini-3.1-pro` 不存在），必须改为动态拉取。
8. **对编程工具的兼容现状**：`/v1/chat/completions`（含 ReAct 工具模拟）、`/v1/responses`、`/v1/models` 已实现且当日冒烟通过；**缺 `/v1/messages`（Anthropic）**，因此 Claude Code 这类只认 Anthropic 协议的工具目前接不进；`/v1/models` 也只暴露 5 个且含错误 ID。

---

## 1. 鉴权层（实测）

| 项 | 实测结果 |
| --- | --- |
| 登录入口 | `https://sts.wuxiapptec.com`（ADFS，WS-Federation），回到站点后由 `WsFederationCallback` 种 Cookie |
| 会话凭据 | `access_token` Cookie（HttpOnly），另有无意义的 F5 负载均衡 Cookie `BIGipServerpool_wuxigpt_443` |
| 调用方式 | 请求头 `Cookie: access_token=...; BIGipServerpool_wuxigpt_443=...` 即可，无 CSRF token |
| 有效期 | ≈24h（11-25 取的 token 11-26 仍有效；11-26 05:44 该账号 `modifiedDate` 有刷新记录） |
| 失效表现 | 401 → 需 Playwright 走 ADFS 重新登录（适配器 `cookie-jar.js` 已实现自动重登） |
| 相关端点 | `api/Auth/ADFSLogin`、`api/Auth/ADFSlogout`（前端 bundle 内） |

> 身份提示：当前 `.env` 里 token 对应的账号是 `zheng_jie0702@wuxiapptec.com`（employeeId 327396，显示名 Jason Zheng），`userId=123cc9e1-...`，与适配器 `config.js` 内置 userId 一致。若要让适配器绑定某个人的身份/权限，token 与 userId 必须成对。

## 2. 端点清单（从前端 bundle 穷举，111 个 `/api/*`，摘录与本工具相关者）

| 端点 | 方法/形态 | 用途 | 实测 |
| --- | --- | --- | --- |
| `/api/My/Profile` | GET | 当前账号信息 | 200，JSON |
| `/api/model-version` | GET | **完整模型目录**（含能力字段） | 200，约 104 KB |
| `/api/model-category/by-user` | GET | 用户可见模型分类 | 200，但返回 `[]`（未参与判定） |
| `/api/Subject` | POST(form) / GET | 建会话 / 列会话 | 200；GET 返回全部历史会话（289 KB） |
| `/api/Chat/{subjectId}/StreamV2?modelId=` | POST(multipart) | **对话流（核心）** | 200，SSE |
| `/api/Chat/OptimizePromptV2` | POST | 提示词优化 | 未测 |
| `/api/Chat/file/` | — | 文件上传 | 未测 |
| `/api/My/Storage/Blobs[/…]` | — | 文件/图片存储 | 未测 |
| `/api/System/Feedback`、`/api/System/Permissions` | — | 反馈/权限 | 未测 |
| `/api/Translation/*`、`/api/Report/*`、`/api/OutlookCopilot/*`、`/api/Meeting*` | — | 翻译/报告/Office Copilot 等旁路产品 | 与本工具无关 |

注：`GET /api/Subject/{id}`、`GET /api/Chat/{id}` 均返回 **405**，历史读取走的是列表/其它路由，适配器不依赖它（靠 prompt 回放 + subject 复用）。

## 3. 模型目录（`/api/model-version`，deviceType=pc）

23 个启用模型（完整 50 条见 `.runtime/protocol-probe/model-version.raw.json`）：

| modelId | 显示名 | 多模态 | 搜索 | 思考 | 上下文/输出 | reasoningEffort 取值 |
| --- | --- | --- | --- | --- | --- | --- |
| wuxi-gpt-6.1-sol | GPT6.1 Sol | ✓ | — | — | 800k / 128k | 无 |
| wuxi-gpt-6.1-sol-search | GPT6.1 Sol(联网搜索) | ✓ | ✓ | — | 800k / 128k | 无 |
| wuxi-gpt-6-astra | GPT6 Astra | ✓ | — | — | 800k / 128k | 无 |
| wuxi-gpt-5.6-terra | GPT5.6 | ✓ | — | ✓ | 250k / 128k | none/low/medium/high |
| wuxi-gpt-5.4 / -mini | GPT5.4 / (Mini) | ✓ | — | ✓ | 250k / 128k | 无 |
| wuxi-gpt-5-mini | GPT5(Mini) | ✓ | — | ✓ | 250k / 128k | 无 |
| ali-deepseek-v4-pro / -search | DeepSeek (V4 Pro) | — | 部分 | ✓ | 600k / 393k | minimal/medium |
| ali-deepseek-v4.1-flash | DeepSeek (V4.1 Flash) | ✓ | — | ✓ | 600k / 393k | minimal/medium |
| ali-deepseek-v4-flash-search | DeepSeek (V4 Flash-联网) | — | ✓ | — | 600k / 393k | 无 |
| ali-glm-5.3 | GLM 5.3 | ✓ | — | ✓ | 800k / 65k | 无 |
| ali-kimi-k2.6 / -k3 | Kimi2.6 / Kimi K3 | ✓ | — | 部分 | 200k / 16k | false/true（k2.6） |
| ali-qwen3.7-plus / -search | Qwen3.7 Plus | ✓ | 部分 | ✓ | 800k / 65k | false/true |
| Doubao-Seed-2.1 | Doubao-Seed-2.1 | ✓ | — | ✓ | 200k / 16k | minimal/medium/high |
| gemini-3.1-pro-preview / -search | Gemini-3.1-Pro | ✓ | 部分 | — | 800k / 65k | 无 |
| gemini-3.8-flash / gemini-3-flash-preview | Gemini-3.x-Flash | ✓ | — | ✓ | 800k / 65k | minimal/high |
| gemini-3-pro-image-preview | Gemini-3-Pro-Image | ✓ | — | — | 32k / 32k | 无（图像生成） |
| doubao-seedream-5.0-pro | Doubao Seedream 5.0 Pro | ✓ | — | — | 1M / 1M | 无（图像生成） |

字段语义（实测/取自目录）：
- `permission`：如 `Chat_Gpt5.4Use`，是权限点；无权限模型返回 in-band `Common_Access_Denied / 模型选择异常`（已实测）。
- `reasoningEfforts` + `reasoningEffortParamName` + `defaultReasoningEffort`：思考档位。注意有的模型参数名是 `thinkingLevel `（带尾空格）且取值 `false|true` —— 下游若直传 `reasoning_effort` 需按模型映射。
- `thinkable` 只表示“可思考”，**不代表思考过程会流出**（见 §5）。
- `complianceReview: true` 的模型（如 GPT5.4 Mini 的 OutlookCopilot 条目）可能走合规审查；`isFilteredChat` 字段存在但本次未触发。

**与适配器现状的偏差（必须修）**：
- `MODELS` 硬编码 5 条，其中 `wuxi-deepseek-v4-flash`、`wuxi-gemini-3.1-pro` **在目录中不存在**（真实为 `ali-deepseek-v4.1-flash`、`gemini-3.1-pro-preview`）；
- 目录还有 18 个启用模型未暴露；`/v1/models` 应改为启动时拉 `/api/model-version`（可按 `permission`/`enabled` 过滤）并带短缓存。

## 4. StreamV2 线协议（实测帧）

### 4.1 建会话
```
POST /api/Subject
Content-Type: application/x-www-form-urlencoded
name=<标题>&userId=<uuid>&temperature=0.5&plugins=&systemRole=<系统提示>
→ 200 {"subjectId":"...","temperature":0.5,"systemRole":"...",...}
```
- **必须 form-encoded**（JSON body → 500，早期已证）。
- `systemRole` 落库并在此后每轮生效（实测：`systemRole=你必须只输出单词 BANANA…` + 问 `1+1` → 回 `BANANA`；同一 subject 第二轮仍回 `BANANA`）。
- `temperature` 只能在建会话时设，请求期不可调。

### 4.2 发消息
```
POST /api/Chat/{subjectId}/StreamV2?modelId=wuxi-gpt-6.1-sol
Accept: text/event-stream
multipart/form-data: prompt=<文本>; deviceType=pc; source=self
  （可选）imageFile=<File>; reasoningEffort=<minimal|low|medium|high|false|true>
→ 200 text/event-stream; charset=utf-8（TTFB ≈ 190 ms）
```
- 消息是**单串 prompt**，没有 role 数组；适配器的多轮 = 复用 subject + 只发增量 JSON 文本（`react-loop.js` 的 `buildPrompt`）。
- `source` 影响落库记录（`self`），无鉴权含义；`deviceType=pc` 对应 §3 的 pc 目录。

### 4.3 SSE 帧（原始样例见 `raw-wuxi-gpt-6.1-sol-*.sse`）

```
event: chatId
data: d00e3759-...

event: ping
data: alive

data: {"id":"chatcmpl-...","object":"chat.completion.chunk","created":...,"model":"gpt-6.1-sol-AGENT0001198","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}

data: {...,"choices":[{"index":0,"delta":{"content":"pong"}}]}

data: {...,"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: [DONE]

event: dataItem
data: {"chatId":"...","subjectId":"...","userId":"...","prompt":"...","answer":"pong","gptModel":"wuxi-gpt-6.1-sol","promptTokens":24,"answerTokens":1,"reasoningEffort":null,"isFilteredChat":false,"createdDate":"..."}

event: close
```

事件语义表：

| 事件 | 含义 | 适配要点 |
| --- | --- | --- |
| `chatId` | 本轮落库 ID | 可映射为 completion id |
| `ping`（`data: alive`） | 保活，间隔不固定 | 丢弃；适配器自己发 `: ping` 注释帧 |
| 无 event 名（`message`） | OpenAI 风格 chunk，仅 `delta.content` / 首帧 `role` / 末帧 `finish_reason` | 可直接转发 |
| `dataItem` | 落库回执，**唯一用量来源**（`promptTokens/answerTokens/gptModel/isFilteredChat`） | 用量从这取；`answer` 是全文，可用于校验 |
| `[DONE]` | 内容结束标记 | 转发或消费 |
| `close` | 流关闭 | 结束 |
| `error`（in-band） | 如 `{"ErrorCode":"Common_Access_Denied","Message":"模型选择异常"}`，**HTTP 仍为 200** | **必须在解析层识别**，否则会把错误当正常空回复 |

关键差异：**chunk 里没有 `usage`**（实测 `USAGE null`）、没有 `tool_calls`、没有 `reasoning_content`；`finish_reason` 只出现在最后一帧；`content_filters` 本批未出现（早期笔记提过，应以本批为准：当前不返回）。

## 5. 实测矩阵

| # | 用例 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 鉴权存活 + 账号 | 200，`My/Profile` 返回 Jason Zheng | `probe-live.mjs` |
| 2 | 模型目录 | 50 条 pc 模型，23 启用 | `analyze-models.mjs` |
| 3 | 基线对话 | `pong`，4 帧 + dataItem，4.8 s，`model=gpt-6.1-sol-AGENT0001198` | `raw-wuxi-gpt-6.1-sol-1795677110622.sse` |
| 4 | systemRole | **生效**（BANANA），且同一 subject 第二轮仍在角色内 | 上表 |
| 5 | 多轮续聊（复用 subject） | 保留角色与上下文 | 同上 |
| 6 | 搜索模型 | 153 字回答 + 内联 markdown 来源链接；`model=gpt-6.1-sol-search-AGENT0001198`；8.2 s | `raw-…-search-…sse` |
| 7 | 推理档位 `high`（gpt-6-astra） | 请求接受，41 帧，无 reasoning 字段——**但 astra 目录里 `thinkable=false`，此例不能证明“无思考流出”**（见 #15、#16） | `raw-…-astra-…sse` |
| 15 | `ali-deepseek-v4.1-flash`，effort=medium | **流出 `delta.reasoning_content` 367 字符**（英文草稿），正文 92 字 | `raw-ali-deepseek-v4.1-flash-…sse` |
| 16 | `ali-qwen3.7-plus`，effort=true | **流出 `reasoning_content` 580 字符**，正文 65 字 | `raw-ali-qwen3.7-plus-…sse` |
| 17 | `wuxi-gpt-5.6-terra`，effort=medium（thinkable=true） | 44 帧纯 `content`，**无 reasoning**；说明 GPT 系上游不透出思考 | `raw-wuxi-gpt-5.6-terra-…sse` |
| 18 | `ali-deepseek-v4-pro`，effort=medium | in-band `Service_Busy`（服务正忙，非权限问题）——该模型当时不可用，未测 | `raw-ali-deepseek-v4-pro-…sse` |
| 8 | 非法 modelId | HTTP 200 + `event: error` `Common_Access_Denied / 模型选择异常` + `close` | `raw-wuxi-nonexistent-model-…sse` |
| 9 | 长上下文 209 KB | `promptTokens=50934`，尾部 needle 正确，6.6 s | `probe-long.mjs` |
| 10 | 模型自报身份 | “ChatGPT（版本号未知）”——**不可作为身份依据** | 探针输出 |
| 11 | 适配器 `/v1/chat/completions` 非流式 | `OK`，chat.completion 形状 | 冒烟 |
| 12 | 适配器 tools 模拟 | 返回 `tool_calls:[{get_weather,{"city":"上海"}}]`，`finish_reason:tool_calls` | 冒烟 |
| 13 | 适配器流式 | OpenAI chunk + `: ping` + `[DONE]` | 冒烟 |
| 14 | 适配器 `/v1/messages`（Anthropic） | **404（未实现）** | 冒烟 |

## 6. 面向 AI 编程工具的兼容性评估

上游能提供的：**单串 prompt 进、纯文本流式出、会话有状态、系统提示可设、长上下文**。
上游不提供的：**原生 tools/tool_calls、reasoning 流、usage（流内）、temperature/stop/max_tokens、embeddings、结构化引用**。
所以「工具调用」只能靠适配层 ReAct 提示词模拟（已实现，冒烟 #12 通过），**任何接入方都不能假设 `tool_calls` 是上游原生能力**。

各协议面需求与现状：

| 协议面 | 谁用 | 现状 | 缺什么 |
| --- | --- | --- | --- |
| OpenAI Chat Completions `/v1/chat/completions` | Cline、Roo/Kilo、Continue、Aider、Cherry Studio、OpenWebUI、LangChain/OpenAI SDK | **已实现**（流式/非流式/工具模拟/`reasoning_effort` 透传） | 响应里补 `usage`（用 dataItem 换算，OpenAI 客户端会展示/计费）；`temperature/max_tokens/stop` 接收但需明确忽略或映射到 subject 建会话；多模态 `image_url` 尚未映射到 `imageFile`（未验证） |
| OpenAI Responses `/v1/responses` | Codex CLI、新版 SDK | **已实现**（`responses.js` + conversation 挂钩） | 冒烟未覆盖 Codex 全流程；`reasoning` 字段无来源，只能恒等回显 |
| Anthropic Messages `/v1/messages` | **Claude Code**、Zed（可切 Anthropic）、部分 Claude 生态 | **404，未实现** | 需新增：请求转换（system→`Subject.systemRole`、messages→prompt、tools→ReAct）、SSE 事件（`message_start`/`content_block_start|delta|stop`/`message_delta`/`message_stop`）、`tool_use`/`tool_result` block 映射、`/v1/messages/count_tokens`（可用字符/token 估算）；Claude Code 侧用 `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`（或 API key 头）指向 8788 |
| Embeddings `/v1/embeddings` | 代码检索类工具（部分） | 无上游能力 | 明确 404/501 + 文档说明，避免客户端重试风暴 |
| `/v1/models` | 全部客户端 | 已实现但**硬编码 5 条，2 条错误** | 改为从 `/api/model-version` 动态生成（建议缓存 10 min，遇 401 触发重登） |

**优先级建议（P0 → P2）**
- P0：`/v1/models` 动态化（错误 modelId 会让客户端“选得到、用不了”，且第 8 条错误是 HTTP 200，工具侧会以为正常）；`/v1/messages` + `count_tokens`（解锁 Claude Code 这类主力工具）；响应补 `usage`。
- P1：把 `temperature`/`max_tokens`/`stop`/`reasoning_effort` 的“支持与否”做成显式契约（接住但声明忽略，或按目录映射 effort 值 `minimal/medium/high/none/false/true`），避免静默行为差异；`reasoningEffortParamName` 因模型而异（`reasoning_effort` vs `thinkingLevel `），必须读目录而不是写死。
- P2：多模态 `image_url`→`imageFile`；把 `dataItem.isFilteredChat/gptModel` 回填到响应元数据（审计/溯源）。

## 7. 坑与风险（都是实测或线路已知）

1. **HTTP 200 + in-band error**：模型无权限/不存在时不是 4xx/5xx。适配器若只按 HTTP 状态判断，会把“模型选择异常”当正常空回复。现有 `wuxi-client.js` 已对 `event:error` 抛错，但**任何新增客户端**必须继承这条规则。
2. **无流内 usage**：OpenAI 客户端拿不到 token 统计；`dataItem` 是唯一来源，且它在 `[DONE]` 之后。流式场景下要么延迟计费、要么从 `answer` 长度估算。
3. **思考过程因厂商而异**：`thinkable=true` 只代表可开思考，**是否流出 `reasoning_content` 由上游实现决定**——实测 DeepSeek V4.1 Flash、Qwen3.7 Plus 流出，GPT5.6/6 Astra 不流出。`reasoningEffort` 要**同时放 query 与表单**才稳妥；参数名因模型而异（`reasoning_effort` / `thinkingLevel ` 带尾空格，取值可能是 `false|true`）。Web UI 的“正在思考......”是等待占位，不代表有思考文本。**8788 适配器目前丢弃 `reasoning_content`**（`react-loop.js` 只读 `delta.content`）——要走思考通道，需要在适配器侧透传（尚未做）。
4. **temperature/stop/max_tokens 全不可控**：temperature 在 subject 创建时固定；对要求确定性的编程工具是行为差异来源。
5. **会话有状态 → 并发/隔离**：同 subjectId 并发请求语义未验证（适配器用队列串行化同一 lineage）；不同客户端共用一个 token 会共享“会话/审计身份”，且 `GET /api/Subject` 会把**该账号全部历史会话标题**暴露给任何持有 token 的客户端（289 KB 实测）。多用户部署前必须考虑 token 归属与 subject 命名脱敏（适配器 `subjectTitle()` 已做敏感词规避）。
6. **内容过滤**：`isFilteredChat` 存在，命中的行为（截断/替换/拒答）本批未触发，未验证——临床/代码内容若被过滤，客户端看到的是“正常回答被改写”。
7. **模型名漂移**：目录里同一 `modelId` 可能多条（deviceType 不同、enabled 不同，如 `wuxi-gpt-5-mini` 在 pc 有 ON/off 两条）。按 `modelId` 取目录时必须去重并优先 `deviceType=pc & enabled=true`。
8. **限流/配额**：本报告未做压测，`429` 形状、并发上限、单账号配额均**未验证**——编程工具是高频请求，这是上线前必须补的。
9. **TLS/连接抖动**：实测偶发连接失败（早期笔记记录），探针已加退避重试；适配器应对 5xx/网络错误重试一次。
10. **Cookie 单点**：token 过期后所有请求同时 401；适配器的重登是弹浏览器交互，不适合无人值守。

## 8. 未验证 / 下一步

- `429`/限流形状、并发上限、配额扣减口径；
- 图片以外的附件（`/api/Chat/file/`、Storage Blobs）能否作为代码上下文；
- 内容过滤触发后的实际帧形态；
- `ali-glm-5.3`、`ali-kimi-k3`、`gemini-3.1-pro-preview` 等非 wuxi 模型的 `model` 字段与稳定性（本批只抽测 sol/sol-search/astra）；
- 长上下文边界（>800k 标称时的截断行为）、超长 prompt 的失败形态；
- `/v1/responses` 在 Codex CLI 真实客户端下的端到端（当前只做了协议形状冒烟）。

## 9. 转 API 工具落地（2026-11-26 下午）

选型结论：**采用 LiteLLM Proxy 做协议翻译网关**，前面加一个 ~120 行 Node 薄 shim；网页侧仍由 8788 适配器负责。

依据（同类开源项目的共同经验 + 本后端实测）：
- LiteLLM 官方支持 `/v1/messages`（Anthropic 格式）并翻译到任意 OpenAI 兼容后端，官方有 “Claude Code with non-Anthropic models” 教程；同时支持 `/v1/responses` 与 OpenAI 兼容 provider；供应密钥/健康检查/无数据库。new-api 需要写 Go channel 且带 DB；copilot-api / zai2api / chat2api 是“框架+某家网页适配”，我们的网页适配已在 8788，重复引入没有收益。
- 落地实测发现两处 LiteLLM 与本后端的不兼容，均由 shim/配置修复：
  1. `use_chat_completions_api: true` 让 Anthropic **非流式**回答正文变空（responses→chat→Anthropic 转换丢 `content`，`tool_use` 保留）；去掉该 flag、让 `/v1/responses` 直连 8788 的 responses 端点后恢复。
  2. `/v1/messages/count_tokens` 被转发到上游 `/v1/responses/input_tokens`（8788 无此路由 → 404）；shim 本地按字符估算应答。

架构：
```
AI 编辑器 → gateway.mjs :4000（count_tokens + 透传）
          → LiteLLM :4100（Anthropic⇄OpenAI、Responses）
          → wuxigpt-adapter :8788（网页契约、ReAct 工具模拟）
          → wuxigpt.wuxiapptec.com
```

验收证据（当日）：
- `node verify.mjs` **10/10 通过**：模型目录（28 项）、chat 非流式/流式、chat+tools、anthropic 非流式/流式/tools、count_tokens、responses、双会话并发隔离。
- 真实 **Claude Code CLI v2.1.319** 经网关返回 `pong`；使用别名 `claude-sonnet-5-5` 时无“未知模型”告警。
- 模型目录由 `/api/model-version` 动态生成（23 个 pc 启用模型 + 5 个别名），不再有 `wuxi-deepseek-v4-flash` 这类无效 ID。

未覆盖：Codex CLI 未安装（`/v1/responses` 只用协议形状验证）；Cline/Continue 等客户端未逐一实测（协议面已覆盖）。代码与使用说明：`.runtime/ai-gateway/`（`README.md`、`bootstrap.mjs`、`gen-config.mjs`、`gateway.mjs`、`verify.mjs`、`test-claude-code.sh`）。

一键启动：双击 `.runtime/ai-gateway/start-gateway.bat` → 校验令牌（失效则用 Edge 弹公司 SSO 登录页，成功后把令牌写回适配器 `.env`）→ 按需拉起 8788 → 生成配置 → 起网关 → 浏览器打开 `http://127.0.0.1:4000/setup`，页面直接给出 **OpenAI Base URL `/v1`、Anthropic Base URL、固定 Key、全部可用模型 ID（可复制）**。控制台同步打印同一份信息。LiteLLM 首次启动会尝试拉远程 model cost map（外网被墙，约 90 秒）——已用 `LITELLM_LOCAL_MODEL_COST_MAP=True` 跳过。

## 10. 复现方式

```bash
# 目录/账号/模型目录
node --use-system-ca analyze-models.mjs ../wuxigpt-adapter
# 单轮/系统提示/推理档位/错误
node --use-system-ca probe-chat.mjs ../wuxigpt-adapter wuxi-gpt-6.1-sol "只回答一个词：pong"
node --use-system-ca probe-chat.mjs ../wuxigpt-adapter wuxi-gpt-6.1-sol "1+1等于几？" "" "你必须只输出单词 BANANA…"
# 长上下文
node --use-system-ca probe-long.mjs ../wuxigpt-adapter wuxi-gpt-6.1-sol 150000
# 适配器冒烟
curl -s http://127.0.0.1:8788/v1/chat/completions -H "Authorization: Bearer <ADAPTER_API_KEY>" ...
```

依赖：`.runtime/wuxigpt-adapter/.env` 中 `WUXI_ACCESS_TOKEN`（24h 有效）；过期时用适配器 `cookie-jar.js` 的浏览器重登。