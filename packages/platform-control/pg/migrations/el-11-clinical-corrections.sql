-- EL-11 临床纠错预览/确认/认领/审计/决策outbox增量 DDL（expand-only、幂等可重放）
-- 约束：只新增表与索引，不删除任何旧表/旧列，不改动既有 schema_migrations 版本锚点；
-- 所有 CREATE 均带 IF NOT EXISTS，重复执行不报错。
-- 回滚：先关应用开关 CLINICAL_CORRECTION_V1 并停止新预览/确认/捕获写入，本迁移保持 expand-only 不回删；
-- 旧纠错、认领、审计与回执记录只读保留，不自动撤回已确认纠错。
-- 用法：psql -v ON_ERROR_STOP=1 -f el-11-clinical-corrections.sql

-- 1) 已确认纠错记录：只能由确认动作写入，state 固定 CORRECTED，effect 恒 NOT_PROVEN
--    （correctionId 只证明操作发生，不证明改善）。前后值只存类型与 REDACTED，不含原始临床值。
CREATE TABLE IF NOT EXISTS clinical_corrections (
  correction_id        TEXT PRIMARY KEY,
  preview_id           TEXT NOT NULL,
  project_id           TEXT NOT NULL,
  plan_version         TEXT NOT NULL,
  edc_version          TEXT NOT NULL,
  visit_id             TEXT NOT NULL,
  form_id              TEXT NOT NULL,
  field_name           TEXT NOT NULL,
  condition_text       TEXT NOT NULL,
  before_type          TEXT NOT NULL CHECK (before_type IN ('string','number','boolean','date','null','undefined','array','object')),
  after_type           TEXT NOT NULL CHECK (after_type IN ('string','number','boolean','date','null','undefined','array','object')),
  before_display       TEXT NOT NULL DEFAULT 'REDACTED' CHECK (before_display = 'REDACTED'),
  after_display        TEXT NOT NULL DEFAULT 'REDACTED' CHECK (after_display = 'REDACTED'),
  reason_code          TEXT NOT NULL CHECK (reason_code IN ('PROTOCOL','METADATA','MEDICAL_REVIEW','QC','EXCEPTION')),
  artifact_id          TEXT NOT NULL,
  artifact_sha256      TEXT NOT NULL CHECK (artifact_sha256 ~ '^[a-f0-9]{64}$'),
  target_revision      BIGINT NOT NULL CHECK (target_revision >= 1),
  evidence_digest      TEXT NOT NULL CHECK (evidence_digest ~ '^[a-f0-9]{64}$'),
  decision_evidence_ref TEXT NOT NULL,
  operator_ref         TEXT NOT NULL,
  state                TEXT NOT NULL CHECK (state = 'CORRECTED'),
  effect               TEXT NOT NULL CHECK (effect = 'NOT_PROVEN'),
  effect_label         TEXT NOT NULL DEFAULT '操作已确认、未证明改善',
  confirmed_at         TEXT NOT NULL,
  created_at           TEXT NOT NULL
);
-- 旧形状补列（2026-12-27 迁移缺陷修复）：CREATE TABLE IF NOT EXISTS 对既有旧表是空操作，早期试图
-- 缺的列必须逐列 ADD COLUMN IF NOT EXISTS 补齐，否则后续索引（42703 列不存在）与应用层写入失败。
-- 与下方 correction_previews.run_id 同一口径：expand-only、幂等；带 DEFAULT 的列沿用建表定义，
-- 既有行由 DEFAULT 回填。
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS before_display TEXT NOT NULL DEFAULT 'REDACTED' CHECK (before_display = 'REDACTED');
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS after_display TEXT NOT NULL DEFAULT 'REDACTED' CHECK (after_display = 'REDACTED');
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS effect_label TEXT NOT NULL DEFAULT '操作已确认、未证明改善';
-- 建表定义为 NOT NULL 且无 DEFAULT 的列同样补齐（不带 NOT NULL：旧行无合法值可回填，新写入由应用层始终提供）。
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS plan_version TEXT;
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS edc_version TEXT;
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS visit_id TEXT;
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS form_id TEXT;
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS field_name TEXT;
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS condition_text TEXT;
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS before_type TEXT;
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS after_type TEXT;
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS artifact_id TEXT;
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS artifact_sha256 TEXT;
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS target_revision BIGINT;
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS evidence_digest TEXT;
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS decision_evidence_ref TEXT;
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS operator_ref TEXT;
ALTER TABLE clinical_corrections ADD COLUMN IF NOT EXISTS confirmed_at TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS clinical_corrections_preview_uq
  ON clinical_corrections (preview_id);
CREATE INDEX IF NOT EXISTS clinical_corrections_project_field_idx
  ON clinical_corrections (project_id, edc_version, visit_id, form_id, field_name);
CREATE INDEX IF NOT EXISTS clinical_corrections_artifact_idx
  ON clinical_corrections (project_id, artifact_id, target_revision, artifact_sha256);

-- 2) 纠错认领与重开尝试：每次重开产生新 attempt_no 行，旧行只增不覆盖；未认领用于 SLA 评估。
CREATE TABLE IF NOT EXISTS correction_claims (
  claim_id            TEXT PRIMARY KEY,
  correction_id       TEXT NOT NULL,
  attempt_no          INTEGER NOT NULL CHECK (attempt_no >= 1),
  claim_state         TEXT NOT NULL CHECK (claim_state IN ('UNCLAIMED','CLAIMED','REOPENED','RESOLVED')),
  claimed_by          TEXT,
  claimed_at          TEXT,
  reopen_reason       TEXT,
  previous_attempt_no INTEGER CHECK (previous_attempt_no IS NULL OR previous_attempt_no >= 1),
  created_at          TEXT NOT NULL,
  UNIQUE (correction_id, attempt_no)
);
-- 旧形状补列（同上）：认领人/认领时间/重开原因/上一次尝试号。
ALTER TABLE correction_claims ADD COLUMN IF NOT EXISTS claimed_by TEXT;
ALTER TABLE correction_claims ADD COLUMN IF NOT EXISTS claimed_at TEXT;
ALTER TABLE correction_claims ADD COLUMN IF NOT EXISTS reopen_reason TEXT;
ALTER TABLE correction_claims ADD COLUMN IF NOT EXISTS previous_attempt_no INTEGER CHECK (previous_attempt_no IS NULL OR previous_attempt_no >= 1);
CREATE INDEX IF NOT EXISTS correction_claims_correction_idx
  ON correction_claims (correction_id, attempt_no DESC);
CREATE INDEX IF NOT EXISTS correction_claims_state_idx
  ON correction_claims (claim_state, created_at)
  WHERE claim_state IN ('UNCLAIMED','REOPENED');
-- 回滚/处置约束（应用层保证）：系统不得自动写入 NO_REUSABLE、删除纠错或自动激活；
-- 重开须 authorized operator 携带 reopen_reason，新 attempt_no 单调递增。

-- 3) 纠错审计留痕：脱敏白名单字段；日期截断到日；不含受试者/中心/研究者、原文、会话/token/密钥、绝对路径。
CREATE TABLE IF NOT EXISTS correction_audit (
  audit_id             TEXT PRIMARY KEY,
  action               TEXT NOT NULL CHECK (action IN (
                          'correction.previewed','correction.confirmed',
                          'correction.unclaimed.reminder','correction.unclaimed.escalated',
                          'correction.reopened')),
  correction_id        TEXT,
  preview_id           TEXT,
  project_id           TEXT NOT NULL,
  edc_version          TEXT,
  visit_id             TEXT,
  form_id              TEXT,
  field_name           TEXT,
  before_display       TEXT CHECK (before_display IS NULL OR before_display ~ '^[a-z]+:REDACTED$'),
  after_display        TEXT CHECK (after_display IS NULL OR after_display ~ '^[a-z]+:REDACTED$'),
  reason_code          TEXT CHECK (reason_code IS NULL OR reason_code IN ('PROTOCOL','METADATA','MEDICAL_REVIEW','QC','EXCEPTION')),
  artifact_sha256      TEXT CHECK (artifact_sha256 IS NULL OR artifact_sha256 ~ '^[a-f0-9]{64}$'),
  operator_ref         TEXT NOT NULL,
  target_revision      BIGINT CHECK (target_revision IS NULL OR target_revision >= 1),
  receipt_id           TEXT,
  audit_date           TEXT NOT NULL CHECK (audit_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  detail               JSONB NOT NULL DEFAULT '{}'::jsonb,
  auto_action          TEXT NOT NULL DEFAULT 'NONE' CHECK (auto_action = 'NONE'),
  created_at           TEXT NOT NULL
);
-- 旧形状补列（同上）：早期试图只有 audit_id/action/project_id/operator_ref/audit_date/created_at。
ALTER TABLE correction_audit ADD COLUMN IF NOT EXISTS correction_id TEXT;
ALTER TABLE correction_audit ADD COLUMN IF NOT EXISTS preview_id TEXT;
ALTER TABLE correction_audit ADD COLUMN IF NOT EXISTS edc_version TEXT;
ALTER TABLE correction_audit ADD COLUMN IF NOT EXISTS visit_id TEXT;
ALTER TABLE correction_audit ADD COLUMN IF NOT EXISTS form_id TEXT;
ALTER TABLE correction_audit ADD COLUMN IF NOT EXISTS field_name TEXT;
ALTER TABLE correction_audit ADD COLUMN IF NOT EXISTS before_display TEXT CHECK (before_display IS NULL OR before_display ~ '^[a-z]+:REDACTED$');
ALTER TABLE correction_audit ADD COLUMN IF NOT EXISTS after_display TEXT CHECK (after_display IS NULL OR after_display ~ '^[a-z]+:REDACTED$');
ALTER TABLE correction_audit ADD COLUMN IF NOT EXISTS reason_code TEXT CHECK (reason_code IS NULL OR reason_code IN ('PROTOCOL','METADATA','MEDICAL_REVIEW','QC','EXCEPTION'));
ALTER TABLE correction_audit ADD COLUMN IF NOT EXISTS artifact_sha256 TEXT CHECK (artifact_sha256 IS NULL OR artifact_sha256 ~ '^[a-f0-9]{64}$');
ALTER TABLE correction_audit ADD COLUMN IF NOT EXISTS target_revision BIGINT CHECK (target_revision IS NULL OR target_revision >= 1);
ALTER TABLE correction_audit ADD COLUMN IF NOT EXISTS receipt_id TEXT;
ALTER TABLE correction_audit ADD COLUMN IF NOT EXISTS detail JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE correction_audit ADD COLUMN IF NOT EXISTS auto_action TEXT NOT NULL DEFAULT 'NONE' CHECK (auto_action = 'NONE');
CREATE INDEX IF NOT EXISTS correction_audit_correction_idx
  ON correction_audit (correction_id, created_at);
CREATE INDEX IF NOT EXISTS correction_audit_project_idx
  ON correction_audit (project_id, audit_date);

-- 4) 确认回执：同一幂等键唯一，重复确认返回原回执不新增；不同请求复用同键由应用层按 IDEMPOTENCY_KEY_REUSED 拒绝。
CREATE TABLE IF NOT EXISTS correction_receipts (
  receipt_id           TEXT PRIMARY KEY,
  correction_id        TEXT NOT NULL,
  preview_id           TEXT NOT NULL,
  idempotency_key      TEXT NOT NULL,
  operator_ref         TEXT NOT NULL,
  decision_evidence_ref TEXT NOT NULL,
  receipt_digest       TEXT NOT NULL CHECK (receipt_digest ~ '^[a-f0-9]{64}$'),
  state                TEXT NOT NULL DEFAULT 'CORRECTED' CHECK (state = 'CORRECTED'),
  effect               TEXT NOT NULL DEFAULT 'NOT_PROVEN' CHECK (effect = 'NOT_PROVEN'),
  effect_label         TEXT NOT NULL DEFAULT '操作已确认、未证明改善',
  created_at           TEXT NOT NULL
);
-- 旧形状补列（同上）：早期试图只有 receipt_id/correction_id/preview_id/idempotency_key/created_at。
-- 建表定义为 NOT NULL 且无 DEFAULT 的三列在补列时不加 NOT NULL：旧行没有合法值可回填，
-- 强加非空会让升级在既有行上失败；新写入由应用层始终提供这三列。
ALTER TABLE correction_receipts ADD COLUMN IF NOT EXISTS operator_ref TEXT;
ALTER TABLE correction_receipts ADD COLUMN IF NOT EXISTS decision_evidence_ref TEXT;
ALTER TABLE correction_receipts ADD COLUMN IF NOT EXISTS receipt_digest TEXT;
ALTER TABLE correction_receipts ADD COLUMN IF NOT EXISTS state TEXT NOT NULL DEFAULT 'CORRECTED' CHECK (state = 'CORRECTED');
ALTER TABLE correction_receipts ADD COLUMN IF NOT EXISTS effect TEXT NOT NULL DEFAULT 'NOT_PROVEN' CHECK (effect = 'NOT_PROVEN');
ALTER TABLE correction_receipts ADD COLUMN IF NOT EXISTS effect_label TEXT NOT NULL DEFAULT '操作已确认、未证明改善';
CREATE UNIQUE INDEX IF NOT EXISTS correction_receipts_idempotency_uq
  ON correction_receipts (idempotency_key);
CREATE INDEX IF NOT EXISTS correction_receipts_correction_idx
  ON correction_receipts (correction_id);

-- 5) 纠错预览留痕：确认的版本锁定基础；重启后确认仍可核对 run/项目/工件绑定。
--    旋试图升级（早期只有 4 表的库）经迁移重放判据（correction_previews/correction_decision_outbox
--    任一缺席）补建本表，旧数据不受影响。
CREATE TABLE IF NOT EXISTS correction_previews (
  preview_id        TEXT PRIMARY KEY,
  run_id            TEXT NOT NULL,
  project_id        TEXT NOT NULL,
  plan_version      TEXT NOT NULL,
  edc_version       TEXT NOT NULL,
  visit_id          TEXT NOT NULL,
  form_id           TEXT NOT NULL,
  field_name        TEXT NOT NULL,
  condition_text    TEXT NOT NULL,
  before_type       TEXT NOT NULL CHECK (before_type IN ('string','number','boolean','date','null','undefined','array','object')),
  after_type        TEXT NOT NULL CHECK (after_type IN ('string','number','boolean','date','null','undefined','array','object')),
  reason_code       TEXT NOT NULL CHECK (reason_code IN ('PROTOCOL','METADATA','MEDICAL_REVIEW','QC','EXCEPTION')),
  artifact_id       TEXT NOT NULL,
  artifact_sha256   TEXT NOT NULL CHECK (artifact_sha256 ~ '^[a-f0-9]{64}$'),
  target_revision   BIGINT NOT NULL CHECK (target_revision >= 1),
  evidence_digest   TEXT NOT NULL CHECK (evidence_digest ~ '^[a-f0-9]{64}$'),
  operator_ref      TEXT NOT NULL,
  state             TEXT NOT NULL DEFAULT 'PREVIEW' CHECK (state = 'PREVIEW'),
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS correction_previews_project_idx
  ON correction_previews (project_id, created_at);
-- 旋试图升级补列（E5/CR07）：早期试图存在缺 run_id 列的 correction_previews（表在、列缺）时，
-- CREATE IF NOT EXISTS 不会补列，重放闸门（store.ts controlMigrationsUpToDate 的
-- correction_previews.run_id 判据）永不收敛；此处 ADD COLUMN IF NOT EXISTS 使重放真正补齐。
-- DEFAULT '' 回填旧行——空 run_id 不是有效 run 绑定（沿用应用层对空串 runId 的
-- CORRECTION_BINDING_REQUIRED 拒绝口径），不作授权依据。
ALTER TABLE correction_previews ADD COLUMN IF NOT EXISTS run_id TEXT NOT NULL DEFAULT '';

-- 6) 目标业务版本登记（服务器真值）：确认时与预览锁定值不一致按 CORRECTION_CONFLICT 拒绝；
--    撤回/换版后旧预览确认一律失败，要求重新预览。
CREATE TABLE IF NOT EXISTS correction_target_versions (
  project_id        TEXT NOT NULL,
  plan_version      TEXT NOT NULL,
  edc_version       TEXT NOT NULL,
  visit_id          TEXT NOT NULL,
  form_id           TEXT NOT NULL,
  field_name        TEXT NOT NULL,
  artifact_id       TEXT NOT NULL,
  target_revision   BIGINT NOT NULL CHECK (target_revision >= 1),
  artifact_sha256   TEXT NOT NULL CHECK (artifact_sha256 ~ '^[a-f0-9]{64}$'),
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (project_id, plan_version, edc_version, visit_id, form_id, field_name, artifact_id)
);

-- 7) 决策证据 outbox（PC→PK 跨服务投递，契约见 DEV-PLAN §4.7/§4.9）：与纠错确认同一事务写入，
--    未投递显式 PENDING；接收端收件箱去重后应用，确认回执才标 DELIVERED；毒消息进 DEAD 可人工重放。
CREATE TABLE IF NOT EXISTS correction_decision_outbox (
  message_id        TEXT PRIMARY KEY,
  correction_id     TEXT NOT NULL,
  receipt_id        TEXT NOT NULL,
  idempotency_key   TEXT NOT NULL,
  -- 投递状态机（store/clinical-corrections.ts）：PENDING →（认领租约）CLAIMED → DELIVERED；毒消息 DEAD。
  state             TEXT NOT NULL DEFAULT 'PENDING'
                     CONSTRAINT correction_decision_outbox_state_check
                     CHECK (state IN ('PENDING','CLAIMED','DELIVERED','DEAD')),
  attempts          INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at   TEXT,
  payload           JSONB NOT NULL,
  claimed_by        TEXT,
  claim_token       TEXT,
  claim_expires_at  TEXT,
  last_error        TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  delivered_at      TEXT
);
-- 部分缺列旧库（早期试图只建了缺 claim_token 的表）补列：expand-only 幂等，可重放。
ALTER TABLE correction_decision_outbox ADD COLUMN IF NOT EXISTS claim_token TEXT;
-- 同一旧形状的其余后加列（重试/认领/投递账）：下方 (state, next_attempt_at) 索引依赖 next_attempt_at。
ALTER TABLE correction_decision_outbox ADD COLUMN IF NOT EXISTS next_attempt_at TEXT;
ALTER TABLE correction_decision_outbox ADD COLUMN IF NOT EXISTS claimed_by TEXT;
ALTER TABLE correction_decision_outbox ADD COLUMN IF NOT EXISTS claim_expires_at TEXT;
ALTER TABLE correction_decision_outbox ADD COLUMN IF NOT EXISTS last_error TEXT;
ALTER TABLE correction_decision_outbox ADD COLUMN IF NOT EXISTS delivered_at TEXT;
-- 状态域纠偏（2026-12-27 迁移缺陷修复）：早期 CHECK 漏了 CLAIMED，应用层认领租约时写入即被 23514 拒绝。
-- 约束按固定名先删后建：只放宽取值域（超集），存量行全部仍合法，重放幂等。
ALTER TABLE correction_decision_outbox DROP CONSTRAINT IF EXISTS correction_decision_outbox_state_check;
ALTER TABLE correction_decision_outbox ADD CONSTRAINT correction_decision_outbox_state_check
  CHECK (state IN ('PENDING','CLAIMED','DELIVERED','DEAD'));
CREATE UNIQUE INDEX IF NOT EXISTS correction_decision_outbox_correction_uq
  ON correction_decision_outbox (correction_id);
CREATE INDEX IF NOT EXISTS correction_decision_outbox_pending_idx
  ON correction_decision_outbox (state, next_attempt_at);

-- 8) SLA 提醒/升级原子去重账本（E5/CR07）：AC 键 (correction_id, action, audit_date,
--    attempt_no, rule_id) 库端原子唯一——并发评估先占账本、赢家才写 correction_audit（同事务），
--    冲突只返回实际新增。attempt_no/rule_id 为归一化文本（缺省空串），与迁移回填
--    COALESCE(detail->>'attempt','') 及应用侧 String(attempt ?? '')/(rule ?? '') 逐字一致；
--    audit_date 统一 UTC 日（应用层 dateOnly(now) 截断，库端只校验格式）。
--    存量 correction_audit 的重复告警行只保留不删（审计不丢）。
CREATE TABLE IF NOT EXISTS correction_sla_alerts (
  correction_id  TEXT NOT NULL,
  action         TEXT NOT NULL CHECK (action IN ('correction.unclaimed.reminder','correction.unclaimed.escalated')),
  audit_date     TEXT NOT NULL CHECK (audit_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  attempt_no     TEXT NOT NULL DEFAULT '',
  rule_id        TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL,
  PRIMARY KEY (correction_id, action, audit_date, attempt_no, rule_id)
);
-- 旧库幂等回填：存量 SLA 审计行按同一归一化键灌入账本（同键重复行只留最早一条），升级后
-- 同周期不重发。旧形状 correction_audit（缺 correction_id/detail 列）跳过回填——无键可归一，
-- 不伪造去重记忆；列在场判据与 store.ts 闸门同一 current_schema 口径。重放只增不改，
-- 已在账本中的键（含应用运行期写入）一律 DO NOTHING，重复重放不产生重发。
DO $e5_sla_backfill$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_name = 'correction_audit' AND column_name = 'correction_id'
                AND table_schema = current_schema())
     AND EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_name = 'correction_audit' AND column_name = 'detail'
                AND table_schema = current_schema()) THEN
    INSERT INTO correction_sla_alerts(correction_id, action, audit_date, attempt_no, rule_id, created_at)
    SELECT correction_id, action, audit_date,
           COALESCE(detail::jsonb->>'attempt',''), COALESCE(detail::jsonb->>'rule',''), created_at
      FROM correction_audit
     WHERE action IN ('correction.unclaimed.reminder','correction.unclaimed.escalated')
       AND correction_id IS NOT NULL
     ORDER BY created_at, audit_id
     ON CONFLICT (correction_id, action, audit_date, attempt_no, rule_id) DO NOTHING;
  END IF;
END
$e5_sla_backfill$;
