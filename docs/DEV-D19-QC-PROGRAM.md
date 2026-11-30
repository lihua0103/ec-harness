# DEV-D19 · DVP / Listing 独立 QC 程序与评测评分准备

**文档性质声明（先读此段）**

本文件是**QC 程序草案**：规定独立评阅人如何抽样、如何记录、如何下三态结论、如何归档证据，并把 D07 的业务口径落成**可填写的评分模板**（`fixtures/s1-qc/`）。它**不是**已批准的质量文件、验证计划、验证报告或放行依据；**不冻结任何夹具**（夹具冻结是 [D13](D13) → `fixtures/s1-pilot/`，本文件只引用）；**不包含任何真实临床正文/受试者数据/规则原文**；**所有抽样比例、合格阈值、分母一律留空**，转引 [D06 §5](DEV-D06-QA-TRACEABILITY.md#5-阈值与分母登记表) 的 `TH-xx`，由业务系统所有者提出、QA 批准后回填。

在本文件全部 `TH-xx` 签署前，任何"通过/合格/已复核"表述均不成立；空白阈值项一律按 `NOT_RUN` 处理（D06 §5.1、任务书 §4）。

| 项目 | 值 |
|---|---|
| 文件编号 | DEV-D19（**开发文档编号，非受控质量文件编号**） |
| 版本 | v0.1 · 2026-11-26（程序与模板初稿） |
| 工单 | D19 · DP12 · S3 · B 泳道 · 4 人日 · 依赖 D13 · P0 |
| 状态 | `DRAFT` — 未评审、未签署、未用于任何真实评阅 |
| 上游口径 | [D07 §1.3/§1.4/§2.2/§2.3/§2.4](DEV-D07-DVP-LISTING-PILOT-SCOPE.md)（抽样、三态、复跑、不继承）· [D06 §0.2/§2/§5](DEV-D06-QA-TRACEABILITY.md)（证据级别、CQF、TH-xx）· [D13 夹具](../fixtures/s1-pilot/README.md)（`fixtures/s1-pilot/`）· [DVP 模板合同](DVP-TEMPLATE-SCHEMA.md) |
| 下游使用 | D25（S4 DVP 独立复核）· D31（S5 Listing 换批复跑）· D37（S6 锁定 RC 独立 QC 签署）· D36（QA 见证） |
| 评测资产 | `fixtures/s1-qc/`（评分模板、独立 `MANIFEST.json`、`verify.mjs`）；**评阅侧资产，禁止提供给生成 Agent** |
| 不适用范围 | 不定义工具实现、不冻结夹具与期望值、不含真实临床正文、不替代 D06 的 QA 判定与 D37 的签署 |

---

## 0. 使用说明

### 0.1 与相邻文档的边界

| 文档 / 资产 | 职责 | 本文件与它的关系 |
|---|---|---|
| [D06](DEV-D06-QA-TRACEABILITY.md) | 需求→控制→验证→证据；CQF；**阈值项 `TH-01…TH-15` 唯一登记处** | 本文只引用 `TH` 项承载数值，不另立阈值编号、不预填数值 |
| [D07](DEV-D07-DVP-LISTING-PILOT-SCOPE.md) | 两链**业务口径**：抽样原则、三态定义、比对维度、换批与不继承 | 本文把 §1.3/§1.4/§2.2/§2.3/§2.4 落成**步骤与评分表** |
| **D19（本文）** | **QC 程序与评分模板**：抽样规则、记录协议、三态判定、独立性、证据字段、盲测访问、不继承流程 | 程序层；不重写业务口径，不改判 D07 定义 |
| [D13 夹具](../fixtures/s1-pilot/README.md) `fixtures/s1-pilot/` | 已冻结黄金/盲测夹具（v1.0，2026-11-26） | 本文**只读引用**；不改其任何文件；模板通过摘要与它绑定 |
| `fixtures/s1-qc/`（D19 产出） | 评分模板 JSON + 独立 `MANIFEST.json` + `verify.mjs` | 本文 §1.7/§2.5/§3.5 的字段与 `verify.mjs` 的检查项一一对应 |
| D25/D31/D37 | 按本文程序执行独立复核并在评分表上落结论 | 本文是被引用方；签署不因本文存在而成立 |

### 0.2 三态与证据分级（与 D06 §0.2、D07 §0.2 一致）

结论只允许 **通过（PASS）/ 不适用（N/A）/ 未知（UNKNOWN）**；模板额外保留 **`NOT_RUN`** 用于"未抽样、未执行、阈值未签、输入缺失未评"——它与 `UNKNOWN` 一样**不计入通过分子**。证据级别沿用 D06 四级；单测、构建、模型 E2E **不得**单独作为 `BUSINESS_QC_VERIFIED` 或 `PILOT_APPROVED`。

### 0.3 留空约定（硬约束）

1. 抽样比例、合格阈值、分母、容忍度：**全部留空**，指向 D06 `TH-xx`（本文 §4 列引用索引）。
2. 人员/项目/数据/模型/区域：模板中一律 `null` + 【待填】，只写**角色**，不写真实姓名。
3. 任何空白不得以"合理默认值""行业惯例"填补；未签即 `NOT_RUN`。
4. 本文件与 `fixtures/s1-qc/` 的**预填数值计数为 0**（`verify.mjs` 机械核对）。

### 0.4 评测资产的隔离定位

`fixtures/s1-qc/` 是**评阅侧资产**：其中包含 D13 黄金集的规则清单引用与评分口径，**不进模型可读范围、不进公共 CI 日志、不得提供给生成 Agent**（与 D13 `blind/` 同级的隔离原则，见 §3）。仓库内保留模板与摘要，评阅记录填在受控域并登记。

---

## 1. DVP 独立 QC 程序（SC-DVP）

场景沿用 D06 `SC-DVP · DVP 候选规则生成与核对`。受评对象是**候选/草稿**，不得被评成"已批准 DVP"（CQF-DVP-09）。

### 1.1 输入与角色

| 输入 | 用途 | 来源 |
|---|---|---|
| 方案来源坐标 | 规则来源的页/表/章节/受控知识引用 | 受评 Run 锁定的输入快照；合成/公开件（本轮 = D13 `dvp/protocol-synthetic.json` / `protocol-structure-reference.json`） |
| ALS/CRF 结构 | 字段/表单/OID/访视/必填/日志骨架，全量物化 | 受评 Run 输入快照（D13 `dvp/als-structure-sample.json`） |
| 公司 DVP 模板 | 交付形态、列语义、旋钮 | D13 `dvp/template-structure-placeholder.json` + `DVP-TEMPLATE-SCHEMA.md` |
| 受评产出 | 候选 DVP 底稿、运行记录、工件摘要 | 受评 Run 的已封存工件（不得用运行中的中间态） |
| 期望来源 | 三态期望（阶段 2 才可读） | D13 `dvp/rule-expectations.json` + `blind/blind-answers.json` |

**角色分离**：生成角色（运行受评 Run 的人/Agent）与评阅角色（本程序的执行人）不得为同一人；评阅角色不得访问生成端口、生成会话或盲测答案（§1.5）。

### 1.2 抽样规则（D07 §1.3 落地）

| # | 规则 | 本程序的执行方式 |
|---|---|---|
| S1 | **关键规则全查（100%）** | 以 `criticalCqfSet` 判定的关键项逐条复核，不抽样；关键集 = 命中 `CQF-DVP-01/02/03/04/06/07` 的规则（具体清单由业务与 QA 在 D19 评审中签署固化） |
| S2 | **例外按风险抽** | 非关键项按四维分层：规则类型（Date/Custom/Missing/Range 或字段级四开关）、表单/域、是否跨表、是否触及关键质量因素 |
| S3 | **可复现抽样** | 记录抽样框、分层、随机种子、分母与抽样清单摘要；同一夹具同一口径可被第二人复现出同一抽样集（种子沿用 D13 `blind/sampling-plan.json` 的 `seed`） |
| S4 | **抽样不替代全量** | 抽样通过只覆盖抽样范围；未抽样项记 `NOT_RUN` 并注明"未覆盖"，不得并入通过计数 |
| S5 | **比例待签** | 抽样比例与分层门槛 = `TH-10`（留空）；未签前不执行非关键抽样，全部记 `NOT_RUN` |

抽样框 = 受评产出声明的规则集合 ∪ D13 黄金集规则清单；两者差集即覆盖差（`TH-03`），同样按三态记录。

### 1.3 执行步骤

| 步 | 动作 | 记录 / 产物 |
|---|---|---|
| 1 | **证据绑定**：记录受评 Run、工件摘要、输入摘要（方案/ALS/模板）、发布引用、模型路由、知识绑定引用 | 模板 `artifactUnderReview` 全部字段 |
| 2 | **关键集确认**：按 `criticalCqfSet` 标出关键项；确认与业务签署清单一致 | `items[].critical` |
| 3 | **阶段 1 · 独立记录**：仅凭来源与受评产出，逐项填写来源坐标、预期值、实测值、结论 | `items[].sourceCoordinate/expected/measured/conclusion`；**期间不读 `blind/`** |
| 4 | **阶段 2 · 比对**：完成后与 D13 黄金集及盲测答案键比对；差异逐条登记 | `discrepancyLog[]`（差异号、条目、差异类型、判定） |
| 5 | **阶段 3 · 汇总**：三态分列计数与分母；`UNKNOWN/N/A/NOT_RUN` 不入分子 | `summary` |
| 6 | **缺陷登记**：差异分类（可解释差异 / 缺陷 / 环境差异），缺陷进入复验计划 | 缺陷登记表（受控域） |
| 7 | **独立性声明**：评阅角色、与生成的分离、利益冲突声明、盲测访问记录引用、签署引用 | `reviewerFields` |
| 8 | **归档**：评分表 + 运行/工件摘要 + 访问记录 + 签署，按 §1.6 字段归档 | 证据包（受控域） |

### 1.4 三态判定细则

| 结论 | 判定条件（全部满足） | 必填字段 | 禁止事项 |
|---|---|---|---|
| **PASS** | 条件/阈值/单位/边界/例外与来源一致，且"预期 = 实测" | 来源坐标、预期、实测、复核人 | 以"看起来合理"代替复算 |
| **N/A** | 本方案/EDC 范围内确无适用场景（无该访视/字段/人群） | 不适用理由 + 依据坐标 | 用 N/A 掩盖未查、未抽样 |
| **UNKNOWN** | 来源不可定位、缺输入、无法复算、存在未决差异 | 缺口说明 + 补查或待裁定 | 折算为通过、跳过登记 |
| **NOT_RUN** | 未抽样、未执行、阈值/输入未签 | 未执行原因 | 计入分母的"通过"项 |

**铁律**（转引 D07 §1.4）：未知不折算通过；三态分列分母，不得只报单一百分比；技术候选 / 独立 QC / 业务放行分栏记录（`ENGINEERING_VERIFIED ≠ BUSINESS_QC_VERIFIED ≠ PILOT_APPROVED`）。

### 1.5 评阅人独立性要求

1. **人员分离**：评阅人不得是受评 Run 的生成者或操作者；同一 DVP 的生成与评阅由不同角色完成并在评分表登记角色。
2. **通道分离**：评阅人不访问生成端口（Agent 会话/模型接口）、不共享生成侧提示词或中间产物；只使用已封存的受评工件与冻结输入。
3. **答案隔离**：阶段 1 完成前不得读取 `fixtures/s1-pilot/blind/`；读取后不得改写阶段 1 记录（改写须留痕并说明）。
4. **利益冲突声明**：评阅前声明与受评项目/供应商的关系；有冲突者不得签署 `BUSINESS_QC_VERIFIED`。
5. **不得代签**：评分表不得由生成 Agent 或平台自动填写结论；自动化只能生成空白表与摘要，结论由人签署。

### 1.6 证据归档字段

| 字段 | 含义 | 取值约定 |
|---|---|---|
| `evidenceId` | 证据包唯一号 | 【待填】由受控域分配 |
| `runId` / `artifactDigest` | 受评 Run 与工件摘要 | 来自 Run 记录，不手抄 |
| `inputDigests` | 方案/ALS/模板/批次输入摘要 | 来自 Run 冻结快照 |
| `releaseRef` / `modelRoute` / `knowledgeBindingRef` | 发布引用、模型路由、知识固定引用 | 来自 Run 记录 |
| `scoreSheetRef` / `scoreSheetDigest` | 评分表存档位置与摘要 | 受控域 |
| `blindAccessLogRef` | 盲测访问记录引用 | 见 §3.5 |
| `discrepancyLogRef` | 差异登记引用 | 受控域 |
| `defectRefs` | 缺陷编号列表（可为空） | 缺陷系统 |
| `reviewerRole` / `reviewDate` / `signatureRef` | 评阅角色、日期、签署引用 | 只写角色 |
| `evidenceLevel` | 最高可支持级别 | 只能是 `BUSINESS_QC_VERIFIED`（本程序产物）或更低 |

### 1.7 评分模板字段（`fixtures/s1-qc/templates/dvp-scoring-template.json`）

| 字段区 | 字段 | 填写方 / 时机 |
|---|---|---|
| 声明 | `declaration`（口径引用、阈值转引、合成声明） | D19 固化，不填值 |
| 三态 | `triStateLegend`（含 `excludedFromPass`、`countsAsPass`） | D19 固化 |
| 抽样 | `sampling.ratio/ratioRef/seed/strata/frameRef` | 比例与门槛待签；种子引用 D13 |
| 评阅协议 | `reviewProtocol`（三阶段） | D19 固化 |
| 评阅人 | `reviewerFields.*` | 评阅人阶段 3 填写 |
| 受评绑定 | `artifactUnderReview.*` | 评阅人步骤 1 填写 |
| 阈值 | `thresholds.*` + `*Ref` | 全部 `null` + `TH-xx`，签署后回填 |
| 条目 | `items[]`：`itemId/ruleId/category/cqf/critical`（预填）、`sourceCoordinate/expected/measured/conclusion/evidenceRef/note`（待填） | 预填项只引用 D13 黄金集结构，**不含结论** |
| 差异 | `discrepancyLog[]` | 阶段 2 填写，冻结时为空 |
| 汇总 | `summary.totalItems/criticalItems/sampledItems/counts/denominators/passStrictlyExcludesUnknown` | 阶段 3 填写；模板态全 `null` |

### 1.8 与标准比对维度

沿用 D07 §1.5 的对账维度（规模计数、枚举分布、零编造、日期留空、差异文本范式、访视命名、ID 约定、归类口径）。**参考基线只是"比什么、怎么比"，不是合格线**；是否达标由签署后的 `TH-01…TH-04` 判定，本程序不预填。

---

## 2. Listing 换批独立 QC 程序（SC-LST）

场景沿用 D06 `SC-LST · Manual Listing`，首期类型 Manual。首链定位：**同应用换批 → 独立 R 复跑 → 新工件修订 → 旧 QC 不继承**。

### 2.1 冻结三件套与批次身份

| 项 | 要求 | 本轮引用 |
|---|---|---|
| 冻结输入 | 需求/spec、ALS/结构、批次 A/B 数据（快照 + 摘要） | D13 `listing/spec-synthetic.json`、`batch-A.csv`、`batch-B.csv` |
| 冻结程序 | 要复跑的 R 代码 + 依赖/版本记录 | 受评 Run 的已封存程序与摘要 |
| 冻结期望 | 场景合同：行数、键、命中、归属、必要输出 | D13 `listing/scenario-expectations.json`、`business-keys.json` |
| 批次身份 | 快照 + 摘要 + 源版本 + 可重取条件；**路径不是版本** | 每批 `digest` 由评阅人独立重算 |

### 2.2 独立 R 复跑步骤（对应 `QC-02`）

| 步 | 动作 | 记录 |
|---|---|---|
| 1 | 在**独立环境**（不是生成环境）核对冻结输入摘要与场景合同 | 输入摘要、合同版本 |
| 2 | 记录环境：R 版本、依赖清单/摘要、程序摘要、执行身份（角色） | `environmentRecord` |
| 3 | 用**冻结程序**对批次 A 独立运行，产出新工件（不覆盖旧产物） | A 运行日志 + 工件摘要 |
| 4 | 对批次 B 同法独立运行 | B 运行日志 + 工件摘要 |
| 5 | 跑必覆盖场景：空结果（BC-EMPTY）、关键边界（BC-SINGLE / BC-MISSING-KEY）、换批（BC-SWAP） | 场景结果表 |
| 6 | 与交付结果逐维对账（§2.3），差异分类：可解释 / 缺陷 / 环境差异 | 对账表 + 差异登记 |
| 7 | 未解释差异逐条列；结论只能三态；不得以"差异可接受"代替判定 | 差异登记 |
| 8 | 新批次写**新修订**；旧批次产物、旧运行日志、旧 QC 结论保留可查、不覆盖 | 修订映射表 |

独立三要素：**独立人员、独立环境、独立运行**；不复用生成者的运行结果（D07 §2.2）。

### 2.3 核对清单（D07 §2.3）

| 维度 | 检查项 | 判定依据 | 关联 |
|---|---|---|---|
| 关键业务键 | 键列集合取最大公共子集（`SUBJID→RECORDID→SUBTRID→CSN`）+ `CmpRowSeq`；唯一性硬校验；无静默丢弃/合并 | `business-keys.json`、场景合同 | `TH-05`、CQF-LST-02 |
| 行数 | 总行数、按域/表单行数、New/Modified/Old 分桶行数 | 场景合同 `batches.*` | `TH-06`、CQF-LST-06 |
| 批次归属 | 每行正确归属 A/B 与 New/Modified/Old，无跨批串号 | 场景合同 `attribution` | CQF-LST-01 |
| 规则命中 | 命中规则与计数；未命中项说明 | 场景合同 `ruleHitCounts` | `TH-06`、CQF-LST-03 |
| 必要输出 | 列头/列数/域/FLAG/记录 ID 完整；输出形态符合契约（含引号/编码偏差） | `requiredColumns`、`necessaryOutputs` | CQF-LST-06 |
| 复跑差异 | 独立复跑 vs 交付结果分类 | 对账表 | `TH-07`、CQF-LST-05 |
| 空结果与边界 | BC-EMPTY / BC-SINGLE / BC-MISSING-KEY / BC-SWAP 行为符合期望 | `boundaryAndEmptyCases` | `TH-08`、CQF-LST-04 |

### 2.4 旧 QC 不继承声明

**默认不继承**：任何"可否沿用"须有书面影响评估与复核记录，否则一律按不继承处理（D07 §2.4）。

| 触发 | 条件 | 处置 |
|---|---|---|
| T1 | 数据批次变化（A→B 或任一批次内容变更） | 影响评估 + 重跑 + 重签 |
| T2 | R 程序变更（程序摘要变化） | 新对象，重跑 |
| T3 | 需求/spec 或模板修订 | 期望合同变化，重跑 |
| T4 | ALS/结构变化 | 键/骨架变化，重跑 |
| T5 | 输出工件重生成 | 新修订须新复核 |
| T6 | 环境/版本变化影响结果 | 不可比即不继承 |

处置细则：旧结论只属于原版本，当前交付不得显示为"已复核/已批准"；差异不等于异常，须说明键、范围与不可比较项；换版须重跑并重签（对齐 `QC-03`、D37 对 RC 更换的要求）。

### 2.5 评分模板字段（`fixtures/s1-qc/templates/listing-scoring-template.json`）

| 字段区 | 字段 | 填写方 / 时机 |
|---|---|---|
| 声明 | `declaration`（口径引用、阈值转引） | D19 固化 |
| 三态 | `triStateLegend` | D19 固化 |
| 复跑要求 | `rerunRequirements.independence/frozenInputs/scenarioCoverage/environmentRecord/noOverwrite` | D19 固化 |
| 不继承 | `nonInheritance.triggers[T1–T6]`（固化）、`decision/impactAssessmentRef/assessedByRole`（待填） | 评阅人 |
| 批次绑定 | `batches.A/B`：`inputDigest/role`（待填）、`goldenRef`（D13 指针） | 步骤 1 |
| 清单 | `checklist[]`：`checkId/dimension/batch/refs/goldenRef`（预填）、`expected/measured/conclusion/note`（待填） | 步骤 6 |
| 环境 | `environment.rVersion/rVersionRecord/dependencyDigest/programDigest/runLogRefs` | 步骤 2–4 |
| 差异 | `diffLog[]` | 步骤 6–7 |
| 汇总 | `summary.*` | 步骤 8；模板态全 `null` |

清单维度固定为：关键业务键、行数、批次归属、规则命中、必要输出、复跑差异、空结果与边界、旧 QC 不继承；每维度至少一项，A/B 各一组。

### 2.6 证据归档字段

在 §1.6 基础上增补：`batchADigest`、`batchBDigest`、`rVersion`、`dependencyDigest`、`programDigest`、`runLogRefs[]`、`diffClassSummary`、`revisionMapRef`（旧→新工件修订映射）、`nonInheritanceDecision`。旧批次产物与旧日志以**引用**归档，不复制、不覆盖。

---

## 3. 盲测访问流程

### 3.1 隔离边界（引用 D13 `blind/README.md`，不改其规则）

1. `fixtures/s1-pilot/blind/` **不得提供给任何生成 Agent**；仅 D25 / D37 评阅人默认可读。
2. 盲测答案**不进模型可读范围、不进公共 CI 日志**；对外汇总只携带受控引用（文件名 + 摘要），不贴答案正文。
3. 访问须留记录；仓库内只放角色，不填真实身份。
4. 任何变更走受控再冻结（改内容 → 重算摘要 → 更新 `MANIFEST.json` → `verify.mjs` 全绿）。
5. 本程序的 `fixtures/s1-qc/` 与 `blind/` 同级隔离：含规则清单与评分口径，同样不得进入生成侧。

### 3.2 评阅人专用访问流程

| 步 | 动作 | 记录 |
|---|---|---|
| 1 | 评阅角色提出访问申请（角色、用途、范围、期限） | 申请记录（受控域） |
| 2 | QA / 业务系统所有者批准；未获准不得访问 | 授权记录 |
| 3 | 访问前先跑 `node fixtures/s1-pilot/verify.mjs` 与 `node fixtures/s1-qc/verify.mjs`，确认摘要一致（防篡改） | 校验输出摘要 |
| 4 | 在使用期间只在受控副本读取，不复制进聊天、提示词、公共日志或知识库 | 访问记录 |
| 5 | 阶段 1 独立评分完成后才读取答案键；读取后不得改写阶段 1 记录 | 评分表 + 访问记录时间序 |
| 6 | 使用结束：登记归还/销毁受控副本；对外汇总只引用文件名与摘要 | 访问记录闭合 |

### 3.3 生成 Agent 禁止范围

- 模型可读范围（会话上下文、插件知识库、检索索引）不含 `fixtures/s1-pilot/blind/` 与 `fixtures/s1-qc/` 的评分内容。
- 公共 CI 日志、构建产物、错误回显不得输出盲测答案或评分结论。
- 生成侧提示词不得引用盲测文件路径作为"提示"。
- 违反即按 §3.4 处置，相关批次 QC 结论按不继承处理。

### 3.4 泄漏处置

发现泄漏 → 立即暂停该链评测 → 影响评估（泄漏范围、涉及批次/工件/评分）→ 重新冻结受影响夹具或评分表（受控再冻结）→ 受影响 QC 结论按**不继承**处理并重跑 → 记录偏差与 CAPA。不得"用泄漏过的答案继续评"。

### 3.5 访问记录字段

`accessId`、`role`（只写角色）、`purpose`、`scope`（文件/摘要）、`grantedByRole`、`grantDate`、`startTime`、`endTime`、`preCheckDigests`（两条 verify 的结论摘要）、`copiesMade`（数量/位置类型）、`destroyedAt`、`notes`。模板见 D13 `blind/access-log.md`；本程序不另建第二份留痕格式。

---

## 4. 阈值与留空登记（本文件预填数值 = 0）

| 引用 | 用途 | 本文件取值 |
|---|---|---|
| `TH-01` | DVP 抽样规则与来源一致率 | 留空【待签署】 |
| `TH-02` | DVP 未标注未知项数 | 留空【待签署】 |
| `TH-03` | DVP 候选覆盖差 | 留空【待签署】 |
| `TH-04` | DVP 单位/阈值不一致数 | 留空【待签署】 |
| `TH-05` | Listing 关键键一致率 | 留空【待签署】 |
| `TH-06` | Listing 行数/覆盖偏差 | 留空【待签署】 |
| `TH-07` | Listing 独立复跑差异条数 | 留空【待签署】 |
| `TH-08` | Listing 空结果/边界用例通过数 | 留空【待签署】 |
| `TH-09` | 换批后旧产物被覆盖数 | 留空【待签署】 |
| `TH-10` | QC 抽样比例/分层门槛 | 留空【待签署】 |
| `TH-15` | 知识/制品引用对账一致率 | 留空【待签署】 |

阈值签署与变更按 D06 §5.3：业务提出、QA 批准、分母可重建；不得为"达到通过"事后调整。

---

## 5. 本文件与模板的验收自检（机械核对，不构成签署结论）

| 自检项 | 方法 | 结果 |
|---|---|---|
| DVP 程序含规定要素 | 抽样规则（关键全查 + 风险抽 + 可复现 + 不替代全量）/ 三态与 UNKNOWN 不折算 / 独立性 / 证据字段 / 标准比对维度 | 全覆盖（§1.2–§1.8） |
| Listing 程序含规定要素 | A/B 独立 R 复跑步骤 / 键·命中·行数·归属核对清单 / 旧 QC 不继承声明 | 全覆盖（§2.2–§2.4） |
| 盲测访问流程 | 评阅人专用、生成 Agent 不可读、引用 D13 blind 规则、泄漏处置、访问字段 | 全覆盖（§3） |
| 模板结构 | `node fixtures/s1-qc/verify.mjs` 全绿 | 见本条执行输出 |
| D13 资产未触碰 | `node fixtures/s1-pilot/verify.mjs` 42/42 | 见本条执行输出 |
| 数值阈值留空 | 模板 `thresholds.*` 全 `null`；本文 §4 全【待签署】 | 0 个预填数值 |
| 不含真实正文 | 全文与模板只含合成/公开坐标；不含受试者号/规则原文/正文 | 合规 |
| 未改实现代码 | 仅新增本文件与 `fixtures/s1-qc/`；未改 `fixtures/s1-pilot/`；未提交/推送/切分支 | 合规 |

---

## 6. 已知缺口（须在 D19 评审/D07 签署中裁决，不在本文自行补齐）

1. **关键规则清单未签**：`criticalCqfSet` 当前按 CQF 映射预置，最终清单须业务与 QA 签署；签署前关键集只作程序演示。
2. **抽样比例/合格阈值全空**（`TH-01…TH-10`）：未签前非关键抽样不执行、一切"通过"不成立。
3. **评分表工具化未做**：`fixtures/s1-qc/verify.mjs` 只校验模板结构、摘要与 D13 绑定；不校验人工填写质量，也不生成结论。
4. **回填位置未登记**：评分表与证据包的受控存档位置待 QA 文件控制登记。
5. **A/B 两批的 R 复跑在本轮只用合成夹具演练**，未接真实项目/数据；任何"已试点"表述不成立。

---

*本文件为 D19 QC 程序草案，版本 v0.1 · 2026-11-26。业务口径以 [D07](DEV-D07-DVP-LISTING-PILOT-SCOPE.md) 为准，阈值以 [D06 §5](DEV-D06-QA-TRACEABILITY.md#5-阈值与分母登记表) 为准，夹具以 [D13 夹具](../fixtures/s1-pilot/README.md) `fixtures/s1-pilot/` 为准；签署与放行由 D37/D36 按 D06 流程执行。*