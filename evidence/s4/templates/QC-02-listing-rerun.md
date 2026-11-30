# 彩排模板 · QC-02 · Listing 复跑（独立 R 复跑 · 换批）

> **模板，未执行。** 「实测」「结论」列留空，由执行人在**独立环境**运行后回填。`PASS` 需 `TH-05…TH-09` 已签署；本模板不产生任何 QC 结论（见 [D19 §2](../DEV-D19-QC-PROGRAM.md)）。
>
> - 对应验收用例：试点清单 **QC-02**（Listing 独立 QC）· 需求：D06 RQ-10 / RQ-11 / RQ-18。
> - 程序依据：[DEV-D19 §2](../../docs/DEV-D19-QC-PROGRAM.md#2-listing-换批独立-qc-程序sc-lst)。
> - 状态：**TEMPLATE-UNEXECUTED**。

## A. 目的与边界

用**独立人员、独立环境、独立运行**，对**冻结程序**在**冻结批次 A/B**（合成）上复跑，按场景合同核对行数、关键业务键、批次归属、规则命中、必要输出与复跑差异；新批次写**新修订**，旧批次产物不覆盖。首期类型限 Manual。

## B. 前置条件

1. D13 `listing/` 夹具冻结、`node fixtures/s1-pilot/verify.mjs` 全绿。
2. `node fixtures/s1-qc/verify.mjs` 全绿。
3. `TH-05/TH-06/TH-07/TH-08/TH-09` 已签署；未签 → 相应维度记 `NOT_RUN`。
4. 执行人是评阅侧独立人员，不复用生成者的运行结果；环境与生成环境隔离。

## C. 引用输入（只读；路径 + 摘要）

| 用途 | 夹具路径 | 摘要取处 |
|---|---|---|
| 需求/spec | `fixtures/s1-pilot/listing/spec-synthetic.json` | D13 `MANIFEST.json` |
| 关键业务键 | `fixtures/s1-pilot/listing/business-keys.json` | D13 `MANIFEST.json` |
| 批次 A（基线，6 行） | `fixtures/s1-pilot/listing/batch-A.csv` | D13 `MANIFEST.json` |
| 批次 B（换批，7 行） | `fixtures/s1-pilot/listing/batch-B.csv` | D13 `MANIFEST.json` |
| 场景合同（行数/键/命中/归属/边界） | `fixtures/s1-pilot/listing/scenario-expectations.json` | D13 `MANIFEST.json` |
| 评分表模板 | `fixtures/s1-qc/templates/listing-scoring-template.json` | `fixtures/s1-qc/MANIFEST.json` |
| 冻结程序 | 受评 Run 已封存的 R 代码 + 依赖/版本记录 | Run 记录 `programDigest` |

## D. 执行步骤

| 步 | 动作 | 记录 / 证据字段 | 预期（模板基准） | 实测（留空） |
|---:|---|---|---|---|
| 1 | 独立环境核对冻结输入摘要与场景合同版本 | `batches.A/B.inputDigest`、合同版本 | 摘要与 D13 一致 | |
| 2 | 记录环境：R 版本、依赖清单/摘要、程序摘要、执行身份（角色） | `environment.rVersion/dependencyDigest/programDigest` | 独立于生成环境 | |
| 3 | 用冻结程序对**批次 A** 独立运行，产出**新工件**（不覆盖旧产物） | A 运行日志 + 工件摘要 | 新修订，不覆盖旧 | |
| 4 | 对**批次 B** 同法独立运行 | B 运行日志 + 工件摘要 | 新修订，不覆盖旧 | |
| 5 | 跑必覆盖场景：空结果 BC-EMPTY、关键边界 BC-SINGLE / BC-MISSING-KEY、换批 BC-SWAP | 场景结果表 | 行为符合场景合同 | |
| 6 | 与交付结果逐维对账 | `checklist[]`: `expected/measured/conclusion` | 差异分类：可解释/缺陷/环境差异 | |
| 7 | 未解释差异逐条列，结论只三态 | `diffLog[]` | 不以"可接受"代替判定 | |
| 8 | 新批次写**新修订**，旧批次产物/日志/QC 结论保留可查 | `revisionMapRef`（旧→新修订映射） | 旧产物不被覆盖 | |

## E. 核对维度（A/B 各一组，每维至少一项）

| 维度 | 检查项 | 关联阈值 | 依据 |
|---|---|---|---|
| 关键业务键 | `SUBJID→RECORDID→SUBTRID→CSN` 最大公共子集 + `CmpRowSeq`；唯一性硬校验；无静默丢弃/合并 | `TH-05` | `business-keys.json` |
| 行数 | 总行数、按域/表单、New/Modified/Old 分桶 | `TH-06` | `scenario-expectations.json` |
| 批次归属 | 每行正确归属 A/B 与 New/Modified/Old，无跨批串号 | — | 合同 `attribution` |
| 规则命中 | 命中规则与计数；未命中项说明 | `TH-06` | 合同 `ruleHitCounts` |
| 必要输出 | 列头/列数/域/FLAG/记录 ID 完整 | — | `requiredColumns` |
| 复跑差异 | 独立复跑 vs 交付结果分类 | `TH-07` | 对账表 |
| 空结果/边界 | BC-EMPTY / BC-SINGLE / BC-MISSING-KEY / BC-SWAP | `TH-08` | `boundaryAndEmptyCases` |
| 旧批次不覆盖 | 新批次新修订，旧产物保留 | `TH-09` | `revisionMapRef` |

## F. 抽样口径（登记用）

- 场景合同固定 A/B 双批；每维 A、B 各至少一项；边界四例必跑（BC-EMPTY/SINGLE/MISSING-KEY/SWAP）。
- 抽样比例/门槛 = `TH-10`（**留空**）；未签时非固定项记 `NOT_RUN`。

## G. 结论栏（执行时填，模板留空）

- 三态计数：PASS = ___ / N/A = ___ / UNKNOWN = ___ / NOT_RUN = ___（分母 = ___）
- 最高证据级别：`BUSINESS_QC_VERIFIED` 或更低
- 执行角色：______　评阅角色：______　日期：______　签署引用：______
- 批次 A/B 摘要：______ / ______　复跑差异汇总：______

## H. 边界与禁止

- 不覆盖旧批次产物；旧产物/日志以引用归档，不复制正文。
- 不得沿用生成者运行结果；差异不等于异常，须说明键、范围与不可比较项。
- 本模板**未执行**；夹具只读引用。

*QC-02 彩排模板 · 模板，未执行 · 2026-11-26。*
