-- EL-16 执行事实追加账本增量迁移（W5A2，expand-only，幂等可重放）
-- 独立于 role_evaluation_sets / role_evaluation_runs 的只追加事实表：真实执行生命周期各阶段
-- （FREEZE/BIND/TERMINAL/SCORE/SAFETY）各写一条带唯一 fact_key 的事实行，供评测闸按作用域与
-- run 对账；不做改写/删除，冲突一律由约束拒绝（存储层只追加写入）。payload 只承载结构化标识与
-- 摘要，不写临床正文。
-- 作用域：tenant_id/project_id/preregistration_id/evaluation_set_id 四项非空并进入主键。
-- fact_key：FREEZE/SAFETY 均为批次单键 '@'，run_id 必须为 NULL；证据闸 B 与 fact-ports 同口径。
-- BIND 为 JSON.stringify([sampleId, armId, attempt])（BIND 复合键由 TS 读写双核：append 写入前
-- 与 list 解码时均复算比对），由主键保证同作用域 case+arm+attempt 唯一；TERMINAL/SCORE 为 runId。
-- run_id：FREEZE/SAFETY 为 NULL；BIND/TERMINAL/SCORE 均须携带真实非空 runId（逐 run），
-- 同 kind 同 run 在作用域内唯一；BIND 的 run_id 全局唯一（跨作用域）。
-- 约束：本迁移只新建一张表与两个部分唯一索引，不改旧表旧列、不回填历史、不触碰派生数据与
-- 权限/RLS 策略（不改 schema_migrations 锚点）。所有语句 IF NOT EXISTS，重复执行不报错。
-- 回滚：保持 expand-only 不回删；关闭 EVAL_PREREG_V1 或不接线生产者即停用本账本。
CREATE TABLE IF NOT EXISTS role_evaluation_execution_facts (
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  preregistration_id TEXT NOT NULL,
  evaluation_set_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  fact_key TEXT NOT NULL,
  run_id TEXT,
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id, preregistration_id, evaluation_set_id, kind, fact_key),
  CONSTRAINT role_evaluation_execution_facts_kind_ck
    CHECK (kind IN ('FREEZE', 'BIND', 'TERMINAL', 'SCORE', 'SAFETY')),
  CONSTRAINT role_evaluation_execution_facts_scope_ck
    CHECK (btrim(tenant_id) <> '' AND btrim(project_id) <> ''
       AND btrim(preregistration_id) <> '' AND btrim(evaluation_set_id) <> ''),
  CONSTRAINT role_evaluation_execution_facts_meta_ck
    CHECK (btrim(fact_key) <> '' AND btrim(actor_id) <> '' AND btrim(created_at) <> ''),
  CONSTRAINT role_evaluation_execution_facts_run_ck
    CHECK ((kind IN ('FREEZE', 'SAFETY') AND run_id IS NULL)
        OR (kind IN ('BIND', 'TERMINAL', 'SCORE') AND run_id IS NOT NULL AND btrim(run_id) <> '')),
  CONSTRAINT role_evaluation_execution_facts_key_ck
    CHECK ((kind IN ('FREEZE', 'SAFETY') AND fact_key = '@')
        OR (kind IN ('TERMINAL', 'SCORE') AND fact_key = run_id)
        OR (kind = 'BIND' AND fact_key <> '@'))
);
-- BIND 的 run_id 全局唯一（跨作用域）：一个真实 run 只能绑定一条 BIND 事实。
CREATE UNIQUE INDEX IF NOT EXISTS role_evaluation_execution_facts_bind_run_uq
  ON role_evaluation_execution_facts(run_id)
  WHERE kind = 'BIND';
-- BIND/TERMINAL/SCORE 同 kind 同 run 在作用域内唯一（FREEZE/SAFETY 批次键 run_id 为 NULL，不入此索引）；
-- BIND 的 case+arm+attempt 唯一由主键（fact_key=JSON.stringify([sampleId, armId, attempt])）承担，
-- 复合键口径由 TS 读写双核。
CREATE UNIQUE INDEX IF NOT EXISTS role_evaluation_execution_facts_kind_run_uq
  ON role_evaluation_execution_facts(tenant_id, project_id, preregistration_id, evaluation_set_id, kind, run_id)
  WHERE run_id IS NOT NULL;
