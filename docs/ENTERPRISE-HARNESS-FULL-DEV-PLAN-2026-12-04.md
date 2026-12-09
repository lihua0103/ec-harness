# 企业临床 DSH Harness 全量开发计划

基线：2026-12-04 架构评审 · `feat/enterprise-platform-20261125`  
文档状态：拟议排期与验收合同，待签署；当前结论：**NO-GO**。

## 0. 定位、事实基线与权威顺序

【现状】采用 2026-12-04 已审定结论：`node scripts/check-development-standard.mjs`、`node scripts/verify-all.cjs`（26/26，0 fail）在原评审中通过。该记录只证明原评审所执行的工程检查，不证明治理闭环、独立执行域、临床适用性或当前脏工作树可发布。本计划不重做评审；文中源码行号为评审快照，开票以函数、路由及行为定位，不以漂移行号为准。

【现状】`validation.ts` 已有 V-01/V-02 请求、回执、一次性权限、身份/epoch 校验和 CAS；缺口是独立进程、生产装配与旧激活旁路。`captureSafeAbstract` 已写 `claims:[validationStrategy]`（知识 `service.ts`）；问题是自由文本不是结构化可执行断言，并非没有 claims。默认 ACTIVE 过滤在知识 `service.ts`，不引用缺陷报告的 `store.ts:1090`。KT-0i 的 dm-viz、dm-participants、dm-listing 接了可选 `runId` 双模式，默认仍是 LIVE，不算受治理固定消费。KT 手册 §5 的实际分段记录优先于其 §10 的“全部未实施”；例如 KT-G0、G5 尚未整体通过。未映射数据页采用 `TEMPLATE_DATA_SHEET_NOT_MAPPED`（`dm-dvp/src/write.ts` 与移植测试相符），逐页说明，不把合法缺页误写成禁止产出；回执与实际文件不一致另记 `WRITE_RECEIPT_MISMATCH`。

【拟议】权威顺序：适用法规、批准的数据/临床授权与公司受控质量文件 → 用户已裁定的项目边界、批准 ADR（含 ADR-0001/0004/0005）与[插件开发规范](DSH-PLUGIN-DEVELOPMENT-STANDARD.md) → 适用的[运行](PLATFORM-RUN-LIFECYCLE-CONTRACT.md)、[知识验证](PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT.md)、[应用发布](PLATFORM-APPLICATION-RELEASE-CONTRACT.md)合同及锁定 DSH 的公开运行契约（上游行为以实际锁定版本取证）→ 本计划与工单 → 草案和缺陷报告。发现冲突先修订所属合同、签署 ADR、补负例；本计划不能自行废除旧合同或放宽授权。草案 §§4.4/4.5 附近编号与缺陷报告错引由 H00-01 修正，本文不改那些文件。

## 1. 目标与范围

【拟议】六项全部列入开发；每项单独记录 `BLOCKED / NOT_RUN / FAIL / PASS`，只有带范围、版本和签署人的出口证据才允许开对应能力。组织开关不替代项目授权，也不要求把 Harness 的自主决策、工具选择和纠错硬编码成调用顺序。

| 范围 | 排期与入口 | 出口证据与未通过动作 |
|---|---|---|
| 1. A2/A3 自主学习接入 | §7 Phase 3、5；Phase 2 固定消费、五角色可信身份、租约及卫生闸通过；A3 再依赖已装配独立 Validator | 合成 A/B 实证、五角色权限矩阵、预算耗尽和重启恢复；A3 另须独立回执/CAS。A2/A3 分别启用，失败停相应能力，普通任务不受学习故障牵连 |
| 2. 自动 VALIDATED | §7 Phase 3、5；先冻结正文绑定、独立判据、重验策略及回执协议 | K01–K07、A09、失配/自证/升级/撤回反例及真实宿主独立执行报告；不通过停派自动验证或保留 CANDIDATE，不放行新鲜度失效项 |
| 3. 自动发布 ACTIVE | §7 Phase 4、5；先有合格 VALIDATED、回归阈值及独立组织策略 | shadow 无业务副作用、canary 对照、缩减拒绝、CAS、撤回及回退读回；只向批准受众发布，未签生产默认策略则不自动晋级 A5 |
| 4. 多 Runtime 并行 | §7 Phase 6；统一 Run 适配合同冻结，每适配器一份 ADR、许可证和供应链准入 | 至少两个获批 Runtime 在不同 Run 并行通过适用 R01–R12、真实宿主、取消/退出和 checkpoint 清理；同 Run 不多主，失败隔离到适配器 |
| 5. 真实临床项目开放 | §7 Phase 7、§10；环境证据与限域资格条件先齐，QA 另签受控验证许可 | `BUSINESS_QC_VERIFIED` 和 `PILOT_APPROVED` 同时到位，独立 QC 签署、撤权与灾备演练通过；否则仅合成或受控验证，不开放员工入口 |
| 6. 当前工作树治理为候选 | §7 Phase 0、4；原作者/单写者确认归属，隔离出冻结分支 | 可复现原子提交集、lock/上游/Node/profile 证据、干净安装与发布摘要、全仓检查；任一缺项不标 RC，不将当前目录原地改装或推送 |

## 2. 重构差异：保留、替换、删除、迁移

| 对象/现状 | 【拟议】处置 | 保留的事实与硬门 |
|---|---|---|
| DSH 原生 Session、应用发布、控制面 Run、产物封存 | **保留并收敛**；控制面持久 Run/输入/终态，DSH 是其原生执行事实来源；外部 Runtime 只回传事件/证明 | 不重造 Chat、SDK、Agent loop；引擎 idle/文本不能代表 Run 成功 |
| 多入口固定读取、文件绑定回落、三个插件默认活库 | **替换**为唯一按主体、Run/epoch 校验的中心入口；**删除**受管 profile 文件/活库回退 | 独立开发 profile 可有显式合成工具，不向受管路径提供替代权威；撤权/撤回实时遮蔽 |
| KT、ADR-0005 L-A…L-E、Run/QC/反馈投影 | **保留**宽度受控的事件、卫生闸、卡面与证据槽；**迁移**到项目账本→Episode→候选的单链 | 追加来源与指纹，不复制任务正文，不以 outbox 成败改写 Run；成功 Run 记账但只有策略选中的信号开案 |
| 固定种子验证、操作者证据、进程内自检、多条直接激活路 | **保留**精确种子和技术自检；**替换**验证结算为技术 VALIDATED、发布为 ACTIVE；**删除**匿名/模型/本机捷径 | 已有协议及测试复用；人工证据走受审主体、独立复核和同一状态合同；自检不写状态 |
| 各知识库、`dvp_templates`、发布指针与审计 | **迁移**至中心方法库单写、插件模板资产独立；**替换**导出时临时链为写时链；**删除**坏指针回活库 | 旧审计保留可信度标记，不重签历史；失败只能回到已核验安装/快照或停止能力 |
| 员工偏好、组织默认路线、培训 OFF | **隔离**三个能力与存储；普通员工偏好只写本人，组织配置需可信管理员；OFF 归受管实验 | 任何 UI 或 HTTP 包装均不赋权；维持业务合法读取与普通工具/开发不设额外插件审批 |
| RAG、方法知识、个人偏好、运行事实 | **保留四域**；召回索引只投影，无授权/版本决定权 | 候选评审独立；项目审查和临床质量验收不借道个人记忆或共享索引 |

## 3. 统一对象与状态转移

【拟议】场景键为 `org/region/project/plugin/applicationRelease/runId` 的已授权子集；字段来自可信身份与已登记上下文，拒绝以请求体自行授予 scope。Run 含 `stateRevision/commandSeq/launchEpoch`、输入截止序号、制品与固定发布/快照；Episode 含信号、预算、租约/epoch；项目账本含分类、来源摘要、场景/方法指纹、封存与复核；Candidate 含规范正文修订、可执行断言映射与来源摘要；Validation 锁各摘要和一次性回执；Release 为不可变清单、独立指针代际及受众。引用只能绑定实际读取/采用证据，`RETRIEVED/USED` 自报不构成验证；项目裁定不自动变通用方法。

【拟议】Command 含可信 actor、能力、幂等键、预期修订；Event 含 `eventId/causationId/correlationId/actor/digest`、时间与序列；Projection 可重建；Receipt 保存实际执行事实。表内未注明已存在的失败码为拟议合同名，G1 冻结 HTTP 映射：未认证 401、已认证但无能力 403、输入不合规 400/413、CAS/相同键异载荷 409；资源级跨域响应避免 ID/计数泄露。各行均要求权限与 CAS；同键同规范载荷返回原结论，同键异载荷冲突。C=Control 事务，K=Knowledge 事务；项目账本只由 Control 在项目域写。跨服务使用本地事务+outbox/inbox，不在数据库事务内等待网络；远端 ACK 不倒写业务终态。

| 对象与前态 → 后态 | 主体、权限和前置 | 幂等键（均含适用 scope） | 事务边界 | 失败码/结果 |
|---|---|---|---|---|
| Run 无→QUEUED | 员工 `run.create`；应用、项目、有效输入、固定知识及预算齐；OFF 仅实验签发 | 请求 ID | C：输入、Run、绑定引用、派发 outbox；中心停机时仅持久待绑定或拒绝，不派发 | `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE`、`TRAINING_ARM_AUTH_REQUIRED` |
| Run QUEUED→STARTING→RUNNING | 调度器签发 permit，监督器按 launchId/epoch 回报已绑定启动 | runId/launchEpoch/动作 | C：permit/租约 CAS；域启动在事务外，同 launchId 可对账 | `STALE_LEASE`；不明启动先隔离对账 |
| Run RUNNING↔WAITING_FOR_USER | 原生交互事件；回答者有当前请求及项目权限，过期不能复活 | launchEpoch/sessionId/requestId/动作 | C：领回答权与投递状态；不能把传输成功当消费 | `STALE_INTERACTION`、`ANSWER_SUBMISSION_UNKNOWN` |
| Run RUNNING→FINALIZING | Worker 结算输入和受管后代；冻结 cutoff | runId/commandSeq/cutoff | C：关输入、落截止线；新输入另成草稿 | `FINALIZATION_CONFLICT` 或未结算保持原态 |
| Run QUEUED/STARTING/RUNNING/WAITING/FINALIZING→CANCELLING 或 CANCELLED | 有权员工/策略；仅未发 permit 且监督器证实从未启动可直达 CANCELLED | runId/cancelRequestId | C：持久取消意图、交互失效、阻止新派发；竞争由 CAS 决定 | `ALREADY_TERMINAL`；启动未知不得直接 CANCELLED |
| Run FINALIZING/CANCELLING→SUCCEEDED/FAILED/CANCELLED/UNKNOWN；不可安全恢复的非终态→UNKNOWN | Control 结算；输入、工件、事件、退出证明及 scope 达运行策略；取消先提交不得成功 | runId/stateRevision/closeProofDigest | C：终态、冻结水位和学习投影同时写；外部副作用另留事实 | `EXIT_SCOPE_INSUFFICIENT`、`COMPLETION_PROOF_MISSING`→UNKNOWN；已确认合同失败才 FAILED |
| Run 非终态→同 Run 新 epoch | 监督器核对旧域已停、输入与副作用可确定、无持久取消意图；终态（含 UNKNOWN）仅追加对账，不改终态，不自动重放 | runId/oldEpoch/recoveryAttempt | C：作废旧 epoch、授权下一次启动；业务再试另建 Run | `RECOVERY_NOT_PROVEN`；冻结执行，不重发未知输入 |
| 账本 无→OPEN→SEALED→REVIEWED | Control 据 Run 事实立账；监督器封存；获授权 Learner 提建议、QC/政策主体确认领域结论 | runId/inputRevision；entry(sourceEventId,kind)；seal/review revision | C：版本、条目、复核与投影；观点/复核为追补修订 | `LEDGER_SCOPE_DENIED`、`LEDGER_REVISION_CONFLICT` |
| Episode 无→PENDING_ANALYSIS→LEASED | 策略按失败/未知/QC/纠正/双臂/批准成功等信号开案；仅限域 Learner 领取；Observer 只写事实 | eventId/contributor/projectionVersion；episodeId/claimEpoch | C 发安全事件，K inbox 去重、分配 token/租约，预算 CAS | `LEARNING_DISABLED`、`LEASE_NOT_AVAILABLE` |
| Episode LEASED→PROPOSED/NO_REUSABLE_CONCLUSION/PENDING_ANALYSIS/DEAD_LETTER | Learner 带当前 fencing token；可记 PROJECT_ONLY/NO_REUSE；过期仅回收且不接旧结算 | episodeId/claimEpoch/decisionDigest | K：推进 Episode，有候选时与 Candidate/inbox 同事务；C 仅更新项目账本投影 | `STALE_LEASE`、`BUDGET_EXHAUSTED`、`KNOWLEDGE_SAFETY_UNAVAILABLE` |
| Candidate 无→CANDIDATE；CANDIDATE→新修订/REJECTED/WITHDRAWN | Learner 提案且卫生闸过；有权 Reviewer 可拒绝；独立撤回权限可撤回；新修订不覆盖旧证据 | episodeId/abstractionDigest；candidateId/revision/命令 | K：规范摘要、claim map、候选与审计；撤回同步更新 deny epoch | `KNOWLEDGE_SAFETY_REJECTED`、`CANDIDATE_REVISION_CONFLICT` |
| Validation 无→REQUESTED→LEASED | A3 调度器按策略触发；目录覆盖与制品可用；独立执行域领取 | candidateId/revision/planDigest/policyEpoch；requestId/epoch | K：请求/一次性权限绑定执行身份、摘要、epoch；执行在事务外 | `VALIDATION_SCOPE_INSUFFICIENT`、`VALIDATOR_UNAVAILABLE` |
| Validation LEASED→PASSED/FAILED/UNKNOWN/STALE；合格 Candidate CANDIDATE→VALIDATED | 独立 Validator 提交回执；中心复核真实退出、逐项覆盖和身份；或经明示批准的独立操作者证据流，不由模型判定 | requestId/receiptDigest（同 requestId 仅一份结算） | K：收回执、消费一次性权限、绑定修订 CAS 与状态提交同事务 | `RECEIPT_CONFLICT`、`STALE_RECEIPT`；非完整通过不晋级 |
| 已验证修订设 `revalidationPending=true`→清除或撤回 | 验证目录策略升级/吊销或检测到漂移；重新取得匹配修订与当前策略回执才清除 | candidateId/revision/validatorPolicyEpoch | K：记录待重验和可消费拒绝标记；旧回执/发布保留为历史，不作为新证据 | `REVALIDATION_REQUIRED`；新旧 Run 的受管读取排除受影响项并留 exclusion |
| Release 无→STAGED→SHADOW→CANARY→ACTIVE（限定受众或默认） | 发布策略主体；VALIDATED 且新鲜；shadow 只读隔离、canary 阈值通过；A5 需显式组织批准 | manifestDigest/audience/policyVersion；pointerGeneration | K：不可变清单、受众指针 CAS、审计；只有获批受众可见，修订的业务可见 ACTIVE 由指针派生 | `RELEASE_POLICY_DENIED`、`RELEASE_SHRINK_BLOCKED`、`POINTER_CONFLICT` |
| Release 任意可见态→WITHDRAWN；指针回切已核验发布 | 发布/安全撤回角色；阻断新绑及在途正文消费；旧发布仍需重验撤权、撤回和新鲜度覆盖 | releaseId/revokeEpoch；audience/pointerGeneration | K：撤回先写拒绝标记，指针 CAS；审计追加不删原记录 | `KNOWLEDGE_RELEASE_UNAVAILABLE`；无可用旧版则失败关闭 |

【拟议】候选与发布不是同一个状态枚举：技术 VALIDATED 本身不纳入业务检索；`ACTIVE` 仅表示当前受众指针下获批可消费，不表示当前项目结果正确。旧测试中“完整回执直接激活”之目标，经 G0/G1 修约后拆成技术结算与发布两条断言；禁止只改测试名称、不改状态与访问策略。

## 4. A0–A5 自主等级与 capability

【拟议】默认每插件 A0，按 `组织×区域×项目×插件发布×Runtime digest` 发放显式能力和 TTL，可按项撤销；无全局“自主模式”。获准从既有合法执行继续不代表自动打开 A2+。

| 等级 | 可用能力 | 默认禁用及开通条件 |
|---|---|---|
| A0 | `analysis.read`、`plan.propose`，限已授权读域 | 全部副作用；缺可信项目授权时连读也停 |
| A1 | `run.execute`、`artifact.stage`、`evidence.report` | 非受管域、未列工具/外发；I/P 通过身份、隔离、Run 与取消基本项 |
| A2 | `run.recover`、`learning.claim`、`candidate.propose` | 自动重试、回流默认关；预算/epoch/卫生/失败对账通过，独立 Learner 不自提自批 |
| A3 | `validation.dispatch`、独立身份 `receipt.submit`、中心 `candidate.validate` | 自动验证默认关；claims/checks 与目录批复、K 门、独立执行域和 CAS 证据齐 |
| A4 | `release.shadow`、`release.canary`，限定受众 ACTIVE | 默认不对全员；阈值、隔离、缩减保护和急停/回退演练通过 |
| A5 | `release.default.promote`；A4 证据可自动晋级至批准范围 | 默认关；组织策略有范围、期限、制品及双职责签署；临床仍另需 §10 两类证据 |

【拟议】五角色不共享凭据：Planner 规划与预算申请，不派发/写知识；Executor 只执行当前 Run 权限工具，不评分、不领验证身份；Observer 只采集/标准化可核事实，无状态晋级权；Critic 独立审阅和标注偏差，不能把模型意见当 QC 或回执；Learner 按租约从项目事实提炼、写候选，不能签回执、发布、改策略。独立 ValidationExecutor 是额外执行身份，不是 Critic 的提示词别名；Control、Knowledge 和发布策略分别行使单写权。普通业务合法资料是否可读由 IT/API/执行域决定，不在插件按名称或类别重新拒读，不增加普通读取/R 开发审批。

## 5. 部署拓扑与信任边界

| 区域 | 【拟议】身份、凭据、网络与文件 |
|---|---|
| 员工 Web / 运营 Web | 分开 profile/受众。员工 Web 以 SSO 进入 Control 正式 Run，保留原生会话界面；不持 Worker/Knowledge 写凭据，不在共享 Host 直接执行真实项目。运营接口专用；不能信浏览器自报 Principal、角色或 `approvedBy`。跨域身份须按可信签发、audience、项目授权、TTL 和撤回核对。 |
| Control | 内网入口验证主体，持久运行、项目账本、调度/事件/租约、出站事件；只访问获准执行/知识地址。签短期 runId/epoch/scope 凭据；有效 profile、patch、bundle、依赖闭包均纳入摘要；不解真实业务正文。 |
| Worker / Runtime | 工作台受管入口与直接构造入口均默认最小 env；每 Run 独立 OS 执行域、home、workspace、临时盘和身份；只挂授权输入、临时输出，禁止读取父进程凭据及其他 Run 工件。不等同于“启动子进程”。网络允许清单只到获批模型/工具，撤权快速失效；完成前证明进程树/OS 域退出、工件封存和副作用对账。 |
| Knowledge | 内网中心单写，仅端点级最小 capability；项目/插件/区域授权在查询前执行，直接 ID、facet、计数、分页与候选相同。Worker 不挂可写库；固定快照绑定实际修订清单；损坏、撤回、不可达不看活库。 |
| Validator | 与业务 Worker 不同 OS 域/服务身份；仅通过获批下载通道读取不可变抽象候选和注册制品/固定合成案例；不接触项目正文、母本、业务工作目录或知识数据库。短期只可领对应请求和提交一次有效回执；隔离日志与 exit 证明独立保存。 |
| 发布与审计 | 策略/撤回专用身份与只增审计；写入时固定 hash/prevHash/sequence，事务内绑定业务决定；独立受控锚点、备份保留和只读导出。导出校验已有链，不在导出时补造链。日志仅枚举、计数、摘要、授权决定及受控引用；令牌不入证据包。 |

## 6. 兼容、迁移与退场

【拟议】兼容保障正确数据、历史读取与明确迁移，不为越权/静默回落留兼容层。审计中 schema v11 的 `dvp_templates` 含 BLOB；以新版本迁移、不覆写 v11 语义。模板迁到 dm-dvp 拥有的受控资产库/制品服务（平台只管理通用不可变引用，禁止公共知识按 dm-dvp ID 分支）；导出以模板版本、归属、长度、内容 digest、授权及固定引用校验，核对每个 pin 能读回相同字节；未知归属、坏摘要、空模板或依赖缺失隔离并报错，模板消费者显式失败，不静默用默认版。迁移完成后验证公共库新 schema 和分发制品不含模板表/BLOB；旧 v11 仅作受控只读备份，不开原违规 API；原表清退须经保留期限、备份复验及另行批准。

【拟议】两库并存到中心单写：清点库、写者、项目/组织归属、方法 ID/修订、撤回/权限、发布代际、种子、回执、索引、学习水位、模板引用 → 暂停派发与知识写入、撤旧写权限、排空/记水位 → 各库单独备份及恢复演练 → 离线迁移和冲突隔离，先应用撤回，按 ID/修订/内容摘要生成映射（同 ID 异摘要不自动合并）→ 同范围检索/直接读/快照、引用、回执、拒绝项逐项对账 → 指针 CAS 后只授一个中心写者，旧库只读/离线，重放有 fencing 的安全事件。迁后回退先停写、冻结撤回/ACL/审计高水位：未产生新写时可恢复已验证旧权威并重用撤回覆盖；已有新写则仅按批准的可证明单向重放方案恢复，否则保持停写、用冻结可读集合或停用知识，不做两库合并，不复活失效条目，不让旧版本二进制绕回模板路径。

【拟议】历史 Run 的工件和绑定审计保留；缺有效绑定的旧 Run 标历史缺证、不可恢复业务执行或临时绑定新版。旧 ACTIVE 按来源与证据分类迁移：完整可追溯且符合政策的仅按批准清单搬运，其余标待重验并排除，不普遍背书；历史无链事件另设基线摘要/可信度，不伪造旧 `prevHash`。切换/回退记录操作主体、scope、时间、epoch、前后 digest、恢复对账与 RPO/RTO；传播失败停派/停读相应范围。

## 7. 阶段计划与工单

【拟议】人日为有效人日估算，非承诺；原交付 backlog 的 215 人日是旧范围基线，不与本计划机械相加，Phase 0 去重重估。表中 P=平台/发布，I=身份/执行域，W=原生工作台，K=知识/验证，Q=QA/验证工程，B=领域/独立 QC。唯一写者列是待认领岗位，不冒充人员承诺；共享路径如 `control/service.ts` 只由控制面维护者串行写，`knowledge/service.ts`/`store.ts` 由中心知识维护者串行写，其它泳道交付合同和测试要求。跨包同票按路径分交付件，每件仍由指定属主独占；没有对方确认不得接手。Q 或 B 独立验收，不修改断言抵销缺陷。初始状态均为待开票/待验收；基线证据与必须新增的负例分开。

【拟议】下表“命令”可使用以下代号，均从仓库根或目标隔离候选环境执行。H 入口/用例为拟议，先在对应工单实现、记录夹具和 CLI，再由 Q 实跑；当前不存在不算 PASS。命令后花括注是必须断言，不是 shell 参数。

| 代号 | 验收命令或入口 |
|---|---|
| S / ALL | `node scripts/check-development-standard.mjs` / `node scripts/verify-all.cjs` |
| C / K / W / D | `npm --prefix packages/platform-control run verify` / `npm --prefix packages/platform-knowledge run verify` / `npm --prefix packages/platform-workbench run verify` / `npm --prefix plugins/dm-dvp run verify` |
| ROLE / APP / GOLD | `node scripts/accept-knowledge-roles.mjs` / `node scripts/verify-applications.mjs` / `node scripts/verify-knowledge-golden.mjs`（分别核实逐条状态、实际装配和黄金用例覆盖） |
| H 工单 ID | 拟议 `node scripts/accept-enterprise-harness.mjs --case <工单ID> --fixture synthetic`；目标域、RC 和临床案例用工单规定的证据入口/授权环境。未落 CLI 时先冻结可运行入口及操作记录，不以固定 `PASS` 代替断言。 |

等级简写：E=`ENGINEERING_VERIFIED`；T=`ENVIRONMENT_VERIFIED`；Qᴮ=`BUSINESS_QC_VERIFIED`；Pᴬ=`PILOT_APPROVED`。`E+T` 表示两份独立证据。每票都要提交预期/实际、日志出处、失败码、可重复 fixture 和回滚对账；合成内容不冒充临床。

### Phase 0 · 冻结范围与开工条件（1–2 个工作日，6 人日）

| ID/优先级 | 泳道/人日 | 依赖 | 唯一写者与落点 | 验收命令与证据 | 回滚 |
|---|---|---|---|---|---|
| H00-01 P0 架构决策 | P/3 | 无 | 架构文档维护者；草案 §10、§§4.4/4.5、缺陷报告与受影响 ADR | H H00-01（12 项签或记录禁止项、负责人期限；修编号、错引、候选可见边界和 claims 错因；统一 KT 状态/错误码）·E | 提案不生效，继续 NO-GO；禁止未裁决接口进入整合 |
| H00-02 P0 冻结候选输入 | P/3 | 现有改动归属确认 | 发布维护者；隔离候选、lock、上游、Node、有效 profile/deployment 清单 | `git status --porcelain=v1` / `git rev-parse HEAD` / S / ALL；逐变更归属、基线摘要及未归属排除清单；不动现用工作树 ·E | 弃用这份候选编号，不删除原工作树或用户改动 |

**出口：**架构 G0 / M0 条件齐，R0 只完成候选输入冻结；确认 QA、IT、B、仓库管理员与写者。草案决策未签，不开启相应自动化；合同未冻结前可准备合成夹具与隔离环境，不抢改共享实现。

### Phase 1 · 修 P0 运行和写入口（3–5 个工作日，19 人日）

| ID/优先级 | 泳道/人日 | 依赖 | 唯一写者与落点 | 验收命令与事实 | 回滚 |
|---|---|---|---|---|---|
| H01-01 P0 绑定统一 | P/5 | H00-01/02 | P：`packages/platform-control/src/knowledge-binding.ts`、`src/cordis.ts:93-126`、`tests/run-binding-acceptance.test.ts`；K 独占共享解析器 `packages/platform-knowledge/src/run-binding-file.ts:27-42` 与本包测试 | C/K/H：A 文件+B 请求、占位/不存在、坏形状/缺/过期、先热 A 缓存再用 B、getRun 抛错或无 knowledge、合法 A 与授权撤回；坏例结构化拒绝、零正文，缓存不得绕过身份/scope/epoch/runId 校验；受管服务不可达不回落 ·E | 移除故障候选；受管绑定不可用则停止派发，不恢复旧缓存 |
| H01-02 P0 模板入口 | K/4 | H00-01 | K：`packages/platform-knowledge/src/http.ts:216-234` / `service.ts:1282,1348`、`tests/template-registry.test.mjs` | K/H：`/templates/register`、`/templates/pin` 接 SERVICE_ROUTES 身份合同，服务层同验；已认证无角色/错项目 HTTP 403、匿名 401、零写；冻结同一解码 payload 上限和相应 base64/封套预算，临界值、超限 413/零写，消除 32MB/48MB 不一致 ·E | 关闭模板写入，非匿名旧路；H02-02 后退场 |
| H01-03 P0 模型路由 | W/4 | H00-01 | W：`packages/platform-workbench/src/index.ts:185-250`、`model-route-host.ts`、`model-route-sync.ts`；P 单写 `packages/platform-control/src/service.ts:3722-3743` | C/W/H：员工偏好仅改本人记录，`catalog.defaultSelectionId` 与宿主有效配置不变；POST/PUT/同步及直接服务层无管理权 403 且宿主零变更；管理员用可信 Principal 才可按代际变更并审计 ·E | 关组织路线写入；回前一批准配置，勿恢复匿名宿主写 |
| H01-04 P0 OFF 权限 | P/2 | H00-01；`service.ts` 排 H01-03 后 | P：`packages/platform-control/src/http.ts:868`、`service.ts:3412`（I 独占 HTTP） | C/H：普通 Run POST 与直接调用显式 OFF 均 403、零 Run/派发；受权实验策略 + 已批准 arm 可创建；普通 required 策略不因参数缺省或伪造而下降 ·E | 禁用 OFF，不回请求体直接授权 |
| H01-05 P0 退出屏障 | I/4 | H00-01 | I：`packages/platform-control/src/child-worker.ts:512-516`、`config.ts:201-209,257-288`、`worker.ts:434-438,927-934`、`tests/worker-close-proof.test.ts:75-105`；P 单写 `service.ts:5618-5645` | C/H：直接构造与受管两入口均白名单，合成红标 env/兄弟目录不可见；`osDomainPolicy=required` 时仅 `runtime-process` 证明、未知/晚到退出或缺失水位 → UNKNOWN，取消也不得假报完成；适格 OS 证明及全部屏障齐才成功 ·E | 关受管执行入口或回已验硬隔离配置，缺证明继续 UNKNOWN |

**出口：**绑定重复/跨 Run、匿名及越权写、普通 OFF、低等级退出全部有负例，R1/R2/R4 工程子项过。身份、租约、有效装配、授权全入口与 provenance 合同经架构 G1 批准才集成。阶段出口不等于目标域 R1/R2 通过。

### Phase 2 · 中心单写、绑定消费与恢复地基（1–2 周，30 人日）

| ID/优先级 | 泳道/人日 | 依赖 | 唯一写者与落点 | 验收命令与事实 | 回滚 |
|---|---|---|---|---|---|
| H02-01 P0 审计写时链 | K/5 | H00-01 | K：`packages/platform-knowledge/src/store.ts:829-837`、`service.ts:4415-4424` | K/H：写者并发/失败同事务，序号和 `prevHash` 连续；插删改重排、截断对锚点可检测，导出只验不造；旧链外历史可明示 ·E | 无可信链时停治理写，保全审计原件，独立对账恢复 |
| H02-02 P1 模板资产与双库归并 | K/8 | H01-02、H02-01 | K：`packages/platform-knowledge/src/store.ts:24-25,734-748` 与单写迁移；B 领域维护者独占 `plugins/dm-dvp/src/index.ts:1201-1203` 与模板适配测试 | K/D/H：§6 分别演练模板迁移、双库归并及各自回退；公共 schema 不含 `dvp_templates` 或模板 BLOB，库存/固定引用逐项对账，坏摘要/缺模板结构化拒绝；K08 校验写者数始终不超 1、撤回覆盖、冲突隔离与迁移水位，已知多库写入不明时阻断切换 ·E+T | 暂停发新引用或停中心写；按核验点回退，保留旧库只读，不恢复公共模板写口或两库并写 |
| H02-03 P1 双臂与 outbox | P/5 | H01-04，控面路径交接 | P：`packages/platform-control/src/training.ts` 的 `armBind`、`tests/training.test.ts`、`src/store.ts:2421-2461` | C/H：`inputManifestDigest/taskBookHash/modelSelectionId/modelRuntimeBundleDigest/scorerVersion` 两臂均服务端冻结、每项必填；每项分别测 ON 缺、OFF 缺、双缺、错值且无有效评分；OFF 无快照/ON 有固定快照。A 租约过期 B 领取并提交后，A 晚到 ACK/NACK/重试/死信不覆盖 B；claim token/epoch+CAS，重复事件最多一次入账 ·E | 停实验评分/泵，存量缺项标不可比较；保留队列，按水位核验再重放 |
| H02-04 P1 范围与坏指针 | K/4 | H02-01；`service.ts` 接棒 | K：`packages/platform-knowledge/src/service.ts:1269-1278`、`snapshot-readonly.ts:64-75` | K/ROLE/H：`learningCaseProjects` 以原项目遮蔽与授权后聚合，跨域直接查/分页/计数/项目枚举为零；坏/未知/过期指针回结构化不可用，不读取活库 ACTIVE，撤回/撤权仍遮蔽 ·E | 禁用项目枚举和损坏受众指针；仅切经核验的指针 |
| H02-05 P0 受管消费和员工入口 | I/8 | H01-01/03/05、H02-04 | I：部署身份和 profile；W 独占员工入口；K 单写中心快照；每插件负责人各写本目录（dm-dvp、dm-listing、dm-participants、dm-viz） | APP/ROLE/H：跨 home 真实 DSH 工作台派发，无本机 DB 仍服务绑定；4 插件受管消费必须 runId、默认 ACTIVE-only；无授权直达 Chat/Host 不能执行正式任务；换版本、新 Run 固定、重启旧 Run、撤权、坏绑定、工件封存，R01–R12 目标域验证 ·E+T | 禁用受影响插件/入口，保留已批准的非受管开发路径但不作为业务回退 |

**出口：**架构 G2 运行/固定知识部分、KT-G0 真实宿主与读回要求、M1a/M1b、R1/R2/R4 的准入证据齐。中心唯一写者与撤权遮蔽在隔离环境验证；KS 不可用不切 LIVE；迁移未核验不可开放新写者。

### Phase 3 · A2/A3 地基及自动 VALIDATED（2–3 周，36 人日）

| ID/优先级 | 泳道/人日 | 依赖 | 唯一写者与落点 | 验收命令与事实 | 回滚 |
|---|---|---|---|---|---|
| H03-01 P0 拆掉激活旁路、装配独立 Validator | K/10 | H01-05、H02-01/05，验证合同签署 | K：`packages/platform-knowledge/src/validation.ts:55-67`、独立执行器与身份；P 单写 `scripts/knowledge-accept.mjs`；I 部署 | K/H：复用 V-01/V-02；缺 principal 的 `validate()`、旧匿名脚本、模型伪 passed、错执行实例/epoch、权限重放均不得改变状态；真实独立进程、网络/文件隔离，故障不拖垮知识服务，认证回执+CAS；人工入口亦必有独立主体证据 ·E+T | 停派、撤回执权限，保留失败/过期回执；关闭旧旁路不得回退 |
| H03-02 P1 可执行断言与重验 | K/9 | H03-01 合同、目录策略签署 | K：草案 §5 落到 `packages/platform-knowledge/src/service.ts`、`validation.ts`、验证器目录；各插件独占批准用例 | K/GOLD/H：规范正文修订/语句定位→claim ID→注册 check 类型/参数→独立判据及固定 caseSetDigest；正反边界全覆盖、无空集、不接受模型 executable/expected。改正文不改 checks、漏/重复/未知断言、候选生成并评同例、变更校验器/数据集摘要、回执错修订均不得新晋级；升级使受影响修订待重验且不可消费，合格回执方清除 ·E+T | 停动态验证、暂停受影响条目，保留已证种子与合格旧受众（须未失效） |
| H03-03 P0 项目账本与 A2 | P/10 | H02-03/05、§9 预算签署 | P：`packages/platform-control/src/service.ts`、账本/outbox；K 独占 Episode、卫生/候选；I 单写角色策略装配 | C/K/H：五角色正反例；项目内封存账本自动立账，失败/QC/反馈或批准成功开案；不同项目的合成红标不出经验侧；杀进程重启、预算触顶、租约过期、重复投递均按 §3 收敛，无自批准。沿 L-A/L-B/L-D 复验，模型自检仍不改状态 ·E+T | 停 A2 领取与候选写、不停普通 Run；保留投影水位/死信 |
| H03-04 P1 审核面与自动验证调度 | W/7 | H03-01/02/03 | W：工作台候选/回执与运行证据；K 交付 `_review_`/请求端合同与调度，Q 持有用例 | W/K/ROLE/H：仅独立有权评审或隔离 shadow 能明确读 CANDIDATE；普通业务 Run 无命中、无计数泄露；自动调度幂等，完整证据才 VALIDATED，无证据保持原态。复验 L-C/L-E、KT-G1–G5 的适用项，实际宿主截图和回执同一 runId ·E+T | 关 A3 触发和候选展示，保留只读审计、待处理与合规人工流程 |

**出口：**M2、R3 与 R5 技术验证部分，K01–K07/适用的 K08、A08–A09 证据入档；Phase 3 跑通不等于默认开放，A2/A3 进入 Phase 5 限域分档接入。技术 PASS 不跳到 ACTIVE、不替代临床 QC。

### Phase 4 · 发布策略与干净 RC（2–3 周，31 人日）

| ID/优先级 | 泳道/人日 | 依赖 | 唯一写者与落点 | 验收命令与事实 | 回滚 |
|---|---|---|---|---|---|
| H04-01 P0 自动发布、缩减和撤回 | K/11 | H02-04、H03-01/02，§9 发布阈值 | K：`packages/platform-knowledge/src/release.ts` 及中心可见性；I 单写组织策略授权 | K/H：固定清单→shadow→canary→受众 ACTIVE；空/缩减清单、无授权策略、陈旧回执、指标退化、CAS 竞争分别拒绝；同一指针唯一赢家；撤回当前快照不再取正文，旧指针不复活撤回项 ·E+T | A4/A5 急停；先写撤回，再 CAS 回健康指针；无健康版则不可用 |
| H04-02 P0 原子整合与干净安装 | P/10 | H00-02、H02-05、H03-04、候选包含能力的 H04-01 | 发布维护者：按身份/运行、知识迁移、验证、发布、插件/工作台、测试与配置分原子提交/可回滚组；归集归属后仅候选分支 | `git status --porcelain=v1` / `git rev-parse HEAD` / S / ALL / APP / GOLD；按受控矩阵干净环境锁依赖安装/升级/卸载/再挂载，冻结上游源码 commit/SDK、Node 精确版本、lock、部署与无密钥 profile digest、安装包/SBOM/签名、CI 与偏差 ·E+T | 停候选分发、回前一批准制品；迁移后的数据不能跟代码无条件降级 |
| H04-03 P0 独立 RC 复验 | Q/10 | H04-01/02 | QA 负责人：独占验收报告/夹具目录；Ops 交备份/恢复证据 | ALL/ROLE/H：R0–R6 适用项、A10–A16、真实宿主业务及平台双样本、四插件纳管与一个新合成插件；产物读回、撤回、灾备、候选依赖闭包重新计算；R6 工程/环境先齐，临床签署另行 ·E+T | RC 失效，冻结上一候选证据；变化重新签署、重跑受影响项 |

**出口：**M3、架构 G3、R0 冻结制品与 R5 发布条件。RC 允许作为下一阶段输入，不等于生产就绪；不把当前脏树直接标 RC，不改生产 profile。新增 Runtime 或适用策略变动需重新签所影响的 RC 证据。

### Phase 5 · A2/A3 与自动发布分档接入（证据驱动，18 人日）

| ID | 泳道/人日 | 依赖 | 唯一写者与落点 | 验收命令与证据 | 回滚 |
|---|---|---|---|---|---|
| H05-01 限域接 A2/A3 | I/9 | H03-01…04、H04-03，预算及区域已签 | I：隔离目标域与开关；K 独占治理路径配置 | H/ROLE：§10 合成 A→B、自动 claim→验证回执；A2 启用/A3 停用、A3 启用/A4 停用、超时/消费者崩溃/恢复矩阵各出一份运行证明 ·T | 逐档撤租约与短期凭据；退 A1 或只停 A3 |
| H05-02 自动发布分档 | K/9 | H04-01、H05-01、组织预算和受众审批 | K：发布策略/观测；治理授权签署由组织主体独立作出 | H：先 shadow，再 canary；持久最低观测窗口、回归报警、存量缩减与撤回；模拟组织批准后自动 A5，再测试过期/撤批即停止；生产 A5 只对正式批准范围，临床另走 H07 ·T | 停自动晋级、缩小受众、撤回和经过核验的指针回切 |

### Phase 6 · 多 Runtime 并行接入（按适配器，首两个估 24 人日）

| ID | 泳道/人日 | 依赖 | 唯一写者与落点 | 验收命令与证据 | 回滚 |
|---|---|---|---|---|---|
| H06-01 参考适配 | P/8 | H02-05、统一接口 G1、每适配器 ADR 门 | 参考 Runtime 维护者；独占适配目录，公共控制接口由 P 集中 | APP/H：原生 DSH 参考实现按 §11 ADR 冻结 start/emit/cancel/reconcile/close/checkpoint，取消传播及正文清理有实际证据；权限、副作用和 lease 由 Control 裁定 ·E+T | 关新 capability，排空对应 Run，保留冻结版本和审计 |
| H06-02 第二 Runtime 和并行 | P/9 | H06-01、候选 Runtime ADR/许可证/SBOM 签；可与 Phase 5 分域 | 第二适配器维护者独占其目录；不私改主状态机 | H：两个批准适配器不同 Run 并行、取消与超时、进程树/远端退出、epoch 拒旧、checkpoint 正文擦除/过期（模型记忆、缓存、日志、文件均检索合成标记）、应用锁不静默切路线；失败单域隔离，候选未过不接生产 ·E+T | 禁新派发并清理相关域，健康适配器仍接新 Run；不热迁历史 Run |
| H06-03 安全复核和升级回退 | Q/7 | H06-02 | QA/供应链验收负责人；IT、法务签各自决定 | H：按适配器运行适用 R01–R12、制品签名/摘要、SBOM、许可义务、升级/回退、新旧并存和重启清理；可观测到不可证实的外部副作用 → UNKNOWN ·T | 下架失败适配器，保留可审计历史，不放宽 DSH 真源/许可证门 |

### Phase 7 · 真实临床资格验证与限定开放（审批/观察窗口另计，23 人日）

| ID | 泳道/人日 | 依赖 | 唯一写者与落点 | 验收命令与证据 | 回滚 |
|---|---|---|---|---|---|
| H07-01 项目资格与独立 QC | B/12 | H04-03、与范围相关的 H05/H06、§10 受控验证许可、KT-G5/G6 前置 | 领域 QC 负责人（与生成者分离）；QA 管理适用法规/SOP 与签署 | H（受控验收入口，非公共 CI）：签范围、金标/盲测、独立复算、母本隔离、偏差与 QC-01/02/03；按固定制品 digest 签 `BUSINESS_QC_VERIFIED` ·Qᴮ | 未签不上线；撤销失效签署、回前一已批工件只读，问题结果隔离 |
| H07-02 限定试点与撤权灾备 | I/11 | H07-01、M4 准备项（独立复验、培训、交接）、目标区域/预案/试点窗口确认；M4 放行结论与本票共同签出 | 运维负责准入配置；QA/项目方独立签受众条件 | H（目标域）：撤权中断读取/派发，坏指针失败关闭，灾备恢复制品/知识/控制账与审计；签 `PILOT_APPROVED`、培训、反馈与退出指标，确认与 Qᴮ 同范围同版本 ·T+Pᴬ | 撤受众、禁新 Run、核对在途副作用、切回批准版本或停用；保留受控记录 |

**Phase 5–7 出口：**A2/A3、A4/A5、每个 Runtime、每个临床范围分别签署。正式开放仅在 M4 和适用 R6、KT-G6 过后；无需等待一个不纳入该试点的 Runtime，但完整范围交付仍需 Phase 6 的双 Runtime 证据。估时合计 **187 有效人日**（6+19+30+36+31+18+24+23），不含外部审批等待、采购和观察期；按单写者与受控验证资源重估。

## 8. 跨层验收与证据封套

【拟议】同名编号用前缀避免混淆：ARCH-G 为架构草案，KT-G 为知识转移，DEL-M 为临床交付，KN-M 为知识交付（M1 尤其不同），REL-R 为上线审计，RUN-R 为运行合同，VAL-K 为验证合同，ROLE-A 为知识角色。一个证据可引用多门但不得提级。每个子项都有粒度与分母；`NOT_RUN/BLOCKED/FAIL` 不抵 PASS。

| 合同/编号 | 必测结果 | 工单/证据门 |
|---|---|---|
| ARCH-G0/G1 | ADR、范围、许可证与边界；状态/错误码、Command/Event/Receipt、退场及接口冻结 | H00、H01/§11，E |
| ARCH-G2/G3 | 合成异常、越权/重复/漂移/假完成失败关闭；实际宿主、独立执行域、日志与撤回复验 | H02–H04，E+T |
| KT-G0/G1/G2 | 0a–0h 与宿主缺口，0i 受管撤活库；卡片/验证覆盖；缺证、冲突、空命中分开 | H01–H03，E+T；不把 0i 当前双模式判治理通过 |
| KT-G3/G4/G5/G6 | 四元组规则引用对账；复盘分类与 UI；真实回执栅栏、SHC 回归列及盲测准备；DEV-D07 与 QA 准入 | H02-03、H03-04、H04-03、H07，E/T→Qᴮ+Pᴬ |
| DEL-M0/M1a/M1b | 冻结；闭包/身份/合同；隔离与跨 home 固定消费 | H00–H02 |
| DEL-M2/M3/M4 | 运行和回执对账；RC/换批/撤回/备份；独立复验、培训、限定试点 | H03/H04/H07 |
| KN-M0/M1/M2/M3/M4 | 盘点；授权固定检索；知识双样本；逐插件装配；区域/恢复与试点 | H00/H02/H03–04/H04/H07 |
| REL-R0/R1/R2/R3/R4/R5/R6 | 冻结；可信身份；执行恢复；经验蒸馏；固定消费；验证发布；每个插件真实宿主、读回、故障与业务验收 | H00+H04 / H01–02 / H01–02+H06 / H03+H05 / H02 / H03–05 / H04+H07 |
| VAL-K01/K02/K03/K04 | 版本并存锁验证器；模型伪造被拒；空集/未执行/未知不验证；修订竞争回执 stale | H03-01/02，E+T |
| VAL-K05/K06/K07/K08 | 回执重放幂等/异载荷冲突；派发前范围过滤；独立进程故障不拖垮中心；迁移回退单写无丢失 | H03-01、H02-04、H03-01、H02-02+H04-03 |
| RUN-R01/R02/R03/R04 | 重复建 Run、取消阻迟到派发、spawn 崩溃可对账、完成取消只有一个终态 | H02-05、H06，E+T |
| RUN-R05/R06/R07/R08 | 老域仍活不能重启、未知投递不重发、根 idle/parked 不早报、finalizing 追加归下轮 | H01-05、H02-05、H06，E+T |
| RUN-R09/R10/R11/R12 | 恢复同 Run 与新 Run 分离；晚答撤权拒绝；工件不可变；清理/持久失败为 UNKNOWN | H01-05、H02-05、H06，E+T |
| ROLE-A01/A02/A03/A04 | 装配分母；跨组织/地区；撤权/未知归属；固定版本重启不漂移 | H00-02/H02-04/H02-05/H01-01+H02-05 |
| ROLE-A05/A06/A07/A08 | 撤回和不可达；候选/命中/引文诚实；注册版本与冲突；失效领取与重复投影 | H02-04/H03-04/H04-03/H02-03+H03-03 |
| ROLE-A09/A10/A11/A12 | 独立验证；DVP 盲对照；固定双臂及不回归；真实宿主的业务/平台双样本 | H03-01/H04-03+H07-01/H02-03+H04-03/H04-03+H05-01 |
| ROLE-A13/A14/A15/A16 | 纳管分母全覆盖、缺声明发布阻断；区域/容量/备份；实际全仓+宿主，禁止硬写 PASS；迁移回退与试点退出 | H04-03/H04-03+H07-02/H04-02+H04-03/H02-02+H07-02 |

【拟议】证据封套：ID、对应工单及具体验收项、证据等级、`PASS/FAIL/BLOCKED/NOT_RUN`、执行时间和目标区域、执行主体/复核主体及权限决定、夹具/数据范围编号、预期与实际输出（退出码、HTTP、状态、行数、耗时、摘要）、commit/lock/上游/Node/profile/Runtime/SBOM 摘要、run/episode/request/release/工件 ID 与摘要、命令或受控操作步骤、关联偏差与重验/回滚、签署及到期。工程结果由 Q 登记，环境由 IT/Ops 独立复核，业务由独立 QC，试点由项目方/QA/IT 按审批职责分别留痕。登记表不装载临床正文、原始对话、凭据或盲测答案；受控原记录用授权引用。`accept-knowledge-roles.mjs` 的进程成功不等于 A01–A16 全过。

## 9. 性能、预算和停止阈值

【拟议】除不可放宽的零容忍外，以下数字是待签占位，不设无穷默认；未签仅允许明确上限的隔离合成验证，不开自动化或扩大受众。

| 阈值 ID | 待冻结量与测法 | 签署与停止条件 |
|---|---|---|
| TH-01 自主预算 | 每 Run/Episode/项目/日的 token、金额、墙钟、工具调用、外联字节、深度/扇出；按实际已用+已预留原子扣限，测资源串行/并发耗尽 | P+IT/成本负责人；签上限和有效期；达限不再领新工作，释放或对账，禁止绕路换身份续烧 |
| TH-02 租约与容量 | 最大重试、退避/总窗口、并发按区域/插件/Runtime 分层、租约 TTL 心跳、outbox 积压与恢复；正常/峰值、冷热、长尾 p95/p99 | P+Ops+Q；租约失效拒旧写，临界点背压；不明副作用记 UNKNOWN，不自动重发 |
| TH-03 技术验证与发布 | 每断言/用例覆盖、最低 canary 样本/窗口、关键/非关键退化、指针缩减阈值与最小保留覆盖、撤回传播；固定对照组、预先固定分母 | K+QA+组织发布方；缩减超限或看不到指标停止晋级；有正当缩减需独立说明、签署及范围化重验 |
| TH-04 业务和收益 | 按插件/项目场景登记 QC 抽样、准确/一致性双指标、假阳、漏项、未决率、基线对照、盲样本数；KT 90% 协议不是通用生产阈值 | B/独立 QC+QA 评前锁定，临界或未决报有条件/失败；不得用入库数量、自报或回归列替代盲测 |
| TH-05 灾备与撤权 | 目标 RPO/RTO、撤权/撤回传播时限、审计导出时延及留存期；在负载下实际重建核对水位 | IT/Ops+QA；超时限关相应读写和准入；不悄悄扩区或容忍未知丢失 |

**硬停止：**跨域泄漏、未授权写/激活、正文进入跨项目经验侧、关键临床回归、执行事实不明却报成功、在途静默换版、双权威写入，容忍量均为 **0**。触发立即阻断该范围，必要时撤凭据、撤回发布及标 UNKNOWN，保留证据、报告偏差，不自动重启。Phase 0 确认负责人/期限，Phase 2 前冻结隔离与恢复，Phase 3 前冻结预算，Phase 4 前冻结发布，Phase 7 前冻结业务。每次签署记录数字、单位、分母、适用范围、采样窗口与失效时间；改变需评估影响及再验。

## 10. 纵向切片、放行与降级

【拟议】首条端到端夹具为全合成项目 A/B。小范围现场实证先用合成夹具跑真实宿主；临床资格与开放是另外两次授权。

1. **A 立账：**从员工原生工作台派受管项目 A 的 DVP Run，冻结输入、模型、Runtime、应用发布、知识快照及合成评分器；核对 Run 终态、写簿读回与事件，按可信信号建立项目账本和 Episode。测试留痕限定摘要，普通 Run 不采纳候选。
2. **A 提炼与验证：**Learner 在租约与预算内提炼去项目化规则，卫生确认并写 Candidate，项目特例留账本；Critic 只标偏差。独立 Validator 获取批准制品、固定正反边界用例，生成与正文/修订/目录/epoch 对应回执；未验证只在评审域可见。
3. **发布与 B 固定复用：**自动 shadow 不写业务；canary 有可比计数与范围。通过后签范围 ACTIVE；新 B Run 固定获批快照，以 B 现有证据槽重新绑定，缺证/冲突进待确认，不从 A 拿字段或原文。记录 B 最终工件摘要、规则级引用和采用，不以模型自报计数。
4. **负例与重复：**对 A 热缓存发 B/占位 ID、撤 B 项目权限、撤回方法后重放在途 B；故意损坏指针，不能退回 LIVE 或泄正文。分别在发 Run/开案、claim 与 ACK 之间、回执提交前后、发布 CAS 前后注入崩溃和重复投递；只允许一份有效 Run/案/候选/回执/指针推进，迟到 epoch 不覆盖，未知外部副作用保留 UNKNOWN。补测试 shadow 回归、缩减拒绝、验证器换版、清理失败及回退演练。
5. **横扩与降级：**Manual Listing 换批生成新修订、旧 QC 不继承；dm-viz/participants 从清单展开适用场景并按贡献协议接入。可先开 A1 合成或审批范围内已批准能力；失败关闭相应入口、诚实显示不可用/待验/候选参考；不在普通受管 Run 切活库、不切无隔离 Runtime、不以降级掩盖证据缺失。

【拟议】真实项目准入清单（对应 H07）：QA 核对适用地区 GCP、ICH E6(R3) 和获准公司 SOP/WI。公共基线出处：ICH 官方指南页《E6 – Good Clinical Practice (GCP)》及其《E6(R3) Consolidated Guideline》（合订版封面日期 2026-06-16）；原则及附件 1 于 2025-01-06 在 ICH Step 4 通过，附件 2 于 2026-06-03 通过。由 QA 按项目设计登记附件 2 及各地实施的适用性，不把国际采纳日当作本地生效日。须登记试点五项：项目/用途、地区和数据分类、获准用户/角色、应用发行及 Runtime/模型、开始/结束日期及授权数据流。正式开放的前提是：

- 项目方、IT、QA 先批准仅供验证的封闭处理；模型承载、数据驻留、权限、保留及外联书面明确。真实正文仅在项目授权的执行域短期处理，不进外部模型上下文（除非该路由及数据具备明确受控授权）、跨项目知识、通用记忆、checkpoint、共享日志或评审文档。业务插件不另设按名称拒读。
- 以适用的关键质量因素、锁定测试、金标/留出、失败定义、偏差、审计轨迹与可追溯复算建立 QA 验证矩阵。QC 使用不可变工件、独立人员、合成/真实两套证据与 QA 认可的签署记录。不要把签署记录宣称为产品已验证的合规电子签名功能。
- 先签 `BUSINESS_QC_VERIFIED`，再以同适用范围、版本和期间签 `PILOT_APPROVED`；资格验证和员工开放分开。撤权复测、取消/未知结局、灾备窗口、退出和培训证据齐；版本/范围改变、窗口到期、关键偏差或人员撤权时，自动停止相应授权并重新评估。试点不授权自动改 EDC、锁库或对外发送。

## 11. 风险与 12 项未决裁决

【拟议】以下是建议，不是已批准 ADR。Phase 0 建议登记决策人/截止日期并审阅所有 12 项；期限是阻断里程碑而非日期承诺。用独立 ADR 或受控现有 ADR 修订承载，不在本次创建 ADR 文件。

| 草案 §10 | 建议裁决 | ADR 落点、签署责任及最晚闸 |
|---|---|---|
| 1. Run/Session 真源 | Control Run 持有业务派发、命令及状态；DSH Session 提供原生执行观察；外部 workflow/Runtime 仅适配 | 运行事实/状态归属 ADR；P+I，G0 |
| 2. 编排器选型 | 先用现有持久状态机、outbox/lease/CAS 加最小编排；证据显示吞吐/恢复不足再单独立项替换，保持同一真源 | 编排 ADR；P+Ops，G0；未签禁自动恢复 |
| 3. 多 Runtime | 允许列白名单的多实现不同 Run 并行；原生 DSH 作参考。LangGraph/OpenHands 只列备选，不据名称认定合格 | 统一适配 ADR＋每适配器 ADR；P+I+Q，接口 G1/接入 H06 前 |
| 4. ExecutableClaim | 插件注册批准执行器与固定守护案例；候选提交声明式参数，新式判据必须独立批准、签版本 | 修订验证合同/验证器 ADR；K+B+Q，H03 前 |
| 5. 自动 VALIDATED 边界 | 仅稳定技术知识、全覆盖/独立回执/预算内可自动；项目专属、业务裁定、缺覆盖、不明结局交独立人工，不自动上升 | ADR-0005 修订及验证合同；K+QA，H03 前 |
| 6. 自动 canary/生产默认 | 允许 A4 受众 canary；A5 由版本化组织策略显式批准范围可自动晋级，组织授权不可由 Agent 修改 | 发布策略/缩减保护 ADR；K+发布方+QA，H04 前 |
| 7. 四域与账本归属 | 四域分离；项目经验账本归 Control 项目域，知识只持摘要 Episode 与去项目化候选；QC 证据与方法发布不相互代替 | ADR-0004/0005 修订；P+K+B，G1 |
| 8. ANN/vector | 首轮不引入新权威；将来如有确定需求，ANN 仅可丢弃可重建的召回投影，授权/版本/撤回仍在中心判定 | 检索 ADR；K+I，G1；无签不加向量路径 |
| 9. 插件智能体共享 | 共享公共协议、注册目录、服务和证据标准；按插件/区域隔离内容和工具，跨领域需显式发布原则 | 插件贡献及范围 ADR；K+领域维护者，G1 |
| 10. 开源与升级/回滚 | P 登记 SBOM/锁定/制品 provenance，IT 安全验证、法务审许可、QA 审替换/恢复；每适配器禁未经核验的依赖或遥测。附单写迁移、两库回退与 schema 兼容决策 | 供应链 ADR＋迁移/退场 ADR；P+IT+法务+Ops，G0 定责任、H02/H06 前签相应变更 |
| 11. 预算和停止 | §9 签最大深度、重试、并发、费用等，设原子预留、硬停止、不可静默扩限；评测与环境变更重签 | 自主策略/预算 ADR；P+成本方+QA，H03 前 |
| 12. 真实项目正文 | 仅临时授权项目执行域读；通过区域、模型/连接器、日志、保留、QC 审批；无 Agent 长期记忆 | 临床数据边界 ADR/受控 QA 文件；IT+B+QA，H07 前 |

【拟议】重点风险与处置：权威库不一致或迁后回退丢撤回由 K/Ops 管，先停写并按 §6 对账；退出证明失配和运行旁路由 I 管，急停该目标域并保留 UNKNOWN；验证循环依赖/目录漂移由 K/QA 管，开待重验与暂停受众；试点样本不足由 B 管，延后或维持候选参考，不删未决样本；共享文件占用由 P 管，待明确交接再开票；许可、区域或审批进度由 IT/法务/QA 管，不能用历史 PASS 消除阻塞。实际目标环境和组织审批日期不猜测，Phase 0 落名和最晚期限。

## 12. 数据边界登记与未验证声明

【现状】本计划编写只检查仓库文档、限定的源码/测试定义与工作树元数据、共享笔记目录索引，并核对公开 ICH 指南；示例 A/B、标记与负例均为合成设计。未读真实临床正文、真实项目数据库或 `.runtime` 项目内容、生产知识 SQLite、任何凭据；未执行产品测试、宿主、迁移、发布或真实项目资格验证。计划不改变规范、源码、测试、profile、分支或线上状态。原 26/26 是原评审记录，本计划不把它登记成新的执行结果。

【拟议】实施票须登记允许源、使用主体/范围、合成夹具、禁止源、外显数据字段、留存、受控证据入口和复核人。只有在已批准目标环境实际隔离、合成、真实业务 QC 和放行分别签过后才提高证据级别。未满足条件一律保持 NO-GO，且不得宣称已合规、已验证或已正式发布。

### 排期建议摘要

| 排期 | 交付顺序与硬出口 |
|---|---|
| Phase 0：1–2 天 | 裁决、修订责任、冻结候选输入；ARCH-G0 / M0，无正式开放。 |
| Phase 1：3–5 天 | 修跨 Run、越权、训练 OFF、退出屏障 P0；机械负例过，完成 ARCH-G1 合同签署。 |
| Phase 2：1–2 周 | 中心单写、模板迁移、审计链、fencing、有效隔离与固定消费；真实宿主受管运行证据。 |
| Phase 3：2–3 周 | 项目账本、五角色、独立 Validator、claims/checks 和自动 VALIDATED；先合成，再隔离目标域。 |
| Phase 4：2–3 周 | 限域自动发布策略、撤回演练；从当前工作树分离原子改动，干净 RC 实装与独立复验。 |
| Phase 5：证据闸另列（18 人日） | A2/A3 逐档接入；A4 shadow/canary，组织签准才开放相应 A5，临床不继承。 |
| Phase 6：按适配器另列（首两个 24 人日） | 每适配器 ADR、供应链、并行、取消与正文清理；未过者不启用，可与 Phase 5 分域并行。 |
| Phase 7：证据闸另列（23 人日，审批与观察另计） | 受控验证许可→独立业务 QC→限定试点签署；撤权、灾备、退出同时通过。 |

排期由 G0/G1 后的证据、单写者容量及环境/业务授权驱动，不由日历自动放行。可以先交付已证明的受控范围；六项未完成的部分记录为排期中或阻塞，不能从全量计划中删除。
