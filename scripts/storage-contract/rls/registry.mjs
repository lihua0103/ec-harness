/** 行级安全登记表（需求 STG-12）：control 与 knowledge 两个库、每张用户表各一条。
 *  rls=false 必须写 reason（能独立读懂的一两句）；rls=true 必须给 negativeTests
 *  （仓库根相对路径的负测文件清单，每个启用者都要有跨租户读写被拒的自动化用例）。
 *  现有引擎是 SQLite、无行级安全，故全部登记为 rls=false；对账规则见 registry-check.mjs。 */

const REASON_TENANT =
  'SQLite 引擎无行级安全；现为单租户单库文件部署，隔离由库文件与进程边界承担；迁 PostgreSQL 时随租户键启用 RLS 并补跨租户读写被拒的负测（STG-12）';
const REASON_GLOBAL =
  '全局登记数据，不按租户分行；访问受发布受众与授权策略约束；迁 PostgreSQL 时按需补 RLS';
const REASON_AUDIT =
  '只追加的审计与证据；写入只经服务内部路径，读取受审计检索授权约束；迁 PostgreSQL 时按租户列补 RLS';
const REASON_COORD =
  '内部协调队列与租约，只由服务主体读写、不面向租户查询；迁 PostgreSQL 时随租户键补 RLS';

/** 未启用行级安全的登记条目（rls=false 必须带 reason）。 */
const entry = (table, reason) => ({ table, rls: false, reason });

export const RLS_REGISTRY = {
  control: [
    // ── 全局登记数据 ──
    entry('app_default_releases', REASON_GLOBAL),
    entry('app_releases', REASON_GLOBAL),
    entry('decision_policies', REASON_GLOBAL),
    entry('execution_domains', REASON_GLOBAL),
    entry('global_stop', REASON_GLOBAL),
    entry('model_catalog', REASON_GLOBAL),
    entry('model_health', REASON_GLOBAL),
    entry('model_preferences', REASON_GLOBAL),
    // ── 审计与只追加证据 ──
    entry('audit_events', REASON_AUDIT),
    entry('autonomy_audit_events', REASON_AUDIT),
    entry('recovery_fence_events', REASON_AUDIT),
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
    entry('run_command_outbox', REASON_COORD),
    entry('spot_check_holds', REASON_COORD),
    entry('spawn_permits', REASON_COORD),
    entry('writer_handoffs', REASON_COORD),
    entry('writer_lease', REASON_COORD),
    // ── 租户业务数据 ──
    // 2026-12-11 补登记：创建命令幂等记录（C-14），五段唯一键含 tenant+subject
    entry('idempotency_records', REASON_TENANT),
    // 2026-12-10 补登记：这些表由 autonomy/delivery 等模块新增，原登记表滞后
    entry('autonomy_overrides', REASON_TENANT),
    entry('delivery_fact_records', REASON_TENANT),
    entry('delivery_facts', REASON_TENANT),
    entry('delivery_packages', REASON_TENANT),
    entry('delivery_reviews', REASON_TENANT),
    entry('evaluation_runs', REASON_TENANT),
    entry('evaluation_sets', REASON_TENANT),
    entry('finding_answers', REASON_TENANT),
    entry('formations', REASON_TENANT),
    entry('formation_steps', REASON_TENANT),
    entry('input_baselines', REASON_TENANT),
    entry('issue_ledgers', REASON_TENANT),
    entry('launch_attempts', REASON_TENANT),
    entry('learning_episodes', REASON_TENANT),
    entry('orchestration_plans', REASON_TENANT),
    entry('project_workspaces', REASON_TENANT),
    entry('projects', REASON_TENANT),
    entry('role_evaluation_runs', REASON_TENANT),
    entry('role_evaluation_sets', REASON_TENANT),
    entry('run_artifacts', REASON_TENANT),
    entry('run_clinical_judgments', REASON_TENANT),
    entry('run_findings', REASON_TENANT),
    entry('run_inputs', REASON_TENANT),
    entry('run_interactions', REASON_TENANT),
    entry('runs', REASON_TENANT),
    entry('spot_checks', REASON_TENANT),
    entry('submissions', REASON_TENANT),
    entry('usage_reports', REASON_TENANT),
    entry('work_comments', REASON_TENANT),
    entry('work_drafts', REASON_TENANT),
    entry('work_session_bindings', REASON_TENANT),
    entry('works', REASON_TENANT),
  ],

  knowledge: [
    // ── 全局登记数据 ──
    entry('knowledge_runtime_flags', REASON_GLOBAL),
    entry('knowledge_source_links', REASON_GLOBAL),
    entry('knowledge_sources', REASON_GLOBAL),
    entry('knowledge_tags', REASON_GLOBAL),
    entry('taxonomy_bindings', REASON_GLOBAL),
    entry('taxonomy_terms', REASON_GLOBAL),
    // ── 审计与只追加证据 ──
    entry('knowledge_audit_anchors', REASON_AUDIT),
    entry('knowledge_audit_meta', REASON_AUDIT),
    entry('knowledge_events', REASON_AUDIT),
    entry('knowledge_release_withdrawals', REASON_AUDIT),
    entry('knowledge_run_rule_usage', REASON_AUDIT),
    entry('knowledge_run_usage', REASON_AUDIT),
    entry('knowledge_runtime_flag_events', REASON_AUDIT),
    entry('knowledge_snapshots', REASON_AUDIT),
    entry('profile_audit', REASON_AUDIT),
    // ── 内部协调与租约 ──
    entry('knowledge_revalidation_requests', REASON_COORD),
    entry('knowledge_seed_imports', REASON_COORD),
    entry('knowledge_seed_states', REASON_COORD),
    entry('knowledge_validation_outcomes', REASON_COORD),
    entry('knowledge_validation_requests', REASON_COORD),
    entry('knowledge_validation_task_requests', REASON_COORD),
    entry('knowledge_validation_tasks', REASON_COORD),
    // ── 租户业务数据 ──
    entry('consumption_licenses', REASON_TENANT),
    entry('knowledge_asset_versions', REASON_TENANT),
    entry('knowledge_assets', REASON_TENANT),
    entry('knowledge_chunks', REASON_TENANT),
    entry('knowledge_citations', REASON_TENANT),
    entry('knowledge_feedback', REASON_TENANT),
    entry('knowledge_projections', REASON_TENANT),
    entry('knowledge_receipt_permissions', REASON_TENANT),
    entry('knowledge_receipts', REASON_TENANT),
    entry('knowledge_release_pointers', REASON_TENANT),
    entry('knowledge_releases', REASON_TENANT),
    entry('knowledge_revisions', REASON_TENANT),
    entry('knowledge_validations', REASON_TENANT),
    entry('learning_cases', REASON_TENANT),
    entry('learning_proposals', REASON_TENANT),
    entry('personal_drafts', REASON_TENANT),
    entry('personal_settings', REASON_TENANT),
    entry('project_profiles', REASON_TENANT),
    entry('revision_lifecycles', REASON_TENANT),
  ],
};
