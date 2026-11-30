# 公司 DSH 平台开发计划

日期：2026-11-25 · 版本：v0.1 · 状态：开发任务拆解稿，待评审、估时与责任人确认。

本文是独立的开发计划，不以《演进路线与实施清单》代替。目标是让开发人员明确先做什么、改造哪些边界、交付什么以及如何验收；本文生成不表示任务已实施、排期获批或允许开放真实临床数据。

## 1. 输入、范围与约束

输入：
- [现状与代码扫描报告](DSH-PLATFORM-CURRENT-STATE-AND-CODE-SCAN.md)：现状及源码证据范围。
- [公司 DSH 平台总体架构](DSH-PLATFORM-TARGET-ARCHITECTURE.md)：目标边界。
- [插件与场景能力生命周期](DSH-PLATFORM-CAPABILITY-LIFECYCLE.md)、[安全、数据与临床治理](DSH-PLATFORM-SECURITY-DATA-AND-CLINICAL-GOVERNANCE.md)：业务开放与治理要求。
- [演进路线与实施清单](DSH-PLATFORM-EVOLUTION-AND-IMPLEMENTATION-PLAN.md)：E01–E12 差距、S0–S7 阶段。
- [上下文与待确认清单](DSH-PLATFORM-CONTEXT-AND-OPEN-QUESTIONS.md)：七项原始要求、Q01–Q17 及未验证事项。
- [企业级 DSH 插件开发规范](DSH-PLUGIN-DEVELOPMENT-STANDARD.md)、既有 ADR 与专项合同：实施约束；本文不覆盖这些合同。

开发范围：工程发布闭包、可信身份、受管 Worker、运行监督、原生员工工作台接线、知识固定绑定与学习闭环、插件/场景发布治理、运维与限定试点。

不在首期默认范围：重造 Agent 循环或模型客户端、第二套会话权威库、按具体插件 ID 编写平台业务分支、普通资料读取/普通 R 开发审批、权重微调、向量集群、跨区多活。真实模型、数据和目标环境测试须在相应授权范围内开展。

以下文件路径是依据已有扫描定位的**候选改造入口**，不是本次重新逐行审计的结果；开工必须重新核对源码、公开上游契约和工作树。新增接口名称在批准前均属建议。

## 2. 开发组织与任务状态

建议工作流：平台工程、执行域/身份、原生工作台、知识服务、测试/运维。具体人员与投入待确认，不把建议角色当作已承诺资源。

每项任务按 `TODO → DESIGN_REVIEW → IN_PROGRESS → REVIEW → VERIFIED` 管理；外部条件不足记 `BLOCKED`，测试未执行记 `NOT_RUN`。代码写完不等于 VERIFIED；VERIFIED 必须限定实际验证范围。业务放行另设签署记录。

同一组文件只有一个写入负责人。可并行分析、准备夹具或开发不相交模块；公共接口、合同、包 manifest、锁文件及导航必须指定唯一负责人，不能以排队消息代替确认。

## 3. 开发任务清单

### DP01 基线、合同及首期范围冻结
- 对应：S0、Q02–Q08、Q13、Q15。
- 责任角色：平台负责人，业务/IT/安全共同评审。
- 工作：记录候选 HEAD/status、上游版本及差异；选定首期应用/场景、项目、人员、数据、模型、区域和风险范围；冻结适用验收用例。
- 特别事项：逐条对照 ADR-0002 与运行合同的恢复/重试冲突，形成正式修订或裁决；未决前不自行选择一种语义实现。
- 交付：基线清单、范围表、决策记录、验收矩阵、文件责任表。
- 完成条件：阻断项有明确结论或继续工作的限制；责任人和验收方确认。批准具体试点与批准开发分别记录。

### DP02 包依赖与公开 API 收敛
- 对应：E07/S1；依赖 DP01。
- 入口：公共包及插件的 package manifest、exports/import、锁文件、规范检查器。
- 工作：生成完整依赖 DAG；识别 lib/src 混用、相对导入公共 src、插件互引；评审根 workspace 或逐包构建路径，批准后整改，不先盲写 workspace:*。
- 交付：DAG、包边界清单、唯一构建发布方案、公开 API 迁移及测试。
- 完成条件：无违规互引；从干净目录按批准路径安装/构建；Windows/Linux 验证并保存逐项结果。

### DP03 发布封套与完整制品核验
- 对应：E03/S1；依赖 DP01、DP02 的接口决定。
- 入口：`packages/platform-control/src/artifact-verify.ts`、`packages/platform-runtime/src/plan.ts`、应用发布合同。
- 工作：确定摘要覆盖范围；区分声明值校验与有效配置/引擎/SDK/Adapter/依赖字节重算；受管执行缺少必需路径或摘要时阻断；开发替身必须显式标识且不能进入受管放行链路。
- 交付：封套 schema、生成/校验工具、不可变制品引用、篡改负测。
- 完成条件：缺失制品、配置变更、引擎或依赖字节篡改均被拒绝；重算可重复。

### DP04 按实际能力闭包装配
- 对应：E08/S1；依赖 DP02、DP03。
- 入口：`setup-worker-profile.cjs` 及运行时计划生成入口（具体目录开工核对）。
- 工作：从场景声明解析能力依赖闭包；明确提供者、版本兼容与冲突规则；生成确定性 profile，不按安装顺序消解冲突、不写具体插件 ID 分支。
- 交付：解析器、装配说明、闭包摘要、循环/重复提供者/缺失依赖测试。
- 完成条件：相同输入产出相同有效装配；无关插件不进入执行闭包；非法闭包 fail-closed。

### DP05 企业身份与当前授权接入
- 对应：E01/S2；依赖 DP01。
- 入口：`packages/platform-control/src/identity-access.ts`、`packages/platform-identity`、身份与数据合同。
- 工作：对接可信 issuer/audience、签名和角色来源；冻结时钟/重放策略；贯通项目、应用、模型、数据和工件授权；连接及敏感动作复核当前授权；明确撤权传播时限。
- 交付：身份适配器、策略映射、合成夹具、目标 IT 接入记录与撤权测试。
- 完成条件：伪造身份、跨项目、越权角色、过期/重放及撤权负测通过；本地假身份不能作为真实身份验收。

### DP06 受管 Worker 隔离与凭据最小化
- 对应：E02/S2；依赖 DP01、DP03、DP05 的边界决定。
- 入口：`packages/platform-control/src/child-worker.ts`、受管启动配置。
- 工作：受管入口强制每 Run 专属 home、环境变量白名单与受限凭据；选定目标 OS 文件、网络、资源和进程树隔离技术；定义清理和撤权行为。
- 交付：隔离配置、启动校验、凭据投递设计、目标环境负测及运维说明。
- 完成条件：跨 Run/项目访问、越界目录/网络、环境泄露及孤儿进程负测通过。独立进程/home 仅是机制，不单独记为沙箱验收。

### DP07 运行监督、幂等与恢复
- 对应：E11/S2；依赖 DP01 的恢复裁决、DP06。
- 入口：`packages/platform-runtime/src/run.ts`、控制面运行/outbox/Worker 管理入口。
- 工作：监督租约与 epoch、旧进程退出、输入去重、取消竞争及工件封存；对账 root/child、可唤醒工作、退出事件和完成屏障；恢复保持原 session/runtimeLock 的适用条件以正式合同为准。
- 交付：状态转换与恢复实现、故障注入测试、UNKNOWN 对账操作手册。
- 完成条件：重复投递不双执行；旧 owner 不能提交；崩溃/取消/封存竞争有证据；未知结果不自动重发或伪装终态。

### DP08 员工原生工作台企业接线
- 对应：E04/S4；依赖 DP03–DP07 的适用接口。
- 入口：员工 Web profile、原生工作台插件、ADR-0003；复用[原生 WebUI 实施任务书](NATIVE-WEBUI-ENTERPRISE-WORKBENCH-IMPLEMENTATION.md)，不另建竞争路由。
- 工作：冻结 employee/operations/worker composition；原生提交、追加/队列、停止、问答、附件关联 Work/Run/Session；实现连接授权、独立执行域及 owner fencing；保留原生实时能力。
- 交付：上游公开接缝矩阵、企业 slots 接线、配置迁移、宿主回归记录。
- 完成条件：实际员工宿主和配置 row 核验；换 Session、双 owner、非 owner、撤权和窄屏用例通过。公开接缝不足记 BLOCKED，若需上游补丁另行评审锁定摘要；禁用列表不替代宿主证据。

### DP09 跨机知识固定绑定
- 对应：E05/S3；依赖 DP01、DP05、DP03 的绑定摘要边界。
- 入口：`packages/platform-knowledge/src/access.ts`、`packages/platform-control/src/bootstrap.ts`、ADR-0004。
- 工作：分别定义控制面绑定、Worker 固定消费和交互访问三角色；将遗留本地文件绑定迁移为批准的服务接口；传递固定集合、摘要和可信授权；区域内中心唯一写者。
- 交付：接口/schema、接入适配、失败语义、迁移方案、跨 home/跨机测试。
- 完成条件：无本地知识库仍可固定消费；缺少必需绑定、鉴权失败、摘要漂移均阻断；不静默回落活库、不双写。

### DP10 知识分析与独立验证发布闭环
- 对应：E06/S5；依赖 DP07、DP09。
- 入口：控制面 outbox/service、知识 `captureFromProjection`、知识智能体与验证合同。
- 工作：记录候选产生/不产生原因及幂等结局；实现固定批准验证器身份、租约/epoch、一次性回执、CAS、不可变发布、受众授权和撤回；覆盖非空 claims 与批准覆盖要求。
- 交付：分析结局台账、验证执行器、回执校验、发布/撤回工具、完整链路证据。
- 完成条件：至少一条可信观测→候选→独立验证→发布→新 Run 固定消费链路通过；伪造/重放回执、修订冲突、撤回均有负测。待分析投影不计闭环，技术 ACTIVE 不等于临床批准。

### DP11 插件与场景版本治理
- 对应：生命周期交付、E12；依赖 DP03–DP05、适用 DP09/DP10。
- 入口：应用登记/发布和授权入口；新增管理面先评审，不按插件 ID 分支。
- 工作：建立开发→场景配置→知识接入→评测→审批→试点→发布→监控→回滚→停用状态；以“插件版本 × 场景 × 项目 × 人员权限 × 风险等级”管理开放。
- 交付：版本登记与治理接口、审批/回滚/停用记录、受众规则、管理操作界面或受控命令。
- 完成条件：安装成功不自动开放；未批准版本不可执行；停用/撤权阻止新执行，运行中行为按合同；回滚不篡改旧 Run 基线。

### DP12 场景评测与临床复核
- 对应：S5/S6、Q03/Q12/Q13；依赖 DP11 及适用学习链路。
- 工作：拆分提示词/流程配置、知识库、工具集成、场景评测；确有必要的微调另立决策。冻结黄金/盲测集、分母、风险级别、业务阈值与 B/K 收益实验；明确人工复核和升级处置。
- 交付：去敏夹具及摘要、评测执行器、逐项质量报告、QC/UAT 签署。
- 完成条件：独立业务复核满足批准阈值；工程 PASS、模型自报和引用次数均不能替代临床或因果收益结论。

### DP13 CI 与制品门禁
- 对应：E10/S1；依赖 DP02，可与其他开发并行。
- 入口：`.github/workflows/verify.yml`、`scripts/check-development-standard.mjs`、`scripts/verify-all.cjs`。
- 工作：将规范、构建、测试和必要负测接入 Windows/Linux lane；确定必需合并检查、制品来源及摘要保留策略。
- 交付：CI 配置、远端执行引用、分支保护证据、制品与来源记录。
- 完成条件：远端实际运行且符合必需检查策略；本地配置存在不等于 CI 通过。

### DP14 运维、备份恢复与审计
- 对应：E12/S6、Q17；依赖 DP06/DP07/DP09 的部署边界。
- 工作：完善监控告警、紧急停止、UNKNOWN 对账、死信重放权限、审计与敏感日志保护；冻结保留、RTO/RPO、密钥轮换策略并演练。
- 交付：部署/故障手册、告警测试、备份恢复和撤权/轮换证据。
- 完成条件：目标环境恢复及逐项核对满足批准指标；历史演练不复用为本次通过。

### DP15 限定试点与交付
- 对应：S6；依赖 DP08、DP11–DP14，以及试点适用的 DP09/DP10。
- 工作：确认限定人员/项目/数据/模型/区域，执行身份、隔离、运行、场景、复核与运维验收；培训、支持与退出路径就绪。
- 交付：候选制品、安装部署说明、验收报告、试点授权、已知限制与回滚方案。
- 完成条件：责任方逐项签署；未满足项明确阻断或批准的范围限制，不能转成 PASS；试点结果不推广为所有插件可用。

### DP16 容量、国际化与区域扩展
- 对应：E09/S7、Q14/Q15；依赖 DP15。
- 工作：冻结插件闭包/并发/数据预算；测试多语言、短词/引号、固定集合、启动/schema/FTS/写入与资源预算；评审驻留和去项目化发布，按实测瓶颈调整。
- 交付：容量基线、多语言回归、区域部署与受众批准材料。
- 完成条件：满足批准负载与质量阈值；不以百插件推算并发，不自动启用微服务、向量或跨区多活。

## 4. 开发批次与里程碑

| 批次 | 任务 | 可交付里程碑 | 开始/退出约束 |
|---|---|---|---|
| B0 开工准备 | DP01 | M0 基线、合同、范围与责任表 | 恢复语义等阻断决策闭合；可先做不依赖决策的静态分析 |
| B1 工程与可信执行 | DP02–DP07、DP13 | M1 可验证的受管执行候选 | 包/摘要/装配、身份、隔离、监督的适用负测与远端门禁齐备 |
| B2 员工工作入口 | DP08、DP11 初版 | M2 员工原生交互工程候选 | owner/授权/Run 关联实宿主证据；不能据此开放真实数据 |
| B3 知识与质量 | DP09–DP12 | M3 固定知识与可信学习候选 | 独立验证真链路、场景评测与复核；不使用知识的例外须明确声明并批准 |
| B4 试点交付 | DP14–DP15 | M4 限定范围试点 | 身份/隔离/业务/运维证据和责任签署 |
| B5 扩展 | DP16 | M5 容量与区域扩展候选 | 每个新增区域、受众和能力单独满足放行条件 |

建议并行：M0 后 DP02/DP05/DP09 的接口设计可并行；DP13 随 DP02 推进；DP08 可提前准备接缝矩阵，但不得跳过执行面条件。DP10 的开发可使用合成替身，验收必须使用批准的独立验证链路。

**排期方式**：不填未经估算的日期或人日。M0 时由各任务负责人提交开发、联调、验证三段估时，列出 IT/上游/环境等待时间，再形成迭代日历。先批准 B0/B1 的资源与验收范围，再承诺后续批次日期；BLOCKED 单独跟踪，不用隐藏缓冲假装确定工期。

## 5. 首批开工清单

- [ ] 指定总负责人、五条工作流负责人及验收方；确认单文件写入范围。
- [ ] 复核外层与上游 HEAD/status，建立候选及差异台账。
- [ ] 逐条裁决恢复/重试冲突，批准首期场景与受管执行边界。
- [ ] 输出完整包 DAG、摘要覆盖表、身份集成参数和隔离技术评审材料。
- [ ] 冻结负测夹具与适用 GOV 用例，准备 Windows/Linux 和目标宿主环境。
- [ ] DP02/DP03/DP05/DP06/DP07/DP13 分别建工单，附依赖、改动目录、验收命令和证据存储位置。
- [ ] 预约 IT 身份/数据接入与上游 owner 接缝评审；未就绪项记 BLOCKED。

## 6. 开发完成定义与交接

每个工单必须包含：目标/非目标、依据与决策状态、候选改动文件、负责人、依赖、接口及失败语义、实现与迁移、回滚、验收用例、实际结果及未覆盖项。

完成开发后：
1. 核对上游公开契约和开发规范，不保留错误兼容层。
2. 按项目支持的 Node 版本执行规范检查及 `scripts/verify-all.cjs`，保存实际命令、环境与逐项结果；对应宿主/安全/业务验收另执行，不能被全仓门禁替代。
3. 保留候选/上游/有效配置/制品摘要及日志工件引用；敏感正文受控存储，架构文档只放去敏摘要和引用。
4. Review、工程验证、目标部署验证、业务批准分别签署。状态仅用 PASS/FAIL/UNKNOWN/NOT_RUN/BLOCKED，不将缺失证据折算 PASS。
5. 更新任务台账、未决清单、运维与发布说明；未请求不提交、推送或修改生产 profile。

## 7. 实施进度

### 7.1 初始文档状态（2026-11-25，历史记录）

本次仅补齐开发计划文档及导航/上下文记录，**DP01–DP16 均为 TODO，所有开发与运行验收为 NOT_RUN**。任务细化来自现有架构扫描和实施清单，不是新的完整源码审计。负责人、工期、隔离技术、临床指标、区域、RTO/RPO 等仍待相应决策方确认。用户请求生成计划不等于授权执行本计划中的源码改造或真实环境测试。

### 7.2 B1 工程批次实施状态（2026-11-26）

本轮只实施可在本机合成环境复验的工程切片。状态沿用 §2；**PASS 仅指本轮列出的合成命令通过，不代表 DP 完成、目标环境验收或生产放行**。真实身份、真实业务、目标 OS 隔离、宿主装配、独立 QC、远端 CI 与灾备仍为 BLOCKED/NOT_RUN。夹具均为合成数据。

| 任务 | 状态 | 本轮落地 | 合成验证 | 未覆盖 / BLOCKED |
|---|---|---|---|---|
| DP03 制品核验 | 🟡 部分 | `artifact-verify.ts` 的声明改为覆盖契约：部署只要声明安装路径，执行计划的每个能力都必须有路径，缺失报 `WORKER_ARTIFACT_PATH_UNDECLARED`；受管 child-process 入口无声明直接拒绝（`WORKER_ARTIFACT_PATHS_MISSING`），开发替身必须显式 `developmentDouble`，且部署配置 schema 不接受该字段；doctor 同步报告覆盖缺口。 | `platform-control` 新增 DP03 用例（完整/部分/空声明、空目录、篡改字节、受管子进程拒绝、doctor 覆盖缺口）；全量 `platform-control` 265/265 通过。 | 引擎/adapter/patch 次序/lock 的实际字节重算仍主要依赖部署时 `runtimeBundleDigest`；执行前未独立重算这些字节。 |
| DP04 能力闭包装配 | ✅ 合成通过 | 新增 `assembly.ts`：从已解析 `ExecutionPlan` 闭包生成 profile bundle 集合与 `closureDigest`；目录顺序、安装顺序不影响结果，无关插件不进入闭包，缺提供者/摘要不符/重复提供者/包冲突/闭包冲突均失败。`setup-worker-profile.cjs --plan --plugin` 按闭包生成确定性 profile 并写 `worker-assembly.json` 证据。 | `assembly.test.ts` 6 用例；`scripts/setup-worker-profile.test.mjs` 3 用例（确定性、缺失/篡改不落盘、基线治理行）；`platform-runtime` 既有循环/重复/缺失依赖用例。 | 真实业务闭包、不同部署路径重验与多执行器按摘要路由未在目标环境执行。 |
| DP05 企业身份 | 🟡 部分 | `platform-identity` 新增签名断言验证：Ed25519 签名、issuer/keyId 信任、audience、有效期与容差、最长生命周期、一次性 `assertionId` 重放防护、撤权源；重放/撤权不可用即失败（`IDENTITY_REPLAY_UNAVAILABLE`/`IDENTITY_REVOCATION_UNAVAILABLE`）；角色只来自签名载荷。 | `assertion.test.ts` 7 用例（有效、篡改、错误 audience、未信任 key、重放、撤权、容差、格式）；`platform-identity` 14/14 通过。 | 真实 issuer 发现、密钥轮换、签名算法/凭据受众接入、传输层适配器、代理身份头剥离、目录撤权通道仍 BLOCKED（IT）。 |
| DP06 Worker 隔离 | 🟡 部分 | child-process 每 Run 独立 `run-home`，home 内以 junction/symlink 暴露部署 profile（缺失即 `WORKER_PROFILE_MISSING`，不回退共享 home）；环境白名单只透传声明变量并强制覆盖 `DSH_HOME`；配置拒绝空声明/非法名/in-process 混用；`workbench-deployment.cjs --managed` 生成 child-process + 独立 home + 最小白名单。 | `worker-isolation.test.ts` 9 用例（5 个入口场景、配置、bootstrap、缺失 profile）；全量控制面测试通过。 | OS 文件/网络/资源/进程树强隔离、Windows ACL、凭据文件权限与跨 Run 负测未执行（NOT_RUN）；junction 共享 profile 的只读性依赖 OS 权限，未实测；`--managed` 生成器仅语法检查，未生成真实部署运行。 |
| DP07 运行监督 | 🟡 部分 | dispatch 前要求 `QUEUED` 且取得持久 `dispatch_claims` 槽位，重复/并发派发不再双启动；失败释放槽位允许一次合法重试；既有 launch lease、过期→UNKNOWN、启动对账、outbox 幂等与 fencing token 拒绝旧写入保留。 | 新增 `dispatch-idempotency.test.ts` 3 用例；既有 lease/submission/run-kernel/child-exit 用例；全量控制面测试通过。 | 崩溃注入、孤儿进程树清理、目标 OS 信号/资源验证、真实副作用任务的人工对账演练 NOT_RUN。 |
| DP02 包边界 | NOT_RUN | 本轮未改。 | — | 跨包相对 `src` 引用仍在；检查器仍主要覆盖 plugins→packages。 |
| DP08–DP12、DP14–DP16 | NOT_RUN / BLOCKED | 本轮未改。 | — | 分别依赖真实宿主、知识跨机绑定、独立验证执行器、独立 QC/临床、运维目标环境与业务 / IT 决策。 |
| DP13 CI 门禁 | 🟡 部分 | `verify-all` 纳入 worker profile 装配测试，自测计数同步。 | 本地 `verify-all` 23/23 通过；`verify-all.test.cjs` 19/19。 | 远端双 OS 运行、必需检查策略与 hosted runner 证据未见；本地绿不替代远端门禁。 |

**本轮命令证据**（合成；输出保留在会话记录与 `verify-all` 日志）：

```text
cd packages/platform-control
node node_modules/typescript/bin/tsc --noEmit
node node_modules/tsx/dist/cli.mjs --test tests/*.test.ts      # 265/265
cd packages/platform-identity
node node_modules/typescript/bin/tsc --noEmit
node node_modules/tsx/dist/cli.mjs --test tests/*.test.ts      # 14/14
node --test scripts/setup-worker-profile.test.mjs              # 3/3
node --test scripts/verify-all.test.cjs                        # 19/19
node scripts/verify-all.cjs                                    # 23/23 commands
```

未完成项不得因本批次合成绿而关闭；DP03/DP05/DP06/DP07 的目标环境负测、独立复验人和证据台账仍待填写。
