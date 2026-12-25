// L3/EL-11 自检：纠错事实 PG 存储层（pg/store/correction-facts.ts）与默认 store 签名对接。
// PG 只写不跑：用注入的内存假 PgKnowledgeConn 验证落账/重放/异内容冲突/封闭校验/事实缺失；
// 不连接真实 PG、不起服务、不发外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import { recordCorrectionFact, correctionFactGet, verifyCorrectionFact, CORRECTION_FACT_CONFLICT } from '../src/pg/store/correction-facts.ts';
import { PgKnowledgeStore } from '../src/pg/pg-knowledge-store.ts';
import { KnowledgeStore } from '../src/store.ts';
import { CORRECTION_FACT_INVALID } from '../src/feedback/correction-delivery.ts';

const factOf = (overrides = {}) => ({
  correctionMessageId: 'correx-de:corr-1',
  idempotencyKey: 'idem-1',
  runId: 'run-1',
  projectId: 'p1',
  target: { objectType: 'artifact', businessObjectId: 'art-1', version: 'plan-v7', revision: 2, sha256: 'a'.repeat(64) },
  scope: { edcVersion: 'edc-v1', visitId: 'V1', formId: 'AE', fieldName: 'AE_SEV', condition: '' },
  reasonCode: 'FIELD_VALUE_CORRECTED',
  evidenceDigest: 'b'.repeat(64),
  operatorRef: 'operator:qa1',
  confirmedAt: '2026-12-22T10:00:00Z',
  effect: 'NOT_PROVEN',
  ...overrides,
});

/** 内存假连接：只认本模块发出的 SQL，覆盖 SELECT(FOR UPDATE)/INSERT 与事务直通。 */
const makeConn = () => {
  const rows = [];
  const conn = {
    auditRetryLimit: 0,
    query(sql, params = []) {
      if (/^SELECT \* FROM knowledge_correction_facts WHERE correction_message_id = \? OR idempotency_key = \?/.test(sql)) {
        return rows.filter((row) => row.correction_message_id === params[0] || row.idempotency_key === params[1])
          .map((row) => ({ ...row }));
      }
      const single = sql.match(/^SELECT \* FROM knowledge_correction_facts WHERE (correction_message_id|idempotency_key) = \?$/);
      if (single) return rows.filter((row) => row[single[1]] === params[0]).map((row) => ({ ...row }));
      throw new Error(`UNEXPECTED_QUERY:${sql}`);
    },
    execute(sql, params = []) {
      if (/^INSERT INTO knowledge_correction_facts\(/.test(sql)) {
        rows.push({
          correction_message_id: params[0], idempotency_key: params[1], run_id: params[2], project_id: params[3],
          target_object_type: params[4], target_business_object_id: params[5], target_version: params[6],
          target_revision: params[7], target_sha256: params[8], scope: params[9], reason_code: params[10],
          evidence_digest: params[11], operator_ref: params[12], confirmed_at: params[13], effect: params[14],
        });
        return 1;
      }
      throw new Error(`UNEXPECTED_EXECUTE:${sql}`);
    },
    transaction(action) { return action(); },
  };
  return { conn, rows };
};

test('L3：真实默认 store 签名对接——PgKnowledgeStore/KnowledgeStore 原型具 recordCorrectionFact 与 feedbackInboxApply', () => {
  assert.equal(typeof PgKnowledgeStore.prototype.recordCorrectionFact, 'function');
  assert.equal(typeof KnowledgeStore.prototype.recordCorrectionFact, 'function');
  assert.equal(typeof PgKnowledgeStore.prototype.feedbackInboxApply, 'function');
  // 方法体在真实调用时是同一 store 函数（签名长度一致：单参 input）。
  assert.equal(PgKnowledgeStore.prototype.recordCorrectionFact.length, 1);
});

test('L3：落账后重放不重复——同消息/幂等键同内容返回原记录 duplicate:true，仅存一行', () => {
  const { conn, rows } = makeConn();
  const first = recordCorrectionFact(conn, factOf());
  assert.equal(first.duplicate, false);
  assert.equal(first.record.effect, 'NOT_PROVEN');
  assert.equal(rows.length, 1);
  const replay = recordCorrectionFact(conn, factOf());
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.record, first.record);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].scope, '{"condition":"","edcVersion":"edc-v1","fieldName":"AE_SEV","formId":"AE","visitId":"V1"}');
  assert.equal(rows[0].effect, 'NOT_PROVEN');
});

test('L3：同键异内容/跨项目冲突拒绝——CORRECTION_FACT_CONFLICT 且不覆盖既有行', () => {
  const { conn, rows } = makeConn();
  recordCorrectionFact(conn, factOf());
  // 同幂等键但证据摘要不同（异内容）→ 冲突。
  assert.throws(() => recordCorrectionFact(conn, factOf({ evidenceDigest: 'c'.repeat(64) })), new RegExp(CORRECTION_FACT_CONFLICT));
  // 同幂等键跨项目 → 冲突（不把项目 A 的事实挪到项目 B）。
  assert.throws(() => recordCorrectionFact(conn, factOf({ projectId: 'p2' })), new RegExp(CORRECTION_FACT_CONFLICT));
  // 同消息 id 换幂等键 → 冲突。
  assert.throws(() => recordCorrectionFact(conn, factOf({ idempotencyKey: 'idem-other' })), new RegExp(CORRECTION_FACT_CONFLICT));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].evidence_digest, 'b'.repeat(64));
  assert.equal(rows[0].project_id, 'p1');
});

test('L3：封闭校验——缺字段/未知键/带决定字段/非 NOT_PROVEN effect/非法目标一律 CORRECTION_FACT_INVALID', () => {
  const { conn, rows } = makeConn();
  assert.throws(() => recordCorrectionFact(conn, { ...factOf(), decision: 'ADOPTED' }), new RegExp(CORRECTION_FACT_INVALID));
  assert.throws(() => recordCorrectionFact(conn, { ...factOf(), knowledgeRef: { entryId: 'k1' } }), new RegExp(CORRECTION_FACT_INVALID));
  assert.throws(() => recordCorrectionFact(conn, factOf({ effect: 'ADOPTED' })), new RegExp(CORRECTION_FACT_INVALID));
  assert.throws(() => recordCorrectionFact(conn, factOf({ target: { ...factOf().target, revision: 0 } })), new RegExp(CORRECTION_FACT_INVALID));
  assert.throws(() => recordCorrectionFact(conn, { ...factOf(), scope: undefined }), new RegExp(CORRECTION_FACT_INVALID));
  assert.equal(rows.length, 0);
});

test('L3：事实缺失可辨——correctionFactGet 未命中返回 undefined，命中返回落账事实', () => {
  const { conn } = makeConn();
  assert.equal(correctionFactGet(conn, { correctionMessageId: 'correx-de:corr-1' }), undefined);
  recordCorrectionFact(conn, factOf());
  assert.deepEqual(correctionFactGet(conn, { correctionMessageId: 'correx-de:corr-1' }), factOf());
  assert.deepEqual(correctionFactGet(conn, { idempotencyKey: 'idem-1' }), factOf());
  assert.equal(correctionFactGet(conn, {}), undefined);
});

test('L3：写入失败不吞错——execute 抛错原样上抛（由收件箱事务回滚/记拒绝，不伪成功）', () => {
  const { conn } = makeConn();
  conn.execute = () => { throw new Error('WRITE_FAILED'); };
  assert.throws(() => recordCorrectionFact(conn, factOf()), /WRITE_FAILED/);
});

test('L5：只读核实 verifyCorrectionFact——缺行/命中/内容不符，全程不写（execute 调用=0）', () => {
  const { conn } = makeConn();
  let executeCalls = 0;
  const origExecute = conn.execute;
  conn.execute = (...args) => { executeCalls += 1; return origExecute(...args); };
  // 缺行 → verified:false reason MISSING，零写入（绝不写回修补）。
  assert.deepEqual(verifyCorrectionFact(conn, factOf()), { verified: false, reason: 'MISSING' });
  assert.equal(executeCalls, 0);
  // 真实落账一次（INSERT=1）后：命中且内容一致 → verified:true 原记录，仍零写入。
  recordCorrectionFact(conn, factOf());
  assert.equal(executeCalls, 1);
  const ok = verifyCorrectionFact(conn, factOf());
  assert.equal(ok.verified, true);
  assert.deepEqual(ok.record, factOf());
  // 同键异内容 → CONTENT_MISMATCH，仍零写入。
  assert.deepEqual(verifyCorrectionFact(conn, factOf({ evidenceDigest: 'c'.repeat(64) })), { verified: false, reason: 'CONTENT_MISMATCH' });
  assert.equal(executeCalls, 1);
  // 非法事实形状 → CORRECTION_FACT_INVALID（不进入查询/写入）。
  assert.throws(() => verifyCorrectionFact(conn, { ...factOf(), decision: 'ADOPTED' }), new RegExp(CORRECTION_FACT_INVALID));
  assert.equal(executeCalls, 1);
});

test('L7：同义异序稳定指纹——scope 嵌套键重排/旧版 JSON 顺序/jsonb 回读均不误判冲突', () => {
  const { conn, rows } = makeConn();
  const nestedA = { edcVersion: 'edc-v1', visitId: 'V1', formId: 'AE', fieldName: 'AE_SEV',
    condition: { all: [{ field: 'AE_YN', op: '=', value: 'Y' }], any: [] } };
  const nestedB = { condition: { any: [], all: [{ value: 'Y', op: '=', field: 'AE_YN' }] },
    fieldName: 'AE_SEV', formId: 'AE', visitId: 'V1', edcVersion: 'edc-v1' };
  const first = recordCorrectionFact(conn, factOf({ scope: nestedA }));
  assert.equal(first.duplicate, false);
  assert.equal(rows[0].scope, '{"condition":{"all":[{"field":"AE_YN","op":"=","value":"Y"}],"any":[]},"edcVersion":"edc-v1","fieldName":"AE_SEV","formId":"AE","visitId":"V1"}');
  assert.equal(recordCorrectionFact(conn, factOf({ scope: nestedB })).duplicate, true);
  assert.equal(rows.length, 1);
  // 旧事实兼容：旧版 JSON.stringify 落库（原始插入键序字符串）仍能同义命中。
  rows[0].scope = JSON.stringify(nestedA);
  assert.equal(recordCorrectionFact(conn, factOf({ scope: nestedB })).duplicate, true);
  assert.equal(verifyCorrectionFact(conn, factOf({ scope: nestedB })).verified, true);
  // jsonb 回读键重排（字符串/已解析对象两种形态）指纹一致。
  rows[0].scope = JSON.stringify(nestedB);
  assert.equal(verifyCorrectionFact(conn, factOf({ scope: nestedA })).verified, true);
  rows[0].scope = { ...nestedB };
  assert.equal(recordCorrectionFact(conn, factOf({ scope: nestedA })).duplicate, true);
});

test('L7：异值冲突与数组保序——重排键但值不同/数组异序一律冲突，不覆盖既有行', () => {
  const { conn, rows } = makeConn();
  const baseScope = { condition: { any: ['a', 'b'], all: [{ field: 'F', op: '=', value: 'Y' }] }, fieldName: 'AE_SEV' };
  recordCorrectionFact(conn, factOf({ scope: baseScope }));
  // 键序重排但嵌套值不同 → 冲突，不覆盖既有行。
  assert.throws(() => recordCorrectionFact(conn, factOf({ scope: { fieldName: 'AE_SEV', condition: { all: [{ value: 'N', op: '=', field: 'F' }], any: ['a', 'b'] } } })),
    new RegExp(CORRECTION_FACT_CONFLICT));
  // 数组顺序参与比较：同元素异序按异值冲突（不排序数组）。
  assert.throws(() => recordCorrectionFact(conn, factOf({ scope: { condition: { any: ['b', 'a'], all: [{ field: 'F', op: '=', value: 'Y' }] }, fieldName: 'AE_SEV' } })),
    new RegExp(CORRECTION_FACT_CONFLICT));
  assert.equal(rows.length, 1);
  assert.equal(verifyCorrectionFact(conn, factOf({ scope: { fieldName: 'AE_SEV', condition: { all: [{ value: 'Y', op: '=', field: 'F' }], any: ['a', 'b'] } } })).verified, true);
  assert.deepEqual(verifyCorrectionFact(conn, factOf({ scope: { condition: { any: ['b', 'a'], all: [{ field: 'F', op: '=', value: 'Y' }] }, fieldName: 'AE_SEV' } })),
    { verified: false, reason: 'CONTENT_MISMATCH' });
});
