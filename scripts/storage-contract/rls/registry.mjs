/** 行级安全登记表（需求 STG-12）：control 与 knowledge 两个库、每张用户表各一条。
 *  rls=false 必须写 reason（能独立读懂的一两句）；rls=true 必须给 negativeTests
 *  （仓库根相对路径的负测文件清单，每个启用者都要有跨租户读写被拒的自动化用例）。
 *  2026-12-12 按 PG DDL 实测回填：ADR-0007 后 PG 是唯一存储，rls 字段表示「PG 建库脚本里
 *  是否 ENABLE ROW LEVEL SECURITY」，清单以 DDL 为准、不凭记忆——
 *    control 41 张：packages/platform-control/pg/rls-policies.sql:60-74 的 tenant_tables 数组；
 *    knowledge 30 张：packages/platform-knowledge/pg/rls-policies.sql:63-80 的 tenant_tables 数组
 *    （KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1 后追加 knowledge_chunk_embeddings）
 *    （原注释写「25 张」，KNW-03/PLT-01 后追加 work_baselines/work_baseline_bindings 两张）。
 *  负测出处：knowledge 逐表用例在 packages/platform-knowledge/tests/stg-12-rls-negative.test.ts
 *  （含直连、owner/超级用户防线、SECURITY DEFINER 函数调用三条绕过路径）；control 逐表由
 *  scripts/pg-adapter/rls-probe.mjs 按 app.rls_ledger 全表驱动验证跨租户读写被拒。
 *  对账规则见 registry-check.mjs。 */

const REASON_TENANT =
  '原 SQLite 引擎无行级安全（SQLite 已退役删除）；PostgreSQL 唯一存储后端随租户键启用 RLS 并补跨租户读写被拒的负测（STG-12）';
const REASON_GLOBAL =
  '全局登记数据，不按租户分行；访问受发布受众与授权策略约束；PostgreSQL 唯一存储后端按需评估补 RLS';
const REASON_AUDIT =
  '只追加的审计与证据；写入只经服务内部路径，读取受审计检索授权约束；PostgreSQL 唯一存储后端按租户列评估补 RLS';
const REASON_COORD =
  '内部协调队列与租约，只由服务主体读写、不面向租户查询；PostgreSQL 唯一存储后端随租户键评估补 RLS';
// task_state_* 的 owner 是插件侧会话标识（dm-listing 取 exec.agent.session.header.id，缺省 local-api），
// 不是控制面的 org_id；表本身无 org_id 列，按插件 owner 分区，隔离由插件命名空间与进程边界承担。
const REASON_PLUGIN_OWNER =
  '插件 task-outbox 摄取表，owner 是插件会话标识（session.header.id）而非 org_id；无 org_id 列不按租户分行，PostgreSQL 唯一存储后端补租户列后再评估 RLS';

/** 未启用行级安全的登记条目（rls=false 必须带 reason）。 */
const entry = (table, reason) => ({ table, rls: false, reason });

/** PG DDL 已启用行级安全的表：rls=true + 负测文件（仓库根相对路径），路径不存在即门禁失败。 */
const CONTROL_RLS_NEGATIVE_TEST = 'scripts/pg-adapter/rls-probe.mjs';
const KNOWLEDGE_RLS_NEGATIVE_TEST = 'packages/platform-knowledge/tests/stg-12-rls-negative.test.ts';
const rlsEntry = (table, negativeTest) => ({ table, rls: true, negativeTests: [negativeTest] });

export const RLS_REGISTRY = {
  control: [
    // ── 全局登记数据 ──
    entry('app_default_releases', REASON_GLOBAL),
    entry('app_releases', REASON_GLOBAL),
    entry('decision_policies', REASON_GLOBAL),
    entry('execution_domains', REASON_GLOBAL),
    entry('global_stop', REASON_GLOBAL),
    // 2026-12-12 补登记：原生会话治理主体撤权登记（ADR-0014 §5），subject_id 为主键、无 org_id 列
    entry('governed_session_subjects', REASON_GLOBAL),
    entry('model_catalog', REASON_GLOBAL),
    entry('model_health', REASON_GLOBAL),
    entry('model_preferences', REASON_GLOBAL),
    // 2026-12-11 补登记（GAP RLS-01）：控制面全局目录与部署级配置，无 org_id、不按租户分行
    entry('context_budgets', REASON_GLOBAL),
    entry('decision_policy', REASON_GLOBAL),
    entry('fault_catalog', REASON_GLOBAL),
    entry('scenario_catalog', REASON_GLOBAL),
    entry('formation_declaration', REASON_GLOBAL),
    entry('identity_blocker_state', REASON_GLOBAL),
    entry('isolation_evidence', REASON_GLOBAL),
    entry('release_default_pointer', REASON_GLOBAL),
    // 2026-12-11 补登记：发布撤回水位（FAL-10），release_id 为主键、无 org_id 列
    entry('release_withdrawals', REASON_GLOBAL),
    // 2026-12-12 补登记：用户当前项目偏好（PRJ-07），actor_id 为主键、无 org_id 列（与 model_preferences 同口径）
    entry('user_project_preferences', REASON_GLOBAL),
    entry('role_model_routing', REASON_GLOBAL),
    // 2026-12-11 补登记（GAP RLS-01）：企业治理与部署级配置，无 org_id、不按租户分行
    entry('asset_catalog', REASON_GLOBAL),
    // 2026-12-12 补登记（ENT-04）：资产影响动作随资产全局登记，无 org_id 列；PG 建库脚本尚未建出该表
    entry('asset_impact_actions', REASON_GLOBAL),
    entry('integration_connectors', REASON_GLOBAL),
    entry('quota_policy', REASON_GLOBAL),
    entry('quota_usage', REASON_GLOBAL),
    entry('region_topology', REASON_GLOBAL),
    entry('region_data_authority', REASON_GLOBAL),
    entry('region_replica_grant', REASON_GLOBAL),
    entry('release_compat_window', REASON_GLOBAL),
    entry('release_rollout_plan', REASON_GLOBAL),
    entry('retention_policies', REASON_GLOBAL),
    entry('rollback_window', REASON_GLOBAL),
    entry('slo_targets', REASON_GLOBAL),
    entry('tenant_directory', REASON_GLOBAL),
    // ── 审计与只追加证据 ──
    entry('audit_events', REASON_AUDIT),
    entry('autonomy_audit_events', REASON_AUDIT),
    entry('recovery_fence_events', REASON_AUDIT),
    // 2026-12-12 补登记（OPS-03）：恢复演练登记，按 environment 记、无 org_id 列；PG 建库脚本尚未建出该表
    entry('restore_drills', REASON_AUDIT),
    entry('decision_audit', REASON_AUDIT),
    entry('launch_exit_evidence', REASON_AUDIT),
    entry('model_approvals', REASON_AUDIT),
    entry('project_experience_ledgers', REASON_AUDIT),
    entry('release_approvals', REASON_AUDIT),
    entry('release_tier_receipts', REASON_AUDIT),
    entry('run_events', REASON_AUDIT),
    entry('run_read_receipts', REASON_AUDIT),
    // ── 内部协调与租约 ──
    entry('decision_packages', REASON_COORD),
    entry('dispatch_claims', REASON_COORD),
    entry('formation_handoffs', REASON_COORD),
    entry('formation_step_attempts', REASON_COORD),
    entry('formation_step_claims', REASON_COORD),
    entry('knowledge_capture_outbox', REASON_COORD),
    entry('knowledge_usage_outbox', REASON_COORD),
    entry('external_handoffs', REASON_COORD),
    entry('outbox_messages', REASON_COORD),
    entry('recovery_fence', REASON_COORD),
    // 2026-12-15 补登记：pg/rls-policies.sql tenant_tables 已对该表启用 RLS
    rlsEntry('run_command_outbox', CONTROL_RLS_NEGATIVE_TEST),
    // 2026-12-12 补登记：PLT-13 幂等 UNKNOWN 审计行（无 org_id），与 run_command_outbox 同口径
    entry('command_outbox_idempotency_unknowns', REASON_COORD),
    entry('spot_check_holds', REASON_COORD),
    // 2026-12-11 补登记（GAP RLS-01）：外部写入幂等台账，只由服务主体读写
    entry('integration_write_ledger', REASON_COORD),
    // 2026-12-11 补登记：v8 阶梯的 task-state 两张表，owner 非租户键
    entry('task_state_events', REASON_PLUGIN_OWNER),
    entry('task_state_latest', REASON_PLUGIN_OWNER),
    entry('spawn_permits', REASON_COORD),
    entry('writer_handoffs', REASON_COORD),
    entry('writer_lease', REASON_COORD),
    // ── 租户业务数据 ──
    // 2026-12-11 补登记：创建命令幂等记录（C-14），五段唯一键含 tenant+subject
    rlsEntry('idempotency_records', CONTROL_RLS_NEGATIVE_TEST),
    // 2026-12-10 补登记：这些表由 autonomy/delivery 等模块新增，原登记表滞后
    rlsEntry('autonomy_overrides', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('delivery_fact_records', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('delivery_facts', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('delivery_packages', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('delivery_reviews', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('evaluation_runs', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('evaluation_sets', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('finding_answers', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('formations', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('formation_steps', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('input_baselines', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('issue_ledgers', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('launch_attempts', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('learning_episodes', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('orchestration_plans', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('project_workspaces', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('projects', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('role_evaluation_runs', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('role_evaluation_sets', CONTROL_RLS_NEGATIVE_TEST),
    // 角色评测预登记台账（el-16）：表已带 tenant_id/project_id 归属列，但 pg/rls-policies.sql
    // tenant_tables 尚未启用 RLS；写入/读取仅经受控服务路径。待启用 RLS 后改登记 rls=true + 负测。
    entry('role_evaluation_preregistrations', '角色评测预登记台账（只增不改）：带 tenant_id/project_id 归属列但 PG DDL 尚未启用行级安全，访问仅经受控服务路径'),
    rlsEntry('run_artifacts', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('run_clinical_judgments', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('run_findings', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('run_inputs', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('run_interactions', CONTROL_RLS_NEGATIVE_TEST),
    // ORC-11 运行上下文摘要：按 run_id 归属租户，只由服务内部写入（pg/rls-policies.sql tenant_tables 已启用）
    rlsEntry('run_context_summaries', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('project_profile_center_bindings', CONTROL_RLS_NEGATIVE_TEST),
    // 批次2/3 新增的运行期证据表（懒建表）：均按 run/work 或角色归属，只由服务内部路径写入
    // （work_budget_extensions / work_cancellations / consult_conclusions 已进 pg/rls-policies.sql tenant_tables）
    rlsEntry('work_budget_extensions', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('work_cancellations', CONTROL_RLS_NEGATIVE_TEST),
    entry('autonomy_relaxations', REASON_AUDIT),
    rlsEntry('consult_conclusions', CONTROL_RLS_NEGATIVE_TEST),
    entry('relay_handoffs', REASON_AUDIT),
    entry('defect_patterns', REASON_AUDIT),
    // 2026-12-16 补登记：缺陷台账只追加审计证据，无 org_id 列（与 defect_patterns 同口径）
    entry('defect_ledger', REASON_AUDIT),
    entry('deadlock_arbitrations', REASON_AUDIT),
    entry('revision_verifications', REASON_AUDIT),
    rlsEntry('runs', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('spot_checks', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('submissions', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('usage_reports', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('work_comments', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('work_drafts', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('work_session_bindings', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('works', CONTROL_RLS_NEGATIVE_TEST),
    // 2026-12-11 补登记（GAP RLS-01）：v8 阶梯新增、原登记表滞后；按 project_id/run_id 归属租户
    rlsEntry('artifact_provenance', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('readiness_observations', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('ready_conditions', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('membership_channel_events', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('peer_review_runs', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('project_profile', CONTROL_RLS_NEGATIVE_TEST),
    // 2026-12-11 补登记（GAP RLS-01）：人工纠正按 run_id 归属租户；工作共享授予按 work_id 归属租户
    rlsEntry('run_corrections', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('work_shares', CONTROL_RLS_NEGATIVE_TEST),
    // 2026-12-14 补登记：知识绑定域三张表进控制面建库脚本（CTL-RLS-01）。权威绑定自带 org_id，
    // 基线两张按 work_id 归属租户（与 knowledge 段同两张表 KNW-03/PLT-01 同口径）
    rlsEntry('knowledge_bindings', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('work_baselines', CONTROL_RLS_NEGATIVE_TEST),
    rlsEntry('work_baseline_bindings', CONTROL_RLS_NEGATIVE_TEST),
    // 2026-12-16 补登记：撤回申请进控制面建库脚本（pg/rls-policies.sql tenant_tables 已启用 RLS）
    rlsEntry('recall_requests', CONTROL_RLS_NEGATIVE_TEST),
    // 2026-12-20 补登记（OPS-02）：审计链完整性检查点，全局单行、无 org_id，只由控制面 worker/服务主体读写
    // （pg/rls-policies.sql coord_tables 同步登记，未启用 RLS）
    entry('audit_integrity_checkpoint', REASON_COORD),
  ],

  knowledge: [
    // ── 全局登记数据 ──
    entry('knowledge_runtime_flags', REASON_GLOBAL),
    entry('knowledge_source_links', REASON_GLOBAL),
    // KNW-26 文控源↔知识记录映射：无 org_id 列，按 knowledge_id@revision 全局挂来源
    entry('knowledge_source_record_links', REASON_GLOBAL),
    entry('knowledge_sources', REASON_GLOBAL),
    // KNW-30 分诊决定：无 org_id 列，个案标识全局唯一，按个案全局登记
    entry('knowledge_triage_decisions', REASON_GLOBAL),
    entry('taxonomy_bindings', REASON_GLOBAL),
    entry('taxonomy_terms', REASON_GLOBAL),
    // 权威库握手元数据：key/value（schema_version/authority_id）库级元数据，无租户列，不按租户分行
    entry('authority_store_meta', '权威库握手元数据（schema_version/authority_id），无租户列，不按租户分行'),
    // ── 审计与只追加证据 ──
    entry('knowledge_audit_anchors', REASON_AUDIT),
    entry('knowledge_audit_meta', REASON_AUDIT),
    entry('knowledge_release_withdrawals', REASON_AUDIT),
    entry('knowledge_run_rule_usage', REASON_AUDIT),
    entry('knowledge_run_usage', REASON_AUDIT),
    entry('knowledge_runtime_flag_events', REASON_AUDIT),
    entry('knowledge_snapshots', REASON_AUDIT),
    entry('profile_audit', REASON_AUDIT),
    // 2026-12-11 补登记（GAP RLS-01）：知识使用事实只追加，按 run_id 归属租户
    entry('knowledge_usage_facts', REASON_AUDIT),
    // KNW-13 使用事实的运行范围维度：按 fact_id 随事实同笔写入，无自有 org_id，归属随事实
    entry('knowledge_usage_fact_scope', REASON_AUDIT),
    // KNW-11 业务负责人绑定：org_id 可空（未限定租户的全局登记），不做行级租户隔离
    entry('business_owner_bindings', '业务负责人绑定：org_id 可空，跨租户全局登记'),
    // KNW-28 撤回墓碑：只追加审计事实，org_id 随发布受众标识、读取按发布台账全局失效，不做行级租户隔离
    entry('knowledge_release_tombstones', '撤回墓碑：只追加审计事实，org_id 随发布受众标识，读取按发布台账全局失效（跨租户），不做行级租户隔离'),
    // ── 内部协调与租约 ──
    rlsEntry('knowledge_revalidation_requests', KNOWLEDGE_RLS_NEGATIVE_TEST),
    entry('knowledge_seed_imports', REASON_COORD),
    entry('knowledge_seed_states', REASON_COORD),
    entry('knowledge_validation_outcomes', REASON_COORD),
    rlsEntry('knowledge_validation_requests', KNOWLEDGE_RLS_NEGATIVE_TEST),
    entry('knowledge_validation_task_requests', REASON_COORD),
    rlsEntry('knowledge_validation_tasks', KNOWLEDGE_RLS_NEGATIVE_TEST),
    // 2026-12-11 补登记（GAP RLS-01）：学习预算按 scope_id 作用域，只由服务主体读写
    entry('learning_budget', REASON_COORD),
    // WP-A 服务面补齐：FAL-10 区域撤回水位（(org_id,region) upsert）与 KNW-23 检索调用账本（只追加），
    //   只由知识服务主体读写，不面向租户查询（pg/rls-policies.sql coord_tables 同步登记）
    entry('knowledge_region_watermarks', REASON_COORD),
    entry('knowledge_retrieval_calls', REASON_COORD),
    entry('knowledge_bindings', 'KNW-12 知识绑定权威登记：与控制面共表，RLS 由控制面策略启用（registry.control 同表 rls=true）'),
    // 回填批任务进度（KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1 v24）：task 唯一行的全局运维账，
    //   无租户维度，与 writer_lease / schema_migrations 同级（pg/rls-policies.sql ledger_tables 同口径登记）
    entry('knowledge_backfill_progress', '回填批任务进度（全局运维账）：task 唯一行，无 org_id 租户维度，与 writer_lease/schema_migrations 同级，按书面豁免不启用 RLS'),
    // ── 租户业务数据 ──
    rlsEntry('consumption_licenses', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('knowledge_asset_versions', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('knowledge_assets', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('knowledge_chunks', KNOWLEDGE_RLS_NEGATIVE_TEST),
    // KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1 v24：chunk 级 embedding 主存，自带 org_id/region
    //   租户列（租户前置主键），与 knowledge_chunks 同属租户业务数据（pg/rls-policies.sql tenant_tables 已启用）
    rlsEntry('knowledge_chunk_embeddings', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('knowledge_citations', KNOWLEDGE_RLS_NEGATIVE_TEST),
    // STG-08：派生对象表已补 org_id/region 并进主键；v21 起修订主键也含租户命名空间
    // (org_id,region,id,revision)，登记字段不变（表名 + rls + reason），按租户分行。
    rlsEntry('knowledge_events', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('knowledge_tags', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('knowledge_impact_index', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('knowledge_feedback', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('knowledge_projections', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('knowledge_receipt_permissions', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('knowledge_receipts', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('knowledge_release_pointers', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('knowledge_releases', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('knowledge_revisions', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('knowledge_validations', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('learning_cases', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('learning_case_decisions', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('learning_proposals', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('personal_drafts', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('personal_settings', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('project_profiles', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('revision_lifecycles', KNOWLEDGE_RLS_NEGATIVE_TEST),
    // 2026-12-12 补登记：KNW-03 / PLT-01 Work 基线与角色上下文登记按 work 归属租户（原为懒建表）
    rlsEntry('work_baselines', KNOWLEDGE_RLS_NEGATIVE_TEST),
    rlsEntry('work_baseline_bindings', KNOWLEDGE_RLS_NEGATIVE_TEST),
    // KG5 r1 AC3 补登记：修订挂起（hold）随修订归属租户，自带 org_id/region 租户键
    //   （pg/rls-policies.sql tenant_tables 已启用）
    rlsEntry('knowledge_revision_holds', KNOWLEDGE_RLS_NEGATIVE_TEST),
  ],
};
