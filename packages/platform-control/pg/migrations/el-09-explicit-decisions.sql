-- EL-09/DEC1A 普通决策显式账、独立 PENDING outbox 与签发关联（expand-only，幂等可重放）
-- 目的：平台控制面的普通决策原件（不从评论/纠错推断）、独立于签发队列的域内出站事件、
-- 以及正式签发回执与决策原件的唯一精确绑定。全部写入由调用方持有事务：本迁移不建触发器、
-- 不触碰派生 DDL 与权限/RLS 策略、不回填历史、不改旧表旧列（不改 schema_migrations 锚点）。
-- 作用域：tenant_id/project_id/org_id/region_id 四项非空，进入主键/唯一键/外键与全部读写条件。
-- 同域完整性：主键为四域+标识复合键；撤回/出站/签发关联均以四域复合 FK 指向 explicit_decisions，
-- 禁止跨域引用或伪造同 ID 他域行。
-- 不可变：只 INSERT，不 UPDATE/DELETE；撤回另插 RETRACTED 新行并以 retracts_evidence_id 引用
-- 同域原件（域内唯一部分索引保证原件至多被撤回一次），原行决策值不改——纠错不得复用成采用。
-- 签发关联：域内一 evidence 至多一回执、全局一 receipt 至多一 evidence，不能重放改挂。
-- 回滚：保持 expand-only 不回删；停止写入生产者即可停用本账本。
CREATE TABLE IF NOT EXISTS explicit_decisions (
  evidence_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  scenario_id TEXT NOT NULL,
  schema_version TEXT NOT NULL,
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
  decision TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  rationale TEXT NOT NULL,
  next_round_planned_round_id TEXT NOT NULL,
  next_round_criterion_id TEXT NOT NULL,
  next_round_status TEXT NOT NULL,
  usage_events TEXT NOT NULL,
  correction_id TEXT,
  retracts_evidence_id TEXT,
  observed_at TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  state TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id, org_id, region_id, evidence_id),
  CONSTRAINT explicit_decisions_evidence_uq UNIQUE (evidence_id),
  CONSTRAINT explicit_decisions_idempotency_uq UNIQUE (tenant_id, project_id, org_id, region_id, idempotency_key),
  CONSTRAINT explicit_decisions_scope_ck CHECK (btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> ''),
  CONSTRAINT explicit_decisions_meta_ck CHECK (btrim(evidence_id) <> '' AND btrim(idempotency_key) <> '' AND btrim(actor_id) <> '' AND btrim(role_id) <> '' AND btrim(run_id) <> '' AND btrim(scenario_id) <> '' AND btrim(source_event_id) <> '' AND btrim(observed_at) <> ''),
  CONSTRAINT explicit_decisions_schema_ck CHECK (schema_version = 'decision-evidence/v1'),
  CONSTRAINT explicit_decisions_decision_ck CHECK (decision IN ('ADOPTED', 'REJECTED', 'DEFERRED', 'NOT_USED')),
  CONSTRAINT explicit_decisions_reason_ck CHECK (reason_code IN ('APPLICABLE', 'CONDITION_MISMATCH', 'PROJECT_SPECIFIC', 'OUT_OF_SCOPE', 'WRONG_VERSION', 'CONFLICT', 'INSUFFICIENT_EVIDENCE', 'OTHER')),
  CONSTRAINT explicit_decisions_state_ck CHECK ((state = 'ACTIVE' AND retracts_evidence_id IS NULL) OR (state = 'RETRACTED' AND retracts_evidence_id IS NOT NULL AND retracts_evidence_id <> evidence_id)),
  CONSTRAINT explicit_decisions_retracts_fk FOREIGN KEY (tenant_id, project_id, org_id, region_id, retracts_evidence_id)
    REFERENCES explicit_decisions (tenant_id, project_id, org_id, region_id, evidence_id),
  CONSTRAINT explicit_decisions_target_ck CHECK (btrim(target_object_type) <> '' AND btrim(target_business_object_id) <> '' AND btrim(target_version) <> '' AND target_revision >= 1 AND target_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT explicit_decisions_knowledge_ck CHECK (btrim(knowledge_entry_id) <> '' AND knowledge_revision >= 1 AND knowledge_content_digest ~ '^[0-9a-f]{64}$' AND knowledge_scope IN ('shared', 'plugin', 'project')),
  CONSTRAINT explicit_decisions_next_round_ck CHECK (btrim(next_round_planned_round_id) <> '' AND btrim(next_round_criterion_id) <> '' AND next_round_status IN ('PENDING', 'PASSED', 'FAILED', 'NOT_RUN')),
  CONSTRAINT explicit_decisions_active_initial_ck CHECK (state <> 'ACTIVE' OR next_round_status = 'PENDING')
);
CREATE UNIQUE INDEX IF NOT EXISTS explicit_decisions_retracts_uq
  ON explicit_decisions(tenant_id, project_id, org_id, region_id, retracts_evidence_id)
  WHERE retracts_evidence_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS explicit_decisions_scope_idx
  ON explicit_decisions(tenant_id, project_id, org_id, region_id, observed_at);

-- 独立出站队列：与 delivery_outbox（签发队列）分表，不混用同一张表/事件类型。
CREATE TABLE IF NOT EXISTS explicit_decision_outbox (
  outbox_event_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  PRIMARY KEY (tenant_id, project_id, org_id, region_id, outbox_event_id),
  CONSTRAINT explicit_decision_outbox_evidence_fk FOREIGN KEY (tenant_id, project_id, org_id, region_id, evidence_id)
    REFERENCES explicit_decisions (tenant_id, project_id, org_id, region_id, evidence_id),
  CONSTRAINT explicit_decision_outbox_evidence_uq UNIQUE (tenant_id, project_id, org_id, region_id, evidence_id, event_type),
  CONSTRAINT explicit_decision_outbox_idempotency_uq UNIQUE (tenant_id, project_id, org_id, region_id, idempotency_key, event_type),
  CONSTRAINT explicit_decision_outbox_scope_ck CHECK (btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> '' AND btrim(evidence_id) <> ''),
  CONSTRAINT explicit_decision_outbox_event_ck CHECK (event_type IN ('explicit-decision.recorded.v1', 'explicit-decision.retracted.v1')),
  CONSTRAINT explicit_decision_outbox_state_ck CHECK ((state = 'PENDING' AND delivered_at IS NULL) OR (state = 'DELIVERED' AND delivered_at IS NOT NULL AND btrim(delivered_at) <> '')),
  CONSTRAINT explicit_decision_outbox_payload_ck CHECK (btrim(payload) <> '' AND btrim(idempotency_key) <> '' AND btrim(created_at) <> '')
);
CREATE INDEX IF NOT EXISTS explicit_decision_outbox_pending_idx
  ON explicit_decision_outbox(tenant_id, project_id, org_id, region_id, state, created_at);

-- 签发回执与决策原件唯一精确绑定：域内一 evidence 至多一回执、全局一 receipt 至多一 evidence。
CREATE TABLE IF NOT EXISTS explicit_decision_receipt_links (
  evidence_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_version TEXT NOT NULL,
  artifact_revision INTEGER NOT NULL,
  artifact_sha256 TEXT NOT NULL,
  bound_by TEXT NOT NULL,
  bound_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id, org_id, region_id, evidence_id),
  CONSTRAINT explicit_decision_receipt_links_receipt_uq UNIQUE (receipt_id),
  CONSTRAINT explicit_decision_receipt_links_evidence_fk FOREIGN KEY (tenant_id, project_id, org_id, region_id, evidence_id)
    REFERENCES explicit_decisions (tenant_id, project_id, org_id, region_id, evidence_id),
  CONSTRAINT explicit_decision_receipt_links_scope_ck CHECK (btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> ''),
  CONSTRAINT explicit_decision_receipt_links_meta_ck CHECK (btrim(receipt_id) <> '' AND btrim(run_id) <> '' AND btrim(artifact_id) <> '' AND btrim(artifact_version) <> '' AND btrim(bound_by) <> '' AND btrim(bound_at) <> ''),
  CONSTRAINT explicit_decision_receipt_links_target_ck CHECK (artifact_revision >= 1 AND artifact_sha256 ~ '^[0-9a-f]{64}$')
);
CREATE INDEX IF NOT EXISTS explicit_decision_receipt_links_scope_idx
  ON explicit_decision_receipt_links(tenant_id, project_id, org_id, region_id, receipt_id);
