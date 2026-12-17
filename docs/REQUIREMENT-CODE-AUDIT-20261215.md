# 需求-代码一致性审核报告（逐条核验）

- 审核日期：2026-12-15
- 审核对象：ec-clinical-dsh 当前系统代码（不采信任何文档状态列与自报完成度）
- 需求清单来源：`docs/clinical-doc/02-详细需求说明书.md` + `docs/03-详细开发计划.md` 派生的机器台账 `evidence/wp-03/requirements-ledger.json`（208 条需求，仅用于枚举需求文本与验收要点；其历史状态列不作为完成度证据）
- 审计基线：当前工作树（HEAD `46713f0` + 未提交变更 513 个文件；其中包含尚未提交的「SQLite 实现面退役、store 收敛为 PG 门面」改动，见附注 5）
- 佐证：`node scripts/check-development-standard.mjs` 退出码 0（本轮审核未修改任何源码）
- 数据安全：全程未读取任何临床数据（fixtures 真实数据 / *.zip 数据包 / 患者数据）

## 一、总结论

**208 条需求：194 条已实现（93.3%）、13 条部分实现（6.3%）、1 条未找到（0.5%）。**

结论：**「全部按重构文档开发完成」不成立**。主体实现真实存在且证据充分（每条均给出 file:line 关键实现行），但存在 14 条未完全落地项：

- 1 条完全缺失：ENG-02（架构文档治理类，代码范围内无任何实现或校验脚本）
- 13 条部分实现：缺口性质见第三节分类

另有重要发现：**需求快照滞后于代码**——FAL-02、FAL-12、AUT-10、QCP-03、ORC-05、ORC-06 等需求文本中自注「XX 未实现」的要点，当前代码中对应实现均已存在（原因码+可读交接、运行中退避重派、四类专门审计事件、修订存在性校验、步数/费用硬停、超轮次降级审计）。按文档状态列判定会系统性低估完成度。

## 二、判定分布

| 批次 | 工作包 | 条数 | 已实现 | 部分 | 未找到 |
|---|---|---:|---:|---:|---:|
| 1 | WP-02 + WP-03 | 17 | 17 | 0 | 0 |
| 2 | WP-01 + WP-10 | 13 | 12 | 0 | 1 |
| 3 | WP-15 + WP-21 | 16 | 14 | 2 | 0 |
| 4 | WP-05 + WP-13a | 21 | 20 | 1 | 0 |
| 5 | WP-13b + WP-19 + WP-12 | 27 | 26 | 1 | 0 |
| 6 | WP-04 + WP-06 | 22 | 22 | 0 | 0 |
| 7 | WP-18 | 14 | 13 | 1 | 0 |
| 8 | WP-07 | 17 | 14 | 3 | 0 |
| 9 | WP-08 + WP-14 | 25 | 22 | 3 | 0 |
| 10 | WP-11 + WP-09 | 15 | 15 | 0 | 0 |
| 11 | WP-20 + WP-17 + WP-16 | 21 | 19 | 2 | 0 |
| **合计** | 21 个工作包 | **208** | **194** | **13** | **1** |

## 三、缺口清单（14 条详解）

> 2026-12-15 开发轮：以下 14 条缺口已全部完成开发（STG-06 的外部依赖项除外），详见「五、修复记录」。本节及第四节保留审计时点判定，不作回改。

| # | ID | 判定 | 已落地部分（证据） | 缺失部分 | 缺口性质 |
|---|---|---|---|---|---|
| 1 | ENG-02 | 未找到 | 无 | 架构文档单一入口、旧文档标代际：scripts 中检索「代际」无命中；`check-development-standard.mjs:333` 仅查规范正文存在，非代际标注 | 文档治理类，代码范围内无实现 |
| 2 | PRJ-02 | 部分 | 档案固定十字段/置信度校验/人工更正落库（platform-knowledge/src/profile/project-profile.ts:24-52,108-123；pg/store/profile-correction.ts:103-121） | 执行域插件抽取方案/ALS 候选字段的抽取器无实现；`profile/register.ts` 全文 78 行仅有类型与合同注释，`registerProfileExtraction` **全库无定义**，但 3 个测试文件（knw-wiring-cluster.test.ts:13,219、knw-26-change-kinds.test.ts:13,180、profile-confirm.test.mjs:31）存在悬空导入，运行必失败；无登记 HTTP 端点 | 代码缺口 + 悬空测试 |
| 3 | PRJ-04 | 部分 | 读固定修订不漂移（pg/store/search.ts:65-94、profile-confirm.ts:42-50） | 与 PRJ-02 同根因：「换版触发重抽产生新修订、旧修订保留」的登记落库实现缺失（INSERT 仅存在于人工更正路径） | 代码缺口（与 #2 同源） |
| 4 | I18-02 | 部分 | 跨区屏障/水位不可信拒读/撤回先提交（platform-knowledge/src/residency/cross-region-barrier.ts:24-55；consumption/read-guard.ts:56-65；admission-port.ts:22-24） | 缺按 region 的物理部署/备份/日志/索引/模型处理驻留约束（deployment/ 无 region 工件）；「异地模型路由」拒绝逻辑未见实现；两区域落盘/缓存/备份取证无实现 | 代码缺口（部署工件缺失） |
| 5 | ISO-02 | 部分 | 容器运行时探测+最小试点三态取证（isolation/container-runtime.ts；container-pilot.ts:58-96,215-228，结论复用 isolation_evidence 表） | acceptance 要求的「评估报告」为文档产物，代码范围内无对应交付物 | 文档产物（试点实现已在） |
| 6 | RUN-05 | 部分 | 持久化/续跑/重试三要素（service.ts:7854-7865 retryRun；control-schema.sql:27,133；platform-workbench/src/work-context.ts:154-166） | acceptance 声明的专项用例 `tests/run-05-persistence-resume-retry.test.ts` 全仓库无命中 | 测试缺失 |
| 7 | AUT-05 | 部分 | 战绩放宽/收紧/回初始档（platform-runtime/src/decision/track-record.ts:212-270；autonomy/track-record-ledger.ts:35-38 只收三类可信事实） | 「规则只能由具名管理员修改」：decisionPolicyRulePut（platform-control/src/autonomy/decision-policy.ts:70）无具名管理员身份校验代码，也未发现修改路由 | 权限校验缺失 |
| 8 | REL-05 | 部分 | 封禁登记+裁定+审计（release/emergency-ban.ts:29-65）；read/dispatch 两类阻断已接线（service.ts:8946,10829）；历史交付反查接收者（delivery/recall-service.ts:29） | release/download/input/answer 四类阻断无服务层调用点；安全封禁「发出取消并核对旧进程树」及在途步骤收口（settleBannedStep）仅内核+测试，无执行接线 | 接线缺口 |
| 9 | QCP-02 | 部分 | 跨岗读基准件拒绝（service.ts:1925-1935）；复核可见输入冻结（peer-review-run.ts:147, service.ts:7384） | 复核会话推理痕迹过滤与「复核可见基准件」未接线——内核 review/visibility.ts:95-131（buildReviewerView 等）仅测试引用，控制面复核 Run 未挂基准件 | 内核未接线 |
| 10 | QCP-07 | 部分 | 引用存在性收口（delivery/reference-existence-check.ts:40-71 + service.ts:704-734,10390-10402） | citation-check 内核（摘要相符/绑定复查/两轮判交付，review/citation-check.ts:174-202）未接入控制面收口，仅测试引用 | 内核未接线 |
| 11 | OPS-04 | 部分 | 孤儿进程根因修复（child-worker.ts:305-339 树杀+句柄兜底；tests/audit-worker-lifecycle.test.ts:87-93 复现修复） | 「根因结论入缺陷台账」无代码内登记实现（台账属流程/文档载体） | 流程载体缺失 |
| 12 | WB-08 | 部分 | 执行环境六项视图模型（view-models/execution-environment.ts:58-67）+ 全局设置页 + 「客户端路径不作授权」红线 | 运行详情「位置/资料引用」两字段面板未接（API 层存在）；执行节点仅全局设置页展示、非 run 级 | 界面接线缺口 |
| 13 | DLV-05 | 部分 | 召回内核/服务/接线与测试齐全（platform-runtime/src/delivery/recall-impact.ts:86-141；recall-service.ts:191；wiring/recall-wiring.ts:37-53） | recall-wiring 仅被测试引用：http.ts 无 recall 路由挂接、工作台无查询入口，「影响清单完整可查」缺 HTTP/UI 面 | 接线缺口（HTTP/UI） |
| 14 | STG-06 | 部分 | pg_trgm/应用级 bigram/内置 simple FTS 三方案实测（scripts/pg-schema/bench-zh-search.mjs:1-48,165；zh-bigram.mjs；zh-simple-fts.mjs） | 需求所列 pg_bigm/PGroonga/zhparser 候选因 Windows PG 环境不可安装未实测（bench-zh-search.mjs:10-11 明记）；「编码与 locale 写入部署合同」仅见演练输出 | 环境阻塞（部分候选未实测） |

缺口性质归类汇总：接线/挂接类 5 条（REL-05、QCP-02、QCP-07、WB-08、DLV-05）；登记实现类 2 条（PRJ-02、PRJ-04，同源）；权限校验类 1 条（AUT-05）；测试类 1 条（RUN-05，另有 PRJ-02 悬空导入）；流程/文档载体类 3 条（ENG-02、OPS-04、ISO-02）；部署工件类 2 条（I18-02、STG-06）。

## 四、逐条核验明细（208 条）

判定口径：已实现 = 验收要点均有对应代码；部分 = 仅覆盖部分要点（备注注明缺什么）；未找到 = 多轮检索无实现。`（测试）` 表示该证据为测试文件辅助证据。

### WP-01（PLT-07, ENG-01~05, ENG-08）

| ID | 判定 | 核心证据 | 备注 |
|---|---|---|---|
| PLT-07 | 已实现 | scripts/check-upstream-readonly.mjs:11-32（对上游仅 status+rev-parse 观测，FAIL 退 1）；scripts/verify-all.cjs:119-120（接线 "(PLT-07)" 门禁）；scripts/assert-clean-upstream.cjs:16-47 | 纯判定函数在 scripts/lib/upstream-readonly.mjs；全程不写 upstream |
| ENG-01 | 已实现 | 门禁载体 scripts/verify-all.cjs；git 基线提交 4c7b6b6「冻结 rc.5 开发基线」、36711af「ENG-01/ENG-05 关闭」 | 流程性 git 动作，代码侧证据是门禁接线与提交记录；「verify-all 全绿」属运行结论未复跑 |
| ENG-02 | 未找到 | — | 文档治理条目：架构文档单一入口/旧文档代际标注，代码范围内无实现或校验脚本 |
| ENG-03 | 已实现 | scripts/direct-scripts-registry.mjs:19-49（受控清单 build/check，清单外新增判 FAIL）；scripts/lib/direct-scripts/judge.mjs:19；verify-all.cjs:126-127（"(ENG-03)" 门禁） | 以受控清单方式落地 |
| ENG-04 | 已实现 | platform-control/src/security/data-security.ts:18-26,226-251（dataSecurity 开关单点+isDesensitizationEnabled+validateDataSecurityConfig 拒未知键）；src/config.ts:819,1057；src/service.ts:1578-1579,2047,8490 | 三出口应用；业务数据不脱敏 |
| ENG-05 | 已实现 | scripts/assert-clean-upstream.cjs:1-31（坏检出守卫：download-*/commit-response.json 残留即退 2）；check-development-standard.mjs:25,32 接入 | — |
| ENG-08 | 已实现 | scripts/upgrade-gate.mjs:1-27,125-165,183-211,251-304（升级门四步+回退路径逐字节比对+plan-receipt 回执） | 回归/合同/回退可执行且回执化 |

### WP-02（PLT-01, PLT-02, STG-01, STG-02, STG-10, NFR-03）

| ID | 判定 | 核心证据 | 备注 |
|---|---|---|---|
| PLT-01 | 已实现 | platform-control/src/service.ts:1939-1982（sealWorkBaselineForRun 首个 Run 封存基线五段）；service.ts:1987-2008+8978-8982（assertWorkBaselineDispatchable 派发前复核，不符拒绝并审计）；service.ts:8795-8847（recheckDispatchAuthorization+撤权/绑定失效拒派发） | b4-plt01-work-baseline-seal.test.ts（测试）；基线存取 pg/store/knowledge-work-baseline.ts:25-385 |
| PLT-02 | 已实现 | src/writer-lease.ts:101-154（acquireWriterLease：第二写者 WRITER_LEASE_HELD 回滚；接管必写 writer_handoffs）；src/writer-lease-schema.ts:31-48（围栏触发器）；src/pg/pg-platform-store.ts:235-306 | 合同探针 CTL-WR-01..05（scripts/storage-contract/contracts/control.mjs:159-199）参考回执全 PASS |
| STG-01 | 已实现 | src/store.ts:828（CONTROL_SCHEMA_VERSION=11）；pg/schema-ladder.sql:1-17（v1..v11 幂等阶梯+schema_migrations+高版本拒开）；src/schema-ladder.ts:137-165 | 验收括注「user_version 恒为 1」是立条时点口径，现演进为版本 11/PG 版本表；空库重放探针 PASS |
| STG-02 | 已实现 | scripts/storage-contract/run.mjs:1-70（引擎无关合同运行器）；contracts/control.mjs:22（CTL-CON-02 单活动 Run 唯一性，索引见 pg/control-schema.sql:768）；reference/control-pg.json:9-35（26 条回执全 PASS） | SQLite 实现面已退役，「B0/B2 双引擎」为历史口径；合同清单自注跨引擎对照属后续批次 |
| STG-10 | 已实现 | src/knowledge-ownership.ts:56-84（sidecar owner 活体拒绝接管 KNOWLEDGE_STORE_OWNERSHIP_CONFLICT）；platform-knowledge/pg/rls-policies.sql:16,47-53（知识写权单授 ec_knowledge_writer，控制写角色显式 REVOKE） | 负测 tests/platform-core-cluster.test.ts:176-196（测试） |
| NFR-03 | 已实现 | src/pg/pg-platform-store.ts:287-306（事务入口+直写前校验租约，丢失抛 WRITER_LEASE_LOST）；writer-lease-schema.ts:39-47 | 与 PLT-02 同一实现面 |

### WP-03（PLT-03~06, PLT-08~10, ENG-07, FAL-14, NFR-11, NFR-12）

| ID | 判定 | 核心证据 | 备注 |
|---|---|---|---|
| PLT-03 | 已实现 | src/identity-access.ts:53-76（DirectoryAccessPolicy：目录失败=拒绝，服务主体不继承操作者项目权限）；src/identity/directory-membership.ts:97-100（撤权只来自目录 revoked 快照）；src/identity/tenant-channel.ts:172+；src/http.ts:1-7（Principal 由可信认证层派生） | 审批人强制取自已验证 Principal（service.ts:2954-2956） |
| PLT-04 | 已实现 | platform-knowledge/src/retrieval.ts:279-286（ZeroMatchReason 四类，不回落）；src/service.ts:1654；src/cordis.ts:601-603,644（零命中给 reason 不回落活库/候选；候选面越界拒 KNOWLEDGE_REVIEW_SCOPE_REQUIRED） | 候选激活需独立验证（validation.ts:133-134 仅 CANDIDATE 可激活） |
| PLT-05 | 已实现 | src/service.ts:3924-3956（requestReview 冻结清单+manifestDigest）；:3982-3993（批准须确认冻结摘要，不符 RUN_REVIEW_TARGET_MISMATCH）；src/delivery/versioned-delivery-adapter.ts:152-182（重跑版本+1/supersedes） | 未放行工件不进交付（工件封存后才有 run_artifacts 行） |
| PLT-06 | 已实现 | src/decision-gate.ts:86-141（自主决定固定格式 basis 落 decision_audit 同事务）；:158-179（档位边界：策略关/越界/缺批准一律拒并审计）；src/autonomy/decision-package-flow.ts:373-388（可撤回） | 撤回影响面追溯由 PLT-10 同套机制承载 |
| PLT-08 | 已实现 | src/delivery/candidate-provenance-model.ts:4-5,23-31（NOT_RUN/UNKNOWN 口径封闭，逐段原因码）；src/autonomy/unknown-reconcile.ts:1-40；platform-runtime/src/delivery/delivery-facts.ts:14 | 幂等键缺失/摘要不符落 UNKNOWN 不重放（tests/platform-core-cluster.test.ts:151-174，测试） |
| PLT-09 | 已实现 | platform-runtime/src/credential/role-credential.ts:137-149（actions 交集）、:163-192（签发深冻结+签名+双时效上限）；src/service.ts:9020-9031（派发侧签发）+tests/iso-03-role-credential-wiring.test.ts（测试） | 「提示词事后声明不改变凭据」见 role-credential.ts:1-4 |
| PLT-10 | 已实现 | src/delivery.ts:126-142（撤回影响面=受影响 Run+存活包+接收者落库）；src/autonomy/decision-package-service.ts:82-101,288-301；src/service.ts:1710 | 知识自动发布撤回 withdrawRelease（platform-knowledge/src/access.ts:315） |
| ENG-07 | 已实现 | src/release/signoff-classification.ts:61-120（逐票分类+机器票凭确定性回执自决+代理签署 SIGNOFF_PROXY_SUBJECT_REJECTED）；service.ts:2982-2993；scripts/lib/signoff-rules.mjs:23-43（AI/代理主体拒绝，开发账号仅 synthetic 不计等级） | tests/eng-07-signoff-classification.test.ts（测试） |
| FAL-14 | 已实现 | scripts/reason-code-register.mjs:20-26,63-70（内联失败码扫描对照 G0 登记册生成集中清单）；scripts/lib/reason-codes/{scan,registry,g0-table}.mjs；verify-all.cjs:115-116（入重门禁） | Run 失败码编目 src/fault/fault-catalog.ts:46 |
| NFR-11 | 已实现 | scripts/plan-ledger.mjs:1-22,38-42（208 项证据槽机器解析+三方一致性）；:69-90（只认 current-round 回执，PASS 必须带证据文件否则降级 UNKNOWN）；verify-all.cjs:123（入重门禁） | 真实身份/隔离/恢复等分流具名签署（plan-ledger.mjs:14-15） |
| NFR-12 | 已实现 | plan-ledger.mjs:16（NOT_RUN/UNKNOWN 不计通过）；candidate-provenance-model.ts:4-5；scripts/storage-contract/run.mjs:44-49（静默变绿被阻断）；src/enterprise/slo-targets.ts:120-128（阈值未批准只报观测值） | — |

### WP-05（AUT-01, AUT-02, AUT-07, ROL-05, ORC-01~03, ORC-11, ORC-12, FAL-02~04, FAL-12）

| ID | 判定 | 核心证据 | 备注 |
|---|---|---|---|
| AUT-01 | 已实现 | src/autonomy/decision-policy.ts:20-24（A0-A3 封闭档位）、:95-119（resolvePolicyRule 最具体命中）；service.ts:3535-3565（putDecisionPolicy 版本递增校验+审计） | 负向：workbench/tools 无任何模型可调的策略写接口 |
| AUT-02 | 已实现 | src/decision-gate.ts:162-235（创建/派发/放行共用门+decision_audit）；autonomy/four-questions.ts:76-110（禁止动作 A0 拒绝且 humanApproved 不翻案；不可逆/担责/缺独立证据压 A1）；decision-policy.ts:24,167（缺策略保守拒绝） | A0 拒绝在 L219-221 无批准例外分支 |
| AUT-07 | 已实现 | autonomy/conservative-defaults.ts:6,19-41（全局保守默认 A1+四类禁用情形）；:67-72（场景默认覆盖→缺省回退并标注）；decision-gate.ts:182-191 | 四类禁用情形 four-questions.ts:130+ 命中即拒 |
| ROL-05 | 已实现 | platform-knowledge/src/knowledge-lens.ts:33-81（roleLensRunBindingOf：topics/scenarioFamilies/pageSets/edcFamilies 按 roleId+workId+scenarioId 绑定+sha256）；service.ts:6484-6525（逐岗位冻结绑定写进 Run） | 岗位标签不在摘要计算键内，改标签不能扩大权限 |
| ORC-01 | 已实现 | orchestration/plan-validator.ts:1-28,179,200（版本单调/步骤唯一/依赖无环/角色目录/证据引用存在性）；service.ts:7262-7299（控制面重校验后裁决派发） | 模型无创建 Run 权力（decision-gate.ts:1 注释，创建属四写入口走决策门） |
| ORC-02 | 已实现 | autonomy/work-cancel.ts:20-58（持久取消+级联+对账清单）；autonomy/plan-reassign.ts:1-26（仅未启动步骤可改派）；src/http.ts:1914（路由） | 「计划随首条回复可见」未检索到直接实现（疑为前端渲染细节） |
| ORC-03 | 已实现 | service.ts:7248-7300（submitOrchestratorProposal 解析→裁决→ACCEPTED/REJECTED 审计）；platform-runtime/src/orchestration/proposal.ts:105 | 建议仅返回 accepted 不代执行 |
| ORC-11 | 已实现 | orchestration/context-budget.ts:50-89（按角色预算+超限强制分段）；summary-guard.ts:9-70（五项强制条件缺一即拒） | 上下文压缩本身由上游提供（验收自注），平台侧预算/分段/摘要守卫齐备 |
| ORC-12 | 已实现 | plan-validator.ts（范围/无环/证据/完成条件校验）；plan-evaluation.ts:14-17,51-75（四态评估+非法计划重出上限 MAX_INVALID_PLAN_RETRIES=2）；plan-reassign.ts | — |
| FAL-02 | 已实现 | runtime/failure/finish-reasons.ts:29-46（MODEL_EMPTY_REPLY/MODEL_OUTPUT_TRUNCATED/MODEL_CONTRACT_INVALID）；failure-handoff.ts:29-68（可读交接+重试必须携带 schema 合法交接件） | acceptance 自注「可读交接未实现」已过时，代码已补齐 |
| FAL-03 | 已实现 | no-progress-wiring.ts:27-51（maxIdenticalCalls=3/maxSteps/maxDurationMs/artifactStallMs 阈值+内核判决+纠偏一次） | 判据转调 runtime NoProgressDetector |
| FAL-04 | 已实现 | injection-scan-wiring.ts:1-43（输入文档/知识正文/交接件三类扫描，命中隔离不回传原文）；role-credential-wiring.ts:165（TOOL_NOT_GRANTED）；fault-catalog.ts:87 | — |
| FAL-12 | 已实现 | gateway-failure.ts:32-59（指数退避封顶+MODEL_SWITCH_NOT_AUTHORIZED）；run.ts:119（运行中网关错误复位 QUEUED 退避重派） | acceptance 自注「运行中自动重试未实现」已过时，代码已补齐 |
| AUT-03 | 已实现 | autonomy/decision-gap.ts:16-21（四类缺口唯一对照表）；decision-gate.ts:223-226（A1 缺批准拒）+ decision-wait.ts:67-75（幂等开 A1 包）；decision-package-flow.ts:107（onExpiry 仅 hold/reject 无超时通过） | — |
| AUT-04 | 已实现 | autonomy/decision-package.ts:128-129（COUNTER_EVIDENCE_REQUIRED 缺反方证据拒提交）；decision-package-flow.ts:128-147（包结构含 counterEvidence/rejectedOptions/validUntil）、:277-283（三级路由 NO_QUALIFIED_ROUTE） | — |
| AUT-08 | 已实现 | autonomy/spot-check-misjudgment.ts:1-27（误判四步处置+审计+受影响 Run/交付包列出）；config.ts:134（各档抽检比例与种子）；bootstrap.ts:905-911 | 重复 apply 幂等复用 |
| AUT-09 | 已实现 | autonomy/global-stop-service.ts:53-70（判重+解除必填第二确认人且须与操作者不同）；decision-policy.ts:175-179（激活时 A2/A3→A1）；service.ts:3441-3492（在途 Run 收口逐条审计） | 解除后 rearm 重启受阻派发 |
| AUT-10 | 已实现 | autonomy/autonomy-audit-events.ts:17-29（AUTO_RELEASE/AUTO_ACTIVATION/AUTO_UPGRADE/AUTO_DOWNGRADE 四类）、:78-80、:32-50（basis 必带策略条款+证据引用） | acceptance 自注「专门事件未实现」已过时，代码已补齐 |
| IDN-01 | 已实现 | platform-identity/src/enterprise/post-mapping.ts:161-206（映射过期生成 A1 人工分派包+审计，幂等）；routing-source.ts:34-61（transitional 过渡目录+expiresAt）；decision-routing.ts:39-47（过期 ROUTE_MANUAL_DISPATCH） | 岗位条目仅来自部署配置或企业目录注入点，无平台自建岗位表 |
| RUN-03 | 已实现 | runtime/failure/reconcile.ts:74-115（六项判据齐全才 automatic 结清）；autonomy/unknown-reconcile.ts:120-143（证据不足零写入仅记缺口）；service.ts:9912-9951（autoReconcileUnknown 装配） | 「证据不足转 A1」以内核 humanDecision+RUN_RECONCILE_UNKNOWN 审计呈现，控制面未接自动开包，属形态差异 |
| RUN-05 | 部分 | service.ts:7854-7865（失败重试=新 Run 不复用旧会话）；pg/control-schema.sql:27,133（持久表）；platform-workbench/src/work-context.ts:154-166（会话续接） | 三要素实现俱在，但 acceptance 声明的专项用例 tests/run-05-persistence-resume-retry.test.ts 全仓库无命中 |

### WP-13b + WP-19 + WP-12（DLV-01~03, OPS-02, FAL-07/08/13, NFR-06, AUT-05/06, ROL-06, SCN-06/09, ORC-07/08/09, KNW-05/06/13/18/29/30, TRN-01/02/05, WB-05, NFR-09）

| ID | 判定 | 核心证据 | 备注 |
|---|---|---|---|
| DLV-01 | 已实现 | platform-runtime/src/delivery/versioned-delivery.ts:127-176,192-209（封存+版本+1+SUPERSEDED+按版本撤回）；platform-control/src/delivery.ts:44-73（同事务插新包+旧包替代+审计） | 防覆盖=revision CAS（versioned-delivery.ts:100-101） |
| DLV-02 | 已实现 | delivery/release-tier.ts:33-52,9-11,75-97（decideReleaseTier：缺独立 QC hold、受监管恒 A1、模型审阅不算独立 QC）；delivery/release-admission.ts:80（回执修订/测试集不符 RELEASE_DETERMINISTIC_RECEIPT_MISMATCH）；autonomy-schema.ts:61-74（落库） | 「知会」以回执落库覆盖，无专门通知记录 |
| DLV-03 | 已实现 | delivery/delivery-facts.ts:5-31,63-85（四轴各自保存互不推导+完备性报告）；delivery/delivery-facts-store.ts | — |
| OPS-02 | 已实现 | autonomy-schema.ts:36-51（autonomy_audit_events 只追加表：actor/autonomy_level/basis/outcome 四要素+索引）；autonomy-audit-store.ts:8-24 | 专门事件类型由 NFR-06 补齐 |
| FAL-07 | 已实现 | autonomy/wait-policy.ts:58-90（到期四策略裁决，任何策略无放行出口）；autonomy-schema.ts:26-33（EXPIRED 状态） | 失效行/拒绝行都不放行（signature-invalidation.ts:1-4） |
| FAL-08 | 已实现 | autonomy/signature-invalidation.ts:10-52（五类失效封闭清单）、:78-85（basis 记 SUPERSEDES 引用）；autonomy/work-cancel.ts:20-58 | 「已花预算不退」未见专门代码，其余留痕完整 |
| FAL-13 | 已实现 | autonomy/auto-disposition-recorder.ts:12-53（19 个自动处置码封闭清单+审计）；spot-check-candidates.ts:188-215（未采样进抽检候选） | — |
| NFR-06 | 已实现 | autonomy/autonomy-audit-events.ts:17-29,121-141（四类专门事件+按类型检索计数），依托 OPS-02 表 | — |
| AUT-05 | 部分 | track-record.ts:212-270（放宽/收紧/RESET 回初始档）；decision-policy.ts:135-154（租户上限内套战绩）；track-record-ledger.ts:35-38（只收三类可信事实）；relax-confirmation.ts:23-60（首次放宽待确认包） | 缺「非管理员修改规则/阈值被拒」的管理员身份校验（decisionPolicyRulePut decision-policy.ts:70 无具名校验） |
| ROL-06 | 已实现 | autonomy/track-record-ledger.ts:33,79-98,105-113（四项指标按角色×场景落库；无可信事实返回 null 不补零） | — |
| SCN-06 | 已实现 | scenarios/formations.ts:6-24（review-board/sparring 入七队形封闭清单）；plan-from-scenario.ts:149-159,192-202 | 步骤 Run 冻结 roleId 产出可区分（api-data/run-data-service.ts:48-53） |
| SCN-09 | 已实现 | formations.ts:6-24；plan-from-scenario.ts:141-146,180-189（produce+qc-review/会诊 raise+opinion）；scenarios/consult-conclusion.ts:1-80（结构化结论缺证据引用整条拒） | — |
| ORC-07 | 已实现 | review/defect-pattern.ts:24-56,88-90（QC 发现→候选→独立验证→预检清单；验证人≠责任岗位）；defect-pattern-store.ts:155-173 | — |
| ORC-09 | 已实现 | api-data/run-data-service.ts:48-53,119-130（ roleId+scenarioId 过滤检索，注释标注 ORC-09） | — |
| KNW-18 | 已实现 | platform-knowledge/src/consumption/form-promotion.ts:12-30,96-110,77-86（三形态等级表；model 驱动升级一律拒；升级必须带 releaseId+changeRef） | — |
| TRN-01 | 已实现 | training/role-evaluation-service.ts:1-59（评测集 DRAFT/LOCKED+盲测留出）；wiring/promotion-wiring.ts:1-50（升档门：无评测记录或未通过 allowed=false）；training/experiment-attribution.ts:20-72（三收益分账+泄漏拒绝） | — |
| TRN-02 | 已实现 | training.ts:27-35（对练入训练队形封闭清单）；scenarios/plan-from-scenario.ts:192-202（novice-piece/expert-piece/critique 三步） | — |
| WB-05 | 已实现 | platform-workbench/src/client/training-panel.tsx:1,489（U-01~U-04）；src/api.ts:1622-1633,2197,2480-2517（U-05/U-06 回执台账与三列评分报告） | 界面验收记录属证据材料；界面与 API 六项齐全（tests/training-panel.test.ts，测试） |
| NFR-09 | 已实现 | autonomy/intervention-quality-query.ts:26-60（三项指标缺事实不补零）；spot-check-candidates.ts:31-33,159 | — |
| AUT-06 | 已实现 | autonomy/terminal-closure.ts:62-99（终态四步闭环：自动开案/套件结论/独立验证回执/UNKNOWN 对账）；platform-knowledge/src/validation.ts:180,354；learning/learning-budget-schema.ts:8 | 五类断点=五类学习信号（learning-signal-dispatch.ts:20-26） |
| ORC-08 | 已实现 | knowledge-case-payload.ts:10,51（三类信号白名单）；learning/knowledge-capture.ts:94-100（复核意见另写 review.commented）；cordis.ts:224-227 | 与 KNW-06 同一开案管道 |
| KNW-05 | 已实现 | learning/learning-signal-dispatch.ts:20-26,104-107（成功信号+预算闸 BUDGET_EXCEEDED）；learning-cases.ts:45-83（个案只含标识与摘要，PENDING 不自动激活） | — |
| KNW-06 | 已实现 | learning-signal-dispatch.ts:89-107（四类失败信号自动开案+去重 DUPLICATE）；learning-cases.ts:58-82（幂等键唯一索引）；learning-budget-schema.ts:5（CAS 预算扣减） | acceptance 原注「个案靠人开立」已被实现取代 |
| KNW-13 | 已实现 | usage/usage-facts.ts:25-30,11-53（七类事实含 RECALLED/HUMAN_CORRECTED）；feedback-ledger.ts:20-80（CORRECTED 达阈值自动召回） | 无分母不报百分比（usageRatio :131-134） |
| KNW-29 | 已实现 | usage/usage-facts.ts:1-8,80-122,131-134（七类事实分别存储+冻结校验+无分母 null）；pg/store/usage-facts.ts | — |
| KNW-30 | 已实现 | triage/learning-triage.ts:10-35,51-66,93-106（八类分诊+四步闸门+可迁移五前提） | OFF/ON 对照臂 training.ts:25 ArmMode |
| TRN-05 | 已实现 | training/arm-comparison-protocol.ts:16-57,77-101,118-130（三臂+MIN_ROUNDS_PER_ARM=20+五类锁定字段；协议校验臂数≥2；按臂汇总） | 证据不足只能 NO_IMPROVEMENT_CLAIM（:11-12） |

### WP-04 + WP-06（ROL-01~04/08, SCN-01~04/07, REL-01/04, ENG-06, ROL-03, ORC-04/10, IDN-04, RUN-01/02, ISO-03, FAL-05/06, NFR-05）

| ID | 判定 | 核心证据 | 备注 |
|---|---|---|---|
| ROL-01 | 已实现 | platform-knowledge/src/role-cards/dictionary.ts:64-90（封闭键+version+审批三要素）；role-dictionary.v1.ts:4-137（19 岗位双语）；scripts/lib/role-card-registration.mjs:11（LEGACY_ROLE_IDS 冻结） | — |
| ROL-02 | 已实现 | role-cards/card-v2.ts:47-68,181-211（2.0 卡全字段封闭合同）；snapshot-v2.ts:66-82（sha256 复算不符即拒）；clinicalRoles.ts:157-162（v1 旧快照可读）；platform-runtime/src/credential/verify.ts:62-66 | — |
| ROL-04 | 已实现 | role-cards.v2.ts:16-180（8 张 2.0.0 卡：5 既有升版+3 新增）；card-v2.ts:214-217（id 必须在岗位字典内）；scripts/role-card-registration-check.mjs:26-28（逐包门禁） | — |
| ROL-08 | 已实现 | role-cards/enablement.ts:8-22（assertVerified 三项缺一即拒）；platform-control/src/formation-executor/formation-service.ts:317-322（生产队形逐角色校验 ROLE_CARD_UNVERIFIED） | — |
| SCN-01 | 已实现 | scenarios/scenario-schema.ts:240-274（parseScenario 封闭键）；scenario-registry.ts:44-54（SCENARIO_INVALID/SCENARIO_ROLE_UNKNOWN/重复拒/production 须 verified）；:24-37 | — |
| SCN-02 | 已实现 | scenarios/scenarios.v1.ts:56-135（五场景登记声明）；:9-52（dvp.produce 合著结构）；scenario-registry.ts:71-85；plugins/dm-dvp/application.json:24 等 defaultScenario 指向已登记场景 | 「端到端 Run 记录引用场景 ID」属运行取证，代码侧以声明+注册+toRunScenarioFact 承载 |
| SCN-03 | 已实现 | scenarios/formations.ts:16-24（七队形封闭清单）、:32-35（供稿行>0 即 coauthor）、:44-65（超上限/缺必备/贴帽退化）；formation-service.ts:311-316（执行前强制校验） | — |
| SCN-04 | 已实现 | scenarios/scenario-match.ts:41-68（声明优先→交集→应用默认带 SCENARIO_FALLBACK_DEFAULT→single-direct 回落）、:71-76（冻结进 Run 事实）；formation-service.ts:299-302 | — |
| REL-01 | 已实现 | src/registry.ts:104-106（defaultScenario/requiredRoles 描述符）、:191+208-209（APP_SCENARIO_UNKNOWN）、:214-225（缺项/畸形/字典外逐项拒）；api-cli.ts:261 | — |
| REL-04 | 已实现 | src/registry.ts:96-99（AppAccountability 三要素）、:193-207（缺一即 APP_ACCOUNTABILITY_INCOMPLETE，validateDraft:251 无条件执行） | — |
| ENG-06 | 已实现 | 仓库根无 package.json/pnpm-workspace.yaml；packages/platform-control/package.json:16-47（独立 build/test/verify+显式内部依赖）；各包独立 pnpm-lock.yaml | 「写入开发规范」为 docs 文字件（DSH-PLUGIN-DEVELOPMENT-STANDARD.md:211-213），不在代码证据范围 |
| ROL-03 | 已实现 | platform-runtime/src/credential/role-credential.ts:138-149,176（actions=发起人授权∩角色工具面）、:182-184；verify.ts:62-66,35-58（工具面 TOOL_NOT_GRANTED/数据面 DATA_SCOPE_NOT_VISIBLE） | 三层分开以 initiator/role 分字段+场景 requiredRoles 承载 |
| SCN-07 | 已实现 | src/formation-store.ts:41-62（formation_steps：dependsOn/credentialRef/budgetJson/state）、:64-75（交接账 artifactDigest+revision）；formation-executor.ts:185-219,156-180 | — |
| ORC-04 | 已实现 | platform-runtime/src/handoff/handoff-schema.ts:108-157（封闭键+digest 复算，明拒纯对话文本）、:160-174（sealHandoff）；handoff/accept.ts:42-65（拒收带记录） | — |
| ORC-10 | 已实现 | formation/formation-state.ts:87-94（依赖 DONE 或获准降级才放行）；step-claim.ts:43-56（STEP_SLOT_OCCUPIED）；formation-executor.ts:270-307（拓扑就绪并行认领） | 过期稿拒收由 FAL-06 链承载 |
| IDN-04 | 已实现 | src/identity/service-presentation.ts:67-100（verifyServiceCall 逐项判）、:52-63（决策号 sha256 同式）；platform-identity/src/enterprise/service-identity.ts:90-118；platform-knowledge/src/http.ts:805-853（双侧审计同号） | identity-access.ts:1-12 不信任模型/载荷自报主体 |
| RUN-01 | 已实现 | src/run-admission-schema.ts:22-29（两条部分唯一索引）；formation/step-claim.ts:34；recovery/run-resume.ts:76+bootstrap.ts:777（同 Work 活动 Run 拒复位）；formation-service.ts:288-297 | 失败降级按 degradations 行登记 |
| RUN-02 | 已实现 | platform-runtime/src/credential/launch-permit.ts:1-3,57-86（每 (runId,epoch) 许可只消费一次）；service.ts:9018-9036（fencingToken+派发认领唯一）；step-claim.ts:58-68（STALE_ATTEMPT_SUBMISSION）；formation-attempt-store.ts:60-74（outcome 只写一次） | — |
| ISO-03 | 已实现 | src/identity/role-credential-wiring.ts:25-31（TTL 5 分钟/上限 15 分钟/Run 窗口常量）；role-credential.ts:121-135,163-177（双上限+工具/数据面）；wiring:240-242（签名密钥进程内随机不落盘）；service.ts:9020-9031 | — |
| FAL-05 | 已实现 | fault/fault-disposition.ts:30-36（重试一次→可降级角色表补位→mark-not-qc-passed）；step-failure-wiring.ts:51-108（retry 退 PENDING/降级写 degradedTo/不可降级保持 FAILED）；formation-state.ts:81（MAX_STEP_ATTEMPTS=2）；release-admission.ts:82-89 | — |
| FAL-06 | 已实现 | delivery/handoff-validation.ts:36-74（SCHEMA_MISMATCH/来源修订过期拒收/REVIEW_CONCLUSION_STALE）；handoff-service.ts:167,241,283；handoff/accept.ts:42-55 | — |
| NFR-05 | 已实现 | identity/service-presentation.ts:65-100；platform-knowledge/src/http.ts:827-875,137-141（KNOWLEDGE_LENS_ROLE_DENIED/TENANT_MISMATCH）；role-credential.ts:1-4 | 越权负测 tests/nfr-05-idn-06-negative.test.ts（测试） |

### WP-15 + WP-21（PLT-12, IDN-02/03/05, PRJ-09/10, RUN-04/06/07, ISO-01, ENT-01, ROL-07/09, ISO-02, TRN-04, I18-02）

| ID | 判定 | 核心证据 | 备注 |
|---|---|---|---|
| PLT-12 | 已实现 | platform-identity/src/enterprise/admission.ts:39-58（七道开放门）、:151-181（双人签署运行许可）、:238-250（任一门缺证据 ADMISSION_EVIDENCE_MISSING 保持关闭）；platform-knowledge/src/residency/admission-port.ts:22-24 | 真实目标环境取证属现场验收动作 |
| IDN-02 | 已实现 | src/identity/tenant-channel.ts:69-98（acceptTrustedAssertion 逐项拒绝）、:193-204（assertBlockersClosed B1-B8）；platform-identity/src/enterprise/assertion.ts:29-35 | 企业模式无本地身份回落；真实 IdP 未接为验收既注环境事实 |
| IDN-03 | 已实现 | tenant-channel.ts:154-191（按生效时刻判撤权+在途 Run stop/seal）、:225-279（撤权事件只追加）；revocation.ts:62-69（重放/排队/缓存命中一律拒）；service.ts:4039-4053；formation-service.ts:502 | 代码逻辑完整；I3 差距（真实 IdP 未接）为环境事实 |
| IDN-05 | 已实现 | platform-identity/src/enterprise/operation-authorization.ts:6-17（四类分权）、:24-34（未列岗位 fail-closed） | tests/enterprise-identity.test.ts:286 每类含非授权被拒例（测试） |
| PRJ-09 | 已实现 | src/projects.ts:57-83（randomUUID+source:'local'+PROJECT_CREATED+幂等冲突拒）；tenant-directory.ts:177-205（bindExternalProjectId+历史绑定可读） | 企业目录未接为验收既注事实 |
| PRJ-10 | 已实现 | tenant-directory.ts:207-253（registerWorkspace+owningWorkspace 按 effectiveFrom 判归属） | tests/enterprise-identity.test.ts:260「换空间不改历史归属」（测试） |
| RUN-04 | 已实现 | src/execution-domain.ts:225-252（drained 证明）；worker.ts:496-519（无 OS 域如实报 runtime-process）；service.ts:8715-8774（drainedProven 证据消费） | — |
| RUN-06 | 已实现 | recovery/startup-fence.ts:130-195（重启装栅栏+在途 Run 记 UNKNOWN）；recovery/superseded-reconcile.ts:70-110（旧代次 DEAD/REVOKED 不复活）；autonomy/unknown-reconcile.ts:125-142（对账内核 redispatch 恒为 none）；service.ts:7883,8021 | run-06 a/b/c 用例（测试） |
| RUN-07 | 已实现 | src/session-governance.ts:40-99,125-130（撤权联动 RECORDED→REJECTED+专项审计）；execution-domain.ts:511；worker.ts:653,service.ts:8933；bind-knowledge-wiring.ts:98（跨域写回拒绝） | tests/session-governance.test.ts、run-07-execution-domain.test.ts（测试） |
| ISO-01 | 已实现 | isolation/isolation-evidence.ts:16,71-82,113-127,138-148,161-169,187-206,232-236（三判据+三态如实标+落库）；service.ts:9135-9143（撤销后 RUN_SPAWN_PERMIT_REVOKED） | 取证型口径与本模块「只判定取证，动作由运维探针执行」一致 |
| ENT-01 | 已实现 | tenant-directory.ts:111-137（六要素登记缺项即拒）、:141-155（六操作版本递增+审计）、:170-175（租户复合键）；scripts/ent-01-tenant-lifecycle-drill.mjs:1-70 | 目录为合成替身（真实目录试点前先验口径，与验收一致） |
| ROL-07 | 已实现 | platform-runtime/src/formation/post-tier.ts:1-46（junior/senior/expert 三档+留档）；decision/track-record.ts:107-143（战绩推导档位调整） | tests/rol-07-experience-level.test.ts（测试） |
| ROL-09 | 已实现 | platform-knowledge/src/role-cards/role-cards.v2.ts:7-8,16（stat-programmer/edc-builder 两卡）；role-card-stat-programmer.v2.ts:15、role-card-edc-builder.v2.ts:15；knowledge-lens.ts:61-81；enablement.ts:17-22 | 核验状态 pending（评测可用/生产阻断），与启用闸口径一致 |
| ISO-02 | 部分 | isolation/container-runtime.ts（docker/podman/wsl 探测）+ container-pilot.ts:58-96,215-228（最小试点三态取证落库） | acceptance 的「评估报告」为文档产物，代码范围内无对应交付物 |
| TRN-04 | 已实现 | platform-knowledge/src/applicability/edc-family-adapters.ts:1-3（rave+taimei 两族，「接入新 EDC 须独立验证」）、:54-68（注册表只列已落地族）；edc-adapter.ts/edc-families.ts（九族契约） | tests/edc-family-adapters.test.mjs:61（测试） |
| I18-02 | 部分 | residency/cross-region-barrier.ts:24-25,47-55（默认禁外发+水位不可信拒读）；consumption/read-guard.ts:56-65；admission-port.ts:22-24；tenant-directory.ts region 字段 | 缺按 region 物理部署/备份/日志/索引/模型处理驻留约束（deployment/ 无 region 工件）与异地模型路由拒绝逻辑；两区域落盘/缓存/备份取证无实现 |

### WP-18（SCN-05, QCP-04/06, PRJ-08, REL-03/05, DLV-06/07, KNW-16, TRN-03, WB-07/10, ENT-04/08）

| ID | 判定 | 核心证据 | 备注 |
|---|---|---|---|
| SCN-05 | 已实现 | scenarios/relay-open.ts:78-95（未注册跨应用接力拒 RELAY_NOT_REGISTERED）；formation-service.ts:384；relay-wiring.ts:43-60+service.ts:1679/6778（relay_handoffs 落库可查） | — |
| QCP-04 | 已实现 | src/model/role-model-routing.ts:59-76（显式异族断言/未配复核模型 sameFamilyReview=true 标注）；service.ts:7334-7359；platform-runtime/src/review/review-run.ts:103-107（同族无 waiver 即拒） | 与 MDL-02 同套路由 |
| QCP-06 | 已实现 | platform-runtime/src/review/issue-ledger.ts:276-285,313-331（本批未观察只累计不自动关闭；重评 CONFIRM_LINK/SEPARATE/UNCERTAIN）；issue-business-key-policy.ts:13-32；wiring/ledger-wiring.ts:34-61 | 显式关闭接口单独存在（:388-407） |
| PRJ-08 | 已实现 | src/project/profile.ts:58-67,199-217（三态判定 UNKNOWN 不自动采用）、:296-320（中心钉版本）；project/profile-schema.ts:12-35；platform-knowledge/src/profile/project-profile.ts:146-179 | — |
| REL-03 | 已实现 | src/release-manifest.ts:234-292（两段摘要）；artifact-verify.ts:124-150（复算两段+引擎 HEAD）；worker.ts:698-709/child-worker.ts:408-413（执行侧不符 WORKER_RUNTIME_MISMATCH 拒）；wiring/release-wiring.ts:145-153 | — |
| REL-05 | 部分 | operations/release-ban.ts:44-68（指针回滚/封禁阻断/安全封禁）；release/emergency-ban.ts:29-65；service.ts:8946,10829（read/dispatch 阻断）；delivery/recall-service.ts:29 | 缺 release/download/input/answer 四类阻断服务层调用点；安全封禁取消派发+旧进程树核对与 settleBannedStep 仅内核+测试，无执行接线 |
| DLV-06 | 已实现 | delivery/change-classification.ts:5-64（六类固定键序逐类比较，未知 INCOMPARABLE）；change-facts.ts+change-report-service.ts；change-report-routes.ts:22-30（HTTP 接线） | — |
| DLV-07 | 已实现 | delivery/completeness-denominator.ts:26-123,129-153（四轴分开，未知 null 不填 0；就绪条件与例外均带版本）；ready-condition.ts:40-62；readiness-routes.ts:5-8 | — |
| KNW-16 | 已实现 | scope-promotion/promote.ts:149-191（operator 闸/原地扩大拒/另建 shared-/project- 前缀落 CANDIDATE/去项目化+幂等台账同事务）；service.ts:2300-2304；http.ts:561 | 跨区开放明确不在此入口 |
| TRN-03 | 已实现 | training.ts:151-158,688-735,385-393,37（轮次交证；缺证落 NOT_RUN 终态不能事后补成 PASS；R4/R5 盲测 90% 泛化门）；training-http-service.ts:90-137 | — |
| WB-07 | 已实现 | integration/usage-report-service.ts:1-68（零报告 UNKNOWN、totals=null）；platform-workbench/src/view-models/usage-view.ts:1-80（无报告显示「未知」）；client/usage-panel.tsx 等 | — |
| WB-10 | 已实现 | view-models/work-facets.ts:21-70（四维筛选）；src/http.ts:1796-1798（GET /api/works/facets 权威端点）；client/work-index.tsx 等；tests/http-work-facets.test.ts（测试） | — |
| ENT-04 | 已实现 | enterprise/asset-catalog.ts:9-28,124-139（全字段资产目录+准入拒绝）；asset-impact.ts:1-60（影响清单逐项处置）；service.ts:9662-9677（冻结路由出口前 assetCatalogAdmit）；child-worker.ts:151-180（egressAllowlist fail-closed） | 数据分类网关级逐请求强制未见（按发布准入档位承载，release-admission.ts:106） |
| ENT-08 | 已实现 | enterprise/release-compat-window.ts:88-149（兼容窗+分批发布 rolloutDecisionOf：PAUSE/ROLLBACK/HOLD）；wiring/release-wiring.ts:154-156；release/upgrade-gate.ts:1-40（升级须回归+30 天回退演练）；operations/release-ban.ts:6-7（三类分开） | 扩量判定未纳入「知识质量、权限负测」两项（权限负测另有独立测试） |

### WP-07（SCN-08, ORC-05/06, QCP-01~03/05/07, DLV-04, MDL-02, OPS-04, FAL-01/09/11, NFR-07/08/13）

| ID | 判定 | 核心证据 | 备注 |
|---|---|---|---|
| SCN-08 | 已实现 | execution-limits/cost-report.ts:59,85（按角色计量/未知轴记 null+COST_MULTIPLIER_EXCEEDED）；formation-service.ts:555-601（超限落 SKIPPED+FORMATION_BUDGET_EXHAUSTED 审计） | work 级合计未知按 0 处理且该维度不判超限（:549 注释） |
| ORC-05 | 已实现 | formation-executor/escalation-ladder.ts:39-70（五级+轮次上限+兜底）；formation-executor.ts:204-217,282-287,311-328（级别注入落库/超轮次跳过/DEGRADED 标注）；formation-service.ts:713-722（EXHAUSTED 审计）；review/arbitration-scope.ts | — |
| ORC-06 | 已实现 | execution-limits/scenario-budget.ts:54-101（SCENARIO_BUDGET_INVALID 不带默认值放行）；autonomy/budget-extension.ts:32-105（扩限显式登记只上调）；formation-service.ts:566-600（硬停止+SKIPPED）；degrade-order.ts:57-111 | capPlanBudget 内核经 scenario.budget 接入泵判定 |
| QCP-01 | 已实现 | review/peer-review-run.ts:116-151（独立 runId/主体/只读工具面/冻结输入；复核岗=编写岗 PEER_REVIEW_SELF_ASSIGNED）；service.ts:7364-7472（台账+Run+审计同事务）；review-run.ts:85-102（REVIEWER_NOT_INDEPENDENT） | — |
| QCP-02 | 部分 | service.ts:1925-1935（跨岗读基准件拒 ROLE_BINDING_CROSS_ROLE_DENIED）；peer-review-run.ts:147,service.ts:7384（可见输入冻结） | 缺复核会话推理痕迹过滤与「复核可见基准件」接线——内核 review/visibility.ts:95-131 仅测试引用，控制面复核 Run 未挂基准件 |
| QCP-03 | 已实现 | review/finding.ts:158-173（封闭解析五级词汇/证据引用 digest）；pg/store/run-artifacts.ts:88（全字段落库）；service.ts:10382-10407（修订存在性校验+审计） | 需求注记「修订存在性校验未做」已过时，代码已补（delivery/candidate-revision-check.ts） |
| QCP-05 | 已实现 | delivery/release-admission.ts:16-25,38-46,90-103（确定性回执须匹配制品修订+测试集；模型审阅不算独立 QC）；service.ts:2970-2990（签署意图须指向本次发布及同一制品修订；具名签署人必须是当前主体） | — |
| QCP-07 | 部分 | delivery/reference-existence-check.ts:40-71+service.ts:704-734,10390-10402（编造引用→审计→Run 失败退回自修）；review/citation-check.ts:174-202（知识绑定/摘要相符/两轮判交付） | citation-check 内核未接入控制面收口（仅测试引用），收口只做存在性校验 |
| DLV-04 | 已实现 | delivery/candidate-provenance-model.ts:9-18,343,364（八段来源 PRESENT/UNKNOWN/NOT_RUN+完备度+provenanceGate）；candidate-provenance-service.ts:108,128；candidate-provenance-store.ts | — |
| MDL-02 | 已实现 | model/role-model-routing.ts:43-76（assertCrossFamily/未配如实标同族审阅）；service.ts:7337-7402（复核路由并入审计；未配模型如实记不猜族） | — |
| OPS-04 | 部分 | child-worker.ts:305-339（孤儿持 stdio 挂死门禁；killTree 树杀+句柄兜底+预算拆分）、:899 附近（排空兜底）；tests/audit-worker-lifecycle.test.ts:87-93（复现修复，测试） | 缺「根因结论入缺陷台账」的代码内登记实现 |
| FAL-01 | 已实现 | fault/fault-catalog.ts:46-119,129-170,186-234（异常处置目录+X-01..X-54 对照+seedFaultCatalog 落库+lookupDisposition；未编目 undefined 不静默） | — |
| FAL-09 | 已实现 | execution-limits/degrade-order.ts:57-111（降级顺序+DEGRADE_PROTECTED 保护集合+复核未跑 releaseAllowed=false）；budget-degrade-wiring.ts:109-134；formation-service.ts:572-600 | — |
| FAL-11 | 已实现 | failure/subject-data-guard.ts:59-88（合成写法形态探测；处置 stopStep/隔离/不写产物与知识/告警 DPO）；service.ts:10306-10339（命中即失败且在产物封存与知识入库之前；审计不含原文片段）；fault/subject-data-alert.ts:19-33 | — |
| NFR-07 | 已实现 | candidate-provenance-model.ts:40-53（逐段完备度+缺项原因）；candidate-provenance-routes.ts（按候选重建来源链） | 与 DLV-04 同一实现 |
| NFR-08 | 已实现 | scenario-schema.ts:92-110,308-325（场景成本上限声明）；formation-service.ts:554-601（按角色计量+未声明不填 0+超限停派发）；budget-degrade-wiring.ts:58-89（未知基线不判超限） | 与 ORC-06/SCN-08 同口径 |
| NFR-13 | 已实现 | cost-report.ts:85-99+scenario-budget.ts:34-35（缺省上限 token 5 倍/耗时 3 倍+stopDispatch）；budget-degrade-wiring.ts:60-89；formation-service.ts:552-601（超倍数按耗尽收口+审计 reason=MULTIPLIER） | tests/nfr09-nfr13-wiring.test.ts（测试） |

### WP-08 + WP-14（PRJ-01~07, KNW-01/02/04/15/17/19/20/21/25, WB-01~04/06/08, MDL-01, I18-01, NFR-10）

| ID | 判定 | 核心证据 | 备注 |
|---|---|---|---|
| PRJ-01 | 已实现 | platform-knowledge/src/profile/project-profile.ts:24-52,86-96（固定十字段+confidence+evidence kind 封闭）；platform-workbench/src/client/project-profile-panel.tsx:37-56 | — |
| PRJ-02 | 部分 | project-profile.ts:108-123（封闭键+置信度拒收）；http.ts:656,671（确认/更正/读取）；pg/store/profile-correction.ts:103-121 | 缺执行域插件抽取方案/ALS 候选字段抽取器与登记落库路径：profile/register.ts 仅 78 行合同注释，registerProfileExtraction 全库无定义（3 个测试存在悬空导入），无登记 HTTP 端点 |
| PRJ-03 | 已实现 | project-profile.ts:126-144,181-198（低置信不进判定+待确认清单）；applicability/profile-guard.ts:32-36；edc-narrowing.ts:58-61（项目族未知只放行显式通配） | — |
| PRJ-04 | 部分 | pg/store/search.ts:65-94（confirmed 优先/带 pendingRevision）；profile-confirm.ts:42-50（读固定修订） | 与 PRJ-02 同根因：换版触发重抽产生新修订、旧修订保留的落库实现缺失 |
| PRJ-05 | 已实现 | pg/store/profile-correction.ts:1-9（一次更正=新修订+profile_audit+learning_cases 同事务）、:55-80、:40-52（重放幂等） | — |
| PRJ-06 | 已实现 | applicability/profile-guard.ts:8,23-28（PROJECT_SIMILARITY_FORBIDDEN）；service.ts:1356,1535；service.ts:951-959（orgId/region/scope 求交，无项目相似度接口） | 两条禁令为显式代码 |
| PRJ-07 | 已实现 | view-models/project-profile-panel.ts:229-239（切换不改在途 Run 归属）、:147-185（缺失如实 null）；client/WorkbenchPage.tsx:4291,5913,4328；api-data/run-data-service.ts:101（E6 走权威读口） | — |
| KNW-01 | 已实现 | edc-narrowing.ts:43-76（声明优先/族内/any 通配/不跨范围，排除带原因）；service.ts:1392,1588（实时/固定快照两路径）；pg/store/search.ts:153-156（SQL 标签子句） | — |
| KNW-02 | 已实现 | edc-families.ts:28-39（注册表 V1 中英别名）、:63-79（EDC_FAMILY_ALIAS_CONFLICT）、:81-87（EDC_FAMILY_UNKNOWN 拒写）、:19（any 保留通配）、:46-48（NFKC 归一） | — |
| KNW-04 | 已实现 | learning/edc-tagging.ts:44-65（edc 标签只从 Run 绑定带入、空绑定不伪造）；service.ts:604-614 | — |
| KNW-15 | 已实现 | applicability/evidence-tags.ts:25-37,40-48,76-93（三类标签+项目身份拒 EVIDENCE_TAG_PROJECT_IDENTITY+封闭键）；schema.ts:290-295；pg/store/core-crud.ts:25-27,158-159 | — |
| KNW-19 | 已实现 | taxonomy/terms.ts:4-15,74-76（规范 ID/多语言/版本化）；pg/store/taxonomy.ts:130-171（重复拒/别名冲突拒/deprecated 落库）；service.ts:1196；4 插件 knowledge/manifest.json 带 taxonomy 声明 | 版本化读取支撑旧绑定按旧版复算 |
| KNW-20 | 已实现 | sources/registry.ts:5-30,74-87,110,38-42（来源登记/权利缺用途受众许可证拒/project 正文写 shared 拒/回链）；preferences.ts:69；personal.ts:90-91+pg/store/personal.ts:63（仅 ACTIVE 注入+墓碑不出现） | — |
| KNW-21 | 已实现 | authority/authority-meta.ts:5-15,52-67（六类权威+法域/生失效/条件）；evaluate.ts:47-66（过期/法域不符/条件不符排除；现行性未知如实标注）；profile-narrowing.ts:98-132（service.ts:1373「权威不影响排序」） | — |
| KNW-25 | 已实现 | service.ts:951-959（orgId/region/作用域求交）；service.ts:1670,1863（跨区准入端口默认拒绝）；residency/cross-region-barrier.ts:47-55（水位不可信立即拒读）；admission-port.ts:22-24（未配置即拒） | Sponsor/合同 IP 以 orgId/projectId/消费许可求交承载，无独立字段（结构性满足） |
| KNW-17 | 已实现 | http.ts:1164-1166（GET /runs/:id/knowledge/citations）；api-data/knowledge-citation-input.ts:77-103（四要素恒在缺失置 null+unknown=true）；client/knowledge-citations-card.tsx:55 | — |
| WB-01 | 已实现 | view-models/plan-activity.ts:11,34-39,91-95,99-106,129（两类来源分清+三红线字段绝不进输出+按权限裁剪 removedKeys）；run-overview.ts:12-19（六段） | — |
| WB-02 | 已实现 | api-data/issue-classification.ts:11,14-19,99-101,92-96（四类固定分类+归属方+仅 business-review 且 A1 进待办）；issues.ts:70-100（revision 竞争保护） | — |
| WB-03 | 已实现 | client/project-profile-panel.tsx:37-56；coverage-matrix-page.tsx:1,79；view-models/coverage-matrix.ts:88-98；run-data-service.ts:85-110（E5/E6 权威读口） | — |
| WB-04 | 已实现 | formation-executor/plan-reassign.ts:229+（CAS 置 SUPERSEDED 再落新版本零半写）、:44（前后审计）；plan-data-service.ts:101（E4）；client/plan-reassign-panel.tsx:119,136 | 与 ORC-02 同内核 |
| WB-06 | 已实现 | client/i18n.ts 全键 zh-CN/en 双字典（:506-1346 zh、:1364-2204 en）；tests/wb-cluster.test.ts:105（断言新增键全双语，测试） | 与 NFR-10 同一资源面 |
| WB-08 | 部分 | view-models/execution-environment.ts:58-67（六项缺项如实 null）；client/execution-environment-panel.tsx:15-52；http.ts:660（GET /api/execution-environment）；「客户端路径不作授权」红线（http.ts:659） | 运行详情「位置/资料引用」两字段面板未接（inputManifest 在 API 返回存在）；执行节点仅全局设置页展示非 run 级 |
| MDL-01 | 已实现 | api-data/model-route-facts.ts:10-37（四态布尔事实）；policy.ts:270-317（admin 独占 register/approve/default.set）；http.ts:1965,2630；service.ts:7613（员工偏好独立授权）；client/model-route-card.tsx:3 | — |
| I18-01 | 已实现 | view-models/view-model-strings.ts:198-225,270-285（角色/场景双语+缺条目回退并标 fallback:true）；role-cards/dictionary.ts:52-55（names {zh,en} 必填封闭校验）；client/i18n.ts:1019+,1742+,2218-2220（t() 绝不空串） | tests/i18n.test.ts:67（测试） |
| NFR-10 | 已实现 | client/i18n.ts:2218-2220（未翻译键回退 zh-CN 文案）；CopyKey 双字典全覆盖；tests/i18n.test.ts:56（循环断言）+wb-cluster.test.ts:105（测试） | 覆盖率由循环断言测试保证 |

### WP-11 + WP-09（REL-02, KNW-14/23/24/26/27/28, FAL-10, NFR-01, KNW-07~11/22）

| ID | 判定 | 核心证据 | 备注 |
|---|---|---|---|
| REL-02 | 已实现 | release/default-pointer.ts:87-145（范围外 scopeApproved=false 按 A1 拒自动置指针）；service.ts:3101-3135（ACTIVE 批准后自动置指针，范围外/门禁未过记 BLOCKED 告警审计）；release-tier.ts:33-52 | 三点验收（范围内零人工/范围外不自动/失败告警留痕）均有 |
| KNW-14 | 已实现 | read-facts/coverage-facts.ts:32-59（ACTIVE/CANDIDATE appliesTo 展开+validators）；platform-workbench/src/view-models/coverage-matrix.ts:89-140（四维笛卡尔）；run-data-service.ts:85-98 | 与账本同源（listStatesLean 状态行） |
| KNW-23 | 已实现 | platform-knowledge/src/service.ts:1701-1750（computeBindExcluded 逐条过滤+pinned 只能收窄不扩大）、:1652,1757,1818（检索调用账）；retrieval.ts:178-276（排序+缺槽+冲突披露）；context-assembly.ts:58-90（预算装入+truncated 如实）；retrieval/retrieval-call-ledger.ts:28-49；consume.ts:1-14（fallback 恒 NONE 不回落） | — |
| KNW-24 | 已实现 | retrieval.ts:165-172（无权来源置空标 redacted）；service.ts:1346-1350,1654（按权限收窄+零命中结构化原因）；i18n/translation-freshness.ts:38-60（stale→STOPPED）；cordis.ts:696-700；delivery/reference-existence-check.ts:40-50；read-facts/citation-facts.ts:33-55 | — |
| KNW-26 | 已实现 | release.ts:278-336（变更事件→影响索引+PENDING_VALIDATION+REVALIDATION_REQUESTED 重评队列）；service.ts:762,780,792,818,829（套件换版/权利到期/路由变更/文控源）；pg/store/change-impact.ts:1-18；consumption/license.ts:112-114（过期许可立即停止消费） | 旧回执不沿用由 KNW-08 一次性回执机制承接 |
| KNW-27 | 已实现 | applicability/boundary.ts:44-48（同边界 REVISION/异边界 VARIANT_REQUIRES_NEW_ID）；pg/store/core-crud.ts:146-148（写侧强制）；service.ts:3276-3308,1628（替代置 SUPERSEDED/冲突移出默认检索）；authority/escalation.ts:18-45（未解冲突升级交权威主体） | 未解冲突不按时间/投票定案 |
| KNW-28 | 已实现 | pg/store/release.ts:80-103（CAS expectedVersion 单语句 UPDATE）、:105-135（撤回写墓碑 ON CONFLICT DO NOTHING）；store.ts:215-235；release.ts:184-219,2456（发布清单 digest 封存+原子切换） | 撤回后旧绑定取不到（computeBindExcluded WITHDRAWN） |
| FAL-10 | 已实现 | revocation/watermark.ts:33-40+service.ts:995,1532（fail-closed，缓存/快照命中不豁免）；delivery.ts:92-113,126-135（交付出口拒+影响面）；recall-service.ts:220-237+recall-channel.ts:33-48（专用预留通道降额派发）；recall-impact.ts:86+（证据不足记 UNKNOWN） | 模板/模型无独立撤回 API，撤回口径集中于知识发布撤回与交付召回链路 |
| NFR-01 | 已实现 | scripts/lib/retrieval-benchmark-core.mjs:5-13（默认 rows=30000，TARGETS p50 30ms/p95 120ms）；scripts/knowledge-retrieval-benchmark.mjs:1-28（端到端双引擎同夹具）；platform-knowledge/pg/search-indexes.sql | — |
| KNW-07 | 已实现 | validation-task.ts:48-103（按批准目录匹配，匹配不到记 NOT_IN_APPROVED_CATALOGUE）、:36-45（幂等键）、:122-193（异步 QUEUED+租约围栏+独立执行域）；service.ts:577-585（候选落库同事务自动入队，失败整体回滚）；validation.ts:128-131（候选提交者不能签） | 「超预算保留原因」由学习信号预算闸承接 |
| KNW-08 | 已实现 | claims/claim-digest.ts:33-75（contentDigest/claimDigest/claimSetDigest 字典序规范排序）；validation.ts:340-368（uncoveredClaims>0 不激活/换套件拒/一次性回执）、:135（缺反例拒）；validation/suite-catalogue.ts:44-60（批准人≠作者） | — |
| KNW-09 | 已实现 | validation.ts:219-229,178-180,128-131,243-248,383-384（contentActivation=false 仅 TOOL_REGRESSION_ONLY/模型自激活拒/CAS 激活带证据/正文漂移拒）；consumption/license.ts:108；activation.ts:52-60 | 漏一条声明不得激活由 uncoveredClaims 全覆盖保证 |
| KNW-10 | 已实现 | lens/validation-lens.ts:1-61（候选仅验证镜头+三角色+获本案授权+生产通道排除）；lens-viewer-directory.ts:1-46；platform-workbench/src/client/knowledge-lens-result.tsx:1-95+api.ts:1647；service.ts:1539-1540（缺省生产检索排除候选） | — |
| KNW-11 | 已实现 | consumption/business-decision.ts:1-49（具名业务负责人 A1 决定包裁 project_decision 为 ACTIVE）；activation.ts:52-60（层级仅 PROJECT_DECISION/BUSINESS_REVIEW，非 A1 拒）；business-owners.ts | 工具/技术声明回执不能授予业务裁定（激活层级枚举不含技术回执通道） |
| KNW-22 | 已实现 | consumption/license.ts:1-63（许可约束 subject/role/purpose/revision/notBefore/notAfter/region）、:101-137（decideConsumption 八步判定）；consumption-store.ts:1-69（独立持久化+按内容摘要幂等） | 「历史自由文本 claims 迁移不自动补证」属结构性满足（激活仅经显式回执/具名决定） |

### WP-20 + WP-17 + WP-16（DLV-05/08, WB-09, ENT-03/05/07, OPS-01/03/05, STG-05/07, ENT-02/06, NFR-04, STG-03/04/06/08/09/11/12）

| ID | 判定 | 核心证据 | 备注 |
|---|---|---|---|
| DLV-05 | 部分 | delivery/recall-impact.ts:86-141（三类引用追影响面 UNKNOWN 如实）；recall-service.ts:191；wiring/recall-wiring.ts:37-53（接线+专用撤回通道） | recall-wiring 仅被测试引用：http.ts 无 recall 路由挂接、工作台无查询入口，缺 HTTP/UI 可查面 |
| DLV-08 | 已实现 | delivery/external-handoff.ts:12-15,55-76,118-144（五阶段顺序留痕+受控手工 mode+回流核验+对账）；handoff-routes.ts:5-12,51-54；src/http.ts:38,514,2689-2693（已挂接 HTTP） | 未写入 EDC 不显示已写入由 HandoffView 口径+RETURN_VERIFIED 门控承接 |
| WB-09 | 已实现 | collaboration/work-collab-service.ts:148-156（WORK_REVISION_STALE 冲突保护）、:253-268（转交+审计）、:200-203；work-sharing.ts:49-78；src/http.ts:1843-1852（已挂接） | — |
| ENT-03 | 已实现 | platform-runtime/src/delivery/workload-queues.ts:1-32（交互/批处理独立容量池+p95/饿死率/资源占用）；fair-queue.ts:1-58（租户公平调度+预留槽+OVER_QUOTA/BACKPRESSURE）；enterprise/quota-governor.ts:12-58（多维配额）；scripts/ent-03-workload-queue.mjs（合成负载演练） | — |
| ENT-05 | 已实现 | integration/connector-contract.ts:16-39,88-96（连接声明+临床写未获准 INTEGRATION_CLINICAL_WRITE_CLOSED）；outbound-throttle.ts:45-80（令牌桶）；write-ledger.ts:57-70+pg-write-ledger.ts（QUEUED≠成功，CONFIRMED/RECONCILED 才确认；断连重投幂等） | — |
| ENT-07 | 已实现 | integration/usage-report-service.ts:1-8（按租户/项目/Work/角色/模型归集，UNKNOWN 不填 0）；usage-reconciliation.ts:1-40（缺报保留 UNKNOWN）；enterprise/cost-center.ts:1-53（预算对账+超阈告警）；scripts/ent-07-usage-reconciliation-drill.mjs | — |
| OPS-01 | 已实现 | src/observability.ts:16-39,61-72（requestId/correlationId 贯穿+受限键脱敏）；src/http.ts:2725-2727；platform-knowledge/src/access.ts:564（跨服务 correlation 头）；ops/alerts.ts:63+（三类告警）+alert-delivery.ts:46+（真实投递+投递记录，未配置如实 NO_CHANNEL） | 指标为进程内快照、告警通道由部署配置（需求自注部署侧） |
| OPS-03 | 已实现 | cutover/restore-drill.ts:79-95（恢复演练放行闸）；recovery/guarded-restore-pg.ts:161-226（恢复后代次+1+审计锚点重设基线）；scripts/pg-dump-backup.mjs | — |
| OPS-05 | 已实现 | ops/retention-policy.ts:11-57,60-66（五类成文保留天数+恢复路径）；scripts/retention-report.mjs（到期统计） | 抽样恢复为运维操作口径（代码明示不自动删除） |
| STG-05 | 已实现 | bootstrap.ts:687-735（drainAndPause：停调度→排空→超时交 UNKNOWN 处置）；cutover/rollback-window.ts:9,40-46（30 天回退窗口）；restore-drill.ts；src/http.ts:693 | tests/stg-05-cutover-drain.test.ts（测试） |
| STG-07 | 已实现 | backup-pg.ts:50-52,351-370（库外审计锚点进备份清单缺失拒绝）、:245-251（恢复前校验锚点）；platform-knowledge/src/pg/store/backup.ts:1-8；scripts/pg-dump-backup.mjs+test | — |
| ENT-02 | 已实现 | enterprise/region-topology.ts:11-47（五类本地边界+权威写者 (region,data_kind) 唯一拒双写+standby+版本 CAS 切换）；scripts/ent-02-06-failover-timing-drill.mjs（真杀进程真冻结真计时） | — |
| ENT-06 | 已实现 | enterprise/slo-targets.ts:10-45（SLI/SLO/错误预算/RPO/RTO，approvedBy 空只报观测值）；slo-drills.ts:1-44（演练强制证据引用）；ent-02-06 演练脚本 | 预案枚举三类与需求口径相近非逐字对应 |
| NFR-04 | 已实现 | recovery/guarded-restore-pg.ts:131-159,265-271（BACKUP_STALE_OVER_NEW_FACTS 拒绝+水位/租约守卫先于写入）；recovery_fence 代次+writer_lease | — |
| STG-03 | 已实现 | pg/pg-platform-store.ts:1-7,65-70（审计链咨询锁+链头 FOR UPDATE+冲突重试）；pg/schema-ladder.sql:780-784（两条部分唯一索引）；storage-contract contracts+adapters（双引擎合同）；platform-knowledge/src/pg/ | 同步签名走 worker 线程异步引擎（pg-sync-bridge.ts），属 ADR-0007 选定形态 |
| STG-04 | 已实现 | store.ts:2（"PostgreSQL is the only live store"）；fault-catalog.ts:179（SQLite 已退役）；backup-pg.ts:18-25（内容摘要逐行对账）+restore-drill 放行闸；无影子回放路径 | 按 ADR-0007 改判口径实现（一次性迁移+导后逐行对账+恢复演练） |
| STG-06 | 部分 | scripts/pg-schema/bench-zh-search.mjs:1-48,165（pg_trgm 实测对照）；zh-bigram.mjs（应用级 bigram）；zh-simple-fts.mjs:1-5（第三候选 simple FTS+召回对照） | pg_bigm/zhparser/PGroonga 因 Windows PG 不可安装仅探测上报未实测（:10-11 明记）；「编码与 locale 写入部署合同」仅见演练输出记录 |
| STG-08 | 已实现 | platform-knowledge/src/pg/store/core-crud.ts:61-86,134-138,163（租户命名空间下推+KNOWLEDGE_TENANT_CONFLICT+v19 主键前置 org_id）；pg/pg-knowledge-store.ts:483（v21 契约透传）；store/citations.ts:48、store/learning.ts:167（派生键含 org/region）；src/store.ts:115（NULL 归属进隔离命名空间） | tests/stg-08-tenant-derived-keys.test.ts（测试） |
| STG-09 | 已实现 | plugins/dm-listing/src/storage.ts:1-3,20-25（权威状态=outbox 工件，PG 派生命名空间仅可重建缓存，tasks.sqlite 退役）；task-state/task-state-ingest.ts:1-3（事件幂等落 task_state_events/latest） | — |
| STG-11 | 已实现 | recovery/run-resume.ts:1-74（跨进程续跑持久位点：RUNNING 且租约失效才续跑）；bootstrap.ts:767-780,895（启动续跑+审计）；service.ts:4302 | ADR-0007 评估报告属文档侧，代码按「现有状态机+续跑点」路线实现 |
| STG-12 | 已实现 | scripts/pg-adapter/rls-probe.mjs:1-9,131,218-259（逐表跨租户读写负测+未设上下文失败关闭+角色边界互访拒；直连/SET ROLE/函数调用三路径）；storage-contract/adapters/control-pg/rls-registry.ts:1-55（rls_ledger 双向对账）；pg/rls-policies.sql | — |

## 五、修复记录（2026-12-15 开发轮）

开发按三波推进：波1 独立文件域（PRJ-02/04、ENG-02、STG-06、RUN-05、ISO-02）→ 波2 控制面热点文件串行（AUT-05+OPS-04、REL-05、QCP-02+QCP-07、DLV-05）→ 波3（I18-02、WB-08）。**静态验证口径**：各包 `node node_modules/typescript/bin/tsc --noEmit` 退出码 0 + 仓库根 `node scripts/check-development-standard.mjs` PASSED（退出码 0）。**测试运行延后**：本地 PostgreSQL 5432 实例故障且无管理员权限，全部新增/受影响测试待 PG 恢复后统一在 PG 上跑；sqlite 测试通道已整体弃用，不再作为验证手段。

| ID | 修复落点 | 本轮验证 |
|---|---|---|
| ENG-02 | 现行架构单一入口 `docs/README.md`；历史架构文档文首机器可查代际标注（`<!-- doc-generation: … -->`）+ 专项文档代际注记；校验脚本 `scripts/verify-doc-generations.mjs` | 门禁可校验 |
| PRJ-02 | `registerProfileExtraction` 实现落位：platform-knowledge/src/profile/register.ts:89、PG store（pg-knowledge-store.ts:1132）、HTTP 端点（platform-knowledge/src/http.ts:716）；附注 6 的 3 个悬空测试导入随之消除 | tsc 0；PG 测试延后 |
| PRJ-04 | 换版触发重抽登记新修订、旧修订保留（与 PRJ-02 同一登记落库路径） | tsc 0；PG 测试延后 |
| I18-02 | 五类处理面驻留内核 `platform-knowledge/src/residency/region-residency.ts`（落位/跨区复制/过期副本/异地模型路由四类判定 + `regionResidencyEvidence` 多区域五面取证）+ residency barrel 与 package.json exports；控制面新增 `residency.read`/`residency.manage` 动作、驻留计划读写与取证方法（RESIDENCY_PLAN_PUT/RESIDENCY_EVIDENCE_QUERIED 审计）、`decideModelRouteResidency` 接入模型路由冻结点（部署区≠条目区且无获准副本 → `MODEL_ROUTE_RESIDENCY_DENIED`）、`ModelCatalogEntry/ModelConfigSnapshot.region` 冻结链、HTTP `/api/residency/*` 三路由、工作台 API client | 三包 tsc 0 + 门禁 PASSED；PG 测试延后 |
| ISO-02 | 容器隔离评估报告落档：`docs/ISO-02-CONTAINER-ISOLATION-EVALUATION-20261213.md`（试点三态取证复用 isolation_evidence 表） | 文档交付物存在 |
| RUN-05 | 专项用例 `packages/platform-control/tests/run-05-persistence-resume-retry.test.ts`（持久化/续跑/重试三要素） | 已创建；PG 测试延后 |
| AUT-05 | `decisionPolicyRulePut` 接入 `assertAutonomyPolicyAdmin`（具名管理员名单/角色口径，拒绝零写入）+ `DECISION_POLICY_RULE_PUT` 审计 | tsc 0；PG 测试延后 |
| REL-05 | release/download/input/answer 四类请求全部接服务层阻断（`APP_RELEASE_BANNED` + `RELEASE_EMERGENCY_BAN_BLOCKED` 审计）；safety 封禁自动取消在途 Run（分页枚举 + 逐个 cancelRun，失败记 `RELEASE_EMERGENCY_BAN_CANCEL_FAILED`）；`settleBannedRunStep` 接 `settleBannedStep` 内核（收口结论内存封存 + `RELEASE_BANNED_STEP_SETTLED` 审计；UNKNOWN 时封禁维持、派发入口继续阻断=禁止重派）；http.ts 与既有测试补 await 适配 | tsc 0 + 门禁 PASSED；PG 测试延后 |
| QCP-02 | `buildReviewerView` 挂复核 Run 创建（基准件绑定随 `WorkBaselineBinding` 进复核视图，生产者推理痕迹键剔除并记 removedKeys，视图冻结进创建 input 随派发持久化）；`buildProducerView` + 服务方法 `producerRunView`（发现回流只带 key/location/recommendation/escalationLevel/boundCandidateRevision，带 evidenceRefs 的发现剔除并记 removedFindingKeys，`RUN_PRODUCER_VIEW_READ` 审计）；GET `/api/runs/:id/producer-view` 路由 | 同上 |
| QCP-07 | `RunFinding.citations` 声明挂账 + `validateFindings` 形状校验（超限/形状不合法 → `RUN_FINDING_INVALID` 失败关闭）；`closeOutCitations` 接 `checkCitations`（知识绑定由 knowledge.records 映射，claim 声明一律拒=失败关闭并如实注释；输入侧按既有 TYPE_ONLY 口径记 inputUnresolved 审计不误杀；premiseRefs 过滤到可解析者）；`citationVerdict` 两轮判交付（轮次以 `RUN_CITATION_REJECTED` 审计台账计数，重启不丢；calibration-failed → Run 终态失败，交付只认 SUCCEEDED 即不交付） | 同上 |
| OPS-04 | 孤儿进程根因结论入缺陷台账（`recordDefect` 登记，审计动作落库） | tsc 0；PG 测试延后 |
| WB-08 | run 级执行环境事实 `runEnvironmentFactsOf`（project/execution-environment.ts：节点/位置/工作目录/资料引用/输出路径五项，纯派生不参与授权）；GET `/api/runs/:id` 合并 `environment` 字段；工作台 `RunDetail.environment` + 执行环境面板接线（旧记录无该块时回退 workspace 目录字段，缺项仍如实标「未知」） | 三包 tsc 0 + 门禁 PASSED |
| DLV-05 | 召回接线入控制面：服务懒装配 `createRecallWiring`（packagesByStates 端口补齐）、`recallImpactQuery`/`recallRequest`（`RECALL_IMPACT_QUERIED`/`RECALL_REQUESTED` 审计）、POST `/api/recalls/impact` 与 `/api/recalls/request` 路由、工作台 API client（recallImpact/requestRecall）；顺路挂 QCP-02 producer-view 路由 | 同上 |
| STG-06 | 编码与 locale 写入部署合同（bench-zh-search.mjs 合同结论行：server_encoding/datcollate/datctype 任一变化即新基线，须重跑三份实测并重新落证据）；pg_bigm/PGroonga/zhparser 候选仍受 Windows PG 环境限制未实测 | 部分修复：外部依赖阻塞未消除，已在 ENV-BLOCKERS 登记追踪 |

## 六、附注（口径说明）

1. **证据台账 machineStatus≠代码实现**：`evidence/wp-03/requirements-ledger.json` 当前 machineStatus 为 206 条 NOT_RUN，那是「本轮证据回执收集状态」（证据轮次未跑），与代码实现状态是两个维度。本报告只回答「代码是否实现」，不回答「证据回执是否收集」。
2. **需求快照滞后于代码**：FAL-02（可读交接）、FAL-12（运行中退避重派）、AUT-10（四类专门审计事件）、QCP-03（修订存在性校验）、ORC-05/ORC-06（超轮次降级审计/费用硬停）等条目的 acceptance 文本中自注「未实现」的要点，当前代码均已实现。以文档状态列判定会低估完成度。
3. **验收口径演进**：STG-01/STG-02 验收文本含 SQLite 时代口径（user_version=1、B0/B2 双引擎），当前代码已按 ADR-0007 整体切换为 PG 唯一现役存储，相应验收以 PG 等价面（schema_migrations、storage-contract PG 适配器+26 条参考回执全 PASS）满足，不视为缺失。
4. **ENG-01 为流程性条目**：代码侧证据是 verify-all 门禁接线与 git 提交记录；「门禁全绿」属运行结论，本次只读审计未复跑重门禁（verify-all.cjs 仅跑过轻量的 check-development-standard.mjs，退出码 0）。
5. **工作树未提交变更**：审计基线为当前工作树（HEAD `46713f0` + 513 文件未提交差异，+30042/−44942）。差异主体为构建产物（packages/*/lib）与「SQLite 实现面退役、store 收敛为 PG 门面」的源码改动（platform-control/platform-knowledge 的 store.ts 收敛为 PG 门面，src/store.ts 现为完整可用的 1245 行门面）。该批改动尚未本地提交。
6. **悬空测试导入（需修复）**：`registerProfileExtraction` 在 packages/platform-knowledge/src/profile/register.ts（全文 78 行，仅类型与合同注释）中不存在，但 3 个测试文件存在导入引用：tests/knw-wiring-cluster.test.ts:13、tests/knw-26-change-kinds.test.ts:13、tests/profile-confirm.test.mjs:31。这些测试一旦运行必失败；同时它也是 PRJ-02/PRJ-04 缺口的直接证据。
7. **本报告的方法边界**：判定依据是「实现代码存在且验收要点有对应逻辑」，未复跑测试与重门禁；测试类证据（*.test.*）仅作辅助标注。「已实现」不等于「端到端运行证据已收集」，后者由 plan-ledger 证据轮次负责。
