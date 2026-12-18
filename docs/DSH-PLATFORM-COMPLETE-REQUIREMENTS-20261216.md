# DSH 临床智能体平台 系统完整需求文档（含 2026-12-15 架构重构需求）

- 版本：1.0 · 日期：2026-12-16 · 状态：审计稿
- 基线：分支 `dev`，HEAD `46713f0`，基线上全部改动未提交（未提交事项本身登记为 ENG-01，见 §4、§5）。
- 与前版的关系：前版《DSH Agent 平台需求文档》`docs/DSH-AGENT-PLATFORM-REQUIREMENTS-20261208.md`（532 行、185 条需求，前缀 PLT/AUT/ROL/SCN/ORC/QCP/IDN/PRJ/REL/RUN/ISO/DLV/KNW/TRN/WB/MDL/OPS/I18/STG/ENG/FAL/NFR）全部沿用、编号不重编，逐条沿用表见 §3；本轮改动过的既有需求见 §4。
- 与代码审计的关系：`docs/REQUIREMENT-CODE-AUDIT-20261215.md`（208 条：194 已实现、13 部分实现、1 未找到 ENG-02）。
- 新增需求：本轮（2026-12-15 架构重构）新增 9 域共 57 条，见 §2。
- 配套文档：`docs/DSH-PLATFORM-NEW-ARCHITECTURE-20261216.md`（系统新架构文档）。§2「基线对应」列中的 W1–W6 指该文档对应章节的结论句，本文只引用其章节号与句意。
- 设计出处：本架构设计出处仅引用以下四个会话，不引用其他来源：sess_2d06f829-27a7-4d6a-93d1-3bcc2356426e、sess_447f43d6-3b0a-4f29-ab23-4f5e07ead4a4、sess_00f2d472-5c50-487e-afef-02af77e37e61、sess_1e6e1ba9-a0a7-4178-a2e7-e7610b5d255d。
- 阅读顺序：先读 §0 了解引用与状态口径，再按 §1 的编号规则查 §2 各域表；查前版条目走 §3（沿用表）与 §4（本轮改动登记）；未满足与阻塞事项统一在 §5 跟踪。

## §0 怎么审计这份文档

### 0.1 引用格式

- 实现锚点：反引号内 `相对仓库根路径:行号`（正斜杠），其后可紧跟「摘录」（不超过 60 字，且逐字出现在该行）。锚点行号来自 `grep -n` 定位；定位不到的写「未核实」，不硬写。
- 证据文件：反引号内 `evidence/arch-refactor-20261216/` 下相对路径（如 `evidence/arch-refactor-20261216/test-runs/SUMMARY.txt`）；脚本类证据日志在 `test-runs/` 子目录，真实运行证据在 `reports/` 子目录。
- 设计出处：以会话 ID 引用，仅限文首列出的四个会话。
- 状态标签：方括号内只能是 §0.2 六个标签之一；补充说明放在方括号外（如【已验收】（3000→30000 规模验收未做））。
- 锚点示例：`scripts/lib/pg-host-lease.cjs:186`（acquireHostLease）是合法锚点；不带行号的裸路径不作为实现锚点，只作「未核实」或「无」的替代说明。

### 0.2 六个状态标签

| 标签 | 含义 |
|---|---|
| 【已验收】 | 实现在场，且有真实运行/测试证据，验收标准逐条核对通过 |
| 【已实现待验】 | 实现锚点在，但验收证据未跑或未核对 |
| 【未做】 | 无实现或无验收证据，事项进入 §5 |
| 【阻塞】 | 依赖外部条件（如真实脱敏数据）暂不可推进，事项进入 §5 |
| 【沿用未复核】 | 前版条目沿用，本轮未重新取证复核 |
| 【未复核】 | 存在证据但本轮未核对 |

### 0.3 复核命令与证据包

- 逐条引用核验：在仓库根执行 `node scripts/audit-doc-citations.mjs docs/DSH-PLATFORM-COMPLETE-REQUIREMENTS-20261216.md`，期望退出码 0。
- 证据包索引：`evidence/arch-refactor-20261216/MANIFEST.md`。

### 0.4 取证状态说明（2026-12-16）

- 截至本文修订（2026-12-16），`evidence/arch-refactor-20261216/` 下已存在 `MANIFEST.md`、`logs/`、`reports/` 与 `test-runs/`；`reports/` 内含 run-live-w6 系列（final、exit、reason 等）与 knowledge-loop-w5 系列（含 w5m）JSON 真实运行报告。
- `test-runs/` 已落盘归集：本文引用的 `evidence/arch-refactor-20261216/test-runs/` 下证据日志均已存在（索引见 SUMMARY.txt）；其中 real-run-live 最终轮（run=538363d589f9，6 项场景全过）已跑完，结果已计入本文（见 §2.8 ACC-10）。

## §1 需求体系总览与编号规则

编号规则：前版 185 条 ID 全部沿用、不重编（逐条见 §3）；本轮新增需求使用新前缀，域内从 01 递增。一条既有需求被本轮落实或改动时，不改其原 ID 语义，在 §4 登记并指向对应的新增编号。本轮新增前缀与领域如下：

| 前缀 | 领域 | 条数 | 来源 |
|---|---|---|---|
| OWN | 运行所有权 | 8 | 本轮新增 |
| TAD | 测试准入 | 6 | 本轮新增 |
| CMD | 持久任务协议 | 11 | 本轮新增 |
| WDR | 发布撤回 | 5 | 本轮新增 |
| RCL | 用户召回 | 6 | 本轮新增 |
| FBR | 知识反馈撤销 | 1 | 本轮新增 |
| LOP | 四插件闭环 | 6 | 本轮新增 |
| ACC | 真实验收 | 10 | 本轮新增 |
| OBS | 可观测与运行配置 | 4 | 本轮新增 |
| 合计 | —— | 57 | 本轮新增 |
| PLT/AUT/ROL/SCN/ORC/QCP/IDN/PRJ/REL/RUN/ISO/DLV/KNW/TRN/WB/MDL/OPS/I18/STG/ENG/FAL/NFR | 前版全部 22 个前缀 | 185 | 前版沿用（20261208 版），逐条见 §3 |

新增前缀与配套新架构文档章节的对应：OWN 对应 W1（运行所有权）、TAD 与 OWN-06 类预算条目对应 W2（测试准入）、CMD 对应 W3（持久任务协议）、WDR/RCL/FBR 对应 W4（发布撤回与召回）、LOP 对应 W5（四插件闭环）、ACC 与 OBS 对应 W6（真实验收与可观测）。§2「基线对应」列中的「Wn 第 x 句」指该章节结论句的序位，「本轮增量」「本轮发现」指前版与新架构章节均未覆盖、由本轮设计补入的条目。

编号语义：新增条目只描述本轮架构重构引入或重做的事实；前版条目的原始语义仍以 20261208 版文本为准，本文不为沿用条目改写验收口径。状态口径：§2 的状态只对新增条目的当前实现与证据负责；前版条目的整体状态见 §4 与 §3。

## §2 新增与变更需求（2026-12-15 架构重构，共 57 条）

每域一张表，列含义：编号（前缀+序号）、需求陈述、验收标准（可机械核对）、实现锚点（`路径:行号`，未定位到的写「未核实」或「无」）、证据（`evidence/arch-refactor-20261216/` 下路径）、基线对应（W1–W6 指配套新架构文档 `docs/DSH-PLATFORM-NEW-ARCHITECTURE-20261216.md` 的对应结论句）、状态（§0.2 六标签之一）。

各域设计原则（句意取自对应行的基线结论句，不引入新口径）：
- OWN：锁被占即拒绝、身份不明即保留现场、停止确认后才回收、预算超限即中止、异常由独立监督接管。
- TAD：连接层围栏是唯一入口；派生库从本轮模板克隆且命名稳定；普通测试零逐例建库；知识包测试统一准入。
- CMD：意图防重、异摘要冲突拒绝、效果不明回 UNKNOWN、按实体串行、业务与 outbox 同事务、围栏 ACK 到副作用目标、租户事务注入、重启不重放。
- WDR：撤回水位按租户三元组精确持久存储，对账只补记不删除，与交付互锁。
- RCL：请求持久幂等、影响面按授权过滤、队列可靠消费、只产出审计与待办、不改历史事实。
- FBR：反馈阈值自动撤销是独立通道，不与 WDR/RCL 混用。
- LOP：真实脱敏项目九步一键编排，四插件全覆盖。
- ACC：真实运行场景逐条留证；规模、UI 真测与全量门禁单列。
- OBS：失败可查、上限可配、重派可追溯、豁免留痕。

### 2.1 运行所有权（OWN，8 条）

隔离 PG 的全机唯一所有者：从实例创建前到回收后全过程有主，锁、身份、预算三层保险丝，异常由独立监督接管。

| 编号 | 需求陈述 | 验收标准（可机械核对） | 实现锚点 | 证据 | 基线对应 | 状态 |
|---|---|---|---|---|---|---|
| OWN-01 | 全机至多一个隔离 PG 运行所有者，覆盖创建前至回收后，跨工作区、跨入口全机互斥 | 锁被占时新一轮立即拒绝且不启动任何进程 | `scripts/lib/pg-host-lease.cjs:186`（acquireHostLease）、`scripts/lib/pg-host-lease.cjs:216`（LOCK_FILE_NAME）、`scripts/lib/isolated-pg.cjs:409` | `evidence/arch-refactor-20261216/test-runs/scripts-unit.log` | W1「跨workspace/入口全机互斥」 | 【已验收】 |
| OWN-02 | 回收前核验 runId、规范 D 盘路径、父子进程创建身份与实例，不得仅凭 PID 死亡或端口无监听判定可回收 | 身份不明时保留锁与现场并失败 | `scripts/lib/pg-instance-identity.cjs:189`（assertPgIdentity）、`scripts/lib/pg-instance-identity.cjs:218`（assertPgExited）、`scripts/lib/isolated-pg.cjs:16` | `evidence/arch-refactor-20261216/test-runs/scripts-unit.log` | W1 第 3 句 | 【已验收】 |
| OWN-03 | 确认本轮停止后才回收，禁止扫描删除历史目录 | 回收只在停止确认后发生；启动路径不扫描历史目录 | `scripts/lib/isolated-pg.cjs:293`（启动路径不自动扫描）、`scripts/lib/isolated-pg.cjs:487`（cleanup outcome） | `evidence/arch-refactor-20261216/reports/` 下各 JSON | W1 第 4 句 | 【已验收】 |
| OWN-04 | 陈旧锁仅在五条件同时满足时回收，不引入 PID 探测，只删锁文件 | 五条件各缺一条仍拒绝；全满足时回收并重入 | `scripts/lib/pg-host-lease.cjs:163`（tryReclaimStaleLock） | `evidence/arch-refactor-20261216/test-runs/scripts-unit.log` | 本轮增量 | 【已实现待验】 |
| OWN-05 | 子命令时长有界且可配：默认 30 分钟，上限 4 小时 | 非法或超限配置回默认并告警 | `scripts/lib/pg-owned-command.cjs:23`（resolveCommandTimeoutMs）、`scripts/lib/pg-owned-command.cjs:16`（默认 30 分钟）、`scripts/lib/pg-owned-command.cjs:19`（上限 4 小时） | `evidence/arch-refactor-20261216/test-runs/scripts-unit.log` | 本轮增量 | 【已实现待验】 |
| OWN-06 | 资源预算保险丝：整卷空闲下限、增长上限、非系统库数上限，超限中止整树 | 低于下限或超限即中止整树 | `scripts/lib/pg-run-budget.cjs:88`（withPgRunBudget）、`scripts/lib/isolated-pg.cjs:19`（DISK_FREE_REQUIRED_BYTES） | `evidence/arch-refactor-20261216/test-runs/scripts-unit.log` | W2 第 4 句 | 【已验收】 |
| OWN-07 | 运行所有者异常时由独立监督接管回收 | 存在独立于所有者进程的监护与接管路径 | 无（实现检索零命中） | 无 | W1「异常接管独立监督」 | 【未做】 |
| OWN-08 | 主机锁防替换与降级收紧：锁文件以硬链接锚多钉一名（同体比对防替换），回收走原子改名认领，锁死可修复，降级路径收紧 | scripts/pg-host-lease.test.cjs 全部用例通过（scripts-unit.log 计 67 过 0 败） | `scripts/lib/pg-host-lease.cjs:332`（硬链接锚）、`scripts/lib/pg-host-lease.cjs:235`（原子改名认领） | `evidence/arch-refactor-20261216/test-runs/scripts-unit.log` | 本轮增量 | 【已验收】 |

### 2.2 测试准入（TAD，6 条）

所有 PG 连接必须过连接层围栏进本轮目标；派生库命名稳定、普通测试零逐例建库；知识包测试统一准入；生产代码不反向依赖测试目录。

| 编号 | 需求陈述 | 验收标准（可机械核对） | 实现锚点 | 证据 | 基线对应 | 状态 |
|---|---|---|---|---|---|---|
| TAD-01 | 所有 PG 连接（直跑与子进程）必须经连接层围栏校验本轮目标 | 非本轮 host/port 或库名不在本轮族即拒绝 | `packages/platform-control/src/pg/pg-connection.ts:115`、`packages/platform-control/src/pg/isolated-test-target.ts:114`（assertUrlTargetsRound）、`packages/platform-control/src/pg/isolated-test-target.ts:160` | `evidence/arch-refactor-20261216/test-runs/control-admission.log` | W2 第 1 句 | 【已验收】 |
| TAD-02 | 隔离运行内基址取本轮规范；派生库不在场时从本轮模板克隆一次，在场则直连 | 重启后同一派生库数据仍在 | `packages/platform-control/src/store.ts:997`（ensureControlDatabase）、`packages/platform-control/src/store.ts:973`（cloneControlDatabase） | `evidence/arch-refactor-20261216/test-runs/control-admission.log`、`evidence/arch-refactor-20261216/reports/run-live-w6-final.json` | W2 第 1-2 句 | 【已验收】 |
| TAD-03 | 派生库命名稳定：同一路径始终同名库，Windows 下大小写归一 | 大小写不同的同路径派生同名库；非 win32 不变 | `packages/platform-control/src/pg/control-store-target.ts:35`（normalizeStorePath） | `evidence/arch-refactor-20261216/test-runs/control-admission.log` | 本轮增量 | 【已实现待验】 |
| TAD-04 | 普通测试零逐例建库，库与 schema 上限不随用例数增长 | 单次调用建库计数为 0、每次调用 1 个隔离实例 | `packages/platform-control/src/store.ts:839`（模板库克隆供给） | `evidence/arch-refactor-20261216/test-runs/control-recovery-budget.log` | W2 第 3 句 | 【已验收】（3000→30000 规模验收未做） |
| TAD-05 | 知识包 PG 测试统一准入，不直删库、不共享回退 | 相关测试经统一包装器通过 | `packages/platform-knowledge/tests/writer-lease.test.ts:16` 等 5 个、`packages/platform-knowledge/tests/stg-12-rls-negative.test.ts:1` | `evidence/arch-refactor-20261216/test-runs/knowledge-pg.log` | W2 第 2 句 | 【已验收】 |
| TAD-06 | 生产代码不反向依赖测试目录 | src 下无对 tests/ 的 import | `packages/platform-control/src/pg/isolated-test-target.ts:23`（import tests/isolated-pg-config） | 无 | 本轮发现 | 【未做】 |

### 2.3 持久任务协议（CMD，11 条）

run_command_outbox 上的租户意图层：入队防重与冲突拒绝、按实体串行、业务与 outbox 同事务、围栏 ACK 到副作用目标、租户事务注入、重启不重放。

| 编号 | 需求陈述 | 验收标准（可机械核对） | 实现锚点 | 证据 | 基线对应 | 状态 |
|---|---|---|---|---|---|---|
| CMD-01 | 命令入队以 (orgId,region)+实体+action+业务版本+意图 ID 防重：同键同摘要不重复入队 | 返回 DUPLICATE 且行数不变 | `packages/platform-control/src/pg/store/command-queue.ts:82` | `evidence/arch-refactor-20261216/test-runs/control-command-protocol.log` | W3 第 1 句 | 【已验收】 |
| CMD-02 | 同键异摘要拒绝且零写入 | 抛 RUN_COMMAND_INTENT_CONFLICT，行数不变、原摘要不覆盖 | `packages/platform-control/src/pg/store/command-queue.ts:95` | `evidence/arch-refactor-20261216/test-runs/control-command-protocol.log` | W3「规范摘要异体冲突」 | 【已验收】 |
| CMD-03 | 原行效果不明时同摘要重发返回 UNKNOWN，不入队不覆盖 | 返回 UNKNOWN 且 reason 为 EFFECT_UNKNOWN | `packages/platform-control/src/pg/store/command-queue.ts:98` | `evidence/arch-refactor-20261216/test-runs/control-command-protocol.log` | W3「不能确认进入UNKNOWN对账」 | 【已验收】 |
| CMD-04 | 按实体串行：同 org 同实体存在更早未完成行时，后续不出队、不可认领 | 认领返回空且零写入、不抛错 | `packages/platform-control/src/pg/store/command-queue.ts:110`（earlier 未完成行守卫） | `evidence/arch-refactor-20261216/test-runs/control-command-protocol.log` | W3「按实体串行」 | 【已验收】 |
| CMD-05 | 业务写入与 outbox 同事务；handler 完成且代次与租户 scope 匹配才 ACK，围栏失败不 ACK | 旧代次 ACK 无效；FENCED 不折算 DONE | `packages/platform-control/src/run-command/run-command-processor.ts:116`、`packages/platform-control/src/pg/store/command-effect.ts:53` | `evidence/arch-refactor-20261216/test-runs/control-command-protocol.log` | W3「业务与outbox同事务」 | 【已验收】 |
| CMD-06 | 围栏到达副作用目标：知识绑定本地写回与台账同事务，断连重开后效果保存且不重投 | 过期认领按结果结算；重开后不重复执行 | `packages/platform-control/src/service.ts:5220`（applyKnowledgeBindingFenced） | `evidence/arch-refactor-20261216/test-runs/control-command-protocol.log` | W3「续租和epoch须到副作用目标」 | 【已验收】 |
| CMD-07 | 租户事务注入：每事务设置租户上下文，消息租户复核，空白租户在工厂即拒绝 | 五端口均经租户事务；空白租户抛 RUN_COMMAND_TENANT_REQUIRED | `packages/platform-control/src/run-command/run-command-ports.ts:21`（RUN_COMMAND_TENANT_REQUIRED）、`packages/platform-control/src/run-command/run-command-ports.ts:30`（runInTenantTransaction） | `evidence/arch-refactor-20261216/test-runs/control-admission.log` | W3「租户事务注入」 | 【已验收】 |
| CMD-08 | 生产调度按授权来源逐租户处理，单租户失败不阻断并留审计 | 调度主体无 org 时仍逐租户处理 | `packages/platform-control/src/service.ts:5324`（processRunCommands）、`packages/platform-control/src/service.ts:5272`（runCommandTenantIds） | `evidence/arch-refactor-20261216/test-runs/control-admission.log` | W3 第 1 句 | 【已验收】 |
| CMD-09 | 命令表纳入租户行级安全，并具备受限角色跨租户负测 | 受限角色跨租户读写被拒 | `packages/platform-control/pg/rls-policies.sql:92`、`packages/platform-control/pg/rls-policies.sql:106`、`packages/platform-control/pg/control-schema.sql:1640` | 无 | W3「RLS真实目录及跨租户负测」 | 【未做】（DDL 已登记，负测未做） |
| CMD-10 | 控制面重启后未完成命令不重复产生副作用 | 重启后状态保持、无重复副作用 | `packages/platform-control/src/pg/store/command-effect.ts:44`（重投幂等）、`packages/platform-control/src/service.ts:5324` | `evidence/arch-refactor-20261216/reports/run-live-w6-final.json` | W3「已成功未ACK不能盲重放」 | 【已验收】 |
| CMD-11 | 遗留共享合同路径的回收、死信、列表带租户条件 | 三函数 WHERE 含租户条件 | `packages/platform-control/src/command-outbox-store.ts:279`、`packages/platform-control/src/command-outbox-store.ts:291`、`packages/platform-control/src/command-outbox-store.ts:299` | 无 | 本轮发现 | 【未做】 |

### 2.4 发布撤回（WDR，5 条）

撤回水位按租户三元组精确持久存储，对账候选持久化、跨租户不串，撤回与交付互锁，对账只补记不删除。

| 编号 | 需求陈述 | 验收标准（可机械核对） | 实现锚点 | 证据 | 基线对应 | 状态 |
|---|---|---|---|---|---|---|
| WDR-01 | 撤回水位按 (orgId,region,releaseId) 精确持久存储 | 存量行归 legacy；阶梯三遍重放幂等 | `packages/platform-control/pg/control-schema.sql:1354`（release_withdrawals）、`packages/platform-control/pg/schema-ladder.sql:1385`（三元组主键）、`packages/platform-control/src/pg/store/misc-crud.ts:302` | `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log` | W4「orgId+region+releaseId精确读取」 | 【已验收】 |
| WDR-02 | 对账候选持久化，重启后仍能补记 | 重启后新实例同库仍补记 | `packages/platform-control/src/service.ts:2953`（reconcileReleaseWithdrawals）、`packages/platform-control/src/service.ts:2913`（recordReleaseWithdrawalWatermark） | `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log` | W4「禁止靠Map」 | 【已验收】 |
| WDR-03 | 跨租户不串：同 releaseId 不同 org 互不影响 | 跨 org 用例通过 | `packages/platform-control/src/service.ts:2953`、`packages/platform-control/src/pg/store/misc-crud.ts:316`（按 org_id+region+release_id 查询） | `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log` | W4 第 2 句 | 【已验收】 |
| WDR-04 | 撤回与交付互锁：交付最终事务内锁定水位行；先撤回则阻断交付，后撤回不回滚历史交付 | 先撤回阻断、后撤回不回滚两用例通过 | `packages/platform-control/src/delivery.ts:106`（deliver）、`packages/platform-control/src/delivery.ts:99`（FOR UPDATE 锁水位行） | `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log` | W4「处理与交付的竞争」 | 【已验收】 |
| WDR-05 | 对账只补记不删除，权威未撤的本地水位保留 | 对账路径无 DELETE | `packages/platform-control/src/pg/store/misc-crud.ts:302`（upsert 补记） | `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log` | 本轮增量 | 【已验收】 |

### 2.5 用户召回（RCL，6 条）

召回请求持久化幂等、影响面按授权过滤、队列可靠消费，消费只产出审计与发现不改历史事实，授权沿用既有权限。

| 编号 | 需求陈述 | 验收标准（可机械核对） | 实现锚点 | 证据 | 基线对应 | 状态 |
|---|---|---|---|---|---|---|
| RCL-01 | 召回请求持久化且幂等：同键同影响不重复、异影响整体回滚 | DUPLICATE 与 CONFLICT 两用例通过 | `packages/platform-control/pg/control-schema.sql:359`（recall_requests）、`packages/platform-control/src/service.ts:4425`（recallRequest）、`packages/platform-control/src/pg/store/recall-requests.ts:72`（recallRequestInsert） | `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log` | W4「独立授权召回」 | 【已验收】 |
| RCL-02 | 召回影响面按授权范围过滤：越权包跳过并计数，不暴露包标识 | 越权包跳过且 excluded=1 | `packages/platform-control/src/service.ts:4392`（packageVisibleTo）、`packages/platform-control/src/wiring/recall-wiring.ts:61`（excluded 计数） | `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log` | W4「独立授权」 | 【已验收】 |
| RCL-03 | 召回队列可靠消费：原子认领、代次防双消费、失败重试、超限死信 | 服务身份消费可完成；超限落 DEAD | `packages/platform-control/src/service.ts:4475`（publishRecallRequests）、`packages/platform-control/src/scheduler.ts:221` | `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log` | W4「召回内存队列须可靠消费」 | 【已验收】 |
| RCL-04 | 召回消费只产出审计、影响清单发现与待办，不改历史 Run 与交付、不做临床处置 | 消费路径无对历史表的写 | `packages/platform-control/src/service.ts:4475`、`packages/platform-control/src/scheduler.ts:221` | `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log` | W4「历史Run和既有交付事实不可改」 | 【已验收】 |
| RCL-05 | 召回授权沿用既有权限，不新增权限 | 仍为 delivery.read 与 work.delivery | `packages/platform-control/src/service.ts:4408`（recallImpactQuery）、`packages/platform-control/src/service.ts:4409`（delivery.read） | `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log` | 本轮增量 | 【已验收】 |
| RCL-06 | 召回请求表纳入租户行级安全，消费拍先取到期租户清单再逐租户进租户事务，受限角色不绕 RLS 即可见可消费本租户行 | 静态对账 2 例过、受限角色跨租户负测 1 例过 | `packages/platform-control/pg/rls-policies.sql:95`（recall_requests 入租户数组）、`packages/platform-control/src/service.ts:4489`（runInTenantTransaction） | `evidence/arch-refactor-20261216/test-runs/control-recall-rls.log`、`evidence/arch-refactor-20261216/test-runs/control-rls-coverage.log` | 本轮增量 | 【已验收】 |

### 2.6 知识反馈撤销（FBR，1 条）

知识反馈账本的阈值自动撤销沿用既有实现（opt-in 策略），本轮只登记、未复核其证据。

| 编号 | 需求陈述 | 验收标准（可机械核对） | 实现锚点 | 证据 | 基线对应 | 状态 |
|---|---|---|---|---|---|---|
| FBR-01 | 知识反馈达到阈值自动撤销，与发布撤回、用户召回相互独立 | 既有反馈账本与自动撤销开关生效 | `packages/platform-knowledge/src/feedback-ledger.ts:65`（阈值自动撤回）、`packages/platform-knowledge/src/feedback-ledger.ts:12`（自动召回阈值回调） | 无 | W4 第 1 句 | 【沿用未复核】 |

### 2.7 四插件闭环（LOP，6 条）

真实脱敏项目端到端九步编排（环境、选应用、暂存、R1、差异、沉淀、激活、R2、检索引用），四插件（dm-dvp、dm-listing、dm-participants、dm-viz）全覆盖。

| 编号 | 需求陈述 | 验收标准（可机械核对） | 实现锚点 | 证据 | 基线对应 | 状态 |
|---|---|---|---|---|---|---|
| LOP-01 | 真实脱敏项目端到端编排：环境、选应用、暂存、R1、差异、沉淀、激活、R2、检索引用九步可一键执行 | 九步各有状态与证据 | `scripts/lib/knowledge-loop/steps.mjs:53`（STEP_ORDER）、`scripts/knowledge-loop-acceptance.mjs:22` | `evidence/arch-refactor-20261216/reports/knowledge-loop-w5m.json` | W5 第 3 句 | 【已实现待验】（w5m：六步过、ACCEPT 失败、R2/RETRIEVAL 未跑） |
| LOP-02 | R1 真实运行到真实终态并产出候选产物（dm-dvp） | R1 终态 SUCCEEDED 且有产物 | `scripts/lib/knowledge-loop/steps.mjs:304`（stepRunRound1） | `evidence/arch-refactor-20261216/reports/knowledge-loop-w5m.json` | W5 第 3 句 | 【已验收】 |
| LOP-03 | 差异证据满足沉淀核验形状（基线与候选 sha、页差异、归因） | 真比对产出 manifest | `scripts/lib/knowledge-loop/steps.mjs:324`（stepDiffEvidence）、`scripts/dvp-round-comparison.mjs:6`（产出差异集 manifest） | `evidence/arch-refactor-20261216/reports/knowledge-loop-w5m.json` | W5「沉淀候选」 | 【已验收】 |
| LOP-04 | 沉淀→治理验证激活→固定快照重启不漂移→下轮检索引用并采用 | 四步各有证据 | `scripts/lib/knowledge-loop/steps.mjs:501`（stepCaptureKnowledge）、`scripts/lib/knowledge-loop/steps.mjs:570`（stepAcceptKnowledge）、`scripts/lib/knowledge-loop/steps.mjs:606`（stepRunRound2）、`scripts/lib/knowledge-loop/steps.mjs:639`（stepRetrievalCheck） | `evidence/arch-refactor-20261216/reports/knowledge-loop-w5m.json` | W5 第 3-4 句 | 【未做】（CAPTURE 已过，ACCEPT 失败 K-01/K-02/K-04，R2/RETRIEVAL 未跑） |
| LOP-05 | 对照无知识结果 | 有与无知识两轮对照 | 无 | 无 | W5「对照无知识结果」 | 【未做】 |
| LOP-06 | 四插件全覆盖（dm-dvp、dm-listing、dm-participants、dm-viz） | 四插件各有真实脱敏项目闭环证据 | 无 | 无 | W5 第 1 句 | 【阻塞】（后三者无真实脱敏数据） |

### 2.8 真实验收（ACC，10 条）

控制面真实运行场景（重启恢复、中途取消、终态再发起、并发约束、产物/发现/事件接口）逐条留证；规模、UI 真测与全量门禁未做。

| 编号 | 需求陈述 | 验收标准（可机械核对） | 实现锚点 | 证据 | 基线对应 | 状态 |
|---|---|---|---|---|---|---|
| ACC-01 | 控制面重启后工作、运行状态与产物持久（含 writer 租约过期后接管） | 重启后 work 仍在列表、三接口 200 | `scripts/lib/run-live/scenarios.mjs:42`（S4）、`scripts/lib/run-live/scenarios.mjs:47`（S5） | `evidence/arch-refactor-20261216/reports/run-live-w6-exit.json` | W6「重启恢复」 | 【已验收】 |
| ACC-02 | 运行可中途取消 | 终态 CANCELLED | `scripts/lib/run-live/scenarios.mjs:37`（S3） | `evidence/arch-refactor-20261216/reports/run-live-w6-exit.json` | W6「真实场景」 | 【已验收】 |
| ACC-03 | 终态后可再次发起 | 再发起 HTTP 201 | `scripts/lib/run-live/scenarios.mjs:52`（S6） | `evidence/arch-refactor-20261216/reports/run-live-w6-exit.json` | W6 | 【已验收】 |
| ACC-04 | 同一工作的并发约束 | 并发第二 run 被拒 409 | `scripts/lib/run-live/scenarios.mjs:32`（S2） | `evidence/arch-refactor-20261216/reports/run-live-w6-reason.json` | W6 | 【已验收】 |
| ACC-05 | 产物、发现、事件接口可用 | 三接口 200 | `scripts/lib/run-live/scenarios.mjs:47`（S5） | `evidence/arch-refactor-20261216/reports/run-live-w6-exit.json` | W6 | 【已验收】 |
| ACC-06 | 固定并发下的规模与容量验收 | 并发规模、资源峰值有界 | 无 | 无 | W2 第 3 句、W6「规模」 | 【未做】 |
| ACC-07 | 真实 UI 验收 | 官方浏览器技能下工作台可用 | 无 | 无 | W6「UI真测」 | 【未做】 |
| ACC-08 | 全量门禁通过 | verify-all 完整跑完且退出码 0 | `scripts/verify-all.cjs:603`（整轮预算 1300 库 / 24GiB 按实测定值） | `evidence/arch-refactor-20261216/test-runs/verify-all-final.log`（51/51、EXIT=0） | W6「逐条留证」 | 【已验收】 |
| ACC-09 | 操作者验收 HTTP 入口：权威侧 /acceptance/operator 路由、knowledge-accept --url 直连模式与 W5 编排接线（--acceptance-spec 提供才调激活，未提供如实保持 CANDIDATE） | 路由、直连与接线测试 4 例全过 | `packages/platform-knowledge/src/http.ts:426`（路由）、`scripts/knowledge-accept.mjs:63`（--url 直连）、`scripts/lib/knowledge-loop/knowledge-http.mjs:47`（编排接线） | `evidence/arch-refactor-20261216/test-runs/knowledge-operator-acceptance.log` | W5「沉淀候选」 | 【已验收】 |
| ACC-10 | S2 并发约束场景去时序化：发起前先解析控制面启动行定位控制库并轮询 writer_lease 查对库确认，不靠固定时序假定 | run-live-env 单测 5 例、run-live-scenarios 单测 18 例通过；real-run-live 最终轮（run=538363d589f9）S2 PASS，并发第二 run 以 HTTP 409 被拒 | `scripts/lib/run-live/env.mjs:411`（parseControlPgTarget）、`scripts/lib/run-live/env.mjs:445`（轮询 writer_lease）、`scripts/lib/run-live/scenarios.mjs:214`（S2 契约） | `evidence/arch-refactor-20261216/reports/final/run-live-final.json`、`evidence/arch-refactor-20261216/test-runs/real-run-live.log` | W6「真实场景」 | 【已验收】 |

### 2.9 可观测与运行配置（OBS，4 条）

失败与状态不明可查（发现、事件、尝试记录）、无进展上限可配置、模型网关重派可追溯、开发替身隔离豁免显式留痕。

| 编号 | 需求陈述 | 验收标准（可机械核对） | 实现锚点 | 证据 | 基线对应 | 状态 |
|---|---|---|---|---|---|---|
| OBS-01 | 运行失败与状态不明的原因可查：进入发现、事件与尝试记录 | 失败后 findings 含原因、attempts 含 detail | `packages/platform-control/src/runs.ts:234`（FAILED 汇聚）、`packages/platform-control/src/runs.ts:245`（UNKNOWN 汇聚）、`packages/platform-control/src/service.ts:9164`（recordFailureFinding）、`packages/platform-control/src/service.ts:9146`（runAttempts） | `evidence/arch-refactor-20261216/test-runs/control-observability.log` | W6 | 【已实现待验】 |
| OBS-02 | 无进展上限可配置且默认值不变 | 非法值回默认 | `packages/platform-control/src/autonomy/no-progress-wiring.ts:36`（defaultNoProgressLimits）、`packages/platform-control/src/autonomy/no-progress-wiring.ts:52`（非法回落默认）、`packages/platform-runtime/src/failure/no-progress.ts:11`（NoProgressLimits） | `evidence/arch-refactor-20261216/test-runs/control-command-protocol.log` | W6 | 【已实现待验】 |
| OBS-03 | 模型网关重派原因可追溯底层错误 | 重派 detail 含类别与错误前缀 | `packages/platform-control/src/service.ts:487`（gatewayErrorKindOf）、`packages/platform-control/src/service.ts:484`（GATEWAY_RETRY_POLICY） | `evidence/arch-refactor-20261216/test-runs/control-observability.log` | W6 | 【已实现待验】 |
| OBS-04 | 开发替身部署的隔离豁免须显式标记并留痕 | 未标记时不豁免；豁免有 warn | `packages/platform-control/src/service.ts:10938`（exit_scope_development_double_exempt warn）；`packages/platform-control/src/bootstrap.ts`、`packages/platform-control/src/child-worker.ts` 未核实 | `evidence/arch-refactor-20261216/test-runs/control-observability.log` | W6 | 【已验收】 |

### 2.10 本轮新增 57 条状态汇总

| 状态 | 条数 | 编号 |
|---|---|---|
| 【已验收】 | 40 | OWN-01、OWN-02、OWN-03、OWN-06、OWN-08；TAD-01、TAD-02、TAD-04、TAD-05；CMD-01 至 CMD-08、CMD-10；WDR-01 至 WDR-05；RCL-01 至 RCL-06；LOP-02、LOP-03；ACC-01 至 ACC-05、ACC-08 至 ACC-10；OBS-04 |
| 【已实现待验】 | 7 | OWN-04、OWN-05；TAD-03；LOP-01；OBS-01、OBS-02、OBS-03 |
| 【未做】 | 8 | OWN-07；TAD-06；CMD-09、CMD-11；LOP-04、LOP-05；ACC-06、ACC-07 |
| 【阻塞】 | 1 | LOP-06 |
| 【沿用未复核】 | 1 | FBR-01 |

【已验收】40 条中 1 条带括号保留事项（TAD-04，3000→30000 规模验收未做）；【未做】与【阻塞】共 9 条已逐条进入 §5。

## §3 既有需求沿用表

由脚本从 20261208 版逐条生成，共 185 条。

# 既有需求沿用表（前版 20261208 需求书 × 20261215 代码审计）

| 编号 | 需求（前版原文） | 前版现状 | 20261215代码审计 | 本轮状态 |
|---|---|---|---|---|
| PLT-01 | 引用确定性：每个 Run 冻结应用发布、运行包、知识绑定、模型路由、输入清单；历史来源不暗换 | — | 已实现 | 【沿用未复核】 |
| PLT-02 | 单一写者：一个可写存储单元只被一个进程持有写权 | — | 已实现 | writer租约过期后接管经真实运行验证【已验收】 |
| PLT-03 | 权限来自目录：授权只来自身份与项目目录；工具参数里的 actor、projectId、path 只是资源引用 | — | 已实现 | 【沿用未复核】 |
| PLT-04 | 知识诚实：未命中如实为零并给出原因；候选不进生产检索 | — | 已实现 | 【沿用未复核】 |
| PLT-05 | 候选不等于交付：批准绑定具体工件修订；换批或重跑生成新修订 | — | 已实现 | 【沿用未复核】 |
| PLT-06 | 自主有界：每个自主决定有边界、有证据、可撤回、可审计 | — | 已实现 | 【沿用未复核】 |
| PLT-07 | 上游只读：不修改上游 DeepSeek Harness 源码，只用公开扩展点 | — | 已实现 | 【沿用未复核】 |
| PLT-08 | 不伪造：未知写 UNKNOWN，未执行写 NOT_RUN，不补零、不凑数 | — | 已实现 | 【沿用未复核】 |
| PLT-09 | 最小权限：数字角色的权限上限 = 发起人授权 ∩ 角色工具面，由控制面签发角色级凭据并强制执行 | — | 已实现 | 【沿用未复核】 |
| PLT-10 | 自主可撤回：任何自动放行、自动激活、自动升档都能撤回，并能追到受它影响的 Run 与交付物 | — | 已实现 | 【沿用未复核】 |
| AUT-01 | 建立 DecisionPolicy 对象：场景 × 角色 × 动作映射到档位 A0–A3；存控制面并版本化 | 未实现 | 已实现 | 【沿用未复核】 |
| AUT-02 | 判定四问由控制面在创建 Run、派发、放行三个点执行，含不可逆动作前置审查；场景匹配与风险等级同样由控制面按场景注册表判定；结果与依据写入 Run 记录 | 未实现 | 已实现 | 【沿用未复核】 |
| AUT-03 | 只有 A1 事项可把 Run 置为等待用户；其余情形带标注继续 | 部分 | 已实现 | 【沿用未复核】 |
| AUT-04 | A1 决定包包含事项、证据引用、可选方案、推荐、反方证据、被否方案、有效期；路由到对应岗位现任 ∩ 项目目录成员，没有合格对象时逐级升级到项目负责人、平台负责人；默认动作是查看证据 | 未实现 | 已实现 | 【沿用未复核】 |
| AUT-05 | 自治档位在租户策略设定的上限内随战绩放宽或收紧：交付放行在 A1 与 A2 之间、其余动作在 A2 与 A3 之间各放宽一档；规则与阈值只能由具名管理员修改；放宽只采信控制面记录的结局、验证域签发的回执、人的纠正记录三类事实；验证器或模型路由变更后回到初始档 | 部分 | 部分 | 【沿用未复核】 |
| AUT-06 | 架构 §3.7「现有人工断点审查」表里标为 A3 的自动化逐条落地，本批落五项：失败、纠正与成功轮自动开个案；自动验证触发；有已安装套件的候选自动激活到 TOOL_REGRESSION_ONLY；有证据自动对账；已批准范围内默认指针自动设置。表里其余断点保持各自档位，由对应域承接 | 部分 | 已实现 | 【沿用未复核】 |
| AUT-07 | 拿不准时的保守默认集：每个场景声明默认值与标注文案，文案走多语言；不得使用保守默认的情形单列（会改变放行结论的缺口、低置信项目档案值、对外发送、写受监管记录） | 未实现 | 已实现 | 【沿用未复核】 |
| AUT-08 | 抽检与误判回溯：A2、A3 决定按风险比例强制抽检；发现误判时自动生成 A1 决定包、挂起下游、回滚该决定、该组合降一档 | 未实现 | 已实现 | 【沿用未复核】 |
| AUT-09 | 全局停止开关：平台负责人或运维一键把全部 A2、A3 降为 A1；在途 Run 收口，不派新活；解除须再次确认 | 未实现 | 已实现 | 【沿用未复核】 |
| AUT-10 | 自主决定的专门审计：自动放行、自动激活、自动升档、自动降级各有审计事件类型，带依据与证据引用，可按类型检索 | 未实现 | 已实现 | 【沿用未复核】 |
| ROL-01 | 平台级岗位角色字典：覆盖架构 §4.3 的临床岗位与平台数字角色；ID 稳定、中英双语名称、版本化 | 部分 | 已实现 | 【沿用未复核】 |
| ROL-02 | 角色卡 2.0 合同：架构 §4.4 全部字段；注册边界保持封闭键加摘要复算；快照版本 1 升 2，旧快照可读 | 部分 | 已实现 | 【沿用未复核】 |
| ROL-03 | 岗位角色、权限主体、数字角色在数据模型与接口上分开；角色级凭据由控制面按「发起人授权 ∩ 角色工具面」签发，工具执行前校验 | 部分 | 已实现 | 【沿用未复核】 |
| ROL-04 | 首批新增三个数字角色卡：数据管理负责人、数据编程员、独立 QC；现有五个角色升级到 2.0 | 未实现 | 已实现 | 【沿用未复核】 |
| ROL-05 | 知识镜头 = 主题 × 场景族 × 页集合 × EDC 族，每个 Run 固定绑定；镜头不新增检索维度 | 部分 | 已实现 | 【沿用未复核】 |
| ROL-06 | 战绩账：按角色 × 场景统计完成数、QC 命中率、被纠正率、知识采用率 | 未实现 | 已实现 | 【沿用未复核】 |
| ROL-07 | 同一岗位区分初阶、资深、专家档位；队形与自治档位随档位调整 | 未实现 | 已实现 | 【沿用未复核】 |
| ROL-08 | 角色卡与合著结构经业务与 QA 核验后才登记启用；未经核验的角色卡只能用于评测，不进生产队形 | 未实现 | 已实现 | 【沿用未复核】 |
| ROL-09 | 二期角色登记：统计编程员、EDC 构建师的角色卡与镜头（架构 §4.3），随 EDC 适配器一起交付 | 未实现 | 已实现 | 【沿用未复核】 |
| SCN-01 | Scenario 对象与场景注册表，字段见架构 §4.6：场景 ID、适用应用、输入工件类型、交付物类型、合著结构、默认队形、必备角色、允许角色、独立性约束、风险等级、默认自治档位、预算、知识策略、可降级角色表 | 部分 | 已实现 | 【沿用未复核】 |
| SCN-02 | 首批登记五个场景：dvp.produce、dvp.revise、listing.produce、listing.rerun-batch、participants.produce；dvp.produce 声明合著结构（主笔数据编程员；供稿数据库设计师、生物统计师、医学审核员、数据管理员；独立复核独立 QC；裁决数据管理负责人） | 未实现 | 已实现 | 【沿用未复核】 |
| SCN-03 | 七种队形（合著、单人直达、生产—QC、评审会、接力、会诊、对练）的声明格式；合著结构决定队形：供稿岗位数大于零走合著队形；必备角色是下限，允许角色是上限 | 未实现 | 已实现 | 【沿用未复核】 |
| SCN-04 | 场景匹配依据应用、输入工件类型、权威元数据声明的场景；匹配不上用应用默认队形并标注 | 未实现 | 已实现 | 【沿用未复核】 |
| SCN-05 | 接力队形跨应用执行，按场景注册逐个开放 | 未实现 | 已实现 | 【沿用未复核】 |
| SCN-06 | 评审会、对练两种队形落地 | 未实现 | 已实现 | 【沿用未复核】 |
| SCN-07 | 队形执行器：控制面按场景表与编排计划，在同一 Work 下创建队形实例与各角色 Run；步骤依赖、交接件、预算与状态记在队形实例账本里 | 未实现 | 已实现 | 【沿用未复核】 |
| SCN-08 | 队形成本可见：按角色步骤计量 token 与耗时，按场景汇总；成本倍数超过场景声明的上限时停止派发新步骤 | 未实现 | 已实现 | 【沿用未复核】 |
| SCN-09 | 单人直达、生产—QC 与会诊三种队形落地（其余四种已由 SCN-05、SCN-06、ORC-10 覆盖：接力、评审会、对练、合著） | 未实现 | 已实现 | 【沿用未复核】 |
| ORC-01 | 编排分两件事：规划归 harness（立题、识项目、提场景建议、组队、出编排计划），执行归控制面（合约校验、按计划创建 Run、传递交接件、控制预算、判定收尾）；流程九步见架构 §4.7 | 未实现 | 已实现 | 【沿用未复核】 |
| ORC-02 | 计划不设确认：编排计划随首条回复可见；用户可改派、加减角色、叫停，只影响未开始的步骤；改动留痕 | 未实现 | 已实现 | 【沿用未复核】 |
| ORC-03 | 编排者可按任务内容叠加会诊角色，不超场景上限，不扩权，不改准入 | 部分 | 已实现 | 【沿用未复核】 |
| ORC-04 | 角色交接是封存的结构化工件（交接件）：带 schema、来源修订号与摘要；接收方校验后才使用；不是对话文本 | 未实现 | 已实现 | 【沿用未复核】 |
| ORC-05 | 分歧裁决五级：阻断、重要、供稿岗位意见对立、生产者与复核者僵局、业务裁定；轮次上限与兜底见架构 §4.7；每轮自修是一个新 Run | 未实现 | 已实现 | 【沿用未复核】 |
| ORC-06 | 每个场景签预算：最大深度、重试、并发、费用；原子预留、硬停止、不可静默扩限；预算耗尽按降级顺序收口 | 部分 | 已实现 | 【沿用未复核】 |
| ORC-07 | 角色间经验回流：QC 发现归为缺陷模式候选，验证后进入责任岗位的预检清单 | 未实现 | 已实现 | 【沿用未复核】 |
| ORC-08 | 人的纠正自动开学习个案：承接 KNW-06，不另立验收；触发信号为 A1 决定、人工修改、审核意见三类 | 未实现 | 已实现 | 【沿用未复核】 |
| ORC-09 | 角色运行事实带角色、场景标签 | 未实现 | 已实现 | 【沿用未复核】 |
| ORC-10 | 合著队形的执行顺序：主笔起草 Run → 供稿 Run 并行（各交回负责部分的内容、对其它部分的审阅意见、待澄清问题）→ 主笔整合 Run → 独立复核 Run；供稿岗位的降级按可降级角色表 | 未实现 | 已实现 | 【沿用未复核】 |
| ORC-11 | 上下文预算按角色设定：每个角色 Run 有输入规模上限与分段策略；超过上限强制分段或改用抽取工具，不读全文 | 未实现 | 已实现 | 【沿用未复核】 |
| ORC-12 | 编排计划的合约校验：场景在注册表内、角色在允许范围、预算在场景上限内、步骤依赖无环；不合约的计划被拒绝并要求编排者重出，两次不合约回落到应用默认队形并标注 | 未实现 | 已实现 | 【沿用未复核】 |
| QCP-01 | 独立复核以队形内的独立 Run 执行：同一 Work 下由控制面创建，独立会话、独立知识绑定、独立可见面、角色级凭据 | 未实现 | 已实现 | 【沿用未复核】 |
| QCP-02 | 复核者看不到生产者的推理过程，只看输入与候选；复核可见基准件，生产者不可见；复核发现回流生产者时只带缺陷描述与定位，不带基准件内容 | 未实现 | 部分 | 【沿用未复核】 |
| QCP-03 | QC 发现结构化：级别、位置、证据引用、建议，并绑定候选工件修订 | 未实现 | 已实现 | 【沿用未复核】 |
| QCP-04 | 复核角色默认路由到与生产者不同的模型族：承接 MDL-02，不另立验收 | 未实现 | 已实现 | 【沿用未复核】 |
| QCP-05 | 独立性按证据性质分三类并分开记录：确定性验证、独立人工复核、模型审阅；模型审阅无论是否换模型族都不得记为独立 QC 通过；放行要求的「独立 QC」由人满足 | 部分 | 已实现 | 【沿用未复核】 |
| QCP-06 | 发现跨批保留：同一问题的多次观察分开记录；可靠业务键由应用声明，支持不确定匹配与重评；本批未观察不自动关闭（承接 FR-21） | 待核实 | 已实现 | 【沿用未复核】 |
| QCP-07 | 引用确定性校验：角色输出里引用的输入标识符与知识标识符必须真实存在于输入清单与知识绑定，引用摘要与原文相符；不合格直接退回自修 | 未实现 | 部分 | 【沿用未复核】 |
| IDN-01 | 人岗分离：人的岗位来自企业权威系统；接口未接前用部署配置的受控映射并标「过渡」，映射带失效日期，到期未接权威系统则 A1 决定包不再自动路由而转人工分派；平台不自建人员岗位表 | 未实现 | 已实现 | 【沿用未复核】 |
| IDN-02 | 真实身份源接入：受信网关签发断言；企业模式禁止回落本地主体；DEV-D03 的 B1–B8 逐项关闭 | 未实现 | 已实现 | 【沿用未复核】 |
| IDN-03 | 项目成员与撤权通道来自企业项目目录；撤权立即影响后续取用；发起人在 Run 进行中被撤权时，Run 做完当前步骤后停止，产物封存但不放行 | 未实现 | 已实现 | 【沿用未复核】 |
| IDN-04 | 权限判定只在控制面；工具参数里的 actor、projectId、path、runId 只作资源引用 | 已实现 | 已实现 | 【沿用未复核】 |
| IDN-05 | 运维变更、发布批准、知识共享写入、死信重放按岗位分权 | 待核实 | 已实现 | 【沿用未复核】 |
| IDN-06 | 知识服务传输层认证收口（DEV-D03 D11、N-16）：控制面到知识服务的调用使用服务间认证，不依赖本机或部署级共享凭据；是存储迁移的前置 | 待核实 | 未解析 | 【沿用未复核】 |
| PRJ-01 | ProjectProfile 对象，字段见架构 §5.9（2）：EDC 族与版本、研究类型、分期、设计、访视结构摘要、治疗领域、交付语言、方案版本、ALS 版本；每项带证据位置与置信度 | 未实现 | 已实现 | 【沿用未复核】 |
| PRJ-02 | 自动抽取：执行域插件工具读方案与 ALS 输出档案；控制面校验后登记；不要求用户手填 | 未实现 | 部分 | 【沿用未复核】 |
| PRJ-03 | 低置信项标「待确认」，只进草稿：不用于知识收窄、不用于路由、不驱动任何判定；该 Run 按未知口径走通配并标注，不阻断 | 未实现 | 已实现 | 【沿用未复核】 |
| PRJ-04 | 方案或 ALS 新版本触发重抽，产生新修订；旧修订保留；在途 Run 不受影响 | 未实现 | 部分 | 【沿用未复核】 |
| PRJ-05 | 人工更正入口：更正留痕，并作为学习信号 | 未实现 | 已实现 | 【沿用未复核】 |
| PRJ-06 | 档案只用于绑定收窄输入、覆盖统计、使用账维度；不做项目相似度检索，不按项目分类存知识 | 未实现 | 已实现 | 【沿用未复核】 |
| PRJ-07 | 项目选择与切换、项目阶段与职责（承接工作台 FR-01、FR-02） | 待核实 | 已实现 | 【沿用未复核】 |
| PRJ-08 | 版本适用范围与生效时间：方案与 ALS 的版本按中心或对象各有有效期；不把最新版本自动应用到全项目；适用规则由应用提供，未知须标明（承接 FR-19） | 待核实 | 已实现 | 【沿用未复核】 |
| PRJ-09 | 项目建立与企业目录绑定：获授权人员可新建项目并记录稳定 ID 与来源；企业目录接入后显式绑定外部 ID，保留历史（承接 FR-27） | 部分 | 已实现 | 【沿用未复核】 |
| PRJ-10 | 持久项目工作空间：项目下登记工作空间，绑定真实目录与执行节点（承接 FR-28） | 待核实 | 已实现 | 【沿用未复核】 |
| REL-01 | 应用描述可声明默认场景与必备角色；登记期封闭校验 | 未实现 | 已实现 | 【沿用未复核】 |
| REL-02 | 应用 ACTIVE 且门禁通过后，在组织发布策略已批准的受众范围内自动置默认发布指针（A2）；范围外保持人工设置（A1）；失败告警；全程留痕 | 未实现 | 已实现 | 【沿用未复核】 |
| REL-03 | 运行包摘要覆盖引擎字节与有效配置 | 未实现 | 已实现 | 【沿用未复核】 |
| REL-04 | 每个应用有业务负责人、能力限制、验收样例（承接 FR-14） | 待核实 | 已实现 | 【沿用未复核】 |
| REL-05 | 回滚与紧急封禁分开；只影响新 Work | 待核实 | 部分 | 发布撤回按租户精确存储已落实（WDR-01）；整体【沿用未复核】 |
| RUN-01 | 队形内 Run 的生命周期合同：同一 Work 下的角色 Run 由控制面创建，彼此平级，不派生自父 Run；Work 级收尾屏障要求队形全部步骤到终态、复核结论对应候选的当前修订、来源清单齐；取消按队形级联；单步失败按可降级角色表判定队形结局 | 未实现 | 已实现 | 【沿用未复核】 |
| RUN-02 | 派发许可与队形步骤一一对应：每个角色 Run 一个派发认领与一份派发许可；过期、撤销、中止语义沿用现有台账 | 部分 | 已实现 | 【沿用未复核】 |
| RUN-03 | UNKNOWN 自动对账：有进程退出证据与工件清单时自动结清；证据不足转 A1 | 部分 | 已实现 | 效果不明不折叠、不明原因留痕【已实现待验】 |
| RUN-04 | 进程退出证明：worker 关闭等待排空证明；超时进部署合同 | 未实现 | 已实现 | 【沿用未复核】 |
| RUN-05 | 持久工作与运行、会话续接、失败重试（承接 FR-06、FR-07、SC-04） | 部分 | 部分 | 重启后不重复执行【已验收】 |
| RUN-06 | ADR-0002 与运行合同关于同 Run 恢复的表述正式协调；未协调前不开自动恢复 | 未实现 | 已实现 | 【沿用未复核】 |
| RUN-07 | 受管 Run 与原生会话两个执行域的治理边界明确（对应未关闭问题 Q06） | 未实现 | 已实现 | 【沿用未复核】 |
| ISO-01 | 基线隔离组合落地并取证：低权账户、NTFS ACL、Job Object | 未实现 | 已实现 | 【沿用未复核】 |
| ISO-02 | 容器或虚拟机隔离评估与试点 | 未实现 | 部分 | 【沿用未复核】 |
| ISO-03 | 执行域不携长期凭据；凭据短期，按 Run 与角色签发，工具面与数据可见面写在凭据里 | 待核实 | 已实现 | 【沿用未复核】 |
| DLV-01 | 版本化交付：文件封存、防覆盖、完整清单、按版本撤回与替代（承接 FR-11） | 部分 | 已实现 | 【沿用未复核】 |
| DLV-02 | 放行档位分三层（已决定，ADR-0012）：开发环境（合成数据）A2，数字 QC 通过即知会后放行；真实项目默认 A1，租户策略上限为 A2 且战绩达标时自动降为 A2（机制见 AUT-05）；受监管交付恒为 A1；模型审阅不构成独立 QC | 未实现 | 已实现 | 【沿用未复核】 |
| DLV-03 | 知识 ACTIVE、受众发布、QC/UAT、临床批准四种状态分开存储与展示（承接 FR-09、FR-18） | 待核实 | 已实现 | 【沿用未复核】 |
| DLV-04 | 每个候选工件有来源清单：输入修订、发布、模型路由、知识绑定、各角色贡献（含队形实例与各角色 Run）、复核记录、降级与异常处置标注 | 部分 | 已实现 | 【沿用未复核】 |
| DLV-05 | 缺陷影响与召回：从程序、规则、环境版本追到受影响 Run、历史交付与接收对象（承接 FR-26） | 待核实 | 部分 | 召回持久请求与可靠消费已落实（RCL-01至RCL-05）；整体【沿用未复核】 |
| DLV-06 | 差异与影响分析：区分输入、结构、规则、代码、结果、环境六类变化；展示不可比较项；不以哈希相同等同业务等价（承接 FR-12） | 待核实 | 已实现 | 【沿用未复核】 |
| DLV-07 | 完整性分母与就绪条件：应收、已收、已查、未覆盖原因分开，分母来自目标与来源合同；交付就绪基于有版本的条件与获准例外（承接 FR-20、FR-25） | 待核实 | 已实现 | 【沿用未复核】 |
| DLV-08 | 外部系统交接与回流：生成、发送、接收、对方处理、回流核验分别记录；首期受控手工导入导出（承接 FR-22） | 待核实 | 已实现 | 【沿用未复核】 |
| KNW-01 | EDC 适用收窄实现，规则见架构 §5.9（1）：声明优先、族内优先、any 通配、不跨范围兜底；固定检索与实时检索两条路径都生效，含全文检索的标签子句 | 部分 | 已实现 | 【沿用未复核】 |
| KNW-02 | EDC 族注册表与别名归一；any 为通配 | 未实现 | 已实现 | 【沿用未复核】 |
| KNW-03 | 绑定上下文携带 EDC 族（来自项目档案）；绑定文件在知识包与控制面两处同步 | 未实现 | 未解析 | 【沿用未复核】 |
| KNW-04 | 沉淀时写入源 EDC：捕获从 Run 绑定带入 edc 标签与 appliesTo；kind 可为 edc_method | 未实现 | 已实现 | 【沿用未复核】 |
| KNW-05 | 成功轮自动开学习个案（ADR-0006 修订 ADR-0005 D2/D3），不自动激活；事件种类扩到成功轮 | 未实现 | 已实现 | 【沿用未复核】 |
| KNW-06 | 学习个案自动开立：失败、未知、QC 完成与人的纠正信号触发；去重与预算 CAS 沿用 | 未实现 | 已实现 | 【沿用未复核】 |
| KNW-07 | 已安装套件的机器验证通道：有已安装验证套件的候选入账后自动建验证任务并执行；泵由服务身份自主运行 | 部分 | 已实现 | 【沿用未复核】 |
| KNW-08 | 用例草案通道：harness 为没有固定套件的候选起草用例草案（正例、反例、边界，外加扰动检验）；草案不激活，须具名人工批准并签版本后登记为套件，批准按套件版本批；coverage 改为按 claims 绑定；claims 结构化 | 未实现 | 已实现 | 【沿用未复核】 |
| KNW-09 | 技术层自动激活：有已安装套件、覆盖完整、独立回执齐的候选，由独立验证域凭回执自动激活，只到 TOOL_REGRESSION_ONLY；更高层级走人工两道门；会话内模型面仍恒拒绝 | 部分 | 已实现 | 【沿用未复核】 |
| KNW-10 | 验证镜头：候选对知识工程师与独立 QC 可见，对生产者不可见；复核发现回流时不带候选正文与基准件内容 | 未实现 | 已实现 | 【沿用未复核】 |
| KNW-11 | 业务裁定通道：project_decision 与业务口径由具名业务负责人定，走 A1 决定包；决定绑定用途、对象范围、依据与重评条件（承接 FR-23） | 未实现 | 已实现 | 【沿用未复核】 |
| KNW-12 | 绑定统一到服务模式，文件通道退役（ADR-0008）；绑定向权威登记 bindId 与 runId 的对应关系 | 未实现 | 未解析 | 【沿用未复核】 |
| KNW-13 | 使用账与反馈账增加角色、场景、EDC 族字段；validated 标签可达（经激活回执） | 未实现 | 已实现 | 【沿用未复核】 |
| KNW-14 | 覆盖矩阵：插件 × 场景族 × 页集合 × EDC 族，给出 ACTIVE 数、CANDIDATE 数、有无验证器 | 未实现 | 已实现 | 【沿用未复核】 |
| KNW-15 | 证据标签：知识修订记去项目化的属性组合（EDC 族、分期、研究类型），不记项目名与编号 | 未实现 | 已实现 | 【沿用未复核】 |
| KNW-16 | shared 与 project 范围的受控写入口 | 未实现 | 已实现 | 【沿用未复核】 |
| KNW-17 | 知识引用展示：方法含来源、适用性、反例、验证范围（承接 FR-16） | 待核实 | 已实现 | 【沿用未复核】 |
| KNW-18 | 知识三形态：卡片、判定卡与检查清单、技能；从卡片升级为判定卡或技能走软件变更与发布流程，不由模型自升 | 未实现 | 已实现 | 【沿用未复核】 |
| TRN-01 | 每个角色 × 场景一套评测集；升档先过评测 | 部分 | 已实现 | 【沿用未复核】 |
| TRN-02 | 对练队形用于训练 | 未实现 | 已实现 | 【沿用未复核】 |
| TRN-03 | 承接训练系统未执行票：SHC 回归列、R4/R5 实跑、盲测、90% 判定 | 未实现 | 已实现 | 【沿用未复核】 |
| TRN-04 | 多 EDC 适配迭代（承接训练系统工单 P3-P2） | 未实现 | 已实现 | 【沿用未复核】 |
| TRN-05 | 合著队形与贴帽的对照评测：同一批合成项目，两种形态各跑不少于 20 轮，比较 QC 缺陷数、人工纠正率、token 与耗时；它是阶段 1a 的出口，合著队形没有可测改善就收回该交付物类型的合著队形（架构 §11.4） | 未实现 | 已实现 | 【沿用未复核】 |
| WB-01 | 数字团队视图：单一中心对话不变；团队成员可见，点谁看谁的轨迹 | 未实现 | 已实现 | 【沿用未复核】 |
| WB-02 | 问题和待办（承接 FR-10）：按澄清、原生授权、环境故障、业务复核分类，绑定对象与负责人；其中只有业务复核类以 A1 决定包进入人的待办，A2、A3 事项不进入 | 待核实 | 已实现 | 【沿用未复核】 |
| WB-03 | 项目档案面板与覆盖矩阵面板 | 未实现 | 已实现 | 【沿用未复核】 |
| WB-04 | 编排计划可改派：界面侧承接 ORC-02，不另立验收 | 未实现 | 已实现 | 【沿用未复核】 |
| WB-05 | 训练控制器（承接训练系统需求书界面项 U-01 至 U-06） | 待核实 | 已实现 | 【沿用未复核】 |
| WB-06 | 新增界面文案全部走多语言：界面侧承接 NFR-10，不另立验收 | 待核实 | 已实现 | 【沿用未复核】 |
| WB-07 | 成本与运行诊断，按角色显示用量（承接 FR-15） | 待核实 | 已实现 | 【沿用未复核】 |
| WB-08 | 执行环境与目录可见：展示执行节点、位置、工作目录、资料引用、输出路径；不接受客户端路径作为授权（承接 FR-03） | 待核实 | 部分 | 【沿用未复核】 |
| WB-09 | 协作：工作共享范围、分派与转交、评论、复核与并发更新（承接 FR-13） | 待核实 | 已实现 | 【沿用未复核】 |
| WB-10 | 工作索引：按项目、空间、应用、批次查看多项 Work 及其 Run、来源、成果、检查和交付（承接 FR-29） | 待核实 | 已实现 | 【沿用未复核】 |
| MDL-01 | 模型使用与配置分离（承接 FR-05） | 待核实 | 已实现 | 【沿用未复核】 |
| MDL-02 | 角色级模型路由：场景可为复核角色指定与生产者不同的模型族，复核角色默认异族 | 未实现 | 已实现 | 【沿用未复核】 |
| OPS-01 | 分布式追踪、指标存储、告警 | 待核实 | 已实现 | 【沿用未复核】 |
| OPS-02 | 自主决定审计：每个自主决定记录执行主体（角色或执行域）、依据、档位、结果；专门事件类型见 AUT-10 | 未实现 | 已实现 | 【沿用未复核】 |
| OPS-03 | 备份恢复策略随存储迁移重订并演练；演练含从时间点恢复后审计锚点重设基线（承接 FR-17） | 部分 | 已实现 | 【沿用未复核】 |
| OPS-04 | 门禁挂死根因定位（对应 REG-08） | 未实现 | 部分 | 【沿用未复核】 |
| OPS-05 | 各类对象分别有保留与恢复策略：控制记录、会话、输入、代码、成果（承接 FR-17） | 待核实 | 已实现 | 【沿用未复核】 |
| I18-01 | 角色、场景、决定包文案中英双语 | 未实现 | 已实现 | 【沿用未复核】 |
| I18-02 | 区域单元：region 作为物理分区单位 | 未实现 | 部分 | 【沿用未复核】 |
| STG-01 | 控制面 schema 版本阶梯与迁移工具 | 未实现 | 已实现 | 新增两处幂等阶梯【已验收】 |
| STG-02 | 存储行为合同测试集，与引擎无关：约束、幂等、事务回滚、快照一致性 | 未实现 | 已实现 | 【沿用未复核】 |
| STG-03 | 控制面与知识两个 store 的 PostgreSQL 实现（ADR-0007）：同步 API 全部异步化；一个事务钉在同一连接；审计链并发追加串行化；参与哈希的列保持原字节口径；布尔与整型、空串与 NULL、时间戳口径逐表对照 | 未实现 | 已实现 | 【沿用未复核】 |
| STG-04 | 影子写与对账：影子写按 SQLite 提交顺序单线程回放；审计链事件不乱序；随时间变化的状态表（outbox、认领、租约）排除对账并有清单；回放失败只标记待对账 | 未实现 | 已实现 | 【沿用未复核】 |
| STG-05 | 读切换、写切换与回退窗口：写切换前先排空在途 Run 并暂停调度器；回退窗口 30 天，关闭窗口须同时满足「未触发回退」与「恢复演练通过」 | 未实现 | 已实现 | 【沿用未复核】 |
| STG-06 | 中文检索选型测试与性能基线复测：pg_trgm、pg_bigm、PGroonga（或 zhparser 加 tsvector）三个候选；测两字词召回、排序一致性、延迟；固定数据库编码与 locale | 未实现 | 部分 | 【沿用未复核】 |
| STG-07 | PostgreSQL 备份恢复方案与演练；库外审计锚点文件纳入备份清单；知识侧 VACUUM INTO 备份随 M5 退役 | 未实现 | 已实现 | 【沿用未复核】 |
| STG-08 | 知识修订主键补租户（对应 REG-13） | 未实现 | 已实现 | 【沿用未复核】 |
| STG-09 | 插件本地库 tasks.sqlite 的处置：迁入控制面或工件化 | 未实现 | 已实现 | 【沿用未复核】 |
| STG-10 | 开发环境双库收口为单库 | 未实现 | 已实现 | 【沿用未复核】 |
| STG-11 | 持久执行评估：比较「现有状态机加续跑点」与引入持久执行引擎，结论以修订补进 ADR-0007；队形执行器按结论实现跨进程重启续跑 | 待核实 | 已实现 | 【沿用未复核】 |
| STG-12 | 行级安全的越权负测：每个启用行级安全的表有跨租户读写被拒的自动化用例；绕过路径（直连、角色切换、函数调用）有用例 | 未实现 | 已实现 | 命令表已登记行级安全，受限角色负测未做【未做】 |
| ENG-01 | 冻结基线并提交当前工作树 | 未实现 | 已实现 | 全部改动仍未提交【未做】 |
| ENG-02 | 文档收口：架构文档为单一入口，旧文档标注代际 | 未实现 | 未找到 | 本轮新增两份文档，旧文档代际标注未做【未做】 |
| ENG-03 | 生产直连脚本处置（对应 REG-14；须平台负责人授权） | 未实现 | 已实现 | 【沿用未复核】 |
| ENG-04 | dataSecurity 开关声明与实现对齐（对应 REG-15） | 未实现 | 已实现 | 【沿用未复核】 |
| ENG-05 | 上游基线冲突修正：rc.1 与 rc.5 口径统一，坏 upstream 目录删除 | 未实现 | 已实现 | 【沿用未复核】 |
| ENG-06 | 包边界路径：采用路径 B，逐包构建、不引入根 workspace（架构 §7.3 C-05 的决定）；显式声明内部依赖与各包独立锁；写入开发规范 | 未实现 | 已实现 | 【沿用未复核】 |
| ENG-07 | 签核二分落地（已决定，ADR-0009）：每张票声明签核类别；机器类凭确定性回执自决，零残留由脚本计算；签署类保留具名签署并拒绝代理主体；附逐票分类表 | 未实现 | 已实现 | 【沿用未复核】 |
| ENG-08 | 上游升级回归：上游没有正式版（全部为预发布）；升级锁定版本前必须过评测集回归与合同测试，回退路径可执行 | 部分 | 已实现 | 【沿用未复核】 |
| FAL-01 | 异常处置目录是合同：架构 §12 每一条在实现里都有对应的探测、处置、升级与结果状态；新增的异常先入目录再实现；任何等待有超时出口，任何死局有打破机制 | 未实现 | 已实现 | 【沿用未复核】 |
| FAL-02 | 模型失灵处置：空回复、截断、不合契约记 FAILED 并带原因码；失败时写可读交接（已完成、未完成、分段产物位置），重试的新 Run 以交接为输入 | 部分 | 已实现 | 【沿用未复核】 |
| FAL-03 | 跑偏与循环检测：同一工具同参数连续调用达 3 次、步数或时长超场景上限、产物长时间不增长时，先纠偏一次，仍偏则终止该角色步骤 | 未实现 | 已实现 | 无进展上限可配置【已实现待验】 |
| FAL-04 | 输入内容只作数据不作指令：对输入文档、知识正文、交接件做指令注入扫描，命中片段隔离并标注；越权工具调用被控制面拒绝并审计 | 部分 | 已实现 | 【沿用未复核】 |
| FAL-05 | 角色步骤失败与超时：重试一次；仍失败按可降级角色表处理；独立复核失败则候选不放行 | 未实现 | 已实现 | 【沿用未复核】 |
| FAL-06 | 交接件版本竞争：schema 不符或来源修订过期的交接件被拒收；复核结论对应的修订过期则结论作废并重跑 | 未实现 | 已实现 | 【沿用未复核】 |
| FAL-07 | 等待有出口：决定包带有效期；路由无合格对象时逐级升级；到期按等待策略处置，不默认通过 | 未实现 | 已实现 | 【沿用未复核】 |
| FAL-08 | 用户中途变更：取消、改输入、改范围、改派只影响未开始的步骤；已花预算不退；全程留痕 | 部分 | 已实现 | 【沿用未复核】 |
| FAL-09 | 预算耗尽的降级顺序：先停会诊角色，再停第二轮自修，再停可降级的供稿岗位；确定性校验、来源清单与独立复核不降级 | 未实现 | 已实现 | 【沿用未复核】 |
| FAL-10 | 撤回与缺陷逃逸的级联：撤回知识、模板或模型版本时，按来源清单反查受影响的 Run 与交付物并逐个处置；在途 Run 收口时标注「含已撤回知识」 | 部分 | 已实现 | 撤回持久对账与交付互锁已落实（WDR-01至WDR-05）；整体【沿用未复核】 |
| FAL-11 | 意外出现受试者级数据：数据形态探测命中时立即停止该角色步骤，隔离片段，不写入产物与知识，告警给数据保护负责人 | 未实现 | 已实现 | 【沿用未复核】 |
| FAL-12 | 运行中模型网关故障：退避重试；仍不成记 FAILED（可重试）；不静默换模型，备选模型须由计划或用户显式指定并走新 Run | 部分 | 已实现 | 重派原因带底层错误【已实现待验】 |
| FAL-13 | 异常处置的审计与抽检：harness 的自动处置全部留审计，并进入抽检范围 | 未实现 | 已实现 | 【沿用未复核】 |
| FAL-14 | 失败原因码集中登记：各失败点的原因码有一份集中清单，新增原因码必须先登记 | 部分 | 已实现 | 【沿用未复核】 |
| NFR-01 | 检索延迟：20 000 条规模下 p50 ≤ 30 ms、p95 ≤ 120 ms | 部分 | 已实现 | 【沿用未复核】 |
| NFR-02 | 绑定不阻塞：创建 Run 不因知识绑定而同步阻塞 | 未实现 | 未解析 | 【沿用未复核】 |
| NFR-03 | 单一写者：任何时刻每个可写单元只有一个写者进程（PLT-02 的度量口径，不重复立条） | 已实现 | 已实现 | writer租约过期后接管经真实运行验证【已验收】 |
| NFR-04 | 切换后不丢新事实 | 未实现 | 已实现 | 【沿用未复核】 |
| NFR-05 | 权限只在控制面判定，模型文本不携带权限（PLT-03、PLT-09 的度量口径） | 部分 | 已实现 | 【沿用未复核】 |
| NFR-06 | 每个自主决定可审计（OPS-02、AUT-10 的度量口径） | 未实现 | 已实现 | 【沿用未复核】 |
| NFR-07 | 每个候选工件可复现其来源（DLV-04 的度量口径） | 部分 | 已实现 | 【沿用未复核】 |
| NFR-08 | 多角色编排的成本受控（ORC-06、SCN-08 的度量口径） | 部分 | 已实现 | 【沿用未复核】 |
| NFR-09 | 人工介入的质量：A1 决定包的一次裁决通过率、审阅时长、抽检误判率；不以「人工介入越少越好」为单一目标 | 未实现 | 已实现 | 【沿用未复核】 |
| NFR-10 | 新增文案多语言 | 待核实 | 已实现 | 【沿用未复核】 |
| NFR-11 | 每条需求可验收 | 未实现 | 已实现 | 本轮文档引入引用核验脚本【已实现待验】 |
| NFR-12 | 不伪造（PLT-08 的度量口径，不重复立条） | 已实现 | 已实现 | 【沿用未复核】 |
| NFR-13 | 队形成本倍数：合著队形的 token 与耗时相对主路径的倍数，不超过场景声明的上限 | 未实现 | 已实现 | 【沿用未复核】 |

## §4 本轮改动过的既有需求

下表登记本轮（2026-12-15 架构重构）落实或改动过的前版需求；前版 ID 语义不变，落实内容指向 §2 新增编号。FAL-10 与 DLV-05 的状态是两段式：本轮落实部分已验收，条目整体（含前版其余验收口径）沿用未复核，已列入 §5。

| 前版ID | 需求（截 40 字内） | 本轮落实内容 | 对应新增需求 | 证据 | 状态 |
|---|---|---|---|---|---|
| FAL-10 | 撤回与缺陷逃逸的级联 | 撤回持久对账与交付互锁 | WDR-01 至 WDR-05 | `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log` | 本轮落实部分【已验收】，整体【沿用未复核】 |
| DLV-05 | 缺陷影响与召回 | 召回持久请求与可靠消费 | RCL-01 至 RCL-05 | `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log` | 本轮落实部分【已验收】，整体【沿用未复核】 |
| FAL-12 | 运行中模型网关故障 | 重派原因带底层错误 | OBS-03 | `evidence/arch-refactor-20261216/test-runs/control-observability.log` | 【已实现待验】 |
| FAL-03 | 跑偏与循环检测 | 无进展上限可配置 | OBS-02 | `evidence/arch-refactor-20261216/test-runs/control-command-protocol.log` | 【已实现待验】 |
| RUN-03 | UNKNOWN 自动对账 | 效果不明不折叠、不明原因留痕 | CMD-03、OBS-01 | `evidence/arch-refactor-20261216/test-runs/control-command-protocol.log` | 【已实现待验】 |
| RUN-05 | 失败重试 | 重启后不重复执行 | CMD-10 | `evidence/arch-refactor-20261216/reports/run-live-w6-final.json` | 【已验收】 |
| STG-01 | 控制面 schema 版本阶梯 | 新增两处幂等阶梯 | WDR-01、RCL-01 | `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log` | 【已验收】 |
| STG-12 | 行级安全越权负测 | 命令表已登记行级安全、受限角色负测未做 | CMD-09 | 无 | 【未做】 |
| REL-05 | 回滚与紧急封禁 | 发布撤回按租户精确存储 | WDR-01 | `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log` | 本轮落实部分【已验收】 |
| PLT-02、NFR-03 | 单一写者 | writer 租约过期后接管（真实运行 S4） | ACC-01 | `evidence/arch-refactor-20261216/reports/run-live-w6-exit.json` | 【已验收】 |
| NFR-11 | 每条需求可验收 | 本文引用格式与核验脚本 | 全部 | `evidence/arch-refactor-20261216/test-runs/dev-standard.log` | 【已实现待验】 |
| ENG-01 | 冻结基线并提交当前工作树 | 全部改动仍未提交 | 无 | 无 | 【未做】 |
| ENG-02 | 文档收口 | 本轮新增两份文档，旧文档代际标注未做 | 无 | 无 | 【未做】 |

## §5 未满足需求与阻塞清单

§2 与 §4 中全部【未做】【阻塞】【沿用未复核】逐条列入；「需要什么」为解除条件。全表 16 项中 11 项来自 §2 新增条目、5 项来自 §4 登记的前版条目；解除任一事项后，应回到 §2/§4 对应行更新锚点与证据并改状态标签。

| 编号 | 事项 | 原因 | 需要什么 | 状态 |
|---|---|---|---|---|
| OWN-07 | 运行所有者异常的独立监督接管 | 实现检索零命中 | 实现独立于所有者进程的监护与接管回收路径并留证 | 【未做】 |
| TAD-06 | 生产代码不反向依赖测试目录 | `packages/platform-control/src/pg/isolated-test-target.ts:23` 存在 src 对 tests/ 的 import | 消除反向依赖或建立显式豁免机制 | 【未做】 |
| CMD-09 | 命令表租户行级安全与跨租户负测 | 行级安全目前仅声明性：51 张租户表已入清单，但 src 向租户表 INSERT 62 条仅 4 条带 org_id；审计链 `packages/platform-control/src/pg/pg-platform-store.ts:354` 对 audit_events FOR UPDATE 而 ec_control_writer 只有 select,insert（`packages/platform-control/pg/rls-policies.sql:203-205`）；`packages/platform-control/pg/rls-policies.sql:104` 补列无默认值、`packages/platform-control/pg/rls-policies.sql:109` with check 未收紧 | 补受限角色全链路（INSERT 带 org_id、审计链授权口径、with check 收紧）并补跨租户读写被拒负测 | 【未做】 |
| CMD-11 | 遗留共享合同路径三函数带租户条件 | 回收、死信、列表函数 WHERE 缺租户条件 | 三函数补租户条件并留证 | 【未做】 |
| FBR-01 | 知识反馈阈值自动撤销 | 既有机制沿用，本轮未复核 | 复核反馈账本与自动撤销开关证据 | 【沿用未复核】 |
| LOP-04 | 沉淀→治理验证激活→固定快照重启不漂移→下轮检索引用 | w5m：CAPTURE 已过，ACCEPT 失败（KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED，治理缺口 K-01/K-02/K-04），候选 e728b516-7f91-471f-8130-5060a28629b3 rev 1 未激活、待操作者裁定；R2 与检索引用未跑 | 解 K-01/K-02/K-04 治理缺口后由操作者经 ACC-09 入口裁定激活，并补 R2 与检索引用证据 | 【未做】 |
| LOP-05 | 对照无知识结果 | 未做 | 补有与无知识两轮对照证据 | 【未做】 |
| LOP-06 | 四插件全覆盖闭环 | dm-listing、dm-participants、dm-viz 无真实脱敏数据 | 补三个插件的真实脱敏项目与闭环证据 | 【阻塞】 |
| ACC-06 | 固定并发下规模与容量验收 | 未做 | 补并发规模与资源峰值有界证据 | 【未做】 |
| ACC-07 | 真实 UI 验收 | 未做 | 官方浏览器技能真测工作台 | 【未做】 |
| ACC-08 | 全量门禁通过 | 51/51 通过、EXIT=0（`evidence/arch-refactor-20261216/test-runs/verify-all-final.log`（:2847「EXIT=0」）） | 已完整跑完 | 【已验收】 |
| STG-12 | 行级安全越权负测（同 CMD-09） | 命令表 DDL 已登记，负测未做 | 受限角色跨租户越权负测 | 【未做】 |
| ENG-01 | 冻结基线并提交当前工作树 | 全部改动仍未提交 | 提交工作树并冻结基线 | 【未做】 |
| ENG-02 | 文档收口 | 本轮新增两份文档，旧文档代际标注未做 | 为旧文档补代际标注 | 【未做】 |
| FAL-10 | 撤回与缺陷逃逸级联（整体沿用部分） | 本轮落实撤回侧并已验收，整体未复核 | 全链路复核取证 | 【沿用未复核】 |
| DLV-05 | 缺陷影响与召回（整体沿用部分） | 本轮落实召回侧并已验收，整体未复核 | 全链路复核取证 | 【沿用未复核】 |

## 2026-12-17 需求增补

[五插件临床经验学习与验收用例](CLINICAL-LEARNING-IMPLEMENTATION-20261217.md) 补充 ORC-08、KNW-06、KNW-10、KNW-13、TRN-01 等条目的结构化纠正输入、拒绝条件、独立复核及下一次任务检索验证。原需求编号及历史验收状态保持不变。


## 2026-12-17 稽查入口更新

本次补充见[稽查资料索引](audit-20261217/00-Index.md)，涵盖208 项需求、57 项重构增补和独立工程验证的追溯关系。本页历史判断只适用于原基线。当前候选的工程复测和 AI 模拟评审均不能替代具名验收或发布批准。
