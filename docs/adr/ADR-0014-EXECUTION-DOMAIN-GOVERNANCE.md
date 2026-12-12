# ADR-0014：受管 Run 与原生会话的执行域治理边界

日期：2026-12-11 · 状态：**书面结论已定，实现未落地（A-01 未关闭）**；依据：[详细需求说明书](../clinical-doc/02-详细需求说明书.md) §3.6 信任边界与执行域、§7.1 A-01、RUN-07。

## 1. 背景

RUN-07（P1、B2）要求「受管 Run 与原生会话两个执行域的治理边界明确（对应未关闭问题 Q06）」，当前需求表状态为「未实现」，判定依据是「原生会话的治理归属有书面结论并落库（A-01 未关闭）」。架构缺陷 A-01 的描述是「两个执行域，原生会话无人治理」。本 ADR 只补齐书面结论，不改代码。

## 2. 两个执行域的定义与归属

| 执行域 | 定义 | 治理归属 | 只读/不可写边界 |
|---|---|---|---|
| 受管 Run 执行域 | 控制面派发、由 supervisor 在操作系统层创建并自证排空的进程树（Windows Job Object） | 由控制面独占治理：创建、终止、排空取证都在控制面 | 只有 OS 记录 `ActiveProcesses == 0` 才可作为停止证据；无证据即按失败关闭处理 |
| 原生会话执行域 | 原生 create 返回的真实会话 id，经 `WorkSessionBindingRepository` 与 Work 建立绑定关系 | 不构成受治理执行域；控制面只承认其绑定关系，不把会话存在当作执行域证据 | 原生会话没有 OS 排空证明，不得冒充受管 Run 的完成或退出证据 |

边界结论：受管 Run 以「执行域排空证明」为退出条件；原生会话只到「运行时进程已退出」这一层，二者不可互相替代。

## 3. 现有实现证据

| 证据 | 位置 | 说明 |
|---|---|---|
| 执行域定义与失败关闭 | `packages/platform-control/src/execution-domain.ts:1` | 文件头注释：只有 OS 能证明停止的进程树才是执行域；唯一接受证据是 supervisor 产出的 `ActiveProcesses == 0`；缺失 helper、未确认启动、无排空记录等一律判「未证明」，保持 UNKNOWN 而不猜测 |
| 排空证明判定 | `packages/platform-control/src/execution-domain.ts:359` | `drainedProven: drainedRecord !== undefined`，仅在出现 drained 记录时为真，不采信文件时间或进程扫描 |
| 关闭证明的层级 | `packages/platform-control/src/worker.ts:100` | `close()` 的 `scope`：`domain` 表示声明的 OS 执行域已排空（Job Object ActiveProcesses==0 等）；`runtime-process` 表示运行时进程已退出但无 OS 域证明；省略视为 `runtime-process`；拒绝即未证明，调用方按失败关闭处理 |
| 每次启动的证明记录 | `packages/platform-control/src/child-worker.ts:249` | `this.exitEvidence?.record(launchId, proven)`，按 launch 记录排空证明 |
| 原生会话绑定对象 | `packages/platform-control/src/session-bindings.ts:105` | 绑定的是原生 create 返回的真实 session id，「never a request id」 |
| 绑定关系维护 | `packages/platform-control/src/session-bindings.ts:90`–`120` | `WorkSessionBindingRepository` 维护 Work 与 Session 的绑定；首个关联为 `primary`，后续 `primary` 把前一个降为 `reopened`，保持单一主绑定 |

## 4. 跨界规则

1. 原生会话不得直接派发受治理 Run；受治理 Run 必须由控制面派发，并绑定到可自证排空的执行域。
2. 执行域排空证明是受管 Run 的退出条件：`close()` 须返回 `scope: 'domain'` 或拒绝；`runtime-process` 不构成域排空证明。
3. 原生会话的产物进入治理前，必须经 `WorkSessionBindingRepository` 绑定（`primary`/`reopened`）；绑定关系是唯一承认入口。
4. 不得用「会话存在/会话退出」代替 OS 排空证据，也不得把原生会话登记为执行域。

## 5. 未实现/后续项

- RUN-07 需求表状态仍为「未实现」，A-01 未关闭；本 ADR 只补书面结论，未改代码。
- 原生会话侧的治理执行（创建权限、审计、撤权）当前无实现证据，结论为 PARTIAL：控制面执行域已受治理，原生会话侧治理列为后续项（需立项）。
- 判定依据中的「落库」具体指向（需求表状态、治理文档或架构章节）待主会话确认。

## 6. 验收对应

RUN-07 判定依据「原生会话的治理归属有书面结论并落库（A-01 未关闭）」：

- 书面结论：本文第 2、4 节给出两个执行域的定义、归属与跨界规则。
- 落库：本 ADR 为唯一新增文件；需求书状态列保留历史原样，按代码核实的状态记录在开发台账（DEV-PROGRESS-LEDGER 与 requirements-ledger.json）。
- A-01 状态：仍未关闭（需求表 A-01 行仍关联 RUN-07）。
