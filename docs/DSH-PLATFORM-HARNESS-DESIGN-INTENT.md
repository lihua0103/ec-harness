# DeepSeek Harness 设计意图分析

> **代际标注（2026-12-09，ENG-02）**：本文是第 2 代历史架构文档，已被现行架构取代，只作专项输入与溯源，不再是架构入口；与现行架构冲突时以下列单一入口为准。现行架构单一入口：[DSH 知识 AI 智能体平台 · 架构核心设计（2.1 开发定稿）](clinical-doc/01-系统架构设计.md)，配套[详细需求说明书](clinical-doc/02-详细需求说明书.md)与[详细开发计划](clinical-doc/03-详细开发计划.md)。
<!-- doc-generation: role=superseded; generation=2; entry=clinical-doc/01-系统架构设计.md -->
<!-- 代际：G2；已由 01-系统架构设计.md 取代；现行入口：clinical-doc/01-系统架构设计.md -->

日期：2026-11-25 · 对应交付 2 · 状态：静态设计分析，不是运行验收或上线批准。

依据：[上下文与待确认清单](DSH-PLATFORM-CONTEXT-AND-OPEN-QUESTIONS.md)、[现状与代码扫描报告](DSH-PLATFORM-CURRENT-STATE-AND-CODE-SCAN.md)。上游基线为 `upstream/deepseek-harness-git` 的 `9c2670d3bce5275e0d1610272958121af87787bb` / `0.2.2-rc.5`。本文区分上游文档声明、实际读取的源码入口、公司实现观察与目标建议；未执行构建、测试、模型或宿主。

## 1. 上游机制与设计意图

以下源码路径均相对于 `upstream/deepseek-harness-git/`。设计意图主要依据实际读取的 `docs/architecture.md`，不是对作者动机的额外推测。

| 机制 | 设计意图与证据 | 公司复用边界 |
|---|---|---|
| Cordis 插件组合 | `docs/architecture.md` 声明模型适配、工具注册、会话日志和 Agent 循环均为插件，注册以可撤销 effect 管理；不是在特权核心中堆业务分支 | 业务能力通过插件贡献；不得为具体临床插件改造通用循环。本文没有逐一验证全部注册的卸载行为 |
| profile / bundle / patch | `docs/architecture.md` 声明按 profile bundles、profile patch、home patch、命令行 overlays 依次组合，后层可覆盖前层；profile 是运行组合，不是安全批准 | 发布审查应固定有效组合，而非只固定 profile 名称；员工能否改写生效层必须由部署策略决定 |
| 统一启动与 SDK | `packages/sdk/client/package.json`、`packages/sdk/client/src/index.ts` 实际读取显示公开客户端接缝；架构文档要求同版本 `dsh --profile sdk`，通过 stdio JSON-RPC 驱动 | 控制面复用 SDK 管理引擎，不另造模型客户端或应用 launcher；平台 Work/Run 不等同于 SDK Session |
| 模型服务 | `packages/llm/llm/src/index.ts` 实际读取显示适配器接口、消息/流类型及组装器导出；架构文档声明循环按已准备调用构造冻结请求，模型历史从日志派生 | 企业模型路线、数据出境和凭据政策须配置并验收；存在适配器不证明指定模型已获企业批准 |
| 工具注册与执行 | `packages/core/tools/src/index.ts` 实际读取显示 scoped registry、restriction、activation 与 executor 类型；架构文档给出 pre-execute / execute / post-execute 管道 | schema 隐藏与执行拒绝不是同一件事；授权必须在实际执行路径成立，不能只靠提示词或界面过滤 |
| 会话与持久化 | `packages/session/session-persistence/src/index.ts` 实际读取声明事件日志、独立 header、create/open 获取 handle 以及所有权/损坏等错误类型；架构文档要求模型可见输入能够从日志重建 | 引擎保存会话权威事实，平台保存业务对象和会话引用；不能建立第二套可写会话权威库 |
| 三角色能力接口 | `docs/architecture.md` 将能力拆为 Service Definition、Service Provider、Consumer；接口、实现、消费三者齐全才形成完整复用接缝 | 公司知识绑定、Worker 消费和员工交互也应分别定义责任；只有 HTTP 客户端不代表跨机链路完整 |
| Typert Loader 集成 | `packages/typert/loader/src/index.ts` 实际读取声明根据已挂载包的 `./typert` 导出注册 host manifest、卸载时撤回；自动发现无导出可跳过，显式配置损坏则报错，缓存导致部分变化须重启 | 它是类型贡献集成，不是通用业务插件加载器、发布授权或按 Run 闭包装配的证明 |

### 1.1 自治执行与事实治理并存

`docs/architecture.md` 描述 turn/step 内的模型请求、工具调用及后续步骤。平台应提供目标、授权资源与结果要求，由 Harness 自主选择工具并编码纠错；不把员工工作台变成逐步审批工具序列的流程引擎。上游实时事件与持久会话事件用途不同，不能把实时 idle 或连接回执提升为平台业务成功。

### 1.2 上游不是企业治理的自动保证

上游架构文档声明共享 base 包含 sandbox、approval、credentials 等能力，也声明 patch 可以覆盖组合。因此“上游提供能力”不能推出公司 profile 实际启用、策略不可绕过或目标环境满足隔离。企业身份、项目成员、驻留、临床复核和撤权时效仍需公司集成与部署验收。

## 2. 公司二次开发：观察到的责任与缺口

以下路径相对于公司仓库根；这是本轮静态观察，不是完整调用链验收。

| 公司实现 | 当前职责与源码依据 | 与上游的关系及未验证项 |
|---|---|---|
| `platform-runtime` | `packages/platform-runtime/src/plan.ts` 提供计划摘要及发布匹配核对入口；`src/run.ts` 提供运行状态、revision/fencing 与完成屏障内核 | 增加业务执行计划与 Run 管理，不替代 Agent 循环；不能由状态内核推出进程监督和异常恢复已完成 |
| `platform-control` | `packages/platform-control/src/bootstrap.ts`、`src/service.ts`、`src/child-worker.ts`、`src/artifact-verify.ts` 分别承接装配、业务服务、子进程与有条件的插件字节核对 | 控制 Work/Run 的准入与事实登记；当前制品路径核对可跳过，完整运行闭包摘要仍待验证 |
| Worker 选项 | `packages/platform-control/src/child-worker.ts` 的独立 Run home 仅在 `isolateRunHome=true` 时启用；`envAllowlist` 未定义时继承 `process.env` | Worker 安全措施是可选项，不能描述成默认保证。独立进程/home 也不是 OS 文件、网络和凭据沙箱 |
| 企业身份 | `packages/platform-control/src/identity-access.ts` 观察到基础策略、组织冲突拒绝、项目目录检查及异常拒绝 | 企业身份不是上游匿名身份的自然升级；SSO 可信链与真实撤权未验证，未带项目资源的路径还依赖基础授权构造 |
| 知识服务 | `packages/platform-knowledge/src/access.ts`、`src/service.ts` 与 control `src/bootstrap.ts` 观察到交互适配、固定修订检索及本地 snapshot 绑定 | 增加企业知识固定消费和学习治理；HTTP 交互与同步文件绑定仍分裂，不能宣称跨机能力已经完成 |
| 学习投影 | `packages/platform-control/src/service.ts` 观察到 outbox；knowledge `src/service.ts: captureFromProjection` 接收投影并保留待分析/无结论状态 | 捕获是闭环输入，不是自动蒸馏、独立验证或发布成果；没有 sink 时零投递不等于完成 |
| 业务工具与公共包 | 扫描报告记录 `plugins/dm-*` 对 `packages/platform-workbook`、`platform-viz`、`platform-knowledge` 的引用，以及各包 manifest | 业务逻辑保持插件所有；公共包不应按具体插件 ID 分支。当前相对 src 引用和混合出口需通过唯一构建发布路径验证 |
| 员工与 Worker profile | `scripts/apply-employee-web-profile.cjs`、`scripts/setup-worker-profile.cjs` 静态观察到禁用列表与固定插件装配 | profile 写入脚本不是已应用配置证明；固定 listing/dvp 组合不是百插件按 Run 实际依赖闭包装配 |

## 3. 平台应保留与补齐的能力

### 3.1 保留上游所有权

保留模型适配器、Agent 循环、工具执行扩展点和会话日志。公司通过公开 SDK/profile 驱动受管运行，并引用引擎持久事实。业务插件贡献领域工具、Skill 和纯数据应用描述；平台公共服务不内嵌 listing/dvp 等业务判断。跨包调用使用经发布验证的公开入口，不能把目录存在视作稳定 API。

### 3.2 补齐企业所有权

目标控制面负责可信 Principal、项目/人员准入、不可变发布计划、输入投递账、运行 epoch/fencing、产物修订、业务检查与审计；目标执行面负责受限凭据、数据挂载、进程树监督、固定知识消费与事件回传。IT/API 提供可信身份、项目数据授权和撤权事件。以上是责任建议，具体义务以专项合同为准，不表示实现已经达标。

### 3.3 完成、取消和复核分别结算

已读取 `PLATFORM-RUN-LIFECYCLE-CONTRACT.md` 第 5 节：需结算已接纳输入、产物、后代活动、交互和可唤醒工作，持久化并关闭运行时，确认进程树退出，冻结工件修订，再按 CAS 写终态。`session/wait` 或根 idle 仅是部分证据。取消保存实际副作用；无法证明停止或结局时保留 UNKNOWN。SUCCEEDED 不等于 QC、UAT 或临床批准。后续设计引用该合同，不另创更弱的完成定义。

## 4. 设计取舍与禁止误读

- 不按“百插件”直接拆百个服务；按独立责任、部署与容量证据决定拆分。
- 不以插件安装或 ACTIVE 状态批准员工使用；开放应按插件版本、场景、项目、人员权限和风险等级组合治理。
- 不把业务复核或工具 allowed-once 当作普通读取及普通 R 开发的额外审批。
- 不把 session 恢复、传输重连和业务重跑合并成一个重试按钮；输入/外部副作用未知时须先对账。
- 不把提示词配置、知识发布、工具集成和场景评测统称模型训练；权重微调是单独评估且默认不开启的路线。
- 不从源码选项存在推断强制隔离、完整供应链校验、跨机知识链或真实学习闭环。

## 5. 交付范围与后续输入

本文完成上游机制与公司实现的分开分析，并附证据路径；深度仍为架构文档与源码入口/关键分支抽检。未完整审计 agent-loop、全部工具 provider、所有有效配置层及持久化实现，未执行相关测试。总体架构继续采用这些责任划分；Q04/Q05 身份隔离、Q07 摘要、Q09 固定知识绑定、Q11/Q12 学习验证与 Q14 容量证据仍未结清。真实员工/临床开放仍被证据缺口阻断。
