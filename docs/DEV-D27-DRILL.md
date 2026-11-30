# D27 · 备份恢复、事件处置与密钥轮换（合成演练）

- 工单：D27（泳道 I，S5），依赖 D21、D22。
- 日期：2026-11-26。
- 性质：**合成环境演练 + 操作程序文档**。真实目标环境的演练、真实 KMS 轮换均为 NOT_RUN；RTO/RPO 与数据留存数值**留空待批**，本文不编造任何时限或留存天数。
- 结论一句话：合成演练全绿（11/11 步骤，退出码 0）；目标环境项逐条 NOT_RUN（见 §7）。

## 1. 范围与改动文件

本票只改这三处（外加本文件）：

| 文件 | 变更 |
|---|---|
| `packages/platform-control/src/backup.ts` | 新增 `authorizeOpsReplay()` 死信重放授权门与 `OpsReplayAudit` 类型；其余 `backup/verifyBackup/restoreBackup` 未改。 |
| `packages/platform-control/tests/backup.test.ts` | 新增 3 个 D27 用例：store 单字节篡改拒绝、恢复后摘要/数据逐项一致、死信重放授权负测。 |
| `scripts/drill-backup-restore.cjs`（新增） | 可复跑的备份恢复演练脚本，退出码表意。 |

未改 `service.ts` / `store.ts` / `child-worker.ts` / `http.ts`（在途其他泳道正在写入这些文件；本票遵守“同一组文件单写入者”约束）。

演练脚本**复用生产同款函数** `backupControlStore` / `verifyBackup` / `restoreBackup` / `authorizeOpsReplay`（通过 tsx 的 CJS 钩子直接加载 `src/*.ts`），不是另写一份逻辑。

## 2. 演练时间线（2026-11-26 实跑）

执行：`node scripts/drill-backup-restore.cjs` → **退出码 0**。时间线（带时间戳，落盘为 `evidence/timeline.ndjson`）：

| # | 步骤 | 结果 | 关键事实 |
|---|---|---|---|
| 00 | 合成 store 就绪 | PASS | works=1, runs=2 |
| 01 | 备份完成 | PASS | storeBytes=20480, artifactFiles=2, 生成 manifest |
| 02 | 干净备份校验 | PASS | ok=true, problems=[] |
| 03 | 篡改备份内 store 一个字节 | PASS | offset=10240, 0x00→0xFF |
| 04 | 篡改备份校验被拒绝 | PASS | ok=false, problems=[`STORE_DIGEST_MISMATCH`] |
| 05 | 从篡改备份恢复被阻止 | PASS | 抛 `BACKUP_VERIFY_FAILED`，目标库未落盘（targetExists=false） |
| 06 | 干净备份恢复成功 | PASS | ok=true |
| 07 | 恢复 store 字节摘要一致 | PASS | 恢复 sha256 == 清单 store.digest |
| 08 | 恢复产物字节逐项一致 | PASS | a.bin 摘要一致，b.txt 内容一致 |
| 09 | 恢复库数据行逐项相等 | PASS | works=1, runs=2，逐行相等 |
| 10 | 死信重放授权负测 | PASS | operator 放行；service 拒绝 `PLATFORM_AUTHORIZATION_DENIED`；审计 2 条 |

摘要（`evidence/summary.json`）：`ok=true, steps=11, passed=11, failed=[], auditEvents=2, artifactFiles=2`。

> 注：每次运行的 store 摘要与字节数会因 SQLite 页布局而略有不同，属正常；不变量是「篡改必拒、恢复摘要/数据与清单一致」。本轮 store.digest 以 `3f2df63a…` 开头。

## 3. 演练脚本用法与退出码

```bash
node scripts/drill-backup-restore.cjs                  # 默认
node scripts/drill-backup-restore.cjs --keep           # 保留临时目录
node scripts/drill-backup-restore.cjs --evidence <dir> # 指定证据输出目录
```

| 退出码 | 含义 |
|---|---|
| 0 | 演练全绿 |
| 1 | 有断言未通过（打印失败步骤） |
| 2 | 环境/脚本级异常（如无法加载 TS 源码） |

证据：`timeline.ndjson`（每步带时间戳）、`audit.ndjson`（死信重放授权审计）、`summary.json`（计数）。脚本在临时目录内构建合成 store（`works`/`runs` 两张表 + 两个产物文件），不触碰任何真实库或生产目录。

## 4. 事件处置清单（停发 / 退场 / 轮换 / 死信）

> 全部为本机单操作者部署口径；企业身份/多租户接入仍 BLOCKED（见 FAULT-RUNBOOK §9）。命令以控制面 HTTP 端口 3097 为例，实际端口以部署为准。

### 4.1 停发（停止派发 / 取消运行）

1. 先“闸门”停派发：配置 `maxConcurrentRuns`（缺省/0 不限）。达到上限时调度 tick 返回 `claimed:0`，消息保持 `PENDING` 且**不消耗尝试次数**。
2. 取消在途运行：`POST /api/runs/:runId/cancel`，body `{"expectedRevision": <n>}`（CAS）。子进程模式下取消会终止整棵进程树，**只在观察到真实退出后结算**；超时未退出记 `UNKNOWN`，不谎报取消。
3. 批量：对目标 runId 列表逐个按 `expectedRevision` 调 cancel；务必先做第 1 步，避免停发过程中又有新运行插入。
4. 观察：`platform_control_status` 的 `outbox {PENDING,CLAIMED,DONE,DEAD}`；`GET /api/metrics`。
5. 遗留 `STARTING/RUNNING`：重启控制面时 `reconcileOnStartup` 会置 `UNKNOWN` 并清租约；或经确认旧进程已停止后 `POST /api/runs/:runId/reconcile`（**仅接受 `UNKNOWN`**）。

### 4.2 退场（发布/应用退场、工作归档）

顺序：**先停发 → 取消/结算在途 → 撤审批/回滚 → 归档**。历史运行与产物不改写。

1. 撤回发布审批：`POST /api/apps/:appId/:version/approval/revoke`，body `{"reason":"…"}`。
2. 回滚默认指针：`POST /api/apps/:appId/:version/rollback`，body `{"toVersion":"x.y.z","reason":"…","expectedRevision":<n|null>}`（普通回滚只切默认指针，不走撤权写路径）。
3. 知识发布撤回/回滚：`POST /api/knowledge/releases/:releaseId/withdraw`，body `{"reason":"…"}`；或 `POST /api/knowledge/releases/:releaseId/rollback`。
4. 工作归档：`work.archive` 服务端动作；归档后不再派发。
5. 复核：审计导出 `GET /api/audit/export?limit=1000` 留证（响应头 `X-Audit-Head` 为链头摘要）。

### 4.3 轮换（凭据 / 密钥）

见 §5 步骤。轮换后**必须重建/重签发布与模型审批的摘要绑定**，并复跑 `doctor`：

- 发布审批：`POST /api/apps/:appId/:version/approval`（绑定 `releaseDigest`），旧审批先 `…/approval/revoke`。
- 模型审批：`POST /api/models/:selectionId/approval`，旧审批先 `…/approval/revoke`。
- 自检：`npm --prefix packages/platform-control run doctor -- --store <control.sqlite>`（退出码 0 = 无失败项；warn 不阻断）。

### 4.4 死信（运行派发死信 / 知识捕获死信）

- **运行派发死信**：`platform_control_status` 看 `outbox.DEAD`；`platform_run_outbox`（按 runId）看 attempts/nextAttempt/lastError。`DEAD` **不自动重试**——先修复根因（发布已撤销、审批缺失/过期、工作已归档、运行已取消、5 次退避后仍失败），再由用户**创建新的 Run**（不要复用旧 Run）。
- **知识捕获死信**：`GET /api/learning/capture-outbox` 看计数；`POST /api/learning/capture-outbox` 人工重放（死信回队、重置预算、保留 `last_error` 证据）。
  - **授权（生产）**：入口 `PlatformControlService.replayKnowledgeCaptureDeadLetters(principal, …)` 要求主体并 `policy.authorize(principal, 'run.reconcile')`（operator-only），成功后写审计 `KNOWLEDGE_CAPTURE_REPLAYED`；HTTP 路由已传入主体。该接线由负责 `service.ts`/`http.ts` 的并行票落地（D27 文件范围不含这些文件）。
  - **授权（D27 演练门）**：`backup.ts` 提供**同权模型**的 `authorizeOpsReplay(policy, principal, auditSink)`——同样按 `run.reconcile` 判定，并对**放行与拒绝两类尝试都写审计**（`action=DEAD_LETTER_REPLAY, allowed, reason, actorId, at`），补足服务层仅审计成功重放、拒绝无痕的缺口；演练脚本用它产出负测证据。
  - **残余**：服务层拒绝重放时目前仅抛错、不单独写审计；由目标环境/后续票决定是否接入 D27 门以审计拒绝（见 §7）。

## 5. 密钥轮换程序（步骤 + 占位登记表）

> 真实 KMS **NOT_RUN**：本机无 KMS，下表为占位登记结构，**不得**填任何未产生的 keyId/时间。RTO/RPO 与数据留存数值留空待批。

步骤（对齐 D03 冻结决策：重叠轮换、撤权新动作 ≤60s、在途同窗取消、未证即 UNKNOWN）：

1. **冻结与通告**：登记当前密钥/凭据标识与生效时间；通知相关方；确定重叠窗口。
2. **生成新密钥**：由 KMS 生成，平台只接触公钥/凭据引用，不接触明文私钥（NOT_RUN，无 KMS）。
3. **发布新验证材料**：新公钥/凭据版本上线，旧密钥保留验证，二者并存（双密钥）。
4. **切换签发**：签发侧改用新密钥；旧密钥仅验证直至重叠窗口结束。
5. **撤权与在途**：撤权新动作 ≤60s 生效；在途同窗取消；无法证明即 `UNKNOWN`。
6. **观测**：重叠期内关注拒绝率与审计；确认无旧密钥流量后进入退役。
7. **退役旧密钥**：记录退役时间与证据。
8. **轮换后复核**：`doctor` 全绿 → 审计链 `X-Audit-Head` 抽查 → 跑一次 `node scripts/drill-backup-restore.cjs`（退出码 0）。

占位登记表（示例行均为占位，状态 NOT_RUN / 待批）：

| 序号 | 密钥/凭据 | 环境 | keyId/版本 | 算法 | 生成时间 | 生效时间 | 重叠截止 | 退役时间 | 负责人 | 状态 | 证据 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 平台断言签名密钥 | 目标环境 | — | Ed25519 | 待批 | 待批 | 待批 | 待批 | — | NOT_RUN | — |
| 2 | 执行域短期凭据 | 目标环境 | — | 待定 | 待批 | 待批 | 待批 | 待批 | — | NOT_RUN | — |
| 3 | 备份加密密钥 | 目标环境 | — | 待定 | 待批 | 待批 | 待批 | 待批 | — | NOT_RUN | — |

RTO / RPO / 数据留存：`____`（**留空待批**；未签署前不得对外宣称任何数值）。

## 6. 验收命令与实跑计数

| 命令 | 结果 |
|---|---|
| `cd packages/platform-control && node node_modules/typescript/bin/tsc --noEmit` | **exit 0** |
| `cd packages/platform-control && node node_modules/tsx/dist/cli.mjs --test tests/backup.test.ts` | **6 tests / 6 pass / 0 fail**（原 3 + 新增 3） |
| `node scripts/drill-backup-restore.cjs` | **exit 0**，11/11 步骤 PASS，auditEvents=2，artifactFiles=2 |
| `node scripts/check-development-standard.mjs` | **PASSED**，ratchet 23/23，新增违规 0 |

## 7. NOT_RUN 清单（目标环境项）

- 真实目标环境的「备份 → 恢复 → 抽验」整链：**NOT_RUN**（本票仅在合成临时目录演练）。
- 真实 `control.sqlite` 与真实 artifacts 体量下的备份/恢复/抽验：**NOT_RUN**。
- 库损坏（`quick_check` 报错）下的真实恢复与入口切换：**NOT_RUN**。
- 真实 KMS 密钥轮换（生成/发布/切换/退役）：**NOT_RUN**。
- 真实 IdP/STS 短期凭据轮换与撤权时限：**NOT_RUN**。
- RTO / RPO / 数据留存策略数值：**留空待批**（未签署，不编造）。
- 死信重放路由的**目标环境端到端授权证据**：**NOT_RUN**（工作树中 `service.ts` 已按 `run.reconcile` 授权并审计成功重放、`http.ts` 已传入主体，由并行票落地；目标环境真实主体/目录与「拒绝也留审计」仍需目标环境验证）。
- 停发/退场/轮换/死信四类动作在真实目标环境实操：**NOT_RUN**（本文件给出步骤而非目标环境证据）。

## 8. 边界（不得升级结论）

- 本票为合成 / `ENGINEERING_VERIFIED` 级证据；**不主张 RPO/RTO、不主张高可用**，不替代目标环境演练、部署验收或 CI/分支保护。
- 备份不覆盖 `knowledge.sqlite` 与原生 DSH 会话目录——恢复后这两处需按各自流程单独核对（见 FAULT-RUNBOOK §4）。
- `authorizeOpsReplay` 是**授权决策门**：在接入 HTTP 路由前不改变现网行为；接入与端到端授权证据属目标环境/后续票。
- 演练数字来自本机单次实跑，随 SQLite 页布局略有差异；验收以「篡改必拒、摘要/数据与清单一致、授权负测通过」这些不变量为准。
