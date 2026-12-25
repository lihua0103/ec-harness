/** E5/CR07 SLA 并发原子去重与旧库升级定点回归（架构基础层，连隔离 PG 本例专属 schema）：
 *  真实执行 pg/migrations/el-11-clinical-corrections.sql 经 bootstrap 闸门（ensureControlSchema
 *  同款路径，测试不直 exec 迁移文本当验收），覆盖总监 CR07：
 *  - 旧库升级反例：correction_previews 缺 run_id 列（表在列缺）+ 无 correction_sla_alerts 的旧库
 *    经真实闸门重放——run_id 列补齐收敛（DEFAULT '' 回填旧行，空 run_id 不作有效 run 绑定）、
 *    SLA 去重账本补建、存量 SLA 审计行按归一化键幂等回填（同键重复行账本只留最早一条），
 *    存量 correction_audit 重复告警行保留不删；
 *  - 并发原子性（真实跨连接）：连接 A BEGIN 未提交占位，连接 B 同键 INSERT ... ON CONFLICT
 *    被 PG 唯一索引行锁串行化（lock_timeout 55P03），A 提交后 B 重放返回「已存在」不实插——
 *    证明并发双评估只有一个赢家，correction_audit 不双写；
 *  - 评估级幂等与重启：同一未认领纠错重复评估、重开连接新 intake（重启语义）只回实际新增，
 *    审计不重写；次日（audit_date 变化）同规则同 attempt 允许新一轮告警（周期键）。
 *  合成数据，无真实业务数据。隔离 PG 不可用整段 skip（skip 已定结论，不改判测试结果）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PgConnection } from '../src/pg/pg-connection.js';
import { openFixtureSchema } from './pg-fixture.js';
import * as store from '../src/pg/store/clinical-corrections.js';
import { createCorrectionPgIntake, type ClinicalCorrectionPgStorePort } from '../src/learning/correction-pg.js';
import { ensureControlStoreSchemaForCheck } from '../src/store.js';
import type { ControlStoreTarget } from '../src/pg/control-store-target.js';
import type { UnclaimedCorrectionInput } from '../src/learning/correction-intake.js';

const NOW = '2026-12-22T10:00:00.000Z';

/** r4：EL-11 升级一律走真实 bootstrap 闸门（PlatformStore 首启同款 ensureControlSchema 路径）。 */
function upgradeViaBootstrap(fx: { url: string; schema: string }): void {
  const target: ControlStoreTarget = { database: "", connectionString: fx.url, schema: fx.schema, explicit: false };
  ensureControlStoreSchemaForCheck(target);
}

/** 与 PgPlatformStore 同合同的连接级端口替身（占位与审计包同一事务）。 */
function portOf(conn: PgConnection): ClinicalCorrectionPgStorePort {
  return {
    transaction: <T,>(action: () => T): T => conn.transaction(action),
    clinicalCorrectionPreviewInsert: (row) => store.clinicalCorrectionPreviewInsert(conn, row),
    clinicalCorrectionPreviewGet: (previewId) => store.clinicalCorrectionPreviewGet(conn, previewId),
    clinicalCorrectionTargetVersionGet: (key) => store.clinicalCorrectionTargetVersionGet(conn, key),
    clinicalCorrectionTargetVersionSet: (key, version, at) => store.clinicalCorrectionTargetVersionSet(conn, key, version, at),
    clinicalCorrectionTargetVersionEnsure: (key, version, at) => store.clinicalCorrectionTargetVersionEnsure(conn, key, version, at),
    clinicalCorrectionConfirmAtomic: (input) => store.clinicalCorrectionConfirmAtomic(conn, input),
    clinicalCorrectionGet: (correctionId) => store.clinicalCorrectionGet(conn, correctionId),
    clinicalCorrectionList: () => store.clinicalCorrectionList(conn),
    clinicalCorrectionReceiptGet: (receiptId) => store.clinicalCorrectionReceiptGet(conn, receiptId),
    clinicalCorrectionReceiptGetByIdempotencyKey: (key) => store.clinicalCorrectionReceiptGetByIdempotencyKey(conn, key),
    clinicalCorrectionReceiptList: () => store.clinicalCorrectionReceiptList(conn),
    clinicalCorrectionEffectView: () => store.clinicalCorrectionEffectView(conn),
    clinicalCorrectionAuditAppend: (row) => store.clinicalCorrectionAuditAppend(conn, row),
    clinicalCorrectionAuditList: () => store.clinicalCorrectionAuditList(conn),
    clinicalCorrectionClaimEnsure: (correctionId, projectId, createdAt) => store.clinicalCorrectionClaimEnsure(conn, correctionId, projectId, createdAt),
    clinicalCorrectionUnclaimedView: () => store.clinicalCorrectionUnclaimedView(conn),
    clinicalCorrectionClaimReopen: (input) => store.clinicalCorrectionClaimReopen(conn, input),
    clinicalCorrectionAttemptsOf: (correctionId) => store.clinicalCorrectionAttemptsOf(conn, correctionId),
    clinicalCorrectionIntakeAuditList: () => store.clinicalCorrectionIntakeAuditList(conn),
    clinicalCorrectionSlaAlertInsertAtomic: (input) => store.clinicalCorrectionSlaAlertInsertAtomic(conn, input),
  };
}

const slaAlertCount = (conn: PgConnection): number => {
  const row = conn.prepare('SELECT COUNT(*) AS n FROM correction_sla_alerts').get() as { n: number | string };
  return Number(row.n);
};

const slaAuditCount = (conn: PgConnection): number => {
  const row = conn.prepare(
    "SELECT COUNT(*) AS n FROM correction_audit WHERE action IN ('correction.unclaimed.reminder','correction.unclaimed.escalated')",
  ).get() as { n: number | string };
  return Number(row.n);
};

/** 旧 7 表库（无 correction_sla_alerts）：correction_previews 缺 run_id 列（表在列缺的早期试图），
 *  其余表带齐闸门判据所需形状；correction_audit 为全形状（含 correction_id/detail），预置
 *  同键重复 reminder 两行 + escalated 一行。合成数据。 */
function seedLegacySchema(conn: PgConnection): void {
  conn.exec(`
    CREATE TABLE correction_audit (audit_id TEXT PRIMARY KEY, action TEXT NOT NULL, correction_id TEXT, preview_id TEXT,
      project_id TEXT NOT NULL, reason_code TEXT, operator_ref TEXT NOT NULL, audit_date TEXT NOT NULL,
      detail JSONB NOT NULL DEFAULT '{}'::jsonb, auto_action TEXT NOT NULL DEFAULT 'NONE', created_at TEXT NOT NULL);
    CREATE TABLE correction_previews (preview_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, plan_version TEXT NOT NULL,
      edc_version TEXT NOT NULL, visit_id TEXT NOT NULL, form_id TEXT NOT NULL, field_name TEXT NOT NULL,
      condition_text TEXT NOT NULL, before_type TEXT NOT NULL, after_type TEXT NOT NULL, reason_code TEXT NOT NULL,
      artifact_id TEXT NOT NULL, artifact_sha256 TEXT NOT NULL, target_revision BIGINT NOT NULL,
      evidence_digest TEXT NOT NULL, operator_ref TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE clinical_corrections (correction_id TEXT PRIMARY KEY, preview_id TEXT NOT NULL, project_id TEXT NOT NULL,
      state TEXT NOT NULL, effect TEXT NOT NULL, reason_code TEXT, confirmed_at TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE correction_claims (claim_id TEXT PRIMARY KEY, correction_id TEXT NOT NULL, attempt_no INTEGER NOT NULL,
      claim_state TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE correction_receipts (receipt_id TEXT PRIMARY KEY, correction_id TEXT NOT NULL, preview_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE UNIQUE INDEX correction_receipts_idempotency_uq ON correction_receipts (idempotency_key);
    CREATE TABLE correction_target_versions (project_id TEXT NOT NULL, plan_version TEXT NOT NULL, edc_version TEXT NOT NULL,
      visit_id TEXT NOT NULL, form_id TEXT NOT NULL, field_name TEXT NOT NULL, artifact_id TEXT NOT NULL,
      target_revision BIGINT NOT NULL, artifact_sha256 TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, plan_version, edc_version, visit_id, form_id, field_name, artifact_id));
    CREATE TABLE correction_decision_outbox (message_id TEXT PRIMARY KEY, correction_id TEXT NOT NULL, receipt_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, payload JSONB NOT NULL,
      claim_token TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO correction_audit(audit_id, action, correction_id, project_id, operator_ref, audit_date, detail, created_at) VALUES
      ('audit-a1','correction.unclaimed.reminder','corr-sla-old','P-OLD','service:platform-control','2026-12-21',
       '{"kind":"REMINDER","attempt":2,"rule":"24/72"}','2026-12-21T10:00:00.000Z'),
      ('audit-a2','correction.unclaimed.reminder','corr-sla-old','P-OLD','service:platform-control','2026-12-21',
       '{"kind":"REMINDER","attempt":2,"rule":"24/72"}','2026-12-21T11:00:00.000Z'),
      ('audit-e1','correction.unclaimed.escalated','corr-sla-old','P-OLD','service:platform-control','2026-12-21',
       '{"kind":"ESCALATION","attempt":2,"rule":"24/72"}','2026-12-21T11:00:00.000Z');
  `);
}

test('E5 旧库升级：缺 run_id 列旧表经闸门重放补列收敛，SLA 账本补建并幂等回填，存量重复审计保留', (t) => {
  const fx = openFixtureSchema(t, 'slaload', { schemaFiles: ["control-schema.sql"] });
  const conn = new PgConnection(fx.url);
  seedLegacySchema(conn);
  upgradeViaBootstrap(fx);
  // 补列收敛：correction_previews.run_id 在场，旧形状可直接插入缺 run_id 行（DEFAULT '' 回填）。
  const runIdColumn = conn.prepare(
    "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_name='correction_previews' AND column_name='run_id' AND table_schema=current_schema()",
  ).get() as { n: number };
  assert.equal(Number(runIdColumn.n), 1);
  conn.prepare(
    `INSERT INTO correction_previews(preview_id,project_id,plan_version,edc_version,visit_id,form_id,field_name,
       condition_text,before_type,after_type,reason_code,artifact_id,artifact_sha256,target_revision,evidence_digest,
       operator_ref,state,created_at)
     VALUES('pv-old','P-OLD','plan-1','edc-1','V1','F1','AGE','AGE >= 18','string','number','PROTOCOL','rules.xlsx',
       '0000000000000000000000000000000000000000000000000000000000000000',1,
       '1111111111111111111111111111111111111111111111111111111111111111','op-old','PREVIEW','2026-12-21T09:00:00.000Z')`,
  ).run();
  const legacyRunId = conn.prepare("SELECT run_id FROM correction_previews WHERE preview_id='pv-old'").get() as { run_id: string };
  assert.equal(legacyRunId.run_id, '');
  // 账本补建 + 幂等回填：同键重复 reminder 两行账本只留一条，共 reminder+escalated 两键。
  assert.equal(slaAlertCount(conn), 2);
  const ledger = conn.prepare(
    'SELECT action, attempt_no, rule_id FROM correction_sla_alerts ORDER BY action',
  ).all() as Array<{ action: string; attempt_no: string; rule_id: string }>;
  assert.deepEqual(ledger.map((row) => ({ action: row.action, attemptNo: row.attempt_no, ruleId: row.rule_id })), [
    { action: 'correction.unclaimed.escalated', attemptNo: '2', ruleId: '24/72' },
    { action: 'correction.unclaimed.reminder', attemptNo: '2', ruleId: '24/72' },
  ]);
  // 存量重复审计保留不删：correction_audit 仍 3 行 SLA 告警（含重复 reminder）。
  assert.equal(slaAuditCount(conn), 3);
  conn.close();
});

test('E5 并发原子占位：未提交占位串行化同键竞争，赢家实插、输家不重写审计', (t) => {
  const fx = openFixtureSchema(t, 'slaconc', { schemaFiles: ["control-schema.sql"] });
  upgradeViaBootstrap(fx);
  const connA = new PgConnection(fx.url);
  const connB = new PgConnection(fx.url);
  const key = { correctionId: 'corr-sla-c', action: 'correction.unclaimed.reminder' as const, auditDate: '2026-12-22', attempt: '2', rule: '24/72', createdAt: NOW };
  // A 先占位（未提交，持有唯一索引行锁）。
  connA.exec('BEGIN');
  assert.equal(store.clinicalCorrectionSlaAlertInsertAtomic(connA, key), true);
  // B 同键并发：被 PG 行锁串行化，lock_timeout 到期 55P03——绝不双插。
  connB.exec("SET lock_timeout='200ms'");
  let serialized = false;
  try {
    store.clinicalCorrectionSlaAlertInsertAtomic(connB, key);
  } catch (error) {
    serialized = (error as { code?: string }).code === '55P03';
  }
  assert.equal(serialized, true, '同键并发占位必须被唯一索引行锁串行化（55P03），不得双插');
  // A 提交后 B 重放同键：冲突不实插（false），换新键（attempt 3）才实插（true）。
  connA.exec('COMMIT');
  assert.equal(store.clinicalCorrectionSlaAlertInsertAtomic(connB, key), false);
  assert.equal(store.clinicalCorrectionSlaAlertInsertAtomic(connB, { ...key, attempt: '3' }), true);
  assert.equal(slaAlertCount(connB), 2);
  // 占位不写审计：审计由赢家流程在同一事务内写，账本行数不等于告警行数。
  assert.equal(slaAuditCount(connB), 0);
  connB.exec('RESET lock_timeout');
  connA.close();
  connB.close();
});

test('E5 评估级幂等与重启：重复评估/新连接 intake 只回实际新增，审计不重写；次日周期滚动', (t) => {
  const fx = openFixtureSchema(t, 'slaint', { schemaFiles: ["control-schema.sql"] });
  upgradeViaBootstrap(fx);
  const conn = new PgConnection(fx.url);
  const intake = createCorrectionPgIntake(portOf(conn));
  const corrections: readonly UnclaimedCorrectionInput[] = [
    { correctionId: 'corr-sla-1', projectId: 'P-SLA', createdAt: '2026-12-19T08:00:00.000Z', state: 'CORRECTED', attempt: 2 },
  ];
  const slaConfig = { default: { reminderAfterHours: 24, escalationAfterHours: 72 } };
  // 首评：74h 未认领 → reminder + escalated 各一条，审计与账本各 2 行。
  const first = intake.evaluateUnclaimed({ corrections, slaConfig, now: NOW });
  assert.equal(first.audit.length, 2);
  assert.deepEqual([...first.audit].map((entry) => entry.action).sort(), ['correction.unclaimed.escalated', 'correction.unclaimed.reminder']);
  assert.equal(slaAuditCount(conn), 2);
  assert.equal(slaAlertCount(conn), 2);
  // 同周期重评：冲突只返回实际新增（空），审计不重写。
  const second = intake.evaluateUnclaimed({ corrections, slaConfig, now: NOW });
  assert.equal(second.audit.length, 0);
  assert.equal(slaAuditCount(conn), 2);
  assert.equal(slaAlertCount(conn), 2);
  // 重启（新连接新 intake）：账本持久，同周期仍不重发。
  const conn2 = new PgConnection(fx.url);
  const restarted = createCorrectionPgIntake(portOf(conn2)).evaluateUnclaimed({ corrections, slaConfig, now: NOW });
  assert.equal(restarted.audit.length, 0);
  assert.equal(slaAuditCount(conn2), 2);
  // 次日（audit_date 变化）：周期键滚动，允许新一轮提醒/升级。
  const nextDay = createCorrectionPgIntake(portOf(conn2)).evaluateUnclaimed({
    corrections, slaConfig, now: '2026-12-23T10:00:00.000Z',
  });
  assert.equal(nextDay.audit.length, 2);
  assert.equal(slaAuditCount(conn2), 4);
  assert.equal(slaAlertCount(conn2), 4);
  const nextDate = conn2.prepare(
    "SELECT COUNT(DISTINCT audit_date) AS n FROM correction_audit WHERE action LIKE 'correction.unclaimed.%'",
  ).get() as { n: number | string };
  assert.equal(Number(nextDate.n), 2);
  conn.close();
  conn2.close();
});
