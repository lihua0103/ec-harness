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
| 8 | ANN/vector | 首轮不引入新权威；将来如有确定需求，ANN 仅可丢弃可重建的召回投影，授权/版本/撤回仍在中心判定。2026-12-21 裁定（知识库升级 D1，见 [ADR-0015](adr/ADR-0015-HYBRID-RETRIEVAL-AND-AUTO-ACTIVATION.md)）：向量（embedding/ANN）仅作检索增强信号，绝不作为验证或授权依据；检索增强不改变验证/授权权威，原「待签」口径由此取代 | 检索 ADR（ADR-0015，2026-12-21） | K+I | G1（无签不加向量路径） | 已裁定（2026-12-21）：仅检索增强、不改变验证/授权权威；岗位签署仍待 |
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
| `AUTHORITY_STORE_PG_REQUIRED` | 知识权威存储必须配 PG 连接（未配时失败关闭，不落 SQLite） | 400 |
| `DIRECTORY_FETCH_FAILED` | 身份目录 HTTP 拉取失败（非 2xx 或网络异常） | 400 |
| `DIRECTORY_SNAPSHOT_INVALID` | 身份目录快照解析失败（结构不合法） | 400 |
| `IDENTITY_IDP_KEYS_UNREACHABLE` | 身份提供方密钥表不可达/不合法 | 400 |
| `IDENTITY_REVOCATION_UNREACHABLE` | 撤销清单不可达/不完整 | 400 |
| `INTEGRATION_CONNECTOR_NOT_FOUND` | SIEM 导出连接器未登记 | 404 |
| `INTEGRATION_SINK_INPUT_INVALID` | SIEM sink 输入字段不合法（connectorId/target/limit/after） | 400 |
| `INTEGRATION_SINK_UNSUPPORTED` | 目标 sink 类型不受支持 | 400 |
| `KNOWLEDGE_REVIEW_CASE_INVALID` | 复盘个案字段不合法 | 400 |
| `KNOWLEDGE_REVIEW_CONTEXT_INVALID` | 复盘上下文字段不合法（组织/区域/插件/项目） | 400 |
| `KNOWLEDGE_REVIEW_LAUNCH_INVALID` | 复盘启动参数不合法（launchId/patch/context） | 400 |
| `KNOWLEDGE_REVIEW_PATCH_INVALID` | 复盘 patch 非 canonical 或字段不合法 | 400 |
| `PG_COMMIT_OUTCOME_UNKNOWN` | PG 提交结果不明（需按幂等键核验） | 400 |
| `PG_TXN_LOST_AFTER_DISCONNECT` | PG 断连后事务已在服务端回滚 | 409 |
| `USAGE_RECONCILE_INVALID` | 用量对账 expectedSources 不合法 | 400 |
| `USAGE_REPORT_CONFLICT` | 用量上报幂等冲突（库侧） | 409 |
| `PARTICIPANTS_PAIRING_SEED_MISSING` | dm-participants 配对验收种子缺失（启动时失败关闭） | 400 |
| `VIZ_ACCEPTANCE_SEED_MISSING` | dm-viz 验收种子缺失（启动时失败关闭） | 400 |
| `VIZ_SUITE_OPTION_SHAPE_UNEXPECTED` | dm-viz 验收套件渲染选项形状不符（合成夹具失败） | 409 |
| `VIZ_SUITE_RENDERED_CHART_MISSING` | dm-viz 验收套件渲染图表缺失（合成夹具失败） | 400 |
| `WORKER_PATCH_COMPOSE_INVALID` | 派发前同 id patch 合并失败：patch 文件不可读或语法超出严格子集（失败关闭，不投递） | 400 |
| `AUTONOMY_POLICY_RULE_FORBIDDEN` | 自治规则与阈值的修改面只认具名管理员：主体不在部署名单且非 operator/admin 角色一律拒绝（AUT-05） | 403 |
| `DEFECT_LEDGER_INPUT_INVALID` | 缺陷台账登记字段不合法：编号形状、根因结论空白、复现引用含非字符串或状态越界（OPS-04） | 400 |
| `ALS_XML_INVALID` | SpreadsheetML 不合法：含 DOCTYPE/ENTITY、未过校验或缺 Workbook 根元素 | 400 |
| `ALS_SHEET_NAME_MISSING` | Worksheet 缺少 ss:Name 属性 | 400 |
| `ALS_CELL_INDEX_INVALID` | ALS 单元格 ss:Index 非法或回退（递减/重复），fail-closed | 400 |
| `ALS_COLUMN_MISSING` | ALS sheet 缺必需列（按列名取列，列名不符即拒，不按位置猜） | 400 |
| `ALS_SHEET_EMPTY` | ALS sheet 没有表头行 | 400 |
| `ALS_SHEET_MISSING` | SpreadsheetML 缺少必需 sheet（Forms/Fields/Folders/Matrix 网格） | 400 |
| `ALS_OUTPUT_TOO_LARGE` | 构建产物 base64 超出内联回传上限，改回摘要与定位码 | 413 |
| `DRAFT_META_INVALID` | 草案元数据不合法：date 非 yyyy-mm-dd 或 project/draftVersion 含白名单外字符 | 400 |
| `EDC_BUILD_DRAFT_LOGIC_DRIFTED` | 内核自检发现草案逻辑套件种子与实现漂移（fail-closed） | 409 |
| `EDC_BUILD_OPERATION_CANCELLED` | EDC 构建操作被取消（AbortError 经宿主管道转为工具失败） | 409 |
| `EDC_FAMILY_UNKNOWN` | 未知 EDC 族：不在九族注册表内，拒绝猜测族格式 | 400 |
| `INPUT_EMPTY` | base64 输入为空 | 400 |
| `INPUT_BASE64_INVALID` | base64 输入含非法字符或解码回读不一致（长度/填充非法） | 400 |
| `MATRIX_PARSE_FAILED` | CRF Matrix 打开失败或没有可见工作表 | 400 |
| `MATRIX_FORMOID_COLUMN_MISSING` | CRF Matrix 缺 FormOID 列 | 400 |
| `MATRIX_FORM_OID_MISSING` | Matrix 行既无 FormOID 也无表名（或缺 FormOID 无法按 OID 迁移） | 400 |
| `MATRIX_VISIT_COLUMNS_MISSING` | CRF Matrix 访视列必须从 Participant Identifier 到 Unscheduled Visit | 400 |
| `MATRIX_GRID_MISMATCH` | 矩阵只有声明没有网格（gridMissing），声明与网格须一一对应，禁止产出 | 409 |
| `VISIT_FOLDER_MAPPING_MISSING` | Matrix 访视标记没有 visitFolderMap 映射，无法落位 | 400 |
| `OID_EMPTY` | 新建 OID 为空 | 400 |
| `OID_TOO_LONG` | 新建 OID 超过 8 字符上限（fail-closed，不静默截断） | 400 |
| `RULINGS_JSON_INVALID` | 裁决参数不是合法 JSON | 400 |
| `RULINGS_INVALID` | 裁决形状不合法：必须是数组、条目必须是对象、ops 必须是数组 | 400 |
| `RULING_ROW_INVALID` | 裁决行号必须是正整数（或 Matrix C/X 行缺裁决） | 400 |
| `RULING_DUPLICATE_ROW` | 同一行号出现多条裁决（只应用第一条等于静默丢弃其余，fail-closed） | 400 |
| `RULING_OID_INVALID` | 裁决缺 OID | 400 |
| `RULING_KIND_INVALID` | 裁决 kind 不在封闭词汇表内 | 400 |
| `RULING_SRC_REQUIRED` | kind=C/X 的裁决必须携带 src（参考表 OID） | 400 |
| `RULING_SOURCE_MISSING` | 参考 ALS 中找不到裁决指向的表单 | 404 |
| `RULING_OP_INVALID` | 裁决出现未知操作类型 | 400 |
| `RULING_OP_PAYLOAD_INVALID` | 裁决操作载荷不合法：缺合法字段或形状不符（逐型校验） | 400 |
| `SET_CELLS_KEY_INVALID` | set_cells 键不在白名单（oid/variableOid 另过 OID 校验） | 400 |
| `RECONCILE_EMPTY` | 对账两侧都没有任何表单，无法对账 | 400 |
| `VALIDATION_INPUT_INVALID` | 知识验证套件输入不合法（如 logicMode 非 draft/full） | 400 |
| `KNOWLEDGE_OPERATOR_ACCEPTANCE_INPUT_INVALID` | 操作者验收证据输入不合法（缺 pluginId/knowledgeId/documents） | 400 |
| `KNOWLEDGE_PG_URL_REQUIRED` | 知识 PG 连接串环境变量全缺（KNOWLEDGE_PG_URL/EC_CLINICAL_PG_URL/DATABASE_URL），不回落带口令缺省串 | 400 |
| `KNOWLEDGE_PG_DB_MAP_INVALID_NAME` | KNOWLEDGE_PG_DB_MAP 映射出的库名不合法 | 400 |
| `KNOWLEDGE_PG_DB_MAP_INVALID_JSON` | PG 库映射串不是合法 JSON（KNOWLEDGE_PG_DB_MAP） | 400 |
| `KNOWLEDGE_PG_SCHEMA_MISSING` | 知识 PG 库缺必需表或 prev_hash 索引（结构不完整，失败关闭） | 409 |
| `KNOWLEDGE_PG_IDENTITY_INCOMPATIBLE` | 知识库 store_identity schema_version 缺失或超过兼容上限 | 409 |
| `KNOWLEDGE_PG_MAP_TARGET_MISSING` | 显式映射指向的知识库不在场，拒绝克隆空库顶替旧项目 | 404 |
| `KNOWLEDGE_PG_LEGACY_DATABASE_PRESENT` | 同路径旧 PID 派生库在场（旧版本已写过数据），要求显式映射，禁止误建空库 | 409 |
| `RELEASE_LOOKUP_INPUT_MIXED` | /releases/list 单读（releaseId）与列表参数混合即拒，不猜意图 | 400 |
| `RELEASE_LOOKUP_LIST_UNEXPECTED` | 单读发布请求收到列表形状应答，拒按单条采信 | 409 |
| `MODEL_ROUTE_RESIDENCY_DENIED` | 模型路由驻留裁决 deny（区域不符），拒绝选用该模型 | 403 |
| `RESIDENCY_PLAN_MISSING` | 驻留计划状态未写入即请求驻留取证，先拒绝 | 404 |
| `PG_RECONNECT_IN_TRANSACTION` | 事务内 reconnect 被拒：重建桥会丢弃服务端事务并把深度清零 | 409 |
| `RECALL_REQUEST_IMPACT_CONFLICT` | 同一召回键已登记不同的影响结论 | 409 |
| `RECALL_REQUEST_ACK_FENCED` | 召回请求 ACK 围栏不符（claim/epoch 失效），零写回交重试 | 409 |
| `RUN_COMMAND_EFFECT_FENCED` | 绑定写回效果 FENCED：claim/state/tenant/intent 不符，零写回 | 409 |
| `RUN_KNOWLEDGE_BINDING_SCOPE_MISMATCH` | bind 命令声明的 org 越出租户（归属校验，失败关闭） | 403 |
| `RUN_KNOWLEDGE_TENANT_CONTEXT_MISMATCH` | RLS 租户上下文已设置且与本次租户不同，拒绝绑定（防串租户） | 403 |
| `WORKER_LAUNCH_UNCERTAIN` | worker 启动结果不明（无法证实启动/未启动），保持 UNKNOWN 保守路径 | 409 |
| `CLINICAL_CORRECTION_INVALID` | 规则元数据或动作不合约。按插件词表修正，核对岗位、场景及必填维度。 | 内部校验，控制面转 400 |
| `CLINICAL_DELIVERY_FORBIDDEN` | 临床投递通道、固定身份、来源或委托不符。核验专用凭据及项目范围，不改走普通通道。 | 403 |
| `CLINICAL_DRILL_ISOLATED_PG_REQUIRED` | 临床演练环境未通过数据库隔离检查。使用受控隔离运行器或校验通过的本机合成库。 | 演练脚本 |
| `CLINICAL_PATTERN_DUPLICATE_MISMATCH` | 同一纠正或个案标识对应不同内容。核对来源并按原始事件去重。 | 400 |
| `CLINICAL_PATTERN_EVIDENCE_MISMATCH` | 复核人、来源或修订证据不一致。重查独立签批、来源摘要与生效修订。 | 400 |
| `CLINICAL_PATTERN_FORBIDDEN` | 没有可核验的归纳权限或授权来源。检查独立凭据、插件白名单及逐项授权。 | 403 |
| `CLINICAL_PATTERN_INPUT_INVALID` | 归纳请求结构、条目或数量不符。按单插件及 1 至 200 条项目个案引用重组。 | 400 |
| `CLINICAL_PATTERN_LINEAGE_INVALID` | 方案族未知或同一项目的来源冲突。核对血缘台账，不按相似名称归并。 | 400 |
| `CLINICAL_PATTERN_SCOPE_MISMATCH` | 个案授权引用、组织或区域超出归纳范围。核实台账并按授权范围分批。 | 403 |
| `CLINICAL_REVIEW_SCOPE_MISMATCH` | 复盘窗口混入其他组织、区域、插件或项目。按同一授权范围重新取数。 | 内部复盘 |
| `CONTROL_PG_ISOLATED_RUNNER_REQUIRED` | 控制面存储契约测试缺少专用隔离运行器。由正式隔离测试入口重新启动。 | 测试脚本 |
| `CORRECTION_BINDING_MISMATCH` | 事件投递前发现原任务的插件、项目或输入摘要与事件不符。暂停重投并核查原始绑定。 | 内部队列 |
| `CORRECTION_BINDING_REQUIRED` | 纠正缺少必需的知识、租户或项目绑定。补齐任务绑定后重新预览。 | 400 |
| `CORRECTION_INPUT_INVALID` | 纠正或预览的字段与约定不符。删除自报岗位等额外字段并核对两版规则。 | 400 |
| `CORRECTION_PROJECT_MISMATCH` | 知识绑定项目与业务项目不同。核对任务归属并重新绑定，不自动改写原项目。 | 400 |
| `CORRECTION_ROLE_MISMATCH` | 岗位镜头与队形不一致或投递前岗位变化。重新核实任务的实际处理岗位。 | 400 或内部队列 |
| `CORRECTION_ROLE_REQUIRED` | 无法确定唯一执行岗位。由受控任务明确岗位后再提交。 | 400 |
| `CORRECTION_ROWS_TOO_LARGE` | 预览任一侧超过 500 行。按完整规则组拆批，避免割裂同一位置的行。 | 413 |
| `CORRECTION_SCENARIO_MISMATCH` | 规则场景与来源任务已确定的场景不符。核对任务场景并更正标注。 | 400 |
| `CORRECTION_SCOPE_ACCESS_DENIED` | 纠正操作者或任务归属未经授权。核验身份、机构、区域及项目许可。 | 403 |
| `EVALUATION_EVIDENCE_REQUIRED` | 历史评测缺证、独立评分记录缺失、审批人与提交人相同或逐臂结果不能复算。核对独立评分台账后以当前锁定集重新评测。 | 200（判定不通过） |
| `EVALUATION_RESULT_CONFLICT` | 同一评测用例同一试验臂重复提交不同分数或结论。核查原始执行记录后重新评测。 | 200（判定不通过） |
| `EXPERIMENT_RESULT_CONFLICT` | 同一实验用例同一试验臂存在相反结果。移交复核，不按最后一次覆盖。 | 内部实验判定 |
| `EXPERIMENT_RESULT_INVALID` | 训练样本标识清单或实验结果格式无效。核对清单与试验臂结果后重新计算。 | 内部实验判定 |
| `ISOLATION_EXECUTION_FAILED` | 隔离验证异常中断。核查临时数据库和知识库构建后完整重跑，保留未完成项。 | 演练脚本 |
| `KNOWLEDGE_AUDIT_META_INVALID` | 知识审计版本键、序号水位或库标识异常。暂停写入，由管理员核验元表、事件链及独立锚点，禁止直接重置水位。 | 503（知识服务） |
| `KNOWLEDGE_FREE_TEXT_BLOCKED` | 生产投递中发现旧版自由文本。将事件留在死信队列，按授权复核并重新提交结构化记录，重放仍须校验。 | 内部队列 |
| `KNOWLEDGE_IMPORT_UNAVAILABLE` | EDC Build 种子导入失败且未提供可公开的知识错误码。核查知识服务与部署的安全检查器后重试。 | 插件工具结果 |
| `KNOWLEDGE_LEARNING_SYNC_REQUIRED` | 知识租户事务接收到异步回调或 Promise。将事务内操作改为同步并核对回滚。 | 400 |
| `KNOWLEDGE_REQUEST_INVALID` | 生产知识请求不能按 JSON 解析。核验编码和请求结构，不在错误中返回原文。 | 400 |
| `KNOWLEDGE_SERVICE_PRESENTATION_DENIED` | 服务声明、签名、用途或时效未通过受信校验。核验凭据、请求内容及有效期。 | 403 |
| `LEARNING_CASE_EVENT_CONFLICT` | 事件重放与已登记的来源、范围或内容不符。核查原始归属及幂等键，不覆盖原记录。 | 409 |
| `LEARNING_CASE_NOT_OPEN` | 个案非待分析状态或缺少有效提案。重新读取状态并核实提案。 | 400 |
| `LEARNING_CASE_STALE` | 个案状态或更新时间已变化。重新读取待审信息后再作决定。 | 409 |
| `LEARNING_PROJECT_FORBIDDEN` | 学习操作缺乏可信项目或插件许可。核验项目授权来源及任务用途。 | 403 |
| `ROLE_EVALUATION_SCOPE_ACCESS_DENIED` | 评测缺少可信机构或事务与存储上下文不一致。核实主体、机构和数据库绑定后重试。 | 403 |
| `ROLE_EVALUATION_SEEN_CASES_UNAVAILABLE` | 已见样本来源不可用或返回异常。恢复可信同步清单后重新检查留出污染。 | 503 |
| `STAGING_SNAPSHOT_UNAVAILABLE` | 演练只读快照缺失、记录结构异常或条数不符。核对表和指针后重读，禁止按空集通过。 | 演练脚本 |
| `STORAGE_WORKER_CONNECTION_REQUIRED` | 知识库存储测试子进程没有隔离库连接。核对父进程的连接传递并由隔离入口重启。 | 测试脚本 |
| `APPROVAL_HISTORY_UNAVAILABLE` | 正式审批历史未安装、安装标记或历史表缺失。停止审批及派发，让数据库管理员核对安装状态和备份，禁止回读旧表放行。 | 503 |
| `APP_APPROVAL_REVISION_STALE` | 发布审批创建重复或修订号冲突。重新读取当前审批与撤销状态后按现行修订提交。 | 409 |
| `MODEL_APPROVAL_REVISION_STALE` | 模型审批提交版本冲突。重新读取当前目录、批准和撤回状态再行审阅。 | 409 |
| `KNOWLEDGE_SCOPE_UNAVAILABLE` | 未配置受信机构或地区，或与本机知识库机构不符。核查部署范围及知识实例绑定。 | 控制面 400 或内部队列拒绝 |
| `KNOWLEDGE_SCOPE_ESCALATION` | 操作者或重放来源超出部署机构与地区。停止跨范围请求并复核授权。 | 控制面 409 或内部队列拒绝 |
| `DESIGN_JSON_INVALID` | 可视化设计 JSON 解析失败或根值不是图表数组。按设计清单重新导出。 | 插件拒绝 |
| `PAIRS_JSON_INVALID` | 验收配对 JSON 解析失败、根值非数组或成员结构无效。重新生成实际配对清单。 | 插件拒绝 |
| `DELIVERY_ACCEPTANCE_REQUIRED` | Participants 未通过同会话本次构建的完整配对和验收文件一致性核验。重新配对并复验后交付。 | 插件拒绝或验收失败 |
| `RBQM_APPLY_FAILED` | 图项应用或布局写入失败。核对已落图项和远端布局，写入结果不明时先检查再重试。 | 插件失败 |
| `RBQM_TARGET_DENIED` | 目标 API、上传地址或研究环境未绑定或不一致。核验受信部署配置后再发起访问。 | 插件拒绝 |
| `RUN_INPUT_MANIFEST_INVALID` | 运行输入工件的清单结构、类型标记或摘要不合约。拒绝本次请求，按受信工件类型列表重新生成清单，核对摘要后再提交。 | 400 |
| `SCENARIO_CLARIFICATION_REQUIRED` | 当前应用的输入工件同时命中多个场景。保持任务未派发，由受信调用方澄清并提供同应用的有效场景，禁止按登记顺序选取。 | 400 |
| `LINUX_DRILL_PG_IDENTITY_REQUIRED` | 临时数据库的目录、实例、进程、租约或来源证明不一致。停止当前演练，保留输出，核查进程退出后重新启动独立工程入口。 | 演练脚本 |
| `FIXED_ENTRY_REQUIRED` | Linux 场景工程套件的工作目录错误或收到额外参数。切回仓库根并使用固定启动器，禁止直传测试文件。 | 演练脚本 |
| `LINUX_DRILL_SCENARIOS_REQUIRED` | 当前隔离租约不属于场景演练。保留拒绝记录并用 scenarios 模式重新申请独立租约。 | 演练脚本 |
| `ALS_COLUMN_DUPLICATE` | ALS 列名重复。核对工作表列头和规范化名称。 | 插件拒绝 |
| `ALS_FIELD_DUPLICATE` | 同一表单内字段重复。按表单和字段标识消除歧义。 | 插件拒绝 |
| `ALS_FIELD_FORM_MISSING` | 字段缺少有效的表单归属。补齐父表再导入。 | 插件拒绝 |
| `ALS_FORM_DUPLICATE` | 表单标识重复。先确认唯一的表单定义。 | 插件拒绝 |
| `ARM_COMPARISON_INVALID_PROTOCOL` | 配对比较方案不完整或两臂证据冲突。重核冻结样本、运行及回执。 | 409 |
| `BACKUP_MANIFEST_CHANGED` | 备份清单在核验后发生变化。中止操作并重新验证备份。 | 400 |
| `CORRECTION_ARTIFACT_INVALID` | 更正所引工件的标识或摘要格式无效。核对提交内容。 | 400 |
| `CORRECTION_ARTIFACT_UNRESOLVED` | 无法唯一定位本次更正的原始工件。确认项目内登记及其摘要。 | 409 |
| `CORRECTION_SCENARIO_INVALID` | 更正与冻结场景无法对应。保留原始运行并回查场景归属。 | 400 |
| `DELIVERY_RELEASE_BUSY` | 交付关联发布正在变动。核查状态再提交。 | 409 |
| `DELIVERY_RELEASE_UNVERIFIED` | 交付所依赖的知识发布无有效核验证据。暂缓交付并核对撤回记录。 | 409 |
| `DIFF_T2_REQUIRED` | 差异未完成 T2 归因。等待独立分诊后再发起候选沉淀。 | 插件拒绝 |
| `FIELD_ATTRIBUTE_UNSUPPORTED` | 当前适配器不支持请求的字段属性。调整设计或先验证适配器。 | 插件拒绝 |
| `IMPORT_SUPERSEDED` | 本次导入已被新一轮替代。按最新导入结果重新确认。 | 插件拒绝 |
| `KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH` | 运行与知识绑定作用域不符。核验机构、区域和项目。 | 403 |
| `KNOWLEDGE_CITATION_AUTHORITY_REQUIRED` | 本次引用缺少权威知识服务。查明连接和授权状态。 | 400 |
| `KNOWLEDGE_CITATION_RECEIPT_MISMATCH` | 引用回执与原始知识版本不一致。重新取得受控回执。 | 400 |
| `KNOWLEDGE_CITATION_UNVERIFIED` | 引用尚未得到服务确认。暂停记为已采用。 | 400 |
| `KNOWLEDGE_CITATION_USAGE_MISMATCH` | 引用与使用事实无法一致核对。检查事务和重试记录。 | 400 |
| `KNOWLEDGE_CONSUME_LIVE_LIBRARY_DISABLED` | 消费时禁止直接查询实时库。使用本次运行的受控快照。 | 400 |
| `KNOWLEDGE_REVIEW_NOT_ALLOWED` | 当前身份或上下文无权复核候选。核对复核授权。 | 400 |
| `KNOWLEDGE_VALIDATION_INVALID` | 验证回执不满足绑定条件。核验摘要、范围及有效时间。 | 400 |
| `LEARNING_CASE_ACTOR_REQUIRED` | 学习个案缺少可归属的处理人。补齐受信身份。 | 400 |
| `LEARNING_CASE_EVIDENCE_UNVERIFIED` | 学习个案缺少有效来源证据。复核原始事件与工件。 | 400 |
| `LEARNING_CASE_VERSION_REQUIRED` | 学习个案变更缺少预期版本。读取当前版本后重新提交。 | 400 |
| `LEARNING_DECISION_NOT_RECORDED` | 分诊决定未成功登记。核对事务结果，避免重复处理。 | 400 |
| `MODEL_REVIEW_SAME_FAMILY` | 独立复核与写作模型同族。重新配置独立复核路由。 | 409 |
| `MODEL_WRITER_ROUTE_MISMATCH` | 写作模型与实际路由不符。按受控模型配置重核。 | 400 |
| `RECALL_TENANT_MISMATCH` | 召回租户与任务归属不符。核对调度范围并保持隔离。 | 400 |
| `RELEASE_CURSOR_INVALID` | 发布分页游标无效。读取新的受控分页结果。 | 400 |
| `RELEASE_CURSOR_STALLED` | 发布遍历未向前推进。停止并核查游标，禁止标记完成。 | 控制面 409，知识面 400 |
| `RELEASE_RECONCILIATION_SCOPE_INVALID` | 发布对账范围不完整。核验组织与区域后再执行。 | 400 |
| `TRACK_RECORD_SCOPE_INVALID` | 历史表现记录的范围不合法。重新核对角色与场景。 | 400 |
| `TRACK_RECORD_SCOPE_REQUIRED` | 历史表现查询缺少必要范围。补齐组织、项目与角色。 | 400 |
| `CONTROL_STORE_IDENTITY_MISMATCH` | 控制库标识或版本不符。核对部署所选数据库。 | 装配拒绝 |
| `CONTROL_STORE_MIGRATION_REQUIRED` | 控制库尚缺迁移。由管理员完成版本化迁移后重试。 | 装配拒绝 |
| `CONTROL_STORE_ORG_MISMATCH` | 控制库会话机构与部署机构冲突。隔离连接并检查配置。 | 装配拒绝 |
| `CONTROL_STORE_ORG_REQUIRED` | 控制库未配置固定机构。补全受控部署配置。 | 装配拒绝 |
| `CONTROL_STORE_RESTRICTED_WRITER_REQUIRED` | 控制库应用账号缺授权或具备管理权限。核对独立写账号。 | 装配拒绝 |
| `CONTROL_STORE_RLS_REQUIRED` | 租户表行级策略未满足要求。由管理员重新核对迁移。 | 装配拒绝 |
| `RUN_REVIEW_ACCESS_DENIED` | 当前身份或岗位无权完成独立业务复核。检查项目授权与有效期。 | 403 |
| `ALS_DIFF_INPUT_INVALID` | ALS 差异工具输入不合法：baseline 与 generated 须为工作簿字节，roundId/runId/outDir 必填且不得含路径分隔符、控制字符或 .. | 400 |
| `ALS_DIFF_WORKBOOK_UNREADABLE` | ALS 差异工作簿无法读取：底层读取异常兜底，失败关闭 | 400 |
| `CLINICAL_REVIEW_NOT_ALLOWED` | 临床复盘授权校验失败：操作者、机构、区域、插件或项目不在受控允许清单内 | 403 |
| `COMPARE_ARGUMENT_INVALID` | dm-dvp 对比工具必填参数缺失、非字符串或空白 | 400 |
| `COMPARE_FAILED` | dm-dvp 对比执行异常：compareRound 抛出非 DvpError 错误 | 500 |
| `COMPARE_FILE_NOT_FOUND` | 对比基线或生成文件不存在或不是真实文件 | 404 |
| `COMPARE_NOT_XLSX` | 对比输入文件扩展名不是 .xlsx | 400 |
| `COMPARE_OUTDIR_INVALID` | 对比输出目录 outDir 不是目录或创建失败 | 400 |
| `COMPARE_PATH_OUTSIDE_WORKSPACE` | 对比 generatedPath 或 outDir 解析后越出工作目录 | 403 |
| `DESIGN_INPUT_INVALID` | EDC 设计编译输入不合法：参数必须是对象且 design 必填为设计 JSON 对象 | 400 |
| `DIFF_ATTRIBUTION_INPUT_INVALID` | 差异归因输入不合法：必填字段缺失或含路径分隔符、class 不在枚举、attribution/groups 结构与选择器字段不符 | 400 |
| `DIFF_ATTRIBUTION_ITEM_DUP` | 差异归因条目 id 重复 | 409 |
| `DIFF_ATTRIBUTION_ITEM_UNKNOWN` | 差异归因指向模板中不存在的条目 id | 400 |
| `DIFF_ATTRIBUTION_T2_MISMATCH` | T2 归因条目与逐条差异明细无法一一对应或数量不一致 | 409 |
| `DIFF_ATTRIBUTION_TEMPLATE_INVALID` | 归因模板不合法：结构/字段/重复 id/side 无法确定，或 JSON 解析失败、roundId/runId 与参数不一致 | 400 |
| `DIFF_BASELINE_NOT_DELIVERED` | 差异集基线 sha256 不是平台模板注册表已登记的 edc-build 母本或摘要不一致（不得用自造文件充当基线） | 409 |
| `DIRECTORY_OUTSIDE_WORKSPACE` | 归因工作目录解析为绝对路径后越出进程工作目录 | 403 |
| `INPUT_FILE_NOT_FOUND` | EDC 输入文件路径不存在或无法解析真实路径 | 404 |
| `INPUT_NOT_A_FILE` | EDC 输入路径存在但不是真实普通文件 | 400 |
| `INPUT_PATH_OUTSIDE_WORKSPACE` | EDC 输入路径（词法或真实路径）越出工作目录 | 403 |
| `KNOWLEDGE_CAPTURE_UNAVAILABLE` | 知识通道未提供 captureSafeAbstract，无法沉淀候选 | 503 |
| `KNOWLEDGE_LEARNING_CASE_FRESH_INVALID` | 学习个案 fresh 参数不是布尔值 | 400 |
| `KNOWLEDGE_LEARNING_CASE_INPUT_INVALID` | worker 学习个案新开请求上下文或 sourceEvent/hypothesisKey 结构不合法 | 400 |
| `KNOWLEDGE_LEARNING_CASE_OPEN_INVALID` | learningCaseOpen 应答缺少合法 caseId（服务应答形状不符） | 500 |
| `KNOWLEDGE_LEARNING_CASE_PROJECT_REQUIRED` | 学习个案工具缺少非空 projectId | 400 |
| `KNOWLEDGE_LEARNING_CASE_STATUS_INVALID` | 学习个案 status 不在 PENDING/PROPOSED 封闭集 | 400 |
| `KNOWLEDGE_LEARNING_CASE_UNAVAILABLE` | 知识通道未提供 learningCaseOpen/learningCases，无法新开或查询学习个案 | 503 |
| `KNOWLEDGE_READ_FORBIDDEN` | 知识只读内容投影主体不是 operator/service（主体种类不足） | 403 |
| `KNOWLEDGE_READ_INPUT_INVALID` | /knowledge/read 请求体、knowledgeId 或 revision 不合法 | 400 |
| `KNOWLEDGE_RETRIEVAL_CALLS_FORBIDDEN` | 按 Run 读检索调用账的 runId 不是当前 worker 绑定 Run | 403 |
| `KNOWLEDGE_RETRIEVAL_CALLS_UNAVAILABLE` | 检索调用账读口缺失、查询异常或返回非数组（失败关闭） | 503 |
| `KNOWLEDGE_REVIEW_SOURCE_BINDING_MISMATCH` | 临床复核来源绑定摘要与已留痕指纹不符（个案来源被改），拒绝复用既有证据 | 409 |
| `LEARNING_CASE_OPEN_FAILED` | learningCaseOpen 未返回合法 caseId（新开学习个案应答失败） | 500 |
| `LEARNING_RUN_ID_INVALID` | 按运行读取学习个案的 runId 非字符串或空白 | 400 |
| `OUTPUT_DIR_INVALID` | EDC 输出目录 outDir 非非空字符串路径，或草稿名不能作为文件名 | 400 |
| `OUTPUT_OUTSIDE_WORKSPACE` | EDC 输出目录词法或真实路径越出工作目录 | 403 |
| `OUTPUT_WRITE_FAILED` | 草稿 XML 写入磁盘失败 | 500 |
| `RUN_KNOWLEDGE_RETRIEVAL_MISSING` | 生成类 Run 完成前未发现任何知识检索记录，检索门禁不满足即失败收口 | 409 |
| `RUN_KNOWLEDGE_RETRIEVAL_UNVERIFIED` | 知识检索记录查询失败，无法核验完成前检索门禁即失败收口 | 503 |
| `RUN_KNOWLEDGE_CAPTURE_MISSING` | 学习类供稿 Run 完成前未发现任何沉淀成功（PROPOSED）知识个案回执，沉淀门禁不满足即失败收口 | 409 |
| `RUN_KNOWLEDGE_CAPTURE_UNVERIFIED` | 学习个案回执查询失败，无法核验完成前沉淀门禁即失败收口 | 503 |
| `BENCHMARK_INPUT_INVALID` | EDC-BUILD 基准工作簿输入非法（空、类型不符或非对象），fail-closed | 400 |

## 4. 签署与生效

- 本册登记即生效的工程口径（§2/§3）随本票交付；§1 的 12 项裁决待签。
- 签署完成前：Phase 1 的 P0 安全修复（越权 OFF、绑定串用、退出屏障、模板授权、路由代际）按「失败关闭」方向实施——这些是收紧口子，不需要等待裁决；涉及新能力开启（A2/A3/A4/A5、多 Runtime、真实项目）的自动化一律 BLOCKED。