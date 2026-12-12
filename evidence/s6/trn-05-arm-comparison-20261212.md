# TRN-05 预写固定脚本参照臂与锁定字段 · 联验证据

- 日期：2026-12-12
- 需求出处：`docs/clinical-doc/02-详细需求说明书.md` §3.13 TRN-05
- 范围：`packages/platform-control/src/training/arm-comparison-protocol.ts`、
  `packages/platform-control/tests/arm-comparison-protocol.test.ts`
- 结论：**协议、第三臂与五类锁定字段已落地（工装侧 PASS）；20 轮真实联验未执行（NOT_RUN），
  因此不得宣称改善，也不得据此收回或保留合著队形。**

## 1. 已实现（可机械核对）

| 要求 | 落地位置 | 判定口径 |
|---|---|---|
| 第三臂：预写固定规则脚本参照 | `ARM_KINDS = ['coauthor','single-run','fixed-script']`；`FIXED_SCRIPT_ARM_KIND = 'fixed-script'` | 与单角色 AI、多角色 AI 使用同一组锁定字段（同输入/同工具版本/同交付标准），单独报告 |
| 参照臂不改变原每臂样本量 | `buildArmComparisonReport` 的 `referenceInAiDenominator: false` | AI 臂分母只含 `coauthor` 与 `single-run`；参照臂记录不进该分母 |
| 五类锁定字段 | `ARM_PROTOCOL_LOCK_FIELDS = ['dataVersion','appVersion','budget','modelPolicy','knowledgeVersion']`；`validateArmLocks` | 缺任一项即拒绝开轮，抛 `ARM_COMPARISON_LOCK_MISSING:<字段>`（多缺项一次列全，逗号分隔） |
| 每臂 ≥ 20 轮 | `MIN_ROUNDS_PER_ARM = 20`；`validateArmProtocol` 取 `max(入参, 20)` | 不足即抛 `ARM_COMPARISON_TOO_FEW_ROUNDS`；参照臂一旦声明同样受此门槛 |
| 联验记录结构与指标 | `ArmRoundRecord` / `ArmSummary` / `buildArmComparisonReport` | 每臂给出样本数、失败数、QC 缺陷均值、人工纠正率、token 与耗时；AI 臂与参照臂分两组报告 |
| 证据不足不得宣称改善 | `improvementBlockers` + `conclusion` | 样本不足、某臂无记录、缺参照臂时结论只能是 `NO_IMPROVEMENT_CLAIM`，原因逐条列出 |

协议门槛的完整失败码清单：`ARM_COMPARISON_LOCK_MISSING:<字段>`、`ARM_COMPARISON_TOO_FEW_ARMS`、
`ARM_COMPARISON_MISSING_KIND`、`ARM_COMPARISON_DUPLICATE_ARM`、`ARM_COMPARISON_TOO_FEW_ROUNDS`。

## 2. 20 轮真实联验：NOT_RUN

**本轮没有执行任何真实联验，也没有产生任何样本数据。** 本文件不含 QC 缺陷数、人工纠正率、
token、耗时等实测指标，因为这些数字必须来自真实运行；此处不填占位值、不推断智能增益。

阻塞三要素：

1. **缺真实联验输入**：三臂（合著 / 单 Run / 固定脚本）各 ≥20 轮的合成项目批次尚未派发，
   本票只做协议与工装，不启动 Run。
2. **缺预算与执行窗口**：`budget` 锁定字段目前只有登记位，无已批准的联验预算与执行环境
   （`executionEnvironment` 亦无实测值）。
3. **缺独立评分端**：评分端隔离母本与臂标识的独立评分执行未接入本轮，按需求不得由生成端自评。

因此按需求原文「夹具、样本不足或证据缺失均不得宣称改善」，本票结论为**不得宣称改善**；
固定脚本参照臂相对单/多角色 AI 的缺证识别、选工具正确性、合规改策、定向修复与成本对照，
同样**无可报结果**。

## 3. 本轮实际执行的自测（工装侧）

| 命令 | 结果 |
|---|---|
| `cd packages/platform-control && node node_modules/typescript/bin/tsc --noEmit` | 退出码 0 |
| `cd packages/platform-control && node node_modules/tsx/dist/cli.mjs --test tests/arm-comparison-protocol.test.ts` | pass 11 / fail 0（含锁定字段缺项、参照臂门槛、参照臂不进 AI 分母、样本不足与证据缺失结论） |
| `cd packages/platform-control && node node_modules/tsx/dist/cli.mjs --test tests/arm-comparison-protocol.test.ts tests/promotion-wiring.test.ts tests/experiment-attribution.test.ts tests/round-not-run-attestation.test.ts` | pass 30 / fail 0 |
| `node scripts/check-development-standard.mjs`（仓库根） | 退出码 0，新增边界违规 0 |

以上只证明协议门槛与报告口径按预期工作，**不构成联验结论**，也不生成本票要求的改善/收回判定。

## 4. 未闭环点

1. 20 轮真实联验（三臂）未执行：需真实合成项目批次、已批预算与独立评分端，执行后按
   `buildArmComparisonReport` 输出三组指标并交预登记判据。
2. 固定脚本参照臂的脚本本体与工具版本号尚未登记（本票只落协议字段与校验，不预写脚本）。
3. 本文件不更新 `evidence/req-verification-20261212.json`（由主控统一回填）。
