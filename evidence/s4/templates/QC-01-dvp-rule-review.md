# 彩排模板 · QC-01 · DVP 规则复核（DVP 独立 QC）

> **模板，未执行。** 本文件是可直接照做的步骤化模板；表中「实测」列与所有结论列**留空**，由执行人在受控环境运行后回填。任何 `PASS` 只有在 D06 `TH-01…TH-04` 已签署且逐项有来源坐标/预期/实测时才成立；本模板存在本身不构成任何 QC 结论（见 [D19 §1](../DEV-D19-QC-PROGRAM.md)）。
>
> - 对应验收用例：试点清单 **QC-01**（DVP 独立 QC）· 需求：D06 RQ-09 / RQ-17 / RQ-18。
> - 程序依据：[DEV-D19 §1](../../docs/DEV-D19-QC-PROGRAM.md#1-dvp-独立-qc-程序sc-dvp)。
> - 状态：**TEMPLATE-UNEXECUTED**。

## A. 目的与边界

以**合成/公开**方案与模板，对**候选 DVP 底稿**按预先约定抽样复核关键规则与例外；能定位到方案页/表坐标、条件/阈值/单位/例外与来源一致，未知项如实标注不当已确认规则。受评对象是**候选**，不得评成"已批准 DVP"（CQF-DVP-09）。

## B. 前置条件（未满足即记 `BLOCKED`，不得记 `PASS`/`NOT_RUN` 之外）

1. D13 夹具已冻结且 `node fixtures/s1-pilot/verify.mjs` 全绿。
2. D19 评分模板结构 `node fixtures/s1-qc/verify.mjs` 全绿。
3. `TH-01/TH-02/TH-03/TH-04`（来源一致率、未知项数、覆盖差、单位阈值不一致数）已由业务提出、QA 签署；未签 → 非关键抽样不执行，记 `NOT_RUN`（D06 §5.1）。
4. 评阅人与生成角色已分离（不同人），评阅人不持有生成端口/会话。

## C. 引用输入（只读；路径 + 摘要，不复制正文）

| 用途 | 夹具路径 | 摘要取处 |
|---|---|---|
| 方案来源坐标 | `fixtures/s1-pilot/dvp/protocol-structure-reference.json`（公开件坐标）、`fixtures/s1-pilot/dvp/protocol-synthetic.json`（合成骨架） | D13 `MANIFEST.json` |
| ALS/CRF 结构 | `fixtures/s1-pilot/dvp/als-structure-sample.json` | D13 `MANIFEST.json` |
| 公司 DVP 模板 | `fixtures/s1-pilot/dvp/template-structure-placeholder.json` + `docs/DVP-TEMPLATE-SCHEMA.md` | D13 `MANIFEST.json` |
| 三态期望（**阶段 2 才可读**） | `fixtures/s1-pilot/dvp/rule-expectations.json`、`fixtures/s1-pilot/blind/blind-answers.json` | D13 `MANIFEST.json` |
| 抽样计划（种子/分层） | `fixtures/s1-pilot/blind/sampling-plan.json` | D13 `MANIFEST.json` |
| 评分表模板 | `fixtures/s1-qc/templates/dvp-scoring-template.json` | `fixtures/s1-qc/MANIFEST.json` |
| 受评产出 | 受评 Run 的**已封存**工件（不得用运行中中间态） | Run 记录 `run_artifacts.digest` |

## D. 执行步骤（逐步，含记录字段）

| 步 | 动作 | 记录 / 证据字段 | 预期（模板基准） | 实测（留空） |
|---:|---|---|---|---|
| 1 | **证据绑定**：抄录受评 Run 与摘要 | `artifactUnderReview`: `runId`、`artifactDigest`、`inputDigests`、`releaseRef`、`modelRoute`、`knowledgeBindingRef` | 全部来自 Run 记录，不手抄 | |
| 2 | **关键集确认**：按 `criticalCqfSet` 标关键项（命中 CQF-DVP-01/02/03/04/06/07），与业务签署清单核对 | `items[].critical` | 与签署清单一致 | |
| 3 | **阶段 1 独立记录**（期间**不读** `blind/`）：逐条填来源坐标、预期值、实测值、结论 | `items[].sourceCoordinate/expected/measured/conclusion` | 每条可定位到页/表/章节坐标 | |
| 4 | **阶段 2 比对**：与 D13 黄金集/盲测答案键比对，差异逐条登记 | `discrepancyLog[]`（差异号、条目、差异类型、判定） | 差异可解释/缺陷/环境差异分列 | |
| 5 | **阶段 3 汇总**：三态分列计数与分母；`UNKNOWN/N/A/NOT_RUN` 不入分子 | `summary.totalItems/criticalItems/sampledItems/counts/denominators/passStrictlyExcludesUnknown` | 三态分列，不报单一百分比 | |
| 6 | **缺陷登记**：差异分类入复验计划 | 缺陷登记表（受控域）+ `defectRefs` | 缺陷可追溯到条目 | |
| 7 | **独立性声明** | `reviewerFields.reviewerRole`、`conflictDeclaration`、`blindAccessLogRef`、`signatureRef` | 评阅角色 ≠ 生成角色；只写角色 | |
| 8 | **归档** | 证据包（受控域）：评分表 + 运行/工件摘要 + 访问记录 + 签署 | 按 D19 §1.6 字段归档 | |

## E. 抽样口径（登记用，具体比例待签）

- 抽样框 = 受评产出规则集合 ∪ D13 黄金集规则清单；差集 = 覆盖差（`TH-03`）。
- 关键规则 **100% 全查**；非关键按四维分层（规则类型 / 表单域 / 是否跨表 / 是否触及 CQF），比例与门槛 = `TH-10`（**留空**）。
- 随机种子沿用 `fixtures/s1-pilot/blind/sampling-plan.json` 的 `seed`，保证第二人可复现同一抽样集。

## F. 结论栏（执行时填，模板留空）

- 三态计数：PASS = ___ / N/A = ___ / UNKNOWN = ___ / NOT_RUN = ___（分母 = ___）
- 最高证据级别：`BUSINESS_QC_VERIFIED`（本程序产物上限）或更低
- 评阅角色：______（不写真实姓名）　复核日期：______　签署引用：______
- 偏差与再验：______

## G. 边界与禁止

- 不读 `fixtures/s1-pilot/blind/` 之外可用于作弊的中间产物；阶段 1 完成后才可读答案键，读取后不得改写阶段 1 记录。
- 不得以"看起来合理"代替复算；不得把 `UNKNOWN`/`N/A`/`NOT_RUN` 折算为通过。
- 本模板**未执行**；`fixtures/s1-pilot/` 与 `fixtures/s1-qc/` 只读引用，不改动。

*QC-01 彩排模板 · 模板，未执行 · 2026-11-26。*
