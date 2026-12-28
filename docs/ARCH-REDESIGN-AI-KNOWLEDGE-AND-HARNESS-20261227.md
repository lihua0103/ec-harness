# 系统 AI 知识库与 Harness 自主能力重构设计 v2.1（临床经验复用与开源技术对照）

**版本 v2.1 · 2026-12-27 · 状态：设计提案（未实施、未验证），不替代 [现行架构单一入口](clinical-doc/01-系统架构设计.md)。**

> **开发入口：§3–5。** §0–2 和附录仅为迁移前问题定位，不是实现范例。P1 删除旧写入，P2 删除旧消费、镜像与次数门禁；不得用开关、兼容别名或故障回退恢复旧行为。保留审计证据和仍有独立价值的验证能力。

## 0. 版本说明与自纠

v1 对本仓库真实代码的覆盖不完整，特此更正后重写为 v2：

| v1 的问题 | 实况（本轮只读核对） |
|---|---|
| 只按旧知识路径（`KnowledgeService` / `knowledge_revisions`）与缺陷清单推演 | 仓库已有 **统一知识库子系统** `packages/platform-knowledge/src/unified/`（14 文件、约 4,764 行，迁移 `pg/migrations/uk-01-unified-knowledge.sql` 新增 16 张表，[UNIFIED-KNOWLEDGE-IMPLEMENTATION-20261225.md](UNIFIED-KNOWLEDGE-IMPLEMENTATION-20261225.md) 有逐条落点），是 2026-12-25 已落地的新权威路径；v1 的"资产模型/自动录入/决策点/隔离卫生闸"多处与它重复或未对准 |
| 照抄缺陷清单条目 | 工作树 2026-12-27 已改动若干条：DVP 主题改读 manifest（12 个主题）、DVP 覆盖护栏可部署配置、Viz 维度开放为形状校验、KT 场景族已开放为 token——清单 #9/#11/#13 部分或全部已过期 |
| 未核对缺陷条目的代码落点 | #10 剩余的是枚举/SKILL 文案；#18 "禁读人工 ALS" 是 `plugins/edc-build/src/skill.ts:14` 的提示词文字；Listing 的 `STOP_AUTO_OUTPUT_HUMAN_CONFIRM` 是 `plugins/dm-listing/knowledge/manifest.json:434` 的 manifest 数据 |
| 设计偏向通用范式 | v2 全部落在当前存在的接口/表/函数上：既有什么、缺什么、改哪里，附代码锚点 |

本轮核对范围：`packages/platform-knowledge/src/{unified/*, service.ts, retrieval.ts, catalogue.ts, embedding/config.ts, safety.ts, schema.ts, consume-plugin.ts, binding.ts, pg/snapshot-readonly.ts}`、`packages/platform-control/src/{knowledge-*.ts, worker.ts, scenarios/scenarios.v1.ts, learning/knowledge-capture.ts, config.ts}`、`plugins/{dm-dvp,dm-listing,dm-viz,edc-build}/` 相关文件与各插件 `knowledge/manifest.json`、`docs/adr/ADR-0004/0005/0015`、`docs/UNIFIED-KNOWLEDGE-IMPLEMENTATION-20261225.md`、`docs/知识库工程师能力清单.md`、`docs/DSH-PLUGIN-DEVELOPMENT-STANDARD.md`。**未运行任何测试、未改源码、未启服务。**

---

## 1. 当前系统真实能力盘点

### 1.1 统一知识库子系统（新路径，2026-12-25 已落地）

| 能力 | 代码事实（锚点） |
|---|---|
| 知识对象 | `unified/types.ts` `KnowledgeEntry`：`knowledgeId/revision/orgId/region/originPluginId`、`knowledgeType ∈ {METHOD, BUSINESS_RULE, FORMAL_TEMPLATE, EDC_ADAPTATION}`、`scopeCategory ∈ {GENERAL, OPERATIONAL, STATISTICAL, MEDICAL}`、`topics`、6 维适用性 `applicability{edcFamilies, scenarioFamilies, pageSets, studyDesigns, analysisApproaches, dataStandardVersions}`、`content` 五要素 `{conclusion, reason, method, applicability[], counterexample[]}`、`source{type, pointer, registeredBy, fileRef?, taskRef?}`、`trigger`（7 种，含 `USER_CORRECTION` / `HUMAN_BETTER_PRACTICE`）、`confirmationState ∈ {UNVERIFIED, VERIFIED, FAILED, EXPERT_CONFIRMED}`、`status ∈ {ACTIVE, SUPERSEDED, REVOKED}`、`conflictWith`、`supersedes` |
| 检索 | `unified/runtime.ts:retrieve`（≤3 次查询）：① `store.routeRefs(topics)`（`topics @> jsonb`，ACTIVE，LIMIT 500）② `store.lexicalRefs(topics, terms)`（**在声明主题内** `LOWER(content::text) LIKE %term%`，term 按空白切分、≥2 字符、最多 8 个）③ `batchGetEntries`；排序 `retrieval.ts:rankEntry` = 主题精确 ×1e6 + 适用标签 ×1e4 + 词法分 ×100 + 确认态权重（VERIFIED/EXPERT_CONFIRMED 30、UNVERIFIED 10）+ 冲突 -5；适用性未声明记 `UNDECLARED` 不当通用；`partitionHits` 分出 `INJECTABLE / PENDING_HUMAN / CONFLICT`；命中返回四要素（缺失标 `UNKNOWN`） |
| 决策点与闭合 | 插件 `knowledge/manifest.json` v3 声明 `decisionPoints`（实测：dm-dvp 12、dm-listing 6、dm-participants 3、dm-viz 4、edc-build 5 个）、`topicMap`、`applicabilityDimensions`；`unified/decision.ts`：`REQUIRED` 必查不可免查、`CONDITIONAL` 可免查（三类理由：`NO_BUSINESS_JUDGMENT` / `ALREADY_LOADED` / `KNOWLEDGE_UNAVAILABLE`，五项齐全）、`NEVER` 不查；`rejectWholeRunExemption` 拒绝"本次运行无知识"整单声明；`unified/runtime.ts` `bindTask/startDecisionPoint/declareSkip/closeDecisionPoint/evaluateRunClosure/recoverRun` |
| 自动录入与卫生 | `runtime.ts:ingestExperience`（HTTP `POST /unified/ingest`）：校验来源必填、主题非空、拒绝模型自报确认态；`unified/hygiene-gate.ts` 拦截项目标识/文件结构标识/个体站点标识/原文连续片段（默认 12 汉字/6 英文词）/方案特异性参数/五要素不齐；通过后**直接 INSERT 为 `ACTIVE` + `UNVERIFIED`** 并追加到当前统一发布版本；连续两次拒绝写 `recordGap`；`ingestAtTaskEnd` 为任务结束自动录入入口（零命中/无适用知识触发） |
| 验证/确认/纠正 | `applyValidationResult`（只认 `service`/`validator` 身份、正/反/边界用例齐、真实 `exitCode` 与退出证据；失败且与既有用例相反则 `revokeEntry`）、`confirmExpert`（仅 `expert` 身份）、`recordUserCorrection`（v2 盘点时默认连续 3 次自动撤回；§4.1 提议改为按原因和影响范围处置，尚未实施） |
| 变更传播 | `checkChanges`（撤回/取代/发布移动/模板失效水位）、`revokeEntry`、`affectedBy`（反查受影响 Run/决策点/产物）、`citeForDecision`、`registerArtifact`（登记时事务内再核对撤回） |
| 模板授权 | `unified/template-authorization.ts`：正式模板独立版本/签署人/来源白名单/OOXML 结构检查，入参模板选择被拒；`authorizeTemplate/bindTemplateForTask/revokeTemplate` |
| 冲突 | `recordConflictsFor`（显式 conflictsWith + 同首主题同适用性且 `conclusionsConflict`）、`listConflicts/resolveConflict` |
| 统一主题表 | `unified/topics.ts` `UNIFIED_TOPICS`：**15 个主题写在源码常量里**（版本 `2026-12-25.1`），带各插件别名映射；`resolveUnifiedTopic` 同名多义拒绝 |
| 旧路径镜像 | `unified/legacy-mirror.ts`：统一条目写入时同事务镜像到旧 `knowledge_revisions`（`scope:'shared'`、`ACTIVE`；`title=conclusion` 截 500、`method` 截 50,000）；撤回/取代同步旧状态；**单向（unified → legacy）** |
| 服务/HTTP 面 | `service.ts:unifiedRuntime/sharedUnifiedRuntime`（与旧库共用 PG）；`/unified/*` 24 条路由（topics/ingest/bind/decision/start/retrieve/adopt/skip/close/check/revoke/cite/artifact/register/validate/expert-confirm/publish/template/...、recover/closure/conflicts/.../correction）；`access.ts:unifiedClosure` 供控制面读取闭合事实 |
| 训练入口 | `unified/training-entry.ts`：只接受目录地址一个输入，写死路径/文件清单/子目录/默认值一律拒绝；`inference-policy.ts`：核实不足即禁止原件进推理通道 |
| 生产装配缺口 | `sharedUnifiedRuntime(tenant)` 只传 tenant——**未传 `options.validator`**；生产里 `confirmExpert/applyValidationResult/ingestExperience/ingestAtTaskEnd` 都靠外部调用者触发 |

### 1.2 旧知识路径（仍在消费端在用）

| 能力 | 代码事实（锚点） |
|---|---|
| 记录与检索 | `schema.ts` `KnowledgeDraft/KnowledgeRecord`（扁平规则字段 + 可选 `cardMeta`/`pattern`/`claims`/`authority`）；`service.ts:searchPinned` 固定快照检索默认是 `terms.every(term => text.includes(term))`（规范化小写子串全含）；`embedding/config.ts` `parseEnabled` 缺省 false（混合检索/向量/重排 flag off，ADR-0015） |
| 准入与验证 | `catalogue.ts` 部署批准目录精确摘要 allowlist（`knowledge-catalogue.json` 实测 29 条：dm-dvp 26、edc-build 3；主题词表 15 个）；`captureSafeAbstract` 必须带真实 `sourceCaseId` 且个案为 `PENDING`、学习开关开启；`proposeFromCase`；`validateWithReceipt` claims/coverage/回执；`publishRelease` 发布清单 + 指针 CAS；撤回台账 |
| 绑定与消费 | `knowledge-binding.ts` 把 Run 知识绑定（只含标识/摘要）写 `knowledge-binding.json` + per-run patch 投给 worker；`readOnlySnapshot`（PG）：**有发布指针时 = 清单条目 ∪ 当前 project 域 ACTIVE；无指针时 = 活库 ACTIVE**；`roleKnowledgeTopics`（2026-12-27 新增）仅把岗位主题并集作为派发摘要排序提示 |
| 角色/提示注入 | `role-cards/role-experience.ts` 全部从静态 `ROLE_CARDS_V2` + `CLINICAL_STANDARDS` 派生（无学习内容）；`role-cards.v2.ts` 中 `clinical.dm-lead`/`clinical.dm-programmer`/`clinical.qc` 的 `knowledgeLens.topics` 为空数组；`worker.ts` 注入岗位经验段、`clinical-role-judgment/1` 固定结构化输出契约（`clinicalRoleJudgment.ts` 上限：角色 ≤16、每角色 claims ≤64、每数组 ≤16） |
| 控制面 | `knowledge-retrieval-gate.ts`（生成类 Run 需"检索调用记录 ≥1"，缺省模式 `observe`）；`knowledge-capture-gate.ts`（缺省 `off`）；`knowledge-decision-closure.ts`（闭合校验：`REQUIRED` 无检索记录或零命中/无适用即 INCOMPLETE；`knowledgeDecisionClosure` 缺省 `auto` → 沿用 `knowledgeRetrievalGate` 模式 = `observe`）；`learning/knowledge-capture.ts` 只在终态/QC/纠正/决定包时入队学习个案到**旧**知识服务 outbox；`knowledgeReview`/`knowledgeCuration` 配置默认未启用且互斥；`knowledge.auto-adoption` 缺省 false |
| 学习闭环 | `learning/autonomous-learning-loop.ts` 仅 DVP 单项目"生成→评分（compareRound）→学习→独立 QC ENDORSE 激活"；旧 CLI `scripts/dvp-generation-round.mjs` / `dvp-learning-round.mjs` 保留为评测工具 |

### 1.3 工作树 2026-12-27 已发生的变化（缺陷清单部分过期）

| 变化 | 实况 |
|---|---|
| DVP 检索主题 | `plugins/dm-dvp/src/knowledge-seeds.ts`：`DVP_KNOWLEDGE_TOPICS` 改读 `knowledge/manifest.json` `taxonomy.topics`（12 个）；`DVP_REQUIRED_RETRIEVAL_TOPICS` 读 manifest `decisionPoints` 中 `REQUIRED` 的主题；`METHOD_TOPICS` 仍是 5 个常量（仅供旧映射/测试） |
| DVP 覆盖护栏 | `plugins/dm-dvp/src/coverage.ts`：`resolveCoverageGuardrail(raw)` 支持部署配置逐键覆盖 4 个比率；**默认常量仍 0.95 / 1.5 / 0.95 / 1.5 在代码中**；`index.ts` `SKILL_CONTENT(guardrail)` 用同一取值渲染提示 |
| Viz 维度 | `plugins/dm-viz/src/source-guard.ts`：维度解释改为形状校验（≤64 字符、非空、无控制字符、三方一致），注释写明"开放词表，2026-12-27 用户裁定" |
| KT 场景族 | `platform-knowledge/src/safety.ts`：`CARD_SCENARIO_FAMILIES` 只作内置目录，`isCardScenarioFamily` 接受任意 `^[a-z][a-z0-9._:-]{0,63}$`；**`CARD_PAGES`（EC/FEC/MR/Dynamic/FORMAT）与 `CARD_SLOT_MISSING_BEHAVIORS`（2 值）仍封闭** |
| 岗位主题排序 | `platform-control/src/knowledge-binding.ts:27-37` 新增 `runRoleKnowledgeTopics`（只影响排序，不扩大来源） |
| 插件提示词/数据 | `plugins/edc-build/src/skill.ts:14`"不得读取人工交付 ALS/库设计"是提示词文字；`plugins/dm-listing/knowledge/manifest.json:434` `STOP_AUTO_OUTPUT_HUMAN_CONFIRM` 是 manifest 决策点策略（数据）；`plugins/dm-listing/application.json` `listingTypes` 4 类是应用描述符数据 |

### 1.4 Harness 接入的真实形态（最关键）

`platform-knowledge/src/unified/hooks.ts:attachUnifiedKnowledgeHooks` 挂在 `agent/pre-step`：读取绑定文件 → 对该场景/插件在 manifest 声明的每个非 `NEVER` 决策点：`startDecisionPoint` → `evaluateDecisionTrigger({businessJudgment:true, modelIntent:'SEARCH'})` → `retrieve(queryIntent: "知识检索 {stage} {topics}")` → 命中全部记 `adopted:false, reason:'自动预取命中，是否采用由模型/工具决定'` → `closeDecisionPoint`。后台 fire-and-forget，错误吞掉。文件头注释明说：**"知识注入仍由既有固定消费面按绑定快照提供"**——即统一检索命中**不进入模型上下文**，只进使用账。Worker 的模型上下文里可见的知识仍来自旧路径快照摘录 + 插件固定消费工具（如 `dm_dvp_methods`）。

---

## 2. 真实缺口（基于以上代码事实）

| # | 缺口 | 为什么是根因（代码级） |
|---|---|---|
| G1 | **双权威 + 双消费面分裂** | 统一库是 12-25 新权威，但模型只消费旧库：镜像单向 unified→legacy（`legacy-mirror.ts`），plugin 工具/绑定快照读 `knowledge_revisions`；`searchPinned` 是子串全含；有 legacy 发布指针时镜像条目不在清单内，可能根本进不了快照；旧库向统一库无回写。知识"录了"不等于"模型看得见" |
| G2 | **统一库没有生产级生产者** | `ingestExperience` 仅由 `POST /unified/ingest` 与测试调用；`ingestAtTaskEnd` 无生产调用方；控制面 `knowledge-capture.ts` 的学习个案仍投旧知识服务；人工基准学习仍是旧 CLI/固定步骤；`sharedUnifiedRuntime` 未装配 `validator`。→ 统一库的 7 种触发、自动录入、gap 记录在真实运行中没有活水源 |
| G3 | **统一检索召回弱且主题封闭** | 召回只在 manifest 声明的主题内：`routeRefs` 按 `topics @> jsonb`；`lexicalRefs` 对 `content::text` 做 `LIKE %term%` 且 term 按空白切——中文无空格整句成为一个 term，几乎不命中；2 字滑窗只在 `rankEntry`（主题路由之后）生效；无 embedding/混合/重排；`UNIFIED_TOPICS` 15 个主题是源码常量，新领域要改代码发版 |
| G4 | **角色经验仍是静态卡** | `role-experience.ts` 纯静态派生；关键岗位 `knowledgeLens.topics=[]`；统一条目适用性 6 维里没有岗位维度（`KnowledgeRequest.caller.businessRole` 只做记录）；没有"按角色合成的实践简报" |
| G5 | **流程门禁替代知识价值** | 统一决策点：`REQUIRED` 零命中/无适用 → `INCOMPLETE` → 闭合门禁失败；`rejectWholeRunExemption` 拒绝整单无知识声明；hook 用模板句代模型检索并把 adoptions 全置 false；旧门禁以"调用记录≥1"判完成；DVP `retrieval-gate.ts` 写入前要求 Run 已有 ≥1 检索记录；Worker 注入 `clinical-role-judgment/1` 固定 JSON 契约与 16/64/16 上限——这些都以"机制"之名限制了 Harness 自主与诚实（零命中是合法答案） |
| G6 | **两套治理模型不兼容** | 统一库：卫生闸通过即 `ACTIVE` + `UNVERIFIED`，只有 `confirmationState`；旧库：`CANDIDATE→ACTIVE` + `claims/coverage` 回执 + 发布清单 + 撤回台账；同一知识在两边的状态/验证/撤回语义没有映射契约；统一库 `validator` 默认未装配，`/unified/validate` 与 `applyValidationResult` 的可用性依赖外部调用 |
| G7 | **作用域模型缺项目级** | 统一条目只有 org/region + `scopeCategory`（业务口径类别，不是访问范围）；卫生闸拒绝项目标识意味着项目特定经验无法原样入库；统一条目镜像到旧库强制 `scope:'shared'`；没有"项目经验 → 参数化去项目化 → 共享"的流水线与血缘字段 |
| G8 | **生命周期/效果回流未闭环** | 统一库有 usage/edges/corrections/gaps 表与 `checkChanges`，但无有效期/再验证触发、无按使用效果/纠正率的降权规则、gap 表没有消费任务（补盲队列）、冲突只有 `resolveConflict` 接口没有工作台与通知；旧库有 `autonomous-learning-loop` 但只驱 DVP |
| G9 | **工程基线不可信** | 缺陷清单 #1–#5、#33–#35：4351 通过/90 失败、`verify-all` 未跑、工作树 355 个未提交改动（本轮 `git status --short` 实测）、旧文档与实际代码存在代际差（v1 自身也踩了这个坑） |

---

## 3. 目标架构：在统一知识库上演进为"单一经验知识平面"

**核心决定：不另外造第三套知识模型。** 统一知识库子系统（`unified/*`）成为唯一知识权威与唯一检索/决策/使用账链路；旧 `KnowledgeService/knowledge_revisions` 仅供一次性迁移和对账，切换后删除在线读写及镜像入口。

```mermaid
flowchart TB
  subgraph H["Harness 执行面（自主）"]
    W["Worker / 原生会话"]
    T["知识工具：unified_search / read / adopt / cite / propose / report_gap"]
    PT["插件工具 + 校验器（dm_dvp_* 等，读统一库适配层）"]
  end
  subgraph CP["控制面（权威治理）"]
    B["Run 绑定/冻结任务范围"]
    D["决策点/使用/依赖边账（unified decisions/usage/edges）"]
    S["学习任务调度：基准对照/补盲/复核/再验证"]
    A["身份/授权/审计/发布审批"]
  end
  subgraph UK["统一知识库（唯一权威，演进现有 unified/*）"]
    IN["摄入：ingestExperience + 生产者适配器"]
    HG["卫生闸 + 去项目化 + 作用域/血缘"]
    RT["检索：主题路由 + 全文/2-gram + 向量(可选) + 重排(可选)"]
    LG["条目/修订/发布/撤回/冲突/确认态/有效期"]
    GAP["缺口表 + 使用/效果账"]
  end
  SRC["人工交付件/评审/纠正/运行结局/标准语料"] --> S
  S -->|"受治理学习 Run（授权域内）"| W
  W -->|"五要素候选 + 来源引用"| IN
  W --> T --> RT
  PT --> RT
  B -->|"任务冻结索引"| RT
  RT -->|"命中+四要素+确认态+标注"| W
  W -->|"采用/引用声明"| D
  D --> GAP
  GAP --> S
  IN --> HG --> LG --> RT
  LG -->|"待发布/待确认"| A
```

**保留的既有资产（不重写）**：统一库的卫生闸、五要素、适用维度、决策点/使用账/依赖边/变更传播/撤回/模板授权；旧库的 claims/coverage 可执行验证器、发布清单/指针做法（迁移到统一库发布）、learning outbox 的幂等重试机制；`knowledge-binding.json` 的投递通道；外部包边界规范与"写目标+验收"的开发规范。

---

## 3.1 开源方案调研：按临床问题选机制，不按产品选架构

2026-12-27 核对以下六个公开仓库默认分支 README。第二列是上游说明，第三列是本系统设计判断，不是上游承诺。未做部署、性能或临床有效性验证；引入依赖前须固定版本、核对许可证及数据流。本次不新增依赖。

| 官方资料 | 可核对的机制 | 本系统取舍及验证方式 |
|---|---|---|
| [RAGFlow](https://github.com/infiniflow/ragflow/blob/main/README.md) | 模板分块、可视化干预、依据引用 | 对获准的非临床标准资料保留条款、例外与版本定位；测试切块后是否丢掉否定条件。引用可追溯不等于结论成立。 |
| [Haystack](https://github.com/deepset-ai/haystack/blob/main/README.md) | 可组合的检索、过滤、排序和路由 | 将召回、适用判断、排序、上下文装配分别测量，区分“没找到”和“找到后被截断”；不把管线变成模型固定操作步骤。 |
| [LlamaIndex](https://github.com/run-llama/llama_index/blob/main/README.md) | 连接器、索引、检索器、查询引擎及重排模块可扩展 | 各插件只适配输入与检索意图，输出同一知识修订引用；同一授权与任务快照下，插件与通用工具不得给出不同生效版本。 |
| [pgvector](https://github.com/pgvector/pgvector/blob/master/README.md#hybrid-search) | PostgreSQL 全文与向量混合检索，可用 RRF 合并排名 | 先测中文词法与术语别名；再以相同授权集合评估向量和倒数排名融合。短缩写、否定词、罕见例外单独计分。不以相似度代替适用判断。 |
| [Graphiti](https://github.com/getzep/graphiti/blob/main/README.md) | 增量更新时序关系，支持历史查询 | 分开记录业务生效期与系统获知时间；用既有修订和依赖边回放方案修订前后差异，暂不引入图数据库。 |
| [LangMem](https://github.com/langchain-ai/langmem/blob/main/README.md) | 后台提取、整合、更新记忆及显式记忆工具 | 仅从允许的非临床抽象中提炼经验，不保存原始会话；测试重复归并后少见分支是否还能召回。记忆更新不授予正式依据资格。 |

## 3.2 临床经验的复用单元与覆盖判据

**保存可迁移的判断方法，按当前任务重建具体结论。** 项目只是来源和授权边界，不是经验分类目录。一次经历可拆成多个独立主张；一个主张可关联多个来源。沿用五要素，补足以下语义，避免复制整份项目交付件：

- **问题与风险**：要防止什么遗漏，涉及哪些业务对象、时间关系、决策和下游交付件。
- **稳定方法与变量**：哪些检查原则可复用，哪些参数必须从当前获批依据取得。缺参时列为待核实，不从历史项目补值。
- **适用分支**：前提、排除条件、反例、例外处置、验证办法及依据版本。合并相似条目时保留差异分支、反向证据及各自来源；频次低不是删除理由。
- **证据与权限**：区分观察、推断、已验证方法和正式要求。跨项目只复用独立授权的抽象条目；不能通过来源指针反查无权访问的内容。

**合成示例：访视窗核查。** 稳定方法是先识别访视类型、时间锚点、窗口边界与例外，再判断能否比较。甲方案按首次给药，乙方案按随机化，丙方案对非计划访视另有规定。乙不采用甲的锚点，不应否定方法；丙应命中例外而非直接发出超窗质疑。若算法在边界日算错，停用该算法修订，保留锚点选择经验。验证用第四个未见方案，改变术语和参数，并覆盖锚点缺失、边界日及方案修订。

**全面性以可核对的范围衡量，不以库大小或 Top-K 衡量。** 由业务负责人按当前批准要求和关键质量风险建立版本化覆盖清单，独立于检索结果。起始视角包括研究设计与版本、访视与时间、入排与随机化、给药与暴露、安全性与合并用药、实验室与单位、终点与随访、外部数据对账、跨表一致性、缺失及例外；关联 EDC、DVP、Listing、医学复核、统计和可视化等交付影响。清单可扩展，不要求每项任务覆盖所有领域，也不限定只能查清单内主题。

按风险点记录“有证据覆盖 / 有依据不适用 / 证据不足 / 冲突待解”，留存责任角色与修订引用。另记是否检索、命中、展示、采用及拒用原因。未评估项单列，不得默认为不适用。对关键缺口发起补盲或人工核实；允许完成分析和草稿，但未解决关键要求不得正式放行。由独立复核者用反例和跨域关系查清单本身的遗漏。

## 4. 分域设计（逐项对应真实代码）

### 4.1 资产与生命周期（在 `KnowledgeEntry` 上演进，不新表）

现状已有：4 类知识类型、4 类口径类别、6 维适用性、五要素、来源、触发、确认态、冲突、取代、撤回、依赖边、模板授权。**旧条目可兼容读取；消费必须有明确授权，项目范围只用内部不透明引用，插件适用性不授予访问权**：

| 新字段（设计） | 用途 | 为什么不能靠现有字段 |
|---|---|---|
| `scope: 'project' \| 'plugin' \| 'shared'` + `projectId?` | 项目经验与共享经验的显式作用域：检索时按 Run 项目过滤；共享化需新建条目 | 现有 `scopeCategory` 是口径类别（GENERAL/OPERATIONAL/STATISTICAL/MEDICAL），`mirrorDraft` 把镜像写死为 `shared`（G7） |
| `applicability.businessRoles?: string[]` | 角色镜头维度（RoleLens）；`any` 通配；未声明≠通用（沿用现有 `evaluateApplicability` 语义） | 现有 6 维无岗位；`KnowledgeRequest.caller.businessRole` 只记录不检索 |
| `validity?: { validFrom?, validUntil?, revalidateWhen? }` | 有效期与再验证触发（标准版本变更、工具/模型变更、负反馈阈值） | 现有条目没有过期概念（G8） |
| `lineage?: { derivedFrom?: ref[]; deprojectizedFrom?: ref; supersedes? }` | 去项目化/泛化血缘与取代链 | 仅有 `supersedes`（同 id 新修订），无法表达"源自项目条目生成的新共享条目" |
| `entryKind?: 'experience' \| 'rule' \| 'exemplar'` | 语义类型辅助检索/展示；缺省由 `knowledgeType` 推导 | `knowledgeType` 是业务类型（METHOD/BUSINESS_RULE/EDC_ADAPTATION），不足以区分经验与范例 |
| `usageStats?`（可派生，不必存列） | 检索→采用→结局→纠正汇总，用于排序与再验证 | usage/edges/corrections 表已有原始事实，缺聚合读口与权重（G8） |

**生命周期与确认态（统一现有两套模型，而不是新建状态机）**：

```
写入：卫生与授权检查 → 按主张记录 UNVERIFIED；授权域内可按风险作为线索找回，不直接成为正式依据。
确认：验证回执只覆盖实际测试的主张和条件；专家确认同样限定范围、版本和用途。
发布：候选提出 supersedes 不改变旧版；新修订满足对应使用条件后，原子发布新清单并切换相同范围的旧版。
冻结：Run 绑定不可变清单；撤权、撤回和到期实时否决，回退也不得恢复失效权限。到期进入再验证队列。
```

**呈现与可用性按确认态与风险分层**（关键修正：不再用"能不能完成 Run"管知识质量）：

- 已验证且当前适用的方法可 `INJECTABLE`。未验证的低风险方法可自动作为带边界的核查建议，不要求逐条人工审批。风险按误用后果判断，不由类型标签决定。
- 涉及医学判断、统计决策或改变正式业务要求的经验，未确认时仅提示待核实问题，不给出可直接执行的断言。正式依据须匹配当前有效批准文件；存在解释争议时由对应专业责任人裁决，机器验证不能替代该裁决。
- **反馈按原因处理**：本次不适用只记录分支；证据不足保留待核实线索；条件不同则拆分并存；同条件矛盾暂停争议结论并复核；已证伪的主张退出正向检索，必要时另建核实过的避错提示。重复纠正触发归因，不按次数全局撤回。单次确证的严重错误立即停用并追踪影响，不等待累计。
- `FORMAL_TEMPLATE`：继续只走独立 `template-authorization`（已有）。

### 4.2 学习来源与生产者接线（解决 G2：这是"学不进"的真正断点）

统一库已有强入口（`ingestExperience`、`ingestAtTaskEnd`、7 种触发、gap 表），缺的是**生产者**。全部用现有 HTTP/runtime 接口接，不再另造摄入协议：

| 来源 | 生产者在哪 | 接入方式（具体接口） |
|---|---|---|
| **A. 人工基准**（人工交付件/范文） | 控制面学习任务调度（新增 Job 类型，受治理 Run） | ① 控制面登记基准工件摘要+目录引用（training-entry 只传目录地址）② 本地确定性程序完成结构对照与白名单检查，Harness 仅接收非临床抽象或合成案例；临床数据不得进入模型、向量化、重排或记忆，授权不构成例外。③ 产出五要素候选 + 来源指针，调 `POST /unified/ingest`，`trigger: HUMAN_BETTER_PRACTICE`（无 AI 对照的范文用 `REFERENCE`）④ 按 §4.1 区分可找回的线索、可复用方法和正式依据，独立合成案例验证迁移性。**取代旧 `dvp-*-round` 固定步骤脚本的生产角色**（保留为评测回放） |
| **B. 运行与纠错** | 控制面 `learning/knowledge-capture.ts`（已有 outbox/终态/QC/纠正事件） | 在现有捕获点增加向统一库的投递：终态零命中/无适用 → `/unified/ingest`（`trigger: ZERO_HIT`/`NO_APPLICABLE_KNOWLEDGE`）或调 `ingestAtTaskEnd`；人工纠正 → `/unified/correction`（`recordUserCorrection` 改按 §4.1 归因，不以次数撤回）；纠正里带可复用方法 → `USER_CORRECTION` 新修订 |
| **C. 缺口驱动补盲** | 知识服务 gap 表（`recordGap` 已由卫生拒绝写入；扩展零命中/无适用/低采用） | 新增补盲调度：读 `knowledge_unified_gaps` 与 usage/edges 统计 → 生成补盲任务（Harness 蒸馏或转人工专家提问/登记）→ 产出入 `ingestExperience` 或 `HUMAN_EXPERT` 来源条目 |
| **D. 标准/SOP/公开语料** | 人工登记或语料导入 Job | `source.type: REFERENCE` + 可核对指针（条款定位），不得把未验证规则直接当 `RULE` 注入；经确认后升 `VERIFIED/EXPERT_CONFIRMED` |
| **E. 存量旧库** | 一次性迁移器 | 旧 `knowledge_revisions`（种子、已批准目录条目、旧学习候选）按 `LEGACY_MIGRATION` 转入统一库并保留摘要/来源指针；离线单次迁移、幂等核对，保留审计映射，不建立反向镜像（G1） |

**统一 propose 工具**：给 Harness/知识智能体 `knowledge_unified_propose`（参数：五要素、topics、适用维度、来源指针、可带 `supersedes`/`conflictsWith`），服务端固定以 `AUTO_INGEST` 来源入 `ingestExperience`（卫生闸 + 不可自报确认态已有）；模型仍不能自报 VERIFIED/EXPERT_CONFIRMED（现有 `SELF_ASSERT_CONFIRMATION_KEYS` 拒绝）。

### 4.3 检索与 Harness 消费（解决 G1/G3/G5）

**目标：模型上下文里的知识来自统一库，由 Harness 用真实意图检索，不再靠模板句与调用次数。**

1. **召回升级（在 `unified/runtime.ts:retrieve` 内演进）**：
   - 第 1 路主题路由（保留）：`routeRefs`，主题 = 声明主题 ∪ 请求主题 ∪ 词表别名展开（`topics.ts:topicAliasesOf`）；`UNIFIED_TOPICS` 从源码常量迁为**数据注册**（库表/部署登记 + manifest v3 自动注册，沿用 12-27 DVP 主题读 manifest 的方向）。
   - 第 2 路全文/字符 n-gram（修正现有 LIKE）：改用 PG 全文/trigram（或应用层 2-gram 生成 token 后索引）对中文有效，不再依赖空格分词；`lexicalRefs` 的 `topics.length > 0` 前提改为"有主题或显式全库查询"。
   - 第 3 路向量（可选，复用 `platform-knowledge/src/embedding/*` 现有 provider/config 与 ADR-0015 红线：只作召回信号、本地/批准通道、不可用降级并标 DEGRADED；仅在 golden 评测门通过后开启）。
   - 重排：先保留确定性排序（主题/适用性/确认态/冲突/时效/使用效果），可选 rerank 作为同红线下增强。
   - 各路召回前先限定租户、授权项目与快照，范围不明不得共享；`evaluateApplicability` 区分条件匹配、未知、明确不适用，未知仅提示核实，岗位只影响排序。主题是召回提示，不是硬边界；按 §3.2 对未覆盖风险点补查别名、反例与跨域关系，截断不得记为零命中；`partitionHits` 的 `INJECTABLE/PENDING_HUMAN/CONFLICT` 语义保留，但结果如实返回给调用者（包括 PENDING_HUMAN 作参考并标注）。
2. **消费通道改为模型直接可读**：
   - 新增统一库工具给 Harness：`knowledge_unified_search`（`queryIntent`、可选 `topics`/`applicability`/`detail`/`budget`，返回命中五要素+四要素+确认态+冲突+缺口原因）、`knowledge_unified_read`、`knowledge_unified_adopt`（模型显式声明采用/不采用及理由，写入 `recordAdoptions`）、`knowledge_unified_cite`、`knowledge_unified_propose`、`knowledge_unified_report_gap`。工具调用次数、顺序、是否调用由 Harness 决定（符合开发规范 §6.3）。
   - 插件工具（`dm_dvp_methods` 等）改读统一库适配层（`retrieve` 绑定同一 task 索引）或由平台提供统一工具，移除 `searchPinned` 旧消费入口及只读回退。
   - **改造 `unified/hooks.ts`**：不再构造模板查询句、不再把命中全标 `adopted:false` 并立即闭合、不再"预取不进上下文"。钩子只做两件事：在首个步骤前 `bindTask`/登记任务范围（已有 `bindTask`），以及可选注入一段**短 Brief**（按场景/岗位镜头选取的 VERIFIED/EXPERT_CONFIRMED 适用条目提要，来源与修订号可点查）。检索由模型工具触发，仅记录通过白名单检查的非临床意图摘要。
3. **决策点语义改为"知识参与证据"而非"通过/失败门"**：
   - 决策点声明（manifest v3 已有）保留为数据，但 `REQUIRED` 的零命中/无适用不再使 Run `INCOMPLETE`：记录 `zeroHit/noApplicable` 为事实并写 gap（`recordGap`），Run 可正常完成并如实标注"该决策点已检索、无适用知识"。
   - 删除整单豁免拒绝、按调用次数判定完成和 DVP 写簿前次数检查，包括对应开关。审计直接使用决策事实。交付由覆盖校验和业务证据决定，不因检索过就放行。
   - 保留闭合账本的审计价值：每个决策点记录 `SEARCHED / SKIPPED(理由) / ZERO_HIT / NO_APPLICABLE`，供评估与补盲，而非 Runner 失败原因。
4. **上下文预算**：现有旧路径的"8 条/6000 字符"类上限不复制到统一路径；统一 `detail`（L0 提要/L1 五要素/L2 全条目）与 `budget` 由部署配置提供默认、调用可覆盖，装入截断如实报告。

### 4.4 角色经验：从静态卡到角色镜头 + 实践简报（解决 G4）

- **RoleLens 数据化**：以现有 `ROLE_CARDS_V2`（8 + 3 个岗位卡）和 `CLINICAL_STANDARDS` 为种子，建立可治理的 RoleLens 目录（岗位、使命、能力、`domainLens{topics, aliases, scenarioFamilies, artifactTypes, failureModes}`、档位、独立性特质）。`knowledgeLens.topics` 通过领域词表补全，不再为空。
- **经验自动挂载**：统一条目的 `applicability.businessRoles` 由 propose 工具/蒸馏任务打标（`any` 或组合）；一个角色可看到全库适用条目 + 本角色匹配条目（重排加权，不做硬过滤墙）。
- **实践简报（Practice Brief）**：按 `(租户, 项目授权摘要, 适用条件, roleId, 角色修订, 统一发布版本, 档位)` 从 `VERIFIED/EXPERT_CONFIRMED` 且适用本角色的条目合成（带 knowledgeId@revision 引用、反例、失效条件、开放冲突）；缓存随发布版本/撤回水位失效。`worker.ts` 的岗位段由"静态角色卡文本"变为"角色卡使命/职责（静态种子）+ Practice Brief（数据合成）"，`roleExperienceGuidance` 保留为无数据时降级。
- **选角与约束**：延续 12-26 自治规划器（从岗位目录选角）；场景只声明能力/独立性约束（已有 `independenceConstraints`），不写角色 ID 白名单；`businessRoles` 仅影响检索与简报，不授予任何权限（权限仍由身份/项目授权决定）。

### 4.5 统一验证与治理（解决 G6/G8）

| 事项 | 做法（复用现有接口） |
|---|---|
| 可执行验证 | 旧库 `validateWithReceipt`/claims/coverage/套件继续是"规则类知识"的可执行验证器；把其结果经统一库 `applyValidationResult` 写入 `confirmationState=VERIFIED/FAILED`（需在 `sharedUnifiedRuntime` 装配 `validator` 或由调度器调用 `/unified/validate`）。无法自动断言的经验保持 `UNVERIFIED` + 分级呈现，不伪造 VERIFIED |
| 专家确认 | `confirmExpert` 保持仅 `expert` 身份可调用；按 §4.1 判断具体用途与风险，不因分类直接否定经验；争议结论进入 `PENDING_HUMAN` |
| 冲突 | `recordConflictsFor/listConflicts/resolveConflict` 已有；补工作台队列与通知；条件不同保留分支，同条件未裁决仅返回争议点与待核实条件，不能仅降权后继续采用 |
| 有效期/再验证 | 新增 `revalidateWhen` 检查（标准版本、工具/校验器版本、连续负反馈、使用衰减）；到期条目从 `INJECTABLE` 降为 `PENDING_HUMAN` 并进再验证队列；验证通过续期 |
| 撤回/取代/影响面 | `revokeEntry/supersedes/affectedBy/checkChanges/registerArtifact` 已有；保留并接工作台"依赖已失效知识待确认" |
| 去项目化泛化 | 新增 Job：project 条目 → 参数化改写（去项目名/编号/特定数值，卫生闸复检）→ 新 `knowledgeId`（`scope:'shared'`, `lineage.deprojectizedFrom`）→ 新条目走确认/专家流程；原项目条目不原地提级 |

### 4.6 去硬编码与 Harness 能力归还（基于真实剩余的硬约束）

先给判据：**平台代码只保留机制与安全不变量（身份/授权/租户/隔离、状态机、预算、审计、回滚、确定性校验器执行、卫生与撤回）**；领域语义（主题、分类、角色清单、阈值、评分规则、交付规格、决策点声明、提示契约）全部数据化并带来源/失效条件。

| 位置（真实代码） | 现状 | 处置 |
|---|---|---|
| `plugins/*/knowledge/manifest.json` v3 | 已有 `decisionPoints`(12/6/3/4/5)、`topicMap`、`applicabilityDimensions` | 保留为数据面；决策点语义按 4.3 改为"参与证据"；`failurePolicy` 不再等于"Run 失败" |
| `unified/topics.ts` `UNIFIED_TOPICS` 15 主题 | 源码常量（`2026-12-25.1`） | 迁为种子数据表/登记（`knowledge_unified_topics` 已存在），manifest v3 主题别名自动注册；新领域不改代码 |
| `dm-dvp/src/knowledge-seeds.ts` | 已从 manifest 读主题（12-27）；`METHOD_TOPICS` 5 常量仍在 | 删除旧常量和兼容读，只使用已校验的主题登记 |
| `dm-dvp/src/coverage.ts` | 护栏可部署配置，缺省 0.95/1.5 在代码 | 缺省值保留为"内置缺省"可接受；`SKILL_CONTENT` 里的枚举（Query Type 词表、Dynamic 类型映射、OID 规则）迁入 manifest/知识资产，改为可被新证据推翻的 Rubric/经验 |
| `dm-viz/src/source-guard.ts` | 维度已开放为形状校验（12-27） | 不再改动；清单 #11 已闭合 |
| `safety.ts` `CARD_PAGES` / `CARD_SLOT_MISSING_BEHAVIORS` | 仍封闭（5 页/2 行为） | 页面类型与缺证处理迁入插件/领域词表数据；场景族已开放（12-27） |
| `platform-control/src/worker.ts` `clinical-role-judgment/1` 契约 | 固定提示词 JSON 块 + 解析上限 16/64/16（`clinicalRoleJudgment.ts`） | 不再强制注入固定契约与数量上限；若某应用需要结构化交付，由应用声明 `artifactSpec + validatorRefs`（新增数据面），提示只写目标与验收事实 |
| `worker.ts` 步骤目标/角色经验注入 | 静态岗位段 + 模板步骤目标 | 岗位段改为 Practice Brief（4.4）；步骤目标由 12-26 自主规划器生成（已有），平台不再拼模板 |
| `dm-dvp/src/retrieval-gate.ts` 写前检索门禁 | 写入前要求 ≥1 检索记录否则拒绝；主题已读 manifest | 删除次数检查与调用点，保留独立的业务覆盖验证（4.3） |
| `edc-build/src/skill.ts:14` 禁读人工 ALS | 提示词文字 | 改为按开发规范写目标与验收；人工基准仅按 §4.2 的本地白名单流程抽象，不向模型提供临床数据 |
| `dm-listing` `STOP_AUTO_OUTPUT_HUMAN_CONFIRM` | manifest 决策点 `failurePolicy` 数据 | 数据可改，不是代码；另行确认是否保留为领域建议 |
| `dm-listing/application.json` listingTypes 4 类 | 应用描述符数据 | 保留（数据面）；新类型走目录发布 |
| profile 禁用行（`employee-web.patch.yml`/`setup-worker-profile.cjs`） | 见缺陷清单 #6/#7 与 ADR-0003 修订 | 平台不写禁用行；Harness 原生 goal/schedule/plugin-manager/HMR/MCP/Agent Teams 按部署与上游默认启用，治理靠 Run 绑定+身份+审计 |
| 双 home（#19）与测试基线（#1–#5） | 工程缺口 | Phase 0 处理：统一 home/会话模型、复测并修复实际失败项、跑 `verify-all`、核对变更范围 |

### 4.7 评估与观测（复用已有账本）

统一库已有事实源：`knowledge_unified_usage`（request/hits/referenceOnly/adoptions/zeroHit/noApplicable/degraded）、`edges`（任务/决策点/发布版本/尝试唯一键）、`corrections`、`gaps`、`validations`、`rejections`、`conflicts`、`decisions/skips`。在此基础上补：

- 检索评估：合成+脱敏黄金集，Recall@k / MRR / 零命中率 / 词法 vs 混合（开 flag 前后对照），作为混合检索/主题词表变更的放行门（沿用 ADR-0015 要求）。
- 效果核对：知识开/关配对臂（`knowledgePolicy` 已有 OFF 臂能力）、同类失败复发率、人工纠正率、采用率与引用率、错误知识撤回召回时长；沿用 EL-16 的配对/盲集/不删失败分母原则，**不**以入库条数、调用次数、模型自评充当效果。
- 补盲指标：gaps 打开数/关闭数、从 gap 到独立案例验证通过的时长、各来源（人工基准/纠正/零命中/语料）产出率。

---

### 4.8 防遗漏验收（P2 起每次发布回归）

按合成方案族划分学习集与盲测集，同源改写不得跨集。独立业务复核者事先标注必查风险点、可接受方法、禁止套用的结论和少见例外；比较无经验、词法、混合检索三组。分别统计应召回方法漏检率、展示后漏用率、错误套用率和最终交付遗漏率，按领域、风险和罕见分支分列分子分母。无样本标为未评估，不报满分。

发布门槛：固定关键合成回归集不得漏掉已标注的关键风险或误用禁用结论；故意缺依据的样例须正确转待核实。跨项目未授权返回为零。失败定位至未收录、归并丢分支、检索遗漏、截断、判断或执行错误，再补回归样例。通过仅代表已测范围，不声明实际业务绝无遗漏。

## 5. 实施路线（每阶段退出证据；全部基于现有模块）

| 阶段 | 要做的真实改动 | 退出证据 |
|---|---|---|
| **P0 基线** | 复测并修复实际失败项与 dm-dvp 类型错误；跑 `verify-all`；按变更范围复核工作树，不按历史文件数批量提交；轮换曾落盘凭据；统一 worker/web home；校准文档（含本文件对缺陷清单的过期项说明） | 测试日志、verify-all 输出、提交/CI 记录、凭据轮换记录 |
| **P1 单一权威与生产者接通**（对应 G1/G2/G6） | 决定统一库为唯一权威：旧库→统一库一次性迁移（`LEGACY_MIGRATION`）；先落实租户与项目隔离、非临床输入白名单、§4.1 风险分层、不可变发布与撤回，再接入学习捕获/终态/纠正；`sharedUnifiedRuntime` 装配 validator；完成对账后删除旧写入；P1、P2 隔离验收通过后，在正式切换窗口短暂停止接单并完成最终对账；旧 `knowledgeReview`/`knowledgeCuration` 改由统一缺口/候选调度替代 | 合成经验可追溯；多次项目不适用后在匹配场景仍可召回；确证错误立即隔离；失败修订不替代有效旧版；迁移后旧条目可在统一库按主题检索；跨租户负测 |
| **P2 检索与 Harness 消费**（G1/G3/G5） | 统一检索加全文/2-gram、主题数据化注册、golden 评测门后可选向量；新增统一知识工具；改造 hooks 不再模板检索/假采用/强闭合；插件工具读统一库适配；零命中不再判 Run 失败；删除 DVP 次数门禁、旧消费和镜像；`clinical-role-judgment/1` 固定契约退场（改 artifactSpec+校验器） | Worker 内模型调用统一工具拿到命中五要素并引用；零命中 Run 可完成且产生 gap；中文自然问句召回测试对比；DVP/Listing 合成 E2E 回归 |
| **P3 角色、确认态与生命周期**（G4/G6/G8） | RoleLens 目录数据化 + `businessRoles` 适用维度 + Practice Brief 注入；复核 P1 风险分层在简报和跨项目泛化中的一致性；有效期/再验证/降权/补盲调度；冲突工作台与通知；去项目化 Job | 同角色不同档位简报差异测试；未确认高风险结论不得作为正式依据，相关风险提示仍可找回；到期降级与续期；项目条目泛化为共享新条目血缘可查 |
| **P4 去硬编码与规模化**（G7/G9/剩余硬约束） | 逐项清理 §4.6 剩余硬编码；启用 Harness 原生能力；多插件/多场景独立合成方案族配对评估；容量与故障演练 | 规范检查器扫描无业务枚举/禁用行/固定契约；跨插件真实 E2E；配对评估报告；容量/恢复证据 |

**切换与回退**：P1、P2 先在隔离环境联合演练，全部通过才安排正式切换。仅可回退至通过相同授权、撤回与到期检查的统一库快照；没有合格版本时暂停相关交付并转人工。向量或重排故障可降级至统一库词法检索并标记 DEGRADED，不得访问旧库。

---

## 6. 不做与待决

**不做**：不新建第三套知识库；不训练模型权重；不把真实临床原文/项目标识送入统一库（卫生闸现有规则保留并复用）；不让模型自报验证/专家确认（现有拒绝保留）；向量只作召回信号；不改上游 DSH；不以入库条数/调用次数/模型自评当效果。

**待决**：
1. P1 前确认历史发布指针到不可变清单的映射和对账责任人。退役安排按 §5，不保留在线兼容路径。
2. 依据 §4.1 按用途和风险指定医学、统计、数据管理等专业裁决责任人及复核时限。
3. 项目级条目的租户/项目字段与共享化审批人；项目经验进入统一库的脱敏口径是否保持现行卫生闸默认阈值。
4. 向量/重排的本地服务选型、部署与 golden 门槛（ADR-0015 未完成项）。
5. `decisionPoints` 数据由谁维护（插件维护者 vs 业务负责人）及 `failurePolicy` 的语义修订（从"失败"改为"标注/待确认"）。
6. Harness 结构化交付替代方案（artifactSpec + validatorRefs 的 schema 与工作台展示）。
7. 学习调度（人工基准/补盲/再验证 Job）与现有 `autonomous-learning-loop`、旧 `dvp-*-round` 的合并/退役顺序。

---

## 附录 A：代码锚点索引（本轮只读核对）

| 主题 | 文件与符号 |
|---|---|
| 统一条目/五要素/四类/适用维度/触发/确认态 | `packages/platform-knowledge/src/unified/types.ts`（`KnowledgeEntry`、`FiveElements`、`ApplicabilityDimensions`、`IngestTrigger`、`ConfirmationState`） |
| 统一运行时 API | `packages/platform-knowledge/src/unified/runtime.ts`：`bindTask`、`startDecisionPoint`、`retrieve`、`recordAdoptions`、`closeDecisionPoint`、`checkChanges`、`revokeEntry`、`affectedBy`、`citeForDecision`、`registerArtifact`、`ingestExperience`、`ingestAtTaskEnd`、`applyValidationResult`、`confirmExpert`、`recordUserCorrection`、`publishRelease`、`evaluateRunClosure`、`recoverRun`、`listConflicts`、`resolveConflict` |
| 统一检索 SQL/打分 | `unified/store.ts:routeRefs/lexicalRefs`；`unified/retrieval.ts:lexicalScore/rankEntry/evaluateApplicability/partitionHits/assertSanitizedQueryIntent` |
| 卫生闸/不可逆引用/推理通道/训练入口 | `unified/hygiene-gate.ts`、`unified/irreversible-reference.ts`、`unified/inference-policy.ts`、`unified/training-entry.ts` |
| 主题表（源码常量） | `unified/topics.ts:UNIFIED_TOPICS`（15 主题、`UNIFIED_TOPIC_TABLE_VERSION='2026-12-25.1'`、`topicAliasesOf/resolveUnifiedTopic`） |
| 旧库镜像 | `unified/legacy-mirror.ts:mirrorUnifiedEntryToLegacy/mirrorUnifiedStateToLegacy` |
| Worker 钩子 | `unified/hooks.ts:attachUnifiedKnowledgeHooks`（`agent/pre-step` 后台预取、adoptions=false、注释标明注入仍走旧面） |
| 统一 HTTP 面 | `platform-knowledge/src/http.ts` `/unified/*`（24 路由，见 `SERVICE_ROUTES`） |
| 控制面闭合门禁/检索门禁/捕获门禁 | `platform-control/src/knowledge-decision-closure.ts`、`knowledge-retrieval-gate.ts`、`knowledge-capture-gate.ts`；`service.ts:enforceKnowledgeDecisionClosureGate`、`config.ts:validateKnowledgeRetrievalGate/validateKnowledgeCaptureGate/validateKnowledgeDecisionClosure`（缺省 observe/off/auto→observe） |
| 学习捕获与闭环 | `platform-control/src/learning/knowledge-capture.ts`（终态/QC/纠正入队）；`learning/autonomous-learning-loop.ts`（DVP 单项目） |
| Worker 注入 | `platform-control/src/worker.ts`（岗位经验段、`clinical-role-judgment/1`、知识 OFF 臂、绑定 patch）；`platform-knowledge/src/clinicalRoleJudgment.ts`（16/64/16 上限） |
| 角色静态派生 | `platform-knowledge/src/role-cards/role-experience.ts`、`role-cards.v2.ts`（`knowledgeLens.topics` 若干为空）、`clinical-standards.ts` |
| 旧检索/目录/混合开关 | `platform-knowledge/src/service.ts:searchPinned/readOnlySnapshot/captureSafeAbstract/proposeFromCase`；`catalogue.ts`；`embedding/config.ts:parseEnabled` |
| 绑定与快照 | `platform-control/src/knowledge-binding.ts`（`runRoleKnowledgeTopics` 12-27）；`platform-knowledge/src/pg/snapshot-readonly.ts`（指针清单 ∪ project ACTIVE / 无指针活库） |
| 插件现状（12-27） | `plugins/dm-dvp/src/knowledge-seeds.ts`（manifest 主题）、`coverage.ts:resolveCoverageGuardrail`、`retrieval-gate.ts`、`index.ts:SKILL_CONTENT`；`plugins/dm-viz/src/source-guard.ts`（`vizDimensionWellFormed`）；`platform-knowledge/src/safety.ts`（`CARD_SCENARIO_FAMILIES/CARD_PAGES`）；`plugins/edc-build/src/skill.ts:14`；`plugins/dm-listing/knowledge/manifest.json:434`、`application.json` |

## 附录 B：缺陷清单条目与当前代码对照（校准）

| 清单条目 | 当前代码实况 | 本设计处置 |
|---|---|---|
| #9 DVP 固定 5 主题 | **已改**：主题从 manifest 读（12 个），必查主题从 decisionPoints 读；`METHOD_TOPICS` 5 常量仍在 | P2 清掉旧常量，统一到主题注册 |
| #10 固定口径/阈值 | 覆盖护栏已可部署配置（缺省常量仍在）；Query Type 枚举/逻辑保留仍在 `SKILL_CONTENT` | P4 迁数据/Rubric |
| #11 Viz 6 维 | **已改**：维度开放为形状校验（≤64） | 无需改 |
| #12 Listing 4 类 | 是 `application.json` 数据，不是平台代码分支 | 保留数据面 |
| #13 KT 6 族/页面/缺证 | 场景族**已开放**为 token；`CARD_PAGES`、`CARD_SLOT_MISSING_BEHAVIORS` 仍封闭 | P4 迁词表 |
| #14 clinical-intent 封闭 | `scenarios/clinical-intent.ts` 仍存在（本轮未逐行核对） | P4 前先核对再改 |
| #16 默认保守 | 确认：`knowledgeRetrievalGate` 缺省 observe、`captureGate` 缺省 off、`knowledgeReview`/`knowledgeCuration` 默认未启用、`knowledge.auto-adoption` 缺省 false | P1 由统一库确认态/风险分层与学习调度替代 |
| #17 Worker 固定契约 | 确认：`clinical-role-judgment/1` + 16/64/16 上限在 `worker.ts`/`clinicalRoleJudgment.ts` | P2 退场，改 artifactSpec+校验器 |
| #18 edc 禁读人工 ALS | 是 `plugins/edc-build/src/skill.ts:14` 提示词文字（非代码门） | P4 改为目标/边界写法；人工基准学习可读 |
| #19 双 home | 未在本轮核对 | P0 |
| #21 词法默认 | 旧路径确认子串全含、混合 off；统一路径是主题路由+LIKE、无向量 | P2 统一检索升级 |
| #22 角色静态派生 | 确认（`role-experience.ts` 静态） | P3 RoleLens + Brief |
| #23 角色→经验映射 | 部分：12-27 加了 `runRoleKnowledgeTopics` 仅排序；统一条目无岗位维度 | P3 `businessRoles` + 自动挂载 |
| #24 学习入口受限 | 旧路径确认受限；但统一库已有宽松自动录入接口，真实问题是**无生产者、无消费** | P1 接生产者，P2 接消费 |
| #25 目录/语料封闭 | 旧目录 29 条精确 allowlist 确认；统一主题表 15 常量确认；统一库无语料导入入口 | P1/P2 迁移与数据化 |
| #26 上限/作用域 | 旧描述 8 条/6000 字符属旧消费面；统一路径无该限制但无 scope 模型 | P2/P3 |
| #27–#31 生成质量 | 本轮未运行评测，不判断 | P4 配对评估 |
| #32–#35 安全/运维/文档/工作树 | 355 未提交文件（实测）；凭据/测试同清单 | P0 |
