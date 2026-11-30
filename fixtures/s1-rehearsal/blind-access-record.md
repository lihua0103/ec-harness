# D25 彩排 · 盲测与答案键访问记录

> 模板来源：[D13 blind/access-log.md](../../s1-pilot/blind/access-log.md)（未改动）。本记录只写角色，不写真实身份；按 DEV-D19 §3.5 字段填写。

| 字段 | 取值 |
|---|---|
| `accessId` | D25-REHEARSAL-ACCESS-01 |
| `role` | 独立评阅人（D25 程序彩排） |
| `purpose` | 程序彩排：验证阶段 2 比对步骤可执行，并核对黄金集/答案键是否一致（O-02） |
| `scope` | `fixtures/s1-pilot/blind/blind-answers.json`、`fixtures/s1-pilot/blind/sampling-plan.json`、`fixtures/s1-pilot/dvp/rule-expectations.json` |
| `grantedByRole` | 本票任务书（S4 · B 泳道 · D25）授权评阅侧读取；无独立 QA 授权记录（彩排性质） |
| `grantDate` | 2026-11-26 |
| `startTime` | 2026-11-26（会话开始读夹具时） |
| `endTime` | 2026-11-26（彩排记录落盘时） |
| `preCheckDigests` | `node fixtures/s1-pilot/verify.mjs` → PASS 42/42；`node fixtures/s1-qc/verify.mjs` → PASS 61/61 |
| `copiesMade` | 0（只在会话内读取，未复制到仓库外、未进入知识库/日志） |
| `destroyedAt` | 不适用（无副本） |
| `notes` | **偏差**：答案键在阶段 1 记录之前即已读入上下文（单会话彩排无法避免），见已填样例 `rehearsal.answerKeyReadBeforeStage1 = true` 与 L-02。防锚定序列的有效性因此**未被检验**；本记录只证明访问可留痕。 |

## 与程序的偏差（须在 D19 修订中裁决）

1. D19 §3.5 的访问字段只覆盖 `blind/`；本次同时读取了黄金集 `dvp/rule-expectations.json`（同样含三态期望），程序对黄金集无留痕要求（登记为 D25-P-03）。
2. 本次访问**没有**独立 QA 的批准记录，只有任务书授权；真实 D25 执行时须补齐 §3.2 步骤 1–2（申请与批准）。