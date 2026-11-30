# S1 试点夹具 · DVP / Listing 黄金与盲测集

> **工单**：D13（泳道 B · S2）· **状态**：已冻结 v1.0 · **冻结日期**：2026-11-26
> **口径来源**：[DEV-D07 试点与 QC 口径](../docs/DEV-D07-DVP-LISTING-PILOT-SCOPE.md) · [DEV-D06 QA 追溯矩阵](../docs/DEV-D06-QA-TRACEABILITY.md) · [DVP 模板 schema](../docs/DVP-TEMPLATE-SCHEMA.md) · [交付任务书 D13](../docs/DSH-CLINICAL-PLATFORM-DELIVERY-BACKLOG.md)

## 1. 夹具边界（先读）

- **全部为合成 / 公开来源**：本夹具不含任何真实患者数据、受试者号、临床正文、方案原文或密钥。
  - `dvp/protocol-structure-reference.json` 仅登记 **公开件**（EMPA-KIDNEY NCT03594110、DAPA-CKD NCT03036150）的章节级结构坐标与官方端点，**不复制正文**。
  - 其余文件均为 **纯合成**（studyId `SYN-PROT-001` / `SYN-001`，受试者 `S0xx` 全为虚构占位）。
- **阈值留空**：所有合格阈值/分母/抽样比例转引 D06 `TH-xx`，本夹具**不预填**任何数值；`scenario-expectations` 的行数差异只作"可核验差异"，不是合格线。
- **盲测隔离**：`blind/` 仅 D25/D37 评阅人可读，**不得提供生成 Agent**，不进模型可读范围与公共 CI 日志（详见 [blind/README.md](blind/README.md)）。
- **受控再冻结**：任何文件变更须走受控再冻结——改内容 → 重算摘要 → 更新 `MANIFEST.json` → `verify.mjs` 全绿；不得就地改答案或跳过摘要。

## 2. 目录与文件

| 路径 | 性质 | 作用 |
|---|---|---|
| `MANIFEST.json` | 清单 | 每文件 sha256 + 来源声明 + 冻结日期；verify 的比对基准 |
| `verify.mjs` | 脚本 | 重算全部摘要与结构不变量，不一致非零退出 |
| `dvp/protocol-structure-reference.json` | 公开来源 | EMPA-KIDNEY / DAPA-CKD 结构要点（仅坐标/端点，无正文） |
| `dvp/protocol-synthetic.json` | 合成 | 合成方案骨架，为规则提供可复算来源坐标 |
| `dvp/als-structure-sample.json` | 合成 | ALS/CRF 结构样例（表单/字段/OID/访视/必填/日志） |
| `dvp/template-structure-placeholder.json` | 合成占位 | 公司 DVP 模板结构占位（sheet/列/旋钮，无真实内容） |
| `dvp/rule-expectations.json` | 合成黄金集 | 规则三态期望表（PASS/N-A/UNKNOWN；未知不折算通过） |
| `listing/spec-synthetic.json` | 合成 | Manual Listing 需求/spec（列头/域/报告描述） |
| `listing/business-keys.json` | 合成 | 关键业务键清单（对齐 batch-comparison-v1） |
| `listing/batch-A.csv` | 合成 | 数据批次 A（基线批，6 行） |
| `listing/batch-B.csv` | 合成 | 数据批次 B（换批，7 行） |
| `listing/scenario-expectations.json` | 合成黄金集 | 批次 A/B 场景合同（行数/键/命中/归属/边界） |
| `blind/blind-answers.json` | 合成盲测 | 独立评阅答案键（D25/D37 only） |
| `blind/sampling-plan.json` | 合成 | 可复现抽样计划（种子/分层/分母） |
| `blind/access-log.md` | 模板 | 盲测访问留痕模板 |
| `blind/README.md` | 说明 | 盲测隔离规则 |

## 3. 批次 A / B 可核验差异（D13 验收）

| 维度 | A（基线） | B（换批） | 差异 |
|---|---|---|---|
| 行数 | 6 | 7 | +1（新增 `R0007`） |
| 关键键值 | `S003 / R0005 / CSN=1` | `S003 / R0005 / CSN=2` | 键值变化 |
| 规则命中 | 合计 3（`VS_SYSBP_RANGE_HIGH`=1） | 合计 2（`VS_SYSBP_RANGE_HIGH`=0） | 命中减少 |
| 批次归属(B vs A) | — | New=1 / Modified=2 / Unchanged=4 | 可对账 |

以上由 `verify.mjs` 从 CSV 重算并与 `scenario-expectations.json` 比对，防篡改。

## 4. DVP 三态期望（未知不折算通过）

`dvp/rule-expectations.json` 含 6 条合成规则：**PASS 4 / N/A 1 / UNKNOWN 1**。`UNKNOWN`（R-DVP-005，来源不可定位）与 `N/A`（R-DVP-004，无儿科场景）**均不计入通过分子**。汇总分列三态分母，不得只报单一百分比。

## 5. 如何校验

```bash
node fixtures/s1-pilot/verify.mjs
```

- 重算 `MANIFEST.json` 中每个文件的 sha256 与字节数，不一致 → 非零退出。
- 检测未登记文件（受控外新增）→ 非零退出。
- 重算批次 A/B 的行数、规则命中、键唯一性、批次归属，并核对 DVP 三态汇总（未知不计入通过）→ 不符非零退出。
- 全绿输出末行 `RESULT: PASS` 并退出码 0。

## 6. 冻结与变更流程

1. 仅允许在受控评审后变更本目录文件。
2. 变更后重算摘要并更新 `MANIFEST.json`（`files[].sha256` / `bytes`）。
3. 运行 `node fixtures/s1-pilot/verify.mjs` 必须全绿；否则不得声明已冻结。
4. 记录变更原因与评审角色（不填真实身份），旧版本摘要保留可查（不原地覆盖历史结论）。
