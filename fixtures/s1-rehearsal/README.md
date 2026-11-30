# S4 DVP/Listing 独立 QC 程序彩排资产（D25）

> **工单**：D25（泳道 B · S4）· **状态**：彩排样例 v1.0 · **日期**：2026-11-26
> **口径来源**：[DEV-D19 QC 程序](../../docs/DEV-D19-QC-PROGRAM.md) · [DEV-D07 试点口径](../../docs/DEV-D07-DVP-LISTING-PILOT-SCOPE.md) · [D13 夹具](../s1-pilot/README.md) · [D19 评分模板](../s1-qc/README.md)

## 1. 这是什么 / 不是什么

**是**：按 D19 程序对 D13 合成夹具做一次完整评分走查留下的**已填样例**（一份 DVP、一份 Listing）、程序问题登记、盲测访问记录，以及机械校验脚本。

**不是**：

- **不是业务 QC 结论**，不是验证报告，不是放行依据；结论只针对合成夹具的彩排填写。
- **不是模型生成质量验收**：本次**没有**生成 Run、没有调用模型、没有启动服务（真实模型切片 NOT_RUN）。
- **不是防锚定有效性的检验**：评阅人在阶段 1 前已持有黄金集与答案键（单会话彩排不可避免），已填样例的 `rehearsal.answerKeyReadBeforeStage1 = true` 如实记录。

## 2. 目录

| 路径 | 性质 | 作用 |
|---|---|---|
| `MANIFEST.json` | 清单 | 每文件 sha256 + 字节数 + 边界声明 |
| `verify.mjs` | 脚本 | 摘要自校验 + 已填样例不变量 + 与批次数值重算 + 与 D13 摘要绑定 + 问题登记与文档一致性 |
| `dvp/scoring-filled.json` | 已填评分样例 | 6 条规则：来源坐标/预期/实测/三态 + 阶段 2 比对 |
| `listing/scoring-filled.json` | 已填评分样例 | 12 个核对项（八维、A/B 组）+ 批次归属复算 |
| `program-issues.json` | 问题登记 | 17 条程序问题（3 BLOCKING / 10 MAJOR / 4 MINOR）+ 3 条观察 |
| `blind-access-record.md` | 访问记录 | 按 D19 §3.5 字段留痕（只写角色） |

## 3. 与 D19 模板的关系

两份已填样例以 `fixtures/s1-qc/templates/` 为形状基准，**只填值、不改口径**；因模板缺字段而追加的字段全部列在各自 `templateExtensions[]`，逐条指向 `program-issues.json` 的问题号。仓库内的模板本体保持 `TEMPLATE-UNFILLED`，本轮未改动。

## 4. 如何校验

```bash
node fixtures/s1-rehearsal/verify.mjs
```

校验项（任一失败非零退出）：

1. `MANIFEST.json` 摘要/字节数/文件集（无未登记文件）。
2. DVP 已填样例：条目与 D13 规则一一对应；每条有来源坐标/预期/实测/合规三态；三态计数与汇总闭合；结论与黄金集逐条一致且差异登记为空；阈值仍留空且引用 TH-xx；`templateExtensions` 的问题号在登记表中存在。
3. Listing 已填样例：12 个 checkId/维度/批次与模板一致；`measuredFacts` 与从 `batch-A/B.csv` 重算的行数、命中、键唯一性、归属、列头**逐项相等**；三态计数闭合；不继承判定已填且触发项可核。
4. `program-issues.json`：编号连续唯一、字段齐全、类别/级别合法、计数自洽。
5. 与 D13 绑定：7 个被引用文件的摘要与 `fixtures/s1-pilot/MANIFEST.json` 一致（D13 再冻结后本目录须同步复核）。
6. 与彩排记录的一致性：`docs/DEV-D25-REHEARSAL-RECORD.md` 必须逐一出现全部问题号。

## 5. 边界与再冻结

- **合成边界**：全部数据为 D13 合成夹具；本目录不含真实患者数据、临床正文。
- **隔离**：本目录含结论，属评阅侧资产，`generationAgentAccess: denied`；不得提供给生成 Agent，不进模型可读范围与公共 CI 日志。
- **再冻结**：任何变更须改内容 → 重算摘要 → 更新 `MANIFEST.json` → `node fixtures/s1-rehearsal/verify.mjs` 全绿，并确认 `node fixtures/s1-qc/verify.mjs` 与 `node fixtures/s1-pilot/verify.mjs` 仍全绿。

## 6. 后续

问题登记（`program-issues.json`）是 D19 v0.2 的修订输入；其中 3 条 BLOCKING（D25-P-09/P-10/P-11）未解决前，真实 Listing 换批 QC 不能按程序完成。真实模型切片与真实项目执行均 **NOT_RUN**，须由操作者启动受控服务后另行执行。