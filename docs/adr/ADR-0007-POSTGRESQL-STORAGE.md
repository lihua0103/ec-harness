# ADR-0007：存储底座迁 PostgreSQL

日期：2026-12-08 · 状态：**已接受，未实施**（平台负责人 2026-12-08 定方向并授权架构师定细节，记录见架构核心设计 §6、§11.4）；修订 2026-11-21「按实测负载推进」的存储口径；依据：[ADR-0004](ADR-0004-KNOWLEDGE-LEARNING-DATA-PLANE.md)、[知识库架构](../ENTERPRISE-KNOWLEDGE-ARCHITECTURE.md)（演进表、Phase 2 表、P2 触发条件）、[持续学习平台开发设计](../DSH-AGENT-LEARNING-DEVELOPMENT.md)（部署选择）、[G0 决策登记册](../ARCH-G0-DECISION-REGISTER-20261204.md)（第 10 项）、[独立缺陷台账](../H-INDEPENDENT-AUDIT-20261205.md)（REG-13）、[架构核心设计](../DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md) §6、[详细需求说明书](../DSH-AGENT-PLATFORM-REQUIREMENTS-20261208.md) STG-01 至 STG-12、NFR-01、NFR-03、NFR-04、OPS-03。

## 1. 背景

全仓只用 Node 内置的 `node:sqlite`。控制面库 `user_version` 恒为 1，没有迁移阶梯；知识绑定有文件通道（[ADR-0008](ADR-0008-KNOWLEDGE-BINDING-SERVICE-MODE.md)）；开发环境里知识库与控制面库各有两份并存。知识架构 0.3 把 Phase 2 写成「按实测负载推进」，触发条件是单机 p95 检索超过 120 ms 或写并发出现排队。

平台负责人 2026-12-08 把方向定为迁移。理由不是容量（文档估算 3 万条约 60 MB 正文加 90 MB 索引，单机 SQLite 够用），而是形态：国际平台要多实例、故障切换、集中恢复，文件库做不到。迁移还顺带还清三笔债：控制面没有迁移阶梯、绑定通道分裂、`knowledge_revisions` 主键缺租户（REG-13）。

## 2. 决策

### D1 中心库迁 PostgreSQL：每区域一个集群，两个数据库

控制面与知识各用独立数据库，保留「拿错库」的防护（现行的 `application_id` 精确匹配，在 PostgreSQL 侧改为库级标识表）。跨库一致性继续靠 outbox 补偿，不引入分布式事务。工件、资产、会话保持文件或对象存储语义，库里只放元数据与摘要。上游自身的存储不在范围内（上游只读）。

### D2 单一写者由数据库角色强制

「一个可写单元一个写者」不变：控制面进程写控制库，知识服务是知识数据唯一写者。SQLite 下靠文件锁物理强制；PostgreSQL 下由数据库角色与授权强制——控制面的连接对知识库没有写权限，知识库的写权限只授给知识服务的连接角色。会话内工具面的进程内直连模式一并收口。插件不得直连中心库；插件本地库 `tasks.sqlite` 的状态迁入控制面或工件化。

### D3 租户与隔离

`org_id` 是分区与行级安全键。每个启用行级安全的表都要有跨租户读写被拒的自动化负测，绕过路径（直连、角色切换、函数调用）也要有用例；新增表没有对应负测时门禁失败。

### D4 不做长期双实现：M0 至 M5

| 阶段 | 内容 | 出口 |
|---|---|---|
| M0 还债（不换库） | 控制面补 schema 版本阶梯与迁移工具；存储行为合同测试集；开发环境双库收口；绑定统一到服务模式（ADR-0008） | 控制面有迁移阶梯；合同测试全绿 |
| M1 定形 | 版本与扩展选型；schema 设计（租户键、行级安全、REG-13）；连接治理；持久执行评估 | 选型测试报告；结论以修订补进本 ADR |
| M2 影子写 | PostgreSQL 实现与 SQLite 实现并存，SQLite 为真源。影子写按 SQLite 的提交顺序单线程回放，审计链事件不乱序 | 不可变数据对账零差异，连续 14 天 |
| M3 读切换 | 读走 PostgreSQL，写仍双写 | 查询延迟对照达标 |
| M4 写切换 | 先排空在途 Run 并暂停调度器，再停写、对账，PostgreSQL 成为唯一写者 | 在途 Run 全部到终态或已记 UNKNOWN；对账零差异 |
| M5 退役 | 删除 SQLite 路径与只读文件快照；知识侧 `VACUUM INTO` 备份退役 | 代码与手册同步 |

### D5 影子写的规则

随时间变化的状态表（outbox、认领、租约）等于两台状态机，必然漂移，排除在对账之外；排除清单以修订补进本 ADR。回放失败只标记待对账，不阻断真源。

### D6 回退

M4 之前随时可回到 SQLite 单写者。M4 之后有 30 天回退窗口：窗口内回退时先停写和对账，把 PostgreSQL 侧新增事实反向补回 SQLite 后再切，不用旧备份覆盖新事实。窗口关闭须同时满足「30 天内没有触发回退」与「恢复演练通过（含锚点重设基线）」；关闭后只能向前修复。

### D7 审计链与库外锚点

参与哈希的列保持原字节口径（`details` 原文、`created_at` 原文），不转 `jsonb` 或 `timestamptz`。并发追加显式串行化（链头行锁或咨询锁），并处理唯一索引冲突。事件序号与锚点编号承接高水位，保留「序号只增」的回放检测。锚点文件仍在库外受控位置，纳入备份清单；从时间点恢复之后按「经批准重设基线」流程对齐，否则下一次落锚点会因回放检测而失败关闭。

### D8 事务与连接

异步驱动加连接池后，一个事务必须钉在同一连接上（独占连接或上下文传递）。现有幂等多靠唯一约束，语义等价；「读—改—写靠写屏障串行」的点在 READ COMMITTED 下会并发，逐点改为 `SELECT … FOR UPDATE` 或 SERIALIZABLE。

### D9 全文检索选型不预设

候选三种：`pg_trgm`、pg_bigm、PGroonga（或 zhparser 分词加 `tsvector`），由 M1 选型测试决定。测试含两字词召回、排序一致性、延迟；查询侧的大小写与 NFKC 折叠口径和数据库编码、locale 一起冻结。已知的坑：`pg_trgm` 对中文一两个字的查询召回弱；现有排序「作用域 → bm25 → id」在 PostgreSQL 侧没有直接对应；`searchMode` 是对外枚举。延迟预算 p50 ≤ 30 ms、p95 ≤ 120 ms 不放宽。

### D10 向量索引首轮不引入

将来如有确定需求，向量索引只作可丢弃、可重建的召回投影（G0 第 8 项）；授权、版本、撤回仍在中心判定。本条修订知识架构 Phase 2 表里直接写 `pgvector` 的做法。

### D11 REG-13 随迁移处理

`knowledge_revisions` 的主键在 PostgreSQL schema 里并入租户键，迁移导入按新主键重排。迁移之前不在 SQLite 上单独做破坏性迁移：第二租户录入同一 `knowledgeId` 仍按现行失败关闭处理，多租户写入不开放。

### D12 迁移前的新功能只写两种引擎共有的语法

项目档案、场景、角色、决策策略、使用账新字段要在迁移前开发。它们的新增 SQL 限定在两个 store 内，只用两种引擎都支持的语法子集，避免写两遍。

### D13 持久执行引擎在 M1 评估

现有的持久状态机、outbox、租约已经覆盖大部分需要。引入持久执行引擎的前提是队形执行器需要跨进程重启续跑；M1 比较「现有状态机加续跑点」与引入引擎，结论以修订补进本 ADR。

## 3. 与现状的差异（实施清单）

| 改动 | 落点 | 需求 |
|---|---|---|
| 控制面 schema 版本阶梯与迁移工具 | `packages/platform-control/src/migration.ts`、`store.ts` | STG-01 |
| 存储行为合同测试集，与引擎无关 | 两个包的测试目录 | STG-02 |
| 两个 store 的 PostgreSQL 实现，同步 API 全部异步化 | `packages/platform-control/src/store.ts`（208 处 prepare）、`packages/platform-knowledge/src/store.ts`（180 处 prepare）及其调用方 | STG-03 |
| 影子写、对账、读切换、写切换、回退窗口 | 新增迁移脚本与演练；`scripts/` 下 7 个直接开库的脚本改连接方式 | STG-04、STG-05 |
| 中文检索选型与基线复测 | `packages/platform-knowledge`（FTS5 trigram 两处） | STG-06、NFR-01 |
| 备份恢复方案；锚点文件入备份清单 | `packages/platform-control/src/backup.ts`、`doctor.ts` | STG-07、OPS-03 |
| 修订主键补租户 | `packages/platform-knowledge`（schema） | STG-08 |
| 插件本地库处置 | `plugins/dm-listing/src/storage.ts` | STG-09 |
| 只读文件快照退役 | `packages/platform-knowledge/src/snapshot-readonly.ts` | KNW-12 |
| 行级安全负测 | 两个包的测试目录 | STG-12 |

## 4. 被否决的方案

- **继续用 SQLite，按负载触发再迁**：把多实例、故障切换、集中恢复这些形态要求，推迟到一个按性能写的触发条件之后；国际平台等不到。
- **控制面与知识合并为一个库**：丢掉「拿错库」的防护，也得不到统一事务（跨库一致性本来就靠 outbox）。
- **长期双实现**：两套存储代码长期并存，回归面翻倍。
- **预设 `pg_trgm`**：中文两字词召回弱，未测先定。
- **先在 SQLite 上做 REG-13 的破坏性迁移**：迁移之后还要再做一次。

## 5. 后果

- 改造面大：同步转异步是最大的一块，两个 store 的全部调用链要改，装配入口与调度器循环也要异步化。
- 三项前置条件：具备 PostgreSQL 运维与备份能力的人或服务；新的 RPO/RTO 获批；数据库编码、locale 与排序规则固定。
- 上游只读，其自身存储不在本次范围。
- 延迟预算 p50 ≤ 30 ms、p95 ≤ 120 ms 不放宽；检索基线不达标不切换。

## 6. 验收事实

| 必须成立 |
|---|
| 两套实现全过同一合同测试集 |
| 并发追加审计事件无冲突失败；迁移后审计链逐条校验通过；事件序号高水位承接 |
| 不可变数据的对账零差异连续 14 天；可变状态表的排除清单已补进本 ADR |
| 写切换时在途 Run 全部到终态或已记 UNKNOWN；切换、回退、窗口关闭各有可判定的演练记录 |
| 写切换后有新写入时，不存在用旧备份覆盖的路径 |
| 时间点恢复演练通过（含锚点重设基线）；锚点文件在备份清单里 |
| 选型报告含三个候选的两字词召回对照与排序一致性；延迟达 NFR-01 |
| 行级安全的越权负测全部通过 |
| 跨租户主键冲突用例被拒 |

## 7. STG-11 持久执行评估结论（修订）

日期：2026-12-11 · 状态：**已裁定，未实施**；对应需求 STG-11；为 §2 D13「持久执行引擎在 M1 评估」的评估结论。

### 7.1 评估对象与现状

STG-11 要求比较「现有状态机加续跑点」与引入持久执行引擎，并把结论以修订补进本 ADR。现状证据（只列与跨进程重启续跑直接相关的部分）：

- 重启入口：`packages/platform-control/src/recovery/startup-fence.ts:2` 规定「需要时装一次栅栏，并把被超代的在途 Run 记成 UNKNOWN（原因 RECOVERY_EPOCH_SUPERSEDED）」；入口 `:134 ensureStartupFence`，由 `bootstrap.ts:301` 调用，随后 `:323` 执行 `service.reconcileOrphans(...)`。
- 状态留存：`packages/platform-control/src/task-state/task-state-schema.ts:10` 的 `task_state_events` 逐条留事件，`:21` 的 `task_state_latest` 只保最大 revision；可判定当前状态与终态，但没有「从哪一步接着跑」的续跑点。
- 队形认领：`packages/platform-control/src/formation-store.ts:268 formationStepClaim`、`:275 INSERT OR IGNORE INTO formation_step_claims`、`:287 formationStepRelease`；认领**没有租约与过期字段**，`:3` 注明「RUNNING 与 UNKNOWN 都算占用」。
- 解除路径：`packages/platform-control/src/formation-executor.ts:378`「UNKNOWN 步骤按证据解除」；队形在途口径见 `orchestration/plan-evaluation.ts:22` `OPEN_STEP_STATES = ['PENDING','RUNNING','UNKNOWN']`。
- 调度器：`bootstrap.ts:273` 停止调度器；`scheduler.ts:52 start()` 与 `:60 stop()` 不等待在途任务。

### 7.2 裁定

选择「不自动续跑」：进程重启后由 startup fence 把被超代的在途 Run 记为 UNKNOWN（RECOVERY_EPOCH_SUPERSEDED），队形步骤按 UNKNOWN 证据解除占用，再由操作者手动 reconcile。跨进程重启不自动恢复执行，也不引入持久执行引擎。

### 7.3 理由

`formation_step_claims` 没有租约与过期字段，重启侧无法区分「真死进程」与「慢执行」：按认领记录自动续跑，会把仍在执行的任务再跑一遍，重复外部副作用。先标 UNKNOWN、由操作者按证据 reconcile，代价是人工介入，但不会重复副作用。

### 7.4 后续条件

若将来要改为自动续跑，须先给 claims 加 `lease_expires_at`（或等价租约字段），使重启侧能凭租约过期判定可接管；在此之前维持 7.2 的裁定。

### 7.5 验收对应

STG-11 验收允许「队形在控制面重启后能续跑，或如实标 UNKNOWN（现有状态机、outbox、租约已有）」。本节取后一支：重启后 `reconcileOrphans` 把在途 Run 记 UNKNOWN，队形 UNKNOWN 步骤按证据解除，即为验收事实；§2 D13 的评估由本节收口。

## 8. STG-04 影子回放与 14 天零差异观察窗（修订）

日期：2026-12-11 · 状态：**已裁定不适用**；对应需求 STG-04；为 §2 D4 的 M2 影子写、M3 读切换、M4 写切换与 D5 影子写规则、§6「不可变数据的对账零差异连续 14 天」一行的收口结论。

### 8.1 需求原意

STG-04 的原设计是：源事务写 outbox，影子 PG 按 SQLite 提交序列回放；不可变事实逐行核对，可变状态表列入排除清单，排除清单纳入本 ADR 修订（需求原文见 `docs/clinical-doc/02-详细需求说明书.md:296`）。

### 8.2 裁定

用户 2026-12-11 裁定（不翻案）：SQLite 直接退役到 M5，不走 ADR-0007 的 M2 影子写、M3 读切换、M4 写切换，**无 14 天零差异观察窗**，PostgreSQL 成为唯一存储。因此影子 PG 回放与双写对账在本项目**不适用**；§6 中「不可变数据的对账零差异连续 14 天」一行由本节替代。

### 8.3 替代证据

观察窗取消后，迁移正确性由以下已登记事实承接：

- 一次性迁移：SQLite 冻结后整库导入 PostgreSQL，导完立刻逐行对账（`scripts/pg-migrate/reconcile.mjs:5` 自述「一次性迁移不再有『连续 14 天零差异观察窗』……不再有双写漂移」）。
- `pg_dump` 双摘要：已实现（`scripts/pg-dump-backup.mjs`）。备份 `node scripts/pg-dump-backup.mjs --db <库名> --out <目录>` 生成 `<库名>.pgdump`、`*.sha256`（归档文件摘要）、`*.content.sha256`（dump 解压 SQL 逻辑内容摘要，去掉 pg_dump 18 每次随机生成的 `\restrict`/`\unrestrict` 行，因此同一库两次 dump 的内容摘要相等，迁移前后各取一次即可比对）与 `manifest.json`；两份摘要同时写入 sidecar 与 manifest，`node scripts/pg-dump-backup.mjs --verify <目录>` 重算并交叉比对两份副本，不一致 exit 1。实测 `dsh_control`：file sha256 `d33af298bfb7a61ed55b8639248241a8f8a04e413d45ce4f131a1083e89ae1a4`、content sha256 `20140f272c4439cbb7a743b15c80011032fcad0aa067f00ce3a975d13cd17f1d`，verify exit 0，证据 `evidence/ops/pg-backup-20261212/manifest.json`；自测 `scripts/pg-dump-backup.test.mjs` 覆盖备份→校验→篡改 1 字节拒绝（exit 1）。
- 恢复演练：20 步合成库备份→校验→篡改拒绝→恢复→恢复守卫→审计锚点重设基线演练，三次实跑 steps=20／passed=20（`docs/ACCEPTANCE-TEST-PLAN-20261210/EXECUTION-RESULT-20261210.md:409`；`docs/ACCEPTANCE-TEST-PLAN-20261210/TEST-REPORT-20261211.md:365`；证据 `evidence/acceptance-20261210/TC-NFR-19-anchor/run1/summary.json`）。该演练基于 SQLite 合成库，非 `pg_dump`／PostgreSQL。
- 存储合同测试：控制面 PostgreSQL 适配器用例 26/26 通过（`storage-contract control-pg: PASS=26 GAP=0 NOT_RUN=0 FAIL=0`，exit 0；2026-12-12T02:40:05.952Z，gitHead `1623aa4c`，upstreamHead `da0d9842`，证据 `evidence/wp-01/logs/ctl-contract-verify-20261212.json`）；知识包 PostgreSQL 适配器用例 19/19 通过（`storage-contract knowledge-pg: PASS=19 GAP=0 NOT_RUN=0 FAIL=0`，exit 0；2026-12-12T02:43:39.955Z，gitHead `1623aa4c`，upstreamHead `da0d9842`，证据 `evidence/wp-01/logs/knw-contract-verify-20261212-r8.json`）。原先记的控制面 NOT_RUN（`evidence/wp-01/logs/eng-08-upgrade-alpha4.log:2719` 记 `storage-contract control-pg: PASS=0 GAP=0 NOT_RUN=25 FAIL=0`）由本轮实测替代。

### 8.4 排除清单状态

排除清单作废。理由：没有影子观察窗，就没有需要排除在对账之外的可变状态表对象，D5「随时间变化的状态表排除在对账之外」的前提不再成立。`scripts/pg-migrate/exclusions.json:2` 已同步自述「原先的『可变表排除清单』作废」，该文件此后只记录迁移顺序依赖，不再承担排除清单职责。
