-- EL-16 角色评测预登记租户/项目绑定增量迁移（expand-only，幂等可重放）
-- 背景（B7 CR01）：控制库首启只执行 store.ts 的 control-schema.sql + 注册迁移；control-schema.sql
-- 的 role_evaluation_preregistrations 无 tenant_id/project_id 列（schema-ladder 与训练 schema 不进
-- 首启），导致生产登记/评测链不可达。本迁移由 store.ts CONTROL_PG_MIGRATION_PATHS 注册，随新库
-- 模板携带、既有库按 controlMigrationsUpToDate 哨兵（两列 + 绑定索引）缺席重放补齐。
-- 约束：只新增可空列与索引，不删旧表/旧列、不回填历史行；历史行 tenant_id/project_id 保持 NULL，
-- 由评测层按「历史缺绑定不可放行」拒绝（不推断、不伪造租户）。不改 schema_migrations 锚点、不改
-- 权限/RLS 策略；runs/works.org_id 仍由 pg/rls-policies.sql 的租户列循环补列并设默认
-- app.current_tenant()（本迁移不复制、不改写租户隔离语义）。
-- 所有语句 IF NOT EXISTS，重复执行不报错。回滚：保持 expand-only 不回删；关 EVAL_PREREG_V1 停用新链。
ALTER TABLE role_evaluation_preregistrations ADD COLUMN IF NOT EXISTS tenant_id TEXT;
ALTER TABLE role_evaluation_preregistrations ADD COLUMN IF NOT EXISTS project_id TEXT;
CREATE INDEX IF NOT EXISTS role_evaluation_preregistrations_binding
  ON role_evaluation_preregistrations(tenant_id, project_id, set_id);
