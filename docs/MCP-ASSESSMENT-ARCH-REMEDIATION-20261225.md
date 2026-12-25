# ec-harness（feat/arch-remediation-20261217）引入 MCP 的复核结论

- 复核对象：新栈 —— TypeScript 控制面 + 知识服务 + 5 个临床插件 + DSH 原生工作台
- 复核方式：`git fetch` + 只读定点阅读（工具注册、装配根、出域相关、进程/隔离域、依赖、架构决议），未改代码、未提交
- 分支：`feat/arch-remediation-20261217`（本地分支跟踪 `origin/feat/arch-remediation-20261217`）
- **HEAD 实测为 `fed882b`（"feat: update workspace"，内容 = 新增 `ARCH-FULL-PICTURE-20261225.md`）；`647be23` 是其父提交**（"架构整改续作整树收口"）。两者代码内容一致，本报告行号以 `fed882b` 为准
- 上一份报告（旧 Python 栈）在 `trae/agent-d6c04d50c597d855` 分支的 `docs/MCP_INTEGRATION_ASSESSMENT_20261225.md`，**本分支不含该文件**，其结论见 §5 的作废/适用对照
- 日期：2026-12-25

---

## 0. 结论摘要（与上一轮相比有实质变化）

| 问题 | 上一轮（旧栈）结论 | 新栈结论 | 变化 |
|---|---|---|---|
| 接入位置 | 宿主层 MCP client，改 `index.js` | **先定"域"，再定"挂点"**：只能进 ai/控制面域的边缘插件；**绝不能进 execution domain（隔离执行 VM 的 worker profile）** | 判据从"哪个 hook"变成"哪个域" |
| 工具参数出域闸门 | 缺口成立（`tools/pre-execute` 被删） | **仍成立，且更彻底**：新栈连"工具参数检查"这个概念都不存在，唯一出站机制是 spawn 时对 `baseURL:` 主机的**声明校验** | 定量加重 |
| 回程"MCP 结果落到原样放行" | 缺口成立（`safeToolResult` L483-484 分支） | **该表述作废**：新栈没有守卫层；`tools/result` 只是通知且结果已 `Object.freeze`，插件改不了 | 从"分支漏洞"变成"没有挂点" |
| `dsh-mcp-client` | 在依赖树内、被 clinical profile 排除、契约测试断言缺席 | **全仓零命中**；没有"排除"这回事；断言缺席的契约测试随换栈退场；取而代之是**架构文档明文禁令** | 性质从"技术排除"变成"架构决议 + 文档级禁令" |
| 场景价值 | 术语/指南/文献"值得做" | **降级为不值得（走受控语料导入）**：新栈已有 claims/evidence/消费许可/跨区屏障的知识服务，外接 MCP 知识源＝第二事实源 | 方向反转 |

一句话：**新栈对 MCP 已经有明确架构裁决（不进核心，只作边缘适配器，且 5 条前置条件全满足才可评），而且路线图上写的是"平台对外提供只读 MCP Server"（B3 之后），不是"消费外部 MCP"**（[AI-AUTONOMOUS-KNOWLEDGE-HARNESS-ARCHITECTURE-DRAFT-20261204.md §7.3](file:///workspace/ec-harness-kaoou4u8/docs/AI-AUTONOMOUS-KNOWLEDGE-HARNESS-ARCHITECTURE-DRAFT-20261204.md#L528-L577)、[WEFTRIX-DSH-PLATFORM-COMPARISON §5.4](file:///workspace/ec-harness-kaoou4u8/docs/WEFTRIX-DSH-PLATFORM-COMPARISON-2026-11-30.md#L180)）。**消费侧的 POC 在新栈里不应先做。**

---

## 1. 新栈结构（只列与本问题相关的部分）

### 1.1 装配根与域划分

- 每个包/插件自带 `cordis.patch.yml`，只做 `insert: [{id, name}]`（例：[plugins/dm-listing/cordis.patch.yml](file:///workspace/ec-harness-kaoou4u8/plugins/dm-listing/cordis.patch.yml#L1-L3)）。**这是"新增一个 MCP 适配器"最自然的声明位置。**
- worker 侧 profile 由 [scripts/setup-worker-profile.cjs](file:///workspace/ec-harness-kaoou4u8/scripts/setup-worker-profile.cjs#L46-L50) 生成，`BASELINE_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app', '@ec-clinical/platform-knowledge']`。旧栈那种"clinical profile + bundles 定长数组"的装配概念已不存在。
- 域划分是**部署事实**而非代码事实：[deployment/local/profile.example.json](file:///workspace/ec-harness-kaoou4u8/deployment/local/profile.example.json#L1-L9) 声明 `aiVmName` ≠ `executionVmName`、`modelFeedback: "WITHHELD_REQUIRES_BROKER_REVIEW"`、`productionDataEnabled: false`；[deployment/local/verify-isolation.ps1](file:///workspace/ec-harness-kaoou4u8/deployment/local/verify-isolation.ps1#L25-L33) 要求 **execution VM 的 `networkAdapterCount` 必须为 0**，并常驻 blocker `BROKER_TRANSPORT_NOT_PROVISIONED` / `MODEL_REQUEST_CANARY_TESTS_NOT_RUN`。

### 1.2 工具注册与调用链

| 环节 | 位置 | 说明 |
|---|---|---|
| 注册 | 各插件 `ctx.tools.register(defineTool({...}))` | 例：[dm-dvp/src/index.ts L676](file:///workspace/ec-harness-kaoou4u8/plugins/dm-dvp/src/index.ts#L676-L680)、[platform-control/src/cordis.ts L418](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/cordis.ts#L418-L432) |
| 注入面 | 插件 `inject` | 5 个临床插件：`['tools','skills','clinicalKnowledge']`（dm-listing / edc-build 另加 `userQuestions`）；两个平台包：`['tools']` —— [dm-dvp L51](file:///workspace/ec-harness-kaoou4u8/plugins/dm-dvp/src/index.ts#L51)、[dm-listing L83](file:///workspace/ec-harness-kaoou4u8/plugins/dm-listing/src/index.ts#L83)、[platform-control/src/cordis.ts L28](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/cordis.ts#L28)、[platform-knowledge/src/cordis.ts L39](file:///workspace/ec-harness-kaoou4u8/packages/platform-knowledge/src/cordis.ts#L39) |
| **关键缺失** | 无任何插件 `inject 'llm'` | 旧栈靠 `llm/stream` 做出域闸门；**新栈没有 llm 钩子，也就没有"模型请求出域"的代码级守门点** |
| 调用 | DSH host `ToolExecutionPipeline.prepare → dispatch → complete` | 在 [dm-viz/tests/host-errors.test.ts L51-L63](file:///workspace/ec-harness-kaoou4u8/plugins/dm-viz/tests/host-errors.test.ts#L51-L64) 可见真实用法 |
| 工具根 | `ctx.tools.setRoot(new NativeToolRegistry())`（注释："install the native one as the host does"） | 同文件 [L48](file:///workspace/ec-harness-kaoou4u8/plugins/dm-viz/tests/host-errors.test.ts#L48) —— 这是新栈唯一看起来像"可拦截接缝"的地方（见 §2.4） |
| 结果 | `ctx.on('tools/result', (_exec, result) => …)` 通知型；`assert.ok(Object.isFrozen(result))` | 同文件 [L53](file:///workspace/ec-harness-kaoou4u8/plugins/dm-viz/tests/host-errors.test.ts#L53)、[L64](file:///workspace/ec-harness-kaoou4u8/plugins/dm-viz/tests/host-errors.test.ts#L64) |

**工具面规模（实测 `ctx.tools.register` 次数）**：dm-dvp 20、dm-listing 22、dm-participants 14、dm-viz 19、edc-build 10、platform-control 37、platform-knowledge 21 = **约 143 个工具**。旧栈是 4 个。这个量级直接改变 MCP 的边际价值与风险面（见 §7）。

### 1.3 知识服务（MCP 最容易被误认为的落点）

- `ctx.provide('clinicalKnowledge', …)`（[platform-knowledge/src/cordis.ts](file:///workspace/ec-harness-kaoou4u8/packages/platform-knowledge/src/cordis.ts#L338)）；检索必须绑定 run：`searchPinnedForRun(request, runId, options)`（[L463](file:///workspace/ec-harness-kaoou4u8/packages/platform-knowledge/src/cordis.ts#L463-L465)）。
- 来源是**受控登记**模型：`SourceRegistration` 要求 `category / authority / locator / owner / rights{license, jurisdiction, expiresAt, approval} / bodyClass / shared`（[sources/registry.ts L11-L32](file:///workspace/ec-harness-kaoou4u8/packages/platform-knowledge/src/sources/registry.ts#L11-L32)）。
- 消费侧有许可与跨区屏障：`decideConsumption` + `decideCrossRegionConsumption`（[consumption/read-guard.ts L1-L10](file:///workspace/ec-harness-kaoou4u8/packages/platform-knowledge/src/consumption/read-guard.ts#L1-L10)）。
- → **跨境合规在新栈已经落在知识服务里**，这一点上一轮报告"需另行设计"的说法在新栈不成立。

---

## 2. 接入位置（问题 1）

### 2.1 结论

**MCP 适配器的第一约束不是"插在哪个 hook"，而是"落在哪个域"：只能在 ai/控制面域，以边缘 Cordis 插件形态存在；绝不能进入 execution domain（worker profile / 隔离执行 VM）。**

### 2.2 候选 A（推荐）：新边缘插件 `plugins/mcp-adapter` + 自带 `cordis.patch.yml`

- 形态：`export const inject = ['tools']`（若要给知识类结果登记 `rights` 再加 `clinicalKnowledge`，但见 §3.3 的反对理由），内部 `ctx.tools.register(defineTool(...))` 把 server 的能力映射成 DSH 原生工具。
- 与架构决议的关系：这正是 §7.3 图里的 `MCP Adapter Plugin`「翻译，不拥有事实」（[L559-L569](file:///workspace/ec-harness-kaoou4u8/docs/AI-AUTONOMOUS-KNOWLEDGE-HARNESS-ARCHITECTURE-DRAFT-20261204.md#L559-L569)）。
- 改动量级：1 个包（manifest + patch + 工具映射 + 前置校验 + 自己的审计记录），不动 worker、不动知识内核、不动上游 `dsh-tools`。
- 出站端点如何受约束：把 server 端点写进 profile patch 的 `baseURL:`，就会自动落入 `assertEgressAllowlist` 的声明校验（见 §3.1）——**这是新栈唯一"可复用的现成约束"，但它只是声明校验，不是内容检查**。

### 2.3 候选 B（不该走）：加入 worker profile / execution domain

三重冲突，任何一条都足以否决：

1. [verify-isolation.ps1 L30](file:///workspace/ec-harness-kaoou4u8/deployment/local/verify-isolation.ps1#L29-L31)：execution VM 出现网卡即 `EXECUTION_NETWORK_ADAPTER_PRESENT` blocker。
2. `BROKER_TRANSPORT_NOT_PROVISIONED` / `MODEL_REQUEST_CANARY_TESTS_NOT_RUN` 仍是常驻 blocker（同文件 L41）→ worker 域的出网/回传通道本身还没建。
3. [profile.example.json](file:///workspace/ec-harness-kaoou4u8/deployment/local/profile.example.json#L6) 的 `modelFeedback: WITHHELD_REQUIRES_BROKER_REVIEW` 语义就是"worker 的模型反馈需经纪人复核"——MCP 若在 worker 内，等于给这条待建通道再加一个外部出口。

### 2.4 候选 C（不该先做）：知识服务内核直接做 MCP 客户端

- §7.3 明文"**不把 MCP Resource 当作知识库**"（[L575](file:///workspace/ec-harness-kaoou4u8/docs/AI-AUTONOMOUS-KNOWLEDGE-HARNESS-ARCHITECTURE-DRAFT-20261204.md#L575)）。
- 技术上也不必：知识入库路径是**受控登记 + 修订 + 发布指针 + 消费许可**（§1.3）。实时 MCP 检索没有 `authority/license/jurisdiction/expiry`，无法进入 claims/evidence 链，会形成与"唯一事实源"并行的第二来源。

### 2.5 另一个可能的挂点：装饰型 tools root（未验证）

`ctx.tools.setRoot(...)` 在宿主是"安装原生 root"（[host-errors.test.ts L48](file:///workspace/ec-harness-kaoou4u8/plugins/dm-viz/tests/host-errors.test.ts#L48)），理论上可装一个**装饰 root**：`get(name)` 返回原工具，但 `execute` 前后插入参数校验与结果净化，从而获得一个"全局挂点"。

- 吸引力：能一次性解决 §3.1 与 §3.2 两个缺口，而不必逐工具改。
- **但这是推断**：`node_modules` 未安装，无法确认 `@deepseek-ai/dsh-tools` 是否允许自定义 root 对象、其 `NativeToolRegistry` 接口是否封闭。**装机后第一件事应是验证这一点**，它决定"统一闸门"是否可行。

---

## 3. 两个缺口在新栈是否仍成立（问题 2）

### 3.1 工具参数方向没有出域闸门 —— **成立，且比旧栈更彻底**

| 证据 | 位置 | 含义 |
|---|---|---|
| 新栈**没有** `tools/pre-execute`、`tools/post-execute`、`llm/stream` 任何注册 | 全仓源码 grep 零命中（仅测试里出现 `tools/result` 只读监听，见 §1.2） | 旧栈至少还有"删掉 pre-execute"这个历史与"llm/stream 保底"；新栈**两层都没有** |
| 唯一的出站机制是声明校验 | [`child-worker.ts L191-L203`](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/child-worker.ts#L191-L203) `assertEgressAllowlist` | 解析 patch 文本里的 `baseURL:` 主机，未在 allowlist 即 `WORKER_EGRESS_NOT_ALLOWLISTED`；fail-closed（空 allowlist 拒绝任何声明主机，`'*'` 需部署方书面批准） |
| 调用点在 spawn 前 | [`child-worker.ts L438-L445`](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/child-worker.ts#L438-L449) | "declaration check at spawn, NOT an OS firewall"（[L173-L177](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/child-worker.ts#L173-L177) 原文） |
| 配置校验 | [`config.ts L404-L411`](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/config.ts#L404-L413) | `worker.egressAllowlist` 必须是 host[:port] 形态 |

结论：MCP 端点若写进 patch 会被"主机名"这一层挡住不属于白名单的 server；但**参数内容（也就是真正会带出去的数据）没有任何检查**——这正是旧栈 `tools/pre-execute` 被删后留下的同一个洞，只是新栈连"洞的位置"都没标出来。

### 3.2 回程"MCP 结果落到原样放行" —— **表述作废；性质从"分支漏判"变成"没有挂点"**

| 栈 | 机制 | MCP 结果的处置 |
|---|---|---|
| 旧栈 | `safeToolResult` 按工具名/路径分支，未命中落 [tool-result-guard.js L483-L484](file:///workspace/ec-harness-kaoou4u8/dsh-clinical-data-guard/src/tool-result-guard.js#L483-L484) | 原样放行（**可修**：加一个分支） |
| 新栈 | **无守卫层**；结果由 `pipeline.complete` 产出后即冻结（[host-errors.test.ts L64](file:///workspace/ec-harness-kaoou4u8/plugins/dm-viz/tests/host-errors.test.ts#L64) `Object.isFrozen(result)`），`tools/result` 仅通知（[L53](file:///workspace/ec-harness-kaoou4u8/plugins/dm-viz/tests/host-errors.test.ts#L53)） | **插件/适配器无法改写已产出结果**（**不可在宿主统一出口修**） |

**这条差异是本次复核最重要的发现**：它决定了 MCP 适配器的回程净化**必须写在自己每个工具的 `execute` 里**（逐工具），或者在 §2.5 的装饰 root 里（未验证）。任何"等宿主统一投影"的设计在新栈都不成立。

新栈现有的回程/入库净化只有两处，都不覆盖工具结果：

- 知识卫生闸：[hygiene.ts L45-L59](file:///workspace/ec-harness-kaoou4u8/packages/platform-knowledge/src/hygiene.ts#L45-L59) 的 `REAL_DATA_PATTERNS`（受试者/方案号/中心/日期/凭据/真实计数），只作用于**学习候选的知识捕获**，且 [L9](file:///workspace/ec-harness-kaoou4u8/packages/platform-knowledge/src/hygiene.ts#L9) 自述"检测是启发式的"。
- 出口脱敏：[data-security.ts L39-L64](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/security/data-security.ts#L39-L64) 的 `PROTECTED_FIELDS` 等长原位替换，只作用于**日志/审计/导出**三个出口（[L1-L13](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/security/data-security.ts#L1-L13)），且默认仅 `NODE_ENV=production` 开启（[L30-L32](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/security/data-security.ts#L30-L32)）。

### 3.3 顺带确认：新栈的"来源域投影"已退化为路径白名单

旧栈按 `planeOf` 做 data/spec/document/output 四域投影。新栈只有插件内路径白名单：[path-boundary.ts L13-L48](file:///workspace/ec-harness-kaoou4u8/plugins/dm-listing/src/path-boundary.ts#L13-L48)（`DM_WORKSPACE_ROOTS`，fail-closed，默认只放行 `process.cwd()`），且 [L50-L58](file:///workspace/ec-harness-kaoou4u8/plugins/dm-listing/src/path-boundary.ts#L50-L58) 自述残留同用户 TOCTOU 竞态。**MCP 结果没有路径，所以连这一层都不会经过。**

---

## 4. `dsh-mcp-client` / profile / 契约测试（问题 3）

| 问题 | 结论 | 证据 |
|---|---|---|
| 依赖里还有吗 | **没有**。全仓 `mcp` / `dsh-mcp` / `@modelcontextprotocol` 零命中（排除 `docs/clinical-doc/附件/` 的上游参考资料副本，那是文档不是依赖） | 对 `*.json/*.ts/*.cjs/*.mjs/*.yml/*.md` 全仓 grep |
| 临床 profile 还排除它吗 | **没有这个 profile 了**。装配改为"包级 `cordis.patch.yml` + `setup-worker-profile.cjs` 的 `BASELINE_BUNDLES`" | [setup-worker-profile.cjs L46-L50](file:///workspace/ec-harness-kaoou4u8/scripts/setup-worker-profile.cjs#L46-L50) |
| 契约测试还断言缺席吗 | **不再断言**。旧 `tests/test_project_contract.py` 随换栈退场；新栈对应物是插件级 tool-contract 与 `platform-control/tests/cordis.test.ts`，断言的是"工具存在/缺席 + 领域错误码"，与 MCP 无关 | [dm-dvp/tests/tool-contract.test.ts L1-L10](file:///workspace/ec-harness-kaoou4u8/plugins/dm-dvp/tests/tool-contract.test.ts#L1-L10)；[cordis.test.ts L71、L78](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/tests/cordis.test.ts#L71-L78) |
| 那现在靠什么约束 MCP | **架构文档的明文禁令**（不是测试）：MCP 不进核心架构、只作外部互操作适配器候选、5 条前置条件须同时满足、批准前"不新增 MCP Gateway / 不以 MCP 替换 DSH 工具 / 不把 MCP Resource 当知识库 / 不把 MCP tool 调用当验证回执 / 不把 MCP Server 当工作流调度器" | [§7.3 L528-L577](file:///workspace/ec-harness-kaoou4u8/docs/AI-AUTONOMOUS-KNOWLEDGE-HARNESS-ARCHITECTURE-DRAFT-20261204.md#L528-L577) |
| 方向澄清 | 路线图上写的是**对外提供**只读 MCP Server（"平台只读 MCP Server / OpenAPI 目录（先做 B3）"），不是**消费**外部 MCP | [WEFTRIX §5.4 L180](file:///workspace/ec-harness-kaoou4u8/docs/WEFTRIX-DSH-PLATFORM-COMPARISON-2026-11-30.md#L180) |
| 不可验证项 | dsh 已从 `0.1.0-rc.6` 升到 `0.3.0-rc.3`（`engines.dsh`），新版本是否仍随包提供 MCP client、工具结果能否拦截，**无 node_modules 无法确认** | 各包 `engines` 字段；`node_modules` 未安装 |

---

## 5. 结论重写：哪些作废、哪些仍适用（问题 4）

### 5.1 作废（不得再引用）

| 旧结论 | 作废原因 |
|---|---|
| "4 个宿主服务 + 4 个模型工具"基线 | 新栈约 143 个工具、注入面为 `tools/skills/clinicalKnowledge(+userQuestions)` |
| "唯一出域闸门是 `llm/stream`，回程闸门是 `tools/post-execute`" | 两个钩子在新栈都不存在；无插件 inject `llm` |
| "MCP 结果落到 `safeToolResult` 第 11 条原样放行，加个分支即可" | 新栈无守卫层，结果已 freeze，**无法在宿主统一出口修** |
| "`dsh-mcp-client` 在依赖树内、被 clinical profile 排除、契约测试断言缺席" | 新栈零依赖、无该 profile、无该断言；约束改为文档禁令 |
| "沙箱 AST 白名单 + 一次性子进程 + 聚合信封"整节 | 新栈无代码沙箱；改为插件进程内 `path-boundary` + 隔离执行 VM + 知识捕获卫生闸 |
| "收据 HMAC 签名 `EMERALD_SIGNING_SALT`" | 新栈无此机制；对应物是 `PLATFORM_DATA_SECURITY_KEY`（[L27](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/security/data-security.ts#L25-L32)）+ 消费许可/跨区屏障 |
| "形态 B（worker 接 MCP）虽有代价但可讨论" | 在新栈升级为**硬否决**：execution VM 必须无网卡（§2.3） |
| "术语/指南/文献类值得做 MCP" | 新栈已有受控知识服务（claims/evidence/许可/跨境），外接实时 MCP 检索＝第二事实源（§3.3、§7） |

### 5.2 仍适用

| 旧结论 | 在新栈的落点 |
|---|---|
| 沙箱/执行域内直连外部（原形态 C）**不该走** | 更强：execution VM 0 网卡 + broker 未就绪 |
| 第三方 SaaS"上传数据集"必须禁止 | 不变；且新栈把"知识捕获"定义为唯一合法出域通道，上传数据集不属于该通道 |
| 凭据不得入模、不得入仓库 | 新栈有 `credentialLease`（[child-worker.ts L205+](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/child-worker.ts#L205-L206) 短时租约）与 `data-security` 出口脱敏，可复用 |
| 审计必须能回答"谁、调了哪个外部端点、送出了什么指纹" | 仍缺：审计出口脱敏存在，但**没有"MCP 调用"这类事件的定义** |
| "先开裸通道再补闸门"的顺序禁令 | 新栈里更危险：加一个 patch 条目 + allowlist 加个 host 就通了，而全栈没有参数检查 |
| 院内系统不值得用 MCP 解决 | 不变（适配层应在受控集成服务，不在会话内） |

### 5.3 新栈新增结论

1. **MCP 在新栈是"已裁决项"，不是"待评估项"**。任何接入提案必须逐条对 §7.3 的 5 个前置条件作答（尤其"不产生第二事实源"与"完整授权/审计/结构化结果/版本锁定/失败关闭"），否则评审阶段即可退回。
2. **应当先做对外只读 MCP Server（B3 之后），而不是消费侧**。理由：出站是对外提供只读事实，不需要"参数出域闸门"（§3.1 的洞不被触发），与路线图一致，且能作为 §7.3 所列条件的低风险起点。
3. 若确要消费侧：**净化写在适配器自己的 `execute` 内**（§3.2 决定），端点必须进 `egressAllowlist`，并给适配器单独定义审计事件（现有 `data-security` 只管日志/审计/导出三出口，不会自动记录工具参数）。

---

## 6. 最小验证方案（若仍要验证）

### 6.1 首选：对外只读 MCP Server

- 暴露对象：只读、无输入正文的三个工具 —— `platform_control_status`（[cordis.ts L418-L432](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/cordis.ts#L418-L432)）、`platform_workbench_snapshot`（[L460-L493](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/cordis.ts#L460-L493)）、`platform_outbox_reconcile`（[L434-L447](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/cordis.ts#L434-L447)）。
- 验收：① 不新增任何出网声明（`assertEgressAllowlist` 不受影响，patch 无 `baseURL:`）；② 暴露的字段与源工具一致（结构化结果合同 §6.1）；③ 关闭 server 后 143 个原生工具行为不变。
- 价值：验证"平台→外部 agent"的互操作，不需要 DLP，也不触 §3.1/§3.2 的洞。

### 6.2 次选：消费一个只读术语 server（若产品坚持）

| 项 | 方案 |
|---|---|
| server | 本地固定二进制/固定版本的 stdio 只读术语服务；**禁 `npx -y`**（供应链） |
| 开关 | 新插件 patch 条目 + `worker.egressAllowlist` 显式列 host；未列即 `WORKER_EGRESS_NOT_ALLOWLISTED`（复用现成 fail-closed） |
| 前置判定 | **必须自己实现**：调 `hygiene.ts` 的 `REAL_DATA_PATTERNS` 或 `data-security.desensitizeText` 对参数做判定/改写——新栈没有可复用的参数闸门 |
| 回程净化 | 必须写在适配器 `execute` 内（结果 freeze 后不可改）；体积上限自设 |
| 审计 | 适配器自定义事件（serverAlias / tool / 参数摘要 / 字节数 / 决策），落到控制面审计出口（过 `redactForAudit`） |
| 验收 | ① 未配 allowlist → 拒绝启动；② 端点不在 allowlist → spawn 拒绝；③ 参数含 `SUBJ-0001`/`2024-01-01` 形态 → 拒绝且模型收到结构化拒绝；④ 回程超限被截断；⑤ 关闭适配器后 tool-contract 测试全绿；⑥ 适配器不进 worker profile（可断言 `BASELINE_BUNDLES` 未变） |
| 兜底 | 适配器级 fail-closed：不注册工具＝不存在；不进 execution domain；allowlist 未配即拒绝 |

### 6.3 装机后必须先做的验证（当前读不到）

1. `@deepseek-ai/dsh-tools` 是否允许自定义 tools root（决定"装饰 root 统一闸门"是否可行，§2.5）。
2. `tools/result` 是否真的只能观察（当前依据是测试里 `Object.isFrozen`）。
3. dsh `0.3.0-rc.3` 是否随包带 mcp-client、其能力协商默认值（sampling/elicitation/roots）。

---

## 7. 风险清单与"不该走"

### 7.1 不该走（直接否决）

1. **把 MCP client 放进 worker profile / execution domain** —— 与 execution VM 0 网卡目标直接冲突，且 broker 通道未就绪。
2. **用 MCP 替代或旁路 `clinicalKnowledge`** —— 违反 §7.3「不把 MCP Resource 当知识库」「不以 MCP 替换 DSH 工具」；会绕开 claims/evidence/发布指针/消费许可/跨区屏障。
3. **在宿主加"全局结果改写"** —— 结果已 freeze（§3.2）；要硬改就得动 `@deepseek-ai/dsh-tools`（上游，[AGENTS.md 约束 1](file:///workspace/ec-harness-kaoou4u8/AGENTS.md#L5-L7) 禁止改 `upstream/`）。
4. **以 `npx` 动态拉包启动 MCP server** —— 供应链；与现有"版本锁定 + allowlist"纪律相反。
5. **把 MCP tool 调用当作验证回执** —— §7.3 明文禁止；新栈的验证事实源是 `validation` / `auto-validation`（只认同步 `ALLOW`）。

### 7.2 风险

| 风险 | 说明 | 位置 |
|---|---|---|
| 外部工具描述即注入面 | 143 个原生工具再加外部 `tools/list` 描述，模型侧没有描述审阅机制 | — |
| **模型请求出域在新栈无代码守门** | 旧栈有 `check_llm`；新栈全靠部署层（VM/broker）与 `modelFeedback` 声明 | §1.2 |
| 出站只有声明校验 | 明确"非防火墙"；运行时动态 endpoint 不受约束 | [child-worker.ts L173-L177](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/child-worker.ts#L173-L177) |
| 卫生闸是启发式 | 自述"检测是启发式的"；漏检即知识污染 | [hygiene.ts L9](file:///workspace/ec-harness-kaoou4u8/packages/platform-knowledge/src/hygiene.ts#L9) |
| 路径白名单有 TOCTOU 残余 | 自述同用户竞态不可消除，需独立账号 ACL | [path-boundary.ts L50-L58](file:///workspace/ec-harness-kaoou4u8/plugins/dm-listing/src/path-boundary.ts#L50-L58) |
| 脱敏默认只在生产开启 | 非生产 `desensitize=false` | [data-security.ts L30-L32](file:///workspace/ec-harness-kaoou4u8/packages/platform-control/src/security/data-security.ts#L30-L32) |
| 反例：若 MCP 结果进知识捕获 | 会先过 hygiene（启发式）再自动验收，闭环风险被放大 | §3.2 |

---

## 8. 读不到 / 推断项

| 项 | 状态 |
|---|---|
| 分支 HEAD | **已确认**：`fed882b`；`647be23` 为其父提交（内容 = 整树收口）。`git ls-remote` 显示远端 tip 同为 `fed882b` |
| `node_modules` | **未安装** → dsh 0.3.0-rc.3 的 `tools/result` 可写性、自定义 tools root、是否随包带 mcp-client：**推断**，见 §6.3 |
| 是否存在 `tools/pre-execute` 类钩子 | **推断为不存在**：全仓源码零注册；但宿主 API 是否提供而未被使用，需装机确认 |
| `upstream/` 目录 | 本树不存在（AGENTS.md 提及但约束"不改"），未受影响 |
| `docs/clinical-doc/附件/DeepSeek-Harness-9c2670d` | 上游参考资料副本，**未作为源码依据**，也未从中读取任何实现结论 |
| `_原始文件` | 不存在于本树，未读取、未触碰 |
| 密钥/凭据 | 未读取、未输出（`PLATFORM_DATA_SECURITY_KEY`、token 仅以变量名出现） |
| 部署侧实际 allowlist / VM 状态 | **读不到**（属部署数据） |

---

## 9. 建议

1. **短期**：不做消费侧 MCP。把"术语/指南/文献"按 `sources/registry.ts` 的受控登记导入（`category/authority/license/jurisdiction/expiresAt/approval`），走现有 claims/evidence 与消费许可，比接 MCP 更便宜也更合规。
2. **中期**：按路线图做**对外只读 MCP Server**（§6.1），先证明互操作与审计，再谈消费侧。
3. **若产品强推消费侧**：先做 §6.3 的三项装机验证；通过后按 §6.2 落地，且把"参数前置判定 + 回程逐工具净化为适配器自带职责"写进设计，不要指望宿主统一出口——**这是新栈与旧栈最根本的差别**。
4. 任何方案落地前，逐条对 §7.3 的 5 个前置条件作答并留档；这在新栈是评审门槛，不是建议。
