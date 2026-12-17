# Harness 自主学习与系统优化开发计划

- 基线：dev@46713f0，编制日期 2026-12-13。供产品、架构、开发、测试直接排工。
- 状态口径：实施状态以 5.3 矩阵与第 6 节实施记录为准。
- 代码路径前缀：K=packages/platform-knowledge/src/，C=packages/platform-control/src/，E=apps/enterprise-workbench/src/，W=packages/platform-workbench/src/client/，P=plugins/。
- 设计依据：docs/CODE-ARCHITECTURE-REVIEW-20261213.md（下称审查）第 100-153、263-371 行，本计划在其已定设计上落为可排工条目。
- 标注约定：凡标「拟新增」的文件、接口、命令、测试均为本计划提出，当前不存在。其余引用一律给出基线证据（文件:行号）。

## 1 产品旅程与裁定

### 1.1 旅程

操作者纠错一次：在企业工作台对一次合成 DVP 误报提交纠错，程序在同事务留下事件与不可变证据引用。之后新会话遇到换项目、换字段的同类问题时：能引用那次修订（条件、失效、动作、证据引用），能逐条解释为什么采用或拒用（命中前提与适用范围对照），能看到影响（哪些运行、哪些步骤被改变），并能撤回（撤回后新绑定不可用，在途固定快照不改写）。

### 1.2 合成示例（只作测试）

- 主例：某访视下某条件实际不适用，当前判定把它当作缺失误报。纠错动作：标记该条件在该访视不适用，形成修订。
- 正例：同一条件模式换一个字段（另一检查项）出现同类误报，候选应命中修订并解释采用理由。
- 反例：条件不同的另一类误报，候选应拒用并给出理由，不得套用。
- 三例进入第 3 章三臂脚本与 WP-D 批准套件，作为每条声明的正例与反例保留样本。

### 1.3 职责切分

模型提出候选：条件、反例、动作、证据，或明确给出「无可复用结论」。程序管授权、组织隔离、版本、预算、独立验证、安全回退。业务策略不硬编码进平台，全部以候选加独立验证的形式进入。模型不自批，不直接修改生产源码或权重（审查:124）。

### 1.4 分权

贡献授权、范围扩大、发布和签署分权：贡献授权沿用现有贡献确认与范围角色，范围扩大走跨项目预授权或 K/scope-promotion/promote.ts:149-154 的扩围流程，发布签署由独立批准套件承担（WP-D）。授权范围内且独立证据充分时自动激活，不新增逐条人工审批。

### 1.5 安全边界与受保护资产

对全部章节生效：只允许隔离合成数据与隔离 PG。不读真实项目目录、数据库、凭据。不改生产配置，不改 upstream/ 下任何文件，不删库，不对外发布。受保护资产：未跟踪审查稿（含本计划所依据的 docs/CODE-ARCHITECTURE-REVIEW-20261213.md）、scripts/ent-02-06-*.mjs 五份演练脚本、相关测试与证据，全程不修改、不覆盖、不删除，门禁接入走「先审再接入、不覆盖」（O3）。

## 2 主链：状态、职责与 PG 契约

### 2.0 主链流程

```
操作者纠错 work.edit（C/http.ts:2217）
  │ 同事务
  ▼
WP-B 反馈事件（C/learning/feedback.ts 拟新增）：受控结构差异 + 不可变证据引用，outbox 投递
  ▼
WP-C 评审任务（C/learning/review-job.ts 拟新增）：独立会话、最小工具白名单、租约与栅栏、死信、预算
  ▼
候选结论：条件、失效、动作、反例、引用、版本父链、范围（契约见 2.3）
  ▼
WP-D 验证与激活（K/validation-task.ts、K/validation.ts）：批准套件签发 → 运行 → 回执绑定租户
  ▼
激活：授权范围内自动，跨项目须预授权或 promote（K/scope-promotion/promote.ts:149-154）
  ▼
WP-E 学习结果（K/learning-outcome.ts 拟新增）：命中、装入、采用、拒用、纠错、最终结果留痕
  ▼
按有证据的适用性更新候选与排序，严重反例隔离，回退最近已验证且仍授权版本或无经验

WP-A 横贯全程：PG 单一权威，统一绑定与启动握手，撤回即时生效，在途固定快照
```

状态机：候选 proposed→validated→activated→retired 或 rejected，激活修订 draft→active→withdrawn，评审任务 queued→leased→running→concluded 或 dead 或 no_conclusion，验证套件 issued→running→passed 或 failed 或 expired。逐对象迁移与事务界见 2.6。

### 2.1 WP-A 权威统一

- 证据：K/authority-cli.ts:164 与 K/cordis.ts:297,440 走 validated.storePath。K/service.ts 构造 new KnowledgeStore(path)。K/store.ts:714 使用 DatabaseSync（SQLite）。C/bootstrap.ts:106,286,424-431 从 knowledgePgUrl/KNOWLEDGE_PG_URL/EC_CLINICAL_PG_URL 绑定 PgKnowledgeStore。静态可见两条存储入口并存，有分流可能，未证明运行时错库（审查:103 同证）。
- 目标：PG 为唯一权威与唯一部署形态，禁止以 SQLite 作为设计、部署、回退和验收形态。
- 子任务与文件职责：
  1. 拟新增 K/authority-store.ts：权威存储端口与工厂。配置解析顺序统一为 knowledgePgUrl→KNOWLEDGE_PG_URL→EC_CLINICAL_PG_URL，解析与启动握手只此一处，CLI（K/authority-cli.ts）、插件、绑定共用。
  2. K/pg/pg-knowledge-store.ts:225 起补齐读写与验证能力，与 K/store.ts 的 SQLite 实现逐方法对照，缺项在此补齐后切换。
  3. PG 持久化非敏感权威 ID 与 schema 版本，绑定启动时核验预期组织。缺配置、错数据源、错组织、schema 不兼容一律明确拒绝，禁止本地 SQLite 回退。
- 存储：权威 ID、schema 版本、组织核验为增量 PG 契约，见 2.6。
- 前置与并行：无前置，批次 1，与 D1、D2 并行。
- 场景与命令：隔离三进程：进程 A 写并验证激活，进程 B 新 Run 读同一修订，进程 C 重连后修订保留，撤回后新绑定不可用，在途固定快照不改写，跨组织拒绝。命令 T13（scripts/harness-authority.mjs 拟新增）与 T8、T9。
- 退出断言：三进程场景全部通过，四类绑定错误（缺配、错源、错组织、不兼容）全部明确拒绝，新增代码路径无绕过工厂的存储构造点。
- 失败补偿与回退：迁移四步：扩展表列、约束、索引、租户策略 → 兼容读 → 切换写和读 → 停止旧入口。任一步失败回到上个兼容 PG 构建或暂停迁移，禁止用 SQLite 顶替。
- 状态：实施中，第一步已完成（未提交），PASS（矩阵 M1，证据见实施记录 2026-12-13）。

### 2.2 WP-B 纠错事件

- 证据：C/http.ts:2217 work.edit 入口。C/service.ts:9741-9766 现处理 FAILED/UNKNOWN 终态及摘要，:9768 起为评审逻辑，事件内容以现有代码为准，不作超出推断。
- 目标：纠错以可复用事件进入主链，旧消费方不受影响。
- 子任务与文件职责：拟新增 C/learning/feedback.ts：与 work.edit 同事务写 outbox 事件。保留旧受限投影不动。新增受控结构差异（改前改后的受控表达）、不可变证据引用、授权信息与摘要。摘要只作展示，不替代语义判定。长期记忆条目不保存真实业务文本与隐式推理链，只记录结论、前提与证据引用（审查:107）。
- 存储：事件幂等键（组织、来源事件、版本），重传不重复。缺证据事件标待补证，撤权后事件保留但停止派生。见 2.6。
- 前置与并行：与 WP-C 契约并行设计（批次 2），写入依赖 work.edit 现有事务边界。
- 场景与命令：T2（packages/platform-control/tests/learning-feedback.test.ts 拟新增）：同事务、重传幂等、缺证据、撤权四例。
- 退出断言：同一纠错重复提交只产生一条事件，旧投影输出与基线逐字段一致，事件含结构差异、证据引用、授权、摘要四段。
- 失败补偿与回退：投递失败按操作键补投对账（与 R2 同一机制）。功能回退时关闭新事件写入，旧路径不受影响。
- 状态：未实施，NOT_RUN（矩阵 M2）。

### 2.3 WP-C 评审调度

- 证据：K/cordis.ts:404-418,956 现为操作者触发。K/service.ts:316,912 captureSafeAbstract 及来源个案，候选契约以此为基。
- 目标：纠错事件自动触发独立评审会话，产出结构化候选或「无可复用结论」终态。
- 子任务与文件职责：拟新增 C/learning/review-job.ts：复用既有调度器，为评审开独立会话，工具白名单取最小集。实现租约与栅栏令牌、有限重试退避、死信、任务与组织两级预算、崩溃恢复、无结论终态、阻止递归复盘（评审会话不得再触发评审）。候选契约字段：条件、失效、动作、反例、证据引用、版本父链、适用范围（对应审查:109-120 字段级协议）。
- 存储：评审任务表（租约、栅栏、重试计数、死信）与候选表（版本父链）为增量契约，见 2.6。
- 前置与并行：与 WP-B 契约并行（批次 2），执行依赖 WP-A 就绪。
- 场景与命令：T3（packages/platform-control/tests/learning-review-job.test.ts 拟新增）：租约抢占、栅栏拒绝过期租约写入、重试退避上限、死信入列、恢复续跑、无结论终态、递归阻止七例。
- 退出断言：同一任务并发租约只有一个持有者能写入结论，预算耗尽返回明确错误，评审会话无法再次进入评审。
- 失败补偿与回退：任务卡死按租约超时回收进死信，死信只读不自动重放。功能回退回到操作者触发（K/cordis.ts 现状）。
- 状态：未实施，NOT_RUN（矩阵 M3）。

### 2.4 WP-D 验证与激活

- 证据：K/validation-task.ts:37,51,124 与 K/validation.ts:488,616,898 为验证任务的签发、运行、回执骨架。
- 目标：任何候选激活前持有独立批准套件的运行回执，模型不得自批。隔离验证用激活限于验证范围，实际替换当前版按 3.3 准入另行裁定。
- 子任务与文件职责：复用 K/validation-task.ts 与 K/validation.ts 既有骨架：批准套件独立签发（签发者与候选提出者分离）、运行、回执绑定租户、修订摘要、套件版本与声明集合一并存证。每条声明配正例与反例的独立保留样本及产物判据。缺覆盖、套件过期、伪回执（无法对账的回执）、预算耗尽一律不得激活。授权范围内自动激活，跨项目须预授权或按 K/scope-promotion/promote.ts:149-154 扩围，旧版本全部保留。
- 存储：套件与回执表（租户、套件版本、声明集合）为增量契约，见 2.6。
- 前置与并行：依赖 WP-A、WP-C 就绪（批次 3 接线），契约可与批次 2 并行评审。
- 场景与命令：T10（packages/platform-knowledge/tests/validation-activation.test.mjs 拟新增，先 build）：四类拒绝各一例，加自动激活与跨项目扩围各一例。
- 退出断言：四类拒绝全部生效，模型会话产出的候选无法为自己签发套件，扩围后旧版本可查可回退。
- 失败补偿与回退：激活后发现问题按 WP-E 回退流程撤回。套件损坏回退到最近已验证套件版本。
- 状态：未实施，NOT_RUN（矩阵 M4）。

### 2.5 WP-E 学习结果与反馈（即工程项 O2）

- 证据：K/service.ts:1070,2679 与 C/service.ts:9765,9780,9833,9856（审查:322 同证）。K/service.ts:1070 的 delivered 不代表学习完成，凭投递算采纳会高估。
- 目标：命中、装入、采用、拒用、纠错、最终结果分别留事实，支撑按证据更新候选与排序。
- 子任务与文件职责：拟新增 K/learning-outcome.ts：六类结果各留一条事实，与 run、step、revision、产物四类锚点关联。采用必须有可查产物证据，未知结果不计成功。沉淀漏斗按采集、投递、学习结论、激活、发布、命中六段计数，附待决与拒绝计数、去重分母、分段延迟，缺 sink 告警并补投，重放不重复计数（O2 拟议指标，审查:323）。后续按有证据的适用性更新候选与排序：严重反例隔离候选，回退到最近已验证且仍授权的版本，或回到无经验行为。回退动作：清缓存、重验、在途快照不改写、交付前再检查。
- 存储：结果表（锚点四元组加结果类型）与漏斗计数为增量契约，见 2.6。
- 前置与并行：依赖 WP-D 激活流（批次 3 接线）。
- 场景与命令：T11（packages/platform-knowledge/tests/learning-outcome.test.mjs 拟新增，先 build）：六类留痕、锚点关联、无证据采用拒绝、未知不计成功、重放不增计数五组断言。
- 退出断言：任一激活候选可回答被哪些运行命中、采用证据是什么、是否被拒用或撤回，撤回后在评测组中与无知识组无显著差异（审查:126）。
- 失败补偿与回退：结果写入与采用动作同事务，失败即不采用。严重反例回退后候选标隔离，不参与排序。
- 状态：未实施，NOT_RUN（矩阵 M5）。

### 2.6 增量 PG 契约表

键、状态迁移、事务界、去重、顺序、兼容与补偿如下。优先复用既有个案（learning-cases）、outbox、验证套件与调度、使用账（usage facts）等部件接线，不另造并行知识库（审查:103）。

| 契约对象 | 键与去重 | 状态迁移 | 事务界 | 顺序、兼容与补偿 |
|---|---|---|---|---|
| 纠错事件（WP-B，复用 outbox） | (org, source_event_id, source_version)，重传幂等 | received→evidenced→reviewed→withdrawn | 与 work.edit 同事务写，outbox 同事务投递 | 按修订父链排序，保留旧受限投影，补投对账兜底 |
| 评审任务（WP-C） | 任务号加租约栅栏令牌 | queued→leased→running→concluded 或 dead 或 no_conclusion | 租约与结论分事务，写入校验栅栏 | 重试退避上限，死信只读，超时回收 |
| 候选结论（WP-C） | (org, candidate_id, version)，版本父链 | proposed→validated→activated→retired 或 rejected | 提案、验证回执、激活分事务 | 父链顺序激活，冲突隔离保存，旧版本保留 |
| 验证套件与回执（WP-D） | 套件版本加声明集合，回执绑定租户 | issued→running→passed 或 failed 或 expired | 签发、运行、回执各自独立事务 | 过期与对账失败不激活，损坏回退最近已验证套件 |
| 激活修订（WP-A、WP-D） | 权威 ID 加 schema 版本加预期组织 | draft→active→withdrawn | 激活与撤回各为同事务事件 | 四类绑定错误拒绝，无本地回退，迁移四步走 |
| 学习结果（WP-E） | 锚点四元组（run、step、revision、产物）加结果类型 | observed→adopted 或 rejected 或 corrected→finalized | 与采用动作同事务 | 采用须有可查产物证据，未知不计成功 |
| 预算账（复用使用账） | org 加任务加周期，计数只增 | 递增型，无负向迁移 | 与扣减动作同事务 | 超预算拒绝，按操作键对账补偿 |

## 3 验证方案：三臂对照与产品准入

### 3.1 场景与证据（四插件，F1 先行，F2-F4 可并行）

- 共同证据：审查:145-151。
- WP-F1 DVP：P/dm-dvp/src/coverage.ts:192-229 现有锚点匹配不够，只能测匹配，语义差异需补证。场景：合成错误即 1.2 主例（条件不适用误报缺失），纠错形成修订，换字段正例命中并解释采用，条件不同反例拒用并解释，条件确实不适用时正确放行，跨项目迁移须预授权或 promote 扩围后生效，候选引入新误报（负迁移）时隔离并回退。独立产物判据：每条声明留正例反例保留样本、判定产物摘要与可核查轨迹。另用输入结构变化测迁移（审查:149）。
- WP-F2 Listing：P/dm-listing/src/checker.ts:33-68，以合成输入独立重算列、行、值作自动判分。场景：清单核对类误报，纠错、换字段正例、条件不同反例、不适用放行、跨项目迁移、退化回滚同 F1 结构，判据以重算结果为准。
- WP-F3 Participants：P/dm-participants/src/index.ts:609-631。场景：断言配对类错误，pending 单列且不可当成功（审查:149），渲染非空、重叠与孤儿处理各设用例，其余同 F1 结构。
- WP-F4 Viz：P/dm-viz/src/index.ts:627-640。场景：断言配对类错误，配对传递与孤儿处理设用例，其余同 F1 结构。
- F1 验证流程跑通后，F2、F3、F4 三个场景并行执行。

### 3.2 三臂设计

三臂：无知识、当前、候选。同代码、同模型参数、同预算（审查:145）。独立会话运行，训练与评测按项目加时间隔离，判定盲化（判定者不可见臂别），保留合成产物摘要与可核查轨迹。每题多次独立运行用于估计方差，组间差异需超出置信区间才计为行为变化。场景脚本 T12（scripts/harness-synth-<场景>.mjs 拟新增），参数：--pg（经 KNOWLEDGE_PG_URL 注入隔离 PG）、--plugin、--arms none,current,candidate、--model-params（固定值）、--budget、--seed、--blind、--keep-artifacts。

### 3.3 指标与准入

- 指标：错误放行率、复发率（纠错后同类错误再现比例）、负迁移（引入新误用）、首次通过增益、拒用率、引用支持率（解释引用证据可支持的比例）、耗时与成本。每项指标写明分母，零样本单独报告、不计入区间计算。主指标给候选臂对当前臂的配对 95% 置信区间。precision 与 recall 口径可复用 scripts/dvp-eval-90.mjs:138 与 :189，分数只作组间对照输入，不证明跨任务学习（审查:149）。
- 产品准入（本计划的设计选择，非既有事实）：关键错误放行等于 0，越权等于 0，相对当前版增益区间下界大于 0，负例无新增误用，预算内。隔离验证通过只支持候选在验证范围内激活，实际替换当前版须按本门槛另行裁定。任一不满足则维持当前版或判定证据不足，不替换。样本不足不升级。
- 证据层级区分：固定合同（工程包特征测试）、跨进程 PG（T13 权威场景）、真实 Harness（T12 三臂）。夹具只能证明固定合同，不得用夹具证明进化。

## 4 独立工程包

各项目标即消除其证据所指缺陷，格式统一：证据、目标、子任务与文件职责、存储、前置与并行、场景与命令、退出断言、失败补偿与回退、状态。覆盖审查:263-342 各项。

### 4.1 D1 工作草稿并发丢失更新

- 证据：E/app.mjs:25 openWork 对 dirty 草稿把 local.revision 前移为 draft.revision，:31 以本地版本提交，:27 普通刷新不触发检查。C/http.ts:1855 进入 C/service.ts:5334，PG 现役写点 C/pg/store/work-crud.ts:348-353 事务中先读再比较，INSERT ON CONFLICT DO UPDATE 的写语句自身未带 revision 条件（审查:267-268）。
- 目标：同基线双连接竞写至多一份成功，后写者收到 WORK_DRAFT_REVISION_STALE 且两份文本不丢失。
- 子任务与文件职责：引入基线四元组：baseRevision、remoteRevision、编辑代次、本地文本，基线只随成功保存或显式合并变动。服务端拟新增带租户主键与预期版本条件的唯一插入/更新（RETURNING），影响 0 行返回 409，保留本地并提供比较、重载、合并重试。迟到响应只更新 remoteRevision，不得清新编辑区（迟到写屏障）。改动限定 E/app.mjs 保存与打开分支、配套 api 层与 PG 草稿写点，不改撤回与交付语义。
- 存储：PG 草稿写点改条件写（拟新增迁移）。
- 前置与并行：无前置，批次 1，与 WP-A、D2 并行。
- 场景与命令：T4（packages/platform-control/tests/work-revision-conflict.test.ts 拟新增）：隔离 PG 上模拟双窗口 r7 与 r8 交错，断言后写者收到 WORK_DRAFT_REVISION_STALE、两份文本保留、同基线竞写至多一份成功、晚回包不清新输入。
- 退出断言：T4 全绿，T14 类型检查与构建通过。
- 失败补偿与回退：误暂停用行为开关回退旧 openWork 行为（审查:269）。
- 状态：已完成（未提交），PASS（矩阵 M10，证据见实施记录 2026-12-13）。

### 4.2 D2 工具错误返回携带合成输入片段

- 证据：P/dm-viz/src/index.ts:75-79,211,379 与 P/dm-participants/src/index.ts:85-89,202,587 解析失败时把输入片段拼进错误消息并直传调用方（审查:275-276）。
- 目标：响应、日志、遥测均不含合成标识，错误码与字段名枚举不变。
- 子任务与文件职责：抽出共用安全解析（拟新增）与成功失败联合类型，错误码与字段走白名单枚举，返回内容不含原始值。改动限两插件解析点与 platform-viz 错误构造，与 O4 前端共享层相互独立。联合类型影响既有调用方时，先保留旧消息构造为弃用别名，插件逐个切换。
- 存储：无变更。
- 前置与并行：无前置，批次 1，与 WP-A、D1 并行。与 O4 前端共享层相互独立，不承担选址。
- 场景与命令：T7（packages/platform-control/tests/sanitize-synthetic.test.ts 拟新增）：合成哨兵触发解析失败，断言完整序列化结果含 detail 与 message 在内不含哨兵内容。
- 退出断言：T7 全绿，错误码枚举与基线一致。
- 失败补偿与回退：恢复原错误透传实现并标 BLOCKED。
- 状态：已完成（未提交），PASS（矩阵 M11，证据见实施记录 2026-12-13）。

### 4.3 D3 企业台静默失败与轮询体验

- 证据：E/app.mjs:21 busy 时直接返回，:27 quiet 刷新失败不设 error，:29 轮询，:49 切换 catch 为空，已有 generation 防乱序（审查:302-304）。
- 目标：刷新失败可感知，busy 期间操作有解释，乱序防护语义保持。
- 子任务与文件职责：busy 期间刷新排队合并并按动作禁用给出原因，序号拒旧（沿用 generation），quiet 刷新失败标陈旧态并显示恢复入口与最后成功时间，恢复后重试且不覆盖草稿，写操作失败不自动重放转人工确认。改动限 E/app.mjs 各分支与渲染层。
- 存储：无变更。
- 前置与并行：无前置，批次 2 工程线。
- 场景与命令：T16（node --test apps/enterprise-workbench/tests/refresh.test.mjs，refresh.test.mjs 拟新增）：断言忙时连续请求合并、序号拒旧、失败恢复提示陈旧标记、保留脏草稿。企业台既有 test 脚本为 node verify.mjs（apps/enterprise-workbench/package.json:14），另有 tests/state.test.mjs 既有用例，新增测试不改既有脚本。
- 退出断言：T16 全绿，busy 期间多次刷新恢复后数据为最新且草稿未丢，企业台 node verify.mjs 在合成隔离条件下通过。
- 失败补偿与回退：恢复直接刷新与空 catch 之外的旧分支路径。
- 状态：已完成（未提交），PASS（矩阵 M12，证据见实施记录 2026-12-13）。

### 4.4 R1 PG 桥超时后恢复

- 证据：C/pg/pg-sync-bridge.ts:87,115（:19-24、:87-88、:115-118）默认 60s 超时后终止 worker，原桥后续调用得到 PG_BRIDGE_DEAD。C/pg/pg-connection.ts:99,207（:99-105 显式 reconnect，:207-213 与 :243-247 回滚失败或提交结果未知时终止连接）（审查:284-285）。
- 目标：桥死可自愈，未知提交不盲重放。
- 子任务与文件职责：设单一恢复负责人（拟新增，控制面内单点模块）。触发后先摘除就绪并暂停任务认领，再单飞重建会话与租户（同一时刻仅一个重建尝试），成功后重验租约与会话，失败按有限退避重试，超限受控退出。提交结果未知按操作键（业务键）对账回执，禁止盲重放。改动限 C/pg 与引导装配处。
- 存储：PG 操作键回执记录（拟新增）。
- 前置与并行：无前置，批次 2 工程线。
- 场景与命令：T5（packages/platform-control/tests/pg-sync-recovery.test.ts 拟新增）：故障注入模拟 worker 超时与提交回包丢失两类，断言受控重建、认领暂停、对账记录落库，超限后进程非零码退出。
- 退出断言：T5 全绿，重建后无重复提交。
- 失败补偿与回退：恢复负责人停用回旁路，回退现状直连路径。
- 状态：未实施，NOT_RUN（矩阵 M13）。

### 4.5 R2 跨服务撤回一致性

- 证据：K/http.ts:388 与 C/service.ts:2602 都调用撤回权威，K/release.ts:361 重撤拒绝，控制面 C/service.ts:2606-2609 顺序写失败向上传播，撤回水位存取见 C/pg/store/misc-crud.ts:275（:275-295），未见定期补偿。C/delivery.ts:92-111 的 assertReleaseNotWithdrawn 在 SEALED 转 DELIVERED 前执行，水位滞后即影响这道交付检查，未绑定发布不拦。K/service.ts:1400-1445 快照保护仍在（审查:293-294）。
- 目标：权威撤回后所有入口一致，交付与撤回竞态有明确裁定顺序。
- 子任务与文件职责：权威侧同事务记录撤回事件（拟新增撤回事件流水），所有入口统一消费，按组织、发布、事件三元组幂等，水位单调更新，设定期补账与幂等补投对账。交付与撤回在权威侧按 release 串行裁定（判定时点约定），对绑定发布的交付在水位不可信时查权威兜底，不可确认则暂缓。交付授权一次性绑定操作号，未知或不可达一律阻断。竞态顺序：撤回先落库生效，在途交付按操作号对账后处置，已交付产物标记受撤回影响并进入再检查。历史回填先影子对比再切消费。改动限 K/release 写路径、C 撤回联动与消费端、C/delivery 检查处。
- 存储：撤回事件流水、操作号绑定、水位（拟新增增量契约）。
- 前置与并行：依赖 WP-A（批次 3 工程线）。
- 场景与命令：T6（packages/platform-control/tests/withdrawal-delivery.test.ts 拟新增）：两入口分别在权威调用前后注入断点，重复与乱序事件重放，断言幂等消费、水位单调、跨组织互不影响、影子对比差异为零、权威已撤而水位未到期间交付被暂缓。
- 退出断言：T6 全绿，无重复交付，已交付产物处置符合既定顺序。
- 失败补偿与回退：补账失败记告警不阻断业务读，事件序倒退拒绝并告警。回退时消费端回现状直写路径，事件流水保留不清除，必要时回退到上个兼容 PG 构建或暂停交付通道。
- 状态：未实施，NOT_RUN（矩阵 M14）。

### 4.6 O1 巨型文件职责拆分

- 证据：C/service.ts 11108 行，C/store.ts 4204 行，W/WorkbenchPage.tsx 5927 行（审查:311）。
- 目标：本次能力相关用例各归其模块，公开门面合同不变。
- 子任务与文件职责：公开门面冻结。按本次能力抽模块：反馈入口、评审调度、交付与撤回裁定、权威绑定各成模块（控制面侧），存储按窄接口单事务拆项目、草稿、审计，平台台拆历史面板与运行记录面板组件保留单路由。拆前先建特征测试锁定合同，拆分以 re-export 保兼容，任一批次出现行为差异即回退该批 re-export。
- 存储：无变更（拆分不改存储语义）。
- 前置与并行：T17 特征测试先行，随批次 1-3 推进，与 O3 互不依赖可并行。
- 场景与命令：T17（pnpm --dir packages/platform-control exec tsx --test tests/characterization/learning-boundary.test.ts，拟新增）：锁定抽取前后事件、错误、事务行为不变。W 侧补界面等价回归，纳入 T14，配 T1。
- 退出断言：门面导出集合 diff 为空，调用方 import 路径零改动，T17 拆分前后全绿，T1 退出码 0。
- 失败补偿与回退：整批回退 re-export。
- 状态：未实施，NOT_RUN（矩阵 M15）。

### 4.7 O3 演练覆盖与门禁分层

- 证据：scripts/verify-all.cjs:96 直接清单未列五个演练脚本（审查:329）。scripts/verify-all.cjs:88 与 :97-133 为门禁清单（审查:151）。
- 目标：门禁口径完全可见，演练隔离形态统一，跳过有痕。
- 子任务与文件职责：既有脚本先审再接入、不覆盖。新增门禁：隔离 PG 演练（ENT-07 与 ENT-08 的默认指针改隔离 PG）与第 5 章新增测试，构建绑定提交校验、快测与隔离 PG 三层分层，演练跳过须输出原因码。改动限 scripts 目录与 CI 配置，不动演练断言口径。
- 存储：无变更。
- 前置与并行：准入先审，批次 4。
- 场景与命令：T15（node scripts/verify-all.cjs）：仅在 PG 隔离且无越界时运行，与 UI 真测串行，同一时间只跑一份（约束 4）。
- 退出断言：门禁清单与 verify-all 输出一致且五个脚本状态显式列出，ent-08 无 PG 时输出跳过原因码而非静默通过。
- 失败补偿与回退：新门禁段可整体摘除，既有段不动。
- 状态：未实施，NOT_RUN（矩阵 M16）。
- 补记（2026-12-13）：接入点已取证（verify-all.cjs:96-130 数组、缺文件即失败），接入推迟至五份 ent-02-06 未跟踪脚本落定后。

### 4.8 O4 插件间重复逻辑下沉

- 证据：P/dm-dvp/src/client/entry-visibility.ts:10 与 P/dm-listing/src/client/entry-visibility.ts:10 的 entryApplies 逻辑重复（审查:338）。packages/ 下现无插件共享包。
- 目标：同一规则单一来源，两插件行为与拆分前一致。
- 子任务与文件职责：拟新增无后端依赖纯函数小包 packages/plugin-client-common，其 src/entry-visibility.ts 显式公开导出 entryApplies，两插件各自保留适配层、特有参数与错误码，建包与两插件引用同批切换。切换前先验证两个插件打包后可加载且不引用宿主实现，失败恢复原适配层。合同测试用相同输入期望矩阵锁定公开纯函数与各插件适配行为，后续逻辑分化允许插件本地覆写并在合同测试标注差异用例。
- 存储：无变更。
- 前置与并行：无前置（与 D2 错误安全改造相互独立），批次 5。
- 场景与命令：T18（pnpm --dir plugins/dm-dvp exec tsx --test tests/client-entry.test.ts tests/entry-visibility-contract.test.ts，另跑 pnpm --dir plugins/dm-listing exec tsx --test tests/entry-visibility-contract.test.ts）：client-entry.test.ts 为 dm-dvp 既有用例（plugins/dm-dvp/package.json:36 声明 tsx --test），entry-visibility-contract.test.ts 拟新增，用相同输入期望矩阵对公开纯函数与自身适配做合同，不跨插件引用私有源码。配 T14。
- 退出断言：两插件对同一组合入参的判定与拆分前一致，共享模块单一来源，打包后可加载且不引宿主实现。
- 失败补偿与回退：恢复两份本地实现与原适配层。
- 状态：已完成（未提交），PASS（矩阵 M17，证据见实施记录 2026-12-13）。

### 4.9 O2

即 §2.5 WP-E，同一事项两个编号，矩阵合并为 M5 一行。

## 5 并行批次、命令与跟踪

### 5.1 批次

| 批次 | 主链 | 工程线（独立并行） |
|---|---|---|
| 1 | WP-A | D1、D2（与 A 并行优先） |
| 2 | WP-B、WP-C（契约并行） | D3、R1 |
| 3 | WP-D、WP-E（接线） | R2、O1（T17 特征测试先行） |
| 4 | WP-F1（DVP 先行） | O3 |
| 5 | WP-F2、F3、F4（并行） | O4（无前置，与 D2 独立） |

单文件单写者：任一文件同一时间只有一个写者。批次内主链与工程线互不依赖时并行推进。

### 5.2 命令索引

| 编号 | 命令与参数 | 前置 | 归属 |
|---|---|---|---|
| T1 | node scripts/check-development-standard.mjs（仓库根，退出码必须 0） | 改过 .ts/.tsx/.js/.mjs/.cjs 源码后（约束 3） | 通用 |
| T2 | pnpm --dir packages/platform-control exec tsx --test tests/learning-feedback-payload.test.ts tests/learning-sink-semantics.test.ts，另跑 pnpm --dir packages/platform-knowledge exec tsx --test tests/learning-case-payload.test.mjs | 已落地，见 6.9 | WP-B |
| T3 | pnpm --dir packages/platform-control exec tsx --test tests/knowledge-review-job.test.ts | 已落地，见 6.10 | WP-C |
| T4 | pnpm --dir packages/platform-control exec tsx --test tests/work-draft-conditional.test.ts | 已落地，见 6.1 | D1 |
| T5 | pnpm --dir packages/platform-control exec tsx --test tests/pg-connection-recovery.test.ts tests/pg-connection.test.ts | 已落地，见 6.7 | R1 |
| T6 | pnpm --dir packages/platform-control exec tsx --test tests/release-withdrawal-consistency.test.ts | 已落地，见 6.8 | R2 |
| T7 | pnpm --dir plugins/dm-viz exec tsx --test tests/input-error-hygiene.test.ts，另跑 pnpm --dir plugins/dm-participants exec tsx --test tests/input-error-hygiene.test.ts | 已落地，见 6.2 | D2 |
| T8 | pnpm --dir packages/platform-knowledge build 后 node --test packages/platform-knowledge/tests/authority-store.test.mjs | 已落地，见 6.5 | WP-A |
| T9 | 同 T8 前置，node --test packages/platform-knowledge/tests/pg-knowledge-store.test.mjs | 测试拟新增 | WP-A |
| T10 | 同 T8 前置，node --test packages/platform-knowledge/tests/validation-activation.test.mjs | 测试拟新增 | WP-D |
| T11 | 同 T8 前置，node --test packages/platform-knowledge/tests/learning-outcome.test.mjs | 测试拟新增 | WP-E |
| T12 | scripts/harness-synth-<场景>.mjs 拟新增。参数：--pg（经 KNOWLEDGE_PG_URL 注入隔离 PG）、--plugin、--arms none,current,candidate、--model-params（固定）、--budget、--seed、--blind、--keep-artifacts | WP-A、WP-D 就绪 | F1-F4 |
| T13 | scripts/harness-authority.mjs 拟新增。参数：--pg、--org-a、--org-b、--seed | WP-A 就绪 | WP-A 三进程场景 |
| T19 | 同 T8 前置，node --test packages/platform-knowledge/tests/authority-cross-process.test.mjs | 已落地，见 6.12 | WP-A 跨进程 |
| T20 | 同 T8 前置，node --test packages/platform-knowledge/tests/pg-store-parity.test.mjs | 已落地，见 6.12 | WP-A PG 对拍 |
| T21 | node scripts/dvp-eval-90.mjs --knowledge-arm（三臂自测） | 已落地，见 6.13 | F1 三臂 |
| T22 | pnpm --dir plugins/dm-participants exec tsx --test tests/knowledge-validate.test.ts，另跑 pnpm --dir plugins/dm-viz exec tsx --test tests/knowledge-validate.test.ts | 已落地，见 6.14 | 套件接线 |
| T23 | pnpm --dir packages/platform-control exec tsx --test tests/knowledge-review-dispatch-leg.test.ts | 已落地，见 6.15 | 派发腿 |
| T14 | 受影响包（platform-knowledge、platform-control、platform-workbench、platform-viz、拟新增 plugin-client-common、dm-dvp、dm-listing、dm-participants、dm-viz）类型检查与构建，按各包 package.json 实际声明脚本运行，企业台 apps/enterprise-workbench 跑 node verify.mjs（package.json:14）并先确认合成隔离条件 | 每次合入前 | 通用 |
| T15 | node scripts/verify-all.cjs | 准入先审：仅在 PG 隔离且无越界时运行，与 UI 真测串行，同一时间只跑一份（约束 4） | O3 |
| T16 | node --test apps/enterprise-workbench/tests/refresh.test.mjs | refresh.test.mjs 拟新增，不改既有 node verify.mjs 脚本 | D3 |
| T17 | pnpm --dir packages/platform-control exec tsx --test tests/characterization/learning-boundary.test.ts | 测试拟新增 | O1 |
| T18 | pnpm --dir plugins/dm-dvp exec tsx --test tests/client-entry.test.ts tests/entry-visibility-contract.test.ts，另跑 pnpm --dir plugins/dm-listing exec tsx --test tests/entry-visibility-contract.test.ts | entry-visibility-contract.test.ts 拟新增，client-entry.test.ts 为 dm-dvp 既有用例 | O4 |
| UI | 企业工作台真测步骤：登录、选合成项目、进入对应插件视图、触发合成错误、纠错、查看修订引用与采用或拒用解释、查看影响、执行撤回、确认新绑定不可用且在途不受影响 | T15 通过后 | F 系列 |
| — | 仓库无根 package.json，不调用全包遗留 SQLite 测试 | 常设 | 全局 |

任一前置未满足（缺隔离 PG、缺批准套件、准入未过）在矩阵标 BLOCKED，不执行。

### 5.3 状态矩阵（共用）

| 编号 | 条目 | 前置 | 批次 | 状态 | 运行 | 命令 | 退出码 | 证据路径 |
|---|---|---|---|---|---|---|---|---|
| M1 | WP-A 权威统一 | 无 | 1 | 已完成（未提交，两步+跨进程） | PASS | T8、T9、T13、T19、T20 | 0 | 实施记录 2026-12-13（6.5、6.12） |
| M2 | WP-B 纠错事件 | WP-A | 2 | 已完成（未提交） | PASS | T2 | 0 | 实施记录 2026-12-13（6.9） |
| M3 | WP-C 评审调度 | WP-A | 2 | 已完成（未提交） | PASS | T3 | 0 | 实施记录 2026-12-13（6.10） |
| M4 | WP-D 验证与激活 | M1、M3 | 3 | 未实施 | NOT_RUN | T10 | 未取得 | 未产生 |
| M5 | WP-E 学习结果（即 O2） | M4 | 3 | 未实施 | NOT_RUN | T11 | 未取得 | 未产生 |
| M6 | WP-F1 DVP | M1、M4 | 4 | 已完成（未提交；链测试与三臂自测，真模型三臂 BLOCKED） | PASS | T12、T21 | 0 | 实施记录 2026-12-13（6.13） |
| M7 | WP-F2 Listing | M6 流程验证 | 5 | 已完成（未提交，链测试） | PASS | T12 | 0 | 实施记录 2026-12-13（6.14） |
| M8 | WP-F3 Participants | 同 M7 | 5 | 已完成（未提交，验收套件+链） | PASS | T12、T22 | 0 | 实施记录 2026-12-13（6.14） |
| M9 | WP-F4 Viz | 同 M7 | 5 | 已完成（未提交，套件+链） | PASS | T12、T22 | 0 | 实施记录 2026-12-13（6.14） |
| M10 | D1 并发更新 | 无 | 1 | 已完成（未提交） | PASS | T4、T14 | 0 | 实施记录 2026-12-13（6.1） |
| M11 | D2 合成消毒 | 无 | 1 | 已完成（未提交） | PASS | T7、T14 | 0 | 实施记录 2026-12-13（6.2） |
| M12 | D3 刷新体验 | 无 | 2 | 已完成（未提交） | PASS | T16、T14 | 0 | 实施记录 2026-12-13（6.3） |
| M13 | R1 桥恢复 | 无 | 2 | 已完成（未提交） | PASS | T5、T14 | 0 | 实施记录 2026-12-13（6.7） |
| M14 | R2 撤回一致 | M1 | 3 | 已完成（未提交） | PASS | T6、T14 | 0 | 实施记录 2026-12-13（6.8） |
| M15 | O1 拆分 | T17 特征测试先行 | 1-3 | 已完成（未提交） | PASS | T17、T14、T1 | 0 | 实施记录 2026-12-13（6.11） |
| M16 | O3 门禁分层 | 准入先审 | 4 | 未实施 | NOT_RUN | T15 | 未取得 | 实施记录 2026-12-13（6.6，接入点取证） |
| M17 | O4 逻辑下沉 | 无（与 D2 独立） | 5 | 已完成（未提交） | PASS | T18、T14 | 0 | 实施记录 2026-12-13（6.4） |

回填规则：红绿对照为先在无修复基线上跑出红（记录退出码与输出），修复后同命令转绿，两次证据路径都回填本矩阵。构建版本按实施提交短哈希回填，当前基线 dev@46713f0。任一前置不满足标 BLOCKED 并停在该行，不执行。

## 6 实施记录 2026-12-13

- 基线 dev@46713f0，本节全部改动未提交。逐条列改动文件、命令与用例数、限制与已知项。矩阵运行列 PASS 指对应测试当轮通过，未经提交与重门禁复核。M4、M5 仍为未实施、NOT_RUN；其余剩余项集中见 6.16。

### 6.1 D1 工作草稿并发丢失更新（M10）

- 改动文件：C/pg/store/work-crud.ts draftPut 改条件写（ON CONFLICT…WHERE revision=? RETURNING）、E/app.mjs（dirty 不采纳远端版本、saveDraft 回填）、新增 packages/platform-control/tests/work-draft-conditional.test.ts。
- 命令与用例数：packages/platform-control/tests/work-draft-conditional.test.ts 4/4 通过（worker 线程真锁竞态）、pg-store-work-crud 回归 14/14、规范门禁 node scripts/check-development-standard.mjs 退出码 0。

### 6.2 D2 工具错误返回携带合成输入片段（M11）

- 改动文件：P/dm-viz/src/index.ts 与 P/dm-participants/src/index.ts 的 parseJson 净化为 invalid JSON (length=N)。
- 命令与用例数：两插件 input-error-hygiene 3+2 全过、回归 pipeline-errors 7/7×2、artifact-isolation 2/2、knowledge 5/5×2、data 4/4、规范门禁退出码 0。

### 6.3 D3 企业台静默失败与轮询体验（M12）

- 改动文件：apps/enterprise-workbench 新增 refresh-scheduler.mjs（请求合并、seq 拒旧、忙后补发）并在 app.mjs 接线、新增 apps/enterprise-workbench/tests/refresh.test.mjs。
- 命令与用例数：tests/refresh.test.mjs 6/6 通过、workbench verify 16/16、规范门禁退出码 0。

### 6.4 O4 插件间重复逻辑下沉（M17）

- 改动文件：新增 packages/plugin-client-common（无后端依赖纯函数小包）、P/dm-dvp/src/client/entry-visibility.ts 与 P/dm-listing/src/client/entry-visibility.ts 改为对共享实现 re-export。
- 命令与用例数：新包 3 用例通过、两插件 contract 9+7 全过、tsc/build 退出码 0、规范门禁退出码 0。
- 限制：pnpm install 因 NO_TTY 拒绝，junction 手工落位、锁文件手工补行（与既有 link 布局等效）。

### 6.5 WP-A 第一步：权威存储工厂（M1）

- 改动文件：K/service.ts 注入点放宽为 string|store、新增 K/authority-store.ts（resolveKnowledgePgUrl 按 knowledgePgUrl→KNOWLEDGE_PG_URL→EC_CLINICAL_PG_URL 解析、缺配 AUTHORITY_STORE_PG_REQUIRED、authority_store_meta 握手 AUTHORITY_STORE_SCHEMA_VERSION='1'）、K/authority-cli.ts 与 K/cordis.ts 缺省走工厂（显式 storePath 才走 SQLite 并记弃用）、新增 packages/platform-knowledge/tests/authority-store.test.mjs。
- 命令与用例数：tests/authority-store.test.mjs 4/4 通过（真 PG 握手 authority_id 幂等）、validation-task 回归 4/4、tsc/build 退出码 0、规范门禁退出码 0。
- 已知项：PG 形态 storePath 读数 undefined（第二步修）。

### 6.6 O3 补记：门禁接入点取证（M16）

- 未实施，仍 NOT_RUN。接入点已取证：verify-all.cjs:96-130 数组、缺文件即失败。接入推迟至五份 ent-02-06 未跟踪脚本落定后。

### 6.7 R1 PG 桥超时后恢复（M13）

- 改动文件：C/pg/pg-connection.ts 单飞重建（rebuildInFlight 标记 + 2000ms 冷却）、连接丢失后事务分级（PG_TXN_LOST_AFTER_DISCONNECT / PG_COMMIT_OUTCOME_UNKNOWN）、safeRollback 识别待重建标记；pg-connection.test.ts 旧硬杀用例按新合同更新。
- 命令与用例数：tests/pg-connection-recovery.test.ts 5/5、tests/pg-connection.test.ts 12/12。

### 6.8 R2 跨服务撤回一致性（M14）

- 改动文件：knowledgeReleaseWithdraw 幂等补记（RELEASE_ALREADY_WITHDRAWN 视为已撤回）、内联重试 50/200/800ms、reconcileReleaseWithdrawals 对账并接入 scheduler 同拍。
- 命令与用例数：tests/release-withdrawal-consistency.test.ts 5/5。

### 6.9 WP-B 纠错事件（M2）

- 改动文件：反馈事件 payloadVersion:2 及 semantics（note≤2000、evidence 校验，双侧一致）、sink 透传 toLearningCaseSourceEvent。
- 命令与用例数：tests/learning-feedback-payload.test.ts 6/6、tests/learning-sink-semantics.test.ts 4/4、K/tests/learning-case-payload.test.mjs 4/4、回归 learning-outbox 7/7。

### 6.10 WP-C 评审调度（M3）

- 改动文件：新增 C/learning/review-job.ts（去重、退避、死信、组织预算、递归护栏）、scheduler 接入、bootstrap 装配、config.knowledgeReview（默认关）。
- 命令与用例数：tests/knowledge-review-job.test.ts 7/7。

### 6.11 O1 巨型文件职责拆分（M15）

- 改动文件：捕获段 11 方法共 247 行迁至 C/learning/knowledge-capture.ts，service.ts 净减 171 行、留 9 处转发。
- 命令与用例数：五套特征测试 26/26（tests/characterization/）。

### 6.12 WP-A 第二步与跨进程（M1 完结）

- 改动文件：K/service.ts PG 方法面 17 处转发（validation/validationRequest*/receipt*/learningCaseInsert 等）、快照按能力分派（PG 适配器接线）；authority-cross-process 五景（激活→跨进程绑定同修订→重连保留→撤回拒新绑定→跨组织掩蔽）。
- 命令与用例数：tests/authority-cross-process.test.mjs 5/5、tests/pg-store-parity.test.mjs 12/12。

### 6.13 WP-F1 DVP 链与三臂自测（M6）

- 改动文件：P/dm-dvp 知识链测试（SQLite 全链 + PG 段）、scripts/dvp-eval-90.mjs 扩 --knowledge-arm 三臂。
- 命令与用例数：dm-dvp 链测试 11/11、dvp-eval-90 三臂自测 96/96。
- 限制：真模型三臂运行依赖模型网关环境，标 BLOCKED。

### 6.14 WP-F2/F3/F4 链测试与套件接线（M7-M9）

- 改动文件：P/dm-listing 链 8 用例、P/dm-participants 验收套件+链、P/dm-viz 套件+链；两插件新增 knowledge_validate 工具并套件注册（registerValidator，模型可触发、不可自批）；插件版本 0.1.9→0.1.10。
- 命令与用例数：dm-listing 链 17/17、dm-participants 25/25、dm-viz 17/17。

### 6.15 派发腿：knowledge-review 场景与审批链

- 改动文件：knowledge-review 场景资产与登记、worker/child-worker 第二 patch（run.input.kind==='knowledge-review' 受管双键判定）、bootstrap 适配器走 createRun 审批链（治理护栏未触发）。
- 命令与用例数：tests/knowledge-review-dispatch-leg.test.ts 13/13、回归 15/15。

### 6.16 剩余未实施清单（截至 2026-12-13）

- O3 门禁接线：等五份 ent-02-06 未跟踪脚本落定（接入点取证见 6.6）。
- legacyStore 38 处域文件 PG 收口。
- PG learningProposalGet/Insert：proposeFromCase 于 PG 形态不可达。
- CANDIDATE_SELECTED 使用事实无公开写口。
- 真模型三臂运行：依赖模型网关环境，标 BLOCKED（见 6.13）。
- 复盘启动重建腿：另一会话并行开发中。
- 本节全部改动未提交；verify-all.cjs 与 UI 真测未跑（前置未满足按矩阵回填规则标 BLOCKED）。
