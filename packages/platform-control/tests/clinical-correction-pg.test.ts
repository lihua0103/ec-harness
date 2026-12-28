/** EL-11 临床纠错 PG 持久化定点回归（架构基础层，连隔离 PG 本例专属 schema）：
 *  真实执行 pg/migrations/el-11-clinical-corrections.sql（证明 DDL 真实迁移加载与部分缺表缺列
 *  旧库补齐），覆盖总监返工 CR01-04：
 *  - CR01 同键同人同预览：已确认后重放仍返回原回执（幂等在锁内前置）；同键异人/异预览
 *    IDEMPOTENCY_KEY_REUSED；换新键重确认同一预览 CORRECTION_CONFLICT；
 *  - CR03 outbox 租约：认领铸一次性 claim_token，同 owner 续租换 token 后旧 token 的
 *    complete/retry 迟到拒绝；attempts 只计实际失败，第 5 次失败进 DEAD；
 *  - CR04 claims/SLA/重开持久化：register/reopen 落 correction_claims 与 correction_audit，
 *    unclaimedView 重启（新连接）后仍可评；
 *  - 确认单事务四写（correction+receipt+audit+outbox PENDING）；decisionEvidenceRef=message_id；
 *    换版确认 CORRECTION_CONFLICT；效果视图恒标未证明改善。
 *  合成数据，无真实业务数据。隔离 PG 不可用整段 skip（skip 已定结论，不改判测试结果）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PgConnection } from '../src/pg/pg-connection.js';
import { openFixtureSchema } from './pg-fixture.js';
import * as store from '../src/pg/store/clinical-corrections.js';
import {
  createCorrectionPgLedger,
  createCorrectionPgIntake,
  type ClinicalCorrectionPgStorePort,
} from '../src/learning/correction-pg.js';
import { drainClinicalCorrectionDecisionOutbox, type CorrectionDecisionOutboxPort } from '../src/learning/correction-outbox.js';
import { PlatformError } from '../src/registry.js';
import { ensureControlStoreSchemaForCheck } from '../src/store.js';
import type { ControlStoreTarget } from '../src/pg/control-store-target.js';


const NOW = '2026-12-22T10:00:00.000Z';
const SHA = (c: string): string => (c.repeat(64)).slice(0, 64);

/** r4：EL-11 升级一律走真实 bootstrap 闸门（PlatformStore 首启同款 ensureControlSchema 路径），
 *  测试不直 exec 迁移文本当验收。 */
function upgradeViaBootstrap(fx: { url: string; schema: string }): void {
  const target: ControlStoreTarget = { database: "", connectionString: fx.url, schema: fx.schema, explicit: false };
  ensureControlStoreSchemaForCheck(target);
}

/** 与 PgPlatformStore 同合同的连接级端口替身（确认四写与重开包同一事务）。 */
function portOf(conn: PgConnection): ClinicalCorrectionPgStorePort & CorrectionDecisionOutboxPort {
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
    clinicalCorrectionDecisionOutboxClaim: (nowIso, limit, ttl, ownerRef) =>
      store.clinicalCorrectionDecisionOutboxClaim(conn, nowIso, limit, ttl, ownerRef),
    clinicalCorrectionDecisionOutboxComplete: (messageId, claimedBy, claimToken) => store.clinicalCorrectionDecisionOutboxComplete(conn, messageId, claimedBy, claimToken),
    clinicalCorrectionDecisionOutboxRetry: (messageId, claimedBy, claimToken, error, nextAttemptAt) => store.clinicalCorrectionDecisionOutboxRetry(conn, messageId, claimedBy, claimToken, error, nextAttemptAt),
    clinicalCorrectionDecisionOutboxCounts: () => store.clinicalCorrectionDecisionOutboxCounts(conn),
  };
}

const operator = (projectId: string, actorId = 'op-pg-1') => ({ kind: 'operator', actorId, projectId, authorized: true } as const);

const previewInput = (overrides: { sha?: string; revision?: number; condition?: string; projectId?: string } = {}) => ({
  operator: operator(overrides.projectId ?? 'P-PG'),
  target: {
    projectId: overrides.projectId ?? 'P-PG', planVersion: 'plan-9.1', edcVersion: 'edc-1', visitId: 'V1', formId: 'F1',
    fieldName: 'AGE', condition: overrides.condition ?? 'AGE >= 18',
    artifactId: 'rules.xlsx', sha256: overrides.sha ?? SHA('a'), revision: overrides.revision ?? 3,
  },
  change: { before: '18', after: '19' },
  reasonCode: 'PROTOCOL',
  evidenceDigest: SHA('b'),
  runId: 'run-pg-1',
  now: NOW,
});

const assertErrorCode = (fn: () => unknown, code: string): void => {
  try {
    fn();
  } catch (error) {
    if (error instanceof PlatformError && error.code === code) return;
    throw new Error(`expected PlatformError ${code}, got: ${String(error)}`);
  }
  throw new Error(`expected PlatformError ${code}, but nothing thrown`);
};

test('EL-11 PG 迁移部分缺表缺列旧库补齐：旧 4 表库重放补全 7 表，缺 claim_token 列重放补列', (t) => {
  const fx = openFixtureSchema(t, "correxold", { schemaFiles: ["control-schema.sql"] });
const url = fx.url;
  const conn = new PgConnection(url);
  // 旧试图：只有前 4 表（无 previews/target_versions/decision_outbox），且 correction_decision_outbox
  // 为缺 claim_token 的旧形状——模拟部分缺表缺列旧库。
  conn.exec(`
    CREATE TABLE IF NOT EXISTS clinical_corrections (correction_id TEXT PRIMARY KEY, preview_id TEXT NOT NULL, project_id TEXT NOT NULL, plan_version TEXT NOT NULL, edc_version TEXT NOT NULL, visit_id TEXT NOT NULL, form_id TEXT NOT NULL, field_name TEXT NOT NULL, condition_text TEXT NOT NULL, before_type TEXT NOT NULL, after_type TEXT NOT NULL, reason_code TEXT NOT NULL, artifact_id TEXT NOT NULL, artifact_sha256 TEXT NOT NULL, target_revision BIGINT NOT NULL, evidence_digest TEXT NOT NULL, decision_evidence_ref TEXT NOT NULL, operator_ref TEXT NOT NULL, state TEXT NOT NULL, effect TEXT NOT NULL, confirmed_at TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS correction_claims (claim_id TEXT PRIMARY KEY, correction_id TEXT NOT NULL, attempt_no INTEGER NOT NULL, claim_state TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE (correction_id, attempt_no));
    CREATE TABLE IF NOT EXISTS correction_audit (audit_id TEXT PRIMARY KEY, action TEXT NOT NULL, project_id TEXT NOT NULL, operator_ref TEXT NOT NULL, audit_date TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS correction_receipts (receipt_id TEXT PRIMARY KEY, correction_id TEXT NOT NULL, preview_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS correction_decision_outbox (message_id TEXT PRIMARY KEY, correction_id TEXT NOT NULL, receipt_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  `);
  // 全量迁移重放：补齐缺表 + ALTER ADD COLUMN IF NOT EXISTS 补缺列，全部幂等。
  // 真实 bootstrap 升级（闸门见 controlMigrationsUpToDate：表+关键列/约束）。
  upgradeViaBootstrap(fx);
  const tables = conn.prepare(
    "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('clinical_corrections','correction_claims','correction_audit','correction_receipts','correction_previews','correction_target_versions','correction_decision_outbox')",
  ).get() as { n: number };
  assert.equal(Number(tables.n), 7);
  const column = conn.prepare(
    "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='correction_decision_outbox' AND column_name='claim_token'",
  ).get() as { n: number };
  assert.equal(Number(column.n), 1);
  conn.close();
});

test('EL-11 PG：CR01 同键同人同预览原回执（已确认后重放）、异人/异预览拒、换版拒、单事务四写、重启可查', async (t) => {
  const fx = openFixtureSchema(t, "correxpg", { schemaFiles: ["control-schema.sql"] });
const url = fx.url;
  const conn = new PgConnection(url);
  // r4：EL-11 经真实 bootstrap 升级路径（PlatformStore 首启闸门）重放补齐，不直 exec 迁移文本当验收。
  upgradeViaBootstrap(fx);
  const ledger = createCorrectionPgLedger(portOf(conn), { enabled: () => true });

  const preview = ledger.createCorrectionPreview(previewInput());
  assert.equal(preview.status, 'READY');
  if (preview.status !== 'READY') return;
  assert.equal(ledger.previewRunId?.(preview.previewId), 'run-pg-1');
  const confirmInput = { previewId: preview.previewId, operator: operator('P-PG'), idempotencyKey: 'idem-pg-1', now: NOW };

  // 确认：四写同事务，evidenceRef 真实指向 outbox PENDING 行。
  const result = ledger.confirmCorrection(confirmInput);
  assert.equal(result.duplicate, false);
  assert.match(result.decisionEvidenceRef, /^correx-de:corr-[0-9a-f-]{36}$/);
  const outboxRow = conn.prepare('SELECT * FROM correction_decision_outbox WHERE correction_id=?').get(result.correctionId) as Record<string, unknown>;
  assert.equal(String(outboxRow.message_id), result.decisionEvidenceRef);
  assert.equal(String(outboxRow.state), 'PENDING');
  assert.equal(conn.prepare('SELECT COUNT(*) AS n FROM clinical_corrections').get()?.n, 1);
  assert.equal(conn.prepare('SELECT COUNT(*) AS n FROM correction_receipts').get()?.n, 1);
  assert.equal(conn.prepare("SELECT COUNT(*) AS n FROM correction_audit WHERE action='correction.confirmed'").get()?.n, 1);

  // CR01：同键同人同预览重放——已确认后仍返回原回执不新增（幂等查重在「一预览一确认」之前）。
  const replay = ledger.confirmCorrection(confirmInput);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.receiptId, result.receiptId);
  assert.equal(replay.correctionId, result.correctionId);
  assert.equal(conn.prepare('SELECT COUNT(*) AS n FROM correction_receipts').get()?.n, 1);

  // CR01：同键异人拒；同键异预览拒；已确认预览换新键拒。
  assertErrorCode(() => ledger.confirmCorrection({ ...confirmInput, operator: operator('P-PG', 'op-pg-2') }), 'IDEMPOTENCY_KEY_REUSED');
  const p2 = ledger.createCorrectionPreview(previewInput({ condition: 'AGE >= 21' }));
  if (p2.status !== 'READY') return;
  assertErrorCode(() => ledger.confirmCorrection({ ...confirmInput, previewId: p2.previewId }), 'IDEMPOTENCY_KEY_REUSED');
  assertErrorCode(() => ledger.confirmCorrection({ previewId: preview.previewId, operator: operator('P-PG'), idempotencyKey: 'idem-pg-2', now: NOW }), 'CORRECTION_CONFLICT');

  // 换版拒：目标版本登记到 revision 4 后，锁定 revision 3 的旧预览确认 CORRECTION_CONFLICT。
  ledger.setTargetVersion({
    projectId: 'P-PG', planVersion: 'plan-9.1', edcVersion: 'edc-1', visitId: 'V1', formId: 'F1',
    fieldName: 'AGE', artifactId: 'rules.xlsx',
  }, { revision: 4, artifactSha256: SHA('a') });
  const stale = ledger.createCorrectionPreview(previewInput({ revision: 3 }));
  if (stale.status !== 'READY') return;
  assertErrorCode(() => ledger.confirmCorrection({ previewId: stale.previewId, operator: operator('P-PG'), idempotencyKey: 'idem-pg-3', now: NOW }), 'CORRECTION_CONFLICT');

  // CR02 项目隔离（存储面）：P2 项目在 P-PG 效果视图为 0 行。
  const p2LedgerPreview = ledger.createCorrectionPreview(previewInput({ projectId: 'P2', condition: 'AGE >= 40' }));
  if (p2LedgerPreview.status === 'READY') {
    ledger.confirmCorrection({ previewId: p2LedgerPreview.previewId, operator: operator('P2'), idempotencyKey: 'idem-pg-4', now: NOW });
  }
  const effectPg = ledger.effectView().filter((row) => row.projectId === 'P-PG');
  assert.equal(effectPg.length, 1);
  assert.equal(effectPg[0]?.effectNotProven, true);
  assert.equal(effectPg[0]?.effectLabel, '操作已确认、未证明改善');

  // 重启可查：新连接同库，纠错/回执/效果视图/run 绑定仍在。
  const conn2 = new PgConnection(url);
  const ledger2 = createCorrectionPgLedger(portOf(conn2), { enabled: () => true });
  assert.equal(ledger2.getCorrection(result.correctionId)?.correctionId, result.correctionId);
  assert.equal(ledger2.getReceipt(result.receiptId)?.receiptId, result.receiptId);
  assert.equal(ledger2.previewRunId?.(preview.previewId), 'run-pg-1');
  assert.equal(ledger2.effectView().length, 2);
  conn2.close();
  conn.close();
});

test('EL-11 PG：CR03 租约 token 防迟到（同 owner 续租后旧 token 拒）、五次实际失败进 DEAD', async (t) => {
  const fx = openFixtureSchema(t, "correxob", { schemaFiles: ["control-schema.sql"] });
const url = fx.url;
  const conn = new PgConnection(url);
  // r4：EL-11 经真实 bootstrap 升级路径（PlatformStore 首启闸门）重放补齐，不直 exec 迁移文本当验收。
  upgradeViaBootstrap(fx);
  const port = portOf(conn);
  const ledger = createCorrectionPgLedger(port, { enabled: () => true });

  const preview = ledger.createCorrectionPreview(previewInput());
  if (preview.status !== 'READY') return;
  ledger.confirmCorrection({ previewId: preview.previewId, operator: operator('P-PG'), idempotencyKey: 'idem-ob-1', now: NOW });

  // 未装配 deliver：只如实返回真实 pending，不伪造投递成功。
  const idle = await drainClinicalCorrectionDecisionOutbox(port, { now: new Date(NOW) });
  assert.equal(idle.deliverConfigured, false);
  assert.equal(idle.pending, 1);
  assert.equal(idle.delivered, 0);

  // 第一次认领（token1）→ 租约过期回池 → 同 owner 第二次认领（新 token2）：
  // 旧 token1 的 complete/retry 一律迟到拒绝，不覆盖新租约。持有者由认领时落行（ownerRef）。
  const claim1 = port.clinicalCorrectionDecisionOutboxClaim(NOW, 10, 60_000, 'op-pg-1');
  assert.equal(claim1.length, 1);
  assert.equal(claim1[0]!.claimedBy, 'op-pg-1');
  const token1 = claim1[0]!.claimToken!;
  const later = '2026-12-22T10:05:00.000Z';
  const claim2 = port.clinicalCorrectionDecisionOutboxClaim(later, 10, 60_000, 'op-pg-1');
  assert.equal(claim2.length, 1);
  const token2 = claim2[0]!.claimToken!;
  assert.notEqual(token1, token2);
  assertErrorCode(() => port.clinicalCorrectionDecisionOutboxComplete(claim2[0]!.messageId, 'op-pg-1', token1), 'CORRECTION_OUTBOX_LATE_RECEIPT');
  assertErrorCode(() => port.clinicalCorrectionDecisionOutboxRetry(claim2[0]!.messageId, 'op-pg-1', token1, 'stale', NOW), 'CORRECTION_OUTBOX_LATE_RECEIPT');
  // 新 token 正常投递完成。
  port.clinicalCorrectionDecisionOutboxComplete(claim2[0]!.messageId, 'op-pg-1', token2);
  assert.deepEqual(port.clinicalCorrectionDecisionOutboxCounts(), { pending: 0, delivered: 1, dead: 0 });

  // 五次实际失败进 DEAD：attempts 只在 retry（真实失败）递增，泵第 5 次失败后转 DEAD 不静默丢。
  const p3 = ledger.createCorrectionPreview(previewInput({ condition: 'AGE >= 65' }));
  if (p3.status !== 'READY') return;
  ledger.confirmCorrection({ previewId: p3.previewId, operator: operator('P-PG'), idempotencyKey: 'idem-ob-3', now: NOW });
  for (let i = 0; i < 5; i += 1) {
    const step = await drainClinicalCorrectionDecisionOutbox(port, {
      deliver: () => { throw new Error('pk unreachable'); },
      // 步长 10 分钟大于当轮退避（60s×2^n），保证每轮都到期可认领、逐次真实失败（与内存台账 CR03 同口径）。
      now: new Date(Date.parse(NOW) + i * 600_000),
      operatorRef: 'op-pg-1',
    });
    assert.equal(step.deliverConfigured, true);
    assert.equal(step.delivered, 0);
  }
  const counts = port.clinicalCorrectionDecisionOutboxCounts();
  assert.deepEqual(counts, { pending: 0, delivered: 1, dead: 1 });
  const deadRow = conn.prepare("SELECT attempts, last_error FROM correction_decision_outbox WHERE state='DEAD'").get() as Record<string, unknown>;
  assert.equal(Number(deadRow.attempts), 5);
  // EL11O1：原始错误文本不外泄（含任意 message/令牌）——非受控投递错误一律收敛为固定受控码。
  assert.equal(String(deadRow.last_error), 'DELIVERY_FAILED');
  conn.close();
});

test('EL-11 PG：CR04 claims/SLA/重开持久化——register/reopen 落库、审计回放、重启（新连接）视图可评', async (t) => {
  const fx = openFixtureSchema(t, "correxsl", { schemaFiles: ["control-schema.sql"] });
const url = fx.url;
  const conn = new PgConnection(url);
  // r4：EL-11 经真实 bootstrap 升级路径（PlatformStore 首启闸门）重放补齐，不直 exec 迁移文本当验收。
  upgradeViaBootstrap(fx);
  const port = portOf(conn);
  const ledger = createCorrectionPgLedger(port, { enabled: () => true });
  const intake = createCorrectionPgIntake(port, { enabled: () => true });

  const preview = ledger.createCorrectionPreview(previewInput());
  if (preview.status !== 'READY') return;
  const confirmed = ledger.confirmCorrection({ previewId: preview.previewId, operator: operator('P-PG'), idempotencyKey: 'idem-sla-1', now: NOW });
  // 确认后登记认领（attempt_no=1 UNCLAIMED 持久）。
  intake.registerCorrections([{ correctionId: confirmed.correctionId, projectId: 'P-PG', createdAt: NOW }]);
  assert.equal(conn.prepare('SELECT COUNT(*) AS n FROM correction_claims').get()?.n, 1);
  assert.deepEqual(intake.attemptsOf(confirmed.correctionId).map((a) => a.kind), ['ORIGINAL']);

  // 未配 SLA：列入积压清单不静默丢弃；评估审计（reminder/escalated）持久化后可回放。
  const backlogEval = intake.evaluateUnclaimed({ corrections: intake.unclaimedView!(), now: NOW });
  assert.equal(backlogEval.backlog.length, 1);
  assert.equal(backlogEval.backlog[0]?.reason, 'SLA_NOT_CONFIGURED');
  const slaEval = intake.evaluateUnclaimed({
    corrections: intake.unclaimedView!(),
    slaConfig: { default: { reminderAfterHours: 0, escalationAfterHours: 1 } },
    now: '2026-12-23T00:00:00.000Z',
  });
  assert.equal(slaEval.reminders.length, 1);
  assert.equal(slaEval.escalations.length, 1);
  // r4 重复轮询：同 attempt 同规则同周期不重写——评估仍如实报告，但不新增审计行。
  const again = intake.evaluateUnclaimed({
    corrections: intake.unclaimedView!(),
    slaConfig: { default: { reminderAfterHours: 0, escalationAfterHours: 1 } },
    now: '2026-12-23T06:00:00.000Z',
  });
  assert.equal(again.reminders.length, 1);
  assert.equal(again.audit.length, 0);
  assert.equal(conn.prepare("SELECT COUNT(*) AS n FROM correction_audit WHERE action LIKE 'correction.unclaimed.%'").get()?.n, 2);
  // 按项目最小范围：空授权行（无本项目纠错）→ 无提醒，不误伤他项目。
  const scoped = intake.evaluateUnclaimed({
    corrections: [],
    slaConfig: { default: { reminderAfterHours: 0, escalationAfterHours: 1 } },
    now: '2026-12-23T06:00:00.000Z',
  });
  assert.deepEqual(scoped.reminders, []);
  assert.equal(conn.prepare("SELECT COUNT(*) AS n FROM correction_audit WHERE action LIKE 'correction.unclaimed.%'").get()?.n, 2);

  // 人工带理由重开：新 attempt 只增不覆盖，审计落 correction.reopened，旧记录保留。
  const reopen = intake.reopenCorrection({
    correctionId: confirmed.correctionId, operator: operator('P-PG'), reason: '人工核实需重开', now: '2026-12-23T01:00:00.000Z',
  });
  assert.equal(reopen.state, 'REOPENED');
  assert.equal(reopen.attempt, 2);
  assert.equal(reopen.previousAttempt, 1);
  assert.deepEqual(intake.attemptsOf(confirmed.correctionId).map((a) => a.kind), ['ORIGINAL', 'REOPENED']);
  assert.equal(conn.prepare("SELECT COUNT(*) AS n FROM correction_audit WHERE action='correction.reopened'").get()?.n, 1);
  assert.ok(intake.auditRecords().some((row) => row.action === 'correction.reopened' && row.reason === '人工核实需重开'));

  // 重启可恢复：新连接重开 PG 台账，unclaimedView/审计/尝试仍可评（重开后仍列 SLA 提醒）。
  const conn2 = new PgConnection(url);
  const intake2 = createCorrectionPgIntake(portOf(conn2), { enabled: () => true });
  assert.equal(intake2.unclaimedView!().length, 1);
  assert.equal(intake2.attemptsOf(confirmed.correctionId).length, 2);
  const reopened = intake2.evaluateUnclaimed({
    corrections: intake2.unclaimedView!(),
    slaConfig: { default: { reminderAfterHours: 0, escalationAfterHours: 1 } },
    now: '2026-12-23T02:00:00.000Z',
  });
  assert.equal(reopened.reminders.length, 1);
  // 模型/插件/跨项目/缺理由重开被拒。
  assertErrorCode(() => intake2.reopenCorrection({ correctionId: confirmed.correctionId, operator: { kind: 'model', authorized: true, projectId: 'P-PG', actorId: 'm1' } as never, reason: 'x', now: NOW }), 'CORRECTION_SCOPE_ACCESS_DENIED');
  conn2.close();
  conn.close();
});
