# 企业临床 DSH 智能体平台架构设计

> **代际标注（2026-12-09，ENG-02）**：本文是第 3 代历史架构文档，已被现行架构取代，只作专项输入与溯源，不再是架构入口；与现行架构冲突时以下列单一入口为准。现行架构单一入口：[DSH 知识 AI 智能体平台 · 架构核心设计（2.1 开发定稿）](clinical-doc/01-系统架构设计.md)，配套[详细需求说明书](clinical-doc/02-详细需求说明书.md)与[详细开发计划](clinical-doc/03-详细开发计划.md)。
<!-- doc-generation: role=superseded; generation=3; entry=clinical-doc/01-系统架构设计.md -->
<!-- 代际：G3；已由 01-系统架构设计.md 取代；现行入口：clinical-doc/01-系统架构设计.md -->

**版本：评审稿 1.1 · 2026-11-26。** 本文面向产品、临床业务、平台工程、IT/安全和 QA，回答如何把项目中训练成熟的 DSH 能力，按范围逐步交给员工使用。本文是本次评审的入口和补充设计，不覆盖既有文档，也不是运行合同、试点授权或生产批准。开发规范、已批准 ADR 和专项合同继续有效；本文新提议须经相应责任方确认。

## 1. 结论与范围

**保留 DeepSeek Harness 作为唯一 Agent 运行底座；公司建设的是“可验证、可授权、可回退的临床能力发布平台”，不是第二套聊天引擎。** 员工看到的是项目、场景和成果，不是待安装工具包。把“插件训练成熟”落到一个具体可复验的组合：某版本能力、某适用场景、某项目与人员范围、某风险等级、某模型路线、某组知识和验证证据。安装了插件并不意味着该组合获准使用。

- **产品形态**：原生 DSH WebUI + 企业工作台插件。中心永远是原生 Chat；企业左栏负责导航和应用发现，右栏负责运行、来源、成果、QC 和下载。旧 ESM 应用可维护历史只读兼容，不扩建第二套对话。
- **部署形态**：以模块化控制面、受管 DSH 执行域、区域内唯一知识写者为主。目录可以容纳上百插件，不把全部插件装进每次运行，不按插件数量建服务或数据库。区域隔离是部署边界，不由 UI 语言决定。
- **训练形态**：默认做提示词/Skill、工具、知识和评测四类改进，不做权重微调。将项目内经确认的裁定与可跨项目发布的方法分开。独立验证、知识技术激活、向员工开放、某个成果获业务批准各有自己的事实。
- **第一阶段**：先完成一个受限的端到端纵向切片，再扩到第二类业务和第三种插件形态。建议用一个 DVP 候选检查场景跑首条真实证据链、用一个 Listing 类型验证换批和独立 R 复跑；此建议不授权使用真实项目资料，也不缩减现有双应用试点的适用门槛。
- **公司输入边界**：采用已提供的药研/临床业务插件化、项目训练、分批员工开放、国际化和统一工作台要求。尚未提供或核定的组织负责人、区域清单、真实授权系统或临床 SOP 不凭架构稿补造。待确认项见 §8。

## 2. 当前平台：可复用的能力与未闭合的接缝

本轮静态复查外层 HEAD `5e695966446546621900ef243d0f9300eee6211f`，且存在既有未提交实现和设计文档；引用的是**观察时工作树**，不等同于该提交的发布制品。上游独立 checkout HEAD `9c2670d3bce5275e0d1610272958121af87787bb`，根 manifest 显示 `0.2.2-rc.5`；本地未检出该 HEAD 的精确 tag，以 commit 和包版本标识本轮证据。只读源码、配置声明和工程/架构文档，没有读取临床正文、凭据或运行缓存。

### 2.1 插件、包及运行面的盘点

| 面 | 已观察到的实现 | 边界及风险 |
|---|---|---|
| Listing | [应用描述](../plugins/dm-listing/application.json#L2) 声明 `ec.listing` 与 Manual、Medical、PK、Report 四类；[Host 入口](../plugins/dm-listing/src/index.ts#L49) 注册领域工具、Skill 和验证套件；有 Client 贡献。 | PK 方法保留为领域内部能力，不进入顶级目录；员工发布粒度是已验收的具体类型，不是整个 Listing 包。 |
| DVP | [`ec.dvp` 应用描述](../plugins/dm-dvp/application.json#L2)；[Host 接线](../plugins/dm-dvp/src/index.ts#L118) 提供知识、验证器、Skill 和工具；有 Client 贡献。 | 从输入生成或修改的是候选；规则来源、业务 QC 与批准单独记录，不沿用 Listing 类型。 |
| 参与者档案 / 图表 | [`ec.participants`](../plugins/dm-participants/application.json#L2)、[`ec.viz`](../plugins/dm-viz/application.json#L2) 各有描述及 DSH 工具/Skill（[档案](../plugins/dm-participants/src/index.ts#L125)、[图表](../plugins/dm-viz/src/index.ts#L115)）。 | 可用作扩展性第三形态测试；目录可发现不代表已进入真实员工 Worker 闭包或具备跨源数据权限。 |
| 公共包 | `platform-runtime` 管计划与状态，[control](../packages/platform-control/README.md) 管目录/运行/工件/审计，[identity](../packages/platform-identity/README.md) 管共同身份合同，[knowledge](../packages/platform-knowledge/package.json) 管知识服务，[workbench](../packages/platform-workbench/package.json) 管原生界面，[workbook](../packages/platform-workbook/package.json) / [viz](../packages/platform-viz/package.json) 是公共库。 | [control 装配](../packages/platform-control/src/bootstrap.ts#L13)仍相对穿入 knowledge `src`；部分公共 exports 仍指向源码，开发目录可跑不等于仓库外独立发布。 |
| 原生入口 | Client 注册 [sidebar/main slots](../packages/platform-workbench/src/client/index.ts#L102)，在工作页以 [SessionProvider](../packages/platform-workbench/src/client/WorkbenchPage.tsx#L3457) 保留原生会话；[Host 前缀代理](../packages/platform-workbench/src/index.ts#L137) 把企业操作转给控制面。另有[旧 ESM 应用](../apps/enterprise-workbench/README.md)。 | [浏览器提交观察器](../packages/platform-workbench/src/client/submission-observer.ts#L1)按原生持久 `user/message` 关联记录，**是事后对账，不是执行前授权**；不能拦住共享 Web Host 上的领域执行。Worker 运行的 Session 也不能假定在 Web Host 对话目录中可发现。 |
| 本地形态与模型 | [启动脚本](../scripts/start-all-services.ps1#L70)区分原生 WebUI（3095）、控制 API/旧应用（3096）、本机 WorkMate 模型桥（8788）。[发布生成器](../scripts/workbench-deployment.cjs#L92)另生成模型路由。 | 端口是开发配置，不是部署证明。生成器的主/附加路由都明确写 `anthropic-messages`，不能假设它能生成当前 OpenAI 兼容桥所需路由；也不能用桥接单端点成功替代 DSH→适配器→工具往返验收。 |

### 2.2 较旧扫描应如何解读

[11-25 静态扫描](DSH-PLATFORM-CURRENT-STATE-AND-CODE-SCAN.md)保留历史原样；以下以当前源码为准。[开发计划 §7.2](DSH-PLATFORM-DEVELOPMENT-PLAN.md#72-b1-工程批次实施状态2026-11-26)列有本地合成验证结果，是既有记录，不是本稿重新跑出的结果。

| 关口 | 现在看到什么 | 仍不能声称什么 |
|---|---|---|
| DP03 制品 | [受管子进程入口](../packages/platform-control/src/child-worker.ts#L178)要求完整路径声明（显式开发替身例外），[核对函数](../packages/platform-control/src/artifact-verify.ts#L28)拒绝缺目录、漏声明或 `lib` 摘要不符。 | [生成器摘要](../scripts/workbench-deployment.cjs#L53)包含一个 commit 字段、profile 名称/列表、profile patch 和扫描应用的 `lib`。**字段目前不是实际引擎 commit**：[查询路径](../scripts/workbench-deployment.cjs#L13)为 `upstream/`，本轮 `git rev-parse` 实测返回外层公司仓库 `5e69596…`，而实际引擎 checkout 在 `upstream/deepseek-harness-git/`、HEAD 为 `9c2670d…`。摘要也未覆盖实际引擎及 SDK 字节、完整包/依赖锁、所有有效 overlays、实际模型配置字节；不能被注释中的 “lock” 描述替代，仍有无关应用改变公共摘要的耦合。 |
| DP04 装配 | [闭包解析器](../packages/platform-control/src/assembly.ts#L82)从已解析计划选择匹配的 provider；[profile 生成器](../scripts/setup-worker-profile.cjs#L59)可写对应 bundle 清单/闭包证据，默认仍是 Listing+DVP 基线。 | 这是确定性配置生成，不是制品安装、按实际能力自动派发与运行前完整重验的闭环。闭包摘要包含 `planDigest`；上游计划若仍使用全目录运行摘要，“无关插件升级不影响发布”不能只凭该函数证明。 |
| DP05 身份 | [Ed25519 签名断言验证器](../packages/platform-identity/src/assertion.ts#L224)存在，控制 HTTP [支持注入 authenticate](../packages/platform-control/src/http.ts#L241)。 | [本地 CLI](../packages/platform-control/src/api-cli.ts#L141)仍传入固定 Principal；知识 HTTP 的[通道身份适配](../packages/platform-knowledge/src/http.ts#L14)依赖可信上游，Bearer 甚至可不配置，不能直接作为员工入口。断言的撤权源在源码中仍是可选配置；签名代码不等于 SSO、逐请求授权和撤权已接通。 |
| DP06 执行域 | [受管生成分支](../scripts/workbench-deployment.cjs#L113)选择 child-process、独立 Run home 和白名单；[子进程](../packages/platform-control/src/child-worker.ts#L198)支持独立 home、挂接 profile 和环境筛选。 | 选项未设置时仍可共享 home 或继承环境；连接到 profile 的 junction/symlink 本身不提供只读 ACL。当前白名单仍以配置变量名透传，不等于按 Run/模型授权签发短期凭据。生成配置还设 `requireArtifacts: false`（[部署配置](../scripts/workbench-deployment.cjs#L201)），试点不能照搬为交付场景默认值。 |
| DP07 运行 | [派发](../packages/platform-control/src/service.ts#L2841)按确切 runtime 摘要选执行器；先检查 `QUEUED`/revision 并争用持久 claim，再记录尝试与 fencing 后派发。已有输入投递、结局不明和显式对账设计。 | 槽位/租约不是“外部动作恰好一次”；期限、Host 崩溃、进程树仍活跃、旧执行回报等须在目标环境验证。不由收到输入回执推导业务成功。 |
| DP08 原生宿主 | [员工 patch](../packages/platform-workbench/employee-web.patch.yml#L13)已经声明禁用默认侧栏、插件管理、schedule、goal 和 HMR 等行。 | 文件存在不证明已加载、覆盖实际行、API/会话已按员工鉴权，或执行域已安全。Web 业务路径、运维入口、SDK Worker 都需要各自证明。 |
| DP09–12 学习 | [控制装配](../packages/platform-control/src/bootstrap.ts#L61)可走交互 HTTP，但 Run 仍由本地 SQLite 文件绑定；[Cordis Resolver](../packages/platform-control/src/cordis.ts#L78)在同宿主注入，[知识服务](../packages/platform-knowledge/src/service.ts#L537)按绑定检索；[outbox](../packages/platform-control/src/service.ts#L3278)已有捕获。 | 不等于跨 home/跨机绑定。`PENDING_ANALYSIS` 不是蒸馏产出；[跨进程验证合同](PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT.md#L3)明确记载独立执行器身份、租约和可信回执尚未完成。 |
| 工程与运维 | [聚合入口](../scripts/verify-all.cjs#L64)覆盖规范、目录、知识、装配与包级检查；[CI workflow](../.github/workflows/verify.yml)有验证配置。 | 仍需干净安装、跨平台和远端合并门禁证据；无目标环境的恢复、容量、实时模型和临床 QC 数据，不能用本地合成绿色替代。 |

## 3. DeepSeek Harness 设计意图与公司边界

| 锁定源码给出的机制 | 对公司设计的直接推论 |
|---|---|
| [上游 README](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/README.md#L5)明确以 Cordis 实现 everything-is-a-plugin，且处于 Developer Preview；[架构文档](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/docs/architecture.md#L7)明确可替换服务、类型化事件、随 Context 撤销的注册。 | 领域用 Host 插件提供工具/Skill/配置，Client 通过公共 slots 注入。自有连接和 disposer 随 Context 清理；不要 fork Agent loop、侵入 DOM 或引用上游私有组件。上游升级要逐版验证工具、配置、会话、Client 与安装五类契约。 |
| [启动组合](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/docs/architecture.md#L13)：profile 有序叠 bundle、profile patch、home patch、命令行 overlays，row 的 config 整段替换。Web 是交互宿主，headless 是一次性入口，SDK 是 stdio JSON-RPC，`sdk-minimal` 并不叠相同 base。 | 固定有效配置和只读制品，不只锁一个 profile 名称。沿用原生 Web 接交互、公开 SDK 接受管执行；headless 可用于一次性工程验证，不当长会话 SDK 服务。禁用行、动态加载与安装兼容性用目标宿主实证。 |
| [Turn/Step 与事件](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/docs/architecture.md#L67)分开持久会话事件、实时 Agent/工具事件；每步装配模型路线与工具 schema，从日志重建请求；[工具合约](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/core/tools/README.md#L61)把注册、实际执行和取消视为不同职责。 | 给 Agent 目标、获准资源、可用专业能力、验收标准；不在平台或提示词里规定工具调用顺序。保持日志权威不复制一份可写 Chat。工具不可见、前端不显示、不等同于执行时拒绝或 OS 隔离。 |
| [SDK 客户端](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/sdk/client/README.md#L104)明确 prompt 只返回排队确认；[限制](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/sdk/client/README.md#L183)区分等待超时、运行时停止和回调清理。 | 控制面追加的是企业业务事实：输入是否消费、Run 所有权、产物封存、审批与撤权；不能用模型答完、根 idle、SDK 超时或连接断开推导成功/取消。 |

上游明确提供的是**组合式执行与扩展接缝**，不是企业多租户授权、地区数据政策或临床交付标准。公司应围绕原语加外层治理，而不是修改原语去表达某一个临床流程。[已有上游专题](DSH-PLATFORM-HARNESS-DESIGN-INTENT.md)继续保留配置和生命周期的详细证据。

## 4. 目标架构与运行合同

```text
员工 ── 企业身份入口 ── DSH 原生 WebUI + 工作台插件
                            │ 目录 / Work / 已授权成果；原生 Session 关联
运维 ── 独立管理入口 ────────┤（隔离管理权限，不共享员工可写 profile）
                            ▼
                    区域控制面（模块化） ◄── 项目/数据授权 API、身份及撤权事件
                    目录发布 / Work-Run / 调度 / 输入账 / 工件 / 审计
                       │                  │                  │
          批准制品 /   │                  │ 固定知识、学习投影   │ 工件修订、QC
          有效装配锁   ▼                  ▼                  ▼
                   受管 DSH 执行域 ◄── 区域知识服务（唯一写者）   受控成果存储
                   SDK / 领域插件          │                     独立业务复核
                   项目授权资源            ▼
                   区域模型路由         独立知识验证执行域
```

### 4.1 发布单元、所有权和执行序列

- **六个独立概念**：`PluginPackage` 是技术包，`Capability` 是版本化工具/服务契约，`Application` 是纯数据入口，`ApplicationRelease` 是批准的不可变发布，`RuntimeBundle` 是能验证的部署组合；`Scenario` 是用途和适用性，**建议先作为可版本化发布描述**，不急于另造引擎或一张万能表。一个应用可用多个 capability；多应用可复用 provider。平台只认识合同，领域风险、模板、工具和业务诊断归插件。
- **发布时**：登记源码与构建身份 → 解析唯一 provider 和传递依赖 → 生成可重算 `RuntimeBundle` 清单 → 形成 `ExecutionPlan` 与 `ApplicationRelease` → 将场景、输入/输出 schema、Skill、知识策略、模型可选集合、路由版本、QC 和评测证据与确切发布关联。制品清单包括引擎、SDK、Adapter、包文件、依赖锁/制品、bundle 顺序、有效配置层、R/原生依赖标识和部署限制；记录环境差异，**不放密钥**。运行闭包摘要只含该闭包的有效成分；区分发布批准和实际执行宿主再次核验。模型版本无法固定时如实记录 provider 版本可见范围，重走影响评估，不伪装确定复现。
- **准入时**：Work 保存业务目标和原始发布绑定；每次创建 Run 冻结发布、输入批次、模型路线与选项、知识引用、工作区及授权证据引用。当前项目成员、场景权限、数据和驻留政策重新校验；目录或旧 Work 不扩大授权。请求重试用明确幂等键；绝不以副作用不明时的自动重发补偿。
- **执行时**：控制面按 `runtimeBundleDigest` 选已预检执行器，按 Run 使用授权身份、可写工作区和 home，加载只读批准制品。Agent 仍用 DSH 原生能力和实际诊断自主规划、读取获准资料、运行及修正 R。平台记录 `Work → Run → launchId/fence → engineHomeId + Session/事件 → ArtifactRevision`，不把浏览器呈报当作权威；知识和审计另有真源。
- **结束时**：区分已记录、已接纳、已消费。依据[运行合同](PLATFORM-RUN-LIFECYCLE-CONTRACT.md#5-run-完成屏障)结算输入、后代与待交互/唤醒、退出和工件封存，再写技术终态。取消不是回滚；外部写入或进程结局不足记 `UNKNOWN`，先对账。批准绑定具体工件修订，换批或重跑生成新修订，不继承旧 QC。对账恢复与重跑不要合成一个按钮：ADR-0002 与现行运行合同关于非终态同 Run 恢复的表述需正式协调，未授权前不开自动恢复路径。

### 4.2 交互与批处理：先封闭双执行域，不牺牲原生体验

| 时段 | 原生工作台行为 | 约束与出口 |
|---|---|---|
| 开发及首期受限试点 | 原生 Chat 保留对话、准备和交互体验；正式项目资料计算/成果执行通过受管 Run，运行状态与成果在右栏呈现。 | 仅在共享 Web Host 上不暴露可旁路执行的真实项目数据、模型出口和领域/通用执行权限时成立。前端拦截、事后提交观察器和目录隐藏均不能作为授权依据。原生会话拿不到某个 Run Session 时明确显示不可载入，不能改绑到无关会话或假造 transcript。 |
| 员工正式交互目标 | 同一原生 Chat 可直接在受管执行域内处理业务，保留流式响应、steering、取消、问答、附件和刷新/重连能力；SDK 批执行继续独立。 | 优先验证公开 DSH Host/Client 能否按 actor/project/Work/Run 路由并保证唯一写 owner；若不能，验证独立受管 Web Host 的可运营性。不得让 Web 与 SDK 同写一份会话；公开接缝不能满足就保留首期分流、不开集中原生业务执行，不造私有兼容协议。 |

主责边界：企业网关签发/校验可信主体并控制路由；控制面决定放行并核对状态；受管宿主落实真实权限，原生 SDK 操作限在各自所有域。测试要证明直接连接、非 owner 问答、换 Session 和项目撤权都无法绕过，与本机“看起来正在聊天”是不同证据。

## 5. 项目训练、知识治理、员工开放

### 5.1 一个训练循环，而不是一个自动学习开关

| 改进对象 | 具体动作 | 最小验证 |
|---|---|---|
| 场景、提示词与 Skill | 提炼项目目标、可选方法、输入角色、边界、反例和可解释输出。 | 同输入的基线对照；未明确条件不编造；不通过提示词强制固定工具顺序。 |
| 工具与数据适配 | 把重复手工操作变成类型化工具；领域插件提供格式解析、检查和专业反馈；若是可复用基础能力则进入公共包。 | 源到输出的核对、边界/异常输入、独立复跑、取消和变更回归。 |
| 知识 | 保存来源、适用条件、反例、claims 与版本；一插件一知识智能体/命名空间，共用受管区域服务，不是一插件一数据库。 | 固定引用可复验、范围隔离、独立验证回执；撤回后不允许继续取正文，不静默换成新版。 |
| 场景评测 | 冻结可解释指标、测试输入、黄金集和独立项目/样本留出集；保留失败和未知分母。 | DVP 核对规则条件、来源、阈值/单位、缺失不编造；Listing 核对键、批次、规则命中、边界、独立 R 复跑。知识评估在同模型/同输入/同预算下比较 B（无知识）与 K（固定知识），分别核对召回、可证实采用和结果变化。 |

权重微调仅在多个独立项目出现同类错误、证实正确知识已被检索与采用、工具/知识/配置改进仍不足、数据权利与区域政策获批时独立立项；预先冻结留出集、收益门槛和模型回退。不把真实项目正文、员工会话或项目专属常量默认作为训练语料。

### 5.2 从项目经验到正式消费

`受控 Run/QC 事件 → 持久 outbox → 分析任务 → 候选或有理由不产出 → 独立验证回执 → 技术 ACTIVE → 受众发布 → 新 Run 固定消费 → QC 和收益反馈`。

- 分析任务须有负责人、状态、来源、幂等键和超期告警。项目裁定默认只属于该项目。需推广时新建一个去项目化方法修订，明确适用 EDC/场景/地区，再证明和发布；不能把原项目修订原地提权。
- 普通 Agent 可提交候选，不能授予自身激活/发布权限。独立执行器使用专属身份与绑定 request/epoch 的回执；空覆盖、自报通过、绑定错误、验证器变化后的旧证据均不能自动激活。验收未达时可保留标注用途的候选/参考，不阻挡普通授权开发。
- 先把当前 `snapshot-readonly` 与交互 HTTP 的分裂收敛为**中心服务生成固定绑定 → 控制面原子关联 Run 和引用 → Worker 按可信 Run 引用读取**。网络阶段不放在本地 SQLite 事务里：先取得有版本/时效的绑定，Run 提交保留确定引用；失败走幂等补偿或待处理，派发复核当前授权。Worker 不得用自己的 `DSH_HOME` 临时库、最新活库或客户端快照替代；获准不消费知识的场景要显式声明。迁移只保留一个当前写者，先备份/对账/只读比对，再切换；回退也不能复活已撤回正文。
- 历史 Run 的来源不暗换；撤回或撤权立即影响后续取用，新 Run 不再带已撤回来源。对已经读取、产生工件或已外发的影响留证并复核，不宣称能追回既有上下文。知识命中、技术激活、受众发布、工件 QC/临床批准是四种不同状态。

### 5.3 开放的是获准用途和组合，不是安装状态

以 **插件版本 × 场景 × 项目 × 人员权限 × 风险等级** 为基本准入组合，再核对不可变发布、区域、模型出口、数据授权/有效期和封禁状态。服务端对目录、深链接、会话、输入/答复、派发与工件下载分别判定。普通旧版本退役可禁止新使用；紧急封禁还要停止新交互、撤销凭据、监督在途退出并登记影响。普通回滚只切换**新工作**的默认指针，旧引用和审计保留，继续执行重新校验当前授权。

试点开放由合成/公开演示 → 获批项目与指定员工做内部草稿/交付候选 → 独立 QC 后扩大同场景人员 → 再扩大场景、地区和风险范围。外发、正式临床决策支持或不可逆动作首期不开放；不得把人工临床复核降成模型文本，也不为正常授权读取和普通 R 开发新增逐步审批。

## 6. 安全、国际化、运营与工程规模

| 主题 | 默认设计及验收因果 |
|---|---|
| 身份与项目数据 | SSO/项目目录和数据 API 是授权源；内部服务校验受众、来源、有效期、重放和撤权；客户端传来的 ID 只是资源引用。部署限制、目录挂载、区域网络、执行身份、密钥、资源预算与进程树监督一起构成隔离，目标 OS 实测。业务插件不重建身份系统、不按文件名/Sheet/资料类别拒绝获准读取。 |
| 模型与区域 | 企业模型目录保存 provider、adapter/API 类型、模型、限额、版本可见性、可用地区/项目和数据留存政策。员工可在获准且通过场景评测的集合中选择，Run 锁定其选择；故障不静默切到外区或未获准模型。开发适配桥不是企业数据出口，须先证明服务身份、会话隔离、模型/工具调用兼容、撤权、留存和可运维性。 |
| 国际化 | 用稳定 ID 脱离翻译；界面 locale、资料语言、业务术语、检索语言、时区和区域分别建模。源文与证据坐标保留；日期和单位以明确 canonical 值保存，再按 locale 显示。区域内放置执行、模型出口、知识、工件、日志和备份；跨区只迁移获准制品/去项目化方法，不默认跨区多活或正文同步。 |
| 运行、QC 与审计 | 从成果摘要可反查输入修订、发布、模型/知识、实际执行、业务 QC 和批准。一条平台审计引用可定位 DSH 权威事件，不默认复制对话正文；诊断按归属授权，留存和备份按区域政策。分别监控队列年龄、启动/执行时延、UNKNOWN、结算失败、封存率、实际模型用量、候选积压、QC 缺陷及撤权时效。没有数据时用 `UNKNOWN/NOT_RUN`，不把 token、失败或预算缺失填零。 |
| 工程供应链 | 建议确定一条内部发布路径：显式依赖 DAG、CI 构建可安装不可变包、公共命名导出、仓库外安装与锁定版 DSH 检查。`link:` 仅用于授权开发；不留错误兼容层。检查器覆盖 plugins、packages、scripts 的边界。宿主/运行基础升级在隔离候选环境验证，运维不得用就地重建影响活服务，也不得以本地日志代替 Git 远端门禁。 |
| 性能和演进 | 先冻结真实负载画像：以 100/200 合成目录项与真实闭包样本分别压测目录/索引、工具 schema 大小、加载与执行；另测各组织队列公平性、每域并发、工件体积、短词多语言检索、写入竞争、恢复与花费。规模化后只按观测拆分：共享持久化/队列取决于并发与故障恢复，第二区域取决于驻留和业务需求，向量检索取决于黄金集/负载证据。首期不建通用工作流引擎、插件市场、向量集群或每插件微服务。 |

GxP、电子签名与数据驻留合规须由实际用途和适用制度判定。源文件完整、日志存在或安装成功均不自动构成此类声明。较详细的负向矩阵见[安全、数据与临床治理](DSH-PLATFORM-SECURITY-DATA-AND-CLINICAL-GOVERNANCE.md#6-最小负向验收矩阵)。

## 7. 实施顺序与可证伪出口

下列出口都是**拟验收**。工作包编号延用 [DP01–DP16](DSH-PLATFORM-DEVELOPMENT-PLAN.md)，不重复另建实施计划。阶段可并行准备，安全和业务前置门槛不能用后阶段演示冲抵。

| 顺序 | 聚焦范围 | 不满足就不向下一阶段放行 |
|---|---|---|
| A · 冻结一个候选 | DP01–04/13：隔离候选快照，建立公共依赖图，收口制品封套与按计划闭包装配，保留两种真正业务形态。 | 同候选在批准宿主能干净安装并按摘要装配；篡改引擎、依赖或有效 patch 被拒；修改无关插件不改变该发布；冻结报告绑定候选。 |
| B · 建立可信执行 | DP05–08：IT 身份/项目 API、治理 profile、系统隔离、原生会话 owner、派发与监督。 | 两员工/两项目在目标环境隔离；获准读与 R 工作正常；模型路由和权限真实可证；撤权、中断、崩溃/重启、重复派发、换 Session 实测。只证实“停止请求已发”不得填“已停止”。 |
| C · 跑通受控学习 | DP09–12：跨机固定绑定、可信分析、独立验证、范围化发布、至少一条新 Run 消费与撤回链路，按场景独立评测。 | 候选不自激活；同版本回执可对账；升级知识不改变已冻结引用；撤回、越权和缺失绑定不回落；能区分检索、采用和结果收益，不靠模型自报。 |
| D · 限定员工试点 | DP14–15：合成→授权资料，连续验证原生体验、可复跑成果、独立 QC、灾备/权限。 | [既有试点清单](ENTERPRISE-AGENT-PILOT-ACCEPTANCE.md#2-p0--试点放行门槛)适用 P0 全有同环境证据（ID、ISO、REL、RUN、UX、QC）。业务验收只适用于冻结的项目、应用、场景、模型和工件；所有适用未执行、未知或失败都阻止扩大开放。 |
| E · 扩至多团队与多区 | DP16：第三种插件通过 EXT-01，测 100/200 目录、区域、成本及恢复，不改通用控制面加专用插件 ID。 | 来源、授权、隔离、监控/恢复预算和区域政策均有证据；只有确认瓶颈后才拆部署或换存储。 |

**首个纵向切片的成功定义**：指定测试员工在获准项目中打开原生工作台 → 选择已批准的单一 DVP 场景与获准模型 → 启动绑定输入、制品和知识版本的受管 Run → 交付来源可核对的候选及不可变工件 → 独立复核并倒查证据。然后证明：撤权后不能继续取成果/发输入；重连不重复提交；知识撤回不回落；回滚只变更新工作的默认发布。第二切片用 Listing 单类型检验批次换代、独立 R 复跑及旧 QC 不继承。两条链路先合成，真实资料使用等待 IT/业务授权；最终试点不以单切片代替完整验收。

## 8. 临床研发质量规范与公司实施基线

**实施方向：以适用的药物临床试验质量管理要求建立平台控制，参照药明康德 / 康德弘翼公开的临床运营与数统实践；以公司 QA 批准的受控 SOP/WI 和项目合同落地。** 借鉴公开实践不等于复制药明内部 SOP，也不表示遵循了某个未取得版本的药明内部标准。公开资料未提供内部 SOP/WI 全文、编号与现行受控版本；不得自行补造，也不将厂商对自身系统的合规说明当成本平台证据。

### 8.1 适用依据与使用方式

| 依据 | 在本平台中的使用方式 |
|---|---|
| 中国：[《药物临床试验质量管理规范》（2026年修订），2026年第50号公告](https://yjj.sh.gov.cn/qtgzwj/20260608/89cbf084b5cb4eab8fd0fb56d8538a1d.html)；[政府网站转载全文及问答](https://sft.xinjiang.gov.cn/xjsft/flfggz/202608/751ed8e1ce404794a7d1c03c1629b777.shtml) | 自 2026-09-01 施行，同时废止 2020 年第 57 号公告。中国项目用现行规范进行用途与适用性判断，重点映射质量与风险、计算机化系统验证、权限、数据及元数据、稽查轨迹；项目过渡、留存期限和责任按适用法规及合同登记。 |
| 国际：[ICH E6(R3) Principles and Annex 1](https://database.ich.org/sites/default/files/ICH_E6%28R3%29_Step4_FinalGuideline_2025_0106.pdf) | 按原则 6–7 识别关键质量因素、按风险配置控制。按原则 9.3、Annex 1 §4.2/§4.3 对适用计算机化系统验证、稽查轨迹、安全和数据生命周期建立证据。不是所有地区在同一天采用，也不将未适用的附件并入放行门槛。 |
| 地区增补：[EMA 临床试验计算机化系统与电子数据指南](https://www.ema.europa.eu/en/documents/regulatory-procedural-guideline/guideline-computerised-systems-and-electronic-data-clinical-trials_en.pdf)；[FDA 临床研究电子系统、电子记录和电子签名最终指南](https://www.fda.gov/regulatory-information/search-fda-guidance-documents/electronic-systems-electronic-records-and-electronic-signatures-clinical-investigations-questions)／[Part 11 适用范围与应用](https://www.fda.gov/regulatory-information/search-fda-guidance-documents/part-11-electronic-records-and-electronic-signatures-scope-and-application) | QA/法规按用途、目标地区和必要记录的法定属性判定适用性。首期平台审批是可追溯批准记录，**不默认当作合规电子签名**；若电子记录/签名适用 Part 11 等要求，按批准的用途与控制单独评估、实施和验证。 |
| 药明参考：[康德弘翼（WuXi Clinical）公开 SAAP 案例](https://wuxiclinical.com/?lang=zh-hans&p=1199) | 采纳可核对的做法：项目负责人申请、管理员按 SOP/WI 独立审核、按标准配置创建项目空间、追踪项目建立与权限变更并可导出。推广为 DSH 受控开项目、按角色授权、权限定期复核/退场、可追溯交付。公开案例不是药明 SOP，也不引用 GLP/GMP 案例替代临床 GCP。 |

### 8.2 从规范到控制与验收证据

以下是设计要求和拟签署的职责模型；实际人员和受控文件编号由公司 QA 登记，不留给业务插件自行决定。实施按 **用途与风险 → 可追溯需求 → 风险对应的验证 → 批准发布 → 在用复核与变更控制**，不强制按一套固定验证模板覆盖全部风险。

| 控制对象 | 公司实施要求 | 至少留什么证据 / 主责 |
|---|---|---|
| 用途与 GxP 范围 | 按场景登记预期用途、用户/数据/地区、受监管记录、与 EDC/统计环境的边界、质量关键项及禁止用途。首期 DVP、Listing 均只提供候选；不自动改 EDC、发质疑、锁库、提交监管材料或替代最终判断。 | 用途声明、风险评估与关键质量因素、供应商/受托范围、适用性矩阵和验收标准。业务系统所有者与 QA/法规确认；CRO/平台不替代申办方或研究者应承担的责任。 |
| 项目设立、权限与培训 | 将 SAAP 模式落实为项目申请、独立授权、自动配置、最小权限和撤权；使用实名独立账号。角色按研究和场景分配，员工培训完成后开放获准用途；审批不是逐步拦普通读取/普通 R。 | 申请/批准/权限变更记录、职责分离、培训记录、入转离/定期复核；IT + 项目负责人，目标环境验证 ID-01/02、ISO-01。 |
| 计算机化系统的风险验证 | 用户需求 → 风险/控制 → 测试 → 差异处置 → 发布评估可双向追溯。固定装配、真实权限、模型配置、备份/恢复和受控迁移需要目标环境证据；引擎、适配器、模型、Skill、工具或知识变更须影响评估并按风险再验证。 | 验证计划和报告、需求追溯矩阵、用例预期/实测、已知限制/偏差与批准。平台/IT 提供证据，QA 按独立性要求审核；不把模型 E2E、供应商材料或合成测试单独作放行依据。 |
| 数据完整性与稽查轨迹 | 关联人员、时间、项目、输入修订、发布/模型/知识、实际运行、成果与批准；适用记录改动保留原值、改后值、时间、主体和必要理由。关键稽查轨迹可检索和导出，按风险复核；原始记录及必要元数据可读、可受控归档和恢复。 | 变更与导出样例、授权/留存/归档记录、触发式复核与异常处置、恢复实测；IT/运维执行，业务/QA 核对范围。系统日志或摘要本身不等于合规稽查轨迹。 |
| 临床 DM / 统计交付 | 追溯到批准方案或修订、数据管理/统计计划（按场景）、适用模板及数据截点。DVP 按来源复核规则条件、单位、边界与例外；Listing 对冻结批次独立复跑并核对关键键、覆盖、命中和输出。变更批次、程序或工件后旧结论不自动沿用。 | DVP/Listing 独立 QC、差异与处理结论、确切工件修订的放行与责任签署；DM/统计编程负责业务产出，独立 QC 执行复核，质量体系批准的放行角色作决定。 |
| 偏差、CAPA 与退出 | 质量事件能暂停场景或制品、隔离工件、停止新授权、评估在途和已交付范围；按现行体系进行分级、影响评估、根因、CAPA、复验和归档。回滚或重发不擦除偏差，也不复活撤回知识。 | 偏差/事件号、决策和联系记录、影响版本及项目、复验和关闭授权；QA + 业务/IT，必要时按适用制度和合同通知责任方。 |

### 8.3 仅保留必须由公司确认的输入

- **QA/法规与业务系统所有者**：签署适用地区、预期用途、首批项目/人员/场景、关键质量因素、临床验收阈值、留存与独立复核职责。项目授权及验证未签署前，仅用获准的合成/公开资料，不外发。
- **QA 文件控制**：将批准 SOP/WI 的编号、版本、归属、适用章节和对应验证证据登记到受控台账。若公司有正式获准使用的药明模板或 SOP/WI，由 QA 进行受控条款映射及差异批准；未获版本前以现行法规、公司质量体系及公开参考为边界。内部原文不进公共仓库、提示词、泛用知识库或公开日志。
- **IT/安全与平台**：确认 IdP、项目数据 API、模型分区及留存、撤权传播时限、隔离形态、原生 Session owner、发布封套、运维 SLO 和 RTO/RPO，按 §7 以可复跑证据验收；不能用本地替身补全真实身份，不能以训练效果代替控制有效性。

**放行判定**：以批准版本和使用范围为单位，按 [试点验收](ENTERPRISE-AGENT-PILOT-ACCEPTANCE.md)对适用 P0、受控文件和未关闭偏差进行审查。工程通过、模型输出、独立 QC 和 QA 放行各自记录；缺少适用审查/验证证据不开放相应真实用途。

专题入口：[现状扫描](DSH-PLATFORM-CURRENT-STATE-AND-CODE-SCAN.md) · [上游设计意图](DSH-PLATFORM-HARNESS-DESIGN-INTENT.md) · [目标架构](DSH-PLATFORM-TARGET-ARCHITECTURE.md) · [场景生命周期](DSH-PLATFORM-CAPABILITY-LIFECYCLE.md) · [安全治理](DSH-PLATFORM-SECURITY-DATA-AND-CLINICAL-GOVERNANCE.md) · [演进路线](DSH-PLATFORM-EVOLUTION-AND-IMPLEMENTATION-PLAN.md) · [待确认台账](DSH-PLATFORM-CONTEXT-AND-OPEN-QUESTIONS.md)。权威规则：[开发规范](DSH-PLUGIN-DEVELOPMENT-STANDARD.md)、[身份与数据](ENTERPRISE-IDENTITY-AND-DATA-CONTRACT.md)、[发布](PLATFORM-APPLICATION-RELEASE-CONTRACT.md)、[Run](PLATFORM-RUN-LIFECYCLE-CONTRACT.md)、[知识验证](PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT.md)、[ADR](adr/)。

**本稿验证范围**：目录/manifest、关键源码和上游锁定文档的静态核对，以及设计稿本地引用检查。`verify-all`、构建、真实模型、浏览器宿主、目标部署/隔离、临床 QC、远端 CI、性能与恢复均未执行；本次只新增架构文档，不对现有源码、在途修改或运行环境做变更。
