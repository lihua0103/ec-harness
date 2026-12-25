-- EL-09/DEC2A1 后轮验证独立权威账（expand-only，幂等可重放；由调用方持有事务写入，不触碰现有表契约与权限/RLS）
-- 目的：下一轮验证的服务端权威记录，按 next-round-authority 原字段封闭 14 键存储：
-- receiptId/evidenceId/projectId/orgId/regionId/target(5+3)/knowledgeRef(4)/runId/plannedRoundId/
-- criterionId/outcome/observedAt/source/status，外加可信域 tenant_id 与审计元数据 recorded_at/recorded_by。
-- 写入契约：执行方专用写（后续任务实现），消费者只按 receiptId 反查（PK/唯一索引覆盖），禁止补录；
-- 六键回执投影（receiptId/evidenceId/plannedRoundId/criterionId/outcome/observedAt）不在此回填。
-- 独立性：与 explicit_decisions（决策原件）、explicit_decision_receipt_links（签发关联）分表，不混用。
-- receiptId 全局唯一（跨域不可重挂）；执行 source 同域唯一防一源多记（一次执行至多一条权威记录）；
-- 同域复合 FK 指向 explicit_decisions 原件，禁止跨域引用或伪造。
-- 复核撤销不可覆盖复活：BEFORE UPDATE/DELETE 行级守卫——仅允许 status VALID→REVOKED 且其余列不变，
-- REVOKED 行冻结（UPDATE/DELETE 均拒）。残余（与 EL-03 write-once 触发器同一已知口径）：TRUNCATE 不设
-- 语句级守卫（依赖库权限、无代码路径）；守卫触发器不在目录校验清单（类型/键序/validated/CHECK/索引）内，
-- 热库触发器缺失窗口依赖重放判据哨兵与后续写入方契约兜底。
-- 回滚：expand-only 不回删；停止写入生产者即停用本账。
CREATE TABLE IF NOT EXISTS explicit_decision_next_round_authority (
  receipt_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  target_object_type TEXT NOT NULL,
  target_business_object_id TEXT NOT NULL,
  target_version TEXT NOT NULL,
  target_revision INTEGER NOT NULL,
  target_sha256 TEXT NOT NULL,
  target_visit_id TEXT,
  target_form_id TEXT,
  target_field_name TEXT,
  knowledge_entry_id TEXT NOT NULL,
  knowledge_revision INTEGER NOT NULL,
  knowledge_content_digest TEXT NOT NULL,
  knowledge_scope TEXT NOT NULL,
  run_id TEXT NOT NULL,
  planned_round_id TEXT NOT NULL,
  criterion_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id, org_id, region_id, receipt_id),
  CONSTRAINT explicit_decision_next_round_authority_receipt_uq UNIQUE (receipt_id),
  CONSTRAINT explicit_decision_next_round_authority_source_uq UNIQUE (tenant_id, project_id, org_id, region_id, source),
  CONSTRAINT explicit_decision_next_round_authority_evidence_fk FOREIGN KEY (tenant_id, project_id, org_id, region_id, evidence_id)
    REFERENCES explicit_decisions (tenant_id, project_id, org_id, region_id, evidence_id),
  CONSTRAINT explicit_decision_next_round_authority_scope_ck CHECK (btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> '' AND btrim(evidence_id) <> '' AND btrim(receipt_id) <> ''),
  CONSTRAINT explicit_decision_next_round_authority_target_ck CHECK (btrim(target_object_type) <> '' AND btrim(target_business_object_id) <> '' AND btrim(target_version) <> '' AND target_revision >= 1 AND target_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT explicit_decision_next_round_authority_knowledge_ck CHECK (btrim(knowledge_entry_id) <> '' AND knowledge_revision >= 1 AND knowledge_content_digest ~ '^[0-9a-f]{64}$' AND knowledge_scope IN ('shared', 'plugin', 'project')),
  CONSTRAINT explicit_decision_next_round_authority_outcome_ck CHECK (outcome IN ('IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE')),
  CONSTRAINT explicit_decision_next_round_authority_status_ck CHECK (status IN ('VALID', 'REVOKED')),
  CONSTRAINT explicit_decision_next_round_authority_meta_ck CHECK (btrim(run_id) <> '' AND btrim(planned_round_id) <> '' AND btrim(criterion_id) <> '' AND btrim(observed_at) <> '' AND btrim(source) <> '' AND btrim(recorded_at) <> '' AND btrim(recorded_by) <> '')
);
CREATE INDEX IF NOT EXISTS explicit_decision_next_round_authority_evidence_idx
  ON explicit_decision_next_round_authority(tenant_id, project_id, org_id, region_id, evidence_id);

-- 复核撤销不可覆盖复活守卫：函数幂等（CREATE OR REPLACE），触发器以 DO 块守护创建（重放不先删、
-- 不重复建，规避热库触发器缺失窗口）。守卫在目录校验清单之外，缺失窗口残余同注释口径。
CREATE OR REPLACE FUNCTION explicit_decision_next_round_authority_guard() RETURNS trigger AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'explicit_decision_next_round_authority append-only: DELETE rejected';
  END IF;
  IF OLD.status = 'REVOKED' THEN
    RAISE EXCEPTION 'explicit_decision_next_round_authority REVOKED row is frozen: no revival';
  END IF;
  IF NEW.status <> 'REVOKED'
     OR (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
    RAISE EXCEPTION 'explicit_decision_next_round_authority: only status VALID->REVOKED may change, all other columns immutable';
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;
DO $blk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'explicit_decision_next_round_authority_guard_trg'
      AND tgrelid = to_regclass(format('%I.explicit_decision_next_round_authority', current_schema()))
  ) THEN
    CREATE TRIGGER explicit_decision_next_round_authority_guard_trg
      BEFORE UPDATE OR DELETE ON explicit_decision_next_round_authority
      FOR EACH ROW EXECUTE FUNCTION explicit_decision_next_round_authority_guard();
  END IF;
END;
$blk$;
