# ec-harness 架构与功能全景（分支 feat/arch-remediation-20261217）

- 复核对象：`origin/feat/arch-remediation-20261217`，HEAD `647be23`（"feat: 架构整改续作整树收口——控制面/知识/插件/工作台在途开发与脚本、文档更新"）
- 复核方式：`git fetch origin feat/arch-remediation-20261217` 后本地建分支 `feat/arch-remediation-20261217` 检出；全程只读，未改源码、未提交、未外发
- 规模：tracked 文件 4085；`packages|plugins|apps` 的 `src` 目录约 26.1 万行（1002 个 ts/tsx/mts；其中 packages 22.2 万、plugins 3.9 万），全仓测试文件 1226 个，`scripts/` 159 项，`docs/` 253 个 md
- 边界声明：未运行 `verify-all` 与任何测试（单轮全量门禁约 70–80 分钟，见 `DELIVERY-20261220.md:5`），因此**本报告只做静态代码结论，不含运行时验证结果**；仓库内无名为「_原始文件」的目录（已 `find` 确认），未读取任何凭据文件内容

---

## 0. 结论摘要

1. 该分支是一次**整体换栈**：旧的 Python 宿主 + `dsh-clinical-data-guard`（沙箱/出域拦截/Python worker）整体退场，替换为 **TypeScript 的「控制面 + 知识服务 + 6 个公共包 + 5 个临床插件 + 1 个前端工作台」**，运行在 DeepSeek Harness（DSH，cordis 插件宿主）之上。
2. 因此上轮四项发现（a/b/c/d）**在该分支已全部不适用**：涉及的文件/符号在新树中零命中（`git ls-tree` 与全仓 grep 双向确认），结论分别为「已重构（模块整体退场）」/「已修复」；但其中两类风险的**同类问题以新形态残留**（详见 §5、§6）。
3. 当前最大架构风险不是「功能缺失」，而是 **控制面单文件过于集中**（`service.ts` 14111 行、`http.ts` 3328 行）、**DDL 双源**（`pg/control-schema.sql` 与 `src/schema-tables.ts`，且注释引用的生成器 `scripts/pg-schema/emit-pg-ddl.ts` 已不存在）、**配置注释与启动实况漂移**（注释称 dev 可回落 SQLite，`bootstrap` 已强制 PG），以及**多个安全闸门默认关闭或仅声明式校验**。

---

## 1. 系统定位与边界

### 1.1 解决什么问题

面向临床数据管理（DM/DBD/统计/QC）的**企业级 AI 智能体平台**：把"临床数据管理专业工作"做成可被大模型驱动、可审计、可交付的应用，而不是聊天框。核心主张写在 `packages/platform-control/README.md:3-5`——应用登记是**纯数据**（descriptor + 能力声明 + 摘要），平台不 import/执行应用代码；运行冻结 appVersion/releaseDigest/planDigest 与输入摘要。

五个面向业务的应用（`plugins/*/application.json`）：

| appId | 名称 | capabilityId | 输入材料 | 产出 |
|---|---|---|---|---|
| `ec.listing` | Listing 开发与复跑 | `ec.listing.develop` | 需求说明 / ALS / 数据结构 / 数据批次 / 已有程序 | 程序 / Listing 结果 / 检查证据 |
| `ec.dvp` | DVP 数据核查计划 | `ec.dvp.develop` | 研究方案 / DVP 模板 / 数据库结构 / 已有规则 | DVP 候选工作簿 / 规则诊断 / 用例候选 |
| `ec.build` | EDC 构建与对账 | `ec.build.compile` | CRF Matrix / 行级裁决 / 参考 ALS / 项目与草稿参数 | 构建规格 / EDC 导入包 / 对账证据 / 一致性基准 |
| `ec.viz` | 图表设计与交付 | `ec.viz.deliver` | 设计稿 HTML / 数据产物 / 样式约定 | 图表配置 / 图表页 / 验收证据 |
| `ec.participants` | 参与者档案风险监测 | `ec.participants.profile` | 设计稿 / 处理后 Excel / 样式约定 | 图表配置 / 档案图表页 / 验收证据 |

### 1.2 对外暴露什么

**HTTP 服务（全部默认只监听回环，`http.ts:3315`）**

| 端口 | 服务 | 证据 |
|---|---|---|
| 3096 | 控制面 `packages/platform-control`（api-cli） | `scripts/start-control.ps1:5-6`、`scripts/start-all-services.ps1:69` |
| 3083 | 控制面默认端口（未显式传 `--port`/`PORT` 时） | `packages/platform-control/src/api-cli.ts:100` |
| 3095 | DSH 原生 WebUI 宿主 + `platform-workbench` 插件 | `scripts/start-all-services.ps1:75`、`platform-workbench/src/index.ts:216-245` |
| 3098 | 知识服务 HTTP（与 3095 同进程守护） | `scripts/supervise-services.ps1:38`、`scripts/kcurate-maintenance-20261222.mjs:47` |
| 4310 | 知识服务另一部署位（部署封套/测试口径） | `packages/platform-control/tests/platform-config.test.ts:26` |
| 8817 | 本机脱敏模型 | `scripts/start-all-services.ps1:46` |
| 8080 | 文档问答 llama.cpp | `scripts/start-all-services.ps1:59-61` |
| 8818 | 脱敏工作台 | `scripts/start-all-services.ps1:84` |
| 8088 | `deid-service`（独立 Python 服务） | `deid-service/README.md:10` |

**控制面 API 资源分组**（`http.ts` 内 `segments[1] === '...'` 内联路由，共约 60 组；`/health`、`/metrics`、`/alerts` 在 `http.ts:3247-3252`）：

- 身份与组织：`identity`(13 文件)/`organization` 相关、`admin`、`enterprise`、`projects`、`domains`、`preferences`、`quota`
- 执行：`runs`、`works`、`submissions`、`interactions`（原生问答收件箱）、`handoffs`、`global-stop`、`formation-declarations`、`executions`、`execution-environment`
- 交付：`delivery`、`delivery-packages`、`receipt`（收据）、`assets`、`templates`、`models`
- 知识：`knowledge`、`learning`、`reviews`、`decisions`、`decision-policies`、`decision-policy-rules`、`clinical-corrections`、`defect-patterns`、`evaluations`、`role-evaluation`、`training`
- 运营：`audit`、`ops`、`retention`、`isolation`、`recovery`、`scheduler`（经 `scheduler-progress`）、`metrics`、`alerts`
- 其他：`fs`（受控文件面）、`search`、`sessions`、`session-governance`、`catalog`、`scenario-catalog`、`coverage-matrix`、`spot-checks`、`intervention-quality`、`relays`、`recalls`、`residency`、`usage`、`track-records`、`todos`、`issues`、`defects`、`approvals`、`autonomy`

**知识服务 API**（`packages/platform-knowledge/src/http.ts`，无 `/api` 前缀）：`/health`、`/learning/capture-safe`（`http.ts:571`）、`/learning/cases/*`、`/review/candidates`、`/acceptance/operator`、`/binding/*`、`/releases/{publish,rollback,withdraw,pointer,list}`、`/receipt/{issue,apply,outcome}`、`/retrieval/calls`、`/audit/{anchor,verify,export}`、`/project-profile/*`、`/drafts/*`、`/preferences/*`、`/knowledge/{read,feedback,decision-evidence}`。

**界面**：DSH 原生 WebUI 内的「企业工作台」整页（`packages/platform-workbench/src/client/WorkbenchPage.tsx`，导航＝我的工作/项目空间/应用中心/待我处理/平台设置），以及独立的原生 ESM 前端 `apps/enterprise-workbench`（`apps/enterprise-workbench/README.md:1-8`，只走同源平台 API，不含假对话）。

**CLI/运维入口**：`serve:workbench`、`backup`、`doctor`（`packages/platform-control/package.json:17-25`）。

### 1.3 外部依赖

| 类别 | 依赖 | 证据 |
|---|---|---|
| 插件宿主/框架 | `@deepseek-ai/cordis`、`dsh-tools`、`dsh-host-webserver`、`dsh-sdk-client`、`dsh-skill`、`dsh-user-questions`（peerDependencies） | 各包 `package.json` |
| 模型服务 | 部署审定的模型目录快照（如 `aliyun-token-plan/deepseek-v4.1-flash-1214`，见 `DELIVERY-20261220.md:9`）；本机 llama.cpp 文档问答 8080；本机脱敏模型 8817 | 同上 + `worker.ts:113` |
| 存储 | PostgreSQL 唯一现役（控制面 `EC_CLINICAL_PG_URL`；知识库 PG 命名空间） | `bootstrap.ts:110-114`、`platform-knowledge/src/cordis.ts:1051` |
| 统计运行时 | R（`Rterm`/`Rscript`），用于 Listing 程序执行与 Excel/RDS 产出 | `plugins/dm-listing/src/datasets.ts:11-25` |
| 上游生态 | R 包版本锁定 `R_PACKAGE_LOCK`（openxlsx/Rcpp/stringi/zip） | `plugins/dm-listing/src/output-contract.ts:4` |
| 文件格式 | `fast-xml-parser`、`yauzl`、`fflate`（XML/zip 解析与打包） | 插件 `package.json` |
| 身份源 | 企业身份断言/成员目录（文件或 http 快照），`EC_CLINICAL_MEMBERSHIP_DIRECTORY` | `api-cli.ts:39-60`、`platform-identity/src/index.ts:63-90` |

### 1.4 明确「不做」的边界（代码里有承诺）

- 平台不 import 应用代码，应用登记是纯数据（`platform-control/README.md:3-4`）。
- 控制面不是公网服务，只监听回环（`http.ts:3315`，注释 C-30）。
- 出网白名单只是**派发时的声明校验，不是防火墙**（`child-worker.ts:173-177`、`README.md:171`）。
- 同用户 ABA/TOCTOU 竞态不在承诺范围，需部署侧独立账号 + ACL（`plugins/dm-listing/src/path-boundary.ts:52-58`）。
- 不实现第二套聊天内核、不打包第二份 React（`platform-workbench/README.md:3-6`）。

---

## 2. 架构

### 2.1 分层

```
┌──────────────────────────── 界面层 ────────────────────────────┐
│ DSH 原生 WebUI(3095) + platform-workbench(插件: 页面/代理)      │
│ apps/enterprise-workbench(独立 ESM 前端, 仅调平台 API)           │
│ 插件客户端共享逻辑 plugin-client-common(入口可见性等纯函数)      │
└───────────────▲──────────────────────────────▲────────────────┘
                │ 同源 /platform-workbench/api │ 原生会话/SSE
┌───────────────┴──────────────┐  ┌────────────┴─────────────────┐
│ 控制面 platform-control(3096)│  │ 知识服务 platform-knowledge   │
│ api-cli → http.ts → service  │  │ (3098/4310, cordis bundle)    │
│ → store → PG                 │  │ PG 知识库 + 资产 CAS 目录      │
└──────┬───────────────┬───────┘  └────────────▲─────────────────┘
       │ dispatch       │ 只读快照/HTTP           │ capture/学习/审核
┌──────▼───────┐ ┌─────▼──────────┐             │
│ worker 子进程 │ │ platform-runtime│             │
│ (DSH SDK +   │ │ (ExecutionPlan/ │             │
│  5 个临床插件)│ │  RunLedger)     │             │
└──────────────┘ └────────────────┘             │
   │ 插件内：platform-workbook(XML/zip)          │
   │        platform-viz(图表 spec/render)       │
   │        dm-listing/dm-dvp/edc-build/dm-viz/dm-participants
   └─────────────────────────────────────────────┘
支撑：platform-identity(断言→Principal/成员→数据授权)
```

### 2.2 模块清单

| 单元 | 版本 | 职责（一句话） | 关键入口 |
|---|---|---|---|
| `packages/platform-control` | 0.1.0 | 控制面：应用发布、执行计划绑定、Work/Run 生命周期、交付收据、学习与审核、PG 持久化 | `src/api-cli.ts`、`src/http.ts`、`src/service.ts` |
| `packages/platform-runtime` | 0.1.0 | 纯逻辑内核：确定性 ExecutionPlan + Run 状态机（CAS/fencing） | `src/index.ts`、`src/run*` |
| `packages/platform-knowledge` | 0.1.0 | 公共知识服务：捕获/卫生检查/候选/审核/发布/绑定/检索 | `src/cordis.ts`、`src/http.ts`、`src/service.ts` |
| `packages/platform-identity` | 0.1.0 | 身份断言校验、Principal 推导、成员关系→数据访问授权 | `src/index.ts:63-90` |
| `packages/platform-workbook` | 0.1.0 | Excel/XML（xlsx/XLSX zip）读写基础库 | `src/index.ts` |
| `packages/platform-viz` | 0.1.0 | 图表管线：spec/catalog/option/style/plan/render/design/交付 | `src/index.ts:2-28` |
| `packages/platform-workbench` | 0.1.0 | 原生 WebUI 企业工作台：入口、工作上下文、成果/输入批次视图、同源代理 | `src/index.ts:216-245` |
| `packages/plugin-client-common` | 0.1.0 | 纯客户端共享规则（插件入口按应用可见性） | `src/entry-visibility.ts:2-15` |
| `plugins/dm-listing` | 0.2.14 | Listing 开发与复跑（加密 SAS zip、R 执行、产出校验） | `src/index.ts:397-508` |
| `plugins/dm-dvp` | 0.3.43 | DVP 数据核查计划（方案 PDF、模板工作簿、规则 IR、对账） | `src/index.ts:676-889`、`1421-1572` |
| `plugins/edc-build` | 0.1.4 | EDC 建库（CRF Matrix→BuildSpec→族适配→对账/基准） | `src/index.ts:141-185` |
| `plugins/dm-viz` | 0.1.12 | 图表设计与交付（设计稿→spec→渲染→验收） | `src/index.ts`（19 个 `dm_viz_*` 工具） |
| `plugins/dm-participants` | 0.1.12 | 参与者档案风险监测图表页（14 个 `pt_viz_*` 工具） | `src/index.ts` |
| `apps/enterprise-workbench` | 0.1.0 | 独立前端（工作/项目/成果/运行历史，不含假数据） | `src/app.mjs`、`src/api.mjs` |
| `deid-service` | — | 独立 Python 本地文档脱敏服务（Gradio/Flask 风格，8088） | `deid-service/app.py`、`app_v2.py` |

### 2.3 关键目录

| 目录 | 内容 | 备注 |
|---|---|---|
| `packages/platform-control/src/` | 28 个子域（`delivery`58 文件、`autonomy`41、`pg`34、`training`22、`collaboration`19、`learning`17、`scenarios`17、`api-data`16、`identity`13、`integration`13、`wiring`13 …） | 129,079 行 |
| `packages/platform-control/pg/` | `control-schema.sql`(123 表)、`migrations/`(12)、`schema-ladder.sql`、`rls-policies.sql`、`identity.sql` | DDL 权威副本 |
| `packages/platform-knowledge/src/` | `service.ts`(5237 行)、`http.ts`(2073)、`cordis.ts`(2068)、`hygiene.ts`、`review*`、`release.ts`、`learning*`、`authority/`、`retrieval/` | 44,991 行 |
| `packages/platform-knowledge/pg/` | `knowledge-schema.sql`（v24）、`migrations/`、`rls-policies.sql`、`search-indexes.sql` | 知识 PG 面 |
| `plugins/*/src/` | 工具注册（`index.ts`）+ 域实现（`workflow.ts`/`runner.ts`/`checker.ts`/`knowledge*.ts`） | 5 插件 src 共 39,444 行 |
| `scripts/` | 159 项：验收/演练/回合驱动/门禁（`verify-all.cjs`、`check-development-standard.mjs`、`reason-code-register.mjs`） | 81,221 行 |
| `scripts/lib/` | 回合与演练引擎：`dvp-generation-round`、`dvp-learning-round`、`edc-build-round`、`edc-learning-round`、`knowledge-loop`、`llm-metering-proxy` | 与控制面 formation 对接 |
| `evidence/` | 474 个证据文件（`s3..s6`、`wp-01..03`、`arch-refactor-20261216`、`clinical-learning-20261217`） | 验收留痕 |
| `docs/` | 253 个 md（架构、SRS、ADR、验收、整改、评审） | 见 §7 |
| `fixtures/`、`prototypes/`、`bridge-e2e/` | 合成夹具、概念稿原型、端到端桥接 | 不参与生产 |

### 2.4 核心调用链（入口 → 数据落地）

**链路 A：一次临床工作从创建到产物封存**

1. WebUI(3095) → 同源代理 `platform-workbench/src/index.ts:241`（非 GET/HEAD 先过 `writeOriginAllowed`，`index.ts:149-159`）→ 控制面 `/platform-workbench/api/*`
2. 控制面 `http.ts:3251` 判 `/api/` → `http.ts:3254 authenticate(req)` → `http.ts:3265 stripExternalPrincipalHeaders`（客户端自报主体一律剥离）→ `handleApi`（`http.ts:705`）
3. `createWorkRun`（`service.ts:7988`）→ `createWorkRunShared`（`service.ts:8002`）：冻结 appVersion/releaseDigest/planDigest/输入摘要、绑定知识快照（`bootstrap.ts:137 bindKnowledgeSnapshotPg`，调用点 `bootstrap.ts:1123`）、写 `Work`/`Run` 并追加 input_baselines
4. 派发 `dispatchRun`（`service.ts:11434`）：授权 → 执行域校验 → 发布封禁校验 → 状态必须 QUEUED（DP07，防双启动）→ 恢复栅栏代次 → 工作基线/成员授权复核 → 闭包装配 `resolveExecutor` → 取持久 `dispatch_claims` 槽位 → 启动 child-process worker（`child-worker.ts:438-445` spawn 前做 egress 白名单声明校验）
5. worker 内 DSH 会话调用插件工具（如 `dm_listing_read_workbook`），临床数据在工作区目录内被读取/处理（边界见 §2.5）
6. 完成事实：`exitProven`/`finishReason=completed`/`cleanedUp`/后代结算/输入消费全部为真才 SUCCEEDED，否则 UNKNOWN（`README.md:37-40`）
7. 成果封存：控制面关闭进程后复制字节到 `artifacts/<runId>/<name>` 并复算 SHA-256（`README.md:41-44`），下载 `GET /api/runs/:id/artifacts/:name/download` 逐请求鉴权 + 读取时复验摘要
8. PG 落库：`pg/store/delivery-final-receipt.ts:56-87`、`run-artifacts.ts`、`work-crud.ts` 等 24 个 store 模块。

**链路 B：知识学习闭环（临床经验沉淀）**

1. 插件工具 `dm_listing_knowledge_capture`（`plugins/dm-listing/src/index.ts:626`）→ 控制面/知识客户端 → 知识服务 `POST /learning/capture-safe`（`platform-knowledge/src/http.ts:571`）→ `KnowledgeService.captureSafeAbstract`（`access.ts:369`）
2. 卫生闸：`hygiene.ts:1-11` 单一事实源 `REAL_DATA_PATTERNS`（`hygiene.ts:40+`）拦截真实项目名/方案号/受试者标识/日期/凭据/真实计数；`auto-validation.ts:83-106` 只认同步 `ALLOW`，抛错/Promise/非 ALLOW 一律失败关闭
3. 捕获守卫：评论/对话/模型输出**永不触发自动学习**；指令性文本按数据处理并写审计（`learning/capture-guard.ts:1-11`）
4. 候选 → 审核（`review.ts`/`review-delegation.ts`/`clinicalRoleJudgment.ts`）→ 激活（`/review/candidates/accept`、`/acceptance/operator`）→ 发布 `publishRelease`（`release.ts:154`，指针 CAS）
5. 下一次 Run 创建时按 `knowledgePluginId` 绑只读快照摘要（`bootstrap.ts:137`），worker 经 per-run cordis patch 注入绑定文件（`config.ts` 的 `runBindingFile` 注释）。

**链路 C：Listing 执行收据（旧「收据字段为空」的直接继任者）**

1. `dm_listing_prepare_delivery` → `runner.ts:115` 构造 `ExecutionReceipt{runId, programDigest, inputDigest}` → 结束时写 `exitCode`（`runner.ts:146`）、`outputDigest`（`156`）、`check`（`157`）、`status`（`162/165`）
2. 失败分支保留原因码：`error instanceof ListingError ? error.code : 'OUTPUT_UNAVAILABLE'`（`runner.ts:166`）——**不是空串**
3. 诊断只留 `{logFile, logBytes, tail}`（`runner.ts:169`），不回显原始数据。

### 2.5 数据流与存储（含敏感数据路径）

**存储分工**

| 存储 | 内容 | 证据 |
|---|---|---|
| PG 控制库（`EC_CLINICAL_PG_URL`） | 应用发布、runs、works、outbox、scheduler、delivery 收据、decisions、corrections、role_evaluation | `bootstrap.ts:103-140`；`pg/migrations/*.sql` |
| PG 知识库（同一权威库/命名空间） | knowledge_revisions/events/audit_anchors、learning_cases/proposals、releases/pointers、citations/chunks/tags、assets/asset_versions、usage_facts | `platform-knowledge/pg/knowledge-schema.sql` |
| 库外内容寻址资产 | `<storePath 目录>/knowledge-assets/<sha256>.bin`，tmp→rename 原子写 | `platform-knowledge/README.md:31-40` |
| 产物封存区 | `<control 库目录>/artifacts/<runId>/<name>`，写入即复算摘要 | `bootstrap.ts:106`、`README.md:41` |

**控制面 PG 表域（12 个迁移 + 基础 schema 123 表，摘要）**

- 交付：`delivery_consumer_grants`、`delivery_revision_allocations`、`delivery_eligibility`、`delivery_final_receipts`、`delivery_outbox`（`el-03-final-receipt.sql`、`el-03-consumer-grants.sql`）
- 协作/写租约：`collaboration_revisions`、`write_reservations`、`review_attempts`（`el-04-collaboration.sql`）
- 调度：`scheduler_jobs`、`scheduler_job_attempts`、`scheduler_dead_letters`、`scheduler_outbox_dedup`（`el-06-*`）
- 决定/放行：`explicit_decisions`、`explicit_decision_outbox`、`explicit_decision_receipt_links`、`..._next_round_authority`、`..._next_round_execution`、`run_authorizations`、`run_authorization_revocations`（`el-09-*`）
- 临床更正：`clinical_corrections`、`correction_claims`、`correction_audit`、`correction_receipts`、`correction_previews`、`correction_target_versions`、`correction_decision_outbox`、`correction_sla_alerts`（`el-11-clinical-corrections.sql`）
- 执行事实：`role_evaluation_execution_facts`（`el-16-execution-facts.sql`、`el-16-role-evaluation.sql`）
- 迁移执行：`pg/schema-ladder.sql` 用 `schema_migrations` + `store_identity.schema_version` 记账（`schema-ladder.sql:9-12`），另有 `src/schema-ladder.ts` 运行期阶梯引擎

**患者/临床数据流入流出路径**

```
临床原始文件（SAS zip/需求/ALS/CRF Matrix/方案 PDF）
  └─ 员工放入工作区目录（DM_WORKSPACE_ROOTS 白名单，path.type delimiter 分隔）
      └─ 插件读工具入口逐次校验：assertAllowedWorkspaceRoot(path-boundary.ts:44)
          ├─ 真实路径 realpath + 段级 containment（isWithin）
          ├─ 白名单条目命中家目录/系统目录即剔除；无可用条目 → 全拒（fail-closed）
          └─ 已知残余：同用户 ABA/TOCTOU 竞态（path-boundary.ts:52-58 自述）
      └─ 运行期处理（R 子进程 / XML/Excel 解析），不落本机全局临时区
          └─ 产物写入 run 工作目录 → 控制面复制封存 + 摘要复算（只认封存副本）
              └─ 下载经 API 鉴权 + 读取时复验摘要（篡改 → RUN_ARTIFACT_TAMPERED）
出域（唯一合法通道）：知识捕获
  └─ hygiene/REAL_DATA_PATTERNS 拦截 + 自动验收只看 ALLOW（fail-closed）
  └─ 捕获闸：评论/对话/模型输出不产生候选（capture-guard.ts）
```

> 与旧设计的差别：旧 Python 守护用「沙箱 + 数据目录白名单 + 出域检查点」，新设计改为「插件进程内路径白名单 + 知识捕获卫生闸 + 控制面产物封存」，安全责任被拆到插件与控制面两处（§6 风险 R4）。

### 2.6 异步任务与队列

| 机制 | 实现 | 触发 |
|---|---|---|
| 派发 outbox | `outbox_messages`（`src/schema-tables.ts:210`），带 `recovery_epoch` 代次栅栏（`service.ts:11466-11475`） | 创建 Run 后写入，scheduler 认领 |
| 持久调度器 | `scheduler_jobs`/`_attempts`/`_dead_letters`/`_outbox_dedup`（`pg/migrations/el-06-*`） | `config.scheduler`，有 worker 时默认开（`config.ts:81`） |
| 进度与续跑 | `src/scheduling/progress-{dispatch,lease,reconciliation,recovery-store,resume,runtime}.ts` | 调度循环 + 租约 |
| 学习个案投递 | 控制面 outbox 泵 → 知识服务 `/learning/cases/open`（`config.ts` 的 `knowledgeCaptureServiceUrl` 注释） | 运行结束/显式提交 |
| 审计完整性泵 | `src/autonomy/audit-integrity-{pump,worker,checkpoint}.ts` | 后台泵 |
| 死信/重试 | `scheduling/dead-letter.ts`、`fault/step-failure-wiring.ts` | 失败结算 |
| Windows 作业对象监督 | `scripts/bin/platform-job-supervisor.exe` + `native/PlatformJobSupervisor.cs`（`build-job-supervisor.mjs` 可复现编译） | `worker.executionDomain.kind='windows-job'` |
| 服务守护 | `scripts/supervise-services.ps1:38`（3095+3098 一组、3096 一组） | 进程静默退出即重启 |

**注意**：`formation`（多角色队形执行）默认关闭（`config.ts:83` "disabled by default"），需显式开启；`reconcileOnStartup` 亦默认关闭（`config.ts:82`），意味着异常退出遗留的 STARTING/RUNNING 需人工或外部驱动收敛。

### 2.7 配置加载

- 单一校验入口：`validateConfig`（`config.ts:841`），对未知键直接拒绝启动（见 `config.ts` 内 `runBindingTargetId` 死配置注释：删除后再出现即按未知键拒启）。
- 解析顺序：`--deployment <abs path>`（`PLATFORM_WORKBENCH_DEPLOYMENT`，`deployment.ts:200`）→ 部署 JSON → env 兜底（`config.controlPgUrl ?? EC_CLINICAL_PG_URL`，`config.ts:1221-1225`）。
- Home 解析唯一化：`DSH_HOME` 优先，否则 `.runtime/dsh-home`（`config.ts:1201-1203`）；控制库文件名固定 `control.sqlite`（历史名，实际 PG，`config.ts:1212`）。
- 插件侧配置：`cordis.patch.yml`（每包一份，声明 bundle、`storePath`、`scopes`、`templateTenant`、`enforceReleasePolicy` 等）；`platform-knowledge/README.md:20-45` 是权威示例。
- 开关型配置（易漂移点）：`worker.egressAllowlist`、`worker.executionDomain`、`requireArtifacts`、`requireReleaseApproval`、`requireModelHealth`、`requireModelApproval`、`assetAdmission`、`quotas`、`scheduler.enabled`、`formation.enabled`、`reconcileOnStartup`（`config.ts:57-140`）。

### 2.8 构建与启动

- **无根 `package.json`/`pnpm-workspace.yaml`**：14 个单元各自独立 `pnpm install`，各自 `node_modules` 与 `pnpm-lock.yaml`（已逐一确认，14/14 均有 lock）。
- 构建：每包 `build.mjs` → `esbuild` 打 `src/index.ts` 到 `lib/`，`tsc` 出 `.d.ts`（`platform-runtime/build.mjs:1-14`、`dm-dvp/build.mjs:1-20` 额外产 `lib/client.js`）。构建脚本形态在 8 个包 + 5 个插件间高度重复（§6）。
- 门禁：`scripts/verify-all.cjs`（扫描各包 `package.json` 校验 name/version/type/main/exports/engines/README/scripts.verify，再跑全局检查：`check-development-standard`、`verify-applications`、知识校验、storage-contract、reason-code、fixture-isolation、upstream-readonly；`verify-all.cjs:46-96`、`98-148`）。`DELIVERY-20261220.md:5` 记录最近一轮 52/52 通过（未在本机复跑）。
- 开发期自动门禁：`.claude/settings.json` PostToolUse 钩子跑 `scripts/check-development-standard.mjs`（`CLAUDE.md:7`），规则含插件互引与包边界（`check-development-standard.mjs:1-27`）。
- Node 版本固定 `.nvmrc` = 24.9.0；CI 双 OS 跑 guard + 逐包 install + `verify-all`（`.github/workflows/verify.yml:22-48`、`80-93`）。
- 启动：`scripts/start-all-services.ps1`（8817 模型 → 8080 文档问答 → 3096 控制面 → 3095 WebUI → 8818 脱敏工作台，`start-all-services.ps1:46-95`）；控制面单启 `scripts/start-control.ps1`（默认 3096、显式 `-Store` 才覆盖）。

---

## 3. 功能清单（按模块，★ = 与临床业务直接相关）

**控制面（platform-control）**

| 功能 | 临床相关 | 证据 |
|---|---|---|
| 应用发布/版本冻结/紧急封禁 | ★ | `registry.ts`、`release/`、`service.ts:11454`（`APP_RELEASE_BANNED`） |
| Work/Run 生命周期、CAS、fencing、取消结算 | ★ | `service.ts:7988/10718/11434`、`platform-runtime/README.md:11-19` |
| 执行计划确定性 + 摘要校验 | ★ | `platform-runtime/src/index.ts`、`README.md:5-9` |
| Worker 派发/闭包装配/制品覆盖声明/环境白名单 | ★ | `worker.ts:113`、`child-worker.ts:173-177`、`README.md:19-33` |
| 成果封存 + 授权下载 + 篡改检测 | ★ | `README.md:41-44` |
| 原生问答收件箱（run_interactions） | ★ | `README.md:47-50` |
| 输入批次（input_baselines） | ★ | `README.md:51-53` |
| 交付终稿收据 + 消费者授权 | ★ | `delivery/final-receipt-routes.ts:204-314`、`pg/store/delivery-final-receipt.ts:56-87` |
| 临床数据更正（corrections + SLA 告警） | ★ | `pg/migrations/el-11-clinical-corrections.sql` |
| 显式决定包/放行依据/下一轮授权 | ★ | `pg/migrations/el-09-*`、`autonomy/decision-*` |
| 知识捕获守卫 + 学习投递 | ★ | `learning/capture-guard.ts`、`learning/review-dispatch.ts:187-287` |
| 角色评估与训练回合（role-evaluation） | ★ | `training/role-evaluation-gate.ts`(2118 行)、`pg/migrations/el-16-*` |
| 全局停止/抽检/干预质量/缺陷台账 | ★ | `autonomy/global-stop-*.ts`、`ops/defect-ledger.ts` |
| 恢复：备份/恢复闸/恢复纪元链 | ★ | `recovery/{restore-guard.ts,recovery-epoch.ts,guarded-restore-pg.ts}` |
| 多租户隔离/配额/驻留/保留策略 | ★ | `isolation/`、`ops/retention-policy.ts`、`residency` 路由 |
| 审计完整性（哈希链 + 锚点） | ★ | `autonomy/audit-integrity.ts`、`platform-knowledge/src/audit-anchor-file.ts` |
| 指标/告警/通知 | — | `http.ts:716-745`、`ops/alerts.ts` |

**知识服务（platform-knowledge）**

| 功能 | 临床相关 | 证据 |
|---|---|---|
| 安全抽象捕获（capture-safe）+ 卫生检查 | ★ | `http.ts:571`、`hygiene.ts`、`safety.ts` |
| 学习个案开案/裁定/提案 | ★ | `http.ts:611`、`learning-cases.ts`、`learning.ts` |
| 候选审核与双评审裁定 | ★ | `review.ts`、`review-delegation.ts`、`clinicalRoleJudgment.ts` |
| 发布/回滚/撤回/指针 CAS/发布策略闸 | ★ | `release.ts:154-172` |
| 知识绑定（run 快照）与再验证 | ★ | `binding.ts`、`binding/`、`revalidation` 路由 |
| 检索/引用/上下文装配/语料 | ★ | `retrieval/`、`citations`、`context-assembly.ts`、`corpus.ts` |
| 资产（模板）内容寻址存储 | ★ | `README.md:31-40` |
| 个人偏好/草稿/项目档案与更正 | ★ | `personal.ts`、`profile/`、`http.ts` `/project-profile/*` |
| 审计锚点/导出/校验 | ★ | `audit-anchor-file.ts`、`http.ts` `/audit/*` |
| 角色知识（临床角色/标准） | ★ | `clinicalRoles.ts`、`clinical-standards.ts` |

**插件（业务能力，全部 ★）**

- `dm-listing`（22 个工具）：`scan_project`/`read_workbook`/`read_sheet`/`describe_dataset`/`overview`/`inspect`/`read_requirements`/`save_requirements`/`save_program`/`prepare_delivery`/`read_artifact`/`recover_interrupted`/`list_tasks`/`status`/`validate_synthetic`/`source_case_check`/`open_demo`/`manual_methods`/`scenario_methods` + 3 个知识工具（`src/index.ts:397-508`、`626`）
- `dm-dvp`（17 个工具）：`read_protocol`/`read_workbook`/`parse_workbook`/`validate_rules`/`render_checks`/`coverage_plan`/`suggest_cases`/`materialize_card`/`reconcile`/`write_workbook`/`methods`/`overview`/`scan`/`status` + 3 个知识工具（`src/index.ts:676-889`、`1421-1572`）
- `edc-build`（10 个工具）：`compile`/`from_design`/`reconcile`/`benchmark`/`als_normalize`/`als_diff`/`als_dictionary_rebind`/`als_evidence_verify`/`attribute_round`/`knowledge_capture`（`src/index.ts:141-185`）
- `dm-viz`（19 个工具）：`design_extract`/`design_pair`/`design_compile`/`plan`/`target_plan`/`build`/`render`/`verify`/`deliver`/`import_xlsx`/`define_dataset`/`describe_dataset`/`rbqm_apply`/`methods`/`status`/`source_case_check` + 3 知识工具
- `dm-participants`（14 个工具）：`design_extract`/`design_pair`/`build`/`render`/`verify`/`deliver`/`import_xlsx`/`describe_dataset`/`methods`/`status`/`source_case_check` + 3 知识工具

**身份（platform-identity，★）**：断言校验 → 操作员主体（`user:<subject>`）→ run 级服务主体（`service:run:<runId>`，随 run 消亡）（`src/index.ts:83-90`）；成员关系 → 数据访问授权；不实现控制面策略（保持解耦）。

**工作台（workbench / app，★）**：我的工作/项目空间/应用中心/待我处理/平台设置；工作控制台＝原生会话＋运行侧栏；成果只按 `sealedAt` 事实展示；未绑定会话如实显示 `needs-binding`（`platform-workbench/README.md:44-58`）。

**运维脚本**：回合驱动（`dvp-generation-round`/`dvp-learning-round`/`edc-build-round`/`edc-learning-round`）、演练（`ent-01..ent-08`、`s3..s6`）、计量代理（`llm-metering-proxy`）、模型路由同步（`model-route-sync`）、知识治理（`kcurate-maintenance-20261222.mjs`、`knowledge-audit-verify.mjs`）。

---

## 4. 技术债与风险清单

分级：**必须改**（影响安全/交付正确性）/ **可以改**（可维护性）/ **暂不动**（有明确理由）。

| 编号 | 级别 | 问题 | 证据 | 建议 |
|---|---|---|---|---|
| R1 | 必须改 | **DDL 双源**：`pg/control-schema.sql`（运行时加载，`store.ts:993`）与 `src/schema-tables.ts`（运行期建表）各写一份；注释声称由 `scripts/pg-schema/emit-pg-ddl.ts` 生成，但该脚本**在仓库中不存在**（`find` 无结果，仅 `store.ts:983`、`platform-knowledge/pg/knowledge-schema.sql:1`、`docs/AI-TEAM-SYSTEM-BRIEF-20261222.md:51` 引用） | `store.ts:983-993`、`schema-tables.ts:1-5`、`schema-ladder.sql:1-8`、`platform-knowledge/pg/knowledge-schema.sql:1-2` | 恢复生成器或明确「SQL 为唯一权威、TS 只读」，加一致性校验门禁 |
| R2 | 必须改 | **配置注释与启动实况漂移**：`config.controlPgUrl` 注释称"未设置时 dev/test 保持 SQLite"，实际 `openControlStore` 无条件抛 `CONTROL_STORE_PG_REQUIRED`（"SQLite 回落已删除"）；知识服务 README 仍以 `platform/knowledge.sqlite` 为缺省，代码已改为 PG 命名空间派生 | `config.ts:57-60` vs `bootstrap.ts:110-114`；`platform-knowledge/README.md:16,24` vs `cordis.ts:1051,1370-1373` | 改注释/README，或在 `validateConfig` 加 dev 提示 |
| R3 | 必须改 | **控制面单文件过载**：`service.ts` 14,111 行（含创建/派发/取消/收据/学习/审核全部门面），`http.ts` 3,328 行内联 ~60 组路由 | `service.ts`、`http.ts:705-3237` | 按域拆 facade（delivery/learning/autonomy），路由抽表驱动；拆前先加跨域契约测试 |
| R4 | 必须改 | **出域控制被拆散且多为声明式**：旧「沙箱+检查点」退场后，路径白名单在插件内（`path-boundary.ts`）、出网白名单只是 spawn 声明校验非防火墙（`child-worker.ts:173-177`）、知识卫生闸是启发式正则（`hygiene.ts:1-11` 自述"检测是启发式的"） | 三处如上 | 部署层补 ACL/防火墙；把"声明校验"在文档与验收口径中明确标为非对抗性 |
| R5 | 必须改 | **安全闸门默认关闭**：`formation` 与 `reconcileOnStartup` 默认关（`config.ts:82-83`）；`PLUGIN_SOURCE_CASE_GATE` 默认关，关闭时守卫工具直接返回 `PLUGIN_SOURCE_CASE_GATE_OFF`（`source-guard.ts:16-24`、`dm-listing/src/index.ts:582`） | 同上 | 至少把"关闭即跳过来源核对"在结果里标红，避免验收误读为已核对 |
| R6 | 可以改 | **测试体量与源码体量失衡**：测试文件 1,226 个、约 25.8 万行（含夹具）对 22.2 万行 src；但分布极不均：`platform-workbook` 仅 1 个测试文件、`plugin-client-common` 1 个、`apps/enterprise-workbench` 3 个 | 各包 `tests/` 统计 | 公共包（workbook/viz）优先补契约测试 |
| R7 | 可以改 | **构建脚本重复**：13 份近乎同构的 `build.mjs`（esbuild+tsc+external 处理），无共享实现 | 各包 `build.mjs` | 抽 `scripts/lib/build-package.mjs`（与"无根 workspace"一并治理） |
| R8 | 可以改 | **异常吞掉**：`catch {}` 在 control src 有多处"best effort"（如 `knowledge-ownership.ts:97`、`writer-lease.ts:93/138/171`），部分为回滚兜底合理，但无日志 | 同上 | 区分"可静默"与"需留痕"，后者接 `correlationId` 日志 |
| R9 | 可以改 | **硬编码 Windows 环境**：启动脚本写死 `D:\project\company\ec-clinical-dsh`、`D:\package\Nvm\nodejs\node.exe`、`D:\llm\...`；`dm-listing` 依赖 `taskkill.exe`/`tasklist.exe` 绝对路径 | `start-all-services.ps1:13-18`、`start-control.ps1:16`、`dm-listing/src/{runner.ts:67,130,datasets.ts:49}` | 抽 env/配置文件；非 Windows 走替代实现 |
| R10 | 可以改 | **打包一致性校验只覆盖 1/5 插件**：仅 `dm-listing` 有 `release.mjs build/verify/approve`（manifest 摘要 + `productionDataEnabled:false`） | `dm-listing/scripts/release.mjs:1-33`、`release-lib.mjs:1-30` | 其余插件复用同一 release 库 |
| R11 | 可以改 | **超长文件**：`platform-knowledge/src/service.ts` 5,237、`platform-workbench/src/api.ts` 3,075、`client/i18n.ts` 2,660、`pg/pg-platform-store.ts` 2,510、`training/role-evaluation-gate.ts` 2,118 | `wc -l` | 按域拆分，先拆纯函数 |
| R12 | 暂不动 | **无根 workspace / 无统一依赖锁**：14 套 `node_modules` + 14 个 lock，依赖版本可能跨包漂移（当前 14/14 均有 lock，可接受） | 各包 `pnpm-lock.yaml` | 规模再大时引入 workspace，现在收益不足以抵消迁移成本 |
| R13 | 暂不动 | **旧 Python 通道残留**：`deid-service`（Python）与本机 llama.cpp/脱敏模型仍独立部署，不在控制面生命周期内（属部署责任） | `deid-service/README.md`、`start-all-services.ps1:46-64` | 保持独立，接口层补健康检查 |

---

## 5. 四项既有发现逐条复核

> 复核方法：`git ls-tree -r 647be23`（新树）+ 全仓 `grep -r` + `git log --all -S<符号>`。四个符号在新树命中数均为 0；`git log -S` 只命中旧分支末提交 `3374f9f`（引入/删除点）。

| 项 | 结论 | 说明 |
|---|---|---|
| a) `listing_code_lane._scrub` 调用未导入的 `sanitize_error`，NameError 被吞成空串，收据字段为空 | **已重构（模块整体退场）** | 新树无 `dsh-clinical-data-guard/`、无 `listing_code_lane`、无 `sanitize_error`（`git ls-tree -r 647be23 \| grep -c` = 0）。旧文件在 `3374f9f:dsh-clinical-data-guard/security/listing_code_lane.py:47-55`（`_scrub` 内 `except Exception: return ""`）。继任实现：`plugins/dm-listing/src/runner.ts:115-169` 收据显式写 `status/exitCode/outputDigest/check`，失败保留原因码（`:166`），不再有"吞异常→空串"通道 |
| b) `dataInterceptionEnabled=false` 时全局旁路；本机 PUT 切换且仅校验 Origin | **已重构（全局开关删除）** | 新树无 `dataInterceptionEnabled` / `data-interception-policy.js`。旧实现见 `3374f9f:dsh-clinical-data-guard/src/data-interception-policy.js:11-60`。继任为三道**不可一键旁路**的机制：①出网白名单 `worker.egressAllowlist`（`config.ts:404-411`、`child-worker.ts:438-445`，且明确"声明校验非防火墙" `child-worker.ts:173-177`）；②控制面请求鉴权 `authenticate` + 剥离外部主体头（`http.ts:3254,3265`）；③同源写校验 `writeOriginAllowed`（`platform-workbench/src/index.ts:149-159`，`cross-site` 拒绝、Origin 主机须等于 Host）。**残余**：`if (!origin) return true`（`:152-153`）——无 Origin 头的写请求放行（依赖上游鉴权兜底），属上述 R4 同类风险 |
| c) 发行包与源码脱节：`dsh-clinical-data-guard` 缺 `package-lock.json`，tgz 含已删除模块 | **已修复** | 旧目录整体不存在（命中 0）；新树 14 个单元 **14/14 均有 `pnpm-lock.yaml`**；仓库内不再提交任何 `.tgz`（`git ls-files \| grep -E '\.tgz$'` 为空）；`dm-listing` 的发布链有产物自校验：`buildCandidate → verifyCandidate(archive) → approveCandidate(provenance)`，输出带 `manifest.buildDigest` 与 `productionDataEnabled:false`（`plugins/dm-listing/scripts/release.mjs:18-30`、`release-lib.mjs:1-30`）；全量门禁 `verify-all.cjs:46-96` 逐包校验 `scripts.verify`。**残余**：仅 1/5 插件有该发布链（R10） |
| d) 收据 HMAC 依赖 `EMERALD_SIGNING_SALT`，空盐不签名，`start.ps1` 未设置 | **已重构（机制变更，同类缺口仍在）** | 新树无 `EMERALD_SIGNING_SALT`、无 `start.ps1`。现在有两条独立密钥路径：①恢复纪元哈希链 HMAC-SHA256，密钥 `DSH_RECOVERY_EPOCH_HMAC_KEY`，未注入时**退化到源码常量键** `dsh-recovery-epoch-hmac-fallback-v1`，仅生产环境告警不阻断（`packages/platform-control/src/recovery/recovery-epoch.ts:60-95`，常量 `:66`、告警 `:68-73`、取值 `:87-94`）；②角色凭据签名，密钥进程内随机生成、不落盘（`identity/role-credential-wiring.ts:239-243`）。**残余**：仓库内无任何启动脚本或文档注入 `DSH_RECOVERY_EPOCH_HMAC_KEY`（`grep -rn` 于 `*.md/*.ps1/*.json/*.yml` 为空），即"生产靠告警提醒、脚本不注入"的缺口与旧 d) 同型（R2/R4 一并处理） |

---

## 6. 未覆盖与待确认

1. **未运行任何测试/门禁**：`verify-all`（约 70–80 分钟）、各包 `npm run verify`、浏览器真测均未执行；`DELIVERY-20261220.md` 中的 52/52、R4/E1/L1 结果属**该文档自述**，本次未复算。
2. **未读取运行时产物**：`.runtime/`、`workspace/`、`workspace-edc/`、`artifacts/` 不在仓库内（`.gitignore` 之外），无法核对实际库内数据、收据实际状态、知识候选真实条数。
3. **未审计 PG 实库**：表结构来自 SQL/TS 定义，未连库验证实际 schema 与迁移版本（`schema_migrations` 内容）。
4. **未覆盖 external 上游契约**：`@deepseek-ai/*` 包内部行为（cordis 生命周期、dsh-host-webserver slot 契约）按 README 与调用点推断，未读上游源码。
5. **未逐个通读 1,226 个测试文件**：测试结论基于文件分布与关键用例抽样（如 `platform-control/tests/control-plane-review-fixes-round3-20261221.test.ts`）。
6. **`evidence/` 474 个文件仅抽样**：作为交付留痕引用，未逐份复核真实性。
7. **未评估**：多地区部署的数据驻留实现细节（`residency` 路由与 `pg/rls-policies.sql` 只做了存在性确认）、备份恢复演练结果、`deid-service` 模型效果。

---

## 7. 关键文件路径索引

| 主题 | 路径 |
|---|---|
| 控制面 HTTP 入口与鉴权 | `packages/platform-control/src/http.ts:705`、`:3251-3265`、`:3315` |
| 控制面门面（Work/Run/交付/学习） | `packages/platform-control/src/service.ts:7988`、`:10718`、`:11434` |
| 存储装配与 PG 强制 | `packages/platform-control/src/bootstrap.ts:103-140`、`:1123` |
| 配置校验 | `packages/platform-control/src/config.ts:57-140`、`:841`、`:1201-1225` |
| 控制面 DDL | `packages/platform-control/pg/control-schema.sql`、`pg/migrations/*.sql`、`pg/schema-ladder.sql`、`src/schema-tables.ts:210` |
| 执行计划/Run 内核 | `packages/platform-runtime/src/index.ts`、`README.md:5-19` |
| 知识服务入口 | `packages/platform-knowledge/src/cordis.ts`、`src/http.ts:571,611`、`src/access.ts:369` |
| 知识卫生与捕获闸 | `packages/platform-knowledge/src/hygiene.ts`、`src/auto-validation.ts:83-106`、`platform-control/src/learning/capture-guard.ts` |
| 知识发布 | `packages/platform-knowledge/src/release.ts:154-172` |
| 交付收据 | `packages/platform-control/src/delivery/final-receipt-routes.ts:204-314`、`src/pg/store/delivery-final-receipt.ts:56-87` |
| 恢复纪元 HMAC | `packages/platform-control/src/recovery/recovery-epoch.ts:60-95` |
| 角色凭据签名 | `packages/platform-control/src/identity/role-credential-wiring.ts:239-243` |
| 工作台页面/代理 | `packages/platform-workbench/src/index.ts:149-159,216-245`、`src/client/WorkbenchPage.tsx` |
| Listing 数据边界 | `plugins/dm-listing/src/path-boundary.ts:18-58` |
| Listing 执行收据 | `plugins/dm-listing/src/runner.ts:115-169` |
| Listing 发布链 | `plugins/dm-listing/scripts/release.mjs`、`scripts/release-lib.mjs` |
| 应用能力声明 | `plugins/*/application.json` |
| 门禁 | `scripts/verify-all.cjs:46-148`、`scripts/check-development-standard.mjs:1-27`、`.github/workflows/verify.yml:22-93` |
| 启动 | `scripts/start-all-services.ps1:13-95`、`scripts/start-control.ps1:1-25`、`scripts/supervise-services.ps1:38` |
| 架构/需求文档 | `docs/DSH临床智能体平台-系统架构设计文档-定稿-V1.0-20261216.docx`、`docs/DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md`、`docs/ARCH-G0-DECISION-REGISTER-20261204.md`、`docs/ACCEPTANCE-TEST-PLAN-20261210*`、`docs/CODE-ARCHITECTURE-REVIEW-20261213.md`、`docs/AI-TEAM-SYSTEM-BRIEF-20261222.md` |
| 交付自述 | `DELIVERY-20261217.md`、`DELIVERY-20261220.md` |
