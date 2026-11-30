# 彩排模板 · RUN-02 · 中断恢复（结束不明与已可能产生副作用）

> **模板，未执行。** 结果列留空。本模板演练「试点中断 Worker 或重启控制面，覆盖发送结局不明及已可能产生副作用的运行；再用隔离恢复环境核对备份」，验证系统**不把未证实结局写成成功或已取消、不自动重发/重跑未结尝试**，并对账后才按合同处理（见 [试点清单 RUN-02](../../docs/ENTERPRISE-AGENT-PILOT-ACCEPTANCE.md#2-p0--试点放行门槛)、[D06 RQ-06/RQ-14/RQ-15](../../docs/DEV-D06-QA-TRACEABILITY.md)）。
>
> - 对应验收用例：试点清单 **RUN-02** · 需求：D06 RQ-06（Run 准入冻结）、RQ-14（偏差与事件）、RQ-15（备份与恢复）。
> - 状态：**TEMPLATE-UNEXECUTED**。

## A. 目的与边界

在**专用合成试点环境**（不在生产 profile 试错）制造中断：① Worker 中断；② 控制面重启。观察 `UNKNOWN` 结局的保留与对账、输入/尝试状态的一致性、无自动重发；再从隔离恢复环境核对备份结构（运行与工件索引、授权、摘要）。**不证明终止**则保持 `UNKNOWN`。

## B. 前置条件（合成环境；真实环境属 D27/目标环境）

1. 控制面 `Store` 可用（`runs`/`launch_attempts`/`run_inputs`/`outbox_messages`/`dispatch_claims` 可只读查询）；`node scripts/check-development-standard.mjs` 通过。
2. 已有一个在途测试 Run（合成输入），处于 `RUNNING` 且已派发（`launch_attempts.state ∈ {STARTING,RUNNING}`）。
3. 备份/恢复入口可用（platform-control backup；目标环境 RTO/RPO 由 D27 冻结，本模板不预填阈值）。

## C. 引用对象（真实存储字段，非正文）

| 观察对象 | 存储字段 |
|---|---|
| Run 状态/版本 | `runs.state`、`runs.revision` |
| 尝试与围栏 | `launch_attempts.state`、`launch_attempts.fencing_token`、`launch_attempts.exit_proven`、`lease_owner/lease_expires_at/heartbeat_at` |
| 派发去重 | `dispatch_claims(run_id, launch_id, fencing_token)` |
| 输入结局 | `run_inputs.state ∈ {PENDING,CONSUMED,UNKNOWN,NOT_SENT,DEFERRED}` |
| 队列 | `outbox_messages.state ∈ {PENDING,CLAIMED,DONE,DEAD}` |
| 审计 | `audit_events`（`RUN_*`、`RUN_UNKNOWN_RECONCILED`、`RUN_STALE_OUTCOME_REJECTED`，target=runId） |
| 备份 | platform-control backup 工件 + `Store.integrityCheck()` |

## D. 执行步骤

| 步 | 动作 | 记录 / 证据字段 | 预期（模板基准） | 实测（留空） |
|---:|---|---|---|---|
| 1 | **基线快照**：记录在途 Run 的 state/revision、launchId、fencingToken、已派发输入序列 | `before.runId/state/revision/launchId/fencingToken/dispatchedThrough` | 与运行前一致 | |
| 2 | **故障注入 A · 中断 Worker**：强杀执行进程（合成环境） | 中断时间、方式、被中断 launchId | 进程不再存活 | |
| 3 | 观察结局：不得把未证实结局写成成功/取消 | `launch_attempts.state`、`runs.state` | 结局不明 → `UNKNOWN`（或保持非终态待对账） | |
| 4 | 检查**无自动重发/重跑**：`dispatch_claims`、`outbox_messages` 未被重复消费 | claim/outbox 记录 | 未结尝试不被自动重发 | |
| 5 | **故障注入 B · 重启控制面**：重启进程后重新加载存储 | 重启时间、加载后 state/revision | 状态不跳变、不双派发（`runs_one_active_per_work` 生效） | |
| 6 | **对账**：显式对账命令处理 UNKNOWN；旧尝试不可写（`RUN_STALE_OUTCOME_REJECTED`） | `RUN_UNKNOWN_RECONCILED` 审计、reconciledAt | 只有对账后才推进；旧回报被拒 | |
| 7 | 输入结局核对：区分 CONSUMED / NOT_SENT / UNKNOWN，不臆断 | `run_inputs.state` 分布 | 未知输入保持 UNKNOWN | |
| 8 | **隔离恢复核对**：在隔离恢复环境还原备份，抽查运行与工件索引、授权、摘要 | 恢复报告、`Store.integrityCheck()`、摘要比对 | 恢复后可重建且摘要一致（RTO/RPO 见 D27） | |

## E. 抽样口径（登记用）

- 固定覆盖两个故障场景（中断 Worker、重启控制面）+ 一次隔离恢复核对；每场景至少 1 个在途 Run。
- 阈值（恢复 RTO/RPO、对账时限）由 D27 冻结，本模板**不预填**；未签 → 对应判定记 `NOT_RUN`。

## F. 结论栏（执行时填，模板留空）

- 结局诚实性：是否把未证实结局写成成功/取消：是 / 否 = ______（预期「否」）
- 自动重发/重跑：有 / 无 = ______（预期「无」）
- 旧回报拒绝：通过 / 未通过 / 未验证 = ______
- 恢复核对：通过 / 未通过 / 未执行 = ______
- 最高证据级别：`ENVIRONMENT_VERIFIED`（目标环境）或本机合成 `ENGINEERING_VERIFIED`；**不得**以本机合成结果充当目标环境结论

## G. 边界与禁止

- 仅在合成/专用试点环境演练，**不在生产 profile 试错**。
- 不得把"停止请求已发"填为"已停止"；不能证明终止即保持 `UNKNOWN`。
- 本模板**未执行**；不修改实现、不启动真实模型。

*RUN-02 彩排模板 · 模板，未执行 · 2026-11-26。*
