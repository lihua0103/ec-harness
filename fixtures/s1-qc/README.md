# S3 独立 QC 评分模板与程序资产（D19）

> **工单**：D19（泳道 B · S3）· **状态**：模板 v1.0，未填写 · **日期**：2026-11-26
> **口径来源**：[DEV-D19 QC 程序](../docs/DEV-D19-QC-PROGRAM.md) · [DEV-D07 试点与 QC 口径](../docs/DEV-D07-DVP-LISTING-PILOT-SCOPE.md) · [DEV-D06 QA 追溯矩阵](../docs/DEV-D06-QA-TRACEABILITY.md)（`TH-xx` 阈值登记处）· [D13 夹具](../fixtures/s1-pilot/README.md)（只读引用）

## 1. 边界（先读）

- **本目录不含任何判定结果**：两张评分模板的 `expected / measured / conclusion / summary` 全部为 `null`，由评阅人在执行时填写。
- **数值阈值全部留空**：抽样比例、合格阈值、分母只以 `*Ref: "TH-xx"` 指向 [D06 §5](../docs/DEV-D06-QA-TRACEABILITY.md#5-阈值与分母登记表)；本目录预填数值 **0** 个。
- **不改 D13**：`fixtures/s1-pilot/` 为 D13 冻结资产，本目录只按路径 + 摘要引用；`verify.mjs` 会核对其摘要是否仍与 D13 `MANIFEST.json` 一致（D13 受控再冻结后本目录须同步复核）。
- **隔离**：本目录是**评阅侧资产**，含规则清单与评分口径，`generationAgentAccess: denied`；不得提供给生成 Agent，不进模型可读范围与公共 CI 日志（同 [D13 blind 规则](../fixtures/s1-pilot/blind/README.md)，见 D19 §3）。
- **受控再冻结**：任何模板变更须改内容 → 重算摘要 → 更新本目录 `MANIFEST.json` → `node fixtures/s1-qc/verify.mjs` 全绿；不得就地改口径或跳过摘要。

## 2. 目录与文件

| 路径 | 性质 | 作用 |
|---|---|---|
| `MANIFEST.json` | 清单 | 每文件 sha256 + 字节数 + 来源声明 + 隔离边界；verify 的比对基准 |
| `verify.mjs` | 脚本 | 重算摘要、检测未登记文件、校验两模板结构不变量、核对与 D13 的摘要绑定 |
| `templates/dvp-scoring-template.json` | 评分模板 | DVP 规则逐条评分表（规则ID/来源坐标/预期/实测/三态/评阅人/证据字段） |
| `templates/listing-scoring-template.json` | 评分模板 | Listing 换批对账表（批次/键/行数/命中/归属/输出/复跑差异/不继承） |

## 3. 使用方式

1. 先读 [DEV-D19](../docs/DEV-D19-QC-PROGRAM.md) §1（DVP）或 §2（Listing），按程序执行。
2. 复制模板到**受控域**填写；仓库内这一份保持 `TEMPLATE-UNFILLED`，不填结论。
3. DVP：先做**阶段 1 独立记录**（期间不得读 `fixtures/s1-pilot/blind/`），再与 D13 黄金集/盲测答案比对，差异登记到 `discrepancyLog`。
4. Listing：独立人员/环境/运行跑 A 与 B，按 `checklist` 逐维对账；旧 QC 默认不继承，按 `nonInheritance.triggers` 判定。
5. 汇总只按三态（PASS / N/A / UNKNOWN / NOT_RUN）分列；**UNKNOWN 与 NOT_RUN 不折算通过**。
6. 评阅人字段只写角色，不写真实身份；填写后的副本按 D19 §1.6/§2.6 字段归档。

## 4. 如何校验

```bash
node fixtures/s1-qc/verify.mjs
```

- 重算 `MANIFEST.json` 中每个文件的 sha256 与字节数；检测未登记文件 → 不一致非零退出。
- DVP 模板：条目与 D13 `dvp/rule-expectations.json` 的规则 ID/类别/CQF 一致；关键项标记与 `criticalCqfSet` 推导一致；所有结论、评阅人、阈值、汇总为空；三态声明 `UNKNOWN/N/A/NOT_RUN` 不计入通过。
- Listing 模板：八个核对维度全覆盖，A/B 各有键/行数/命中/必要输出；`T1–T6` 不继承触发齐全；`decision` 与全部结论/汇总为空。
- D13 绑定：`rule-expectations.json`、`scenario-expectations.json`、`business-keys.json`、`batch-A/B.csv`、`blind/*` 的摘要与 D13 `MANIFEST.json` 一致。
- 全绿输出末行 `RESULT: PASS` 且退出码 0；任一失败非零退出。

## 5. 冻结与变更流程

1. 仅允许在受控评审后变更模板结构与口径。
2. 变更后重算摘要并更新 `MANIFEST.json`（`files[].sha256` / `bytes`）。
3. 运行 `node fixtures/s1-qc/verify.mjs` 与 `node fixtures/s1-pilot/verify.mjs` 必须同时全绿；否则不得声明已冻结。
4. 记录变更原因与评审角色（不填真实身份）；旧版本摘要保留可查，不原地覆盖历史结论。