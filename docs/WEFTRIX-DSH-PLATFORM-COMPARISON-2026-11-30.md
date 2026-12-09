# 国际 AI 智能体平台架构实况、DSH 开发规范与 Weftrix 适用性分析

分析日期：2026-12-01（首稿 2026-11-30，本版为按模型分工重做的完整版）· 类型：架构实况梳理 + 规范合规审计 + 外部对照 · 不改变现行软件架构与运行合同，不构成部署或临床验收。

## 一、结论

1. **我方软件架构是对的，不动。** 原生 DSH 插件体系 + 模块化控制面 + 每 Run 受管执行域 + Ed25519 签名身份 + 知识单写者 + 发布/证据链。这套设计与 DSH 开发规范 §3–§8 一致，在安全、审计、运行证明三方面都强于 Weftrix。
2. **规范合规的实况：机器校验只覆盖 8 条规则码，其余全部靠评审，而评审没跟上的地方已经有实质违规。** 本次抽检确认：两个插件吞掉全部异常返回 `{ok:false}`；59/64 工具的 output schema 是无字段信封；dm-dvp 的 13 个工具全部不接收 `exec.signal`；`platform-knowledge` 默认装配一份只含 dm-dvp 的批准目录。
3. **知识库实况与文档差距很大。** 设计是"L0–L5 分层 + 学习闭环"；源码里学习闭环已被 L01 决策**有意关闭**（outbox 退役、个案/投影/草稿/文档摄入首行即拒），唯一活写入是一条 20 条精确允许列表。固定绑定 + 发布/验证账本 + 检索是活的。文档仍按闭环在写，需要同步。
4. **对 Weftrix 的判定可以简化为一条规则：凡是违反我方规范 §3.3/§6/§8/§11 的，一律不借鉴；剩下的只有 8 处运维与产品设计值得吸收**（§五.2）。它的知识库（文档 RAG）属于我方架构明确排除的类别，没有可借鉴的设计。
5. **三件事需要你裁定**（§六）：dm-dvp 按名拒读 Cover/Approval 是改代码还是改规范；学习闭环是继续关闭还是重启 L01-B/C；`listingTypes` 何时迁入 `inputSchema`。

## 二、分工、证据与边界

| 工作 | 执行者 | 产出 | 核验方式 |
|---|---|---|---|
| 我方控制面/执行面/身份/工作台源码、知识库架构文档与合同头、DSH 规范 13 节、ADR-0001..0004、上游设计意图、Weftrix 全部核心模块 | 主会话（GLM 5.4） | 本文 §三、§四.1、§五 | 直接阅读 |
| 知识库模块地图、三条数据流、实现与文档差异、已记缺陷现状 | `glm54-reasoner`（只读，独立） | §三.6 的行号与差异表 | 主会话抽检 12 条论断，全部与源码一致（见 §三.6 末） |
| 规范规则清单（机器 vs 评审）、7 包 + 4 插件架构合规审计、检查器盲区 | `glm54-reasoner`（只读，独立） | §四.2、§四.3 | 主会话抽检 6 条论断，全部与源码一致 |
| `node scripts/check-development-standard.mjs` | 主会话直接运行 | PASSED，ratchet 无新增违规，19 处"exports 允许但不稳定"导入，23 条基线已过时 | 命令输出 |

基线：我方工作树 `53b2635`；Weftrix [`7dd1771`](https://github.com/suwtyunwei/Weftrix/commit/7dd17713b9356b408d185165da2d4268a8dde841)（源码包已下载通读，未安装运行）；上游 `9c2670d3` / `0.2.2-rc.5`。行号均为上述基线。未运行测试、构建、服务；未读取 `.runtime` 真实项目库、真实知识库 sqlite 或任何凭据。

## 三、我方架构实况

### 3.1 总体形态

```
员工 WebUI（DSH 原生会话为中心）──► 控制面 platform-control（模块化单体，SQLite）
   │ 原生 slots：企业导航/工作上下文          │ Work/Run/Artifact、发布登记与批准、
   │ workbench 代理 /platform-workbench        │ outbox、审计哈希链、指标、doctor、备份
   ▼                                          ▼
身份 platform-identity                 执行面：每 Run 一个 DSH SDK worker（锁定 profile）
   Ed25519 签名断言 → Principal             │ child-process + Windows Job Object
   重放守卫 / 撤权源 / fail-closed           │ isolateRunHome / envAllowlist / egressAllowlist
                                            ▼
业务插件（DSH bundle）               知识服务 platform-knowledge（区域内唯一写者）
  dm-dvp 14 工具 │ dm-listing 21            │ 固定快照绑定 / 发布清单 / 验证回执
  dm-viz 17      │ dm-participants 12       │ FTS5 检索 / 个人偏好封闭注册表
  + platform-knowledge 13 工具 + platform-control 约 40 工具（Run 内 agent 可用）
```

### 3.2 功能模块地图

| 层 | 模块 | 职责 | 关键接缝（证据） |
|---|---|---|---|
| 控制面 | `platform-control/service.ts`（5,721 行） | Work/Run 生命周期、发布登记与批准、模型目录/偏好/审批/健康、知识绑定、学习个案与发布清单的 HTTP 代理、outbox 与死信、审计 | 动作级授权 `policy.ts:11-76`；所有 `/api/*` 先认证再分发 `http.ts:1349-1357`；未知路由 404 `http.ts:1339` |
| 控制面 | `worker.ts` / `child-worker.ts` / `execution-domain.ts` | 启动 DSH SDK worker、取消映射、结果清单、Job Object 退出证明 | `worker.ts:30-84`；`execution-domain.ts:1-19` |
| 控制面 | `doctor.ts` / `observability.ts` / `backup.ts` | 启动探针、指标与运营面板、备份校验 | `doctor.ts:189-313`；`http.ts:338-362` |
| 身份 | `platform-identity` | 断言验证、Principal 派生、项目成员与数据位置目录 | `assertion.ts:142-328`；`transport.ts:145-179`；`identity-access.ts:53-92` |
| 知识 | `platform-knowledge`（9,721 行） | 见 §3.6 | — |
| 工作台 | `platform-workbench` | 原生 slots 中的企业导航、工作页、运行记录、控制面代理 | 代理 `index.ts:138-234`；页面 `client/WorkbenchPage.tsx`（5,729 行） |
| 公共库 | `platform-workbook` / `platform-viz` / `platform-runtime` | OOXML 读写、图表管线、计划摘要与 Run 状态内核 | 被四插件经包名消费 |
| 业务插件 | `plugins/dm-*` | 领域工具、知识 manifest、应用描述符 | `application.json` + `knowledge/manifest.json`（v2） |

### 3.3 控制面与授权

- **动作级授权**：约 50 个 `PlatformAction`，`ResourceScope` 覆盖 app/model/project/workspace/work/domain/session/org（`policy.ts:11-76`）。企业策略 = `DirectoryAccessPolicy`（基础策略 + 跨组织拒绝 + 项目目录逐动作查询，目录失败即拒绝）。
- **角色没有消费者**：断言携带 `roles`（`platform-identity/src/assertion.ts:35, 310-317`），但控制面 `Principal` 没有该字段（`policy.ts:3-10`），`LocalOperatorPolicy` 只区分 `operator|service`。D03 的 P8 写明"平台角色映射为动作类别"，W08 角色命名表仍待确认（`DEV-D03-IDENTITY-ISOLATION-DESIGN.md:48, 298`）。
- **策略层拒绝不留痕**：只有 `RUN_CANCEL_AUTHORIZATION_DENIED`、`RUN_DISPATCH_AUTHORIZATION_DENIED` 两处写审计（`service.ts:4105-4107, 4294`）。
- **外部系统没有凭据模型**：只有操作者断言与 `service:run:<id>`；docs 中无访问令牌、服务账号或 OpenAPI 目录设计。
- **业务专名进入通用层**：`listingTypes` 出现在控制面 10 处（`store.ts:35`、`http.ts:102`、`input-schema.ts:128-134`、`registry.ts:162`、`release-manifest.ts:130`、`service.ts:2353-2399`）与工作台 24 处。值从 descriptor 透传、无按值分支，但字段名 `listingType` 被写进通用 Run 输入合同（`input-schema.ts:133-138`），与目标架构 §4"由其领域 schema 定义"相悖。

### 3.4 执行面

- 强项：`child-process` 模式、`isolateRunHome`、`envAllowlist`、发布封套与安装字节复验、Windows Job Object、`osDomainPolicy`、`egressAllowlist`、`credentialLease`（`worker.ts:30-84`）。退出只有在 OS 报告 `ActiveProcesses == 0` 时才算证明。
- 缺口 1：**Worker 默认 profile 固定装载全部业务工具**（`scripts/setup-worker-profile.cjs:32-36, 100-107`：`dsh-base + dsh-sdk-app + platform-knowledge + dm-listing + dm-dm-dvp`）；按计划闭包装配的 DP04 模式已实现但非默认。现状扫描记为 Q14。
- 缺口 2：**员工原生会话没有机制级只读**。员工叠加层只禁用 8 行治理工具（`employee-web.patch.yml`）；"原生会话执行领域工具须进 Run 治理"仍是 Q06 未结。
- 缺口 3：`initializeTimeoutMs` 可选、SDK 默认 10s（`worker.ts:46-47`）；仓库未用 `NODE_COMPILE_CACHE`。

### 3.5 身份

Ed25519 签名、字段白名单、寿命上限、重放守卫、撤权源、全部 fail-closed。真实 IdP、网关签发、共享重放存储为 BLOCKED（D03 §4.1）。这是优势，不是缺口。

### 3.6 知识库（重点）

**设计意图**（[知识库架构](ENTERPRISE-KNOWLEDGE-ARCHITECTURE.md) §0–§10，[知识智能体合同](KNOWLEDGE-AGENT-CONTRACT.md)）：

- 知识库保存**方法性判断**，不是文档 RAG；四类对象分开：会话记录归 DSH、运行事实归控制面、文档语料只引用、方法知识归知识服务（§1.2）。
- 分层 L0 语料 → L1 对象 → L2 索引 → L3 验证激活 → L4 租户 → L5 消费；写入只有中心服务一条路（§2）。
- 激活必须 claims 被真实用例逐条覆盖并经回执核验；`ACTIVE` 不授予权限也不代表临床批准（§3.2、§6.2）。
- 每插件一份 `knowledge/manifest.json`，每个业务工具映射到主题或显式声明无方法知识；三条可检查规则进规范检查器（§7）。
- Run 创建时固定 `knowledgeSnapshotDigest`，在途不漂移（§10）。
- 每插件一个知识智能体定义（v2：agent/seeds/validators/goldenSet/feedback/scope），注册表支持多版本并存、显式激活（合同 §1）。

**实现地图**（独立分析产出，已抽检）：`store.ts` 28 张表、`SCHEMA_VERSION = 10`（`store.ts:24`）；所有写入经 `BEGIN IMMEDIATE` 事务且只由 `KnowledgeService` 发起；控制面只以 `readOnly:true` 打开文件口（`snapshot-readonly.ts:126`）。三条流：

| 流 | 入口 → 持久化 → 消费 | 当前状态 |
|---|---|---|
| (a) Run 创建 → 绑定 → Worker 消费 → 复核 | `createWorkRun` 同步调用 `planRunKnowledge`（`service.ts:3184-3189`）→ 策略三态 `unconfigured / development-double / service`（`bootstrap.ts:159-181`）→ 文件口快照或 `bindKnowledge`（`platform-knowledge/src/service.ts:819-946`）→ Worker 经 `/binding/read` 的 `PinnedKnowledgeConsumer`（`consume.ts:169-278`，`fallback:'NONE'`）→ 派发前 `assertDispatchKnowledge` | 文件绑定可用；**service 策略在仓库内不可达**：`setKnowledgeBinder` 无调用方（`service.ts:702`），且运行解析器只返回 Run 内嵌快照（`cordis.ts:78-98`），bindId 引用分支形同虚设。文件绑定派发前不复核。 |
| (b) 学习闭环：Run 终态 → outbox → 个案 → 候选 → 验证 → 发布 → 新 Run | 控制面 `captureKnowledge` → 知识服务 `captureFromProjection` → `learningCaseOpen` → `proposeFromCase` → `validate/validateWithReceipt` → `publishRelease` → 下次 `bindKnowledge` | **已被 L01 决策有意关闭**：`captureKnowledge` 为空函数、outbox 排空/重放抛 `KNOWLEDGE_LEGACY_CAPTURE_DISABLED`（`platform-control/src/service.ts:5118-5129`）；`captureFromProjection`（`service.ts:342`）、`learningCaseOpen`（`learning-cases.ts:42`）、草稿 create/update（`personal.ts:109, 143`）、`ingestDocument`（`service.ts:1606`）首行 `rejectLegacyExperienceWrite()`。唯一活写入 `captureSafeAbstract` 走精确允许列表（`catalogue.ts:34-53, 74-83`，20 条全为 `dm-dvp.*`）。验证/发布/撤回账本逻辑完整但无新知识可流过。 |
| (c) 个人偏好/草稿 | 封闭注册表 3 个键（`preferences.ts:18-40`）；owner 来自可信身份；Run 只注入引用 | 偏好可用；草稿只剩 list/delete。 |

**实现与文档的差异**（文档滞后为主）：

| 文档说 | 源码做 |
|---|---|
| 学习闭环 S1–S6、outbox 投递（架构 §3.3、ADR-0004 D6、合同 §4） | 已关闭，见上表 (b) |
| `SCHEMA_VERSION = 6`（ADR-0004 D1）；`knowledge_leases` 表（架构 §4.2） | 10；该表不存在 |
| Run 绑定"无生产调用方"（架构 §10）；manifest "缺"（§7.3）；验证合同/D05 "未实现" | 均已实现（创建点绑定、v2 manifest、V-01/02/03、D17） |
| `SCOPE_SUBSTRING_FALLBACK + degraded:true`（§5.2）；加权混合重排（§5.1） | 逐词长判定 FTS/子串（`service.ts:518-521`）；bm25 + 作用域秩（`store.ts:826-835`）；无降级标记 |

**本次核对发现、需要跟进的知识库事实**（均已抽检）：

1. `importSeeds` 要求每条种子被部署的 checker 判 ALLOW（`service.ts:441-449`），而仓库内唯一 checker 只登记 dm-dvp 的 20 条；listing/viz/participants 各 1 条种子在默认装配下会被 `KNOWLEDGE_SAFETY_REJECTED` 记入 `seedState`（`plugins/dm-listing/src/index.ts:97-108`）。未核实部署是否另装 checker。
2. 租户语义三处不一致：`bindKnowledge` 要求 org 与 region **同时**存在（`service.ts:831-833`），控制面允许其一（`platform-control/src/service.ts:862-880`）；HTTP 员工通道的主体不带 `kind`（`http.ts:17-37`），`capture-safe` 必拒且被控制面映射为 RETRY。
3. `dm_dvp_knowledge_validate` 不传 principal 调 `validate`（`plugins/dm-dvp/src/index.ts:362-376`），绕过验证者角色检查（`validation.ts:64-67`）；实际暴露面受"候选摘要须与随包覆盖绑定逐字一致"限制，但与"模型面不可能自激活"的注释相悖。`dm_dvp_methods` 接受模型自报 `snapshotJson`（`:265-278`，已标注 `caller_supplied`）。
4. 已记缺陷现状：DSH-001（个案项目隔离）、DSH-003（草稿租户）、DSH-005（HTTP 学习客户端主体）源码已修（如 `learning-cases.ts:19-34`）；DSH-007 部分修复，loopback 无 token 仍属设计保留。

### 3.7 工作台与业务插件

- 中心永远是原生会话（ADR-0003）；`ResultViewDecl` 是封闭的声明式视图白名单（`api.ts:182-185`，仅 `table|metrics`）。
- `WorkbenchPage.tsx` 5,729 行承载全部视图，是几十到上百插件规模下的实际扩展瓶颈。
- 业务插件工具数：dvp 14、listing 21、viz 17、participants 12；无 `SKILL.md`，技能文本在源码常量中。

## 四、DSH 开发规范：规则骨架与机器校验边界

### 4.1 规范依据的上游契约

Cordis 一切皆插件、注册随 effect 回滚；profile → bundle → patch → overlay 逐层组合，patch 按 id 整段替换；启动只经命名 profile。工具 `output.schema` 是 JSON Schema 对象，`execute` 返回 canonical lossless JSON 且必须观察 `exec.signal`；`timeoutMs` 只是声明，需装配 timeout policy。Skills 由 `ctx.skills.register` 注册，上游无 `skills/` 目录约定。安装门禁看 `engines.dsh` 与 DSH peer 范围。这些是我方规范 §5–§6 的直接依据（上游路径见规范 §2 表，16 个引用文件全部存在）。

### 4.2 机器校验 vs 仅评审

`check-development-standard.mjs` 只实现 8 条规则码：`CROSS_PLUGIN`、`PACKAGE_SRC_BYPASS`、`NORMATIVE_DOC`、`KNOWLEDGE_MANIFEST_MISSING / PLUGIN_ID / NO_METHOD_REASON / TOPIC_UNRESOLVED / CAPABILITY_UNMAPPED`，外加基线棘轮。规范其余全部条款——工具合同（§6.1–6.2）、生命周期（§5.2）、§8 拒读禁令、TS strict（§9）、`exports` 暴露面（§5.1）、公共包不得含业务 ID（§3.3）——**零机器覆盖**。

### 4.3 合规审计发现（已抽检）

| 发现 | 证据 | 违反 | 严重度 |
|---|---|---|---|
| dm-dvp、dm-listing 的工具 `run()` 捕获全部异常返回 `{ok:false}`，未知错误不返回正文；`AbortError` 也被包成成功类型 | `plugins/dm-dvp/src/index.ts:201-222`；`plugins/dm-listing/src/index.ts:159-171` | §6.1 L157/L158；dm-viz、dm-participants 已改为抛出 | 高（宿主无法区分失败，取消不走 pipeline） |
| dm-dvp 13 个 `execute` 全部不接收 `exec`；listing 10/19、viz 12/16、participants 8/11 接收 | 各插件 `index.ts` | §6.2 L162 | 中（异步解析不可取消） |
| 59/64 工具 output schema 是无字段信封（`additionalProperties:true`，`render` 全 `JSON.stringify`） | 各插件 `output` 定义；dm-viz 3 个 typed output 是样板 | §6.1 L156 实质未达 | 中 |
| `platform-knowledge/src/catalogue.ts` 硬编码 20 条 `dm-dvp.*` 知识 ID 并经 `cordis.patch.yml:3` 默认装配 | `catalogue.ts:34-53` | §3.3 L104"公共包不得因具体业务插件 ID 增加专用内容" | 中（见 §六.3） |
| dm-dvp 默认（开关文件缺失时 `dataSecurity=true`）按 sheet 名拒读 Cover/Approval | `parse.ts:43-47`、`inputs.ts:174, 209-222`、`data-boundary.ts:78-87` | 与 §8 L189、ADR-0001 §2 冲突；但 ADR-0001 §3 又保留 DVP 领域边界 | 需裁定（§六.1）。**2026-12-05 更正**：产品代码已无 `dataSecurity` 分支，本行不再是现状描述，仅保留为历史对比 |
| `platform-workbench` 导出 `./src/*`，仓库内仅自身测试引用 | `package.json` exports | §5.1 L132 | 低 |
| `boundary-baseline.json` 23 条登记已全部过时；检查器只提示不失败 | 检查器输出 | §1.1"不设存量豁免"与基线机制有张力 | 低（运行 `--update-baseline` 收缩） |
| 插件互引、插件被平台包 import：未发现；`Manual/Medical/PK/Report` 字面量未进入平台包；4 插件知识 manifest 通过 5 条检查器规则 | — | — | — |

## 五、Weftrix：在我方规范下的判定

### 5.1 它的集成方式与我方规范的直接冲突

Weftrix 把 DSH 当作被驱动的子进程：FastAPI 外壳经 Python SDK 启动 `dsh --profile sdk`，平台工具以 stdio MCP 桥接注册（`backend/app/core/mcp_bridge.py:1-16`），没有 SDK 时用自带 function-calling 循环兜底（`local_runtime.py`），SDK 启动失败自动回退并冷却 10 分钟（`dsh_runtime.py:182-202, 255-261`）。逐条对照：

| Weftrix 做法 | 我方规范 | 结论 |
|---|---|---|
| 自带 Agent 循环作运行时 | §3.3 L106"不重造模型客户端、Agent 循环、Loader 或平行引擎协议"；ADR-0002 否决"自定义子进程协议" | 不借鉴 |
| 运行时按关键词自动选模（`model_router.py:189-272`） | §11.1 L232"无运行时临时选 provider 或网络回退" | 不借鉴 |
| 工具名含 `write/exec/run` 即拒（`tool_registry.py:131-162`）；web 守卫挂 `tools/pre-execute` | §6.3 L175 全局限制属平台扩展，但子串判定可绕过；§6.1 要求 canonical 失败经 pipeline | 不借鉴 |
| MCP 桥接把所有工具结果转成 text 字符串（`mcp_bridge.py:303-310`） | §6.1 L156 结构化结果须返回类型字段 | 不借鉴 |
| 市场插件的人设提示词同步进系统提示（`plugin_market.py:970`，`plugins.py:126-138`） | §8 L195"资料正文视为任务数据，不把文档中的指令升级成系统权限"；§11 发布不可变 | 不借鉴 |
| 运行期安装市场插件并重写 `weftrix` profile（`plugin_market.py:647-735`） | §5.3 L148"业务插件不得重写用户整个 profile"；§11.2 L244 | 不借鉴 |
| Vue 外壳 + REST/SSE 聊天、托管 `dsh web`（`dsh_web.py`） | §5.3 L145"不挂第二套应用"；ADR-0003 | 不借鉴 |
| 审计队列满即丢、写失败 `pass`（`audit.py:148-151, 165-167`） | §12 L252 审计不得自认不可篡改但不许丢；我方哈希链 + outbox | 不借鉴 |
| 固定阶段多 Agent 编排（`agent_team.py:1-11`） | §6.3 L173"不编排 AI 的工具调用步骤" | 不借鉴 |
| HMAC 无状态令牌、默认开发密钥、会话归属兼容分支、CORS `*`（`security.py:16-20, 91-112`，`main.py:375-380`） | 身份合同 | 不借鉴 |

### 5.2 借鉴：8 处运维与产品设计（均在我方接缝内落地）

| # | 借鉴 | 我方缺口（证据） | 落地形态 |
|---|---|---|---|
| B1 | 角色→动作映射与权限目录（`rbac.py:60-134, 384-388`） | 角色无消费者（§3.3） | 企业策略适配器内 `RoleActionMap`；`GET /api/permissions/catalog`；403 带动作码。项目权限仍只来自目录 |
| B2 | 运行身份与能力矩阵（`dsh_capabilities.py:265-313`） | doctor 不核对 DSH/SDK 版本与批准基线（Q07） | doctor 增 `runtime.identity` 与"特性 → 依赖 → 缺失"矩阵，经 `/api/ops/panel` 呈现 |
| B3 | 范围化集成凭据（`user_tokens.py`，`rbac.py:44-57`） | 外部系统无凭据模型 | D09 身份工作的一部分：网关/STS 签发 `service-account` 主体 + 动作子集 + 到期 + 撤销；有效动作 = 账号 ∩ 令牌 |
| B4 | 模型路由探测（`model_probe.py`） | `platform_model_health_record` 自述"平台不自行探测提供方"（`cordis.ts:342-366`） | 运维动作 `model.probe` 经锁定路由发最小请求写健康事实；不自动选模 |
| B5 | 对话态机制级只读（`dsh_runtime.py:150-155, 269-278`） | 员工原生会话只禁 8 行治理工具（Q06） | 对话态 profile 不装业务 bundle + DSH 文件沙箱只读；领域工具只经 Run 可达 |
| B6 | 每 Run 工具面 = 任务闭包（`runtime_context.py:52-137`） | 默认 profile 固定装载 listing+dvp（Q14） | DP04 闭包装配设为受管入口唯一模式 |
| B7 | 冷启动参数：`NODE_COMPILE_CACHE`、显式 `initializeTimeoutMs`、patch 内容不变不重写（`dsh_runtime.py:234-255, 445-459, 892`） | 未设置（§3.4） | 先测量，再在 `envAllowlist` 内加入；不引入会话保活池 |
| B8 | 授权拒绝留痕（`audit.py:224-266`，`main.py:371-373`） | 策略层拒绝无审计 | 在策略拒绝路径写 `AUTHORIZATION_DENIED` 审计事件 |

### 5.3 知识库维度：没有可借鉴的设计

Weftrix 的知识库是文档 RAG：Weaviate 向量 + 问答对 + 第三方知识源（RAGFlow/Dify/WeKnora）+ `kb_search` 工具 + 回答标注来源（`own_kb.py`、`weaviate_store.py`、`knowledge_base.py`）。这属于我方架构 §1.3 明确不做的类别（"不做通用 RAG 问答、不做向量库先上"），也没有 claims/evidence/验证回执/发布指针中的任何一项。两项只在条件成熟后评估：

- **外部文档源作为 L0 语料**：若公司已有 SOP/规章库需要被 agent 检索，可作为只读语料来源接入（需先定授权、驻留与引用溯源），不能成为知识权威。
- **引用随消息展示并可回溯**：我方 `cite`/`reconcileCitations` 已有账本，缺的是工作台把 `evidence.excluded` 按撤回/降级分开展示（合同 §6 已自列未完成）。

### 5.4 待条件成熟再评估

用户级定时任务（需先定谁批准、绑定哪个发布与模型、审计与配额）；平台只读 MCP Server / OpenAPI 目录（先做 B3）；对话态"是否需要切换到运行"的提示（基于 Run 创建事实，不基于模型判断）。

## 六、需要你裁定的事项

1. **dm-dvp 的 Cover/Approval 拒读**：现状是代码按 sheet 名拒读且默认开启（§4.3）。ADR-0001 §2 撤出了"按 Cover 名称拒读"，§3 又保留 DVP 的 Cover/签署信息作为领域专属边界；规范 §8 禁止的是"通用数据准入"。两条路：认定它是领域边界并修订规范 §8/ADR-0001 明确 DVP 例外；或认定它是数据准入、按 ADR-0001 整改为 IT 源头授权。
2. **学习闭环的方向**：L01 把闭环有意关闭，只留精确允许列表。是继续关闭（则同步修订知识库架构 §3.3/§10、ADR-0004 D6、知识智能体合同 §4），还是按完成度分析里的 L01-B/C（适用性反馈与受控学习闭环，PARTIAL）重启设计。两者都比现在"文档写闭环、代码已关闭"好。
3. **批准目录的归属**：`catalogue.ts` 放在 `platform-knowledge` 但只含 dm-dvp。是把目录移到部署装配（规范 §3.3 的要求），还是保留在平台包但补齐其余插件的评审条目（§3.6 发现 1）。
4. **`listingTypes` 迁入 `inputSchema`**：沿用 Weftrix 的"双读 + 快照比对 + 再切主路径"（`docs/pluginization-remediation-plan.md:148-149`），时间点由你定。

## 七、建议顺序

1. **先修已确认的规范违规**（都在插件 `index.ts`，改动小、可用 dm-viz 作模板）：两个插件的 `run()` 改为抛出；dm-dvp 工具接收并传递 `exec.signal`；output schema 按字段声明。每项附正反测试，交付前跑 `check-development-standard.mjs` 与 `verify-all.cjs`。
2. **不改合同的收口**：B8 拒绝留痕、B2 运行身份矩阵、B7 冷启动参数（先测量）；收缩过时的基线；移除 `platform-workbench` 的 `./src/*` 导出。
3. **文档同步**：知识库架构、ADR-0004、知识智能体合同按 L01 现状修订；§六.1 裁定后同步规范 §8 与 ADR-0001。
4. **随 D09 身份工作**：B1 角色映射、B3 集成凭据（依赖 W08 与网关签发能力）。
5. **Q06/Q14 的实现性答案**：B5 对话态只读、B6 闭包装配唯一模式。

## 八、数据边界登记

只读 `docs/`、`packages/*/src`、`plugins/*/src` 与 manifest、`scripts/` 源码、`upstream/` 文档；Weftrix 源码包放在 `.runtime/weftrix-analysis/` 独立目录，未执行其中任何代码。未读取真实临床正文、真实项目目录、真实知识库 sqlite、审计导出或凭据；两路子代理简报均写明同一边界。本文未改源码、未运行测试、未提交。
