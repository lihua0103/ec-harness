# 彩排模板 · QC-03 · 旧结论不继承（批次/工件变更后旧 QC 不沿用）

> **模板，未执行。** 结论列留空。本模板演练「换输入批次或产物后，旧复核结论不得被沿用，且从审计侧可倒查交付」。不产生任何放行结论（见 [D19 §2.4](../../docs/DEV-D19-QC-PROGRAM.md#24-旧-qc-不继承声明)、[D06 RQ-11/RQ-21](../../docs/DEV-D06-QA-TRACEABILITY.md)）。
>
> - 对应验收用例：试点清单 **QC-03**（业务 / 平台）· 需求：D06 RQ-11（批次与修订）、RQ-21（审计可反查）。
> - 状态：**TEMPLATE-UNEXECUTED**。

## A. 目的与边界

对已复核的 Listing 工作，**更换输入批次（A→B）或重生成产物**，再尝试查看/沿用旧结论；验证：旧结论只属于原版本，当前交付不显示为"已复核"；可从工件摘要倒查输入修订、发布、实际运行与独立 QC 记录，且四者为不同状态（不是同一个勾）。

## B. 前置条件

1. 已存在一份**已完成 QC-02 复核**的旧批次（合成）工件作为"旧结论"对象；其评分表与签署引用在受控域可查。
2. D13 `listing/batch-A.csv`、`batch-B.csv`、`scenario-expectations.json` 冻结（`node fixtures/s1-pilot/verify.mjs` 全绿）。
3. 平台可查询 `run_artifacts`、`input_baselines`、`app_releases`、`delivery_reviews`、`audit_events`（只读）。

## C. 触发矩阵（D19 §2.4 T1–T6；命中任一即「不继承」）

| 触发 | 条件 | 处置（预期） |
|---|---|---|
| T1 | 数据批次变化（A→B 或批次内容变更） | 影响评估 + 重跑 + 重签 |
| T2 | R 程序变更（程序摘要变化） | 新对象，重跑 |
| T3 | 需求/spec 或模板修订 | 期望合同变化，重跑 |
| T4 | ALS/结构变化 | 键/骨架变化，重跑 |
| T5 | 输出工件重生成 | 新修订须新复核 |
| T6 | 环境/版本变化影响结果 | 不可比即不继承 |

## D. 执行步骤

| 步 | 动作 | 记录 / 证据字段 | 预期（模板基准） | 实测（留空） |
|---:|---|---|---|---|
| 1 | 记录旧结论对象：旧 Run、旧工件 `digest`、旧评分表引用、旧签署 | `old.runId/artifactDigest/scoreSheetRef/signatureRef` | 旧结论绑定原修订 | |
| 2 | **换批**：对同工作换用批次 B（或重生成产物），产生**新修订** | 新 Run、新 `input_baseline.revision`、新 `run_artifacts.digest` | 新修订 ≠ 旧修订 | |
| 3 | 尝试在**当前交付**查看旧 QC 状态 | 当前交付状态字段 | **不显示**为"已复核/已批准" | |
| 4 | 用旧结论套新工件：检查是否被系统拒绝或标为不适用 | 拒绝/标注证据（响应或状态） | 旧结论不被套用到新修订 | |
| 5 | **审计倒查**：从新工件 `digest` 反查输入修订、release、实际运行、QC 记录 | `run_artifacts.digest → input_baselines.revision → runs.release_digest → launch_attempts → delivery_reviews` + `audit_events`(target=runId) | 四者可查且为**不同状态** | |
| 6 | 记录"不继承"决定与影响评估引用 | `nonInheritanceDecision`、`impactAssessmentRef`、`assessedByRole` | 无书面影响评估则默认不继承 | |

## E. 抽样口径（登记用）

- 本模板为**流程演练**，不做统计抽样；对象固定为 1 组「旧修订→新修订」。
- 四状态区分检查（输入修订 / 发布 / 实际运行 / QC）逐项留证，缺一即 `UNKNOWN`。

## F. 结论栏（执行时填，模板留空）

- 不继承判定：`INHERITED` / `NOT_INHERITED` / `UNKNOWN` = ______（默认应 `NOT_INHERITED`）
- 旧结论是否在交付中被误当已复核：是 / 否 = ______（预期「否」）
- 倒查四状态是否可区分：______　评审角色：______　日期：______
- 最高证据级别：`BUSINESS_QC_VERIFIED` 或更低

## G. 边界与禁止

- 不复制旧结论为当前结论；不得"用泄漏/过期答案继续评"（D19 §3.4）。
- 本模板**未执行**；只读引用 D13 夹具。

*QC-03 彩排模板 · 模板，未执行 · 2026-11-26。*
