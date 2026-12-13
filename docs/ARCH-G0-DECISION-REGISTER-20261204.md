# 架构 G0 决策登记册（H00-01）

日期：2026-12-04 · 基线：`feat/enterprise-platform-20261125` @ c251a2b
依据：[全量开发计划](ENTERPRISE-HARNESS-FULL-DEV-PLAN-2026-12-04.md) Phase 0 / §11、[架构草案](AI-AUTONOMOUS-KNOWLEDGE-HARNESS-ARCHITECTURE-DRAFT-20261204.md) §10–§11
状态：**12 项均待签署**；签署前对应自动化不得开启（计划 §0 权威顺序）。本册只登记建议裁决、责任岗位与阻断期限，不代替 ADR 签署。

## 1. 十二项未决裁决

| # | 问题（草案 §10） | 建议裁决（计划 §11） | ADR 落点 | 签署责任（岗位） | 最晚闸 | 状态 |
|---|---|---|---|---|---|---|
| 1 | Run/Session 真源 | Control Run 持有业务派发、命令及状态；DSH Session 提供原生执行观察；外部 workflow/Runtime 仅适配 | 运行事实/状态归属 ADR | P+I | G0 | 待签 |
| 2 | 编排器选型 | 先用现有持久状态机、outbox/lease/CAS 加最小编排；证据显示吞吐/恢复不足再单独立项替换，保持同一真源 | 编排 ADR | P+Ops | G0（未签禁自动恢复） | 待签 |
| 3 | 多 Runtime | 允许列白名单的多实现不同 Run 并行；原生 DSH 作参考；LangGraph/OpenHands 只列备选，不据名称认定合格 | 统一适配 ADR＋每适配器 ADR | P+I+Q | 接口 G1 / H06 前 | 待签 |
| 4 | ExecutableClaim | 插件注册批准执行器与固定守护案例；候选提交声明式参数，新式判据必须独立批准、签版本 | 修订验证合同/验证器 ADR | K+B+Q | H03 前 | 待签 |
| 5 | 自动 VALIDATED 边界 | 仅稳定技术知识、全覆盖/独立回执/预算内可自动；项目专属、业务裁定、缺覆盖、不明结局交独立人工 | ADR-0005 修订及验证合同 | K+QA | H03 前 | 待签 |
| 6 | 自动 canary/生产默认 | 允许 A4 受众 canary；A5 由版本化组织策略显式批准范围可自动晋级，组织授权不可由 Agent 修改 | 发布策略/缩减保护 ADR | K+发布方+QA | H04 前 | 待签 |
| 7 | 四域与账本归属 | 四域分离；项目经验账本归 Control 项目域，知识只持摘要 Episode 与去项目化候选；QC 证据与方法发布不相互代替 | ADR-0004/0005 修订 | P+K+B | G1 | 待签 |
| 8 | ANN/vector | 首轮不引入新权威；将来如有确定需求，ANN 仅可丢弃可重建的召回投影，授权/版本/撤回仍在中心判定 | 检索 ADR | K+I | G1（无签不加向量路径） | 待签 |
| 9 | 插件智能体共享 | 共享公共协议、注册目录、服务和证据标准；按插件/区域隔离内容和工具，跨领域需显式发布原则 | 插件贡献及范围 ADR | K+领域维护者 | G1 | 待签 |
| 10 | 开源与升级/回滚 | P 登记 SBOM/锁定/制品 provenance，IT 安全验证、法务审许可、QA 审替换/恢复；每适配器禁未经核验的依赖或遥测；附单写迁移、两库回退与 schema 兼容决策 | 供应链 ADR＋迁移/退场 ADR | P+IT+法务+Ops | G0 定责任、H02/H06 前签变更 | 待签 |
| 11 | 预算和停止 | §9 签最大深度、重试、并发、费用等，设原子预留、硬停止、不可静默扩限；评测与环境变更重签 | 自主策略/预算 ADR | P+成本方+QA | H03 前 | 待签 |
| 12 | 真实项目正文 | 仅临时授权项目执行域读；通过区域、模型/连接器、日志、保留、QC 审批；无 Agent 长期记忆 | 临床数据边界 ADR/受控 QA 文件 | IT+B+QA | H07 前 | 待签 |

签署方式：由签署责任岗位在对应 ADR（或受控 ADR 修订）上签署；签署记录进入证据台账（计划 §8 封套），本册登记同步改「已签（日期/签署人/ADR 号）」。未签项对应能力保持 BLOCKED。

## 2. 本票已完成的口径修正（H00-01 工程部分）

| 项 | 修正 |
|---|---|
| 草案编号 | 草案 §4.4 重复（「同等场景复用」与「Learner 自主权限」同号）→ 后者改为 §4.6（2026-12-04）。 |
| 缺陷报告错引 | K-01 引用改为函数定位（`captureKnowledge`/`captureFromProjection`）；K-03 由误引 `store.ts:1090`（supersedeActive）改为知识 `service.ts` 检索默认 `states ?? ['ACTIVE']`；K-05 错因由「缺 claims」改为「claims 为自由文本 validationStrategy，非结构化可执行断言」（`captureSafeAbstract` 已写 claims）。 |
| 候选可见边界 | CANDIDATE 只进复盘/验证/审核面（草案 §6.1 `review`）与零命中诊断面（仅存在性计数，不回正文）；业务 `run-pinned` 检索只读 ACTIVE。缺陷报告 K-03 期望已按此改写。 |
| KT 状态统一 | 以 KT 手册 §5 分段状态表为准（2026-12-03 更新）：G1 合成段过待复核、G2/G3 过（合成）、G4 过（合成演练，截图 NOT_RUN）、G0/G5 未过。手册 §10「全部工单未实施」为编写时点声明，不再作为现行状态引用。 |
| 错误码统一 | 本计划新增失败码统一登记于下节；HTTP 映射按 G1 冻结：未认证 401、已认证无能力 403、输入不合规 400/413、CAS/同键异载荷 409。 |

## 3. 失败码统一登记（计划 §3 表 + Phase 1–4 新增）

| 失败码 | 语义 | HTTP |
|---|---|---|
| `RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE` | 中心绑定服务不可达（失败关闭，不回落） | 503 |
| `KNOWLEDGE_RUN_BINDING_UNAVAILABLE` | Run 绑定缺失/损坏（执行端失败关闭） | 404/400 |
| `TRAINING_ARM_AUTH_REQUIRED` | 无受权实验策略+已批准 arm 却请求 OFF 臂 | 403 |
| `STALE_LEASE` | 租约/epoch 过期写入 | 409 |
| `STALE_INTERACTION` | 交互请求过期复活 | 409 |
| `ANSWER_SUBMISSION_UNKNOWN` | 回答投递结果不明 | 409 |
| `FINALIZATION_CONFLICT` | 结算截止冲突 | 409 |
| `ALREADY_TERMINAL` | 终态 Run 再转移 | 409 |
| `EXIT_SCOPE_INSUFFICIENT` | 退出证明 scope 不足（required 下仅 runtime-process） | 409 |
| `COMPLETION_PROOF_MISSING` | 完成证明缺失 → UNKNOWN | 409 |
| `COMPLETION_FACTS_INCOMPLETE` | 结算屏障事实不齐 → UNKNOWN | 409 |
| `RECOVERY_NOT_PROVEN` | 恢复未证明（冻结执行） | 409 |
| `LEDGER_SCOPE_DENIED` / `LEDGER_REVISION_CONFLICT` | 项目账本越权 / 修订冲突 | 403 / 409 |
| `LEARNING_DISABLED` | 学习停用（NO_OUTPUT 终态） | 200（终态体） |
| `LEASE_NOT_AVAILABLE` | 租约不可得 | 409 |
| `BUDGET_EXHAUSTED` | 预算耗尽 | 429 |
| `KNOWLEDGE_SAFETY_UNAVAILABLE` / `KNOWLEDGE_SAFETY_REJECTED` | 卫生闸不可用 / 拒绝 | 503 / 422 |
| `CANDIDATE_REVISION_CONFLICT` | 候选修订竞争 | 409 |
| `VALIDATION_SCOPE_INSUFFICIENT` / `VALIDATOR_UNAVAILABLE` | 验证范围不足 / 执行域不可用 | 422 / 503 |
| `RECEIPT_CONFLICT` / `STALE_RECEIPT` | 回执冲突 / 陈旧回执 | 409 / 410 |
| `REVALIDATION_REQUIRED` | 待重验（旧回执不作新证据） | 409 |
| `RELEASE_POLICY_DENIED` / `RELEASE_SHRINK_BLOCKED` / `POINTER_CONFLICT` | 发布策略拒绝 / 缩减阻断 / 指针 CAS 冲突 | 403 / 409 / 409 |
| `KNOWLEDGE_RELEASE_UNAVAILABLE` | 发布不可用（撤回后无健康旧版） | 503 |
| `TEMPLATE_FORBIDDEN` | 模板注册/固定无操作者角色或越项目（新增，H01-02） | 403 |
| `TEMPLATE_ASSET_TOO_LARGE` | 模板资产超冻结上限（新增统一，H01-02） | 413 |
| `GOVERNED_SUBJECT_INVALID` | 治理主体登记字段不合法或状态域越界（会话治理，ADR-0014 §5） | 400 |
| `GOVERNED_SUBJECT_NOT_FOUND` | 治理主体未登记（撤权/恢复指向不存在的登记） | 404 |
| `GOVERNED_SUBJECT_REVISION_STALE` | 治理主体修订 CAS 冲突（并发撤权/恢复） | 409 |
| `SESSION_SUBJECT_REVOKED` | 治理主体已撤权：创建、派发、提交一律拒绝（ADR-0014 §5） | 403 |
| `MODEL_ROUTE_INVALID` | 角色级模型路由缺角色/模型/模型族字段（MDL-02） | 400 |
| `ROLE_CARD_UNVERIFIED` | 未核验角色卡发起生产队形（ROL-08，部署注入核验读口后生效） | 403 |
| `ORCHESTRATION_PLAN_REPAIR_REQUIRED` | 计划未过派发前校验，须按问题清单重出（ORC-12，前两次为可修复拒绝） | 422 |
| `FORMATION_PLAN_ATTEMPT_INVALID` | 计划重出次数越界（ORC-12，只接受 0–2 的整数） | 400 |
| `PLAN_DEPTH_INVALID` | 计划依赖链指向未知步骤或成环，深度不可计算（ORC-06） | 422 |
| `ORCHESTRATION_PLAN_DEPTH_EXCEEDED` | 依赖链深度超过场景声明的最大深度（ORC-06） | 422 |
| `BUDGET_EXTENSION_INVALID` | 预算扩限维度为空、原因为空或新值未上调（ORC-06，只允许上调） | 400 |
| `CONTEXT_SUMMARY_INCOMPLETE` | 压缩摘要缺强制内容（禁用条件/反例/许可/缺证动作/续读定位，ORC-11） | 422 |
| `CONTEXT_SEGMENT_SOURCE_MISSING` | 装入片段无法固定来源（缺文档标识/修订/摘要，ORC-11，KNW-23） | 409 |
| `AUTONOMY_RELAX_INVALID` | 放宽申请的角色/场景/动作/上限/阈值字段不合法（AUT-05） | 400 |
| `CONSULT_CONCLUSION_INVALID` | 会诊结论缺总述、议题、异议清单或证据引用（SCN-09） | 422 |
| `CONSULT_CONCLUSION_NOT_CONSULT` | 非会诊队形的 Run 登记会诊结论（SCN-09） | 409 |
| `WORK_CANCELLED` | Work 级持久取消后仍派发新活（ORC-02） | 409 |
| `WORK_CANCEL_INVALID` | 取消登记字段不合法（ORC-02） | 400 |
| `RELAY_NOT_REGISTERED` | 跨应用接力未在部署登记表按场景开放（SCN-05） | 403 |
| `RELAY_HANDOFF_INVALID` | 接力交接留痕字段不合法（SCN-05） | 400 |
| `DEFECT_PATTERN_INVALID` | 缺陷模式候选字段不合法（ORC-07） | 400 |
| `DEFECT_PATTERN_NOT_FOUND` | 缺陷模式候选未登记（ORC-07） | 404 |
| `DEFECT_PATTERN_ALREADY_DECIDED` | 缺陷模式已决，不再重复验证/驳回（ORC-07） | 409 |
| `DEFECT_PATTERN_NOT_RECURRING` | 同类缺陷发生次数未达阈值，不得验证为模式（ORC-07） | 422 |
| `ARBITRATION_NO_PENDING` | 没有待裁的死锁发现（ORC-05） | 409 |
| `ARBITRATION_SCOPE_VIOLATION` | 仲裁越过范围：多裁、裁不在待裁清单或方向非法（ORC-05） | 422 |
| `ARBITRATION_EVIDENCE_REQUIRED` | 仲裁未附证据引用（ORC-05） | 422 |
| `REVISION_CHANGE_NOTE_REQUIRED` | 候选修订缺修改说明（ORC-05） | 400 |
| `REVISION_FINDINGS_REQUIRED` | 候选修订未绑定任何发现（ORC-05） | 400 |
| `REVISION_RANGE_INVALID` | 修订行区间越界或起止颠倒（ORC-05） | 400 |
| `REVISION_SCOPE_VIOLATION` | 修订动了发现位置以外的内容（ORC-05） | 422 |
| `REVISION_UNCHANGED_FINDING` | 发现指向的行区间实际未改（ORC-05） | 422 |
| `REVISION_RECEIPT_MISMATCH` | 复核回执未通过或未绑定新修订的引用与摘要（ORC-05） | 409 |
| `REVIEW_RECORD_INVALID` | 仲裁/修订留痕字段不合法（ORC-05） | 400 |
| `PROJECT_PROFILE_VERSION_NOT_FOUND` | 按中心绑定方案版本时该版本未登记（PRJ-08） | 404 |
| `RETRIEVAL_CALL_INVALID` | 检索调用账字段不合法：标识/摘要空白或修订非正整数（KNW-23） | 400 |
| `KNOWLEDGE_REGION_WATERMARK_UNTRUSTED` | 区域撤回台账存在但可信撤回水位缺失/落后，有关读取已关闭（FAL-10） | 409 |
| `ROLE_BINDING_CROSS_ROLE_DENIED` | 读他岗基线绑定：请求岗位不是该 Run 冻结的岗位（PLT-11） | 403 |
| `PROJECTION_MISMATCH` | 派发前复核 Work 基线投影不符：基线缺失、摘要不符或内容不符（PLT-01，失败关闭） | 409 |
| `RETENTION_UPDATE_INVALID` | 保留策略调整字段不合法：期限非正整数、恢复路径空白或监管依据非字符串（OPS-05） | 400 |
| `RESTORE_DRILL_INVALID` | 演练登记字段不合法：标识形状、时间不可解析、步数非正或通过数越界、证据引用空白（OPS-03） | 400 |
| `CUTOVER_RESTORE_DRILL_REQUIRED` | 写切换前没有「演练通过」登记，或最近一条演练未步数全通过（OPS-03，失败关闭） | 409 |
| `ALERT_CHANNEL_INVALID` | 告警 webhook 地址不是 http(s) 形状，按配置错误拒绝投递（OPS-01） | 400 |
| `ASSET_IMPACT_INVALID` | 资产影响清单不是 JSON 数组、元素不是 `kind:id` 或 kind 不在封闭词汇表内（ENT-04） | 400 |
| `EXPERIMENT_LANE_INVALID` | 训练实验的收益归属不在 KNOWLEDGE/MODEL/COLLABORATION 三类内（TRN-01） | 400 |
| `EXPERIMENT_MODEL_SWITCHED` | 同一实验内更换模型底座：模型收益必须另开实验（TRN-01） | 409 |
| `EXPERIMENT_KNOWLEDGE_LOCK_MISSING` | 知识收益实验缺「同底座、仅知识版本变化」的锁定版本（TRN-01） | 400 |
| `EXPERIMENT_KNOWLEDGE_LOCK_BASE_MISMATCH` | 知识收益实验锁定的底座版本与本实验底座不一致（TRN-01） | 400 |
| `EXPERIMENT_LOCK_VERSION_MISMATCH` | 按锁定版本复算时请求版本与登记版本不一致（TRN-01） | 409 |
| `EXPERIMENT_LOCK_NOT_APPLICABLE` | 对抗非 KNOWLEDGE 实验做锁版本复算（TRN-01） | 400 |
| `EXPERIMENT_HOLDOUT_EMPTY` | 留出集为空或未给出可配对样本（TRN-01） | 400 |
| `EXPERIMENT_HOLDOUT_NOT_MARKED` | 留出集样本未标 HELDOUT 可见性（TRN-01） | 400 |
| `EXPERIMENT_HOLDOUT_UNPAIRED` | 留出集样本缺配对键（pairWith）（TRN-01） | 400 |
| `EXPERIMENT_MASTER_REF_MISSING` | 隔离评分母本缺引用或摘要（只记引用不记正文）（TRN-01） | 400 |
| `TRAINING_HELDOUT_LEAKED` | 训练/开发引用样本与留出集有交集：泛化验收被污染，拒绝立项（TRN-01） | 409 |
| `TRAINING_ROUND_ATTESTATION_INCOMPLETE` | 轮次交证缺项（两臂输入摘要/执行环境/母本隔离/评分分母/结论）（TRN-03） | 409 |
| `ROUND_ATTESTATION_INCOMPLETE` | 轮次交证缺项的内核码（与 TRAINING_ 前缀同义，供内核直出）（TRN-03） | 409 |
| `ARM_COMPARISON_LOCK_MISSING` | 臂比较缺数据/应用/预算/模型策略/知识版本锁定字段（TRN-05） | 400 |
| `WORKLOAD_QUEUE_INPUT_INVALID` | 工作量队列输入非法：类别容量/饿死阈值/窗口或条目字段不合法（ENT-03） | 400 |
| `EDC_ADAPTER_FAMILY_MISMATCH` | 族适配器收到声明为其他族的记录（TRN-04） | 422 |
| `EDC_ADAPTER_FIELD_INVALID` | 族记录字段类型不符（适用族/旧值须为字符串或字符串数组）（TRN-04） | 400 |
| `EDC_ADAPTER_FAMILY_VALUE_UNKNOWN` | 族声明值不在本族别名与九族注册表内，拒写不猜（TRN-04） | 422 |
| `EDC_ADAPTER_NOT_IMPLEMENTED` | 请求的 EDC 族尚无具体适配器（TRN-04） | 501 |

## 4. 签署与生效

- 本册登记即生效的工程口径（§2/§3）随本票交付；§1 的 12 项裁决待签。
- 签署完成前：Phase 1 的 P0 安全修复（越权 OFF、绑定串用、退出屏障、模板授权、路由代际）按「失败关闭」方向实施——这些是收紧口子，不需要等待裁决；涉及新能力开启（A2/A3/A4/A5、多 Runtime、真实项目）的自动化一律 BLOCKED。