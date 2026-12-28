// L3/L4 真实 PG 集成测试（只写不运行）：纠错事实落账与收件箱去重同一事务、重投确认须先核实
// 事实存在且一致、无事实重复拒、同键异内容冲突、真实事务失败回滚、跨域拒。
// 运行（仓库根，仅隔离自建实例）：node scripts/lib/isolated-pg.cjs node --test packages/platform-knowledge/tests/correction-facts-integration.test.mjs
// 缺 EC_TEST_PG_RUN 一律显式 skip（绝不探测/连接既有实例）；本票不运行 PG。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedPgTarget } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import { PgKnowledgeStore } from '../src/pg/index.ts';
import {
  deliverCorrectionInbox,
  normalizeCorrectionFact,
  CorrectionDeterministicRejection,
  CORRECTION_DELIVERY_FORBIDDEN,
  CORRECTION_FACT_NOT_PERSISTED,
} from '../src/feedback/correction-delivery.ts';
import { CORRECTION_FACT_CONFLICT } from '../src/pg/store/correction-facts.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const SKIP_REASON = '只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const EL09 = join(PACKAGE_ROOT, 'pg', 'migrations', 'el-09-decision-evidence.sql');
const PG_MODULE = join(PACKAGE_ROOT, '..', 'platform-control', 'node_modules', 'pg');

const factPayload = (overrides = {}) => ({
  schemaVersion: 'decision-evidence/v1',
  outboxMessageId: 'correx-de:corr-int-1',
  state: 'PENDING_DELIVERY',
  note: 'correctionId 只证明操作发生，不证明改善',
  idempotencyKey: 'idem-int-1',
  runId: 'run-int-1',
  projectId: 'p-int',
  target: { objectType: 'artifact', businessObjectId: 'art-int', version: 'plan-v7', revision: 2, sha256: 'a'.repeat(64) },
  scope: { edcVersion: 'edc-v1', visitId: 'V1', formId: 'AE', fieldName: 'AE_SEV', condition: '' },
  reasonCode: 'FIELD_VALUE_CORRECTED',
  evidenceDigest: 'b'.repeat(64),
  operatorRef: 'operator:qa-int',
  confirmedAt: '2026-12-22T10:00:00Z',
  ...overrides,
});
const deliveryOf = (payload = factPayload(), extra = {}) => ({
  eventId: payload.outboxMessageId, idempotencyKey: payload.idempotencyKey,
  sourceService: 'platform-control', projectId: payload.projectId, payload, ...extra,
});
const servicePrincipal = { actorId: 'service:platform-control', kind: 'service', orgId: 'acme', region: 'eu' };
const registeredRun = () => ({ context: { orgId: 'acme', region: 'eu', projectId: 'p-int' } });

let store = null;
let connection = null;
let rawsql = null;

function connect() {
  process.env.DECISION_EVIDENCE_V1 = '1';
  const fixture = createFixtureDatabase({ prefix: 'ecpknw_', schemaFiles: [SCHEMA, EL09] });
  connection = fixture.url;
  store = new PgKnowledgeStore({ connectionString: connection, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
  const { Client } = createRequire(join(PACKAGE_ROOT, 'package.json'))(PG_MODULE);
  rawsql = new Client({ connectionString: connection });
}

/** 与 service.ts correctionDeliveryPort 同款鸭子端口：真实 store 方法直连（含 L5 只读核实）。 */
const portOfStore = () => ({
  feedbackInboxApply: (delivery, apply) => store.feedbackInboxApply(delivery, apply),
  recordCorrectionFact: (fact) => store.recordCorrectionFact(fact),
  verifyCorrectionFact: (fact) => store.verifyCorrectionFact(fact),
});

test('L3/L4 集成：落账+同事务+重投确认核实+无事实重复拒+冲突+回滚+跨域拒', { skip: PG_READY ? false : SKIP_REASON }, async () => {
  connect();
  await rawsql.connect();
  try {
    // 1) 正常投递：收件箱 APPLIED 且事实同事务落账，ack effect 恒 NOT_PROVEN。
    const ack = deliverCorrectionInbox(portOfStore(), servicePrincipal, deliveryOf(), { resolveRun: registeredRun });
    assert.deepEqual(ack, {
      eventId: 'correx-de:corr-int-1', idempotencyKey: 'idem-int-1', accepted: true, effect: 'NOT_PROVEN',
    });
    const rows = await rawsql.query("SELECT * FROM knowledge_correction_facts WHERE correction_message_id = 'correx-de:corr-int-1'");
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0].effect, 'NOT_PROVEN');

    // 2) 重投：收件箱只确认（不回调 apply），确认前经幂等落账核实事实存在且一致（duplicate:true）→ accepted+duplicate。
    const replay = deliverCorrectionInbox(portOfStore(), servicePrincipal, deliveryOf(), { resolveRun: registeredRun });
    assert.deepEqual(replay, {
      eventId: 'correx-de:corr-int-1', idempotencyKey: 'idem-int-1', accepted: true, effect: 'NOT_PROVEN', duplicate: true,
    });
    assert.equal((await rawsql.query("SELECT 1 FROM knowledge_correction_facts WHERE correction_message_id = 'correx-de:corr-int-1'")).rows.length, 1);

    // 3) 无事实重复拒（L5）：删除事实行后重投，收件箱行仍 APPLIED 但事实不存在 →
    //    只读核实 MISSING 拒绝确认；连续两次重试都拒绝，绝不写回修补（事实表保持 0 行）。
    await rawsql.query("DELETE FROM knowledge_correction_facts WHERE correction_message_id = 'correx-de:corr-int-1'");
    assert.throws(() => deliverCorrectionInbox(portOfStore(), servicePrincipal, deliveryOf(), { resolveRun: registeredRun }),
      new RegExp(CORRECTION_FACT_NOT_PERSISTED));
    assert.throws(() => deliverCorrectionInbox(portOfStore(), servicePrincipal, deliveryOf(), { resolveRun: registeredRun }),
      new RegExp(CORRECTION_FACT_NOT_PERSISTED));
    assert.equal((await rawsql.query("SELECT 1 FROM knowledge_correction_facts WHERE correction_message_id = 'correx-de:corr-int-1'")).rows.length, 0);
    assert.equal((await rawsql.query("SELECT state FROM feedback_inbox WHERE event_id = 'correx-de:corr-int-1'")).rows[0].state, 'APPLIED');

    // 4) 同键异内容冲突：先重落原事实（上一步为验证重投拒已删行），再以同幂等键不同证据摘要直达 store
    //    → CORRECTION_FACT_CONFLICT，既有行不被覆盖。
    store.recordCorrectionFact(normalizeCorrectionFact(factPayload()));
    const changed = normalizeCorrectionFact(factPayload({ evidenceDigest: 'c'.repeat(64) }));
    assert.throws(() => store.recordCorrectionFact(changed), new RegExp(CORRECTION_FACT_CONFLICT));
    assert.equal((await rawsql.query("SELECT evidence_digest FROM knowledge_correction_facts WHERE correction_message_id = 'correx-de:corr-int-1'")).rows[0].evidence_digest, 'b'.repeat(64));

    // 5) 瞬时失败原样上抛并回滚（收件箱+事实同事务）：apply 抛非业务冲突异常不得永久 REJECTED，重投可重试成功。
    const failing = deliveryOf(factPayload({ outboxMessageId: 'correx-de:corr-fail', idempotencyKey: 'idem-fail' }));
    assert.throws(() => store.feedbackInboxApply(failing, () => { throw new Error('FACT_WRITE_FAILED'); }), /FACT_WRITE_FAILED/);
    assert.equal((await rawsql.query("SELECT 1 FROM feedback_inbox WHERE event_id = 'correx-de:corr-fail'")).rows.length, 0);
    assert.equal((await rawsql.query("SELECT 1 FROM knowledge_correction_facts WHERE correction_message_id = 'correx-de:corr-fail'")).rows.length, 0);
    const retried = store.feedbackInboxApply(failing, (payload) => {
      store.recordCorrectionFact(normalizeCorrectionFact(payload));
    });
    assert.equal(retried.state, 'APPLIED');
    assert.equal(retried.applied, true);
    assert.equal((await rawsql.query("SELECT 1 FROM knowledge_correction_facts WHERE correction_message_id = 'correx-de:corr-fail'")).rows.length, 1);
    assert.equal((await rawsql.query("SELECT state FROM feedback_inbox WHERE event_id = 'correx-de:corr-fail'")).rows[0].state, 'APPLIED');

    // 5b) 受控确定性业务冲突可持久拒绝：apply 抛 CorrectionDeterministicRejection(CORRECTION_FACT_CONFLICT) → REJECTED+错误码，重投不重放。
    const conflictDelivery = deliveryOf(factPayload({ outboxMessageId: 'correx-de:corr-conflict', idempotencyKey: 'idem-conflict' }));
    let conflictApplies = 0;
    const conflictRejected = store.feedbackInboxApply(conflictDelivery, () => {
      conflictApplies += 1;
      throw new CorrectionDeterministicRejection(CORRECTION_FACT_CONFLICT);
    });
    assert.equal(conflictRejected.state, 'REJECTED');
    assert.equal(conflictRejected.errorCode, CORRECTION_FACT_CONFLICT);
    const conflictAgain = store.feedbackInboxApply(conflictDelivery, () => { conflictApplies += 1; });
    assert.equal(conflictAgain.state, 'REJECTED');
    assert.equal(conflictAgain.errorCode, CORRECTION_FACT_CONFLICT);
    assert.equal(conflictApplies, 1);
    assert.equal((await rawsql.query("SELECT 1 FROM knowledge_correction_facts WHERE correction_message_id = 'correx-de:corr-conflict'")).rows.length, 0);
    assert.equal((await rawsql.query("SELECT state, error_code FROM feedback_inbox WHERE event_id = 'correx-de:corr-conflict'")).rows[0].state, 'REJECTED');

    // 5c) 同名普通异常（非受控类型，模拟存储异常 message 偶然同名）→ 不得持久拒绝：原样上抛回滚，重投可完成。
    const sameNameDelivery = deliveryOf(factPayload({ outboxMessageId: 'correx-de:corr-samename', idempotencyKey: 'idem-samename' }));
    assert.throws(() => store.feedbackInboxApply(sameNameDelivery, () => { throw new Error(CORRECTION_FACT_CONFLICT); }),
      new RegExp(CORRECTION_FACT_CONFLICT));
    assert.equal((await rawsql.query("SELECT 1 FROM feedback_inbox WHERE event_id = 'correx-de:corr-samename'")).rows.length, 0);
    const sameNameRetried = store.feedbackInboxApply(sameNameDelivery, (payload) => {
      store.recordCorrectionFact(normalizeCorrectionFact(payload));
    });
    assert.equal(sameNameRetried.state, 'APPLIED');
    assert.equal((await rawsql.query("SELECT 1 FROM knowledge_correction_facts WHERE correction_message_id = 'correx-de:corr-samename'")).rows.length, 1);

    // 6) 跨域拒：权威登记租户不符 → FORBIDDEN，不写收件箱、不落事实。
    const foreign = deliveryOf(factPayload({ outboxMessageId: 'correx-de:corr-foreign', idempotencyKey: 'idem-foreign' }));
    assert.throws(() => deliverCorrectionInbox(portOfStore(), servicePrincipal, foreign, {
      resolveRun: () => ({ context: { orgId: 'other', region: 'eu', projectId: 'p-int' } }),
    }), new RegExp(CORRECTION_DELIVERY_FORBIDDEN));
    assert.equal((await rawsql.query("SELECT 1 FROM feedback_inbox WHERE event_id = 'correx-de:corr-foreign'")).rows.length, 0);
  } finally {
    await rawsql.end().catch(() => undefined);
    store?.close?.();
  }
});
