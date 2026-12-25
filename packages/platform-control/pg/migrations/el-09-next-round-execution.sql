-- EL-09/DEC2B2A 独立执行事实原件账（expand-only，幂等可重放；由调用方持有事务写入，不触碰现有表契约与权限/RLS）
-- 目的：EL-09 独立判据次轮执行的真实原件，按独立事件键精确读；8 键事实封闭存储：
-- receipt_id/evidence_id/run_id/planned_round_id/criterion_id/outcome/observed_at/source，
-- 加执行事件键 execution_key、独立比较依据（basis_ref + basis_content_digest，引用+摘要锚定
-- 该次执行判定所用判据文本，库内不比较数值、不设阈值、不推导改善）、可信域 tenant_id 与
-- 审计元数据 recorded_at/recorded_by（可信签发者时刻）。
-- 独立性：与 explicit_decisions（决策原件）、explicit_decision_receipt_links（签发关联）、
-- explicit_decision_next_round_authority（后轮权威账）分表；不反向依赖 authority，
-- 无任何指向权威账的 FK 或引用；仅四域复合 FK 指向 explicit_decisions 原件，禁止跨域引用。
-- 写入契约：R2 独立执行端生产者专用写（写端另批实现），权威账经 resolveExecution 按事件键
-- 精确读取解析为 8 键事实，禁止消费端回填；outcome 三态（IMPROVED/NOT_IMPROVED/INCONCLUSIVE）
-- 原样入账不筛选。
-- 唯一性：execution_key 全局唯一（事件键精确读，跨域不可重挂）；receipt_id 全局唯一（回执号
-- 跨域不可重挂）；（四域,source）同域唯一（一次执行至多一条原件）。
-- 守卫：BEFORE UPDATE/DELETE 一律拒绝——独立执行原件 append-only，不可改不可删、不可复活。
-- 回滚：expand-only 不回删；停止生产者写入即停用本账。
CREATE TABLE IF NOT EXISTS explicit_decision_next_round_execution (
  execution_key TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  source TEXT NOT NULL,
  planned_round_id TEXT NOT NULL,
  criterion_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  basis_ref TEXT NOT NULL,
  basis_content_digest TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id, org_id, region_id, execution_key),
  CONSTRAINT explicit_decision_next_round_execution_execution_key_uq UNIQUE (execution_key),
  CONSTRAINT explicit_decision_next_round_execution_receipt_uq UNIQUE (receipt_id),
  CONSTRAINT explicit_decision_next_round_execution_source_uq UNIQUE (tenant_id, project_id, org_id, region_id, source),
  CONSTRAINT explicit_decision_next_round_execution_evidence_fk FOREIGN KEY (tenant_id, project_id, org_id, region_id, evidence_id)
    REFERENCES explicit_decisions (tenant_id, project_id, org_id, region_id, evidence_id),
  CONSTRAINT explicit_decision_next_round_execution_scope_ck CHECK (btrim(execution_key) <> '' AND btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> '' AND btrim(evidence_id) <> '' AND btrim(receipt_id) <> ''),
  CONSTRAINT explicit_decision_next_round_execution_facts_ck CHECK (btrim(run_id) <> '' AND btrim(source) <> '' AND btrim(planned_round_id) <> '' AND btrim(criterion_id) <> '' AND btrim(observed_at) <> '' AND btrim(recorded_at) <> '' AND btrim(recorded_by) <> ''),
  CONSTRAINT explicit_decision_next_round_execution_outcome_ck CHECK (outcome IN ('IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE')),
  CONSTRAINT explicit_decision_next_round_execution_basis_ck CHECK (btrim(basis_ref) <> '' AND basis_content_digest ~ '^[0-9a-f]{64}$')
);
CREATE INDEX IF NOT EXISTS explicit_decision_next_round_execution_evidence_idx
  ON explicit_decision_next_round_execution(tenant_id, project_id, org_id, region_id, evidence_id);

-- append-only 守卫：函数幂等（CREATE OR REPLACE），触发器以 DO 块守护创建（重放不先删、
-- 不重复建，规避热库触发器缺失窗口）；守卫在目录校验清单之外，缺失窗口残余同 DEC2A1 口径
-- 依赖重放判据哨兵与写入方契约兜底。
CREATE OR REPLACE FUNCTION explicit_decision_next_round_execution_guard() RETURNS trigger AS $fn$
BEGIN
  RAISE EXCEPTION 'explicit_decision_next_round_execution append-only: UPDATE/DELETE rejected';
  RETURN NULL;
END;
$fn$ LANGUAGE plpgsql;
DO $blk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'explicit_decision_next_round_execution_guard_trg'
      AND tgrelid = to_regclass(format('%I.explicit_decision_next_round_execution', current_schema()))
  ) THEN
    CREATE TRIGGER explicit_decision_next_round_execution_guard_trg
      BEFORE UPDATE OR DELETE ON explicit_decision_next_round_execution
      FOR EACH ROW EXECUTE FUNCTION explicit_decision_next_round_execution_guard();
  END IF;
END;
$blk$;
