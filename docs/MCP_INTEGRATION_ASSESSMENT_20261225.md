# ec-harness 引入 MCP 的可行性、价值与代价评估

- 评估对象：`emerald-clinical-data-guard`（DSH/Cordis 插件 + 常驻 Python worker + 一次性沙箱子进程）
- 评估方式：只读定点阅读（工具注册、宿主服务、出域闸门、进程生命周期、配置、契约测试），未改代码、未提交
- 分支：`trae/agent-d6c04d50c597d855`（工作区当前分支；请求中提到的 `feat/arch-remediation-20261217` 在本仓库不可见，见 §7）
- 日期：2026-12-25

---

## 0. 结论摘要

| 形态 | 结论 | 一句话理由 |
|---|---|---|
| **A. 宿主层做 MCP client** | **建议走（唯一推荐）** | MCP 死在 Node 进程内，不动 worker 协议；代价是必须在宿主重建一个"工具参数出域闸门"——而这个闸门 2026-08-25 被有意删掉了 |
| **B. worker 工具层接 MCP server** | **有条件，非首选** | 双闸门都在受信侧是优点；但让 `security/**` 首次获得网络能力，把"构造性零出域"降级为"启发式 DLP"，安全模型性质变了 |
| **C. 沙箱内受限连接** | **不该走** | AST 白名单只看名字不看值，无法阻止把行级数据喂给注入的网络客户端；且一次性子进程协议会被推翻 |

三条必须先讲的判断：

1. **MCP 不会自动继承现有 DLP。** 现在唯一的出域强制点在 [`llm/stream`](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L571-L606)；工具参数方向今天**没有任何闸门**（`tools/pre-execute` 已按 [DATA_EGRESS_SWITCH_REFACTOR_PLAN_20260825.md §4.2](file:///workspace/ec-harness-kaoou4u8/docs/DATA_EGRESS_SWITCH_REFACTOR_PLAN_20260825.md#L85-L87) 删除，理由是"避免形成虚假安全边界"）。MCP 的 `tools/call` 参数直接流向外部进程/网络，除非我们新建闸门。
2. **回程也不自动被净化。** [`safeToolResult`](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/tool-result-guard.js#L361-L485) 的判定轴是"工具名 + 参数里的路径"，MCP 工具名不命中任何集合、参数无路径 → 落到第 11 条"其他原样放行"（[L483-L484](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/tool-result-guard.js#L483-L484)）。此时只剩下一道 DLP，且它命中时是"整轮阻断"而不是"投影"。
3. **宿主侧 MCP 能力已经躺在依赖树里，但被刻意关掉。** `@deepseek-ai/dsh-mcp-client@0.1.0-rc.6` 是 `@deepseek-ai/dsh` 的直接依赖（[runtime/package-lock.json](file:///workspace/ec-harness-kaoou4u8/runtime/package-lock.json#L2423-L2440)，内含官方 `@modelcontextprotocol/sdk ^1.12.0`）；而临床 profile 显式不依赖它（[tests/test_project_contract.py L69](file:///workspace/ec-harness-kaoou4u8/tests/test_project_contract.py#L69)），profile patch 为空 `[]`，且契约测试禁止出现 `browser-observer-mcp`/端口 3099（[L18-L19、L80-L83](file:///workspace/ec-harness-kaoou4u8/tests/test_project_contract.py#L18-L19)）。**换句话说：不是"能不能接"，而是"曾经接过、被拿掉了"。** 任何重新开启都必须先解释这次与上次的差别。

**净结论：** 只做"只读、知识类"的 MCP，走形态 A，默认关闭、工具白名单、参数过 DLP、回程一律按不可信文本 scrub；院内系统与"上传数据集给第三方"这两类不该用 MCP 解决。术语/指南/文献类的最优解甚至不是 MCP，而是"本地只读资源 + 一个专用只读工具"（见 §3.2）。

---

## 1. 现状事实基线（本报告全部结论的依据）

### 1.1 对外暴露面

- 4 个宿主服务：`inject = ['tools','llm','webServer','systemPrompt']`（[index.js L614](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L614)，与 [installed_smoke.js L24-L27](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/tests/e2e/installed_smoke.js#L24-L27) 的契约一致）。
- 4 个模型工具：`clinical_listing_inspect` / `clinical_listing_run_code` / `clinical_listing_publish`（[clinical-listing-plugin.js L132-L172](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/clinical-listing-plugin.js#L132-L172)）+ `local_data_metadata`（仅 `localDataAccess==='uat-local'` 时注册，[index.js L435-L472](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L435-L472)）。

### 1.2 进程与协议（形态评估的约束面）

- 两条 lane（fast/heavy），各自一个 worker 进程（[index.js L20-L30](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L20-L30)）；重操作走 heavy（[clinical-listing-plugin.js L102](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/clinical-listing-plugin.js#L102)）。
- 协议：stdin/stdout 逐行 JSON，`requestId = 'req-' + 递增序号`（[L153-L186](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L153-L186)）；响应按 `requestId` 匹配，未匹配但带 `code` 的行被当作启动诊断（[L129-L151](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L129-L151)）。
- 心跳：30s 间隔 / 5s 探针 / 连续 3 次失败 → 重启 fast lane；有在飞请求时跳过探活（[L188-L231](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L188-L231)）。
- 超时即**重启进程**（非仅报错）：[L168-L175](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L168-L175) → [`#restartWorker` L233-L245](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L233-L245)。代价：worker 内存态全丢——`_LAST_RUNS`、`_INSPECTION_CACHE`（[listing_code_lane.py L42-L44](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/listing_code_lane.py#L42-L44)）、run/execute 预算计数（[listing_budget.py L37、L80](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/listing_budget.py#L37)）。
- worker 是单线程读循环（[worker.py L226-L273](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/worker.py#L226-L273)），一个 operation 阻塞整条 lane；已注册 operation 只有 `check_llm` / `inspect_local_data` / `listing_*` / `scrub_text` / `ping`，其余返回 `UNKNOWN_OPERATION`（[L223](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/worker.py#L223)）。
- worker 的 env 是白名单裁剪后传入（[index.js L72-L95](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L72-L95)），不含任何服务凭据。

### 1.3 出域与回程闸门的真实覆盖

| 边界 | 实现位置 | 覆盖对象 | **不覆盖** |
|---|---|---|---|
| 模型请求出域 | [`llm/stream` → `check_llm` → `check_egress_v2`](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/egress_checkpoint.py#L910-L941) | 发往 LLM 的完整 payload | 任何非 LLM 的网络/进程调用 |
| 工具结果入模 | [`tools/post-execute` → `safeToolResult`](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/tool-result-guard.js#L361-L485) | listing 家族、凭据、路径元信息、spec/document/output/data 域文件、zip | **工具名不命中且参数无路径的结果 → 原样放行**（[L483-L484](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/tool-result-guard.js#L483-L484)） |
| 工具参数出域 | **无**（`tools/pre-execute` 已删除） | — | 全部 |
| 收据信任 | 形状闭集 + HMAC-16（[egress_checkpoint.py L52-L98、L204-L265](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/egress_checkpoint.py#L52-L98)） | 三种 `CLINICAL_LISTING_*` 收据可跳过递归 DLP | 非 listing marker 的任何"我自己可信"声明 |
| 本地数据边界 | 数据集白名单 fail-closed（[sandbox_runner.py L42-L101](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/sandbox_runner.py#L42-L101)）+ 项目内 `_work` 解压（[listing_data_catalog.py L75-L80](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/listing_data_catalog.py#L75-L80)） | 沙箱子进程可读的路径集合 | 沙箱进程的网络能力（靠"无 import"结构性保证，不靠检查） |
| 审计 | [`write_audit_record`](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/audit_log.py#L123-L157)（跨平台锁、10MB 轮转、5 份归档） | 出域决策、listing run/execute 记账 | **外部服务标识**（审计里没有"这次调用打给了哪个外部端点"的字段） |

### 1.4 现有安全模型的性质（决定代价的关键）

`security/*.py` 中**没有任何网络能力**：全目录 grep `socket|urllib|http.client|requests|aiohttp` 零命中。沙箱的零出域是**构造性**的，不是模式匹配出来的：

- 禁 `Import/ImportFrom/Global/Nonlocal/Async*`（[code_sandbox.py L39-L48](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/code_sandbox.py#L39-L48)），禁下划线属性、禁 `open/eval/exec/read_*/to_*`（[L56-L111](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/code_sandbox.py#L56-L111)）；
- 命名空间只注入 `pd/np/math/datasets`（[L128-L141](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/code_sandbox.py#L128-L141)）；
- 回程只有聚合信封：`rowCount / columnCount / columns[{name,dtype,nullCount}]`（[sandbox_runner.py L161-L183](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/sandbox_runner.py#L161-L183)），字符串通道再 scrub 一道（[listing_code_lane.py L47-L55](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/listing_code_lane.py#L47-L55)）。

**任何让受信进程获得任意出站能力的改动，本质上都是把"构造性归零"换成"启发式识别"。** 这是本次评估最重的代价项，不是实现工作量问题。

### 1.5 一个需要人工确认的现存缺口（影响 MCP 信任设计）

`_sign_clinical_guard` 在 `EMERALD_SIGNING_SALT` 为空时返回空串（[egress_checkpoint.py L49、L58-L59](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/egress_checkpoint.py#L49)）；而 `_is_trusted_listing_receipt` 要求签名有效（[L228](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/egress_checkpoint.py#L228)）。

仓库内**没有任何部署文件设置该变量**（`.env`、`.env.china`、`start.ps1`、`cordis.patch.yml` 均无；只有 [test_clinical_guard_recursive.py L46-L47](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/tests/unit/test_clinical_guard_recursive.py#L46-L47) 在测试里 patch）。若部署侧也未注入，则收据签名恒为空、出域侧一律失信——与"收据可豁免 DLP"的设计意图相反。

**标注：读不到部署侧注入情况，需人工确认。** 这条对 MCP 的直接含义是：**不要设计"带自签 marker 就免检"的 MCP 信任路径**，除非先把这个盐的供给链路做成可验证的（否则等于给伪造开口子）。

---

## 2. 三种接入形态评估

### 2.1 总览

| 维度 | A. 宿主层 MCP client | B. worker 接 MCP server | C. 沙箱内受限连接 |
|---|---|---|---|
| MCP 进程归属 | Node 宿主（子进程/HTTP） | Python worker 子进程 | 沙箱子进程内 |
| 触碰禁区文件 | **`src/index.js`（注册 + 配置校验）** | `src/index.js` + **`security/worker.py`** | **`security/code_sandbox.py` + `security/sandbox_runner.py`** |
| 新增代码量级 | 1 个新模块 ~250–350 行 + index.js 30–60 行 + 回程分支 20–30 行 | Python 桥 ~300–450 行 + worker 分发 40–60 行 + Node 包装工具 60–100 行 | 沙箱协议重写 + 能力注入 ~200–300 行 |
| 对 stdio JSONL / requestId | **零影响** | 一个 requestId 内套多轮 JSON-RPC，需自行关联 | 单次 job 协议作废 |
| 对心跳 / 重启 | **零影响**（超时不触发 worker 重启） | 长调用超时会触发 `#restartWorker`，丢 `_LAST_RUNS`/inspect 缓存/预算 | 子进程超时语义变化 |
| 出站 DLP | 必须**新建**闸门（宿主侧，复用 `check_llm`） | 可在 Python 侧复用 `check_egress_v2`（更贴近既有实现） | 无法有效检查（值在内存里） |
| 回程净化 | 复用 `scrub_text` | 复用 `scrub_text`（且可在回 Node 前完成） | 需在沙箱内自建，边界最弱 |
| 安全模型性质 | 保持"构造性"（worker/沙箱仍无网络） | **降级**为启发式 + 网络客户端 | **摧毁**零出域不变量 |
| 可回滚性 | 开关级（profile patch 摘掉即回滚） | 需回滚 worker + 包依赖 + 打包清单 | 需回滚协议 |

### 2.2 形态 A：宿主层适配成 MCP client

**接入位置与改动清单**

| 文件 | 动作 | 量级 |
|---|---|---|
| `dsh-clinical-data-guard/src/mcp-bridge.js` | 新增：MCP server 生命周期（只允许本地固定二进制、禁用 `npx` 拉包）、`tools/list` 白名单过滤、`tools/call` 前后置处理 | 新文件 ~250–350 行 |
| [`src/index.js`](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js) | ⚠️禁区：`validateConfig`（[L255-L313](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L255-L313)）增键；`clinicalDataGuard()`（[L498-L612](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L498-L612)）注册 bridge 与 dispose | 改 ~30–60 行 |
| [`src/tool-result-guard.js`](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/tool-result-guard.js) | ⚠️安全边界模块：在 `safeToolResult` 头部加"MCP 结果一律按不可信文本处理"分支（走 `scrub_text`，即 [L207-L240](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/tool-result-guard.js#L207-L240) 同款路径） | 改 ~20–30 行 |
| `dsh-clinical-data-guard/cordis.patch.yml` | 新增 `mcpEnabled: false`、`mcpServers: []`、`mcpAllowedTools: []` | 配置项 |
| `.dsh/profiles/clinical/cordis.patch.yml` | 现状 `[]`；若走"官方 client + 自建闸门"两插件路线，需在此 insert 两个条目 | 配置项 |
| [`tests/test_project_contract.py`](file:///workspace/ec-harness-kaoou4u8/tests/test_project_contract.py#L65-L74) | 断言同步（`bundles` 定长数组断言、`mcp-client` 缺失断言、打包 `required_members`） | 少量 |

**关键设计点（不改 Python 即可成立）**

- 出站检查**复用现有 operation**：`runtime.request({ operation: 'check_llm', payload: args, context: { tool: 'mcp:<alias>/<tool>', sessionId, userId } })`。`check_egress_v2` 对任意结构做 `scan_structured`（[L922](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/egress_checkpoint.py#L922)），审计记录 `context.tool`（[L854](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/egress_checkpoint.py#L854)）→ **外部服务标识天然进审计，无需改 worker**。
- 回程复用 `scrub_text`（[worker.py L197-L217](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/worker.py#L197-L217)），失败语义沿用现有 `CHECK_FAILED` 占位（[tool-result-guard.js L227-L235](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/tool-result-guard.js#L227-L235)）。
- `inject` 契约**不需要变**（`tools` 已有）→ `installed_smoke.js` 的 inject 断言不会红。

**代价**：宿主侧要重建一个"参数出域闸门"。这在架构上等于把 8-25 重构里删掉的 pre-execute 以"仅覆盖 MCP 工具"的窄形式请回来。**必须写清它与当时删除理由的区别**：被删的是"对所有工具做与模型出域无关的通用危险操作阻断"（虚假边界：拦不住真正出域的路径）；新闸门只覆盖"参数确实会离开本机的 MCP 工具"这一可判定集合，属于真实边界。

### 2.3 形态 B：worker 工具层接 MCP server

**接入位置与改动清单**

| 文件 | 动作 | 量级 |
|---|---|---|
| `dsh-clinical-data-guard/security/mcp_client_bridge.py` | 新增：JSON-RPC 握手、能力协商（**只开 tools**）、`tools/list` 缓存、调用超时、server 进程生命周期 | 新文件 ~300–450 行 |
| [`security/worker.py`](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/worker.py) | ⚠️禁区：`_handle` 增 `mcp_list_tools` / `mcp_call`；`WORKER_REQUIRED_MODULES`（[L31](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/worker.py#L31)）评估是否纳入 MCP SDK | 改 ~40–60 行 |
| [`clinical-listing-plugin.js`](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/clinical-listing-plugin.js) 或新 `mcp-tools.js` | 注册 1–2 个包装工具（`mcp_list_tools` / `mcp_call`），参数 = server + tool + args | 新文件 ~60–100 行 |
| `requirements.txt` + 打包清单 | 引入 MCP SDK；`package.json` 的 `files` 与 `test_project_contract.py` 的 `required_members` 同步 | 少量 |

**协议影响（这是主要代价）**

1. **lane 阻塞**：worker 单线程读循环，一次 MCP 往返会把该 lane 上所有请求串行化。heavy lane 已有 600–900s 的 listing 超时，MCP 若同 lane 会互相挤占；若放 fast lane，则 30s 心跳探针在有请求在飞时被跳过（[L206-L209](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L206-L209)），退化风险上升。
2. **超时即重启进程**：`runtime.request` 的超时分支会 `#restartWorker`（[L168-L175](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L168-L175)）。MCP 慢调用会连带丢掉 `_LAST_RUNS`（导致 publish 报 `NO_SUCCESSFUL_RUN`）、inspect 缓存、预算计数。**这是"引入 MCP 会削弱现有 listing 可靠性"的具体机制**，需要专门隔离（例如 MCP 调用永不走 `runtime.request` 的超时重启路径）。
3. **stdout 纯净性**：worker stdout 是协议通道。MCP server 子进程若继承或意外写到该 fd，会以"非法行"污染协议（Node 侧解析失败会生成 `SECURITY_UNAVAILABLE` 响应，[L137-L141](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L137-L141)）。
4. **requestId 语义**：外层仍是一个 `requestId`，内部多轮 JSON-RPC 的 id 只存在于 Python 内存 → 审计无法把"某次 MCP 子调用"对应到"某条 egress 审计"。需自行把内部 id 写进审计记录。

**优点（要说清，不是全负面）**：双闸门都在受信侧——参数出站前可用 `check_egress_v2` 判，回程可在回 Node 前先 scrub，模型永远拿不到 server 原文；且不需要在宿主重建闸门。**但**：它让 `security/**` 第一次具备出网能力，§1.4 那条"可用静态检查守住的硬属性"（无 socket / 无 import）从此失效。

### 2.4 形态 C：沙箱内受限连接

**为什么技术上也不划算**

- capability 必须注入 `build_namespace`（[code_sandbox.py L128-L141](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/code_sandbox.py#L128-L141)），因为 `import` 被禁；
- AST 白名单只能审"名字与调用形态"，**审不了值**——`broker.lookup(df["USUBJID"])` 在语法上完全合法，语义上就是把行级数据送出去；
- 沙箱协议是"一行 job 进 / 一行 result 出"（[sandbox_runner.py L325-L340](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/sandbox_runner.py#L325-L340)），多次交互要改成常驻连接，直接牺牲"超时即杀、崩溃不伤 worker"这一当前最有价值的隔离属性；
- 回程信封是"只有聚合统计"（[L161-L183](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/sandbox_runner.py#L161-L183)），沙箱内再开一条网络通道，等于在唯一被证明安全的地方开一个 DLP 观测不到的洞。

**结论：不该走。** 唯一可以讨论的窄变体是"沙箱 → 本机回环 broker，只接受不透明键、只回码值/计数"——但那本质上是把现有信封换了个传输方式，收益接近零、风险显著为正。

---

## 3. 与安全边界冲突的清单

### 3.1 必须解决（P0，不解决就不该上线）

| # | 冲突 | 现状依据 | 解决方向 |
|---|---|---|---|
| P0-1 | **MCP 参数出站无闸门** → 直接违反"唯一出境点"原则 | `llm/stream` 是唯一出域检查点（[L571-L606](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L571-L606)）；pre-execute 已删（[计划 §4.2](file:///workspace/ec-harness-kaoou4u8/docs/DATA_EGRESS_SWITCH_REFACTOR_PLAN_20260825.md#L85-L87)） | 闸门只覆盖 MCP 工具（形态 A 的 `mcp-bridge`），复用 `check_llm`；**不可关**（不允许被总开关连带旁路） |
| P0-2 | **回程投影缺失** → MCP 结果原样入模 | 未知工具落 [L483-L484](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/tool-result-guard.js#L483-L484) | MCP 结果一律走 `scrub_text`；禁止任何"带 marker 免检"的 MCP 路径 |
| P0-3 | **凭据管理**：server 的 API key/token 不得入模、不得入 `.env` | 现有凭据通道只服务归档密码（[path_policy.py L88-L98](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/path_policy.py#L88-L98)）；`isCredentialPath` 投影（[tool-result-guard.js L164-L178](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/tool-result-guard.js#L164-L178)） | 复用 credentials 目录 + `credentialRef` 语义；MCP server 子进程 env 按 [index.js L72-L95](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L72-L95) 同款白名单裁剪，凭据单独注入、不落仓库 |
| P0-4 | **审计可追溯**：必须能回答"哪个会话、调了哪个外部端点、送出了什么指纹、回程多长" | 审计无外部端点字段；`_log_audit` 只记 `context.tool`（[L854](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/egress_checkpoint.py#L854)） | 新增 `mcp_ops` 审计（`write_audit_record` 复用）：serverAlias / tool / args 指纹 / egress audit_id / 回程字节数 / 决策 |
| P0-5 | **MCP 反向能力**：`sampling` / `elicitation` / `roots` 等于"服务器驱动模型或读本地路径" | 协议层新能力，现有代码完全没有对应判断 | 能力协商**只开 tools**；client 声明不支持 sampling/elicitation/roots；POC 第一项就验证 |
| P0-6 | **server 供应链**：`npx -y` 启动 = 会话期任意代码执行 | 现有部署纪律要求固定版本（[test_project_contract.py L34](file:///workspace/ec-harness-kaoou4u8/tests/test_project_contract.py#L34) 锁 `dsh ^0.1.0-rc.6`） | 只允许本地固定二进制/固定版本 + 哈希校验，禁 `npx` 动态拉包 |

### 3.2 可以后置（P1/P2）

| # | 项 | 后置条件 |
|---|---|---|
| P1-1 | 跨境/地域路由（按端点域名判定数据边界） | 在只有只读知识类 server 时无实际影响；接第三方 SaaS 前必须补 |
| P1-2 | 结果体积与成本上限（token 预算） | 现有工具结果无长度上限（`maxScanRows` 只管表头扫描行数，[index.js L264-L267](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L264-L267)） |
| P1-3 | 签名盐 `EMERALD_SIGNING_SALT` 的正式供给（§1.5） | **仅在打算让 MCP 结果走"可信收据"路线时不可后置**；若全部按不可信文本处理则可后置 |
| P2-1 | server 侧资源配额（内存/CPU/并发） | 单机单 server 场景可先靠超时兜底 |
| P2-2 | 工具描述变更的 diff 审阅流程 | 有稳定的 server 版本策略后再做 |

### 3.3 与"来源域投影"的耦合点（需要注意的隐性返工）

`planeOf` 的判据是**路径**（[planes.js L98-L175](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/planes.js#L98-L175)），MCP 结果没有路径，所以既不会被判成 `data` 域被投影，也不会被判成 `spec/document` 域被信任——它落在"无域"的默认分支。若将来想让"某个 MCP server 的输出"享受 document 域待遇（例如指南全文），必须新增**按来源标识的域**，而不是塞进现有路径判据。这是一处会返工的地方，建议在 POC 就明确：**MCP 结果永远无域，永远 scrub**。

---

## 4. 分场景价值判断

| 场景 | 结论 | 前提条件 |
|---|---|---|
| **接院内系统（HIS/EMR/LIS/EDC）** | **不值得（现阶段）** | 见下 |
| **接术语/指南/文献服务（MedDRA、WHODrug、CDISC CT、指南全文检索）** | **值得做**，但优先考虑"不上 MCP"的更简方案 | 见下 |
| **接第三方 SaaS（翻译、统计云、影像、EDC 导出）** | **有条件** | 只读 + 只接受聚合元数据；禁上传数据集 |

### 4.1 院内系统：不值得，且不该用 MCP 解决

理由不是"工作量"，而是**数据方向**：

- 院内系统的价值在"取患者级数据"，而本架构的红线是"SAS 行级数据与 doc/ 外真实数据绝不进模型"（[code_sandbox.py L1-L16](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/code_sandbox.py#L1-L16)）。MCP 把"取数"变成一次 agent 自主发起的调用，回程内容会直接进上下文；现有闸门只能"整轮阻断"，不能让"数据进来后仍然安全"。
- 院内接口绝大多数不统一（HL7 v2 / FHIR / 私有 REST / 视图库），**适配层是必须的**，而适配层应当放在受控的集成服务里、带接口契约与审计，而不是塞进会话里的 MCP server。团队规则也明确"不臆测院内接口与数据结构"。
- 若将来真要做，顺序应该是：**院内推理网关（模型与数据同域） → 院内只读聚合接口 → 最后才谈 MCP 作为"工具发现协议"**。MCP 在这个顺序里排在最后，且是"可选装饰"而非前提。
- 若一定要"有条件成立"：院内网内部署 + server 与模型同物理边界 + 只暴露聚合查询接口（不是明细查询）+ server 侧自身做 PHI 过滤 + 出站参数白名单。这四条缺一条就不成立。

### 4.2 术语/指南/文献：值得做，但先问"是否真需要协议"

- **价值真实**：数据方向是"我们问、它答"，回程是公开知识；出站参数可约束为编码/关键词；对模型是明显的知识增益（当前 `CLINICAL_TERMS` 是本地静态词表，[patterns.py](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/patterns.py) 内的 CDISC 术语集无法覆盖 MedDRA 全量）。
- **但 MCP 的边际价值主要是"生态复用"**：如果术语源是我们自己可控的（本地 SMQ/CT 文件、院内术语库导出），**"本地只读资源 + 一个专用只读工具"比 MCP 更便宜、边界更紧**——不需要 server 进程、不需要协议握手、不需要能力协商、不需要新的出网通道，且能复用现有 `spec/document` 域信任逻辑。只有当"要接的第三方服务只提供 MCP 接口"时，MCP 才有不可替代性。
- 前提（做 MCP 版）：只读；工具白名单（`tools/list` 过滤到允许集合）；出站参数禁传受试者标识（DLP 的 `SUBJECT_ID_PATTERNS` 已覆盖，[egress_checkpoint.py L37](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/egress_checkpoint.py#L37)）；回程一律 scrub；server 固定版本本地部署。

### 4.3 第三方 SaaS：有条件，且必须划线

- **可以**：翻译润色、文献检索、术语映射这类"只读 + 无 PHI"的服务。
- **不可以**：任何需要上传数据集（SAS/XPT/Excel）的服务。这属于**数据传输通道 + 合规流程**（合同、DPA、去标识化方案），不该由 agent 在会话里用 MCP 工具驱动。用 MCP 做这件事，等于给"会话内一键上传临床数据"提供了技术可行路径——这是最该在架构层直接堵死的一类。
- 前提：服务方 DPA + 端点地域固定 + 只读工具 + 出站参数模板化（模型不能自由拼参数）。

### 4.4 临床合规影响（单独说）

- **患者数据出域**：MCP 引入的是"**由模型自主触发**的第二条外发通道"。现有设计的核心资产是"出域点唯一、可枚举、可审计"（[egress_checkpoint.py 文件头 L1-L13](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/egress_checkpoint.py#L1-L13) 明确"单一出境点：所有 LLM 请求必经此门（架构约束）"）。每增加一个 MCP server，就多一个必须独立证明其参数不含 PHI 的端点——这是**线性增长的验证成本**，不是一次性的。
- **跨境**：术语/文献类服务通常不含 PHI，可按"无 PHI 通道"分类，但需要**技术约束 + 契约约束双保险**（技术：出站参数白名单 + DLP；契约：DPA + 数据用途限制）。仅靠"服务的隐私政策说它不存数据"不构成架构级保证。
- **审计可追溯**：临床场景下"能不能证明这次外发里没有患者数据"比"有没有拦住"更重要。当前审计能证明"某次 LLM 请求被检查过"（含 payload 指纹，[L791-L814](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/egress_checkpoint.py#L791-L814)），但**证明不了"某次 MCP 调用送出了什么"**——这条必须在 P0 解决，否则合规上无法自证。
- **留痕与最小权限**：建议 MCP 审计与 egress 审计用同一 `audit_id` 关联，形成"会话 → 工具调用 → 出站检查 → 回程净化"的完整链。

---

## 5. 最小验证方案（POC）

### 5.1 选型

**自建一个 30–40 行的 stdio 只读术语 server**（固定返回一小段 CDISC CT / MedDRA 片段），**不引入第三方 server、不联网**。

理由：POC 要验证的是"闸门与协议能不能配合"，不是"第三方 server 好不好用"。引入 `npx`/外部包会把"供应链风险"和"闸门有效性"两个变量混在一起，失败时无法归因。

### 5.2 要加的开关（默认全关，实时求值）

| 键 | 默认 | 语义 | 落点 |
|---|---|---|---|
| `mcpEnabled` | `false` | 总开关；**实时读取**，不做启动期快照 | `validateConfig`（[index.js L255-L313](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L255-L313)） |
| `mcpServers[]` | `[]` | `{alias, command, args, version, sha256}`；**禁 shell 字符串、禁 npx** | 同上 |
| `mcpAllowedTools[]` | `[]` | 白名单；未列入的工具**不注册**（不是注册后拒绝） | `mcp-bridge.js` |
| `mcpEgressCheck` | `true` | 出站 DLP；**不允许被配置为 false**（传 false 直接 fail-fast） | `validateConfig` |
| `mcpMaxResultBytes` | 小值（如 64KB） | 回程截断 | `mcp-bridge.js` |
| `mcpCallBudget` | 记账不阻断 | 沿用 [listing_budget.py](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/listing_budget.py#L88-L117) 的"先记账、超限只告警"策略 | `mcp-bridge.js` |

**为什么要强调"实时求值"**：代码里已有一次血的教训——启动期快照导致开关切换后 worker 仍按旧值拦截（[index.js L323-L328](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L323-L328)、[clinical-listing-plugin.js L43-L49](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/clinical-listing-plugin.js#L43-L49)）。MCP 开关必须避开同一个坑。

### 5.3 要加的审计

新增前缀 `mcp_ops`，字段（均为结构性元数据，不含原文）：

```
{ event: "mcp_call", sessionId, serverAlias, tool,
  argsSha256_16, egressAuditId, decision, bytesReturned,
  scrubbed: bool, durationMs, allowed: bool }
```

`egressAuditId` 来自 `check_llm` 返回的 `audit_id`（[worker.py L99-L102](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/worker.py#L99-L102)）→ 两条审计可关联。

### 5.4 验收标准（6 条，全部可判定）

| # | 场景 | 期望 |
|---|---|---|
| A1 | `mcpEnabled=false` 启动 | 与现状完全一致：工具数仍为 4、`inject` 契约不变（[installed_smoke.js L24-L27](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/tests/e2e/installed_smoke.js#L24-L27)）、`test_project_contract.py` 全绿 |
| A2 | `mcpEnabled=true`，调一次白名单工具 | 工具出现在模型工具表；`mcp_ops` 有记录且其 `egressAuditId` 能在 egress 审计中查到对应条目 |
| A3 | 出站含 `USUBJID`/日期形态参数 | 调用被拒，模型收到**结构化拒绝**（不是整轮崩溃）；egress 审计 `action=BLOCKED`；worker 两 lane 存活 |
| A4 | server 故意返回 `2024-01-01` / `A1234567` | 模型侧看到的是 scrub 占位或 `CHECK_FAILED`，**看不到原文**；`mcp_ops.scrubbed=true` |
| A5 | server 不启动 / 挂死 | 工具返回可行动错误（`MCP_UNAVAILABLE`），其余 4 个工具仍可用；**heartbeat 不出现连续重启**，`_LAST_RUNS` 不丢（可继续 publish） |
| A6 | 能力协商 | 只开 `tools`；`sampling` / `elicitation` / `roots` / `resources` 均未协商成功（抓 server 日志或 client 声明验证） |

### 5.5 失败兜底（三层，缺一不可）

1. **工具级 fail-closed**：MCP 任何异常 → 返回 `MCP_UNAVAILABLE` + 原因，**不抛出到 turn 级**，不阻断其它工具。
2. **全局 kill-switch**：`mcpEnabled=false` 下一次调用即生效（实时求值），且与 `plugin:restart`（[index.js L516-L529](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L516-L529)）解耦——不要因为开关 MCP 就重启整个插件。
3. **崩溃隔离**：MCP server 进程退出**不计入** worker heartbeat 失败计数（[L188-L224](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L188-L224)），MCP 调用**不走** `runtime.request` 的超时重启路径（[L168-L175](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/index.js#L168-L175)）。

> 注：A5 与 §5.5-3 是本次评估里最容易出事、也最容易被漏测的两条。现有 listing 车道的稳定性高度依赖"worker 不重启"，MCP 引入的任何重启耦合都会以"publish 报 `NO_SUCCESSFUL_RUN`"这种看似无关的形态暴露出来。

---

## 6. 风险清单与不该走的路

### 6.1 风险（按严重度）

| 风险 | 说明 | 缓解 |
|---|---|---|
| **工具描述即注入面** | MCP 的 `tools/list` 返回的 description 会进模型上下文，而 `safeToolResult` 只处理**结果**、不处理工具 schema；现有 DLP 不扫工具描述 | 注册时把 description 当不可信文本处理、限长、server 白名单 |
| **MCP 反向能力** | `sampling` 让 server 驱动模型发起 LLM 调用（参数由 server 控制）；`roots` 涉及本地路径 | 能力协商只开 tools（P0-5） |
| **一条新通道 = 一个新的必须证明的端点** | 每加一个 server，合规验证成本线性增长 | 白名单 + 默认关闭 + 一次只接一个 |
| **DLP 是启发式** | 一旦受信进程能出网，防线从"构造性"退化为"模式匹配精度"（[patterns.py](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/patterns.py) 的召回决定一切） | 这是形态 B 的核心反对理由；形态 A 可保住构造性 |
| **worker 重启丢状态** | 见 §1.2 | MCP 不与 `runtime.request` 超时耦合 |
| **契约测试与发布包漂移** | `inject`/peers/`bundles`/`required_members`/tgz 哈希都是断言对象（[test_project_contract.py L38-L121](file:///workspace/ec-harness-kaoou4u8/tests/test_project_contract.py#L38-L121)） | 每次接入变更同步更新，并把断言差异写进变更说明 |
| **签名盐缺口** | §1.5；未确认前不要设计"自签 marker 免检"路径 | 先确认部署侧注入；否则 MCP 结果一律不可信 |
| **"先开再补闸门"的顺序风险** | profile 里 patch 一行就能让 MCP 通起来（`dsh-mcp-client` 已在依赖树内） | 闸门、审计、开关与 server 注册必须同一次落地，不可分批 |

### 6.2 不该走的路（直接说不该走）

1. **沙箱内直连/半直连 MCP（形态 C）**。AST 白名单审不了值；一次性子进程协议会被推翻；零出域不变量被摧毁。收益接近零。
2. **把 MCP server 作为 worker 子进程并给它项目目录白名单**。等效于给一个外部进程开 `allowedDataDirs`（[listing_code_lane.py L140-L147](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/listing_code_lane.py#L140-L147)），白名单的全部意义当场消失。
3. **让 MCP 结果自带 marker 换取 DLP 豁免**。`_is_trusted_listing_receipt` 的字段闭集是为三种 listing 收据设计的（[L254-L265](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/security/egress_checkpoint.py#L254-L265)），扩一个"MCP 收据"marker 等于让第三方决定自己能免检——叠加 §1.5 的签名盐缺口，直接不可接受。
4. **在会话里用 MCP 上传数据集到第三方**。这不是协议问题，是数据交换通道 + 合规评审问题；技术上能做，正是必须禁止的理由。
5. **先启用 `@deepseek-ai/dsh-mcp-client`（裸通道）再补闸门**。这个插件的 peer 依赖里有 `dsh-tools`/`dsh-llm`（[package-lock L2433-L2439](file:///workspace/ec-harness-kaoou4u8/runtime/package-lock.json#L2433-L2439)），接上即有工具注册与出网能力，**没有任何 DLP**。顺序错了就等于开了个观测不到的洞。
6. **在 `security/**` 里实现 MCP client（形态 B）作为第一版**。不是永远不做，而是不该作为第一版：它一次性把禁区文件、网络能力、打包依赖、worker 稳定性四处同时改动，违反"小步、可回滚"的改造纪律。

---

## 7. 读不到 / 推断项（明确标注）

| 项 | 状态 |
|---|---|
| `feat/arch-remediation-20261217` 分支 | **读不到**。工作区当前分支为 `trae/agent-d6c04d50c597d855`，`git log` 仅 1 条提交（浅克隆）。本报告基于当前工作区代码 |
| `@deepseek-ai/dsh-*` 的运行时源码（含 `dsh-mcp-client`） | **读不到**。`runtime/node_modules` 未安装，仅有 `package-lock.json`。因此"MCP 工具结果是否经过 `tools/post-execute`"、"是否存在 pre-execute 钩子"均为**推断** |
| MCP 工具结果是否进入 `tools/post-execute` | **推断为是**（`dsh-mcp-client` 的 peer 依赖含 `dsh-tools`，工具经同一 services 注册；且本地 `shouldReplaceResult()` 恒 true，[tool-result-guard.js L487](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/tool-result-guard.js#L487)）。**必须以 POC A2/A4 实测确认** |
| 是否存在 `tools/pre-execute` 钩子 | **推断为不存在或不可用**：8-25 重构明确删除了该注册（[计划 §4.2、§5 步骤 4](file:///workspace/ec-harness-kaoou4u8/docs/DATA_EGRESS_SWITCH_REFACTOR_PLAN_20260825.md#L85-L87)）。因此 MCP 出站闸门**不能依赖**该钩子，只能在自己的 bridge 里实现 |
| `sampling` / `elicitation` / `roots` 是否被 `dsh-mcp-client` 默认开启 | **推断**：官方 `@modelcontextprotocol/sdk ^1.12.0` 支持这些能力，client 是否声明取决于配置。**POC A6 必须实测** |
| 部署侧是否注入 `EMERALD_SIGNING_SALT` | **读不到**（仓库内无任何设置点） |
| 迁移/变更窗口对院内业务的影响 | **不适用**：本报告建议的路线（只读知识类 + 默认关闭）不触碰任何院内系统与临床数据链路 |

---

## 8. 建议的落地顺序（若决定做）

1. **决策项先行**（不改代码）：明确"MCP 只用于只读知识类服务"这条边界，并书面记录为何窄闸门不违反 8-25 重构"删除 pre-execute"的原意。
2. **POC（形态 A，一个自建只读 server，默认关闭）**：闸门 + 审计 + 开关 + 6 条验收。此阶段**不改 `security/**`**。
3. **POC 通过后**再评估是否需要形态 B（仅当"必须在 worker 侧完成参数判定"或"必须让模型完全看不到 server 原文"成为硬需求时）。
4. 形态 C 不进入路线图。

**当前建议：POC 可以做，生产接入暂缓。** 理由不是风险不可控，而是**收益侧还没有被证明**——术语/指南类需求用"本地只读资源 + 专用工具"能以更低成本满足；MCP 的真正价值（生态复用、即插即用）只有在我们确实需要接入"只提供 MCP 接口的第三方"时才成立。在那之前引入 MCP，等于用一条新的出网通道换一个还没被验证的便利。
