# AI 知识库闭环重构设计（2026-12-28，总控裁定 · 修订 3）

> 用户 2026-12-28 连续澄清（最终口径）：
> 1) 平台 AI 知识库要**真实完整闭环**：Harness AI 真实学习并应用“人类思考/学习的项目经验”。
> 2) 人类项目经验的真实样子（用户原话）：来一个新项目，人先判断**这个项目是什么类型、几期**，回忆**以前同类型/同期项目怎么实现**，以及**同一个 EDC 系统的访视设计 / 表单字段设计**怎么做，再从方案/CRF 表单设计/ALS 把这些落到规则设计上。**经验不是写死某个项目**，而是按“项目类型/分期 + EDC 系统 + 文档/设计范式”可迁移复用的实现方式；真实项目名称/编号/标识要去掉。
> 3) 经验是知识库数据，不得在代码/提示词里写死某项目逻辑或答案；不得用硬编码逻辑/提示词枷锁限制 DeepSeek Harness 能力（不强制工具顺序、不固定输出契约、不人为截断封顶、不改口径/伪造指标）。
> （修订1“project_playbook 允许含本项目术语/字段/阈值/编号、仅同项目检索”作废；修订2“一律参数化不写具体做法”也不完整——应保留按类型/分期/EDC 系统的具体实现方式范式。）
> 4) **修订 4 聚焦（用户最新补充）**：学习的核心是「**如何根据提供的方案 / ALS / CRF 推理实现生成 DVP 核查**」——即从三份源文档到 DVP 核查（规则行）的推理方法与判据（推理链），不是只学对照/复核/自查技巧，也不是存某个项目的具体内容。

## 0. 学习对象：从方案/ALS/CRF 到 DVP 核查的推理方法（核心）

经验条目的主体是**可复用的推理方法经验**（按适用维度索引：项目类型/分期、EDC 系统、源文档、DVP 页、岗位），推理链拆成可学习、可注入、可验证的部分：

1. **证据读取**：方案里查哪些章节/条款（研究设计、访视计划与窗口、入排、终点、给药/剂量调整、合并用药/禁用、既往治疗、实验室与检查、方案偏离等）；ALS 里查哪些结构（数据集/表单/字段定义、变量/类型/长度/编码列表/访视适用/必填只读/派生计算/动态）；CRF 表单设计里查什么（表单与字段设计、OID/标签/编码、访视适用、重复/多实例、动态访视）。
2. **三源交叉对齐**：同一字段/访视/表单在方案、ALS、CRF 表单设计中的对应与冲突；一方缺失时如何补缺与标注依据（不得凭空编造）。
3. **推导决策**：从条款/字段属性推出“该不该有核查、是哪种核查（字段级/跨字段/跨表单/访视适用/动态/人工复核/测试用例）、放哪个 DVP 页、规则类型、字段与条件、适用访视/表单范围、阈值与触发口径”。
4. **核查写法**：DVP 页的列结构、规则类型与编码列、条件/逻辑表达式写法、质疑文本、测试用例列构造、人工复核范围写法的范式。
5. **覆盖与验证**：应写范围清单如何建、逐页/逐字段自查漏写/多写/错类型/错访视、阈值与数字必须有源文档证据锚定、反例与失效条件。
6. 每条经验带五要素（结论/原因/方法/适用条件/反例）+ 推理步骤 + 适用维度 + 来源引用（runId / diff 证据 knowledgeId@revision），去真实项目名称/编号/标识与个人/受试者信息。

学习轮从“人类基线 vs 生成”的差异中定位“人类在哪一步推理/读取/写法上做了我们没做的”，沉淀为上述推理方法经验；生成轮把这些推理方法注入/可检索，让 Harness 用它们从本项目的方案/ALS/CRF 推出 DVP 核查，再用逐 sheet 一致率与 delta 验证是否真的学会并用上。

## 1. 目标

1. 真实系统（3095 工作台 / 3096 控制面 / 3098 知识服务 / worker / 开发库）**自主完成闭环**：
   生成 → 逐 sheet 评分 → 对照学习（人类经验）→ 验证/激活 → 发布新版本 → 下一轮生成自动使用新知识 → 分数真实提升；
   中途失败（步骤/解析/QC）自动重试或自纠续跑，不整环死亡；不达标自动进入下一轮。
2. Harness AI 真实学习并应用“人类项目经验”：
   新项目进入 → 先做项目画像（类型/分期/治疗领域/EDC 系统/设计特征）→ 召回同类型/同期项目实现方式 + 同 EDC 系统访视设计/表单字段设计惯例 + 读文档→设计规则的方法 → 应用到本项目的访视/表单/字段/规则设计 → 与人类基线逐 sheet 对照学习 → 把“这类项目/这个 EDC 系统应该怎么做”的经验沉淀回知识库并用于后续项目。
3. 达标标准（用户口径）：**DVP 工作簿所有 sheet 内容一致率逐项 ≥80%**（含标准页与其它 sheet）且 overallRatio≥0.8；真实分数可核，不编造。

## 2. 经验模型（按“类型/分期 + EDC 系统 + 设计范式”组织的可迁移实现方式；数据非代码）

**适用维度（每条经验必须标注，检索按此召回）**
- `projectType` / `phase`：项目类型与分期（如 I/II/III 期、随机对照/开放、肿瘤/非肿瘤等分类，以方案可判定特征表述）；
- `edcSystem`：EDC 系统（系统名/版本或产品，如 Rave 等；同系统复用的访视设计/表单字段设计惯例）；
- `domain`（可选）：治疗领域/适应症类别（去项目化表述）；
- `docSource`：方案 / CRF 表单设计 / ALS（EDC 系统表单字段设计）/ 基线对照差异；
- `dvpPage` / `role` / `scenario`：适用 DVP 页、岗位、场景。

**经验类目（都去真实项目名称/编号/标识，不写个人/受试者信息与原始受试者数据）**
1. `project_profiling`：新项目如何画像——从方案/ALS 的哪些结构判断项目类型、分期、设计特征、所用 EDC 系统。
2. `implementation_pattern`：**同类型/同期项目的实现方式**——例如这类项目的访视安排与窗口处理、表单/字段拆分与命名、规则类型选择、阈值与测试用例构造、人工复核范围等“怎么做的”范式（写“对某类项目/CRO 惯例”），去项目化。
3. `edc_convention`：**同 EDC 系统的访视设计/表单字段设计惯例**——Visit（名称/编号/窗口/周期展开/非计划访视）、Form（FormOID/表单名/多实例/重复表单/访视适用）、Field（FieldOID/标签/类型/长度/编码列表 code list/必填只读/派生字段/动态访视）、ALS 表结构列含义等在该系统中的标准做法与易错点。
4. `doc_to_rule_method`：如何从方案条款 + CRF 表单设计 + ALS 字段设计推出 DVP 规则（字段级必填/类型/范围/编码、跨字段跨表单逻辑、访视适用与窗口边界、动态派生、Manual Review 写法、测试用例列构造、覆盖自查、防编造/阈值证据锚定）。
5. `counterexample`/失效条件：不适用或易误用的情况。

**卫生与边界**
- 去项目真实名称/编号/标识（保留现有 PROJECT_IDENTIFIER / 个人站点标识 / 原文长片段等数据安全拒绝）；
- EDC 系统名/产品名、项目类型/分期的通用表述、通用化的访视/表单/字段设计范式允许写入；
- 真实受试者数据、可识别个人/中心信息、原始方案/CRF 大段原文不得入知识库；
- 经验条目是知识数据（带 knowledgeId@revision、validation、有效期、lineage），不是代码或提示词硬编码。

## 3. 闭环五段（每段可观测、可审计）

1. **项目画像 + 生成**：lead 先判定项目画像（类型/分期/EDC 系统/设计特征）并记录；按画像检索 ACTIVE 经验（同类型/同期 + 同 EDC 系统 + 通用方法）：
   - 自动注入：worker 提示词实践简报段（`renderPracticeBriefSections` 展示适用条目与 knowledgeId@rev）；
   - Harness 自主检索：`dm_dvp_methods` / `platform_knowledge_unified_search`（不强制调用顺序）；
   - trace：run 记录注入/检索到的条目 ID 与所用画像维度（可核“知识确实被应用”）。
2. **评分**：逐 sheet 双口径——严格 matchRate + 归一化一致率（访视名同义/周期展开、类型词表、字段引用别名、条件书写/列序），加结构覆盖率；overallRatio 参考；scorer 输出 `sheets[] / allSheetsPass / sheetsBelowTarget`；记录与上一轮 delta。
3. **学习**：对照差异 + 真实归因分账（t1/t2/t3/templateDrift/pluginDefect/unclassified）→ 反推人类做法（读文档→设计规则的思路、同类型/同 EDC 系统实现方式）→ 产出适用维度标注的经验候选；复核输出**容错解析/自纠**（不固定 JSON 结构，不杀整环）。
4. **激活/发布**：默认验证器 + 独立复核 ENDORSE/验证通过 → ACTIVE → 发布新 release。
5. **反馈迭代**：未达标 → 自动下一轮；失败 → 自动重试/续跑（step retry + loop 自动 resume/backoff，审计）；达标（allSheetsPass && overallRatio≥0.8）才 TARGET_REACHED。每轮记录“使用知识 ID、逐 sheet 分数、与上轮 delta”，未提升要归因（知识未生效/知识不足/生成能力/口径）。

## 4. 需要落地的改动清单（按优先级）

P0（闭环真实成立）
1. 统一知识条目支持适用维度（projectType/phase/edcSystem/domain/docSource/dvpPage/role）与检索加权；健康档案/画像记录在 run 上。
2. 学习目标/模板与学习步骤重写：按用户口径学习“项目画像 + 同类型/同期实现方式 + 同 EDC 系统访视/表单字段设计 + 读文档→设计规则方法”；去真实项目名称；复核容错解析/自纠；禁止代码/提示词硬编码答案与项目特判。
3. 生成侧知识应用可验证：practice brief 按画像召回并展示；run 记录注入/检索条目 trace；真实 Web 确认 Harness 检索到并使用。
4. 对照归一化口径 + 逐 sheet 双口径指标落库/落证据；归因分账真实产出（不再全 unclassified）。
5. 闭环自动恢复：失败自动重试/resume、未达标自动下一轮、达标门 = allSheetsPass && overallRatio≥0.8。

P1（迭代到达标）
6. 用真实系统跑闭环轮次（r13 起）：每轮用上一轮激活知识；记录逐 sheet 数值/delta/产物 sha；修系统缺陷（生成能力/模板/归一化/配对/提示/工具）直到全 8 个 sheet 逐项 ≥80%。
7. 真实验证与证据：msedge 真实浏览器、服务健康、证据文档更新（HANDOFF/PROGRESS/DELIVERY）。

## 5. 验收判定（不得以综合分替代）

- 逐 sheet 表（8 个 sheet：严格 matchRate / 归一化一致率 / 结构覆盖 / PASS|FAIL）全部 ≥0.80；
- overallRatio ≥0.8；
- 闭环自动运行证据：系统自主完成 生成→评分→学习→激活→下一轮，中途失败自动恢复；
- 学习有效性证据：某轮激活经验在下一轮 run trace 中被引用（含适用维度），对应 sheet 一致率变化可复算；
- 红线检查：经验去真实项目名称/标识；无硬编码限制 Harness、无项目特判、无伪造指标/改口径过关；
- 外部未决项（独立签收/盲测等）如实列出，不宣称。

## 6. 实施蓝图（文件级，基于当前仓库现状；总控自行推导，不依赖外部提示）

> 闭环本质：**测量逐 sheet 差距 → 归因到推理步骤 → 沉淀推理方法经验（去项目标识）→ 注入/检索给 Harness → 下一轮用新经验重新从方案/ALS/CRF 推理生成 DVP 核查 → 逐 sheet 分数变化验证学会并用上 → 未达标继续、失败自动恢复。**

| 环节 | 现状问题（实测） | 需要改的文件/模块 |
|---|---|---|
| 经验模型/适用维度 | 现有条目无 projectType/phase/edcSystem/docSource/dvpPage 维度，召回无法按画像 | `packages/platform-knowledge/src/unified/types.ts`、`store.ts`、`runtime.ts`、`retrieval.ts`、`prompt`/`practice-brief.ts`；新增迁移（如 `pg/migrations/uk-06-*.sql`） |
| 卫生闸/模板禁令 | 模板一刀切禁项目术语、闸拒项目级范式；应只去真实项目名称/标识与个人/受试者信息 | `unified/hygiene-gate.ts`（语义不变，核对不误拒通用范式）、`deployment.json` 的 generation/learning goalTemplate 改写 |
| 差异归因 | R12 的 1921 条全 `unclassified`，学习无靶点 | `plugins/dm-dvp/src/compare/attribution.ts`、`pairing.ts`、`normalize.ts`（行键/等价归一）、`manifest.ts` |
| 逐 sheet 度量 | 严格 matchRate 对等价写法判 0（EditChecks 键覆 83% 却 0 matched） | `plugins/dm-dvp/src/compare/metrics.ts`（每页输出 strict + normalized 一致率 + 结构覆盖）、`scripts/lib/autonomous-loop/dvp-scorer.mjs`（记录双口径+delta） |
| 学习目标/捕获 | 学的是对照/复核方法，不是“从方案/ALS/CRF 推理 DVP 核查” | `deployment.json` learningGoalTemplate、`packages/platform-control/src/learning/*` 学习步骤提示、`unified/default-validator.ts`（校验新经验 kind 的五要素/适用维度/反例） |
| 复核解析 | 固定 clinical-role-judgment JSON → R9/R10 整环 FAILED | 复核/QC 输出改为容错解析 + 自纠重试（不杀整环）；`autonomous-learning-loop.ts` 失败处理 |
| 生成应用与 trace | 无“知识被使用”证据；R8/R10/R12 逐页同分说明知识不进生成 | `packages/platform-control/src/worker.ts`、`child-worker.ts`、`bootstrap.ts`（practiceBrief 按画像召回并列出 knowledgeId@rev；run 落 `knowledge-trace.json` 记录注入+工具检索条目）；`plugins/dm-dvp/src` 的 `dm_dvp_methods` 统一检索 |
| 闭环控制 | 失败不自动续跑；达标即停（无下一轮应用学习）；只查成功轮 | `packages/platform-control/src/learning/autonomous-learning-loop.ts`（自动下一轮直到达标/maxRounds；失败自动 retry/resume+backoff；达标门 = allSheetsPass && overallRatio≥0.8；audit）、`scheduler.ts`/`bootstrap.ts` 接线 |
| 验证证据 | 需可复算 | 每轮：逐 sheet 表（strict/normalized/struct/PASS）、消费知识 trace、delta、产物 sha；`docs/CLINICAL-KNOWLEDGE-V2.1-{PROGRESS,DELIVERY,HANDOFF}` 更新 |

**判定“真的学会并用上”的最小证据链**：第 N 轮激活的经验条目 ID → 第 N+1 轮 run 的 knowledge-trace 中出现（注入或工具检索）→ 对应 sheet（或相关页）的 strict/normalized 一致率较第 N 轮变化 → 归因到该推理步骤（例：访视适用归一后 EditChecks 匹配数上升）→ 若未变化则归因为“未检索到/未注入/注入未被用/推理步骤描述不可操作/生成能力或口径限制”并修正。
