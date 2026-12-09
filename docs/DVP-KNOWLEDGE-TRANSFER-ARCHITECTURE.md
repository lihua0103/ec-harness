# DVP 知识链路转移架构（详细设计）

> **代际标注（2026-12-09，ENG-02）**：本文是专项设计文档，在其范围内继续有效，上位为现行架构；与现行架构冲突时以下列单一入口为准。现行架构单一入口：[DSH 知识 AI 智能体平台 · 架构核心设计（2.1 开发定稿）](clinical-doc/01-系统架构设计.md)，配套[详细需求说明书](clinical-doc/02-详细需求说明书.md)与[详细开发计划](clinical-doc/03-详细开发计划.md)。
<!-- doc-generation: role=specialized-input; generation=4; entry=clinical-doc/01-系统架构设计.md -->

版本：1.2（架构口径已定稿；全文以【现状】/【拟议】区分真实现状与拟议接口，拟议部分一律未实现、未验证）
日期：2026-12-02
撰写人：本文档会话（唯一写入者；本次只改本文件并新增 `docs/DVP-KNOWLEDGE-TRANSFER-DEVELOPMENT.md`，不改其他文件，不提交，不运行实现）
修订：2026-12-02 第二会话（交叉审计）追加 §13 设计缺口登记与裁定，同步开发手册至 v1.1；§1–§12 未改动。该会话另抽查 §9 声称 D1/D3/D5/D7/D9 的源码事实（D5/D7 为调用序结构核对），全部属实。
修订：2026-12-02 第三会话（跨插件适配审计）追加 §14 跨插件适用面与分层裁定，同步开发手册至 v1.2；§1–§13 未改动。
修订：2026-12-02 第四会话（读取边界裁定）追加 §15 读取边界实现口径与 D-GAP6，修正 §8.2/§10.5 表述，同步开发手册至 v1.3 并改写训练指南 §5.5/§6；§1–§7、§9、§11–§14 未改动。

## 0. 一页结论

DVP 判定经验的跨项目复用走**一条权威知识链**：维护一个权威 `platform-knowledge` 服务；在 `dm-dvp` 命名空间内沉淀**版本化场景判定卡**（以现有 `SafeAbstraction`/`KnowledgeDraft` 字段承载主体，扩展元数据为拟议）；项目证据、候选池、发布知识、评分母本/运行回执**四个存储面彼此隔离**；卡内**不存项目原文、OID、专属阈值**等任何项目专属内容。Run 内检索**不按项目相似度匹配**：先按 Run 可见与 ACTIVE 已发布过滤，再按场景检索与排序，缺证与冲突显式说明，**不回落活候选**；未知场景模型仍可独立推断。生成规则与知识卡之间用**规则 IR 对账链**（Rule → Knowledge rev → 目标证据 → 最终产物 hash）建立可追溯关系，并以事实区分 retrieved / used / validated。复盘由**独立知识智能体**按 ADR-0005 完成（人工理由 → 区分项目特例/工具错误/评分问题/可迁移场景 → 合并/变体 → 候选 → 独立验收 → 版本化发布与固定绑定/撤回）。质量口径：SHC 回归不回退；**未见同类项目才盲测**；母本仅在评分端；准确率与召回率均 ≥90% 才谈可迁移，未达标不宣称。

本文不声称 90% 已达标，不声称任何测试已通过；工程实施拆票见配套的 `docs/DVP-KNOWLEDGE-TRANSFER-DEVELOPMENT.md`。

## 1. 目的、范围与读法

### 1.1 本文回答的问题

1. DVP 判定经验以什么形状存储、存哪里、不存什么（§3、§4）。
2. 下一轮 Run 如何公平地取到已发布知识，如何避免"拿未验证候选充数"或"按项目名相似度乱配"（§5）。
3. 生成的每条规则如何与它用过的知识、依据的证据、落盘的产物对上账（§6）。
4. 一轮跑完后经验如何回流：谁复盘、怎么分类、怎么合并、怎么发布与撤回（§7）。
5. 现在到底做到哪一步、哪些缺陷已确认（§2、§9）。

### 1.2 与其他文档的关系

| 文档 | 关系 |
|---|---|
| `docs/adr/ADR-0005-CONTROLLED-AGENT-LEARNING-LOOP.md` | 学习闭环的上位决策；本文是其 DVP 落地的详细设计，不回退其任何边界 |
| `docs/DVP-KNOWLEDGE-TRANSFER-DEVELOPMENT.md` | 本文的工程实施手册：模块责任、工单、合同、验收、回滚 |
| `docs/DVP-TRAINING-LOOP-STANDARD.md` | 训练循环执行纪律（分工、列级验收、写簿口径）；本文的 §8 评测口径与其兼容且更严格 |
| `docs/DVP-PLUGIN-TRAINING-GUIDE.md` | SHC-2020 实操记录（轮次台账在项目侧 `4-DVP/Comparison/`）；§8 引用其已记录事实 |
| `docs/DEV-D07-DVP-LISTING-PILOT-SCOPE.md` | 业务口径：试点范围、三态、阈值占位；本文不替代其签署流程 |
| `docs/DEV-D35-KNOWLEDGE-GOVERNANCE.md` | 知识链治理操作手册（候选→验证→发布→撤回五环节）；§7 复用其环节定义 |
| `docs/DSH-PLUGIN-DEVELOPMENT-STANDARD.md` | §6.3 约束本文：写目标/能力/边界/验收标准，**不编排 AI 工具步骤**（§5.3 落实） |

### 1.3 标注约定

- **【现状】**：当前 checkout（2026-12-02）源码/文档事实，行号基于当前 checkout；全部为源码层面事实，本会话未运行任何测试或宿主。
- **【拟议】**：本文新提出的接口/字段/流程，**未实现、未验证**；实现前不得报告为"已支持""已合规"。
- 合成示例中的项目、访视、规则全部为编造，不指向任何真实项目。

## 2. 现状基线（源码审计，保留）

### 2.1 链路骨架（六段，全部【现状】）

1. **Run 绑定**：Run 创建前 `planRunKnowledge`（`packages/platform-control/src/service.ts:737`）按 `application.json` 的 `knowledgePluginId` 冻结知识绑定；`service` 政策要求同步绑定器，未装配时以 `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE` 失败关闭（`service.ts:760-768`），不退回文件口；`development-double` 是显式开发文件口（`bindingMode: 'file'`，`service.ts:784-794`）。绑定读取在 `packages/platform-control/src/cordis.ts:80-99`，并把 Run→绑定解析器注入知识服务（`cordis.ts:78-98`）。
2. **固定快照与检索**：快照生成 `readSnapshot`（`packages/platform-knowledge/src/snapshot-readonly.ts:121`）与 `KnowledgeService.snapshot` 共用同一实现；发布指针存在时取清单条目并剔除 WITHDRAWN/非 ACTIVE/不可见/篡改条目（`snapshot-readonly.ts:83-93`），同时并入 project 域 ACTIVE 条目（P0-10，`snapshot-readonly.ts:94-116`）；无指针时按活库 ACTIVE 语义（`snapshot-readonly.ts:164-183`）。Run 内检索 `searchPinnedForRun`（`packages/platform-knowledge/src/service.ts:784`）由服务端按 runId 还原固定集合，上下文逐字段一致校验（`service.ts:790-796`）；`readPinned`（`service.ts:806` 起）绝不信客户端自带集合。
3. **终态留痕**：Run 终态 FAILED/UNKNOWN 与 QC 决定投影为只含标识与摘要的事件体（`captureKnowledge` `service.ts:5136`、`captureReviewDecision` `service.ts:5162`；payload 封闭形态校验 `packages/platform-control/src/knowledge-case-payload.ts:35-52`），持久入 `knowledge_capture_outbox`（`enqueueKnowledgeCapture` `service.ts:5180`，表定义 `packages/platform-control/src/store.ts:926`），泵投递（`drainKnowledgeCaptureOutbox` `service.ts:5193`，退避/死信/人工重放 `service.ts:5254`），sink 三级投递（`cordis.ts:109-142`），缺失即显式失败不吞事件。
4. **学习 capture**：候选只能从 PENDING 个案经 `captureSafeAbstract`（`packages/platform-knowledge/src/service.ts:131-205`）产生：要求 `sourceCaseId` 与 `projectId`、平台卫生检查器放行（缺失/异常一律失败关闭 `KNOWLEDGE_SAFETY_UNAVAILABLE`，`service.ts:161-178`）、止于 `CANDIDATE` 并把个案推进 `PROPOSED`（`service.ts:180-199`）；候选去项目化（plugin scope 不携带 projectId，`service.ts:206-225`）。dm-dvp 工具面 `dm_dvp_knowledge_capture`（`plugins/dm-dvp/src/index.ts:284-366`）先本地 `captureHygiene`（仅类别计数，`plugins/dm-dvp/src/knowledge-hygiene.ts:58-71`）再委托服务。
5. **验证激活**：激活仅两条路——已安装验证套件 claims/coverage 核验（`packages/platform-knowledge/src/validation.ts:94-108`，事务内 CAS `service.ts:1271`）或操作者证据验收（`packages/platform-knowledge/src/acceptance.ts`，`scripts/knowledge-accept.mjs`）。模型面 `platform_knowledge_validate` 恒返回 `KNOWLEDGE_ACTIVATION_NOT_ALLOWED`（`packages/platform-knowledge/src/cordis.ts:544-583`）；`dm_dvp_knowledge_validate` 只做技术自检并返回 `activation: 'NOT_ATTEMPTED'`（`plugins/dm-dvp/src/index.ts:367-421`，416）。
6. **发布与回滚**：`knowledge_releases` 不可变内容寻址、`knowledge_release_pointers` expectedVersion CAS、`knowledge_release_withdrawals` 撤回台账（ADR-0004 D1；`packages/platform-knowledge/src/release.ts:24,109,142`）；回滚不复活撤回条目；工作台打开绑定已撤回内容的 Run 显示"引用已撤回"（ENTERPRISE-KNOWLEDGE-ARCHITECTURE §6.3）。

### 2.2 已有存储面与状态机（【现状】）

- 状态机：`CANDIDATE | ACTIVE | CONFLICT | SUPERSEDED | REVOKED`（`packages/platform-knowledge/src/schema.ts:3`）；默认检索仅 `ACTIVE`（`service.ts:555`）。
- schema v6 七类表：personal_settings / personal_drafts / learning_cases / learning_proposals / knowledge_releases / knowledge_release_pointers / knowledge_release_withdrawals（ADR-0004 D1；`packages/platform-knowledge/src/store.ts`）。
- 学习开关：`knowledge_runtime_flags`（`packages/platform-knowledge/src/store.ts:627`），`capture` 与 `captureFromRunEvent` 受 `ensureLearningEnabled` 约束（`service.ts:339,398,1417-1427`）——但 `captureSafeAbstract` 未接该开关（§9 缺陷 D1）。
- 种子目录：仓库根 `knowledge-catalogue.json` 20 条全部 dm-dvp；`dm-dvp.methods-suite` v1.1.0 的 coverage 仅覆盖 3 条种子（`plugins/dm-dvp/src/knowledge-validators.ts:52-70`：changemark.format / firewhen.dialect / uat.boundaries），其余种子保持 CANDIDATE"仅参考"。
- 使用遥测：Run 终态把 Run 级知识引用入 `knowledge_usage_outbox`（`platform-control/src/service.ts:2530`），泵 `replayKnowledgeUsage`（`service.ts:2538-2562`）推给知识服务——**只有 Run 级粒度，且存在过期认领不回收缺陷（§9 缺陷 D4）**。

### 2.3 与目标的差距（一句话）

链路"管道"已具备（绑定/快照/留痕/capture/激活/发布），但**知识的组织形状仍是种子+自由候选**：没有场景判定卡、没有场景检索语义、没有规则级对账、没有独立的复盘分类流程；另有写簿保真、固定标签、绑定装配、停用开关等已确认缺陷（§9）。工程闭环由配套开发手册拆票补齐。

## 3. 目标架构：权威服务与存储分区

### 3.1 权威 platform-knowledge 单实例（【现状】原则、【拟议】部署收口）

- 全平台只有一个可写 `KnowledgeService` 实例（同进程由 `ctx.provide('clinicalKnowledge')` 唯一提供，`platform-knowledge/src/cordis.ts:317-323`；分进程部署走 HTTP 权威面，员工通道与服务凭据分离）。DVP 与未来其他插件共用这一个权威面；**不为 DVP 另建第二套知识库**。
- 控制面只持有访问面与绑定器，不直接写库（KA11）；Worker 只消费服务端还原的固定集合。

### 3.2 四个存储分区与隔离

| 分区 | 内容 | 【现状】载体 | 禁止混入 |
|---|---|---|---|
| **项目证据** | 学习个案、运行结局标识与摘要、QC 决定投影、反馈账本 | `learning_cases`、`learning_proposals`、反馈账本（ADR-0004 D1；feedback-ledger） | 任何正文/路径/工具输出；不得升级为知识 |
| **候选池** | 经 `captureSafeAbstract`/`importSeeds` 产生的 `CANDIDATE` | `knowledge_revisions`（state=CANDIDATE） | 不进默认检索、不进快照（§5）；不被 Run 回落读取 |
| **发布知识** | 已激活 `ACTIVE` + 发布清单/指针/撤回台账 | `knowledge_revisions`（ACTIVE）、`knowledge_releases`/pointers/withdrawals | 未走激活两道门的记录 |
| **评分母本与运行回执** | 真实 DVP 母本、评分基准、训练台账、验证回执 | **不在知识库**：项目受控目录（训练台账 `4-DVP/Comparison/`）、验证回执在中心服务回执表（`service.ts:1256,1271`） | 母本任何内容不得进入知识库或生成端上下文（§8.2"母本仅评分端"） |

隔离规则的含义：候选池对 Run 不可见（§5.1）；项目证据对知识智能体可见（§7）但永远不是知识；评分母本只出现在评分端脚本与受控项目目录，生成端的任务书**不给规则内容**（`DVP-PLUGIN-TRAINING-GUIDE.md` §4 两段式边界；实现靠部署受控清单，见 §15）。

### 3.3 不进知识库的清单

任何 DVP 知识记录（含判定卡、候选、合成案例）不得包含：

1. 项目原文：方案/CRF/ALS 的正文片段、受试者级数据、Cover/Approval 页内容；
2. 项目标识：OID、表单/字段/事件 OID、项目代号（卫生闸 PROJECT_CODE 类别已拦 plugin scope，`knowledge-hygiene.ts:24-28`）;
3. 专属阈值：只对单一项目成立的窗宽、数值边界、访视命名；
4. 运行标识与路径：runId、本机路径、UNC、邮箱/手机号/证件号（`SENSITIVE_CATEGORIES`，`knowledge-hygiene.ts:11`）；
5. 模型自报的验证/批准：RETRIEVED/USED 是调用方陈述，VALIDATED 只由回执产生（ADR-0005 D6；`service.ts:1428-1437`）。

判定卡的"可变参数槽位"（§4.3 第 3 条）是让阈值**在消费时由项目证据填充**，而不是把某项目的阈值存进卡。

## 4. DVP 场景判定卡

### 4.1 定义与命名空间（【拟议】概念、【现状】承载字段）

**判定卡（scenario card）**是 DVP 命名空间内一条版本化的方法知识：它把"某类业务场景怎么判定、依据什么证据、落到哪个产物页"封装为自包含抽象，跨项目复用。命名空间沿用现有 knowledgeId 约定 `dm-dvp.<family>.<slug>`（现状种子即此形，`plugins/dm-dvp/src/knowledge-seeds.ts:30-52`）。

承载方式（诚实区分）：

| 层 | 【现状】 | 【拟议】 |
|---|---|---|
| 主体抽象 | `SafeAbstraction` 六字段（applicability/method/validationStrategy/limitations/syntheticCases/version，`platform-knowledge/src/safety.ts:5-12`） | 不变；卡的主体仍是这六字段 |
| 草稿结构 | `KnowledgeDraft` 的 scenarios/edc/topics/preconditions/notApplicable/counterexamples/claims（`schema.ts:31-56`） | 不变；卡的结构化字段尽量映射到这些既有字段 |
| 卡片元数据 | **无**——现状只有自由文本 `method` 与种子 `topics` | 新增 `cardMeta` 结构化元数据（§4.2 下半），随候选一起过 `parseSafeCapture` 封闭键校验；在它落地前，**不存在任何"卡片已结构化"的中间态**，种子保持现状形状 |

### 4.2 概念 schema 与字段映射

概念字段（卡必须能回答的九个问题）与承载映射：

| # | 概念字段 | 【现状】承载 | 【拟议】cardMeta 扩展 |
|---|---|---|---|
| 1 | 场景族 scenarioFamily | topics 首主题（如 `template`/`protocol`） | `scenarioFamily`（封闭枚举，随软件变更注册，对齐 ADR-0004 D2 偏好键纪律） |
| 2 | 触发/排除 | applicability（触发前提）/ limitations（排除边界） | 不重复承载 |
| 3 | 证据槽位与来源优先级 | method 正文内文字化 | `evidenceSlots[]`：{slot, sourcePriority[], requiredWhen} |
| 4 | 业务判定 | method 正文 | 不重复承载（判定主体留在 method） |
| 5 | 产物分流 | scenarios（现状自由字符串） | `triage[]`：{page: EC/FEC/MR/Dynamic/FORMAT, rule, when} |
| 6 | 正反与边界 | syntheticCases + 验证套件 cases（positive/negative/boundary，`schema.ts:67`） | 不重复承载 |
| 7 | 版本 | `version`（semver，`safety.ts:139`）+ KnowledgeRecord.revision | 不变 |
| 8 | 适用范围 | scope（shared/plugin/project）+ orgId/region + applicability | `appliesTo`：{edcFamilies[], pageSet[]} 声明式范围（检索用，不扩权） |
| 9 | 冲突 | CONFLICT 状态、supersedes/derivedFrom、seedState 冲突事件（`service.ts:510-524`） | `conflictsWith[]`：{knowledgeId, relation: 'conflicts'|'refines'|'variant-of'}（写入时核对目标存在且可见，否则拒绝） |

映射纪律：拟议字段只做**检索与分流的元数据**，永远不引入新的权限/激活通道；激活仍只走 §2.1 第 5 段的两条路。cardMeta 校验失败 = 整条候选拒绝（失败关闭，不做"降级为普通种子"的兼容层，对齐规范"不设存量豁免"）。

### 4.3 判定卡内容结构（九要素的写作要求）

1. **场景族**：一句话业务场景名 + 族内编号；族是检索的主键（§5.2），不是项目名。
2. **触发/排除**：触发前提写成可从输入文档机械核对的判据（"ALS 存在表单×访视矩阵页"），排除写成反判据（"仅单访视设计、无矩阵页时不适用"）。
3. **证据槽位/来源优先级**：卡内每个需要项目数据填充的槽位（如"每条规则的访视清单"）声明：槽位名、取数来源的优先级序列、取不到时的行为（留空进待确认清单，**不猜名、不整列放弃**——沿用 `dm-dvp.visits.evidence` 种子口径，`docs/DVP-PLUGIN-TRAINING-GUIDE.md` §2 输入读取策略）。
4. **业务判定**：判定的主体逻辑（例如"条件显示必填字段 = 显示且必填同时成立"），写成 EDC 无关判据，方言名只作通用概念出现。
5. **EC/MR/Dynamic 分流**：判定结果落到哪个产物页、以什么行键形态（EC 行键 A 列编号、FEC 行键表单OID+字段OID、MR 行键以母本实际为准——行键体系本身是另一张卡的主题，卡内只引用不复制）。
6. **正反与边界**：syntheticCases ≥1 正例 + 边界例；验证套件安装时补齐 negative/boundary 分组（`registerValidator` 强制三分组，`service.ts:269-274`）。
7. **版本**：语义化版本；正文变更必须新修订/新 ID（`KNOWLEDGE_PROMOTION_REQUIRES_NEW_ID`）。
8. **适用范围**：声明覆盖的产物页集合与 EDC 族；检索按声明收窄，不做跨范围兜底。
9. **冲突**：与哪些既有卡冲突/精化/变体；冲突卡同时可见时检索结果必须**显式返回冲突说明**（§5.2），不得静默择一。

### 4.4 合成卡 A：条件显示必填字段的访视适用列填列

以下为**合成卡**全文示例（字段名按 §4.2 概念 schema；正文符合 SafeAbstraction 六字段约束的写法）。

```text
knowledgeId : dm-dvp.visits.conditional-required-matrix   （合成示例 ID）
cardMeta    :
  scenarioFamily : visit-applicability
  appliesTo      : { pageSet: [EC], edcFamilies: [any] }
  evidenceSlots  :
    - slot: visit_list_per_form
      sourcePriority: [visit_activation_config, als_form_visit_matrix, event_window_correction]
      requiredWhen: always
      onMissing   : leave_blank_and_flag   # 留空进待确认清单；不猜访视名、不整列放弃
    - slot: conditional_required_definition
      sourcePriority: [als_display_and_required_columns]
      requiredWhen: field_is_conditional
      onMissing   : exclude_rule_from_this_card_scope
  triage         :
    - page: EC, rule: one_row_per_check_with_visit_column_filled_per_slot_result
  conflictsWith  : []                       # 写入时核对；示例为空

abstraction :
  applicability:
    - 输入含 EDC 字段设计工件，其中字段带"显示条件"与"必填"两个独立属性列。
    - 存在表单×访视映射工件（矩阵页或激活配置），可回答"某表单在哪些访视采集"。
    - 目标产物的规则页含"访视适用"列且列形与母本骨架一致。
  method        :
    判定：某字段对某访视需要填"适用"当且仅当——该访视采集该表单（槽位1），且字段的
    显示条件在该访视为真或无显示条件，且字段必填属性为必填（槽位2）。
    取数顺序按 evidenceSlots 的 sourcePriority：优先访视激活配置；缺失则用矩阵页推导；
    再用访视窗口定义校正；跨表单规则取各表单结果的交集。
    分流：判定结果写入规则页（EC）的访视适用列；一条规则一行，访视列填清单；
    推导不出逐条留空并进入待确认清单，禁止猜测访视名或整列放弃。
    动态页（Dynamic）不承载本判定；需运行期分支的显示逻辑另卡处理。
  validationStrategy:
    已安装套件可复现：给定合成矩阵与字段属性，输出的访视适用列与期望逐格一致；
    矩阵缺失时输出空值并产出待确认清单条目，而非猜测值。
  limitations:
    - 仅适用于"访视适用"为静态填列的产物形态；运行期动态显隐不适用。
    - 不适用无表单×访视映射工件的单访视简化设计。
    - 不判定必填属性本身的对错（那是字段设计审查，不是访视适用判定）。
  syntheticCases:
    - input : 矩阵：表单F1 在访视V1、V2 采集；字段F1.a 显示条件=V2、必填=是。
      expected: 规则行访视适用列=V2；待确认清单为空。
    - input : 矩阵缺失，仅知表单F1 属于事件E1，E1 有窗口但访视名不可解析。
      expected: 访视适用列留空；待确认清单新增一条（表单F1、原因=矩阵缺失）。
    - input : 字段必填=否、显示条件=V2。
      expected: 不产生本卡范围的规则行（排除边界生效）。
  version : 1.0.0
```

### 4.5 合成卡 B：日期窗规则的锚点、单位与边界

```text
knowledgeId : dm-dvp.datewindow.anchor-unit-boundary   （合成示例 ID）
cardMeta    :
  scenarioFamily : date-window
  appliesTo      : { pageSet: [EC], edcFamilies: [any] }
  evidenceSlots  :
    - slot: window_definition
      sourcePriority: [protocol_schedule_table, protocol_visit_windows_text]
      requiredWhen: always
      onMissing   : exclude_rule_from_this_card_scope
    - slot: anchor_visit
      sourcePriority: [protocol_schedule_table, event_window_correction]
      requiredWhen: window_is_relative
      onMissing   : leave_blank_and_flag
  triage         :
    - page: EC, rule: one_row_per_window_check_with_boundary_rows_emitted
  conflictsWith  : [{ knowledgeId: dm-dvp.visits.conditional-required-matrix, relation: refines }]
    # 写入时核对目标存在；refines 表示本卡复用其访视判定结论，不推翻

abstraction :
  applicability:
    - 方案含访视日程表或访视窗定义（相对锚点天窗，如"某锚点访视 ±N 天"）。
    - 目标产物规则页支持"日期范围核查"行形态，且支持边界值断言。
  method        :
    判定：日期窗核查 = 以锚点访视日期为基准（槽位 anchor_visit），按方案窗定义
    （槽位 window_definition）计算允许区间，对采集日期做越界判定。
    单位纪律：窗宽单位以方案原文单位为准（天/小时），换算只允许在卡内声明的固定
    系数处发生，禁止在规则文本里内联换算后的数字——数字由消费时项目数据填充。
    边界：对每个窗产出三条断言——下边界（anchor−N，含/不含按方案原文）、上边界
    （anchor+M）、缺锚点日期行为（不判越界、产出待确认条目，不虚构区间）。
    分流：越界判定落 EC 页；缺锚点、负天数、单位不明三类写入边界断言行；
    动态页（Dynamic）不承载本判定。
  validationStrategy:
    已安装套件可复现：给定合成锚点日期与窗定义，输出的三条边界断言与期望一致；
    单位换算用卡内声明系数，套件内验算可复现。
  limitations:
    - 仅适用于以单一锚点访视为基准的线性天/小时窗；多锚点联合窗不适用（另卡）。
    - 方案未给单位时不得默认"天"；留空进待确认清单。
    - 不判定锚点访视本身的日程合理性。
  syntheticCases:
    - input : 锚点V1 日期=D0；窗定义=V1 后 7 至 14 天（含端点）；采集日期=D0+14。
      expected: 上边界断言=通过（含端点）；下边界断言=不适用该行；无虚构区间。
    - input : 锚点日期缺失；窗定义完整。
      expected: 三条断言均不产出"越界"结论；待确认清单新增一条（原因=缺锚点）。
    - input : 窗定义="±48 小时"，方案单位=小时。
      expected: 断言按小时单位生成；规则文本不含换算成天后的数字。
  version : 1.0.0
```

### 4.6 同一张卡重绑定不同项目（合成演示）

绑定发生在 **Run 上下文注入时**，卡内没有任何项目标识：

| | 项目 Alpha（合成） | 项目 Beta（合成） |
|---|---|---|
| ALS 形态 | 含表单×访视矩阵页，访视名：筛选期 / 周期1第1天 / 周期1第15天 | 含激活配置导出（无矩阵页），访视名：V1 / V2 / EOS |
| 卡 A 触发 | applicability 前两条成立 → 卡激活参与检索 | 前两条成立（激活配置即映射工件）→ 同一张卡参与检索 |
| 槽位填充 | visit_list_per_form ← als_form_visit_matrix（优先级第 2 位） | visit_list_per_form ← visit_activation_config（优先级第 1 位） |
| 分流输出 | EC 页访视适用列按 Alpha 访视名填列 | EC 页访视适用列按 Beta 访视名填列 |
| 失配时 | 某表单不在矩阵 → 该规则行留空 + 待确认条目 | 某字段无显示条件列 → 该字段排除出本卡范围，报告说明 |

两次绑定的差异全部来自**槽位取数**，卡正文零改动、零项目内容。这就是"匹配不按项目相似度"的含义：卡是按场景族与槽位可满足性选中的，跟项目叫什么、跟历史项目像不像无关。

## 5. 检索与匹配语义

### 5.1 过滤链（顺序固定，逐级收窄）

1. **Run 可见过滤【现状】**：只检 Run 创建时服务端还原的固定快照（`searchPinnedForRun` `service.ts:784`；`readPinned` 不信客户端集合）。快照外的东西对本次 Run **不存在**——没有"顺便查一下活库"的路径。
2. **ACTIVE 已发布过滤【现状】**：快照本身只含 ACTIVE（`snapshot-readonly.ts:89,98,166`）；撤回/篡改/不可见条目在 `evidence.excluded` 逐条列原因（WITHDRAWN/NON_ACTIVE/UNAVAILABLE/TAMPERED/NOT_VISIBLE，`service.ts:754-782`）。CANDIDATE 永不进入快照——候选不得借 Run 影响生成（候选另走授权评审，§9 缺陷 D6 的修复方向）。
3. **场景检索与排序【已落地（KT-2）】**：在快照集合内按场景族/槽位匹配排序（槽位可满足性 > 场景族精确命中 > topics 命中 > 修订新者优先），槽位可满足性**只**按 Run 输入工件清单（`RunInputManifest`）评估；**不引入项目相似度、项目名、历史项目共现等信号**。返回体 `ranking` 如实标注 `slots-scenario-topics` / `scenario-topics` / `topics-only`（无清单或无卡时不许假称按场景排序）。
4. **缺证与冲突说明【已落地（KT-2）】**：命中但槽位不可满足 → 返回卡 + `missingSlots[]`（逐槽位，含 `ARTIFACT_TYPE_ABSENT` / `MANIFEST_ABSENT` 与 `sourcePriority`）；命中多张冲突卡 → 全部返回并附 `conflicts[]`（`PRESENT_IN_SNAPSHOT` / `TARGET_NOT_IN_SNAPSHOT` / `TARGET_NOT_VISIBLE`），由模型在判定时显式择一并记录理由；禁止静默丢弃冲突一方。
5. **不回落活候选【现状原则】**：检索失败/空结果的回应是结构化的"无命中 + 原因"（`KNOWLEDGE_RUN_BINDING_UNAVAILABLE` 等，`index.ts:260-268` 已包装成结构化回执），**不是**退回 `includeCandidates` 或活库检索。候选通道只属于授权评审面（`platform_knowledge_candidates` 仅元数据，`platform-knowledge/src/cordis.ts:720-732`）。

### 5.2 未知场景：模型仍可独立推断

知识卡是**辅助，不是门槛**：检索零命中时，模型照常从输入文档独立推导（规范 §6.3：写目标/能力/边界/验收标准，不设流程枷锁；记忆"插件不得限制 AI"）。缺卡不是失败的终点——如果独立推导出的方法有复用价值，走 §7 复盘流变成新候选。同样，**不允许因为"没有知识卡"而拒绝生成或空转等待**。

### 5.3 不规定模型工具顺序

本设计规定**合同与验收事实**（哪些过滤必须发生、哪些状态不可见、回执长什么样），不编排模型先调哪个工具后调哪个工具（DSH-PLUGIN-DEVELOPMENT-STANDARD §6.3）。插件提供的能力面（检索/写入/自检/事件）保持现状工具集，Harness 自主规划工具选择。

## 6. 对账与遥测

### 6.1 规则 IR ↔ 知识对账链【拟议】

生成端产出的规则 IR（`dm_dvp_validate_rules` 已有 IR 概念，`plugins/dm-dvp` rules.ts）每条规则附带追溯四元组：

```
rule.id
  ├─ knowledgeRefs[] : 每个引用 = { knowledgeId, revision, contentDigest }   ← 来自 Run 固定快照
  ├─ evidenceRefs[]  : 该规则依据的输入工件摘要（方案/ALS 工件的 digest 与定位段，不含原文）
  └─ artifactRef     : 最终产物文件 sha256 + 该规则落点（page, rowKey）
```

最终对账：`writeDvpWorkbook` 返回的 `sha256`（`plugins/dm-dvp/src/write.ts:464`）+ 矩阵（规则行 → knowledgeRefs）→ 评审者可从任一规则行回查"用了哪版知识、依据哪份证据、落在哪个文件的哪个格子"。**【现状】**该四元组不存在；现状只有 Run 级 `RunRecord.knowledge` 引用与 usage outbox——规则级对账是拟议能力，未实现前不得声称"规则级可追溯"。

**落地补充（2026-12-03，KT-3 已实施·合成段）**：四元组已落地——`plugins/dm-dvp/src/reconciliation.ts`（`buildReconciliationMatrix`：封闭键、hex64、去重稳定排序、canonical `matrixDigest`、`gaps[]` 三态；越快照抛 `KNOWLEDGE_REF_NOT_IN_SNAPSHOT`、同修订摘要不符抛 `KNOWLEDGE_REF_DIGEST_MISMATCH`、id 在快照但被引修订不在 → 带 `annotation` 不整体拒绝）+ 工具 `dm_dvp_reconcile`（取 Run ACTIVE 快照建矩阵，经可选 `platformControl` 通道上报规则级采用账，`telemetry:'QUEUED'|'UNAVAILABLE'` 如实标注、上报失败吞掉、矩阵照常返回）。平台侧同步落地：platform-knowledge `recordRunRuleUsage`/`runRuleUsage` 受控写入与读回、platform-control usage outbox `kind:'rules'` 分流重放（`RULE_USAGE_CHANNEL_UNAVAILABLE` → 死信）。§6.2 三标签在实现中钉死：`validated` 恒 false，只认验证回执/独立评分。合成 Run 四元组矩阵 fixture：`plugins/dm-dvp/tests/fixtures/reconciliation-sample.json`（测试断言与 `buildReconciliationMatrix` 复算逐字段一致）。如实登记：规则级采用账按引用行落账，零引用规则计入 `rules` 计数但不产生账行。

### 6.2 retrieved / used / validated：只认事实【拟议口径、现状部分】

| 标签 | 事实含义 | 产生方式 |
|---|---|---|
| retrieved | 该知识条目出现在本 Run 的固定快照检索结果中 | 服务端检索记录（快照内容本身） |
| used | 该规则 IR 条目显式引用了该 knowledgeId@revision | 对账链 knowledgeRefs（拟议）；无对账链前**不允许**宣称 used |
| validated | 该知识/该产物通过了独立验证（回执存在，或独立对比验收通过） | 验证回执（`applyValidationReceipt`）或 §8 独立评分记录；**模型自评、工具成功、状态为 ACTIVE 都不等于 validated** |

RETRIEVED/USED 自我陈述只能进反馈账本并带 runId 审计引用（【现状】`service.ts:1428-1444`）；VALIDATED 只由回执产生（【现状】）。运行采用遥测【现状】为 Run 级 usage outbox（§2.2），规则级采用遥测随对账链一并【拟议】。

## 7. 复盘与生命周期（ADR-0005 落地形态）

### 7.1 独立知识智能体复盘流【现状框架、拟议细化】

复盘不是产生该 Run 的执行 agent 的自留动作，是**操作者触发的独立知识智能体任务**（ADR-0005 D3）。流程与现状机制的对应：

1. **触发与读取**：操作者发起复盘；智能体经只读工具列出 `PENDING` 个案（【现状】`platform_knowledge_learning_cases`）与项目授权内的 Run 产物/事件（走控制面既有授权读取，不复制正文入知识库）。
2. **人工理由 → 四分类**：对每条人工复盘理由，智能体必须先判定它属于——(a) **项目特例**（仅此项目成立 → project scope 记录或不动）；(b) **工具错误**（工具缺陷 → 修工具，不产知识卡；报缺陷工单）；(c) **评分问题**（评分口径缺陷 → 改评分器，不产卡）；(d) **可迁移场景**（→ 继续第 3 步）。四分类是复盘报告的必填字段，【拟议】为复盘任务模板结构；现状只有自由复盘技能正文（`KNOWLEDGE_REVIEW_SKILL`）。
3. **合并/变体**：可迁移场景先查既有卡——同族且判定可泛化 → **合并**（新修订 + supersedes）；同族但边界不同 → **变体**（新卡 + conflictsWith: variant-of）。禁止为同一场景并行维护互不知晓的两张卡。
4. **候选**：经 `captureSafeAbstract` 提交（带 sourceCaseId），止于 CANDIDATE（【现状】）。
5. **独立验收**：已安装套件 claims/coverage 或操作者证据验收（【现状】两道门；负例与边界守护各至少一项，`acceptance.ts`）。
6. **版本化发布与固定绑定/撤回**：ACTIVE → 发布清单 + 指针 CAS 切换（【现状】`release.ts`）→ **下一个 Run** 绑定新版本；旧 Run 不漂移；撤回走台账、回滚不复活（【现状】）。固定绑定语义 = Run 生命周期内知识集合冻结。

**落地补充（2026-12-03，KT-4 已实施·合成段）**：复盘任务模板落盘 `docs/DVP-RETROSPECTIVE-WORKFLOW.md`——四分类（项目特例/工具错误/评分问题/可迁移场景）必填字段表、处置三分支（合并 supersedes / 变体 `conflictsWith: variant-of` / 不动）判定树（合并/变体强制走 §4.2 cardMeta 与 KT-1/KT-2 合同的候选→独立验收→版本化发布链）、D7 通用结论与 DVP 领域结论分节硬合同（§7.2）；附录 A 为全合成演练六例（含合并与变体两分支完整走链 + 一例"不动"）。工作台三态区分落 `packages/platform-workbench`（`src/client/knowledge-states.ts` 五态映射 + `run-insights.tsx` 知识三态口径段，候选态文案逐字「候选（未验证）」，测试 252 例含新增 11 例全绿）；**界面可视目检未做（需宿主，NOT_RUN）**，不据此宣称界面验收完成。

### 7.2 D7 通用试点与 DVP 领域的边界【现状裁定、本文遵守】

ADR-0005 D7：学习闭环试点先做"格式验证、布局检查、工具参数纠错"这类**不含真实项目内容**的通用方法；真实临床案例记忆不在该决策内。本文的判定卡属于 **DVP 领域后续**，与 D7 通用试点**分开评估、分开宣布**：D7 通用试点的指标（同类失败复发率、独立验收通过率、错误/过期知识采用率等）不外推为 DVP 卡的收益；DVP 卡的收益只按 §8 的 90% 口径评判。两者共用同一权威服务与治理环节（DEV-D35 五环节），不共用结论。

## 8. SHC 五轮事实与 90% 口径

### 8.1 五轮事实（台账在项目侧，仓库内指南记录 R1/R2/GP1）

依据 `docs/DVP-PLUGIN-TRAINING-GUIDE.md` §8 与父会话核对的台账事实：

| 轮次 | 事实 |
|---|---|
| R1 | 自造骨架失败轮（样式全丢、页序错、MR visible、知识失败），已归档 |
| R2 | 母本移植后样式/表头/FEC 行键达标，沉淀跑通 |
| R3 | **逐字差异较 R2 回升**（按语义口径收敛的同时逐字指标变差） |
| R4 | **把母本对生成端可见**未能改善结果（无效试验） |
| R5 | **无知识采用证据**（没有任何事实层面的 retrieved→used→validated 闭环记录） |

解读纪律：**不把现有问题认成历史降分根因**。R3 逐字回升、R4 无效、R5 无采用证据是"当时配置下的观察事实"；§9 列出的写簿/标签/遥测缺陷是"当前源码确认的缺陷"。两者分开记录，禁止用后者倒推解释前者（反之亦然），除非有当轮日志证据。

### 8.2 回归与盲测协议【拟议验收协议】

- **SHC 回归**：每次知识链变更（卡发布、检索语义、写簿修复）后，先在 SHC-2020 固定轮配置上复跑一次回归：固定模型、固定输入（脱敏输入集合）、固定预算、固定评分器；对照台账基线，**任何已达标层不得回退**。
- **盲测**：只在**未见同类项目**上做——目标项目的场景族没有出现在任何已发布卡的适用范围声明或训练记录中，才构成盲测；见过同类项目再测的只能算回归。母本（标准答案）**只在评分端**出现：评分脚本可读，生成端任务书不含规则内容，**母本原件不在生成 Run 的可读面内**（两段式边界，实现口径见 §15：靠部署声明受控文件清单，不靠插件按名称/类别拒读）。
- 控制变量：盲测/回归必须固定模型、输入集合、token/时间预算、评分器版本；任一变量变化即另起新列，不与历史列混算。

### 8.3 90% 达标口径【拟议判定标准】

- 主指标：按产物页分层（**EC / MR / Dynamic**）的准确率与召回率**均 ≥90%**。准确率 = 生成规则行中经语义裁定正确的比例；召回率 = 母本规则行被生成覆盖的比例（行集口径，禁按位置对齐，行键沿用对应卡的行键体系）。
- **FEC 与格式（样式/表头/页形）另计**：不并入 EC/MR/Dynamic 三层主指标，各自单独报告，格式层沿用训练指南 §7 的逐项口径。
- **关键遗漏与虚构单列**：漏掉母本中的关键核查、或生成母本中不存在的核查（虚构），各自单列清单并逐条给出依据核对，不摊进百分比里抵消。
- **重复误报**：同一错误模式重复出现按模式计数并单列（一次错误多次复制 ≠ 多个独立错误，也不得只算一次掩盖复制面）。
- **欠证不计正确**：生成规则行拿不出 §6.1 证据引用的（缺 evidenceRefs/knowledgeRefs 且无法从输入核对），**不得计入准确率分子**——宁可低分，不许无据充数。
- 未同时满足以上各条之前，任何交付物只允许报告为"候选/参考"，不宣称知识转移达标（对齐 DEV-D07：未签署前不宣称已试点/已验收）。

**落地补充（2026-12-03，KT-6 已实施·评分端脚本）**：口径已脚本化 `scripts/dvp-eval-90.mjs`（评分端专用，文件头声明禁止被生成端 import，零 packages/plugins 依赖）：三层 `scoreLayer` + FEC/FORMAT 另计、关键遗漏/虚构/欠证单列、重复误报按 pattern 归并（`{pattern, occurrences, unique}`）、盲测前置 `checkBlindEligibility`（appliesTo/scenarioFamily/训练记录三途径命中即不合格）、SHC 基线对照以可选 `baseline` 字段并排打印。自测 60/60 过（含精确分数断言与"输出不出现达标/90% 自动判定"断言）；报告末行恒为 `TH_PLACEHOLDER(DEV-D07)`——**脚本只出数，阈值判定留签署回填，未预填**。夹具门禁：`--fixture` 仅接受显式 `synthetic:true` 标记的合成文件。SHC 回归列本身未建立（未接真实回归流），本票不构成任何达标宣称。

**落地补充（2026-12-03，KT-5 已实施·栅栏 harness）**：KT-0f 栅栏已实现 `scripts/dvp-column-regression-harness.mjs`（纯合成自测，不接真实项目）：第 1 关制品摘要栅栏（缺摘要 `MISSING_ARTIFACT_DIGEST` / 不匹配 `STALE_WORKER_WRITEBACK_REJECTED`，指标只统计当批）；第 2 关 KT-0c"回执=最终文件"（保真引用不存在页 → `WRITE_RECEIPT_MISMATCH` 拒收留痕）。自测 7/7 过，含"旧摘要回执"负例与"换批次摘要后同批全拒"栅栏有效性断言。真实回执流接入（文件/管道输入）未做，属后续票。

## 9. 已确认缺陷（2026-12-02 审计，修复工单见开发手册 KT-0）

以下缺陷均已按源码逐条核实（新增审计项在源码读证基础上由本会话确认，标注"合成实证"的项另有合成推演佐证，未运行宿主）：

| # | 缺陷 | 位置 | 影响 |
|---|---|---|---|
**修复状态标注（2026-12-03，需求书 P0 批实施后；"已修"以各包 verify 全绿为准，宿主段另计）：**
D1=已修（KT-0a 权威侧 + P0-P1 控制面透传 NO_OUTPUT）；D2=设计事实非缺陷（AF-1）；D3=已修（KT-0d ACTIVE-only 承诺；元数据错配由 P0-P4 受控 topics/cardMeta 通道修复）；D4=已修（KT-0b 过期回收+泵，动态崩溃时序验证未做）；D5/D7=已修（KT-0c 回执=最终文件 + P0-P2 columnFidelity 终局化）；D6=部分修复（KT-0c 失败页旧行剔除 + P0-P3 三残留收口：映射外母本页显式列出/清理失败进 issues/issues 口径注明）；D8=已修（KT-0d + P0-P4 主题寻址通道）；D9=装配代码已落（KT-0e 合成段 + P0-P5 配置已落），**实际宿主段未做（P0-P0）**；D10=KT-0f 合同面 + KT-5 harness 合成段，真实回执流未接。

| # | 缺陷 | 位置 | 影响 |
|---|---|---|---|
| D1 | `captureSafeAbstract` 未查学习停用开关 | `platform-knowledge/src/service.ts:131-205`（对照 `capture` :339、`captureFromRunEvent` :398 均调 `ensureLearningEnabled`） | `learning` 运行时开关停用后，候选写入通道仍开着——停用承诺与实际行为不符（合成实证：停用标志置 DISABLED 后该方法照常 DELIVERED） |
| D2 | 固定快照 ACTIVE-only | `snapshot-readonly.ts:89,98,166` | Run 内任何检索通道（含显式请求 CANDIDATE）都拿不到候选——这是**设计意图**（候选隔离），但与下一条的工具合同冲突 |
| D3 | 工具承诺候选可见，与 D2 矛盾 | `plugins/dm-dvp/src/index.ts:246`（`states:['ACTIVE','CANDIDATE']`）+ `knowledge-hygiene.ts:74-86`（候选计数与"仅供参考"提示） | 工具合同暗示候选可能返回，实际恒为零；误导模型以为"参考候选"是可用输入。修复方向：**改工具合同**（去掉候选承诺，合同明示 Run 内只检 ACTIVE），候选另走授权评审通道，**不做活库回落** |
| D4 | usage outbox 缺过期认领回收 | `platform-control/src/store.ts:2449-2469`（claim 设 60s TTL，无任何 `claim_expires_at` 过期回收查询；`service.ts:2538-2562` 泵只处理新 PENDING） | 控制面在 claim 后、complete 前崩溃 → 消息永久卡 CLAIMED，该 Run 的知识采用遥测丢失（合成实证：崩溃时序推演） |
| D5 | 移植前算 fidelity，最终可丢访视 | `plugins/dm-dvp/src/write.ts:419-420`（`buildSheets` 先算 `columnFidelity` 与行数），移植映射未覆盖的生成页被丢出最终文件（`template-xlsx.ts:371` 只打包 template+已替换页），但回执照报 | 报告的列保真/页行数与最终文件不符；访视等未映射页可能静默丢失（仅一条 notice，`write.ts:454-459`） |
| D6 | 移植失败保留旧母本行 | `template-xlsx.ts:223`（`out = {...template}` 全量起点）+ 失败分支 `:230-240,363-367`（单页失败不整簿失败） | 映射失败页在最终文件中保留**旧母本的项目数据行**，叠加 D5 的报生成页，产生"报告说写了、文件里是旧数据"的组合失真 |
| D7 | 写簿回执报生成页而非最终页 | `write.ts:465`（`sheets:` 来自移植前的 `sheets`） | 回执页清单/行数 ≠ 最终文件内容（与 D5/D6 同根，一并修） |
| D8 | 固定标签隐藏新场景 | `plugins/dm-dvp/src/knowledge-seeds.ts:14`（`METHOD_TOPICS` 五主题封闭）+ `index.ts:244`（`resolveMethodTopic` 归不进就全主题检索） | 新场景族（如日期窗、条件显示）在五主题外时要么错归、要么落进无差别全检；cardMeta 的 scenarioFamily 落地前，主题面无法增长（主题集变更=软件变更，对齐 ADR-0004 D2） |
| D9 | service 模式绑定器未装配 | `platform-control/src/bootstrap.ts:159-174`（配 `knowledgeServiceUrl` 只装异步 `HttpKnowledgeAccess` + `'service'` 政策，**全仓无任何 `setKnowledgeBinder` 调用**，`cordis.ts` 同进程路径也只装 access `:74`） | service 政策下 Run 创建必然 `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE`（`service.ts:760-768` 失败关闭是对的，但装配缺口让该模式不可用）。修复必须在**实际宿主**验证绑定闭环；禁止文件口回落 |
| D10 | 列回归须防旧 worker 写回 | 回归 harness 与 Worker 派发（`runtimeBundleDigest` 选择机制，ENTERPRISE-WORKBENCH-PLUGIN-ARCHITECTURE §W3） | 列级（columnFidelity）回归若不按制品摘要栅栏，旧 worker 的旧格式回执会混入当前批次计数。回归 harness 必须校验回执携带的 worker 制品摘要，拒收不匹配来源 |

## 10. 数据边界

1. 本设计与本文档只读源码与 docs；不读 `.runtime/` 真实项目库、真实病历/方案正文、生产知识库 SQLite、凭据。
2. 判定卡与合成案例全部合成；示例中的项目/访视/规则不指向真实项目。
3. 真实项目的证据（方案/ALS/母本）只存在于受控项目目录；进入知识服务的只有 SafeAbstraction 形状的抽象与只含标识/摘要的个案（ADR-0005 D1/D2 铁律）。
4. 评分母本只进评分端；台账/验收报告只含结构元数据、规则语义、差异计数（训练指南 §6 红线）。
5. 员工授权由 IT/执行环境承担；知识链与各插件不新增按名称/类别/sheet 拒读，也不新增读取审批（项目 CLAUDE.md 与 ADR-0001 §2 裁定）。"生成端不读母本"的边界由部署层受控文件清单实现（§15），不由插件工具做文件类别判定。

## 11. 备选设计与不选理由

| 备选 | 不选理由 |
|---|---|
| 按项目相似度检索（向量/共现/项目名匹配） | 违背"卡去项目化"原则；相似项目会互相污染未验证假设；不可解释、不可对账；且训练轮次少、无统计意义。§5 的场景族+槽位匹配可解释、可对账、与项目标识无关 |
| 把候选（CANDIDATE）开放给 Run 检索"提高召回" | 破坏候选隔离与激活两道门（ADR-0005 D5）；未验证内容会直接进入受监管产物生成；R5 已证明"有候选可见"不等于"有采用证据"。缺证时正确响应是显式缺证说明 + 模型独立推断（§5.2） |
| 母本对生成端可见（R4 试验过的路） | R4 实测无效（§8.1）；且引入答案泄漏与"抄答案"风险，破坏"规则只从输入文档推导"的两段式边界 |
| 每个项目一份独立知识库（分库） | 与"权威单实例"冲突（§3.1）；跨项目复用正是本链路目标；项目隔离已由 scope（shared/plugin/project）+ 可见性掩蔽解决（`snapshot-readonly.ts:43-50`） |
| 自动投影运行事件直写候选（L01 前的旧路） | ADR-0005 §4 已否决：模型可提供正文，违反 L01-A 边界；本文不回退 |
| 在 `method` 正文里塞结构化元数据（伪 schema 字符串） | 不可校验、不可检索、和自由文本无法区分；cardMeta 落地前宁可保持现状形状（§4.2 映射纪律），不做半结构化兼容层 |
| 为 DVP 单独建第二写者/旁路库 | 违反单写者纪律（K 合同）；双写必然漂移；DEV-D35 §1.4 已把"绕范围写入"列为治理缺陷 |

## 12. 未验证项与声明

1. 本会话未运行任何测试、`verify-all`、规范检查器或真实宿主；§2 全部为源码层面事实。
2. 【拟议】部分（cardMeta、场景排序、对账链、规则级遥测、复盘模板、90% 评测脚本）均未实现；工程拆票、验收命令与回滚见 `docs/DVP-KNOWLEDGE-TRANSFER-DEVELOPMENT.md`。
3. §8.1 的 R3/R4/R5 轮次事实来自父会话核对的训练台账（项目侧 `4-DVP/Comparison/SHC-2020_DVP_Training_Tracker.xlsx`，不在本仓库），仓库内指南仅记录 R1/R2/GP1；本会话未读该台账原件。
4. 本文不声称 90% 达标、不声称知识转移可用、不替代业务验收、QA 签署或 D07 范围占位回填。

## 13. 设计缺口登记与裁定（2026-12-02 交叉审计补充）

本节由独立交叉审计会话补充（§9 缺陷抽查通过后对全文做的缺口审计）。五个缺口在 §1–§12 未覆盖，编号 D-GAP1..5；裁定一律【拟议】，进合同实施前各工单不得声称已覆盖。（D-GAP6"读取边界实现口径"因涉及 CLAUDE.md 裁定对齐，单列于 §15。）

### D-GAP1 槽位可满足性缺输入信号定义（KT-2 前置）

§5.1 第 3 级排序第一键"槽位可满足性"需要知道本次 Run 有哪些输入工件（ALS 矩阵页 / 访视激活配置 / 方案日程表），但 §4.2 `evidenceSlots` 只定义了 `sourcePriority` 枚举名，未定义其到 Run 可见输入形态的映射与判定时机——排序第一键在合同里是悬空的。

**裁定【拟议】**：新增 Run 输入形态声明 `runInputManifest`：Run 创建时由控制面按该 Run 实际输入工件类型生成封闭清单（如 `als.form_visit_matrix` / `visit.activation.config` / `protocol.schedule`），检索层**仅以 manifest 评估**槽位可满足性；manifest 缺某工件类型时对应槽位记"不可满足"，不猜、不回落全文探测。cardMeta（KT-1）与 manifest 均落地前，该排序键保持禁用（`ranking: 'topics-only'`，§5.1 已有该约束）；落工单进开发手册 v1.1 KT-2。

**落地补充（2026-12-03，KT-2 已实施）**：工件类型词表**不**落在平台（平台不认识 DVP 业务）：`RunInputManifest = {artifacts[], digest}`，工件类型为小写 token，语义由卡片 `evidenceSlots[].sourcePriority` 词汇解释（即上文示例中的点号形式统一改写为卡片侧 token 形式，如 `als_form_visit_matrix`，只保留一套词表，不设别名层）。控制面在 Run 创建时按服务端调用方声明的工件类型生成清单并冻结、审计；缺失时检索如实降级并披露 `MANIFEST_ABSENT`。

### D-GAP2 conflictsWith 跨 scope 悬挂引用

§4.2 第 9 条"写入时核对目标存在且可见"按**写入者** scope 判；消费 Run 的可见性掩蔽与之不同（例：plugin scope 卡引用 project scope 卡时，检索返回的 `conflicts[]` 指向消费者不可见的卡，成为悬挂引用）。

**裁定【拟议】**：两层约束——写入时要求目标卡 scope 对本卡 scope 可达（shared↔shared；plugin 引用 shared/plugin；project 只引用同 project 或 shared）；检索时 `conflicts[]` 仅解析**消费 Run 可见**的卡，不可见者降级为"冲突目标不可见"说明条目并计入 `missingSlots` 同级披露，不产生悬挂引用、也不静默丢弃冲突信息。

### D-GAP3 KT-0c 拒写盘合同会误伤治理页合法不落位

开发手册 KT-0c 的 `TEMPLATE_GENERATED_SHEET_UNMAPPED` 拒绝写盘若不区分页类，会把现状合法行为判为违规：治理页（Cover / DVP Approval Form）"不落位 + `UNMAPPED_GENERATED_SHEET` 如实回报"是设计意图（§3.2 第三分区注与 template-xlsx 模块注释），非违规。Version History 不属治理页（母本不预置历史行）：它在默认映射内，由本次运行写入数据行替换母本历史。

**裁定**：合同拆分——治理页不落位维持现状回报语义（`TEMPLATE_GOVERNANCE_SHEET_PRESERVED`）；**数据页**未映射逐页显式列出（`TEMPLATE_DATA_SHEET_NOT_MAPPED`）且回执只报最终文件真实存在的页，不虚报；映射失败的母本页剔除旧数据行（`TEMPLATE_DATA_ROWS_CLEARED`）并进 `templateIssues` 汇总。两类分列、不得合并计数。**未选"拒绝写盘"支**：母本缺某生成页（如母本无 Manual Review for Programming 页）是合法交付形态，一刀切拒绝会误伤真实产物。落工单进 KT-0c（v1.3，已按此实施）。

### D-GAP4 "不设存量豁免"与"两种都合法"的措辞张力

KT-1 一边声明 cardMeta 校验失败整条拒绝、不设存量豁免，一边允许旧种子"迁移到新合同或显式保持旧形状（两种都合法）"——后者是事实上的豁免形状，且检索层无法区分"卡"与"非卡"。

**裁定**：措辞修正为"不设**静默**豁免"；旧形状种子必须显式 `cardMeta: null`；工具与检索返回体对无卡元数据条目一律标注 `isCard: false`；未标注前，检索层不得对任何条目按场景族语义消费（排序回落 topics-only）。

### D-GAP5 既有交付物回溯体检与台账断链（事实登记）

【现状】项目侧 `4-DVP/` 目录经 2026-12-02 轮次后仅存 R5 两文件（`SHC-2020_DVP_R5_TemplateMatched.xlsx` 及其脱敏版），`4-DVP/Comparison/` 台账目录缺失（R1–R4 产物与台账断链）；R5 产物未经独立复算——R2/GP1 曾按四层口径（结构/样式/行级/知识沉淀）独立复算，R5 尚无。D5/D6/D7 对 R5 产物的实际影响未排除（可能存在"回执照报页 ≠ 最终文件"的组合失真）。

**裁定**：新增工单 KT-0g（开发手册 v1.1）：R5 产物独立复算体检（口径同 R2/GP1 四层）+ 台账恢复；体检结论出来前，R5 产物仅可标注"候选/参考"，不得并入收敛曲线宣称。

**落地状态（2026-12-02）**：KT-0g 已执行。脚本 `.runtime/shc/r5-audit.mjs`（独立复算）+ `.runtime/shc/r5-ledger.mjs`（台账），产出落 `4-DVP/Comparison/DVP_Training_Ledger.xlsx`（Layers/R5_Structure/R5_Style/R5_Row/R5_D5D6D7/Provenance/Scope）与 `R5_Audit.json`。结论摘要：结构层与样式层通过（页序/列/合并/冻结逐项一致；styles.xml 摘要一致，仅 1 个治理页单元格未带样式）；行级总体差异率 55.65%（Field Edit Checks 与母本逐格一致，Edit Checks/Dynamic 内容已替换）；知识沉淀层缺失（R5 无沉淀文档）；**R5 无自身回执**——最近可得的 V1.4 台账摘要 `d30bf51c…` ≠ 产物 `c633f774…`，其 fieldLevel=353 与文件 352 行不符，故 D5/D7 判"是（旁证）"、D6 在 Field Edit Checks 页"无法判定"（文件整行=母本行，但六个实质列与生成 352/352 一致）。R5 仍只可标注"候选/参考"，补回执后复核。

### D-GAP7 三个插件未接 Run 固定快照（【现状】能力缺口）

【现状】dm-viz / dm-participants / dm-listing 的知识检索走活库 `knowledge.search`，不经 `searchPinnedForRun`/`readPinned`，因此 §5.1 第 1 级"Run 可见过滤"与 §2.1 第 2 段"Run 生命周期内知识集合冻结"对这三个插件**未生效**：Run 运行期新发布/撤回的条目会被下一次检索看到，撤回不回溯到已开始生成的内容。

**裁定**：登记为能力缺口（非缺陷——其现状合同如实标注"种子为 CANDIDATE，未复现验证不称 ACTIVE"，未冒称已隔离），单独立票 KT-0i（v1.4 排期），与 KT-2 解耦实施；未接入前，这三个插件的检索结果不得被描述为"Run 绑定快照"，验收报告不得引用其知识一致性作为冻结证据。

**落地状态（2026-12-02）**：KT-0i 已接"可选 `runId` 双模式"——给出 `runId` 时走 `searchPinnedForRun`（只含 ACTIVE）并返回 `retrieval: 'PINNED_SNAPSHOT'`，绑定不可用返回结构化 `{ok:false, code: KNOWLEDGE_*}` 且**不回落活库**；省略 `runId` 时维持活库并显式标注 `retrieval: 'LIVE'`（集合未冻结、含未验证 CANDIDATE）。三插件描述与返回体同步；dm-dvp 仍固定走 Run 快照。缺口未消除（默认路径仍是活库），故"不得称 Run 绑定快照"的纪律继续有效。

## 14. 跨插件适用面与分层（2026-12-02 第三会话补充）

本节裁定本文规则对全部 DSH 插件的适用面。结论先行：**本文的平台级规则是平台基础设施合同，对四个插件同等生效**，dm-dvp 只是第一个领域消费者；各插件领域文档引用本文，不得另立分叉合同。

### 14.1 适用范围【现状】

【现状】`plugins/` 下四插件全部接入同一权威知识链，各有 `application.json` 的 `knowledgePluginId` 声明与 `src/knowledge-seeds.ts` SafeSeed 种子（形态与 dm-dvp 一致，manifest 主题索引同构）：

| 插件 | knowledgePluginId | 种子形态 |
|---|---|---|
| dm-dvp | dm-dvp | SafeSeed + manifest 主题索引 |
| dm-listing | dm-listing | SafeSeed + manifest 主题索引 |
| dm-participants | ec-clinical-dm-participants | SafeSeed + manifest 主题索引 |
| dm-viz | ec-clinical-dm-viz | SafeSeed + manifest 主题索引 |

### 14.2 分层：平台合同 vs 领域适配

| 层 | 内容 | 实施归属 |
|---|---|---|
| **平台合同**（一次实施，四插件共用） | §2.1 六段链路（绑定/快照/留痕/capture/激活/发布）；§3.2 四存储分区；§3.3 不进库清单（各领域标识同禁：DVP 的 OID、Listing 的清单标识、Participants 的登记系统概念、Viz 的图表目标标识，一律不得入库）；§4.1 方法卡承载（SafeAbstraction 六字段）与 cardMeta 封闭键合同（D-GAP4）；§5.1 过滤链五级 + `runInputManifest`（D-GAP1）；§6.2 retrieved/used/validated 三标签纪律；§7 复盘四分类与生命周期 | platform-knowledge / platform-control 单写者；各插件不得 fork 检索、激活、发布通道（对齐 §3.1 单实例与 §11 第七条否决"第二写者"） |
| **领域适配**（各插件自定，不复制平台合同） | 方法卡内容（场景族/槽位/分流目标页）；对账链产物单元（四元组结构统一，产物单元领域定义：DVP=规则行、Listing=核查项/清单配置、Participants=图表与页面判定、Viz=图表目标）；领域评测指标（§8 的 90% 口径仅 DVP，其他领域另行定义）；种子集与验证套件 | 各插件领域票 |

### 14.3 跨插件裁定

1. **方法卡命名空间泛化**：`<knowledgePluginId>.<family>.<slug>`（现状四插件 knowledgeId 已是此形）。cardMeta 解析与封闭校验只在 platform-knowledge 落一次，各插件不得自带第二套 cardMeta 解析。
2. **D3 适用面按检索面区分**（2026-12-02 代码实测修正）：dm-dvp 走 `searchPinnedForRun`（Run 固定快照只含 ACTIVE），其 `states:['ACTIVE','CANDIDATE']` 是**恒不可兑现的空承诺**，KT-0d 修。dm-viz / dm-participants / dm-listing 走活库 `search`（`dm-viz/index.ts:269`、`dm-participants/index.ts:261`、`dm-listing/index.ts:212,253`），CANDIDATE 真能返回、种子以 CANDIDATE 提供服务正是其现状合同——**不改 states**（改 ACTIVE-only 会使全部种子不可见、功能失效），其未接 Run 固定快照属能力缺口 D-GAP7（§13），单独立票，不在 KT-0d 内做。
3. **D8 主题封闭模式为四插件各自存在**（各 knowledge-seeds.ts 自带 knowledgeId→主题映射）；"主题集变更=软件变更"纪律同 §9-D8 推广，各插件自票修，不得为绕封闭私扩主题。
4. **缺陷适用面映射**：D1/D2/D3/D4/D9/D10 平台级（四插件共担，平台票修）；D5/D6/D7/D8 为 dm-dvp 插件级（D8 模式跨插件）。
5. **实施顺序纪律**：其他插件接入 cardMeta / 场景检索合同前，平台票（KT-0a/b/e/f/g、KT-2）必须先落；领域票不得前置绕过。
6. **结论隔离**（§7.2 纪律推广）：DVP 的 90% 结论不外推其他插件；各插件领域试点与验收分开宣布、分开评估，共用环节（DEV-D35 五环节）不共用结论。

### 14.4 不变项

分层不放松任何既有裁定：候选隔离、标准答案仅评分端（各领域对应"母本/标准答案只在评分端"）、失败关闭、单写者矩阵，全部原样适用于四插件。

## 15. 读取边界实现口径裁定（D-GAP6，"已交付 DVP 仅返回结构"否决）

### 15.1 被裁定对象

审计中出现过一条修复建议：让 `read/parse` 对"已交付 DVP"仅返回结构（sheet/列/样式骨架），不返回规则内容，以此保证两段式边界。本会话裁定：**不采纳**，且不得以任何等价形式下沉到插件工具层。

### 15.2 为什么问题真实存在

1. **与项目现行裁定直接冲突**【现状】：`CLAUDE.md` 第 6 行"IT/API/执行环境负责数据授权；业务插件不恢复按名称/类别拒读、普通读取审批"。ADR-0001 §2 与 2026-12-01 裁定已把 dm-dvp 的 Cover/Approval 拒读在代码层撤出（`docs/adr/ADR-0001-DEVELOPMENT-AND-KNOWLEDGE-ARCHITECTURE.md:51`、`DVP-TEMPLATE-SCHEMA.md:84`）。若把"已交付 DVP"作为拒绝/裁剪解析的判据，等于以文件类别拒读重新入场，静默推翻该裁定。
2. **"已交付 DVP"没有识别机制**【现状】：现有手册（训练指南 §5.5）靠会话 AI 自行认定哪份是标准答案——没有清单、没有声明者、没有判定依据；按文件名或路径猜测既不可靠（改名/移动即失效），也不可审计。无机制的判据不能写进工具合同。
3. **工具层做裁剪会伤及合法读取**【现状】：`dm_dvp_parse_workbook` 的合同是返回规则 IR（`plugins/dm-dvp/src/index.ts:100-102`）。同一份工作簿在不同 Run 里可能是"母本"（生成端）也可能是"待评分产物"（评分端），工具无法也不应自行分辨角色。

### 15.3 裁定：三层分离实现（【已实现 2026-12-02】，替代工具拒读）

| 层 | 做什么 | 不做什么 |
|---|---|---|
| **插件工具层（零判定）** | `read/parse/read_workbook` 对任何文件一律如实返回内容；不按文件名、路径、sheet 名、资料类别裁剪或拒绝 | 不做"已交付 DVP 只返回结构"；不做路径/名称黑名单；不新增读取审批 |
| **部署层（受控文件清单，`controlledFileManifest`）** | IT/执行环境按 Run 声明可读面：清单条目 = {逻辑名, 内容摘要 sha256, 可见 Run 范围}；生成 Run 的清单不含母本原件，母本只在评分 Run 的清单内。识别以**内容摘要**为准，改名/移动不失效 | 清单不是插件配置、不是知识库内容（对齐 §3.2 第四分区）；清单缺失时不得由插件自行兜底拒读 |
| **审计层（读取事实登记，`readReceipt`）** | 记录"该 Run 经哪个工具读了哪个文件（摘要+时刻）"，供验收证明"生成期间未触及母本" | 不阻断读取、不做安全门禁；只留证，不替代部署授权 |

### 15.4 失败关闭与诚实标注

- 清单缺失/损坏/与文件摘要不匹配：平台**不得声称**"两段式边界已生效"，在验收报告与工作台显式标注 `BOUNDARY_NOT_ENFORCED`；**不退回**插件拒读、不退回文件口猜测。
- 边界未生效不阻断正常生成（工具照常如实读取），但该轮产物只能标注"候选/参考"，不得计入盲测/回归达标列（对齐 §8.3"欠证不计正确"的同款纪律）。

### 15.5 与既有条款的关系

- 不修改 §3.2 第四分区（评分母本不在知识库）、§8.2（母本只在评分端）：目标和证据要求不变，只把"怎么实现"从"工具拒读"改为"部署不可达 + 审计留证"。
- 不放松任何读取限制：受试者级数据、Cover/Approval 原文**不进会话**仍属数据边界（会话回显纪律），与"插件可否读取文件"是两件事——前者由 §10 与项目数据红线约束，后者按本节零判定执行。
- 跨插件一致（§14）：四个插件同款零判定；受控文件清单与读取事实登记属平台/部署能力，各插件不各自实现。

### 15.6 实现落点（2026-12-02）

| 层 | 落点 | 现状 |
|---|---|---|
| 部署清单 | `packages/platform-control/src/controlled-files.ts`（`parseControlledFileManifest` 封闭校验、`resolveRunReadScope`、`verifyControlledFile`）；`src/deployment.ts` 读取可选 `readBoundary`（损坏即拒绝启动，不静默降级）；`src/api-cli.ts` 装配 | 已实现 |
| Run 可读面与审计 | `src/service.ts`：`setReadBoundary` / `resolveRunReadScope(runId)`（Run 不存在 → `RUN_NOT_FOUND`）；三条创建路径（工作区创建、直接创建、重试）均登记 `RUN_READ_BOUNDARY_DECLARED` 或 `RUN_READ_BOUNDARY_NOT_ENFORCED`（payload：manifestDigest / visible / excluded 计数） | 已实现 |
| 读取事实登记 | `controlled-files.ts` `parseReadReceipt`（封闭键）/`evaluateReadEvidence`（可见读·排除读·清单外读分档）；`store.ts` `run_read_receipts`（同一事实唯一）；`service.ts` `recordReadReceipt` / `readReceiptEvidence` | 平台侧已实现；dm-dvp 四个读取工具（overview/parse_workbook/read_workbook/read_protocol）经可选 `runId` + 可选注入 `platformControl` 上报，读取内容与语义不变；其余三插件读取工具未暴露文件摘要，接线待其领域改动 |

失败语义照 §15.4：清单缺失 → 每个 Run 落 `RUN_READ_BOUNDARY_NOT_ENFORCED` 且 `resolveRunReadScope` 返回 `status:'BOUNDARY_NOT_ENFORCED'`，正常生成不受阻、无任何工具拒读。
