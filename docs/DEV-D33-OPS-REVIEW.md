# DEV-D33 · 运维复核与应急退出清单（S6 · I 泳道）

**文档性质（先读此段）**：本文件是 **D33 运维复核**——对六项运维能力逐项复核「本机合成环境实际可执行/已验证」与「只能在目标环境验证（NOT_RUN）」的分界，并固化**按风险分级的应急退出清单**。它**不是**目标环境验收、不是放行依据、不是 SLA 承诺；所有结论上限为 `ENGINEERING_VERIFIED`（本机合成）。RTO/RPO、数据留存、响应时限均**留空待批**，本文不编造任何数值。

**数据边界声明**：本票只读 `docs/`、`packages/platform-control/src|tests/` 源码与测试、`.runtime/platform-live/deployment.json` 的端口与 scheduler 字段；**未读任何真实临床正文、真实项目目录或真实知识库内容**。演练只使用临时目录内合成 store。详见 §8。

| 项目 | 值 |
|---|---|
| 工单 | D33 · DP14/15 · S6 · I 泳道 · 5 人日 · 依赖 D27、D30 |
| 日期 | 2026-11-26 |
| 状态 | `ENGINEERING_VERIFIED`（本机合成）· 目标环境项逐条 NOT_RUN |
| 改动文件 | 新增本文件；**未改实现代码**；未修订两份 runbook（未发现纯文档级缺陷，见 §4.3） |
| 环境 | Windows 11，Node **v24.9.0**，工作树 `feat/enterprise-platform-20261125`（未提交、未推送、未切分支） |
| 验收命令 | `node scripts/check-development-standard.mjs` → **PASSED**（ratchet 23/23，新增违规 0） |

**结论一句话**：六项中 **2 项合成已验证、3 项部分验证（测量/用例已证、关键运维面缺失）、1 项完全 NOT_RUN（真实 KMS 轮换）**；退出清单 **5 阶段 25 步**全部给出可执行命令或服务方法名；**14 条目标环境项 NOT_RUN**；发现 5 条运维风险（§7），均未在本票修复。

---

## 1. 运维就绪度复核（六项）

状态口径：

- **合成已验证**：本票在本机实际执行了命令并取得计数（或可引用的 D27/D21 实跑记录）。
- **部分验证**：核心能力有合成证据，但整条运维路径缺一环（缺开关/缺持久化/缺人工入口）。
- **NOT_RUN**：完全只能在目标环境验证，本机无对应资源。

| # | 维度 | 状态 | 本票/D27/D21 实跑证据（命令 + 计数） | 目标环境 NOT_RUN 项 |
|---:|---|---|---|---|
| 1 | 监控告警 | **部分验证** | `GET /api/health`、`GET /api/metrics[?format=prometheus]`、`GET /api/ops/panel`、doctor 均在码中且需 `metrics.read`；本票实跑 `tests/{ops-panel,observability}.test.ts` → **4/4 pass**（含审计链篡改检出、关联 id 入审计、运营面板 SLO 缺口诚实标注） | 告警投递/静默/升级通知、指标与日志持久化、集中日志（N-02、N-03） |
| 2 | 紧急停止 | **部分验证** | 取消 `cancelRun`（CAS `expectedRevision`）、工作归档 `archiveWork`、并发闸门 `maxConcurrentRuns`、子进程整树终止（`taskkill /T /F`、POSIX 进程组）均有码；D21 本票重跑 **8/8 pass**（含 REV-01 撤权后投递取消意图并结算、EXIT-01 无退出证据保持 UNKNOWN、CONFLICT-01 并发只派发一次） | 整机实停与优雅退出观测、无「运行时暂停派发」开关、Windows `/F` 语义实测（N-04、N-05、N-13） |
| 3 | UNKNOWN 对账 | **合成已验证** | `POST /api/runs/:runId/reconcile` → `reconcileUnknown()`（`authorizeRunScope('run.reconcile')`，非 UNKNOWN 抛 `RUN_NOT_UNKNOWN`，对账写 `RUN_UNKNOWN_RECONCILED` 审计）；重启 `reconcileOnStartup` 先于调度器执行。D21 本票重跑：RESTART-01、EXIT-01 均 pass（reconcile(QUEUED/STARTING) 被拒，reconcile(UNKNOWN) 保持 UNKNOWN） | 目标环境真实中断后的对账与人工确认（N-01） |
| 4 | 死信重放权限 | **合成已验证（含一条能力缺口）** | 知识捕获重放 `replayKnowledgeCaptureDeadLetters(principal)` 需 `run.reconcile` 并写 `KNOWLEDGE_CAPTURE_REPLAYED` 审计（`service.ts:4710`），HTTP 已传主体（`http.ts:600`）；D27 授权门 `authorizeOpsReplay()` 对放行/拒绝两类尝试都写审计，演练第 10 步 pass（operator 放行、service 拒绝 `PLATFORM_AUTHORIZATION_DENIED`、审计 2 条）；本票重跑 `tests/backup.test.ts` → **6/6 pass**（含该负测） | 目标环境真实主体/目录；**派发死信重放要求 `run.dispatch`（仅服务身份），本地 operator 不可执行**（O-02）；服务层拒绝路径不写审计（D27 §4.4 残余） |
| 5 | 备份恢复 | **合成已验证** | 本票重跑 `node scripts/drill-backup-restore.cjs` → **exit 0，steps 11 / passed 11 / failed [] / auditEvents 2 / artifactFiles 2**，`storeDigest=3f2df63a…`（与 D27 记录一致）；不变量：篡改必拒（`STORE_DIGEST_MISMATCH`）、篡改备份恢复被阻断且目标不落盘、恢复后摘要/产物/数据行逐项一致 | 真实 `control.sqlite` 与 artifacts 体量、库损坏（quick_check 失败）下的真实恢复与入口切换（N-08、N-09） |
| 6 | 密钥轮换 | **NOT_RUN** | 程序已固化（D27 §5 八步：冻结→生成→双密钥→切换签发→撤权≤60s→观测→退役→复核），轮换后复核命令可执行：`npm --prefix packages/platform-control run doctor -- --store <control.sqlite>`、`node scripts/drill-backup-restore.cjs`、`GET /api/audit/export` 抽查链头 | 真实 KMS 生成/发布/切换/退役、真实 IdP/STS 凭据轮换与撤权时限（N-06、N-07） |

### 1.1 关键事实（复核时确认的代码事实，不替代目标环境证据）

- **测量面可执行但需授权**：`/api/metrics` 与 `/api/ops/panel` 调 `authorizeMetrics`（`metrics.read`）；`/api/audit/export` 需 `audit.read`（`service.ts:3912`、`service.ts:3916`）。运维主体必须有这两个动作，否则「监控」与「留证」都读不到——**权限矩阵属部署/IdP 责任，本机单操作者策略默认具备**。
- **指标是进程内快照**，无持久化、无告警、无集中日志（runbook §9 已声明）；运营面板明确不给"达标绿灯"。
- **调度与对账顺序固定**：`startControlRuntime` 先 `reconcileOnStartup` 再启动调度器；`scheduler.enabled === false` 或未配置 worker 时**零派发循环**（`bootstrap.ts:177-196`）。
- **优雅停止只在控制台信号上可靠**：`api-cli` 装 SIGINT/SIGTERM → `runtime.stop()` → `server.close()` → `service.close()` → `exit(0)`（`api-cli.ts:188-202`）。Windows 下 `taskkill /F` 是否投递 SIGTERM 属运行时语义，本票未实测（N-13）。
- **整树终止能力有码**：`child-worker.ts:208-219`（Windows `taskkill /pid <pid> /T /F`；POSIX 进程组 SIGTERM→SIGKILL），`killTimeoutMs` 缺省 5000，超时记 UNKNOWN（`child-worker.ts:612`）。in-process 模式没有独立 PID/进程树，只能停控制面并接受 UNKNOWN。

---

## 2. 应急退出清单（风险分级 · 5 阶段 25 步）

### 2.0 分级与授权

| 级别 | 触发 | 必须走的阶段 | 授权（角色留空待登记） |
|---|---|---|---|
| **L1 单运行异常** | 单个 Run 卡住、结果可疑、疑似越权读取 | C3 → E2 → D3 | 一级值班可执行；无需停机 |
| **L2 工作/项目面** | 某工作/项目需全面停用，或发布有缺陷 | A2 → A3 → C3（逐个）→ E2 → D1+D3 | 平台负责人批准 |
| **L3 平台整体停服** | 控制面须整体下线（升级、隔离、不可用） | A1 → C1/C2 → D1–D5 → E1–E5 | 平台负责人 + 业务方知会 |
| **L4 安全事件** | 凭据疑似泄漏、撤权未生效、审计链可疑 | A1–A3 → B1–B4 → C1/C2 → D1–D5 → E1–E6 | 安全负责人 + 管理层；同步法务/合规（待登记） |

> 通用顺序即工单要求：**停新派发 → 撤凭据 → 停进程树 → 封存 → 对账**。L1/L2 是同一顺序的局部裁剪；不得跳步后再补（审计与封存必须先于对账，否则证据链断裂）。所有时限数值待批。

### 2.1 阶段 A · 停新派发

| 步 | 动作 | 可执行命令 / 服务方法 | 预期观察 / 失败分支 |
|---|---|---|---|
| **A1** | 关闭自动派发（唯一确定生效的方式是配置 + 重启） | 在部署配置（本机 `.runtime/platform-live/deployment.json`）设 `"scheduler": { "enabled": false }` 后重启控制面。依据：`bootstrap.ts:185`；无热开关（O-03） | 重启后调度器不启动（`schedulerStarted=false`）；在途运行因进程退出转 UNKNOWN（E1 收尾）。**[NOT_RUN·目标环境]** 目标环境改配置/重启流程 |
| **A2** | 按工作停用（阻止新 Run） | `POST /api/work/:workId/archive` → `service.archiveWork()`（`work.archive` 动作）；`createRun` 抛 `WORK_ARCHIVED`，排队派发按永久失败进死信（`service.ts:1807`、`outbox.test.ts:109`） | 该工作不再产生新运行；**在途运行不因此终止**，须走 C3 |
| **A3** | 撤发布审批 / 回滚默认指针 | `POST /api/apps/:appId/:version/approval/revoke` body `{"reason":"…"}`；`POST /api/apps/:appId/:version/rollback` body `{"toVersion":"x.y.z","reason":"…","expectedRevision":<n\|null>}`；知识发布 `POST /api/knowledge/releases/:releaseId/{withdraw\|rollback}` | `requireReleaseApproval` 下新派发被拒并逐次退避；历史运行与产物不改写 |
| **A4** | 观察闸门是否真的关上 | `platform_control_status`（outbox PENDING/CLAIMED/DONE/DEAD）；`GET /api/ops/panel`；`GET /api/metrics`；`platform_run_outbox`（按 runId） | 若 PENDING 仍被 CLAIMED，说明调度器仍在跑 → 回 A1 或直接 C1 |

### 2.2 阶段 B · 撤凭据 / 撤权

| 步 | 动作 | 可执行命令 / 服务方法 | 预期观察 / 失败分支 |
|---|---|---|---|
| **B1** | 企业身份撤销 | 由部署注入的 `AssertionRevocationSource`（`platform-identity/src/assertion.ts:277`）在 IdP/目录侧撤销主体；企业模式缺撤销源时**拒绝装配**（`transport.ts:162-163`）。平台侧无 HTTP 撤销端点 | 撤权后 `run.input` / `run.answer` / `artifact.download` / 派发全部拒绝，在途运行收到取消意图（D21-REV-01 实测）；撤销源不可达 = 拒绝（D21-REV-02）而非静默放行。**[NOT_RUN·目标环境]** 真实目录与 ≤60s 时限 |
| **B2** | 执行域/模型凭据轮换 | 由执行环境提供，平台不接触明文私钥；按 D27 §5 八步执行，轮换后重建发布/模型审批摘要绑定 | 旧凭据流量归零；未证即 UNKNOWN。**[NOT_RUN·目标环境]** 无 KMS |
| **B3** | 撤模型审批 | `POST /api/models/:selectionId/approval/revoke` body `{"reason":"…"}`（`http.ts:684`） | `requireModelApproval` 下新运行被拒（`MODEL_APPROVAL_REQUIRED`） |
| **B4** | 本机开发凭据卫生（非平台命令） | 轮换 `.runtime/start-control.ps1` 中的桥接密钥并改为环境变量注入（本票只登记风险 O-01，不改文件） | 脚本不再含明文；重启后桥接仍可用为验收 |

### 2.3 阶段 C · 停进程树

| 步 | 动作 | 可执行命令 / 服务方法 | 预期观察 / 失败分支 |
|---|---|---|---|
| **C1** | 优雅停止控制面 | 在控制台按 **Ctrl+C**（触发 `api-cli` 的 SIGINT 处理器：停调度 → 关 HTTP → 关库 → exit 0） | 进程退出码 0；日志无未处理异常。若控制台已不可用 → C2 |
| **C2** | 强制终止整棵树 | `taskkill /PID <pid> /T /F`（Windows）/ `kill -TERM -<pgid>` 后 `kill -KILL -<pgid>`（POSIX） | 进程与子进程消失；**不经过优雅处理器** → 在途运行遗留 RUNNING，由 E1 置 UNKNOWN。**不得**以「进程没了」当作运行已结算 |
| **C3** | 取消在途运行（逐条 CAS） | `POST /api/runs/:runId/cancel` body `{"expectedRevision":<n>}` → `service.cancelRun()`；子进程模式终止整棵树，**只在观察到真实退出后结算**（`cancelSettled`） | `cancelSettled=false` 或超 `killTimeoutMs` → **记 UNKNOWN，不谎报 CANCELLED**（D21-EXIT-01）。CAS 冲突先 `GET /api/runs/:runId` 取最新 revision |
| **C4** | in-process 模式兜底 | 无独立 PID/进程树可停（runbook §9）→ 只能 C1/C2，随后一律按 UNKNOWN 对账 | 不得宣称「已确认停止」除非部署侧给出进程/容器证据 |
| **C5** | 记录事实 | 记录 PID、退出码/信号、时间、执行主机；写入证据目录（D5） | 缺记录即视为未完成退出 |

### 2.4 阶段 D · 封存

| 步 | 动作 | 可执行命令 / 服务方法 | 预期观察 / 失败分支 |
|---|---|---|---|
| **D1** | 备份控制面库与产物 | `npm --prefix packages/platform-control run backup -- backup --store <DSH_HOME>/platform/control.sqlite --artifacts <DSH_HOME>/platform/artifacts --out <空目录>` | 输出 `ok:true` + 清单摘要；目标目录非空时拒绝覆盖 |
| **D2** | 校验备份 | `npm --prefix packages/platform-control run backup -- verify --backup <目录>` | `ok:true`；不通过 **exit 2** → 重做 D1，不得带着未校验备份往下走 |
| **D3** | 审计留证 | `curl -s -D headers.txt -o audit.ndjson 'http://127.0.0.1:<port>/api/audit/export?limit=1000'`；记录 `X-Audit-Head`、`X-Audit-Last-Sequence`；需要更多时 `?after=<lastSequence>` | 响应头缺失或链断 → 立即升级安全负责人；不得改写/重排导出行 |
| **D4** | 候选冻结清单 | `GET /api/deployment/candidate-freeze`（版本+摘要，不含密钥） | 与运行所用版本摘要比对；不一致记证据并上报 |
| **D5** | 证据目录与摘要 | 把 D1 备份目录、D3 `audit.ndjson`+`headers.txt`、D4 JSON、C5 记录放入同一只读目录，逐文件 `Get-FileHash -Algorithm SHA256`（Windows）/ `sha256sum`（POSIX），清单落 `summary.json` | 与 D27 演练证据同构（`timeline.ndjson`/`audit.ndjson`/`summary.json`） |
| **D6** | 不改写历史 | 已 SUCCEEDED 的运行与封存产物**不删、不改、不重生成**；DEAD 消息保留 `last_error` | 任何清理动作须另立工单并有审批 |

### 2.5 阶段 E · 对账

| 步 | 动作 | 可执行命令 / 服务方法 | 预期观察 / 失败分支 |
|---|---|---|---|
| **E1** | 重启对账 | 以 `reconcileOnStartup: true` 启动 → 遗留 STARTING/RUNNING 置 UNKNOWN 并清租约（`bootstrap.ts:178`；D21-RESTART-01） | 对账先于调度（顺序固定）；**UNKNOWN 不是失败、不自动重试** |
| **E2** | 逐条确认 UNKNOWN | 先由部署侧证明旧进程/容器已停 → `POST /api/runs/:runId/reconcile`（`service.reconcileUnknown`，`run.reconcile`）→ 写 `RUN_UNKNOWN_RECONCILED` 审计 | 非 UNKNOWN 抛 `RUN_NOT_UNKNOWN`（不得绕过）；对账只改登记不改历史产物 |
| **E3** | Outbox 对账 | `GET /api/outbox/reconciliation?limit=500`；`platform_control_status`；`platform_run_outbox`（按 runId） | 滞留/重复投影逐条登记；DEAD 不自动重试 |
| **E4** | 死信重放（分权） | 知识捕获：`POST /api/learning/capture-outbox`（`run.reconcile`，审计 `KNOWLEDGE_CAPTURE_REPLAYED`）；运行派发：`POST /api/outbox/dispatch/replay`（**需 `run.dispatch`，仅服务身份**，O-02） | operator 无 `run.dispatch` 时此路不可用 → 修根因 + **新建 Run**（不复用旧 Run）。**[NOT_RUN·目标环境]** 真实目录与「拒绝也留审计」 |
| **E5** | 环境与链自检 | `npm --prefix packages/platform-control run doctor -- --store <control.sqlite>`（exit 0 = 无失败项，warn 不阻断）；抽一段审计链核对 `prevDigest` 连续 | doctor 失败项按 FAULT-RUNBOOK §0 处置；链断立即上报 |
| **E6** | 结论登记 | 每个受影响运行登记终态：CANCELLED / UNKNOWN（已对账）/ DEAD 需新 Run；对账结果与证据目录同一编号 | 不得把 UNKNOWN 写成「已取消」；不得把 DEAD 复用为成功 |

### 2.6 分级 → 步骤矩阵

| 步 | L1 | L2 | L3 | L4 |
|---|:-:|:-:|:-:|:-:|
| A1 配置关调度+重启 | — | — | ✔ | ✔ |
| A2 工作归档 | — | ✔ | 可选 | ✔ |
| A3 撤审批/回滚 | — | ✔ | 可选 | ✔ |
| A4 观察闸门 | 可选 | ✔ | ✔ | ✔ |
| B1 身份撤销 | — | — | — | ✔ |
| B2 凭据轮换 | — | — | — | ✔ |
| B3 撤模型审批 | — | 可选 | 可选 | ✔ |
| B4 开发脚本凭据 | — | — | — | ✔ |
| C1/C2 停控制面 | — | — | ✔ | ✔ |
| C3 取消在途 | ✔ | ✔ | ✔ | ✔ |
| C4 in-process 兜底 | 若适用 | 若适用 | ✔ | ✔ |
| C5 记录事实 | ✔ | ✔ | ✔ | ✔ |
| D1–D5 封存 | D3 | D1+D3 | ✔ 全部 | ✔ 全部 |
| D6 不改写历史 | ✔ | ✔ | ✔ | ✔ |
| E1 重启对账 | — | — | ✔ | ✔ |
| E2 逐条对账 | ✔ | ✔ | ✔ | ✔ |
| E3 Outbox 对账 | ✔ | ✔ | ✔ | ✔ |
| E4 死信重放 | — | 可选 | ✔ | ✔ |
| E5 自检 | 可选 | ✔ | ✔ | ✔ |
| E6 结论登记 | ✔ | ✔ | ✔ | ✔ |

---

## 3. 值班与升级路径模板（责任角色留空待公司登记）

### 3.1 值班层级

| 层级 | 职责 | 可执行动作上限 | 姓名/工号 | 联系方式 | 替代人 | 生效日期 |
|---|---|---|---|---|---|---|
| 一级值班（平台运维） | 观察、L1 处置、按清单执行 C3/E2/D3 | 单运行取消与对账 | ______ | ______ | ______ | ______ |
| 二级（平台负责人/架构） | L2/L3 批准、A1–A3、D1–D5 | 停派发、封存 | ______ | ______ | ______ | ______ |
| 三级（安全与合规） | L4 指挥、B1–B4、审计链异常 | 撤权、凭据轮换 | ______ | ______ | ______ | ______ |
| 业务方（QA/临床数据负责人） | 受影响的运行/交付是否继续、新 Run 许可 | 业务放行 | ______ | ______ | ______ | ______ |
| 管理层 | L3/L4 停机与对外告知批准 | 最终批准 | ______ | ______ | ______ | ______ |

### 3.2 升级触发与路径

| 触发条件 | 起点 | 升级对象 | 响应时限 |
|---|---|---|---|
| 单运行 UNKNOWN 且无进程证据 | 一级值班 | 二级 | 待批 |
| outbox DEAD 增长或派发暂停后仍被 CLAIMED | 一级值班 | 二级（A1 决策） | 待批 |
| 审计链断 / 导出头缺失 / 疑似越权读取 | 一级值班 | 三级（并行知会二级） | 待批 |
| 撤权后仍被接受、凭据疑似泄漏 | 三级 | 管理层 + 业务方 + 法务/合规 | 待批 |
| doctor 失败项属库损坏 | 一级值班 | 二级（恢复流程） | 待批 |

> 响应时限（SLA）、RTO/RPO、数据留存天数：**全部留空待批**（与 D27 §5 一致，未签署不得对外宣称）。

### 3.3 交接字段（每次值班必填）

事件编号 · 发现时间 · 级别 · 已执行步骤（A/B/C/D/E 编号）· 证据目录路径与摘要 · 当前终态计数（CANCELLED/UNKNOWN/DEAD）· 未决事项 · 下一位值班与交接时间。

---

## 4. 与 D27 演练的差异

### 4.1 覆盖对照

| 项目 | D27（备份/事件处置/轮换） | D33（本票） |
|---|---|---|
| 备份 → 校验 → 恢复 全链 | ✔ 合成演练 11/11（本票重跑仍 11/11） | ✔ 引用并重跑 |
| 篡改拒绝 / 摘要与数据逐项一致 | ✔ 演练 steps 03–09 + `backup.test.ts` 3 例 | ✔ 重跑 6/6 |
| 死信重放授权负测 | ✔ `authorizeOpsReplay` 负测（演练 step 10） | ✔ 复核服务层/HTTP 接线，补记**派发重放仅服务身份**（O-02） |
| 事件处置步骤（停发/退场/轮换/死信） | ✔ 程序文本（§4） | ✔ 升级为**分级 + 25 步可执行 + 失败分支 + NOT_RUN 标记** |
| 目标环境证据 | ✘ NOT_RUN（§7） | ✘ NOT_RUN（§6） |
| 风险分级 / 分级→步骤矩阵 | ✘ 无 | ✔ §2.0、§2.6 |
| 值班与升级路径模板 | ✘ 无 | ✔ §3 |
| D21 故障注入用例 | 引用未重跑 | ✔ **本票重跑 8/8 pass** |
| 监控/告警就绪度 | 未覆盖 | ✔ 复核（部分验证） |
| 真实 KMS / IdP 撤权 | ✘ NOT_RUN | ✘ NOT_RUN |

### 4.2 D33 新增、D27 未覆盖

1. 六维就绪度对照与「已验证 / 部分 / NOT_RUN」分界（§1）。
2. 退出清单的**风险分级**与**分级→步骤矩阵**（§2.0、§2.6）。
3. **派发死信重放的权限口径**：`run.dispatch` 只在 `serviceActions`（`policy.ts`），本地 operator 无此动作——D27 把「运行派发死信」与「知识捕获死信」并列，容易让人以为两者都能人工重放；本票澄清（O-02）。
4. 值班/升级模板与交接字段（§3）。

### 4.3 未发现需修订 runbook 的纯文档级缺陷

逐条核对了 `PLATFORM-OPERATIONS-RUNBOOK.md`（备份命令、审批/回滚/审计/指标路径、§9 边界）与 `PLATFORM-FAULT-RUNBOOK.md`（doctor 命令、运营面板、备份 CLI、§9 门控缺口）：命令与当前源码一致（`package.json` 的 `backup`/`doctor` 脚本、`backup-cli.ts` 参数、`http.ts` 路由、`reconcileUnknown`/`cancelRun` 签名）。端口示例（3097）与实际本机部署（3096）的差异属「以部署为准」的示例值，D27 §4 已声明；**本票不修订两份 runbook**，改由本节登记。

---

## 5. 本票实际执行的命令与结果（2026-11-26，本机）

| # | 命令（在仓库根或 `packages/platform-control`） | 实际输出 | 结果 |
|---:|---|---|---|
| 1 | `node --version` | `v24.9.0` | 满足 `.nvmrc` |
| 2 | `node node_modules/tsx/dist/cli.mjs --test tests/fault-injection-control-restart.test.ts tests/fault-injection-credential-expiry.test.ts tests/fault-injection-exit-evidence.test.ts tests/fault-injection-resource-conflict.test.ts tests/fault-injection-revocation.test.ts` | `tests 8 / pass 8 / fail 0 / duration_ms 2705.76` | **8/8 pass**（D21 用例重跑） |
| 3 | `node node_modules/tsx/dist/cli.mjs --test tests/backup.test.ts tests/ops-panel.test.ts tests/observability.test.ts` | `tests 10 / pass 10 / fail 0` | **10/10 pass**（备份 6 + 观测 3 + 运营面板 1） |
| 4 | `node scripts/drill-backup-restore.cjs --evidence <临时目录>` | `ok:true, steps:11, passed:11, failed:[], auditEvents:2, artifactFiles:2`，`storeDigest=3f2df63a…` | **exit 0**，与 D27 记录一致 |
| 5 | `node scripts/check-development-standard.mjs` | `边界基线（ratchet）：登记 23 条，命中 23 条，新增违规 0 条`；`DEVELOPMENT STANDARD CHECK PASSED` | **exit 0** |

> 第 2–4 项属只读/临时目录执行，未启动任何服务、未触碰真实库。演练证据写在系统临时目录（`%TEMP%\d33-drill-evidence`），**未落入仓库**，避免超出「只新增本文件」的改动范围。

---

## 6. NOT_RUN 清单（目标环境项，共 14 条）

| 编号 | 项 | 原因 / 归属 |
|---|---|---|
| **N-01** | 六项运维能力在目标环境（受控试点）的实际证据 | 目标环境未提供（D30 §4.1 门闩 G-01/G-03） |
| **N-02** | 告警投递、静默、值班通知 | 平台无告警组件（runbook §9） |
| **N-03** | 指标/日志持久化与集中采集、分布式追踪 | 指标仅进程内快照 |
| **N-04** | 运行时「暂停派发」开关 | 只能改配置重启或停进程（O-03） |
| **N-05** | 整机实停与优雅退出观测（真实部署进程/容器） | 本票不启动服务 |
| **N-06** | 真实 IdP/STS 撤权与 ≤60s 时限 | 企业身份 BLOCKED（D03/D09 门闩 G-02/G-05） |
| **N-07** | 真实 KMS 密钥轮换（生成/发布/双密钥/切换/退役） | 本机无 KMS |
| **N-08** | 真实 `control.sqlite` 与 artifacts 体量的备份/恢复/抽验 | 仅合成临时库 |
| **N-09** | 库损坏（`quick_check` 失败）下的真实恢复与入口切换 | 目标环境操作 |
| **N-10** | RTO / RPO / 数据留存 / 响应 SLA 数值 | 留空待批 |
| **N-11** | 目标环境死信重放的真实主体/目录，以及「拒绝也留审计」 | 服务层拒绝不写审计（D27 §4.4 残余） |
| **N-12** | 多操作者/多租户下的职责分离、值班交接实操 | 单操作者部署 |
| **N-13** | Windows 上 `taskkill /F` 是否绕过 SIGTERM 处理器的实测 | 属运行时语义推断（§1.1） |
| **N-14** | 多环境/灾备站点切换与区域撤离 | EX02 范围，未启动 |

---

## 7. 观察与风险（本票只登记，不修复）

| 编号 | 观察 | 影响 | 建议归属 |
|---|---|---|---|
| **O-01** | `.runtime/start-control.ps1` 以明文写入桥接 API key | 凭据卫生；投产前不得作为部署方式沿用 | 部署/安全（另立工单；本票只用不报值） |
| **O-02** | `run.dispatch` 仅存在于 `serviceActions`；operator 无法通过 HTTP 重放**派发**死信 | 运维手册若写成「运维可重放死信」会失真；实路径=修根因 + 新建 Run | P 泳道（策略/入口决策） |
| **O-03** | 无运行时暂停派发开关；`maxConcurrentRuns`/`scheduler.enabled` 均启动期读取 | 停派发必须重启，短暂停服并产生 UNKNOWN | P 泳道（运维面） |
| **O-04** | 服务层拒绝重放时只抛错、不写审计（D27 已记） | 拒绝尝试无痕；值班需手工留证（D5） | P/后续票 |
| **O-05** | 指标与运营面板需 `metrics.read`、审计导出需 `audit.read` | 企业模式若未授予运维角色，监控/留证不可用 | 部署/IdP 权限矩阵 |

---

## 8. 数据边界声明

- 只读：`docs/`（D33 定义、两份 runbook、D27、D30）、`packages/platform-control/src|tests/`、`packages/platform-identity|workbench` 的相关源码，以及 `.runtime/platform-live/deployment.json` 的端口与 `scheduler` 字段（用于核对启动口径）。
- 执行：仅临时目录内的合成备份/恢复演练与单元测试；**未启动控制面/WebUI、未连模型、未连真实库**。
- **未读**：任何真实临床正文、真实项目数据目录、真实知识库 sqlite、真实审计库导出内容。本文不含任何真实项目数据。
- 本票未提交、未推送、未切分支；仅新增本文件。

## 9. 边界（不得升级结论）

- 本文所有结论上限为 `ENGINEERING_VERIFIED`（本机合成）；不构成目标环境验收、部署验收、CI/分支保护或放行依据。
- 不主张 RTO/RPO、不主张高可用、不主张告警/集中日志已具备；§6 的 14 条 NOT_RUN 未解除前，应急退出清单只能作为**程序**使用，不能作为**已验证能力**对外承诺。
- 备份不覆盖 `knowledge.sqlite` 与原生 DSH 会话目录（FAULT-RUNBOOK §4）；恢复后这两处需按各自流程单独核对。
- 值班角色、联系人、时限均为占位；公司未登记前，L3/L4 不得在真实事件中援引本模板充当授权。

---

*DEV-D33 运维复核 · v0.1 · 2026-11-26 · 六项 = 2 合成已验证 / 3 部分验证 / 1 NOT_RUN；退出清单 5 阶段 25 步；NOT_RUN 14 条；D21 重跑 8/8、备份演练重跑 11/11、规范门禁 PASSED。不构成放行依据。*