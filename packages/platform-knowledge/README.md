# @ec-clinical/platform-knowledge

平台公共知识服务与独立 Cordis bundle。业务插件通过 `ctx.clinicalKnowledge` 使用它，
不得在自身包内复制或拥有该服务生命周期。

## 安装与验证

```bash
cd packages/platform-knowledge && pnpm install
```

```bash
cd packages/platform-knowledge && PATH="/d/package/Nvm/nvm/v24.9.0:$PATH" npm run verify
```

bundle 配置可指定存储路径（相对 `DSH_HOME` 或绝对路径）；缺省为 `platform/knowledge.sqlite`。
**工具入口必须声明可信授权范围**（M1-01）：未在 `scopes` 中列出的插件调用一律失败关闭，参数不能改写
插件身份/组织/区域，只能收窄到允许项目；语料检索还需声明 `corpusDocPrefixes`。

```yaml
- id: ec-platform-knowledge
  name: '@ec-clinical/platform-knowledge/cordis'
  config:
    storePath: platform/knowledge.sqlite
    corpusDocPrefixes: ['docs/']
    # 模板作为插件资产：生成端只传 pluginId 时用此租户对齐注册记录（跨租户显式读取仍隔离）。
    # 声明后，异租户注册/固定按 TEMPLATE_TENANT_MISMATCH 拒绝（写读同键，避免注册成功却永远 EMPTY）。
    templateTenant: { orgId: org-a, region: cn }
    # 生产发布闸门：给出策略并把强制位打开，否则 A4/A5 闸门不生效。
    # enforceReleasePolicy: true
    # releasePolicy:
    #   policyVersion: h05-policy-1
    #   approvedBy: <组织发布方具名主体>
    #   allowAudienceRelease: true
    #   allowDefaultPromote: false
    #   maxShrinkEntries: 2
    #   maxShrinkRatio: 0.1
    #   minObservationMs: 259200000
    #   minCanarySamples: 20
    #   expiresAt: '2027-03-31T00:00:00.000Z'
    scopes:
      - pluginId: dm-dvp
        orgId: org-a
        region: cn
        allProjects: true
```

## 模板资产存储（v14 / REG-12、REG-03③）

- 公共库**不再**把模板字节作为 `asset BLOB` 存入 `dvp_templates`；新库不创建该表。
- 库内只存通用不可变引用：`knowledge_assets`（sha256、字节数、媒体类型、相对路径）+
  `knowledge_asset_versions`（owner_plugin_id/租户/版本/资产引用/pin）。
- 字节按内容寻址落在**库外** `<storePath 所在目录>/knowledge-assets/<sha256>.bin`，写入走
  tmp→rename 原子替换；资产文件缺失时解析失败关闭，不退回默认版。
- 控制面备份清单同时覆盖 `knowledge-assets/`（`knowledgeAssets` 段），篡改/缺失会在恢复前被校验拒绝。
- 旧 `dvp_templates` 表迁移后**只读保留**；清退需保留期限、备份复验与另行批准（计划 §6）。

## 身份接线（M1-01 剩余）

部署侧配置 `IdentityScopeConfig`（`parseIdentityScopeConfig` / `deriveScope`）把已验证的
Principal（身份服务派生，非模型自报）映射到各插件的知识范围声明。Principal 的 `pluginIds` 是上限，
未授权插件拒绝（`KNOWLEDGE_PLUGIN_NOT_AUTHORIZED`）；未绑定插件拒绝（`KNOWLEDGE_PLUGIN_NOT_BOUND`）；
组织/区域缺省继承 Principal；项目集合来自绑定声明。配置拒绝未知字段、重复插件与错误 schema。
本模块只定义数据合同与纯函数派生，不认证身份、不读取凭据、不发起网络请求。

## 知识智能体定义与覆盖门禁（M2-01/M3-02）

- 每个纳管插件在 `knowledge/manifest.json` 提供 schemaVersion 2 智能体定义（身份/版本/负责人/主题与工具映射/反馈投影/验证器/黄金集/适用范围）；解析入口 `parseKnowledgeManifest`，未知字段与断链引用一律拒绝。
- `KnowledgeAgentRegistry` 支持多版本并存与显式激活；同版本内容冲突拒绝，停用清理注册并保留历史。
- 发布覆盖门禁：`node scripts/verify-knowledge-coverage.mjs [--release]`，分母来自仓库根 `knowledge-assembly.json`，未登记目录、缺定义或悬空黄金集均阻断。
- 合同细节见 [插件知识智能体合同](../../docs/KNOWLEDGE-AGENT-CONTRACT.md)。

## 文档语料（KA10）与 Run 快照（KA11）

- `scripts/ingest-knowledge-docs.mjs` 把 `docs/**/*.md` 按标题切成带行号与标题路径的分片，幂等写入 `knowledge_chunks` + `knowledge_chunks_fts`；文档 digest 变化才整体替换该文档分片。
- 工具 `platform_knowledge_docs_search` 返回带 `doc_path#L起始-结束` 的引用与摘录，**引用不替代原文**；查询词 ≥3 码位走 FTS5，短词降级 SQL LIKE（`searchMode` 如实区分）。
- 控制面创建 Run 时对 `descriptor.knowledgePluginId` 声明知识域的应用，只读读取 `readSnapshot(path, {pluginId, projectId})`（摘要 + 实际修订集合）并写入 `run.knowledge`；摘要公式与 `KnowledgeService.snapshot` 逐字节一致，新 Run 用新集合、在途 Run 不漂移。控制面**不写**知识库。
- `searchPinned(context, snapshot)` 在固定修订集合内检索：升级不改变原 Run；撤回/撤权/不可用逐条进入 `evidence.excluded`；`cite` 记录最终引用并与实际返回对账。详见[插件知识智能体合同](../../docs/KNOWLEDGE-AGENT-CONTRACT.md)。
- 事件投影 `captureFromProjection` 按 `(eventId, contributor, projectionVersion)` 幂等；跨进程回执按摘要与请求幂等且一次性，重复不产生第二次状态变化。

## 部署批准目录

种子导入的批准目录是**部署数据**，不在平台包源码里：本仓库部署为根目录 `knowledge-catalogue.json`
（与 `knowledge-assembly.json` 同级），由部署/发布方维护；平台包只提供加载与精确判定
（`src/catalogue.ts` 的 `parseApprovedCatalogue` / `loadApprovedCatalogue` / `createCatalogueChecker`，
不含任何默认路径或默认条目）。

- 通过 profile 覆盖层（如 `scripts/setup-worker-profile.cjs` 的 governance patch）给
  `ec-platform-knowledge-catalogue` 行写 `config.path`（指向目录 JSON 的**绝对路径**，随部署变化）。
- 目录缺失或非法时目录 bundle 装配失败，知识服务取不到 checker，种子导入失败关闭
  （`KNOWLEDGE_SAFETY_UNAVAILABLE`）；检索、消费等其余知识功能不受影响。
- 改目录等于改部署输入：新增/修改条目必须走发布评审，并在条目上登记 `pluginId` / `reviewedAt` /
  `reviewRef`（仅供覆盖报告与追溯，不参与判定）。

## 激活语义

- `CANDIDATE` 候选可检索（显式 `states`），不进入默认 ACTIVE 检索。
- 已安装验证器的固定用例通过，只证明工具回归（`TOOL_REGRESSION_ONLY`）。
- 只有候选声明的全部 `claims` 都被该验证器 `coverage` 覆盖且用例通过，才转为 `ACTIVE`
  （`CONTENT_CLAIMS`），回执记录已验证的 claims。
- 无 claims、部分覆盖、测试失败、候选变化或验证器替换均不激活。

## 服务凭据映射与监听约束（DSH-006/007，2026-11-27）

L1 HTTP 面按路由类分通道：员工/模型路由走 `headerIdentityAuthenticator`（通道 token + x-dsh-subject
转发头）；服务间路由（`SERVICE_ROUTES`：/binding/*、/snapshot/resolve、发布写、/receipt/*）走
`credentialAuthenticator` 的**封闭凭据映射**。

- **凭据 → 固定主体**：`http.serviceCredentials: [{ token, actorId, kind: operator|service|validator, orgId?, region? }]`。
  命中 token 即返回配置的固定 principal；转发头与请求体一律不参与——**绝不信任客户端自报 kind/actor**。
  模型面 `agent` 不是合法服务凭据种类。签发（/receipt/issue）要求 operator/service，回执（/receipt/apply）
  要求 validator 且 actorId 与签发 `issuedTo` 一致（服务端裁决）。
- **启动前校验**（`resolveHttpConfig`，配置错误拒绝启动）：`env:VAR` secretRef 就地解析（env 缺失拒绝；
  实际密钥只存在于解析结果，不写配置、不进日志）；**非回环监听必须带通道 token**——无 token 仅显式受控
  回环开发模式（缺省绑 127.0.0.1）；凭据 1..N、解析后 token 不重复、员工通道与服务凭据**不同值**
  （通道隔离是"普通 token 不进服务路由"的前提；解析值比较，换环境变量名绕不过）。
- **客户端凭据路由**（`HttpKnowledgeAccess` 选项 `{ token, serviceToken, validatorToken }`）：服务间路由
  优先专用凭据且不携带主体转发头；未配置专用凭据时回落通道 token（D05 §4 显式开发态；企业态服务端
  按映射拒绝）。/receipt/apply 用 validatorToken，其余服务路由用 serviceToken。
- **装配**（cordis `apply`）：配置 `serviceCredentials` 后服务间路由只接受映射主体，员工通道 token 不再可用；
  不保留任何隐式免鉴权回退。控制面对应键：`knowledgeServiceRouteToken` / `knowledgeServiceValidatorToken`
  （platform-control config，装配时强制与员工 token 不同值）。

## 并发与“单写者”的实际含义

- **服务唯一写者**：`KnowledgeService` 是该库的唯一写入口；插件/控制面只经它写。
- **SQLite 层保证**：WAL + `BEGIN IMMEDIATE` + `busy_timeout` 让**跨进程并发写**被串行化且安全
  （`tests/remediation-binding.test.mjs` 的双进程竞争用例验证 CAS 语义）。因此“单写者”指的是
  服务所有权边界，而不是“SQLite 不能多进程写”。
- **只读消费者**：控制面文件口（`snapshot-readonly`）以只读连接读库，不参与写竞争。

## 检索（schema v2）

- 存储 v2 自动迁移（v1 库打开时原地补建全文索引与标签行，不改写既有修订）。
- 查询词全部 ≥3 个码位且不含引号时走 **FTS5 trigram 全文检索**（`searchMode: 'FTS5_TRIGRAM'`）：
  作用域/状态/标签过滤、按 id 取最新命中修订、排序（作用域级别 → bm25 → id）与分页均在 SQL 内完成，
  只解码当前页；命中语义为 trigram 短语包含于记录字段值（不含 JSON 结构记号）。
- 短词（<3 码位）、含引号词、空查询或 FTS 不可用的环境降级为**作用域 Unicode 子串扫描**
  （`searchMode: 'SCOPED_UNICODE_SUBSTRING'`，与 v1 语义一致；空查询匹配全部）。
- 未命中如实返回零，不回落到“最新 N 条”；每插件沉淀合同见各插件 `knowledge/manifest.json`
  与 `scripts/check-development-standard.mjs`。

## L01-B/C 经验反馈与学习闭环

- **反馈账本与检索事实分离**：`recordFeedback` 记录 `RETRIEVED` / `USED` / `VALIDATED` / `CORRECTED`
  四种事实。`RETRIEVED`/`USED` 是调用方带 `runId` 的陈述；`VALIDATED` 必须命中该修订已应用的
  `ACTIVATED` 验证回执（工具成功或模型自评不能产生）；`CORRECTED` 仅 operator 可记且必须带封闭
  `correctionCode`。账本没有自由文本字段；同一 `(runId, kind)` 幂等。
- **项目读集不因知识扩大**：反馈先按上下文做可见性判定（跨项目/租户目标与不存在不可区分）；
  检索、事件、反馈共用同一隔离规则（`tests/isolation.test.mjs`）。
- **运行时学习开关**：`setLearningEnabled(operator, false, code)` 停用期间 `capture` 与反馈失败关闭
  （`LEARNING_DISABLED`）；检索、独立验证/激活、消费、快照、发布与插件种子导入继续工作。
  状态与最近事件见 `learningState()`；无标志行 = 既有部署的 ENABLED。
- **可度量的评估报告**：`evaluationReport` 只报告账本/回执能证明的采用率、纠正率与验证通过率；
  同类失败复发率与回归率需要控制面 Run 历史，报告在 `requiresRunHistory` 中显式列出而不伪造数值。
- **替代与结构化撤回原因**：`supersede` 要求替代目标可见且 ACTIVE，旧修订置 `SUPERSEDED` 并记录
  替代目标；`setState`/`withdrawRelease` 接受封闭 `RevocationCode`（未传时账本按 `OTHER` 兼容）。
- **发布评测引用有语义**：`publishRelease({ evalReportRef })` 不只校验 64-hex 形状，还必须命中本插件、
  本清单某条目已应用的 `ACTIVATED` 回执；未知摘要或目标不符分别拒绝（`RELEASE_EVAL_REF_UNKNOWN` /
  `RELEASE_EVAL_REF_TARGET_MISMATCH`）。
- **治理收口（可选策略 + 显式动作）**：`feedbackPolicy.autoRecall.correctionsThreshold`（≥2）配置后，
  ACTIVE 修订累计到阈值条不同记录者的 CORRECTED 反馈会**自动撤回**（`AUTO_RECALLED`，未配置绝不触发）；
  `requestRevalidation / revalidationRequests / resolveRevalidation` 把“待复核”落成台账，检索命中带
  `revalidationPending`，新修订激活自动关闭旧请求；`setTenantLearningEnabled` 提供组织级开关
  （租户键优先于全局键）。
- **运行使用聚合（跨服务评估通道）**：控制面在 Run 终态把 `{runId, knowledgeId, revision, outcome}`
  推给知识服务（`POST /usage/run`，service 凭据；无业务内容、无项目标识）。`evaluationReport` 据此给出
  `runUsage`（runs/succeeded/failed/failureRate）；复发率/回归率的语义分类仍列在 `requiresRunHistory`。

## 复盘任务（ADR-0005 L-C）

学习个案 → 候选的提炼由**插件知识智能体**完成，且必须在**操作者触发**的任务里进行；不是运行结束时的自动副作用，也不是产生该运行的 agent 自提自批。bundle 装配时（可选探测 `ctx.get('skills')`，dsh-skill 未装配则跳过）注册技能 `knowledge-review`，注册 disposer 挂进本包 `ctx.effect`，插件卸载即撤销。

- **工具清单与用途**（均为按插件 scope 的只读/受限动作）：
  - `platform_knowledge_learning_cases`：按插件列出学习个案（`status` 可过滤 `PENDING`/`NO_REUSABLE`/`PROPOSED`/`CONFLICT`，`limit` ≤200）。个案只含标识与结局（来源事件 ID/runId/假设键/状态/时间戳），不含正文、路径或工具输出。
  - `platform_knowledge_candidates`：列出本插件 CANDIDATE 候选元数据（`knowledgeId`/`revision`/`state`/`contentDigest`/`createdAt`，有来源事件引用则带 `eventRef`），**不返回方法正文**；候选不进入默认检索。
  - `platform_knowledge_learning_case_dispose`：把个案记为 `NO_REUSABLE` / `PENDING` / `CONFLICT`（CONFLICT 必须给 ≤200 字符 reason）。**操作者动作**：必须在操作者触发、授权的复盘任务中执行；只写个案台账结局，不改任何知识记录；已提案（PROPOSED）个案不可改判。
  - `platform_knowledge_search` 新增可选 `states`（`CANDIDATE`/`ACTIVE`，默认仍 `['ACTIVE']`）精确指定状态集合；`includeCandidates` 行为不变。
  - 候选提交仍走 `platform_knowledge_capture_safe`（必带 `sourceCaseId`，止于 CANDIDATE）；查看运行事实用控制面既有工具（`platform_run_get` / `platform_run_artifacts` / `platform_run_events`）。
- **边界**：提炼出的抽象不得含项目正文、本机路径、受试者信息、工具输出原文或项目代号（卫生检查拒绝并只回类别计数）；候选止于 CANDIDATE，激活另需独立合成验证或操作者证据验收，任何模型侧工具都不能产生 ACTIVE；个案不是知识——不进修订表、不进索引、不进快照。
- **验收**：每个被处理的 PENDING 个案要么有来源它的候选（capture_safe 回执带 sourceCaseId），要么有明确处置结局；复盘报告只列个案 ID、结局与候选 ID。

本包只负责状态与回执，不声称任何方法正文已被业务评审。