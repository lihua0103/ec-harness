# 架构重构追加条款

来自 docs/DSH-PLATFORM-COMPLETE-REQUIREMENTS-20261216.md 第 2 节。保留当时状态与原始定位，旧行号按来源版本理解。本次均未作正式签署，不改变主台账分母。

## OWN-01

全机至多一个隔离 PG 运行所有者，覆盖创建前至回收后，跨工作区、跨入口全机互斥

**验收条件**　锁被占时新一轮立即拒绝且不启动任何进程

**原实现锚点**　`scripts/lib/pg-host-lease.cjs:186`（acquireHostLease）、`scripts/lib/pg-host-lease.cjs:216`（LOCK_FILE_NAME）、`scripts/lib/isolated-pg.cjs:409`

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/scripts-unit.log`

**原架构对应**　W1「跨workspace/入口全机互斥」

**历史标记**　【已验收】

**当前放行**　HOLD

## OWN-02

回收前核验 runId、规范 D 盘路径、父子进程创建身份与实例，不得仅凭 PID 死亡或端口无监听判定可回收

**验收条件**　身份不明时保留锁与现场并失败

**原实现锚点**　`scripts/lib/pg-instance-identity.cjs:189`（assertPgIdentity）、`scripts/lib/pg-instance-identity.cjs:218`（assertPgExited）、`scripts/lib/isolated-pg.cjs:16`

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/scripts-unit.log`

**原架构对应**　W1 第 3 句

**历史标记**　【已验收】

**当前放行**　HOLD

## OWN-03

确认本轮停止后才回收，禁止扫描删除历史目录

**验收条件**　回收只在停止确认后发生；启动路径不扫描历史目录

**原实现锚点**　`scripts/lib/isolated-pg.cjs:293`（启动路径不自动扫描）、`scripts/lib/isolated-pg.cjs:487`（cleanup outcome）

**原证据位置**　`evidence/arch-refactor-20261216/reports/` 下各 JSON

**原架构对应**　W1 第 4 句

**历史标记**　【已验收】

**当前放行**　HOLD

## OWN-04

陈旧锁仅在五条件同时满足时回收，不引入 PID 探测，只删锁文件

**验收条件**　五条件各缺一条仍拒绝；全满足时回收并重入

**原实现锚点**　`scripts/lib/pg-host-lease.cjs:163`（tryReclaimStaleLock）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/scripts-unit.log`

**原架构对应**　本轮增量

**历史标记**　【已实现待验】

**当前放行**　HOLD

## OWN-05

子命令时长有界且可配：默认 30 分钟，上限 4 小时

**验收条件**　非法或超限配置回默认并告警

**原实现锚点**　`scripts/lib/pg-owned-command.cjs:23`（resolveCommandTimeoutMs）、`scripts/lib/pg-owned-command.cjs:16`（默认 30 分钟）、`scripts/lib/pg-owned-command.cjs:19`（上限 4 小时）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/scripts-unit.log`

**原架构对应**　本轮增量

**历史标记**　【已实现待验】

**当前放行**　HOLD

## OWN-06

资源预算保险丝：整卷空闲下限、增长上限、非系统库数上限，超限中止整树

**验收条件**　低于下限或超限即中止整树

**原实现锚点**　`scripts/lib/pg-run-budget.cjs:88`（withPgRunBudget）、`scripts/lib/isolated-pg.cjs:19`（DISK_FREE_REQUIRED_BYTES）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/scripts-unit.log`

**原架构对应**　W2 第 4 句

**历史标记**　【已验收】

**当前放行**　HOLD

## OWN-07

运行所有者异常时由独立监督接管回收

**验收条件**　存在独立于所有者进程的监护与接管路径

**原实现锚点**　无（实现检索零命中）

**原证据位置**　无

**原架构对应**　W1「异常接管独立监督」

**历史标记**　【未做】

**当前放行**　HOLD

## OWN-08

主机锁防替换与降级收紧：锁文件以硬链接锚多钉一名（同体比对防替换），回收走原子改名认领，锁死可修复，降级路径收紧

**验收条件**　scripts/pg-host-lease.test.cjs 全部用例通过（scripts-unit.log 计 67 过 0 败）

**原实现锚点**　`scripts/lib/pg-host-lease.cjs:332`（硬链接锚）、`scripts/lib/pg-host-lease.cjs:235`（原子改名认领）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/scripts-unit.log`

**原架构对应**　本轮增量

**历史标记**　【已验收】

**当前放行**　HOLD

## TAD-01

所有 PG 连接（直跑与子进程）必须经连接层围栏校验本轮目标

**验收条件**　非本轮 host/port 或库名不在本轮族即拒绝

**原实现锚点**　`packages/platform-control/src/pg/pg-connection.ts:115`、`packages/platform-control/src/pg/isolated-test-target.ts:114`（assertUrlTargetsRound）、`packages/platform-control/src/pg/isolated-test-target.ts:160`

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-admission.log`

**原架构对应**　W2 第 1 句

**历史标记**　【已验收】

**当前放行**　HOLD

## TAD-02

隔离运行内基址取本轮规范；派生库不在场时从本轮模板克隆一次，在场则直连

**验收条件**　重启后同一派生库数据仍在

**原实现锚点**　`packages/platform-control/src/store.ts:997`（ensureControlDatabase）、`packages/platform-control/src/store.ts:973`（cloneControlDatabase）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-admission.log`、`evidence/arch-refactor-20261216/reports/run-live-w6-final.json`

**原架构对应**　W2 第 1-2 句

**历史标记**　【已验收】

**当前放行**　HOLD

## TAD-03

派生库命名稳定：同一路径始终同名库，Windows 下大小写归一

**验收条件**　大小写不同的同路径派生同名库；非 win32 不变

**原实现锚点**　`packages/platform-control/src/pg/control-store-target.ts:35`（normalizeStorePath）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-admission.log`

**原架构对应**　本轮增量

**历史标记**　【已实现待验】

**当前放行**　HOLD

## TAD-04

普通测试零逐例建库，库与 schema 上限不随用例数增长

**验收条件**　单次调用建库计数为 0、每次调用 1 个隔离实例

**原实现锚点**　`packages/platform-control/src/store.ts:839`（模板库克隆供给）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-recovery-budget.log`

**原架构对应**　W2 第 3 句

**历史标记**　【已验收】（3000→30000 规模验收未做）

**当前放行**　HOLD

## TAD-05

知识包 PG 测试统一准入，不直删库、不共享回退

**验收条件**　相关测试经统一包装器通过

**原实现锚点**　`packages/platform-knowledge/tests/writer-lease.test.ts:16` 等 5 个、`packages/platform-knowledge/tests/stg-12-rls-negative.test.ts:1`

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/knowledge-pg.log`

**原架构对应**　W2 第 2 句

**历史标记**　【已验收】

**当前放行**　HOLD

## TAD-06

生产代码不反向依赖测试目录

**验收条件**　src 下无对 tests/ 的 import

**原实现锚点**　`packages/platform-control/src/pg/isolated-test-target.ts:23`（import tests/isolated-pg-config）

**原证据位置**　无

**原架构对应**　本轮发现

**历史标记**　【未做】

**当前放行**　HOLD

## CMD-01

命令入队以 (orgId,region)+实体+action+业务版本+意图 ID 防重：同键同摘要不重复入队

**验收条件**　返回 DUPLICATE 且行数不变

**原实现锚点**　`packages/platform-control/src/pg/store/command-queue.ts:82`

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-command-protocol.log`

**原架构对应**　W3 第 1 句

**历史标记**　【已验收】

**当前放行**　HOLD

## CMD-02

同键异摘要拒绝且零写入

**验收条件**　抛 RUN_COMMAND_INTENT_CONFLICT，行数不变、原摘要不覆盖

**原实现锚点**　`packages/platform-control/src/pg/store/command-queue.ts:95`

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-command-protocol.log`

**原架构对应**　W3「规范摘要异体冲突」

**历史标记**　【已验收】

**当前放行**　HOLD

## CMD-03

原行效果不明时同摘要重发返回 UNKNOWN，不入队不覆盖

**验收条件**　返回 UNKNOWN 且 reason 为 EFFECT_UNKNOWN

**原实现锚点**　`packages/platform-control/src/pg/store/command-queue.ts:98`

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-command-protocol.log`

**原架构对应**　W3「不能确认进入UNKNOWN对账」

**历史标记**　【已验收】

**当前放行**　HOLD

## CMD-04

按实体串行：同 org 同实体存在更早未完成行时，后续不出队、不可认领

**验收条件**　认领返回空且零写入、不抛错

**原实现锚点**　`packages/platform-control/src/pg/store/command-queue.ts:110`（earlier 未完成行守卫）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-command-protocol.log`

**原架构对应**　W3「按实体串行」

**历史标记**　【已验收】

**当前放行**　HOLD

## CMD-05

业务写入与 outbox 同事务；handler 完成且代次与租户 scope 匹配才 ACK，围栏失败不 ACK

**验收条件**　旧代次 ACK 无效；FENCED 不折算 DONE

**原实现锚点**　`packages/platform-control/src/run-command/run-command-processor.ts:116`、`packages/platform-control/src/pg/store/command-effect.ts:53`

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-command-protocol.log`

**原架构对应**　W3「业务与outbox同事务」

**历史标记**　【已验收】

**当前放行**　HOLD

## CMD-06

围栏到达副作用目标：知识绑定本地写回与台账同事务，断连重开后效果保存且不重投

**验收条件**　过期认领按结果结算；重开后不重复执行

**原实现锚点**　`packages/platform-control/src/service.ts:5220`（applyKnowledgeBindingFenced）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-command-protocol.log`

**原架构对应**　W3「续租和epoch须到副作用目标」

**历史标记**　【已验收】

**当前放行**　HOLD

## CMD-07

租户事务注入：每事务设置租户上下文，消息租户复核，空白租户在工厂即拒绝

**验收条件**　五端口均经租户事务；空白租户抛 RUN_COMMAND_TENANT_REQUIRED

**原实现锚点**　`packages/platform-control/src/run-command/run-command-ports.ts:21`（RUN_COMMAND_TENANT_REQUIRED）、`packages/platform-control/src/run-command/run-command-ports.ts:30`（runInTenantTransaction）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-admission.log`

**原架构对应**　W3「租户事务注入」

**历史标记**　【已验收】

**当前放行**　HOLD

## CMD-08

生产调度按授权来源逐租户处理，单租户失败不阻断并留审计

**验收条件**　调度主体无 org 时仍逐租户处理

**原实现锚点**　`packages/platform-control/src/service.ts:5324`（processRunCommands）、`packages/platform-control/src/service.ts:5272`（runCommandTenantIds）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-admission.log`

**原架构对应**　W3 第 1 句

**历史标记**　【已验收】

**当前放行**　HOLD

## CMD-09

命令表纳入租户行级安全，并具备受限角色跨租户负测

**验收条件**　受限角色跨租户读写被拒

**原实现锚点**　`packages/platform-control/pg/rls-policies.sql:92`、`packages/platform-control/pg/rls-policies.sql:106`、`packages/platform-control/pg/control-schema.sql:1640`

**原证据位置**　无

**原架构对应**　W3「RLS真实目录及跨租户负测」

**历史标记**　【未做】（DDL 已登记，负测未做）

**当前放行**　HOLD

## CMD-10

控制面重启后未完成命令不重复产生副作用

**验收条件**　重启后状态保持、无重复副作用

**原实现锚点**　`packages/platform-control/src/pg/store/command-effect.ts:44`（重投幂等）、`packages/platform-control/src/service.ts:5324`

**原证据位置**　`evidence/arch-refactor-20261216/reports/run-live-w6-final.json`

**原架构对应**　W3「已成功未ACK不能盲重放」

**历史标记**　【已验收】

**当前放行**　HOLD

## CMD-11

遗留共享合同路径的回收、死信、列表带租户条件

**验收条件**　三函数 WHERE 含租户条件

**原实现锚点**　`packages/platform-control/src/command-outbox-store.ts:279`、`packages/platform-control/src/command-outbox-store.ts:291`、`packages/platform-control/src/command-outbox-store.ts:299`

**原证据位置**　无

**原架构对应**　本轮发现

**历史标记**　【未做】

**当前放行**　HOLD

## WDR-01

撤回水位按 (orgId,region,releaseId) 精确持久存储

**验收条件**　存量行归 legacy；阶梯三遍重放幂等

**原实现锚点**　`packages/platform-control/pg/control-schema.sql:1354`（release_withdrawals）、`packages/platform-control/pg/schema-ladder.sql:1385`（三元组主键）、`packages/platform-control/src/pg/store/misc-crud.ts:302`

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log`

**原架构对应**　W4「orgId+region+releaseId精确读取」

**历史标记**　【已验收】

**当前放行**　HOLD

## WDR-02

对账候选持久化，重启后仍能补记

**验收条件**　重启后新实例同库仍补记

**原实现锚点**　`packages/platform-control/src/service.ts:2953`（reconcileReleaseWithdrawals）、`packages/platform-control/src/service.ts:2913`（recordReleaseWithdrawalWatermark）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log`

**原架构对应**　W4「禁止靠Map」

**历史标记**　【已验收】

**当前放行**　HOLD

## WDR-03

跨租户不串：同 releaseId 不同 org 互不影响

**验收条件**　跨 org 用例通过

**原实现锚点**　`packages/platform-control/src/service.ts:2953`、`packages/platform-control/src/pg/store/misc-crud.ts:316`（按 org_id+region+release_id 查询）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log`

**原架构对应**　W4 第 2 句

**历史标记**　【已验收】

**当前放行**　HOLD

## WDR-04

撤回与交付互锁：交付最终事务内锁定水位行；先撤回则阻断交付，后撤回不回滚历史交付

**验收条件**　先撤回阻断、后撤回不回滚两用例通过

**原实现锚点**　`packages/platform-control/src/delivery.ts:106`（deliver）、`packages/platform-control/src/delivery.ts:99`（FOR UPDATE 锁水位行）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log`

**原架构对应**　W4「处理与交付的竞争」

**历史标记**　【已验收】

**当前放行**　HOLD

## WDR-05

对账只补记不删除，权威未撤的本地水位保留

**验收条件**　对账路径无 DELETE

**原实现锚点**　`packages/platform-control/src/pg/store/misc-crud.ts:302`（upsert 补记）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log`

**原架构对应**　本轮增量

**历史标记**　【已验收】

**当前放行**　HOLD

## RCL-01

召回请求持久化且幂等：同键同影响不重复、异影响整体回滚

**验收条件**　DUPLICATE 与 CONFLICT 两用例通过

**原实现锚点**　`packages/platform-control/pg/control-schema.sql:359`（recall_requests）、`packages/platform-control/src/service.ts:4425`（recallRequest）、`packages/platform-control/src/pg/store/recall-requests.ts:72`（recallRequestInsert）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log`

**原架构对应**　W4「独立授权召回」

**历史标记**　【已验收】

**当前放行**　HOLD

## RCL-02

召回影响面按授权范围过滤：越权包跳过并计数，不暴露包标识

**验收条件**　越权包跳过且 excluded=1

**原实现锚点**　`packages/platform-control/src/service.ts:4392`（packageVisibleTo）、`packages/platform-control/src/wiring/recall-wiring.ts:61`（excluded 计数）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log`

**原架构对应**　W4「独立授权」

**历史标记**　【已验收】

**当前放行**　HOLD

## RCL-03

召回队列可靠消费：原子认领、代次防双消费、失败重试、超限死信

**验收条件**　服务身份消费可完成；超限落 DEAD

**原实现锚点**　`packages/platform-control/src/service.ts:4475`（publishRecallRequests）、`packages/platform-control/src/scheduler.ts:221`

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log`

**原架构对应**　W4「召回内存队列须可靠消费」

**历史标记**　【已验收】

**当前放行**　HOLD

## RCL-04

召回消费只产出审计、影响清单发现与待办，不改历史 Run 与交付、不做临床处置

**验收条件**　消费路径无对历史表的写

**原实现锚点**　`packages/platform-control/src/service.ts:4475`、`packages/platform-control/src/scheduler.ts:221`

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log`

**原架构对应**　W4「历史Run和既有交付事实不可改」

**历史标记**　【已验收】

**当前放行**　HOLD

## RCL-05

召回授权沿用既有权限，不新增权限

**验收条件**　仍为 delivery.read 与 work.delivery

**原实现锚点**　`packages/platform-control/src/service.ts:4408`（recallImpactQuery）、`packages/platform-control/src/service.ts:4409`（delivery.read）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-withdrawal-recall.log`

**原架构对应**　本轮增量

**历史标记**　【已验收】

**当前放行**　HOLD

## RCL-06

召回请求表纳入租户行级安全，消费拍先取到期租户清单再逐租户进租户事务，受限角色不绕 RLS 即可见可消费本租户行

**验收条件**　静态对账 2 例过、受限角色跨租户负测 1 例过

**原实现锚点**　`packages/platform-control/pg/rls-policies.sql:95`（recall_requests 入租户数组）、`packages/platform-control/src/service.ts:4489`（runInTenantTransaction）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-recall-rls.log`、`evidence/arch-refactor-20261216/test-runs/control-rls-coverage.log`

**原架构对应**　本轮增量

**历史标记**　【已验收】

**当前放行**　HOLD

## FBR-01

知识反馈达到阈值自动撤销，与发布撤回、用户召回相互独立

**验收条件**　既有反馈账本与自动撤销开关生效

**原实现锚点**　`packages/platform-knowledge/src/feedback-ledger.ts:65`（阈值自动撤回）、`packages/platform-knowledge/src/feedback-ledger.ts:12`（自动召回阈值回调）

**原证据位置**　无

**原架构对应**　W4 第 1 句

**历史标记**　【沿用未复核】

**当前放行**　HOLD

## LOP-01

真实脱敏项目端到端编排：环境、选应用、暂存、R1、差异、沉淀、激活、R2、检索引用九步可一键执行

**验收条件**　九步各有状态与证据

**原实现锚点**　`scripts/lib/knowledge-loop/steps.mjs:53`（STEP_ORDER）、`scripts/knowledge-loop-acceptance.mjs:22`

**原证据位置**　`evidence/arch-refactor-20261216/reports/knowledge-loop-w5m.json`

**原架构对应**　W5 第 3 句

**历史标记**　【已实现待验】（w5m：六步过、ACCEPT 失败、R2/RETRIEVAL 未跑）

**当前放行**　HOLD

## LOP-02

R1 真实运行到真实终态并产出候选产物（dm-dvp）

**验收条件**　R1 终态 SUCCEEDED 且有产物

**原实现锚点**　`scripts/lib/knowledge-loop/steps.mjs:304`（stepRunRound1）

**原证据位置**　`evidence/arch-refactor-20261216/reports/knowledge-loop-w5m.json`

**原架构对应**　W5 第 3 句

**历史标记**　【已验收】

**当前放行**　HOLD

## LOP-03

差异证据满足沉淀核验形状（基线与候选 sha、页差异、归因）

**验收条件**　真比对产出 manifest

**原实现锚点**　`scripts/lib/knowledge-loop/steps.mjs:324`（stepDiffEvidence）、`scripts/dvp-round-comparison.mjs:6`（产出差异集 manifest）

**原证据位置**　`evidence/arch-refactor-20261216/reports/knowledge-loop-w5m.json`

**原架构对应**　W5「沉淀候选」

**历史标记**　【已验收】

**当前放行**　HOLD

## LOP-04

沉淀→治理验证激活→固定快照重启不漂移→下轮检索引用并采用

**验收条件**　四步各有证据

**原实现锚点**　`scripts/lib/knowledge-loop/steps.mjs:501`（stepCaptureKnowledge）、`scripts/lib/knowledge-loop/steps.mjs:570`（stepAcceptKnowledge）、`scripts/lib/knowledge-loop/steps.mjs:606`（stepRunRound2）、`scripts/lib/knowledge-loop/steps.mjs:639`（stepRetrievalCheck）

**原证据位置**　`evidence/arch-refactor-20261216/reports/knowledge-loop-w5m.json`

**原架构对应**　W5 第 3-4 句

**历史标记**　【未做】（CAPTURE 已过，ACCEPT 失败 K-01/K-02/K-04，R2/RETRIEVAL 未跑）

**当前放行**　HOLD

## LOP-05

对照无知识结果

**验收条件**　有与无知识两轮对照

**原实现锚点**　无

**原证据位置**　无

**原架构对应**　W5「对照无知识结果」

**历史标记**　【未做】

**当前放行**　HOLD

## LOP-06

四插件全覆盖（dm-dvp、dm-listing、dm-participants、dm-viz）

**验收条件**　四插件各有真实脱敏项目闭环证据

**原实现锚点**　无

**原证据位置**　无

**原架构对应**　W5 第 1 句

**历史标记**　【阻塞】（后三者无真实脱敏数据）

**当前放行**　HOLD

## ACC-01

控制面重启后工作、运行状态与产物持久（含 writer 租约过期后接管）

**验收条件**　重启后 work 仍在列表、三接口 200

**原实现锚点**　`scripts/lib/run-live/scenarios.mjs:42`（S4）、`scripts/lib/run-live/scenarios.mjs:47`（S5）

**原证据位置**　`evidence/arch-refactor-20261216/reports/run-live-w6-exit.json`

**原架构对应**　W6「重启恢复」

**历史标记**　【已验收】

**当前放行**　HOLD

## ACC-02

运行可中途取消

**验收条件**　终态 CANCELLED

**原实现锚点**　`scripts/lib/run-live/scenarios.mjs:37`（S3）

**原证据位置**　`evidence/arch-refactor-20261216/reports/run-live-w6-exit.json`

**原架构对应**　W6「真实场景」

**历史标记**　【已验收】

**当前放行**　HOLD

## ACC-03

终态后可再次发起

**验收条件**　再发起 HTTP 201

**原实现锚点**　`scripts/lib/run-live/scenarios.mjs:52`（S6）

**原证据位置**　`evidence/arch-refactor-20261216/reports/run-live-w6-exit.json`

**原架构对应**　W6

**历史标记**　【已验收】

**当前放行**　HOLD

## ACC-04

同一工作的并发约束

**验收条件**　并发第二 run 被拒 409

**原实现锚点**　`scripts/lib/run-live/scenarios.mjs:32`（S2）

**原证据位置**　`evidence/arch-refactor-20261216/reports/run-live-w6-reason.json`

**原架构对应**　W6

**历史标记**　【已验收】

**当前放行**　HOLD

## ACC-05

产物、发现、事件接口可用

**验收条件**　三接口 200

**原实现锚点**　`scripts/lib/run-live/scenarios.mjs:47`（S5）

**原证据位置**　`evidence/arch-refactor-20261216/reports/run-live-w6-exit.json`

**原架构对应**　W6

**历史标记**　【已验收】

**当前放行**　HOLD

## ACC-06

固定并发下的规模与容量验收

**验收条件**　并发规模、资源峰值有界

**原实现锚点**　无

**原证据位置**　无

**原架构对应**　W2 第 3 句、W6「规模」

**历史标记**　【未做】

**当前放行**　HOLD

## ACC-07

真实 UI 验收

**验收条件**　官方浏览器技能下工作台可用

**原实现锚点**　无

**原证据位置**　无

**原架构对应**　W6「UI真测」

**历史标记**　【未做】

**当前放行**　HOLD

## ACC-08

全量门禁通过

**验收条件**　verify-all 完整跑完且退出码 0

**原实现锚点**　`scripts/verify-all.cjs:603`（整轮预算 1300 库 / 24GiB 按实测定值）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/verify-all-final.log`（51/51、EXIT=0）

**原架构对应**　W6「逐条留证」

**历史标记**　【已验收】

**当前放行**　HOLD

## ACC-09

操作者验收 HTTP 入口：权威侧 /acceptance/operator 路由、knowledge-accept --url 直连模式与 W5 编排接线（--acceptance-spec 提供才调激活，未提供如实保持 CANDIDATE）

**验收条件**　路由、直连与接线测试 4 例全过

**原实现锚点**　`packages/platform-knowledge/src/http.ts:426`（路由）、`scripts/knowledge-accept.mjs:63`（--url 直连）、`scripts/lib/knowledge-loop/knowledge-http.mjs:47`（编排接线）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/knowledge-operator-acceptance.log`

**原架构对应**　W5「沉淀候选」

**历史标记**　【已验收】

**当前放行**　HOLD

## ACC-10

S2 并发约束场景去时序化：发起前先解析控制面启动行定位控制库并轮询 writer_lease 查对库确认，不靠固定时序假定

**验收条件**　run-live-env 单测 5 例、run-live-scenarios 单测 18 例通过；real-run-live 最终轮（run=538363d589f9）S2 PASS，并发第二 run 以 HTTP 409 被拒

**原实现锚点**　`scripts/lib/run-live/env.mjs:411`（parseControlPgTarget）、`scripts/lib/run-live/env.mjs:445`（轮询 writer_lease）、`scripts/lib/run-live/scenarios.mjs:214`（S2 契约）

**原证据位置**　`evidence/arch-refactor-20261216/reports/final/run-live-final.json`、`evidence/arch-refactor-20261216/test-runs/real-run-live.log`

**原架构对应**　W6「真实场景」

**历史标记**　【已验收】

**当前放行**　HOLD

## OBS-01

运行失败与状态不明的原因可查：进入发现、事件与尝试记录

**验收条件**　失败后 findings 含原因、attempts 含 detail

**原实现锚点**　`packages/platform-control/src/runs.ts:234`（FAILED 汇聚）、`packages/platform-control/src/runs.ts:245`（UNKNOWN 汇聚）、`packages/platform-control/src/service.ts:9164`（recordFailureFinding）、`packages/platform-control/src/service.ts:9146`（runAttempts）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-observability.log`

**原架构对应**　W6

**历史标记**　【已实现待验】

**当前放行**　HOLD

## OBS-02

无进展上限可配置且默认值不变

**验收条件**　非法值回默认

**原实现锚点**　`packages/platform-control/src/autonomy/no-progress-wiring.ts:36`（defaultNoProgressLimits）、`packages/platform-control/src/autonomy/no-progress-wiring.ts:52`（非法回落默认）、`packages/platform-runtime/src/failure/no-progress.ts:11`（NoProgressLimits）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-command-protocol.log`

**原架构对应**　W6

**历史标记**　【已实现待验】

**当前放行**　HOLD

## OBS-03

模型网关重派原因可追溯底层错误

**验收条件**　重派 detail 含类别与错误前缀

**原实现锚点**　`packages/platform-control/src/service.ts:487`（gatewayErrorKindOf）、`packages/platform-control/src/service.ts:484`（GATEWAY_RETRY_POLICY）

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-observability.log`

**原架构对应**　W6

**历史标记**　【已实现待验】

**当前放行**　HOLD

## OBS-04

开发替身部署的隔离豁免须显式标记并留痕

**验收条件**　未标记时不豁免；豁免有 warn

**原实现锚点**　`packages/platform-control/src/service.ts:10938`（exit_scope_development_double_exempt warn）；`packages/platform-control/src/bootstrap.ts`、`packages/platform-control/src/child-worker.ts` 未核实

**原证据位置**　`evidence/arch-refactor-20261216/test-runs/control-observability.log`

**原架构对应**　W6

**历史标记**　【已验收】

**当前放行**　HOLD
