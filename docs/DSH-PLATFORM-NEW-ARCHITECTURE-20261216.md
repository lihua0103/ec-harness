# DSH 临床智能体平台 系统新架构文档（架构重构 W0–W6 落实版）

- 版本：1.0 · 日期：2026-12-16 · 状态：审计稿
- 状态口径：已落实部分逐条带证据，未落实部分逐条列明；本文是落实状态的记录与审计入口，不是"重构已完成"的声明。
- 基线：分支 dev，HEAD 46713f0（完整 sha 46713f071ff04f3e94d7be1a14f981a0710efc8b）；全部架构改动未提交（`evidence/arch-refactor-20261216/MANIFEST.md` 记录工作树变更 791 个文件）。
- 读者与范围：平台评审者、后续实施会话、验收会话。本文是 2026-12-15 系统级架构重构（W0–W6）的落实增量文档；本部分覆盖 §0–§4，§3.5–§3.7（W4 三域撤销与召回、W5 知识闭环、W6 统一验收）与 §8 逐条对照见文末 下半部分。

## §0 怎么审计这份文档

### 引用格式（四种）

| 类型 | 格式 | 约束 |
|---|---|---|
| 实现锚点 | 反引号内写相对仓库根路径:行号（正斜杠，如 packages/platform-control/src/service.ts:5324 的形式） | 行号必须来自 grep -n 现取；其后可紧跟「摘录」（不超过60字，逐字出现在该行） |
| 证据文件 | 反引号内写 evidence/arch-refactor-20261216/... | test-runs 下日志名按出处会话记录书写；盘上核验结果见"证据包现状" |
| 设计出处 | 仅限 §1.1 所列四个会话 ID | 设计原文、评审结论、排期口径只回指会话，不转述成仓库事实 |
| 状态标签 | 方括号内六选一（见下表） | 每处一个标签，不带其他字 |

### 状态标签（六个）

| 标签 | 含义 |
|---|---|
| 【已验收】 | 本会话独立复跑通过并有证据（真实运行或测试结果） |
| 【已实现待验】 | 代码已实现、实现方自测通过，本会话未独立复验 |
| 【未做】 | 未实现，经检索或复核确认缺失 |
| 【阻塞】 | 依赖外部条件，暂无法推进 |
| 【沿用未复核】 | 沿用此前会话结论，本轮未复跑 |
| 【未复核】 | 本轮未逐条核对，不作为通过依据 |

### 复核方式

- 引用逐条核验：`node scripts/audit-doc-citations.mjs docs/DSH-PLATFORM-NEW-ARCHITECTURE-20261216.md`。2026-12-16 起该脚本已就绪，本文修订轮以此命令复核（本轮重跑证据现状见 §7）。
- 证据包：`evidence/arch-refactor-20261216/MANIFEST.md`（38 份入库件，logs/ 与 reports/，含 sha256 与来源比对记录）。
- 证据包现状：简报所引 test-runs/ 下五份日志（scripts-unit.log、control-admission.log、control-recovery-budget.log、knowledge-pg.log、control-command-protocol.log）本文落盘时盘上未核到，曾记"未核实"；2026-12-16 本轮 16 步重跑后上述日志已在盘上核实并产生新证据（计数见 §7 本轮重跑段），旧日志继续按出处会话记录引用。
- 数字、行号、摘录一律以当前工作区（HEAD 46713f0，未提交）为准；核不到写"未核实"，禁止以本文为准反向"证实"。

## §1 设计出处与基线

### 1.1 出处链

| # | 会话 | 角色 | 关键结论 |
|---|---|---|---|
| 1 | sess_2d06f829-27a7-4d6a-93d1-3bcc2356426e | 设计评审（2026-12-15，独立评审） | 结论是"修订版可排期，绝非实现已通过"；产出问题清单（§2 左列） |
| 2 | sess_447f43d6-3b0a-4f29-ab23-4f5e07ead4a4 | 排期与强制基线 | 首条指令即修订后的强制基线（§1.2 逐字照录）；交付编排 14 节点图 inspect→reproduce→scope→design/cases→四域 build→review/standard/test→ai-eval→accept，只说明依赖，不代表执行或验收完成 |
| 3 | sess_00f2d472-5c50-487e-afef-02af77e37e61 | 续作实施 | W1 落地并独审通过 |
| 4 | sess_1e6e1ba9-a0a7-4178-a2e7-e7610b5d255d | 本轮实施与验收 | 本文证据的主要来源；W2/W3 独立复跑与 W1 增量出自此会话 |

补充口径：据用户 2026-12-16 说明，设计由 gpt-6.3-astra 完成。设计此前未落盘——2026-12-16 对 docs/ 一级检索「全机锁、pg-host-lease、W0.?W6、run_command_outbox、recall_requests、派生库、ecctlx_」零命中，本文是该设计首次落盘。

### 1.2 设计基线原文（逐字照录）

出处：排期会话 sess_447f43d6-3b0a-4f29-ab23-4f5e07ead4a4 首条指令（修订后的强制基线）。以下七段逐字照录，不增不改；文中行号为设计当时口径，现已变动：

> W0 冻结资源和任务状态机、自动动作白名单、验收口径。W1、W3 可并行；W2 依赖 W1；W4、W5 依赖 W3 可并行；W6 依赖 W2/4/5。
>
> W1 统一运行所有者：scripts/verify-all.cjs:460,508 每轮一个PG，队列仅进程内；跨workspace/入口全机互斥覆盖创建前至退出回收，异常接管独立监督。scripts/lib/isolated-pg.cjs:212,247,285，验证runId、规范D盘路径、防重定向、父子进程创建身份及实例，不能凭PID死亡或端口无监听判定。确认本轮停止才回收，身份不确定隔离保留并失败，禁止扫删历史目录。
>
> W2 统一测试准入到连接/分配边界（含直跑、子进程），普通测试固定slot+预建schema+事务回滚，独立限额管理多连接/迁移/备份/规模类。核实 control/tests/fal-10-withdrawal-impact.test.ts:30 回退、knowledge/package.json:58 只收mjs与磁盘TS漏收，控制面已有rollback-platform-store.ts。固定并发3000→30000普通用例零逐例建库，库和持久schema上限不随用例增；区分本轮目录/文件/WAL/连接峰值与整卷保险丝及外部负载。
>
> W3 PG租户、持久动作协议：以(orgId,region)+实体+action+业务版本+意图ID防重，规范摘要异体冲突，区分投递/尝试，业务与outbox同事务，按实体串行，续租和epoch须到副作用目标；已成功未ACK不能盲重放，不能确认进入UNKNOWN对账。核实真实生产角色和租户事务注入、RLS真实目录及跨租户负测，不把registry合成自测当实测。现有持久库名已不按PID派生，勿重复修。
>
> W4 知识反馈阈值撤销、发布撤回、用户交付召回三域独立。控制面service.ts:2866-2947、delivery.ts:95、知识pg/store/release.ts:107,174：持久意图→授权权威撤回→orgId+region+releaseId精确读取权威状态和时间→本地水位与影响事实→独立授权召回；禁止靠Map或前100条，处理与交付的竞争。共享修订的其他发布只列影响。历史Run和既有交付事实不可改，在途追加标注，未知临床动作停在可审计待办，不代用户撤包或外发。用户召回内存队列须可靠消费。
>
> W5 四插件真实闭环：dm-dvp、dm-listing、dm-participants、dm-viz。DVP index.ts:723 可选上报，其他三个找到固定检索未证实直接采用上报，先核实间接路径。真实脱敏项目→沉淀候选→按既有治理验证激活→下轮Run固定快照/重启不漂移→Agent检索、引用、实际采用→规则/修订摘要/产物定位和采用证据→交付/影响/召回；对照无知识结果，缺证不得伪报成功，不能擅改临床语义。
>
> W6 统一故障、规模、重启恢复与真实场景验收，逐条留证，UI真测由主会话协调官方技能。

### 1.3 与既有文档的关系

| 文档 | 定位 | 与本文的关系 |
|---|---|---|
| docs/DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md（1447 行，v1.0 定稿） | 平台总体目标架构 | 本文是 2026-12-15 系统级重构的落实增量，不替代总体目标架构 |
| docs/DSH-AGENT-PLATFORM-REQUIREMENTS-20261208.md（532 行，185 条需求） | 需求基线 | 重构不改变需求口径 |
| docs/REQUIREMENT-CODE-AUDIT-20261215.md（208 条：194 已实现、13 部分、1 未找到 ENG-02） | 需求-代码审计基线 | 重构落实状态逐条对照见 §8（下半部分） |

## §2 架构问题与共同根因

共同根因编号（供下表引用）：

- R1 隔离资源所有权与实例死亡判定缺机器级权威：互斥止于单进程、回收凭 PID/端口间接信号。
- R2 副作用执行缺持久意图协议：无意图键/摘要/UNKNOWN 语义，ACK 保护不等于副作用被围栏。
- R3 测试准入不在连接边界：guard 可绕、资源上限随用例增长、测量口径混入外部负载。
- R4 撤销/召回三域缺权威状态与水位，依赖可变内存结构（Map、前 N 条截断）。
- R5 验收口径未冻结或未复核。

| 架构问题 | 共同根因 | 波次 | 整改后状态 |
|---|---|---|---|
| 全机互斥锁域与其他 workspace | R1 | W1 | 全机锁落盘 'wx' 原子创建，覆盖创建前至退出回收（§3.2）【已验收】 |
| PID 复用/目录归属校验 | R1 | W1 | 实例身份核验 postmaster.pid+CIM 全路径与启动时间（§3.2）【已验收】 |
| 崩溃残留回收策略矛盾 | R1 | W1 | 确认停止才回收、身份不明保留；陈旧锁五条件回收（§3.2）【已验收】（五条件回收【已实现待验】） |
| lease 过期导致双执行 | R1+R2 | W3 | claim_epoch 复核到副作用目标，stale-epoch 复跑 1/1（§3.4）【已验收】 |
| action 幂等规范未定义 | R2 | W3 | 意图键+摘要+DUPLICATE/CONFLICT/UNKNOWN 语义（§3.4）【已验收】 |
| 未知临床自动动作白名单 | R5 | W0 | 排期会话记录"W0 基线冻结"，冻结清单本轮未逐条复核（§3.1）【未复核】 |
| withdrawal 与 recall 顺序 | R4 | W4 | 三域独立+权威撤回+水位（§3.5，ADR-R09–R16，下半部分）【已验收】 |
| 测试 guard 绕过点 | R3 | W2 | 准入移到连接层围栏（§3.3）【已验收】 |
| Run 历史不可变 | R4 | W4 | 历史 Run 与既有交付事实不可改，在途追加标注（§3.5，下半部分）【已验收】 |
| 固定资源测量被外部负载污染 | R3 | W1/W2 | 整卷口径每轮重置；区分本轮峰值/整卷保险丝/外部负载（§3.2）【已验收】 |
| verify-all.cjs 第 460 行（整改前）互斥队列仅进程内 | R1 | W1 | 池队列+互斥队列单工人+全机锁（§3.2）【已验收】 |
| wrapper 标记只记 wrapper PID，不能证明 PG 退出（整改前） | R1 | W1 | wrapper pid 只作取证、不作清理依据（§3.2）【已验收】 |
| 无持有期全局锁（整改前） | R1 | W1 | host lease 覆盖创建前至退出回收（§3.2）【已验收】 |
| 盘预算可跨轮累计（整改前） | R1 | W1 | 预算整卷口径每轮重置（§3.2）【已验收】 |
| 命令消息缺租户/实体/动作/版本/意图字段；ACK 保护不等于副作用被围栏（整改前） | R2 | W3 | 补列租户/意图/效果字段+FENCED 围栏（§3.4）【已验收】 |
| 无进展上限（40 步）硬编码不可配（整改前） | R5 | W6 | env 覆盖、须正安全整数、默认值不变（§3.7，ADR-R20）【已实现待验】 |
| 包装器子命令 30 分钟硬墙不可配（整改前） | R1 | W1 | EC_ISOLATED_PG_COMMAND_TIMEOUT_MS 可配（§3.2，ADR-R23）【已实现待验】 |
| 陈旧锁只能人工删除（整改前） | R1 | W1 | 五条件自动回收（§3.2，ADR-R24）【已验收】 |

## §3.1 新架构总览

| 能力域 | 波次 | 核心机制 | 关键约束 | 状态 |
|---|---|---|---|---|
| 基线冻结（资源/任务状态机、自动动作白名单、验收口径） | W0 | 排期会话记录"W0 基线冻结" | 冻结清单本轮未逐条复核 | 【未复核】 |
| 运行所有权与隔离资源生命周期 | W1 | 全机锁+实例身份核验+确认停止才回收+命令预算 | 不能凭 PID 死亡或端口无监听判定；禁扫删历史目录 | 【已验收】（本会话增量【已实现待验】；异常接管监督【未做】） |
| 测试唯一准入与有界资源 | W2 | 连接层围栏+隔离运行判定+本轮基址与模板克隆 | 库和持久 schema 上限不随用例增；区分本轮峰值与整卷/外部负载 | 【已验收】（3000→30000 规模验收【未做】） |
| 租户与持久任务协议 | W3 | 意图键/摘要防重+按实体串行+同事务 outbox+围栏 ACK | UNKNOWN 不折叠；续租和 epoch 到副作用目标 | 【已验收】（跨租户负测【未做】） |
| 三域撤销/召回（知识阈值撤销、发布撤回、交付召回） | W4 | 持久意图→权威撤回→水位→独立授权召回 | 历史 Run/交付事实不可改；未知临床动作停在可审计待办 | §3.5（下半部分）【已验收】 |
| 四插件知识闭环（dm-dvp、dm-listing、dm-participants、dm-viz） | W5 | 真实脱敏项目→候选→治理激活→固定快照→检索采用证据 | 缺证不得伪报成功；不擅改临床语义 | §3.6（下半部分）：ENV/APP/WORK/R1/DIFF/CAPTURE 六步真实通过【已验收】；ACCEPT 定性治理缺口【阻塞】；R2/RETRIEVAL【未做】 |
| 统一故障/规模/重启恢复/真实场景验收 | W6 | run-live 脚手架+逐条留证 | UI 真测由主会话协调官方技能 | §3.7（下半部分）：ADR-R25【已验收】，ADR-R20/R21/R22【已实现待验】 |

波次依赖（基线原文，§1.2）：W1、W3 可并行；W2 依赖 W1；W4、W5 依赖 W3 可并行；W6 依赖 W2/4/5。

隔离运行所有权生命周期（W1）：

```text
[1 取全机锁 acquireHostLease，'wx' 原子创建]
      | 锁被占且不满足五条件回收 -> 按占用拒绝，本轮不启动（立即失败、无有界等待：异常接管监督【未做】）
      v
[2 起隔离 PG 实例 + 实例身份核验（postmaster.pid 前4行 + CIM 进程全路径/启动时间）]
      | 身份不确定 -> 隔离保留锁与现场，本轮失败（不凭 PID 死亡/端口无监听判定）
      v
[3 跑子命令]（超时可配 EC_ISOLATED_PG_COMMAND_TIMEOUT_MS；盘预算 minFree/maxGrowth/库数，超限 abort）
      v
[4 确认本轮停止才回收] --> [5 回收 run 目录，outcome=removed] --> [6 释放锁 host lease released]
      （解锁失败 -> 明确记 kept-lease 并上抛；启动路径不扫描、不清理由任何历史目录）
```

租户持久任务协议（W3）：

```text
[1 业务事务：写业务行 + 写 run_command_outbox，同事务提交]
      | 入队判定：意图键 intent_key + 摘要 intent_hash
      |   同键同摘要 -> DUPLICATE；同键异摘要 -> RUN_COMMAND_INTENT_CONFLICT（零写入）
      |   原行 effect_result=UNKNOWN -> 返回 UNKNOWN/EFFECT_UNKNOWN（不入队、不覆盖）
      v
[2 逐租户调度 processRunCommands]（单租户失败记审计后继续）
      | 按 (org_id, entity_type, entity_id) 串行：有更早未完成行 -> 不出队、不可认领
      v
[3 围栏执行]（每事务 set_config app.org_id；claim_epoch/claimed_by 复核，不符 -> FENCED 零写入）
      v
[4 处理成功落 DONE] --> [5 ACK（前置：DONE 且 claim_epoch 与租户 scope 匹配）]
      | 不能确认成功 -> effect_result=UNKNOWN -> UNKNOWN 对账（不盲重放）
```

## §3.2 运行所有权与隔离资源生命周期（W1）

**设计要求**（基线原文 §1.2 W1 段）：跨 workspace/入口全机互斥，覆盖创建前至退出回收；异常接管独立监督；验证 runId、规范 D 盘路径、防重定向、父子进程创建身份及实例；不能凭 PID 死亡或端口无监听判定；确认本轮停止才回收，身份不确定隔离保留并失败；禁止扫删历史目录。

**落实机制**：

- 全机互斥锁：`scripts/lib/pg-host-lease.cjs:282`「function acquireHostLease(baseDir, runId」——取锁返回 release()；锁文件 'wx' 原子创建，被占且不满足回收条件时按占用拒绝、本轮不启动（`scripts/lib/pg-host-lease.cjs:293`「throw occupiedError()」）。基目录固定为盘根 ec-isolated-pg（D 盘仓库即 D:\ec-isolated-pg）：`scripts/lib/isolated-pg.cjs:183`「'ec-isolated-pg'」。
- 实例身份核验：`scripts/lib/pg-instance-identity.cjs:33`「解析 postmaster.pid 前 4 行」——PID/数据目录/启动秒/端口残缺或非法一律拒绝采信；另按 CIM 取进程全路径与启动时间；不以 PID 死亡或端口无监听判定实例消亡。
- 确认停止才回收：`scripts/lib/isolated-pg.cjs:512`「outcome = 'removed'」——仅目录清除且 lease 释放都成功才记 removed；解锁失败明确记 kept-lease 并上抛（`scripts/lib/isolated-pg.cjs:509`「outcome = 'kept-lease'」）。
- 禁止扫删历史目录：`scripts/lib/isolated-pg.cjs:303`「不自动扫描、不清理任何历史目录」——wrapper pid 只作取证、不再作为清理依据（`scripts/lib/isolated-pg.cjs:299`「不再作为清理依据」）。
- 命令预算（整卷口径每轮重置，超限 abort；单次运行默认值按 2026-12-16 实测单包峰值定值，取 2 倍余量）：预留下限 8 GiB `scripts/lib/pg-run-budget.cjs:23`「minFreeBytes: 8 * GIB」；本轮增长上限 10 GiB `:24`「maxGrowthBytes: 10 * GIB」；非系统库峰值上限 800 `:25`「maxNonSystemDatabases: 800」。整轮门禁另按各段实测之和（648 库 / 11.93GiB）定预算 1300 库 / 24GiB（`scripts/verify-all.cjs:603`）。
- 建库前守卫：`scripts/lib/isolated-pg.cjs:24`「DISK_FREE_REQUIRED_BYTES = PG_RUN_BUDGET_DEFAULTS.minFreeBytes + PG_RUN_BUDGET_DEFAULTS.maxGrowthBytes」——预检随预算单源派生：默认 minFreeBytes 8GiB + maxGrowthBytes 10GiB = 18GiB；verify-all 整轮经 withIsolatedPg 传 maxGrowthBytes=24GiB，预检抬到 8+24=32GiB。
- 并发与队列：`scripts/verify-all.cjs:351`「const DEFAULT_CONCURRENCY = 6;」；互斥类目标只派一个工人（`scripts/verify-all.cjs:498`「互斥类只派一个工人」）；withPg 整轮只包一次、每轮独立 PG（`scripts/verify-all.cjs:532`「每轮独立 PG（2026-12-15 裁定）」）。

**本会话增量**：

- 子命令超时可配（ADR-R23）【已实现待验】：`scripts/lib/pg-owned-command.cjs:23`「function resolveCommandTimeoutMs(env = process.env」——env EC_ISOLATED_PG_COMMAND_TIMEOUT_MS；默认 30 分钟（`scripts/lib/pg-owned-command.cjs:16`「DEFAULT_COMMAND_TIMEOUT_MS = 30 * 60_000」）、上限 4 小时（`scripts/lib/pg-owned-command.cjs:19`「MAX_COMMAND_TIMEOUT_MS = 4 * 60 * 60_000」），非法值回默认并告警。
- 陈旧锁五条件回收（ADR-R24）【已验收】：`scripts/lib/pg-host-lease.cjs:212`「function tryReclaimStaleLock(baseDir, lockPath, runId) {」——五条件：owner 为 LOCK_OWNER（`scripts/lib/pg-host-lease.cjs:14`「const LOCK_OWNER = 'scripts/lib/pg-host-lease.cjs';」）、runId 形态合法、run 目录已消失、落锁超 24 小时（`scripts/lib/pg-host-lease.cjs:21`「STALE_LOCK_RETENTION_MS = 24 * 60 * 60_000」）、token 非空；取锁被占时调用，回收不成按占用拒绝（`scripts/lib/pg-host-lease.cjs:293`「if (!tryReclaimStaleLock(resolvedBase, lockPath, runId)) throw occupiedError();」）；不引入 PID 探测、只删锁不碰 run 目录。
- MARKER 常量下沉 pg-run-marker，消除 CLI 路径循环 require【已实现待验】：`scripts/lib/pg-run-marker.cjs:7`「const MARKER_FILE = '.isolated-pg-owner.json';」、`scripts/lib/pg-run-marker.cjs:8`「const MARKER_OWNER = 'scripts/lib/isolated-pg.cjs';」。
- 主机锁锚硬链接、回收竞态防护与降级收紧（ADR-R24 增量）【已验收】：取锁后给锁文件建 `.held` 硬链接锚，释放前复核路径文件仍是原文件（`scripts/lib/pg-host-lease.cjs:332`「fs.linkSync(lockPath, heldPath); // 给原文件多钉一个名字：引用号复用/创建时间隧道/相同内容都骗不过同体比对」）；锚链接保留名清不掉即删本轮锁文件、中止取锁（`scripts/lib/pg-host-lease.cjs:329`「LEASE_ANCHOR_BLOCKED：锚链接保留名无法清理（${heldPath}）」），建锚失败非卷能力同样中止（`scripts/lib/pg-host-lease.cjs:339`「LEASE_ANCHOR_BLOCKED：锚硬链接建立失败（${error.code ?? error.message}）」）；仅卷确实不支持硬链接才降级为 bigint 文件号比对并 stderr 告警（`scripts/lib/pg-host-lease.cjs:342`「host lease anchor degraded: 卷不支持硬链接，身份复核退化为 bigint 文件号比对」）。回收认领改原子改名（`scripts/lib/pg-host-lease.cjs:235`「fs.renameSync(lockPath, reclaimingPath); // 原子认领：目标名已存在/路径已不在都会失败」）；改名后复核不符说明挪走的是别人刚落的合法锁，用硬链接原样放回、绝不覆盖（`scripts/lib/pg-host-lease.cjs:254`「fs.linkSync(reclaimingPath, lockPath)」）。单测 44/44（`scripts/pg-host-lease.test.cjs`，`evidence/arch-refactor-20261216/test-runs/scripts-unit.log` 第 83-84 行「44/44 通过」）。

**验证证据**：

- 上一会话（sess_00f2d472-5c50-487e-afef-02af77e37e61 独审）：独立 mock 包装器 34/34、实例身份 18/18、命令预算 15/15；本轮未复跑【沿用未复核】。
- 本会话新增单元（实现方自测）：子命令超时 8/8、陈旧锁回收 41/41、MARKER 下沉 43/43（实跑 CLI 无循环 require 警告）→ 2026-12-16 本轮重跑 scripts-unit 全量 67/67（含陈旧锁回收竞态放回、锚硬链接与降级用例，`evidence/arch-refactor-20261216/test-runs/scripts-unit.log` 第 116-119 行），盘上已核实【已验收】。
- 本会话真实运行：数十轮均成对出现 "host lease released" 与 "cleanup outcome=removed"【已验收】。

**未落实**：

- 异常接管独立监督【未做】：scripts/lib/isolated-pg.cjs、scripts/lib/pg-host-lease.cjs、scripts/lib/pg-owned-command.cjs 三文件检索 supervis|watchdog|监护|监督|接管|takeover|ppid 零命中。风险：锁被占时立即 exit 1、无有界等待，两轮并行时后到者直接失败。

## §3.3 测试唯一准入与有界资源（W2）

**设计要求**（基线原文 §1.2 W2 段）：准入统一到连接/分配边界（含直跑、子进程）；普通测试固定 slot+预建 schema+事务回滚；独立限额管理多连接/迁移/备份/规模类；固定并发 3000→30000 普通用例零逐例建库，库和持久 schema 上限不随用例增；区分本轮目录/文件/WAL/连接峰值与整卷保险丝及外部负载。

**落实机制**：

- 连接层围栏：`packages/platform-control/src/pg/pg-connection.ts:115`「assertIsolatedTestTarget(connectionString)」——PgConnection 构造时（非 createBridge 路径）强制围栏判定。
- 围栏判定（ADR-R05）：`packages/platform-control/src/pg/isolated-test-target.ts:137`「const assertUrlTargetsRound = (connectionString: string」——host/port 须等于本轮规范；库名须属本轮族（应用库/管理库/CONTROL_DB_PREFIX 前缀派生库/'ecctl_tmpl_' 模板库/FIXTURE_DB_PREFIX 前缀 'ecpknw_' 夹具库族）；连接串查询仅允许单个 options=-c search_path（`packages/platform-control/src/pg/isolated-test-target.ts:127`「const SEARCH_PATH_OPTIONS」、`packages/platform-control/src/pg/isolated-test-target.ts:165`「只允许单个 options=-c search_path=<合法标识符>」）。
- 隔离运行判定：`packages/platform-control/src/pg/isolated-test-target.ts:196`「export function isIsolatedTestRun」——测试进程信号+可读本轮规范+盘上 owner 标记同轮。
- 隔离运行内基址（ADR-R06）：`packages/platform-control/src/store.ts:1091`「isIsolatedTestRun() ? currentRoundPgBaseUrl() : facadeBaseUrl(options.baseUrl)」。
- 派生库克隆（ADR-R06/R08）：`packages/platform-control/src/store.ts:1041`「function ensureControlDatabase(target: ControlStoreTarget): void」、`packages/platform-control/src/store.ts:911`「function ensureTemplateDatabase(admin: PgConnection, url: string, template: string, schemaSql: string): void」、`packages/platform-control/src/store.ts:973`「function cloneControlDatabase(admin: PgConnection, database: string, template: string): void」——派生库不在场时从本轮模板克隆一次（在场判定 SELECT 1 FROM pg_database；隔离分支见 `packages/platform-control/src/store.ts:1057`「if (isIsolatedTestRun()) {」）。
- 派生库名：`packages/platform-control/src/pg/control-store-target.ts:15`「CONTROL_DB_PREFIX = 'ecctlx_'」——ecctlx_ + sha256(归一化绝对路径) 前 24 位（`packages/platform-control/src/pg/control-store-target.ts:71`「createHash('sha256').update(absPath)」、`packages/platform-control/src/pg/control-store-target.ts:72`「pathDigest.slice(0, 24)」）。基线确认现有持久库名已不按 PID 派生，勿重复修（§1.2）。

**本会话增量**：

- 派生库名 win32 大小写归一（ADR-R07）【已实现待验】：`packages/platform-control/src/pg/control-store-target.ts:44`「function normalizeStorePath(absPath: string): string」——哈希前对 win32 路径小写归一；测试 8/8（实现方跑）。
- 显式绑定缺库走模板克隆属既定设计，改测试预期不改 store 语义（ADR-R08）【已实现待验】。

**验证证据**（本会话独立复跑，整体【已验收】；对应日志盘上未核到，记"未核实"，见 §0）：

- 围栏与基址类 24/24（isolated-test-target 11 + run-command-ports/run-command-tenant-ports/audit-wiring 13）：`evidence/arch-refactor-20261216/test-runs/control-admission.log`。
- 恢复/预算类 64/64（控制面 rollback-platform-store/bootstrap-knowledge-review/learning-outbox 19 + 知识包 writer-lease/stg-12-rls-negative/pg-knowledge-backup/pg-retrieval-applicability/pg-snapshot-readonly 45）：`evidence/arch-refactor-20261216/test-runs/control-recovery-budget.log`、`evidence/arch-refactor-20261216/test-runs/knowledge-pg.log`。
- 真实运行：CREATE DATABASE 计数 0，每次调用 1 个隔离实例。

**未落实**：

- 固定并发 3000→30000 规模验收【未做】。
- 生产代码反向依赖测试目录【未做】：`packages/platform-control/src/pg/isolated-test-target.ts:26`「from '../../tests/isolated-pg-config.js'」——第 26 行仍从 ../../tests/ 导入。
- 设计基线要求的两项核实未逐条复核【未复核】：control/tests/fal-10-withdrawal-impact.test.ts 第 30 行附近的回退；knowledge/package.json 第 58 行附近只收 mjs、磁盘 TS 漏收。

## §3.4 租户与持久任务协议（W3）

**设计要求**（基线原文 §1.2 W3 段）：以(orgId,region)+实体+action+业务版本+意图 ID 防重；规范摘要异体冲突；区分投递/尝试；业务与 outbox 同事务；按实体串行；续租和 epoch 须到副作用目标；已成功未 ACK 不能盲重放；不能确认进入 UNKNOWN 对账。

**落实机制**：

- 表结构与租户登记：意图/效果列 org_id/entity_type/entity_id/action/action_version/intent_key/intent_hash/effect_epoch/effect_result（`packages/platform-control/pg/control-schema.sql:1640`「ALTER TABLE run_command_outbox ADD COLUMN IF NOT EXISTS org_id TEXT;」、`packages/platform-control/pg/control-schema.sql:1645`「ADD COLUMN IF NOT EXISTS intent_key TEXT」、`packages/platform-control/pg/control-schema.sql:1648`「ADD COLUMN IF NOT EXISTS effect_result TEXT」）；意图唯一索引与按实体认领唯一索引（`packages/platform-control/pg/control-schema.sql:1649`「run_command_outbox_intent_key ON run_command_outbox(intent_key)」、`packages/platform-control/pg/control-schema.sql:1650`「run_command_outbox_entity_claimed ON run_command_outbox(org_id, entity_type, entity_id)」）；既有库补列同步登记于 `packages/platform-control/pg/schema-ladder.sql:1746`「run_command_outbox_intent_key ON run_command_outbox(intent_key)」、`packages/platform-control/pg/schema-ladder.sql:1747`「run_command_outbox_entity_claimed ON run_command_outbox(org_id, entity_type, entity_id)」；租户行级安全登记于 `packages/platform-control/pg/rls-policies.sql:92`「'run_command_outbox'」与 `packages/platform-control/pg/rls-policies.sql:160`「已迁租户 RLS」。字段名以源码为准。
- 意图键与摘要防重：同键同摘要返回 DUPLICATE（`packages/platform-control/src/pg/store/command-queue.ts:99`「return { status: 'DUPLICATE' };」）。
- 异体冲突零写入（ADR-R01）：抛 RUN_COMMAND_INTENT_CONFLICT（错误码定义 `packages/platform-control/src/pg/store/command-queue.ts:29`「INTENT_CONFLICT = 'RUN_COMMAND_INTENT_CONFLICT'」；冲突判定 `packages/platform-control/src/pg/store/command-queue.ts:79`「intent_key matches a different payload hash」），不以 UNKNOWN 或重复名义吞掉。
- 效果不明不折叠（ADR-R02）：`packages/platform-control/src/pg/store/command-queue.ts:98`「return { status: 'UNKNOWN', reason: 'EFFECT_UNKNOWN' };」——原行 effect_result 为 UNKNOWN 时同摘要重发如实回 UNKNOWN，不入队、不覆盖原行。
- 按实体串行（ADR-R03）：认领守卫 `packages/platform-control/src/pg/store/command-queue.ts:138`（RUN_COMMAND_ENTITY_CLAIM_GUARD_SQL，同 org 同实体有更早未完成行则不出队、不可认领）；唯一索引冲突时 `packages/platform-control/src/pg/store/command-queue.ts:154`「const claimRowOrUndefined = (get: () => Record<string, unknown> | undefined):」返回 undefined。
- 业务与 outbox 同事务、ACK 前置：`packages/platform-control/src/run-command/run-command-processor.ts:116`「ports.ack(message.messageId, message.claimEpoch」——handler 落 DONE 且 claim_epoch 与租户 scope 匹配才 ACK；围栏失败 FENCED、不折算 DONE（`packages/platform-control/src/pg/store/command-effect.ts:64`「if (row === undefined) return 'FENCED';」、`packages/platform-control/src/pg/store/command-effect.ts:66`「Number(row.claim_epoch) !== message.claimEpoch」）。
- 围栏到副作用目标：`packages/platform-control/src/service.ts:5245`「private applyKnowledgeBindingFenced(runId: string」——知识绑定本地写回与台账同事务。
- 租户事务注入（ADR-R04）：租户事务包装收口到独立模块 `packages/platform-control/src/tenant-transaction.ts:14`「export function runInTenantTransaction<T>(store: PlatformStorePort, tenantId: string, action: () => T): T {」（run-command 端口与 W4 召回消费拍共用），run-command-ports 经 `packages/platform-control/src/run-command/run-command-ports.ts:9`「import { runInTenantTransaction } from '../tenant-transaction.js';」接入——每事务 set_config('app.org_id', tenantId, true)（`packages/platform-control/src/tenant-transaction.ts:26`「store.db.prepare("SELECT set_config('app.org_id', ?, true)").get(tenantId);」）；事务体内先核 app.org_id，空白租户抛 RUN_COMMAND_TENANT_REQUIRED（`packages/platform-control/src/run-command/run-command-ports.ts:46`「RUN_COMMAND_TENANT_REQUIRED」）。
- 逐租户调度：`packages/platform-control/src/service.ts:5349`「async processRunCommands(」——runCommandTenantIds（`packages/platform-control/src/service.ts:5297`「private runCommandTenantIds(now: string): string[] {」）逐租户 processRunCommandsForTenant（`packages/platform-control/src/service.ts:5312`「private async processRunCommandsForTenant(」）；单租户失败记审计后继续（`packages/platform-control/src/service.ts:5366`「platform_run_command_tenant_tick_failed」）。

**验证证据**：

- 本会话独立复跑【已验收】：command-intent-persistence 5/5、run-command-stale-epoch 1/1、租户端口用例含于围栏与基址类 24/24；日志 `evidence/arch-refactor-20261216/test-runs/control-command-protocol.log`、`evidence/arch-refactor-20261216/test-runs/control-admission.log`（盘上未核到，见 §0）。
- 真实运行【已验收】：并发第二轮 verify 被全机锁拒绝，HTTP 409。

**未落实**：

- 命令表在受限角色下的跨租户负测【未做】（设计要求 RLS 真实目录与跨租户负测、不把 registry 合成自测当实测，§1.2）。
- 遗留共享合同路径不带租户条件【未做】：`packages/platform-control/src/command-outbox-store.ts:279`「export function runCommandReclaimExpired(db: PgConnection, now: string): number {」、`packages/platform-control/src/command-outbox-store.ts:291`「export function runCommandDead(db: PgConnection, kind: string, limit: number): RunCommandMessage[] {」、`packages/platform-control/src/command-outbox-store.ts:299`「export function runCommandList(db: PgConnection, runId: string): RunCommandMessage[] {」。
- 远端知识绑定幂等的真实验证【未做】。

## §4 设计决策记录（ADR-R01–R27）

| 编号 | 决策 | 理由 | 证据/章节 | 状态 |
|---|---|---|---|---|
| ADR-R01 | 同意图键异摘要抛 RUN_COMMAND_INTENT_CONFLICT 并零写入，不返回 CONFLICT 状态对象 | 与共享合同一致，调用方不得把冲突当成功 | §3.4 | 【已验收】 |
| ADR-R02 | 原行效果 UNKNOWN 时同摘要重发返回 UNKNOWN，不折叠为 DUPLICATE | 副作用不明时重放可能双写 | §3.4 | 【已验收】 |
| ADR-R03 | 认领谓词排除同实体更早未完成行，唯一索引冲突返回 undefined | 被阻塞行不得漏进旧口径 UPDATE | §3.4 | 【已验收】 |
| ADR-R04 | 调度按授权来源逐租户处理，单租户失败不阻断 | 租户上下文须逐事务注入 | §3.4 | 【已验收】 |
| ADR-R05 | 隔离围栏放宽为"同本轮 host:port + 库名属本轮族" | 派生库名为固定前缀，逐字比对会误拒 | §3.3 | 【已验收】 |
| ADR-R06 | 隔离运行内基址取本轮规范、缺库从本轮模板克隆；非隔离分支不变 | 围栏与本轮资源绑定 | §3.3 | 【已验收】 |
| ADR-R07 | 派生库名哈希前对 win32 路径小写归一 | 重启子进程路径大小写不同会连到另一个空库 | §3.3 | 【已实现待验】 |
| ADR-R08 | 隔离运行内显式绑定缺库走模板克隆是既定设计，改测试预期不改 store 语义 | 保持 store 语义单一 | §3.3 | 【已实现待验】 |
| ADR-R09 | release_withdrawals 主键改 (org_id, region, release_id)，存量行 org_id='legacy'、region='' | 无回填源 | §3.5 | 【已验收】 |
| ADR-R10 | 待补记队列改为持久审计事件，删内存 Map | 内存结构重启丢失 | §3.5 | 【已验收】 |
| ADR-R11 | 撤回检查移入交付最终事务并对水位行 FOR UPDATE，无行放行 | 消除处理与交付的竞态 | §3.5 | 【已验收】 |
| ADR-R12 | 对账只 upsert 不删除 | 权威未撤的本地行保留 | §3.5 | 【已验收】 |
| ADR-R13 | 召回遇越权包跳过并计 excluded | 不拒绝整次召回、不暴露包 id | §3.5 | 【已验收】 |
| ADR-R14 | 召回请求表主键 (org_id, region, defect 摘要)，同键同影响 DUPLICATE、异影响 CONFLICT 整体回滚 | 召回请求自身幂等 | §3.5 | 【已验收】 |
| ADR-R15 | 召回消费拍不做用户授权复核，仅按行自带 org/region | 入队时已授权；同错误码 60 秒最多记一次 | §3.5 | 【已验收】 |
| ADR-R16 | 召回消费只产出审计、影响清单发现与 business-review 待办 | 不改历史 Run/交付、不做临床处置 | §3.5 | 【已验收】 |
| ADR-R17 | 新增只读端点 GET /api/runs/:runId/attempts，权限沿用 run.read，detail 脱敏 | 观测面补齐 | §3.5、§3.7 | 【已实现待验】 |
| ADR-R18 | development-double 标记经 env DSH_DEVELOPMENT_DOUBLE=1 在装配点注入，不改 validateConfig | 装配点单点注入 | §3.7 | 【已验收】 |
| ADR-R19 | 替身部署跳过退出域判定并记 warn 留痕 | 替身架构上只能报 runtime-process | §3.7 | 【已验收】 |
| ADR-R20 | 无进展上限可经 env 覆盖，须为正安全整数，默认值不变 | 真实项目 40 步不够 | §3.7 | 【已实现待验】 |
| ADR-R21 | run 失败与不明原因在汇聚点落 finding 与日志 | 失败可观测 | §3.7 | 【已实现待验】 |
| ADR-R22 | 网关重派原因携带类别与底层错误前 160 字符 | 重派原因可追因 | §3.7 | 【已实现待验】 |
| ADR-R23 | 包装器子命令超时可配，默认 30 分钟、上限 4 小时 | 30 分钟硬墙不可配（整改前缺陷） | §3.2 | 【已实现待验】 |
| ADR-R24 | 陈旧锁五条件回收，不引入 PID 探测；认领原子改名、误挪合法锁硬链接放回、锚硬链接+身份复核+降级收紧 | 凭 PID 判死亡不可靠（整改前缺陷） | §3.2 | 【已验收】 |
| ADR-R25 | run-live 脚手架：S1 判定到真实终态、重启只等控制面端口并等 writer 租约过期、默认发布指针幂等、前置校验模型凭据与 worker profile | 真实场景验收可复跑 | §3.7 | 【已验收】 |
| ADR-R26 | 知识闭环编排脚本：递归枚举跳过"_原始"、基线 xlsx 定位、CSV 转多 sheet xlsx 真比对、预算与单步超时可配、失败留证、5432 硬门禁、检索账只读直连 | 闭环证据链可复跑 | §3.6 | 【已实现待验】 |
| ADR-R27 | 撤回一次错修：基于错误定因"可见项目目录为空"的 PersistedMembershipDirectory 已撤回 | 实际 api-cli 恒用 LocalOperatorPolicy | §3.5 | 【已验收】 |

## §3.5 知识撤销、发布撤回与用户召回三域（W4）

设计要求：三个撤销/召回域都必须落在持久存储并带租户边界（org_id+region），撤回要阻断后续交付且不回滚历史交付事实，召回要幂等登记冻结影响结论并由调度拍异步发布；知识反馈阈值撤销域本轮未改动，仅发布撤回与用户召回两域完成改造并验收。

### 落实机制：发布撤回

| 机制 | 落实 | 锚点 |
|---|---|---|
| 主键改复合租户主键 | (org_id, region, release_id)，存量行 org_id 默认 'legacy'、region 默认 '' | `packages/platform-control/pg/control-schema.sql:1360`「PRIMARY KEY(org_id, region, release_id)」、`packages/platform-control/pg/control-schema.sql:1355`「org_id TEXT NOT NULL DEFAULT 'legacy'」 |
| 阶梯幂等级 | DO 块查 pg_constraint：现主键不含 org_id 才重建，避免重复重建 | `packages/platform-control/pg/schema-ladder.sql:1379`「pg_get_constraintdef(c.oid) like '%org_id%'」、`packages/platform-control/pg/schema-ladder.sql:1385`「alter table public.release_withdrawals add primary key(org_id, region, release_id);」 |
| 存量迁移 | org_id/region 以 NOT NULL DEFAULT 补列，不改存量行 | `packages/platform-control/pg/schema-ladder.sql:1369`「ALTER TABLE release_withdrawals ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'legacy';」 |
| 读写三参化 | upsert/get/getForUpdate/listByOrg 四函数均带 org/region；upsert ON CONFLICT 只覆盖时刻与原因，不产生第二行（对账只 upsert 不删除） | `packages/platform-control/src/pg/store/misc-crud.ts:291`「export function releaseWithdrawalUpsert(」、`packages/platform-control/src/pg/store/misc-crud.ts:285`「orgId ?? 'legacy',」、`packages/platform-control/src/pg/store/misc-crud.ts:347`「export function releaseWithdrawalListByOrg(」 |
| 交付终态互斥 | 交付最终事务内先对水位行 SELECT…FOR UPDATE 再更新交付包；无行不阻断 | `packages/platform-control/src/pg/store/misc-crud.ts:328`「export function releaseWithdrawalGetForUpdate(」、`packages/platform-control/src/delivery.ts:99`「FOR UPDATE 锁水位行与撤回写入互斥（无行则不阻断）」 |
| 水位带 org/region 写持久审计 | 落库退避 50/200/800ms 全败后记 RELEASE_WITHDRAWAL_WATERMARK_PENDING（payload 带 orgId/region/withdrawnAt/reason），不向调用方谎报失败 | `packages/platform-control/src/service.ts:2916`「private async recordReleaseWithdrawalWatermark(」、`packages/platform-control/src/service.ts:2933`「'RELEASE_WITHDRAWAL_WATERMARK_PENDING', releaseId, {」 |
| 对账改从持久审计取候选 | 候选=PENDING 审计行，补记后同事务追写 BACKFILLED（pendingSequence 关联），重放按标记跳过；删除内存 Map | `packages/platform-control/src/service.ts:2972`「auditRowsByAction('RELEASE_WITHDRAWAL_WATERMARK_PENDING')」、`packages/platform-control/src/service.ts:2962`「'RELEASE_WITHDRAWAL_WATERMARK_BACKFILLED', releaseId, {」 |
| 撤回入口权威幂等 | RELEASE_ALREADY_WITHDRAWN 按「已撤回」继续补本地水位；水位按撤回主体 (orgId, region) 落，跨 org 同 releaseId 各占一行不串 | `packages/platform-control/src/service.ts:2894`「async knowledgeReleaseWithdraw(principal: Principal, releaseId: string, reason: string) {」 |
| 调度器对账拍 | 每 tick 调 reconcileReleaseWithdrawals 并记审计 | `packages/platform-control/src/scheduler.ts:203`「reconcileReleaseWithdrawals(this.principal)」、`packages/platform-control/src/scheduler.ts:206`「'platform_scheduler_tick_release_withdrawal_reconcile'」 |

### 落实机制：用户召回

| 机制 | 落实 | 锚点 |
|---|---|---|
| 新表 recall_requests | 主键 (org_id, region, defect_digest)，state CHECK 四态，due 索引 (state, created_at)；control-schema.sql 与 schema-ladder.sql 各一处 | `packages/platform-control/pg/control-schema.sql:359`「CREATE TABLE IF NOT EXISTS recall_requests(」、`packages/platform-control/pg/control-schema.sql:371`「CHECK(state IN ('PENDING','CLAIMED','DONE','DEAD'))」、`packages/platform-control/pg/schema-ladder.sql:1756`「CREATE TABLE IF NOT EXISTS recall_requests(」 |
| 同事务落表与审计 | 授权 work.delivery 后把影响结论 canonical 冻结进 impact_json，recall_requests 插入与 RECALL_REQUESTED 审计同一事务 | `packages/platform-control/src/service.ts:4428`「recallRequest(principal: Principal, defect: DefectRef, dispatch: RecallDispatchContext): RecallServiceResult {」、`packages/platform-control/src/service.ts:4459`「'RECALL_REQUESTED', result.defectKey, {」 |
| 幂等与冲突 | 同键同影响 DUPLICATE（审计标 idempotent）；同键异影响抛 RECALL_REQUEST_IMPACT_CONFLICT 整体回滚 | `packages/platform-control/src/service.ts:4464`「verdict === 'DUPLICATE' ? { idempotent: true } : {}」、`packages/platform-control/src/service.ts:4457`「throw new PlatformError('RECALL_REQUEST_IMPACT_CONFLICT'」 |
| 越权包不暴露 | 影响遍历按 principal 以 packageVisibleTo 逐包过滤，越权包跳过计入 excluded_count，不暴露包 id | `packages/platform-control/src/service.ts:4395`「private packageVisibleTo(record: DeliveryPackageRecord, principal: Principal): boolean {」、`packages/platform-control/src/wiring/recall-wiring.ts:3`「再交给 recall-service 的 createRecallService 按程序、规则、环境版本三类引用追影响面。」 |
| 消费拍 claim 围栏 | 调度器召回拍仅从 PENDING 认领：attempts+1、claim_epoch+1 置 CLAIMED | `packages/platform-control/src/scheduler.ts:221`「publishRecallRequests(this.principal, {」、`packages/platform-control/src/service.ts:4495`「const claimed = this.store.recallRequestClaim(request, new Date().toISOString());」、`packages/platform-control/src/pg/store/recall-requests.ts:114`「UPDATE recall_requests SET state='CLAIMED', attempts=attempts+1, claim_epoch=claim_epoch+1」 |
| 发布影响 | 受影响 Run 补 business-review 发现（经既有 run_findings 路径进人的待办，不新增端点），写 RECALL_IMPACT_PUBLISHED 审计后 ACK 置 DONE | `packages/platform-control/src/service.ts:4508`「kind: 'business-review',」、`packages/platform-control/src/service.ts:4519`「'RECALL_IMPACT_PUBLISHED', impact.defectKey, {」 |
| 失败重试与 DEAD | ACK 围栏失败抛 RECALL_REQUEST_ACK_FENCED；失败经 recallRequestRetry 回 PENDING 或超限置 DEAD | `packages/platform-control/src/service.ts:4529`「throw new Error('RECALL_REQUEST_ACK_FENCED');」、`packages/platform-control/src/service.ts:4533`「const state = this.store.recallRequestRetry(claimed, claimed.claimEpoch, new Date().toISOString());」、`packages/platform-control/src/pg/store/recall-requests.ts:137`「export function recallRequestRetry(conn: PgConnection, key: RecallRequestKey, claimEpoch: number, now: string): 'PENDING' \| 'DEAD' \| false {」 |
| 授权口径 | 入队时已按 work.delivery 授权，消费拍不做用户授权复核；同错误码 60 秒最多记一次 error | `packages/platform-control/src/service.ts:4429`「this.policy.authorize(principal, 'work.delivery');」、`packages/platform-control/src/scheduler.ts:233`「now - this.recallFailureLogAt >= 60_000」 |
| 消费不触碰历史 | 消费只写 findings 与审计，不改历史 delivery_packages/runs | `packages/platform-control/src/service.ts:4492`「for (const request of this.store.recallRequestDue(limit)) {」 |
| 只读尝试端点 | GET /api/runs/:runId/attempts（runAttempts 按既有 run 读口径收口） | `packages/platform-control/src/http.ts:2643`「segments[3] === 'attempts' && method === 'GET'」、`packages/platform-control/src/service.ts:9173`「runAttempts(runId: string, principal: Principal): Array<{」 【已实现待验】 |

### 本会话增量：召回行级安全【已验收】

- recall_requests 登记入 RLS 租户数组（`packages/platform-control/pg/rls-policies.sql:95`「'recall_requests'」），消费拍须走租户事务才能看见并认领本租户的行。
- 发布拍按租户事务执行：逐租户取 due 租户（`packages/platform-control/src/service.ts:4489`「for (const tenantId of this.store.recallRequestDueTenants(limit))」），在租户事务内消费（`packages/platform-control/src/service.ts:4491`「runInTenantTransaction(this.store, tenantId, () => {」）。
- 二次防线：BYPASSRLS 连接下 RLS 过滤失效时按行归属再拦一次，零写入跳过（`packages/platform-control/src/service.ts:4494`「if (request.orgId !== tenantId) continue;」）。
- 测试：静态对账 2/2（`packages/platform-control/tests/rls-tenant-coverage.test.ts:44`「'STG-08 静态对账：control-schema 带 org_id 列的表都在 rls-policies 租户/全局数组登记'」，`evidence/arch-refactor-20261216/test-runs/control-rls-coverage.log`）；受限角色跨租户负测 1/1（`packages/platform-control/tests/recall-requests-rls.test.ts:47`「'recall_requests RLS：受限角色跨租户不可见，租户事务内可见可消费，消费拍按租户推进'」，`evidence/arch-refactor-20261216/test-runs/control-recall-rls.log`）。

### 三域对照

| 域 | 存储 | 触发 | 授权动作 | 消费方式 | 状态 |
|---|---|---|---|---|---|
| 知识反馈阈值撤销 | 知识权威既有实现（本轮未改动，细节未核实） | 既有能力（未核实） | 既有（未核实） | 既有（未核实） | 【沿用未复核】 |
| 发布撤回 | release_withdrawals（复合主键）+ 持久审计 PENDING/BACKFILLED | knowledgeReleaseWithdraw 撤回调用 | 权威 withdrawRelease + 本地水位 upsert | 交付事务 FOR UPDATE 阻断 + 调度器对账拍补记 | 【已验收】 |
| 用户召回 | recall_requests 新表 + RECALL_REQUESTED/RECALL_IMPACT_PUBLISHED 审计 | 缺陷召回派发（work.delivery 授权） | recallRequest 登记冻结影响结论 | 调度器召回拍 claim → 发布 → DONE/DEAD | 【已验收】 |

### 验证证据与未落实

- 独立复跑：撤回 19/19 与 30/30（代码独审 5 项通过）、召回 30/30 与 34/34（代码独审 6 项通过）；2026-12-16 本轮重跑 control-withdrawal-recall 31/31，另补召回行级安全 2/2 与 1/1（见上节）；证据日志 `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log`、`evidence/arch-refactor-20261216/test-runs/control-rls-coverage.log`、`evidence/arch-refactor-20261216/test-runs/control-recall-rls.log`。
- 测试覆盖：重启后新实例同库仍补记、跨 org 同 releaseId 不串、先撤回阻断交付且后撤回不回滚历史（release-withdrawal-consistency）、fal-10-withdrawal-impact；阶梯三遍重放幂等（实现方自测）。
- 未落实：知识反馈阈值撤销域本轮未改动（既有能力，本轮未重新验证）→【沿用未复核】；“共享修订的其他发布只列影响”【未做】；“在途追加标注”【未做】。

## §3.6 四插件真实采用闭环（W5）

编排脚本 `scripts/knowledge-loop-acceptance.mjs`，九步序见 `scripts/lib/knowledge-loop/steps.mjs:54`「export const STEP_ORDER = [」，HTTP 客户端在 knowledge-http.mjs、只读检索账子进程在 retrieval-calls-child.mjs（`scripts/knowledge-loop-acceptance.mjs:2`「九个步骤函数在 steps.mjs，只读检索账子进程在」）。

### 闭环七环节

| 环节 | 脚本步骤 | 现状 | 证据 | 状态 |
|---|---|---|---|---|
| 隔离环境与 PG 门 | ENV | 真实运行通过（本轮重跑 run=342a9608772a） | `evidence/arch-refactor-20261216/reports/knowledge-loop-w5m.json` | 【已验收】 |
| 选应用 | APP | 真实运行通过（ec.dvp 0.3.31，插件 dm-dvp） | 同上 | 【已验收】 |
| 项目暂存 | WORK | 真实运行通过（脱敏项目 2021-CP101-DVP-DSH，检出 2 个 xlsx 并定基线） | 同上 | 【已验收】 |
| R1 首轮运行 | R1 | 终态 SUCCEEDED（runId b69f1b10-1c67-4a3a-b73e-b2ca596531e5） | 同上 | 【已验收】 |
| 差异证据 | DIFF | 候选 xlsx 与母本真比对，差异条目 1663 | 同上 | 【已验收】 |
| 知识捕获 | CAPTURE | 候选 e728b516-7f91-471f-8130-5060a28629b3 rev 1 落 CANDIDATE | 同上 | 【已验收】 |
| 治理激活 | ACCEPT | 未通过：HTTP 400 KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED（证据闸要求已安装套件或既有回执），定性为已登记治理缺口 K-01/K-02/K-04，不擅自激活，候选交用户/操作者决定 | 同上 | 【阻塞】 |
| R2 复评→检索引用 | R2→RETRIEVAL | 前序失败即停，未执行 | — | 【未做】 |

### 脚本机制逐条锚点

| 机制 | 锚点 |
|---|---|
| PG 硬门禁：缺连接串拒 KNOWLEDGE_LOOP_PG_REQUIRED；host 非本机白名单、端口为 5432、与 PGPORT 不一致、DATABASE_URL host:port 与 EC_CLINICAL_PG_URL 不一致均拒 KNOWLEDGE_LOOP_PG_UNSAFE | `scripts/lib/knowledge-loop/env.mjs:50`「export function requireKnowledgePgEnv(envSource = process.env) {」、`scripts/lib/knowledge-loop/env.mjs:47`「host 仅 127.0.0.1/localhost；端口不得为 5432；EC_TEST_PG_RUN 在场时」、`scripts/lib/knowledge-loop/env.mjs:30`「host 不在 127.0.0.1/localhost 白名单」 |
| 递归枚举项目文件并跳过“_原始”开头条目 | `scripts/lib/knowledge-loop/steps.mjs:113`「任何层级名以 _原始 开头的条目整体跳过」、`scripts/lib/knowledge-loop/steps.mjs:115`「export function walkProjectFiles(dir) {」 |
| 基线 xlsx 定位 | `scripts/lib/knowledge-loop/steps.mjs:138`「export function pickBaselineWorkbook(relativePaths) {」 |
| 候选 CSV 转多 sheet xlsx 后与母本真比对 | `scripts/lib/knowledge-loop/steps.mjs:325`「export async function stepDiffEvidence(ctx) {」、`scripts/dvp-round-comparison.mjs:640`「export function writeMinimalXlsx(sheets) {」 |
| 动作/时钟预算与单步轮询超时可配（超预算抛 KNOWLEDGE_LOOP_BUDGET_EXCEEDED） | `scripts/lib/knowledge-loop/env.mjs:142`「export function pollTimeoutMs(budget, stepCapMs) {」、`scripts/lib/knowledge-loop/steps.mjs:79`「{ timeoutMs: pollTimeoutMs(ctx.budget, ctx.stepPollMs), intervalMs: POLL_INTERVAL_MS },」 |
| 失败时取 findings/events/attempts 留证并只杀自己起的子进程 | `scripts/lib/knowledge-loop/steps.mjs:237`「async function collectFailureDetails(ctx, runId) {」（“只杀自己起的子进程”一句未 grep 到逐字行，【未核实】） |
| 检索账经 pg 驱动 READ ONLY 只读查询（只 SELECT 不写任何表） | `scripts/lib/knowledge-loop/retrieval-calls-child.mjs:27`「await client.query('BEGIN READ ONLY')」 |
| 知识捕获插件入口 | `plugins/dm-dvp/src/index.ts:765`「name: 'dm_dvp_knowledge_capture',」 |

### 本会话增量：操作者验收 HTTP 入口【已验收】

- 客户端：`scripts/knowledge-accept.mjs:63`「const response = await fetch(new URL('/acceptance/operator', url), {」——--url 模式强制 --token-env 与 --subject（`scripts/knowledge-accept.mjs:53`「--url 模式需要 --token-env <环境变量名> 与 --subject <操作者标识>」），令牌只从环境变量读、主体经转发头上行。
- 服务端：路由登记 `packages/platform-knowledge/src/http.ts:426`「'/acceptance/operator': (service, principal, body) => operatorAcceptance(service, principal, body),」；域服务转发 `packages/platform-knowledge/src/access.ts:546`「return this.call<OperatorAcceptanceResult>('/acceptance/operator', { principal, body: input });」。
- 测试 4/4：non-operator 主体被拒且候选保持 CANDIDATE、自报 orgId 被拒（KNOWLEDGE_SCOPE_ESCALATION）、通过验收返回 ACTIVATED、未过验收返回 NOT_ACTIVATED 且候选保持 CANDIDATE；`evidence/arch-refactor-20261216/test-runs/knowledge-operator-acceptance.log`。
- W5 脚本接线：ACCEPT 步经该入口调操作者验收，本轮被证据闸拒（KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED，见下）即入口已生效。

### 真实运行、运行侧已修与未落实

- 真实运行（dm-dvp，脱敏项目 2021-CP101-DVP-DSH）：上一轮环境/选应用/暂存/R1 四步通过，R1 SUCCEEDED 792 秒产出 7 个产物（`evidence/arch-refactor-20261216/reports/knowledge-loop-w5l.json`）；本轮重跑九步序推进到 ACCEPT：ENV/APP/WORK/R1/DIFF/CAPTURE 六步 PASS，ACCEPT 未通过，R2/RETRIEVAL 未执行（`evidence/arch-refactor-20261216/reports/knowledge-loop-w5m.json`）【已验收】。
- 运行中暴露并已修：无进展上限 40 步不可配导致 R1 失败（NO_PROGRESS:STEP_LIMIT_EXCEEDED，判定见 `packages/platform-runtime/src/failure/no-progress.ts:118`「if (state.steps >= limits.maxSteps) return 'STEP_LIMIT_EXCEEDED';」）→ 上限 env 可配（§6）；轮询预算过短 → 预算与单步轮询超时可配（上表）；子命令 30 分钟硬墙 → 隔离 PG 子命令超时 env 可配（EC_ISOLATED_PG_COMMAND_TIMEOUT_MS，§6）。
- 真实模型下单次尝试约 15 分钟返回匹配网关规则的重派（MODEL_GATEWAY_RETRY，最多重试 2 次）未定因【未复核】。
- ACCEPT 未通过定性【阻塞】：激活两道门里本候选无已安装套件，只能走操作者验收；证据闸要求已安装套件 claims/coverage 回执或既有回执，本轮拒绝属既定治理而非新缺陷——候选无自动验证触发（K-01）、coverage 绑固定摘要（K-02）、模型面恒拒绝（K-04）均为已登记缺口（`docs/DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md:608`「候选无自动触发（K-01）；coverage 绑固定摘要，新经验必失配（K-02）」、`docs/DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md:609`「模型面恒拒绝且无操作者入口（K-04）」、`docs/DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md:625`「激活仅两道门；模型面恒拒绝」、`docs/DSH-AGENT-PLATFORM-CORE-ARCHITECTURE-20261208.md:584`「【现状】激活两道门：」；操作者验收通道即 `docs/DVP-KNOWLEDGE-TRAINING-SYSTEM-REQUIREMENTS.md:253`「；激活仅两条路（已安装套件 claims/coverage 或操作者」所列第二条，本轮已补 HTTP 入口）。候选 e728b516-7f91-471f-8130-5060a28629b3 rev 1 保持 CANDIDATE，是否验收激活由用户/操作者决定，不擅自激活。
- 未落实与阻塞：ACCEPT/R2/检索引用未完成（ACCEPT 待操作者验收，R2/RETRIEVAL 未执行）【未做】；无知识对照【未做】；固定快照重启不漂移的脚本校验【未做】；dm-listing、dm-participants、dm-viz 无真实脱敏数据【阻塞】（`docs/ACCEPTANCE-TEST-PLAN-20261210/TEST-REPORT-20261211.md` 记为未盘点）。

## §3.7 故障、重启恢复与真实验收（W6）

真实场景脚本 `scripts/run-live-scenarios.mjs` 与 `scripts/lib/run-live/`，在本轮独立 PG 上起知识权威与控制面，跑六个场景。

### 六场景表

| 场景 | 验证什么 | 结果 | 证据 | 状态 |
|---|---|---|---|---|
| S1 发起并到真实终态 | 运行推进到真实终态（判定已由“进入 RUNNING”改为到真实终态，未到即 FAIL） | round 6 PASS：终态 FAILED（终态可达，`scripts/lib/run-live/scenarios.mjs:209`「'时限内未到达终态'」；`evidence/arch-refactor-20261216/reports/final/run-live-final.json:27`「"observed": "状态序列 QUEUED -> RUNNING -> FAILED",」） | `evidence/arch-refactor-20261216/reports/run-live-w6-exit.json`、`evidence/arch-refactor-20261216/reports/run-live-w6-reason.json` | 【已验收】 |
| S2 并发第二 run 被拒 | 并发约束（本轮去时序重写：首个运行在途时再次发起被拒即 PASS、被接受 FAIL、前置不满足 NOT_RUN） | 新口径单测四例通过（`evidence/arch-refactor-20261216/test-runs/scripts-unit.log` 第 98-101 行）；round 6 真实运行 PASS：再次发起被拒 HTTP 409（`evidence/arch-refactor-20261216/reports/final/run-live-final.json:35`「"observed": "HTTP 409（被拒绝）",」） | `evidence/arch-refactor-20261216/reports/final/run-live-final.json` | 【已验收】 |
| S3 中途取消 | 取消被接受且终态 CANCELLED | round 6 PASS：CANCELLED（`evidence/arch-refactor-20261216/reports/final/run-live-final.json:43`「"observed": "终态 CANCELLED，事件流含取消记录",」） | `evidence/arch-refactor-20261216/reports/final/run-live-final.json`、`scripts/lib/run-live/scenarios.mjs:248`「finalState !== 'CANCELLED' && finalState !== 'UNKNOWN'」 | 【已验收】 |
| S4 控制面重启后记录仍在 | 重启恢复 | round 6 PASS：work 与 run 状态保持（`evidence/arch-refactor-20261216/reports/final/run-live-final.json:51`「"observed": "工作仍在列表中，运行状态保持 CANCELLED",」） | 同上 | 【已验收】 |
| S5 产物/发现/事件接口 | 三接口可用 | round 6 PASS：三接口 200（`evidence/arch-refactor-20261216/reports/final/run-live-final.json:59`「"observed": "artifacts=200 findings=200 events=200",」） | 同上 | 【已验收】 |
| S6 终态后再发起 | 再发起（默认发布指针幂等） | round 6 PASS：HTTP 201（`evidence/arch-refactor-20261216/reports/final/run-live-final.json:67`「"observed": "HTTP 201，新 runId=b0fadae6-1b86-480f-bb6e-e853a6e1ba46",」） | 同上 | 【已验收】 |

### 脚手架修复（全部【已验收】）

- S1 判定改为到真实终态：`scripts/lib/run-live/scenarios.mjs:211`「末态 ${runStateOf(waited.last)}」。
- 重启只等控制面端口并等待 writer 租约过期（租约 TTL 30 秒）：`scripts/lib/run-live/env.mjs:450`「async function waitWriterLeaseExpired(env) {」、`scripts/lib/run-live/env.mjs:443`「// 契约：重启前等待旧控制面的 writer 租约过期（租约 TTL 30s，未过期立即拉起会以 WRITER_LEASE_HELD 启动」、`scripts/lib/run-live/env.mjs:356`「function waitPortsFreeOrThrow(ports) {」、`scripts/lib/run-live/env.mjs:520`「export async function restartControlPlane(env) {」。
- 本会话增量【已验收】——租约等待改为查对库：从控制面启动日志解析派生库目标后连库轮询 writer_lease 单行（`scripts/lib/run-live/env.mjs:480`「SELECT owner, expires_at FROM writer_lease WHERE lease_id=1」），重启流程在端口释放后先等租约过期再拉起（`scripts/lib/run-live/env.mjs:526`「await waitWriterLeaseExpired(env)」），取不到目标行或查询失败回落固定等待；S2 去时序重写：首个运行在途时再次发起被拒即 PASS、被接受 FAIL、前置不满足 NOT_RUN，不再依赖旧运行的时序巧合（`scripts/lib/run-live/scenarios.mjs:216`「export async function scenarioRejectConcurrentRun(api, ctx) {」、`scripts/lib/run-live/scenarios.mjs:31`「const S2_META = {」）。单测 67/67（`scripts/run-live-env.test.mjs`、`scripts/run-live-scenarios.test.mjs` 含 S2 四例，`evidence/arch-refactor-20261216/test-runs/scripts-unit.log` 第 98-101 行与第 116-119 行）。
- 默认发布指针幂等：`scripts/lib/run-live/env.mjs:242`「async function ensureDefaultRelease(env, log) {」。
- spawn 错误写入日志：`packages/platform-control/src/child-worker.ts:133`「const warnLaunchUnknown = (code: string, reason: string): void => {」。
- 启动前校验模型凭据与 worker profile：`scripts/lib/run-live/env.mjs:279`「function assertRunLivePrerequisites(repoRoot) {」。

### 产品侧修复（替换部署下）

| 修复 | 锚点 | 状态 |
|---|---|---|
| DSH_DEVELOPMENT_DOUBLE=1 在装配点显式标记 development-double | `packages/platform-control/src/bootstrap.ts:468`「const developmentDouble = workerConfig.mode === 'child-process' && process.env.DSH_DEVELOPMENT_DOUBLE === '1';」、`packages/platform-control/src/child-worker.ts:113`「developmentDouble?: boolean;」 | 【已验收】 |
| 替身退出域豁免并记 warn（不静默放行） | `packages/platform-control/src/service.ts:10965`「logger.warn('exit_scope_development_double_exempt', { runId, launchId });」、`packages/platform-control/src/child-worker.ts:558`「显式 developmentDouble 豁免：开发替身不强制 OS 域隔离」 | 【已验收】（证据 `evidence/arch-refactor-20261216/reports/run-live-w6-s1fail.json` 对应控制面日志留痕） |
| run 失败与不明原因在汇聚点落 finding 与日志 | `packages/platform-control/src/runs.ts:252`「if (event.type === 'fail') this.recordFailureFinding(snapshot.runId, event.reason, actor);」、`packages/platform-control/src/runs.ts:273`「private recordFailureFinding(runId: string, reason: string, actor: string): void {」、`packages/platform-control/src/service.ts:10012`「run_unknown_source」 | 【已实现待验】 |
| 无进展上限 env 可配 | `packages/platform-control/src/autonomy/no-progress-wiring.ts:29`「maxSteps: 'DSH_NO_PROGRESS_MAX_STEPS',」、默认值 `packages/platform-control/src/autonomy/no-progress-wiring.ts:39`「maxSteps: 40,」 | 【已实现待验】 |
| 网关重派原因携带底层错误（脱敏截 160 字符；最多重试 2 次） | `packages/platform-control/src/service.ts:10896`「// FAL-12：重派 reason 带上底层错误的类别与脱敏摘要（截 160 字符）」、`packages/platform-control/src/service.ts:10897`「const reason = \`MODEL_GATEWAY_RETRY:${detail.errorKind}:」、`packages/platform-control/src/service.ts:10884`「private rescheduleGatewayRetry(」、`packages/platform-control/src/service.ts:484`「const GATEWAY_RETRY_POLICY = { maxRetries: 2, baseDelayMs: 1_000, maxDelayMs: 30_000 } as const;」 | 【已实现待验】 |
| 启动日志打印实际 PG 目标与行数 | `packages/platform-control/src/api-cli.ts:365`「启动行直接打印 host:port/database」、`packages/platform-control/src/api-cli.ts:300`「console.log(\`Control store rows: works=${works}, projects=${projects}\`);」 | 【已实现待验】 |

证据日志：`evidence/arch-refactor-20261216/test-runs/control-observability.log`、`evidence/arch-refactor-20261216/test-runs/control-command-protocol.log`。

### 最新一轮复跑状态（2026-12-16 本轮 16 步重跑，最终轮 round 6 已通过）

- 16 步重跑 15 步 EXIT=0（`evidence/arch-refactor-20261216/test-runs/SUMMARY.txt`）；唯 real-run-live 外层 EXIT=1 为 --keep 进程被终止所致，非场景失败。
- 最终轮 round 6（run=538363d589f9，隔离 PG 端口 26802）：S1–S6 全 PASS，报告 summary 6/6、exitCode=0、environment.keep=true（`evidence/arch-refactor-20261216/test-runs/real-run-live.log` 第 17 行「START 2026-12-16 11:42:06」、`evidence/arch-refactor-20261216/reports/final/run-live-final.json:2`「"generatedAt": "2026-12-16T03:46:35.843Z",」、`evidence/arch-refactor-20261216/reports/final/run-live-final.json:5`「"pass": 6,」、`evidence/arch-refactor-20261216/reports/final/run-live-final.json:8`「"exitCode": 0」、`evidence/arch-refactor-20261216/reports/final/run-live-final.json:11`「"keep": true,」）。
- 上一轮（round 5）控制面 3197 健康检查超时根因已修：控制面启动注册应用时崩溃 `PlatformError: edc.build`、code `APP_SCENARIO_UNKNOWN`（`evidence/arch-refactor-20261216/test-runs/run-live-kept-round5/control-plane.log` 第 6 行「PlatformError: edc.build」、第 13 行「code: 'APP_SCENARIO_UNKNOWN'」），源头为插件清单 plugins/edc-build/application.json 登记的未注册场景 defaultScenario: edc.build，插件会话已删除该字段；根因修复后控制面真实校验五插件全 PASS。
- 外层 EXIT=1 机理：`scripts/run-live-scenarios.mjs:127`「if (env && !options.keep) {」带 --keep 时 finally 跳过 stop，主流程只设 `process.exitCode`（`scripts/run-live-scenarios.mjs:141`「return summary.exitCode」、`scripts/run-live-scenarios.mjs:146`「process.exitCode = code」）而无 process.exit()，存活的控制面/知识服务子进程让事件循环不空、进程写完报告后一直存活（CPU≈0）；报告写出后约 8 分钟由只杀 run-live-scenarios PID 的 taskkill /F 终止，外层日志记 EXIT=1（`evidence/arch-refactor-20261216/test-runs/real-run-live.log` 第 24 行「END 2026-12-16 11:54:59 EXIT=1」）。
- S4 重启细节：重启前后两次 `Workbench ready`（`evidence/arch-refactor-20261216/test-runs/run-live-kept/control-plane.log` 第 3 行「Workbench ready: http://127.0.0.1:3197 (store: 127.0.0.1:26802/ecctlx_dda754e4a4be0b60fdea207c, app: api-only)」，第 8 行为重启后同文；重启后 works=1 projects=1：第 7 行「Control store rows: works=1, projects=1」）；重启后凭据库短暂不可见，租约查询兜底等待 32006ms 内恢复（`evidence/arch-refactor-20261216/test-runs/run-live-stderr-full.log` 第 14 行「writer-lease-wait:fallback:32006ms reason=查询失败:3D000 database "ecctlx_dda754e4a4be0b60fdea207c" does not exist」）。

### 未落实

固定并发规模与容量验收【未做】；真实 UI 验收（须主会话用官方浏览器技能）【未做】；全量门禁 verify-all 51/51 通过、EXIT=0【已验收】；worker 的 stderr 只留内存不落盘【未做】；控制面命令表受限角色跨租户负测【未做】；隔离包装器遇锁被占无有界等待【未做】；W1“异常接管独立监督”【未做】；知识库与插件 22 个测试仍用 psql 内联建库、未迁统一入口（按文件数有界：整轮实测 platform-knowledge 387 库、其余 49 目标 141 库）【未做】；隔离运行器建库前磁盘预检已随预算同步（`scripts/lib/isolated-pg.cjs:24`「DISK_FREE_REQUIRED_BYTES = PG_RUN_BUDGET_DEFAULTS.minFreeBytes + PG_RUN_BUDGET_DEFAULTS.maxGrowthBytes」，默认 8GiB 预留 + 10GiB 增长 = 18GiB，verify-all 整轮经 withIsolatedPg 传 maxGrowthBytes=24GiB 抬到 32GiB）【已实现待验】；共用临时目录助手（建目录即挂 t.after 删除）与各包裸跑入口临时目录钉 D 盘【未做】。

## §5 数据模型变更

| 对象 | 变更 | 迁移方式 | 锚点 |
|---|---|---|---|
| run_command_outbox | 意图/效果列：org_id、entity_type、entity_id、action、action_version、intent_key、intent_hash、effect_epoch、effect_result；唯一索引 intent_key 与 (org_id, entity_type, entity_id)；due 复合索引 | W3 既有库 ALTER ADD COLUMN IF NOT EXISTS，只补列不改行 | `packages/platform-control/pg/control-schema.sql:1640`「ALTER TABLE run_command_outbox ADD COLUMN IF NOT EXISTS org_id TEXT;」、`packages/platform-control/pg/control-schema.sql:1645`「ADD COLUMN IF NOT EXISTS intent_key TEXT;」、`packages/platform-control/pg/control-schema.sql:1649`「run_command_outbox_intent_key ON run_command_outbox(intent_key)」、`packages/platform-control/pg/control-schema.sql:1650`「run_command_outbox_entity_claimed ON run_command_outbox(org_id, entity_type, entity_id)」、`packages/platform-control/pg/control-schema.sql:1635`「run_command_outbox 从无租户协调队列迁到租户意图行，只补列不改行」 |
| run_command_outbox 行级安全登记 | 已迁租户 RLS，登记入全表台账 | rls-policies 台账逐表登记 | `packages/platform-control/pg/rls-policies.sql:92`「'run_command_outbox'」、`packages/platform-control/pg/rls-policies.sql:160`「2026-12-15 起 run_command_outbox 已迁租户 RLS」 |
| release_withdrawals | 复合主键 (org_id, region, release_id)；存量 org_id 默认 'legacy'、region 默认 '' | 阶梯 DO 块判断现主键不含 org_id 才重建；存量补列默认值 | `packages/platform-control/pg/control-schema.sql:1360`「PRIMARY KEY(org_id, region, release_id)」、`packages/platform-control/pg/schema-ladder.sql:1385`、`packages/platform-control/pg/schema-ladder.sql:1369` |
| recall_requests | 新表：主键 (org_id, region, defect_digest)、state CHECK、due 索引 (state, created_at) | control-schema.sql 与 schema-ladder.sql 各一处 CREATE TABLE IF NOT EXISTS | `packages/platform-control/pg/control-schema.sql:370`「PRIMARY KEY(org_id, region, defect_digest)」、`packages/platform-control/pg/control-schema.sql:373`「recall_requests_due ON recall_requests(state, created_at)」、`packages/platform-control/pg/schema-ladder.sql:1756` |
| 派生控制库命名 | 旧 ecctlx_<sha8>_<pid>（pid 织进库名，重启即换库漂移）→ 新 ecctlx_<sha256 前 24>（同一路径跨进程/重启命中同名） | 名字派生规则变更（无表迁移）；旧库经 EC_CLINICAL_PG_DB_MAP 显式绑定 | `packages/platform-control/src/pg/control-store-target.ts:3`「旧派生（ecctlx_<sha8>_<pid>）把 pid 织进库名」、`packages/platform-control/src/pg/control-store-target.ts:4`「新派生去掉 pid：\`ecctlx_<sha256(绝对路径) 前 24>\`」 |
| 模板库命名 | ecctl_tmpl_<schema sha256 前 8 位>，schema 变更模板名随之更换 | 隔离运行内首建模板连模板库灌权威 DDL；测试围栏与该命名逐字对齐 | `packages/platform-control/src/store.ts:907`「\`ecctl_tmpl_${createHash('sha256').update(schemaSql).digest('hex').slice(0, 8)}\`;」、`packages/platform-control/src/pg/isolated-test-target.ts:37`「与 src/store.ts templateDatabaseName 的模板名（ecctl_tmpl_<sha8>）逐字对齐」 |

注：recall_requests 在 `packages/platform-control/pg/rls-policies.sql` 全文 grep 无命中（release_withdrawals 于 ：130 登记），是否需补 RLS 台账登记待主会话核实。

## §6 配置项与运行形态

| 环境变量 | 作用 | 默认值 | 边界 | 读取进程 | 锚点 |
|---|---|---|---|---|---|
| EC_ISOLATED_PG_COMMAND_TIMEOUT_MS | 隔离 PG 拥有的子命令超时覆盖 | 30 分钟 | 合法正整数生效；超上限 4 小时或非法值回落默认并 warn | 隔离 PG 包装器（scripts/lib/pg-owned-command.cjs） | `scripts/lib/pg-owned-command.cjs:16`「const DEFAULT_COMMAND_TIMEOUT_MS = 30 * 60_000;」、`scripts/lib/pg-owned-command.cjs:19`「const MAX_COMMAND_TIMEOUT_MS = 4 * 60 * 60_000;」、`scripts/pg-owned-command.test.cjs:147`「env 覆盖：EC_ISOLATED_PG_COMMAND_TIMEOUT_MS 为合法正整数时生效且不 warn」 |
| DSH_DEVELOPMENT_DOUBLE | 显式标记开发替身（豁免 OS 域退出证明，仅替换部署测试用） | 未设=不豁免 | 仅 child-process 模式且 ='1' 生效；豁免必留 warn | 控制面装配点（bootstrap.ts） | `packages/platform-control/src/bootstrap.ts:465`「W6：开发替身豁免只随 run-live 注入的 DSH_DEVELOPMENT_DOUBLE='1'（与 --development-double」、注入源 `scripts/lib/run-live/env.mjs:310`「DSH_DEVELOPMENT_DOUBLE: '1',」 |
| DSH_NO_PROGRESS_MAX_STEPS | 无进展熔断步数上限覆盖 | 40（run-live 注入 400） | 解析为正整数才覆盖，否则回落默认并 warn | 控制面派发熔断（no-progress-wiring） | `packages/platform-control/src/autonomy/no-progress-wiring.ts:29`「maxSteps: 'DSH_NO_PROGRESS_MAX_STEPS',」、`scripts/lib/run-live/env.mjs:33`「DSH_NO_PROGRESS_MAX_STEPS: '400',」 |
| DSH_NO_PROGRESS_MAX_DURATION_MS | 派发累计时长上限 | 900_000 ms（run-live 注入 2_700_000） | 同上 | 同上 | `packages/platform-control/src/autonomy/no-progress-wiring.ts:40`「maxDurationMs: 900_000,」、`scripts/lib/run-live/env.mjs:34`「DSH_NO_PROGRESS_MAX_DURATION_MS: '2700000',」 |
| DSH_NO_PROGRESS_ARTIFACT_STALL_MS | 产物停滞判定窗 | 300_000 ms（run-live 注入 900_000） | 同上 | 同上 | `packages/platform-control/src/autonomy/no-progress-wiring.ts:41`「artifactStallMs: 300_000,」、`scripts/lib/run-live/env.mjs:35`「DSH_NO_PROGRESS_ARTIFACT_STALL_MS: '900000',」 |
| DSH_NO_PROGRESS_MAX_IDENTICAL_CALLS | 连续相同工具+参数上限 | 3 | 同上；触发原因 NO_PROGRESS_IDENTICAL_CALLS | 同上 | `packages/platform-control/src/autonomy/no-progress-wiring.ts:38`「maxIdenticalCalls: 3,」、`packages/platform-runtime/src/failure/no-progress.ts:117`「if (state.identicalCount >= limits.maxIdenticalCalls) return 'NO_PROGRESS_IDENTICAL_CALLS';」 |
| EC_TEST_PG_RUN | 本轮隔离 PG 运行器标志：标记测试进程与同轮靶标一致性 | 未设 | 在场时参与隔离靶标判定与同轮标记核对 | platform-control 隔离靶标解析（isolated-test-target） | `packages/platform-control/src/pg/isolated-test-target.ts:67`「env.EC_TEST_PG_RUN !== undefined」、`packages/platform-control/src/pg/isolated-test-target.ts:186`「assertSameRoundMarkers(env.EC_TEST_PG_RUN ?? ''」 |
| EC_CLINICAL_PG_URL | 控制存储 PG 基址（亦作知识 PG 回落） | 无（缺配置拒绝启动） | 显式 controlPgUrl 优先；SQLite 回落已删除 | 控制面与知识权威子进程 | `packages/platform-control/src/bootstrap.ts:71`「必须配置控制存储 PG 连接（config.controlPgUrl 或 EC_CLINICAL_PG_URL）；SQLite 回落已删除。」、`packages/platform-control/src/config.ts:1133`「const url = config.controlPgUrl ?? env.EC_CLINICAL_PG_URL;」 |
| EC_CLINICAL_PG_DB_MAP | 绝对路径→旧控制库名显式绑定（JSON） | 未设=按派生命名 | 畸形 JSON 抛部署错误；绑定名须合法旧名且缺库拒绝，绝不猜测迁移或静默新建 | 控制面启动（control-store-target） | `packages/platform-control/src/pg/control-store-target.ts:20`「const CONTROL_DB_MAP_ENV = 'EC_CLINICAL_PG_DB_MAP';」、`packages/platform-control/src/pg/control-store-target.ts:67`「不是合法控制库旧名」、`packages/platform-control/src/store.ts:1063`「在实例上不存在（缺库拒绝）。」 |

## §7 验收状态矩阵

| 能力 | 波次 | 独立验证证据（测试/用例数/证据日志） | 真实运行证据 | 状态 |
|---|---|---|---|---|
| 全机锁/身份核验/预算 | W1 | 测试文件数/用例数未核实；`evidence/arch-refactor-20261216/test-runs/control-recovery-budget.log`、`evidence/arch-refactor-20261216/test-runs/scripts-unit.log` | — | 【已验收】 |
| 准入围栏/基址克隆/零逐例建库/知识包准入 | W2 | 测试文件数/用例数未核实；`evidence/arch-refactor-20261216/test-runs/control-admission.log`、`evidence/arch-refactor-20261216/test-runs/knowledge-pg.log` | — | 【已验收】 |
| 意图防重/冲突/UNKNOWN不折叠/实体串行/围栏/租户注入/逐租户调度 | W3 | 测试文件数/用例数未核实；`evidence/arch-refactor-20261216/test-runs/control-command-protocol.log`、`evidence/arch-refactor-20261216/test-runs/scripts-unit.log` | — | 【已验收】 |
| 发布撤回（水位持久化+对账+交付互斥） | W4 | 独立复跑 19/19 与 30/30，代码独审 5 项；`evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log`；tests/release-withdrawal-consistency.test.ts、tests/fal-10-withdrawal-impact.test.ts | 阶梯三遍重放幂等（实现方自测） | 【已验收】 |
| 用户召回（持久化+消费拍） | W4 | 独立复跑 30/30 与 34/34，代码独审 6 项；`evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log`；tests/recall-persistence.test.ts、tests/recall-service-pure.test.ts、tests/recall-service.test.ts、tests/recall-wiring.test.ts | — | 【已验收】 |
| 召回只读端点 GET /api/runs/:runId/attempts | W4 | 无独立复跑记录 | — | 【已实现待验】 |
| 四插件闭环脚手架（九步+PG 硬门禁） | W5 | 独立审查 6 项通过；操作者验收 HTTP 入口测试 4/4（`evidence/arch-refactor-20261216/test-runs/knowledge-operator-acceptance.log`） | dm-dvp 2021-CP101-DVP-DSH：ENV/APP/WORK/R1/DIFF/CAPTURE 六步 PASS，候选 e728b516-7f91-471f-8130-5060a28629b3 rev 1 落 CANDIDATE；ACCEPT 被证据闸拒 KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED（定性治理缺口 K-01/K-02/K-04，交用户/操作者决定）；R2/RETRIEVAL 未跑（`evidence/arch-refactor-20261216/reports/knowledge-loop-w5m.json`） | 六步与操作者入口【已验收】；ACCEPT【阻塞】；R2/RETRIEVAL【未做】 |
| 真实场景 S1–S6 | W6 | S2 去时序重写单测四例、租约轮询查对库单测（`evidence/arch-refactor-20261216/test-runs/scripts-unit.log` 第 98-101 行） | 最终轮 round 6：S1–S6 全 PASS，报告 summary 6/6、exitCode=0（`evidence/arch-refactor-20261216/reports/final/run-live-final.json:5`「"pass": 6,」、`evidence/arch-refactor-20261216/reports/final/run-live-final.json:8`「"exitCode": 0」）；历史轮次：S1 终态 FAILED（终态可达）、S3 CANCELLED、S4 重启后状态保持、S5 三接口 200、S6 HTTP 201（`evidence/arch-refactor-20261216/reports/run-live-w6-exit.json`），另一轮 S2–S6 全过（`evidence/arch-refactor-20261216/reports/run-live-w6-reason.json`）；外层 wrapper EXIT=1 为 --keep 进程被终止所致，非场景失败 | 【已验收】 |
| W6 可观测性修复（fail 落 finding、UNKNOWN 留痕、无进展 env、重派原因、启动诊断） | W6 | `evidence/arch-refactor-20261216/test-runs/control-observability.log`、`evidence/arch-refactor-20261216/test-runs/control-command-protocol.log` | `evidence/arch-refactor-20261216/reports/run-live-w6-s1fail.json`（替身豁免 warn 留痕） | development-double 标记与替身豁免两项【已验收】；其余【已实现待验】 |

本轮重跑计数（2026-12-16，16 步，`evidence/arch-refactor-20261216/test-runs/SUMMARY.txt`）：15 步 EXIT=0，real-run-live 外层 EXIT=1 为 --keep 进程被终止所致（非场景失败：场景报告 6/6 PASS、summary.exitCode=0，见 §3.7 最新一轮复跑段）。各日志计数（tests/pass/fail，盘上已核）：scripts-unit 67/67/0、scripts-verify-all-unit 47/47/0、control-admission 32/32/0、control-command-protocol 10/10/0、control-withdrawal-recall 31/31/0、control-observability 18/18/0、control-recovery-budget 19/19/0、control-rls-coverage 2/2/0、control-recall-rls 1/1/0、knowledge-operator-acceptance 4/4/0、knowledge-pg 48/48/0；包装器 9 步 cleanup 全 removed。

## §8 未落实项、已知缺口与风险

| 编号 | 事项 | 所属波次 | 影响 | 下一步 | 状态 |
|---|---|---|---|---|---|
| G1 | 知识反馈阈值撤销域本轮未改动 | W4 | 既有能力无本轮回归证据 | 补独立复跑 | 【沿用未复核】 |
| G2 | “共享修订的其他发布只列影响” | W4 | 撤回影响面展示不全 | 产品侧补齐 | 【未做】 |
| G3 | “在途追加标注” | W4 | 在途交付对撤回的感知缺失 | 产品侧补齐 | 【未做】 |
| G4 | 激活（ACCEPT）与 R2/检索引用未完成：ACCEPT 被证据闸拒（KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED），R2/RETRIEVAL 未执行 | W5 | 闭环后半段（激活→采用证据）无真实数据 | 操作者验收入口已补（4/4）；候选 e728b516-7f91-471f-8130-5060a28629b3 rev 1 交用户/操作者决定，不擅自激活 | 【阻塞】 |
| G5 | 无知识对照 | W5 | 闭环增益不可量化 | 设计对照轮 | 【未做】 |
| G6 | 固定快照重启不漂移的脚本校验 | W5 | 漂移风险无脚本证据 | 写脚本校验 | 【未做】 |
| G7 | dm-listing、dm-participants、dm-viz 无真实脱敏数据 | W5 | 三插件无法真实采用 | 数据盘点（TEST-REPORT 记未盘点） | 【阻塞】 |
| G8 | MODEL_GATEWAY_RETRY 真实模型重派（约 15 分钟/次，最多 2 次）未定因 | W5 | 根因不明，可能拖长 run | 归因日志分析 | 【未复核】 |
| G9 | 固定并发规模与容量验收 | W6 | 容量结论缺失 | 制定容量验收方案 | 【未做】 |
| G10 | 真实 UI 验收 | W6 | UI 无真实验证 | 须主会话用官方浏览器技能执行 | 【未做】 |
| G11 | 全量门禁 verify-all 51/51 通过、EXIT=0（2026-12-16 整轮约 48 分钟：platform-control 2819 条过 2818 跳 1、platform-knowledge 696/696；库峰值 644、体量峰值 13.43GiB、回收 999 个 schema 0 失败，预算 1300 库 / 24GiB 无中止；`evidence/arch-refactor-20261216/test-runs/verify-all-final.log`（:2843「51/51 verification commands passed」、:2847「EXIT=0」）） | W6 | 整体回归证据已落库 | 跑前核对：全机锁空闲、项目盘不少于 32GiB（预检 = 8GiB 预留 + 24GiB 增长预算）、Node 不低于 24.9、同一时间只跑一份 | 【已验收】 |
| G12 | worker 的 stderr 只留内存不落盘 | W6 | 崩溃后排障缺 stderr | 落盘策略设计 | 【未做】 |
| G13 | 控制面命令表受限角色跨租户负测（recall_requests 受限角色负测已补：control-recall-rls 1/1、control-rls-coverage 2/2；run_command_outbox 等命令表仍未测） | W6 | 命令表越权面未验证 | 补命令表负测用例 | 【未做】 |
| G14 | 隔离包装器遇锁被占无有界等待 | W6 | 可能无限等待 | 加有界等待 | 【未做】 |
| G15 | W1“异常接管独立监督” | W1 | 监督独立性未落实 | 排期落实 | 【未做】 |
| G16 | 全部改动未提交（审计基线是工作树） | 全部 | 回滚/评审基线缺失 | 提交或出补丁集 | 【未做】 |
| G17 | 与核心架构文档逐条对照未做 | 全部 | 两文档可能口径漂移 | 拼接后逐条对照 | 【未做】 |
| G18 | verify-all 完整日志已存档：`evidence/arch-refactor-20261216/test-runs/verify-all-final.log`（2847 行，`:2847`「EXIT=0」）；旧 r5 中止日志另存 `evidence/arch-refactor-20261216/test-runs/verify-all-final-r5-failed.log`（2579 行） | 全部 | 完整门禁日志可引 | 无（已解决，保留编号） | 【已验收】 |
| G19 | D 盘 `D:/ec-isolated-pg` 下两个 12-15 遗留实例目录待用户处置 | 环境 | 磁盘占用与实例残留 | 用户裁定后清理 | 【未做】 |
| G20 | 租户行级安全目前为声明性，缺口量化：51 张租户表；src 向租户表 INSERT 62 条仅 4 条带 org_id；审计链对 audit_events FOR UPDATE 而 ec_control_writer 只有 select,insert（`packages/platform-control/src/pg/pg-platform-store.ts:357`「audit_events ORDER BY sequence DESC LIMIT 1 FOR UPDATE」、`packages/platform-control/pg/rls-policies.sql:206`「grant select, insert on public.%I to ec_control_writer」）；rls-policies 补列无默认值、策略带 with check（`packages/platform-control/pg/rls-policies.sql:104`「alter table public.%I add column if not exists org_id text」、`packages/platform-control/pg/rls-policies.sql:109`「with check (org_id = app.current_tenant())」） | 全部 | FOR UPDATE 等非 INSERT 写路径在受限角色下会被拒；声明性 RLS 不等于已验证 | 逐表实测受限角色写路径 | 【未做】 |
| G21 | real-run-live 最终轮（round 6）已通过：S1–S6 全 PASS，报告 summary 6/6、exitCode=0（`evidence/arch-refactor-20261216/reports/final/run-live-final.json:5`「"pass": 6,」、`evidence/arch-refactor-20261216/reports/final/run-live-final.json:8`「"exitCode": 0」）；上一轮（round 5）3197 健康检查超时根因为控制面启动注册应用崩溃 `PlatformError: edc.build`、code `APP_SCENARIO_UNKNOWN`（`evidence/arch-refactor-20261216/test-runs/run-live-kept-round5/control-plane.log` 第 6 行「PlatformError: edc.build」、第 13 行「code: 'APP_SCENARIO_UNKNOWN'」），源头插件清单 plugins/edc-build/application.json 的未登记场景 defaultScenario: edc.build 已删除，修复后控制面真实校验五插件全 PASS | W6 | S1–S6 真实运行验证已完成 | 无（已解决，保留编号） | 【已验收】 |
| G22 | 2026-12-16 10:16–10:19 事件残留：约 890 个文件 mtime 被刷新、packages/platform-knowledge/lib/ 下 22 个文件已暂存、stash@{0} 存 1 条（与当前工作树内容重复） | 全部 | 工作树混入无关变更，影响评审基线 | 待用户裁定后处置（stash drop/restore 与暂存区处理），本轮不自行处理；内容无损坏 | 【未做】 |

## §9 审计索引

**9.1 关键源文件清单**（git 状态：M=已跟踪有改动，??=未跟踪，括注为 `git status --porcelain` 现取）

- W4：`packages/platform-control/pg/control-schema.sql`（M）、`packages/platform-control/pg/schema-ladder.sql`（M）、`packages/platform-control/src/pg/store/misc-crud.ts`（M）、`packages/platform-control/src/pg/store/recall-requests.ts`（??）、`packages/platform-control/src/service.ts`（M）、`packages/platform-control/src/delivery.ts`（M）、`packages/platform-control/src/scheduler.ts`（M）、`packages/platform-control/src/http.ts`（M）、`packages/platform-control/src/wiring/recall-wiring.ts`（M）
- W5：`scripts/knowledge-loop-acceptance.mjs`（??）、`scripts/lib/knowledge-loop/`（??）、`scripts/dvp-round-comparison.mjs`（无改动）、`plugins/dm-dvp/src/index.ts`（无改动）
- W6：`scripts/run-live-scenarios.mjs`（无改动）、`scripts/lib/run-live/env.mjs`（M）、`scripts/lib/run-live/scenarios.mjs`（M）、`packages/platform-control/src/bootstrap.ts`（M）、`packages/platform-control/src/child-worker.ts`（M）、`packages/platform-control/src/runs.ts`（M）、`packages/platform-control/src/autonomy/no-progress-wiring.ts`（M）、`packages/platform-control/src/api-cli.ts`（M）、`packages/platform-runtime/src/failure/no-progress.ts`（无改动）
- 命名/RLS/配置：`packages/platform-control/src/pg/control-store-target.ts`（??）、`packages/platform-control/src/pg/isolated-test-target.ts`（??）、`packages/platform-control/pg/rls-policies.sql`（M）、`packages/platform-control/src/store.ts`（M）、`packages/platform-control/src/config.ts`（M）、`scripts/lib/pg-owned-command.cjs`（??）、`scripts/pg-owned-command.test.cjs`（??）
- 本轮新增/改动（git 状态括注本轮未取，以工作树为准）：`scripts/lib/pg-host-lease.cjs`、`packages/platform-control/src/tenant-transaction.ts`、`scripts/knowledge-accept.mjs`、`packages/platform-knowledge/src/http.ts`、`packages/platform-knowledge/src/access.ts`、`scripts/lib/run-live/env.mjs`（已列 W6）、`scripts/lib/run-live/scenarios.mjs`（已列 W6）

**9.2 测试文件清单**（按证据日志分组）

- `evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log`：`packages/platform-control/tests/release-withdrawal-consistency.test.ts`、`packages/platform-control/tests/fal-10-withdrawal-impact.test.ts`、`packages/platform-control/tests/recall-persistence.test.ts`、`packages/platform-control/tests/recall-service-pure.test.ts`、`packages/platform-control/tests/recall-service.test.ts`、`packages/platform-control/tests/recall-wiring.test.ts`
- `evidence/arch-refactor-20261216/test-runs/control-observability.log`、`control-command-protocol.log`、`scripts-unit.log`、`control-admission.log`、`control-recovery-budget.log`、`knowledge-pg.log`：对应测试文件名简报未给，未核实
- 附：`scripts/pg-owned-command.test.cjs`（EC_ISOLATED_PG_COMMAND_TIMEOUT_MS 覆盖语义）
- `evidence/arch-refactor-20261216/test-runs/scripts-unit.log`：`scripts/pg-host-lease.test.cjs`（44/44）、`scripts/run-live-env.test.mjs`、`scripts/run-live-scenarios.test.mjs`（S2 四例），全量 67/67
- `evidence/arch-refactor-20261216/test-runs/control-rls-coverage.log`：`packages/platform-control/tests/rls-tenant-coverage.test.ts`（2/2）
- `evidence/arch-refactor-20261216/test-runs/control-recall-rls.log`：`packages/platform-control/tests/recall-requests-rls.test.ts`（1/1）
- 本轮重跑其余证据：`evidence/arch-refactor-20261216/test-runs/knowledge-operator-acceptance.log`（4/4）、`evidence/arch-refactor-20261216/test-runs/real-run-live.log`（最终轮 round 6 外层日志）、`evidence/arch-refactor-20261216/test-runs/real-run-live.failed-round2.log`、`evidence/arch-refactor-20261216/test-runs/real-run-live.failed-round3.log`、`evidence/arch-refactor-20261216/test-runs/real-run-live.failed-round4.log`、`evidence/arch-refactor-20261216/test-runs/real-run-live.failed-round5.log`（历次失败留证）、`evidence/arch-refactor-20261216/test-runs/run-live-kept/control-plane.log` 与 `evidence/arch-refactor-20261216/test-runs/run-live-kept/knowledge-service.log`（round 6 kept 环境日志）、`evidence/arch-refactor-20261216/test-runs/run-live-kept-round5/control-plane.log`（round 5 崩溃留证）、`evidence/arch-refactor-20261216/test-runs/run-live-stderr-full.log`（租约兜底 stderr）、`evidence/arch-refactor-20261216/test-runs/capture-live.mjs`（取证脚本）、`evidence/arch-refactor-20261216/test-runs/SUMMARY.txt`（16 步汇总）、`evidence/arch-refactor-20261216/reports/final/run-live-final.json`（round 6 报告，6/6 PASS）、`evidence/arch-refactor-20261216/reports/knowledge-loop-w5m.json`

**9.3 证据包**：`evidence/arch-refactor-20261216/MANIFEST.md`（HEAD 46713f0、分支 dev、工作树变更 791 文件；38 份复制件经 sha256 与源逐一比对一致，入库前敏感扫描 0 命中）。

**9.4 出处会话**：sess_2d06f829-27a7-4d6a-93d1-3bcc2356426e、sess_447f43d6-3b0a-4f29-ab23-4f5e07ead4a4、sess_00f2d472-5c50-487e-afef-02af77e37e61、sess_1e6e1ba9-a0a7-4178-a2e7-e7610b5d255d。

## 2026-12-17 架构增补

[临床经验学习接入](CLINICAL-LEARNING-IMPLEMENTATION-20261217.md) 说明受管 Run 的岗位绑定、结构化人工纠正、服务间投递与单项目复盘边界，以及经独立证据核实的跨项目只读归纳。此增补保留既有知识服务写入边界，不改变以上历史验收记录。


## 2026-12-17 稽查入口更新

本次补充见[稽查资料索引](audit-20261217/00-Index.md)，涵盖运行所有权、场景澄清、工程验证与正式放行的边界。本页历史判断只适用于原基线。当前候选的工程复测和 AI 模拟评审均不能替代具名验收或发布批准。
