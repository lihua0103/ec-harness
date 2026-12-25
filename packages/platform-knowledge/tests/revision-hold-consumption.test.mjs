/** KG5 r1 AC3 候选隔离消费守卫回归 + KG5-CONS r3 暂挂预算与事务内精确原因回归：
 *  修订级 hold 只挡「新检索 + 升级中」的 CANDIDATE；调度侧暂挂延后不耗真实失败预算——
 *  attempt 随认领原始递增，延后轮次以 detail 内专属累计数扣除（不凭上一轮 reason 推断），
 *  解除后与无暂挂基线在同一真实失败次数到阈值 DEAD，暂停前失败保留；提交时刚被 hold 的
 *  精确原因由 applyValidationReceipt 事务内经类型化错误属性带出（保持 KNOWLEDGE_RECEIPT_REVISION_DRIFT
 *  原码与 409，无事务后复查）；延后计数 WHERE 与 retry 用同一实际落库 reason（CR-01）；
 *  延后专属审计仅在 retry+计数成功后同事务补落，失租/回滚不残留（CR-02），逐轮留痕防去重；
 *  延后计数更新失败整体回滚并显式上抛。
 *  覆盖：core-crud.setState 行锁后拒绝隔离修订；search 三口精确租户 hold 排除；
 *  validation.revisionHeldOf 连接契约；隔离 PG 真测（scoped/setState 排除与解除恢复、drain 全链预算）。
 *  holds 表生产 DDL 归迁移单（本单范围外）；测试库内按 AC2 表形状幂等建表。
 *  运行（仓库根）：node packages/platform-knowledge/scripts/run-tests.mjs tests/revision-hold-consumption.test.mjs
 *  PG 用例只在自建隔离实例运行（缺 EC_TEST_PG_RUN 显式 skip，绝不连共享/既有实例）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setState, revisionHeld } from '../src/pg/store/core-crud.ts';
import { scoped, ftsPage, recordsForEmbeddingRefs } from '../src/pg/store/search.ts';
import { receiptDriftKindOf, revisionHeldOf } from '../src/validation.ts';
import { drainValidationTasks, enqueueValidationTask } from '../src/validation-task.ts';
import { digest, normalizeDraft } from '../src/schema.ts';
import { isolatedPgTarget, testPgUrl } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PKG_URL = pathToFileURL(PACKAGE_ROOT).href;
const TSX_LOADER = createRequire(join(PACKAGE_ROOT, 'scripts', 'run-tests.mjs')).resolve('tsx');
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const SKIP_REASON = '只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）';
const env = { ...process.env };

/** 按 SQL 片段路由的 PG 连接桩：holds / 修订行 / 事件租户行三路，其余返回空。 */
function routeConn({ recordRows = [], holdRows = [], tenantRows = [] } = {}) {
  const calls = { queries: [], executes: [] };
  const conn = {
    anchorState: { storeId: 'unit-test' },
    transaction: (action) => action(),
    query(sql, params) {
      calls.queries.push({ sql: String(sql), params });
      const text = String(sql);
      if (text.includes('knowledge_revision_holds')) return holdRows;
      if (text.includes('SELECT * FROM knowledge_revisions')) return recordRows;
      if (text.includes('org_id,region FROM knowledge_revisions')) return tenantRows;
      return [];
    },
    execute(sql, params) {
      calls.executes.push({ sql: String(sql), params });
      return 1;
    },
  };
  return { conn, calls };
}

function recordRow(state, overrides = {}) {
  const body = normalizeDraft({
    knowledgeId: 'k1', scope: 'plugin', pluginId: 'p', kind: 'technical_method',
    title: 't', problemSignal: 's', cause: 'c', method: 'm',
    scenarios: [], edc: [], topics: [], preconditions: [], notApplicable: [], counterexamples: [], sources: [],
    orgId: 'o', region: 'r', ...overrides,
  });
  return {
    id: 'k1', revision: 1, digest: digest(body), state, body: JSON.stringify(body),
    scope: 'plugin', plugin_id: 'p', project_id: null, org_id: 'o', region: 'r',
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

// —— 纯单元（无 PG 也必跑） ——

test('revisionHeld：held 行即隔离；无行/held=false 未隔离；租户键精确（空串归一）；查询失败原样抛', () => {
  const held = routeConn({ holdRows: [{ held: true }] });
  assert.equal(revisionHeld(held.conn, 'k1', 1, { orgId: 'o', region: 'r' }), true);
  assert.deepEqual(held.calls.queries[0].params, ['o', 'r', 'k1', 1]);
  assert.equal(revisionHeld(routeConn({ holdRows: [{ held: false }] }).conn, 'k1', 1, { orgId: 'o', region: 'r' }), false);
  assert.equal(revisionHeld(routeConn({}).conn, 'k1', 1, { orgId: 'o', region: 'r' }), false);
  const broken = routeConn();
  broken.conn.query = () => { throw new Error('relation "knowledge_revision_holds" does not exist'); };
  assert.throws(() => revisionHeld(broken.conn, 'k1', 1, { orgId: 'o', region: 'r' }), /knowledge_revision_holds/);
});

test('setState：行锁后拒绝隔离中的 CANDIDATE——不写状态、不留事件（冻结待 hold 解除）', () => {
  const { conn, calls } = routeConn({ recordRows: [recordRow('CANDIDATE')], holdRows: [{ held: true }] });
  assert.throws(
    () => setState(conn, 'k1', 1, 'ACTIVE', { reason: 'x' }, { orgId: 'o', region: 'r' }),
    /KNOWLEDGE_REVISION_HELD/,
  );
  assert.equal(calls.executes.length, 0, '拒绝时不落任何写');
  const lockAt = calls.queries.findIndex((q) => q.sql.includes('FOR UPDATE'));
  const holdAt = calls.queries.findIndex((q) => q.sql.includes('knowledge_revision_holds'));
  assert.ok(lockAt >= 0 && holdAt > lockAt, '先 FOR UPDATE 行锁，再读 hold 判定');
});

test('setState：ACTIVE 残留 hold 行不受限（现有 ACTIVE 不可改口径），照常迁移并保留审计链', () => {
  const { conn, calls } = routeConn({
    recordRows: [recordRow('ACTIVE')], holdRows: [{ held: true }], tenantRows: [{ org_id: 'o', region: 'r' }],
  });
  setState(conn, 'k1', 1, 'SUPERSEDED', { reason: 'x' }, { orgId: 'o', region: 'r' });
  const update = calls.executes.find((e) => e.sql.includes('UPDATE knowledge_revisions SET state'));
  assert.ok(update, '状态迁移照常执行');
  assert.equal(update.params[0], 'SUPERSEDED');
  assert.ok(calls.queries.some((q) => q.sql.includes('knowledge_events')), '迁移审计事件链路照常走');
});

test('setState：hold 解除（held=false）后 CANDIDATE 恢复可迁移', () => {
  const { conn, calls } = routeConn({
    recordRows: [recordRow('CANDIDATE')], holdRows: [{ held: false }], tenantRows: [{ org_id: 'o', region: 'r' }],
  });
  setState(conn, 'k1', 1, 'ACTIVE', { reason: 'x' }, { orgId: 'o', region: 'r' });
  const update = calls.executes.find((e) => e.sql.includes('UPDATE knowledge_revisions SET state'));
  assert.equal(update.params[0], 'ACTIVE');
});

test('三个检索口同置精确租户 hold 排除；ftsPage matched CTE 内先过滤再 newest/分页；检索参数序不变', () => {
  const s = routeConn({});
  scoped(s.conn, 'p', undefined, { orgId: 'o', region: 'r' });
  assert.ok(s.calls.queries[0].sql.includes("NOT (r.state='CANDIDATE' AND EXISTS(SELECT 1 FROM knowledge_revision_holds"));
  assert.deepEqual(s.calls.queries[0].params, ['p', 'p', '', 'o', 'r']);

  const f = routeConn({});
  const page = ftsPage(f.conn, '"候"', ['CANDIDATE', 'ACTIVE'], 'p', undefined, {}, 0, 10, { orgId: 'o', region: 'r' });
  const sql = f.calls.queries[0].sql;
  assert.ok(sql.includes('knowledge_revision_holds'));
  assert.ok(sql.indexOf('knowledge_revision_holds') < sql.indexOf('newest AS'), 'hold 过滤在 matched/newest 之前');
  assert.deepEqual(f.calls.queries[0].params, ['候', 'CANDIDATE', 'ACTIVE', 'p', 'p', '', 'o', 'r'], 'hold 谓词不增参');
  assert.equal(page.total, 0);

  const v = routeConn({});
  recordsForEmbeddingRefs(v.conn, [{ knowledgeId: 'k1', revision: 1, orgId: 'o', region: 'r' }],
    { states: ['CANDIDATE'], pluginId: 'p', orgId: 'o', region: 'r' });
  assert.ok(v.calls.queries[0].sql.includes('knowledge_revision_holds'), '向量召回同受 hold 排除');
});

test('revisionHeldOf：无 PG 连接（内存版无 hold 机制）恒 false；有连接读同租户 hold；缺租户空串归一', () => {
  assert.equal(revisionHeldOf({}, 'k1', 1, { orgId: 'o', region: 'r' }), false);
  const { conn, calls } = routeConn({ holdRows: [{ held: true }] });
  const store = { getConnection: () => conn };
  assert.equal(revisionHeldOf(store, 'k1', 1, { orgId: 'o', region: 'r' }), true);
  assert.equal(revisionHeldOf(store, 'k1', 1, undefined), true);
  assert.deepEqual(calls.queries.at(-1).params, ['', '', 'k1', 1]);
});

test('receiptDriftKindOf：只读类型化附加属性；普通错误/非错误返回 undefined 不吞类型', () => {
  const drift = Object.assign(new Error('KNOWLEDGE_RECEIPT_REVISION_DRIFT'), { driftKind: 'REVISION_HELD' });
  assert.equal(receiptDriftKindOf(drift), 'REVISION_HELD');
  assert.equal(receiptDriftKindOf(new Error('KNOWLEDGE_RECEIPT_REVISION_DRIFT')), undefined, '无属性=非事务内判定');
  assert.equal(receiptDriftKindOf('KNOWLEDGE_RECEIPT_REVISION_DRIFT'), undefined);
});

// —— validation-task 暂挂延后（KG5-CONS r3：真实 claim/retry 递进，不手改 reason） ——

const NOW = new Date('2026-01-01T00:00:00.000Z');
const EXECUTOR = 'validator:x';
const at = (hours) => new Date(NOW.getTime() + hours * 3_600_000);

function holdTask(overrides = {}) {
  return {
    taskId: 't1', idempotencyKey: 'auto-validation:x', pluginId: 'p', orgId: 'o', region: 'r',
    knowledgeId: 'k1', revision: 1, candidateDigest: 'dg-1', validatorId: 'v', state: 'QUEUED',
    attempt: 0, executionEpoch: 1, nextAttemptAt: '', createdAt: '', updatedAt: '', ...overrides,
  };
}

function candidateRecord(overrides = {}) {
  return {
    knowledgeId: 'k1', revision: 1, scope: 'plugin', pluginId: 'p', kind: 'technical_method',
    title: 't', state: 'CANDIDATE', contentDigest: 'dg-1', orgId: 'o', region: 'r',
    preconditions: ['pre'], counterexamples: ['counter'], sources: ['src'], claims: ['claim-1'],
    ...overrides,
  };
}

function passingSuite(overrides = {}) {
  return {
    id: 'suite-x', version: '1', knowledgeIds: ['k1'],
    cases: [
      { id: 'c-pos', group: 'positive', expected: { out: 'ok-pos' } },
      { id: 'c-neg', group: 'negative', expected: { out: 'ok-neg' } },
      { id: 'c-boundary', group: 'boundary', expected: { out: 'ok-boundary' } },
    ],
    execute: async (_record, testCase) => structuredClone(testCase.expected),
    ...overrides,
  };
}

const throwingSuite = (message) => passingSuite({ execute: async () => { throw new Error(message); } });

/** 仿 PG 语义的有状态 drain 桩仓库：claim 原始递增 attempt/epoch 并按 next_attempt_at 可认领、
 *  fenced retry 校验 state/executor/epoch、detail 经 getConnection 桩做精确单行条件更新；
 *  transaction 带快照回滚以验证「retry + 延后计数」原子性。holdRows 由套件执行中可突变，
 *  模拟「预检已过、提交时刚被 hold」与「事务后才被 hold」的竞态。 */
function taskStoreStub(initialTask, {
  holdRows = [], record = candidateRecord(), suite = passingSuite(),
  detailUpdateError = null, detailUpdateChanges = 1, failRetry = false, onRecordReceipt = null,
} = {}) {
  const row = { ...initialTask, ...(initialTask.detail ? { detail: { ...initialTask.detail } } : {}) };
  const events = [];
  const retryCalls = [];
  const completeCalls = [];
  const recordedReceipts = [];
  const stateWrites = [];
  const executes = [];
  let holdQueryCount = 0;
  const heldNow = () => holdRows.length > 0 && holdRows[holdRows.length - 1].held === true;
  const conn = {
    anchorState: { storeId: 'unit-test' },
    query(sql) {
      const text = String(sql);
      if (text.includes('knowledge_revision_holds')) {
        holdQueryCount += 1;
        return heldNow() ? [{ held: true }] : [];
      }
      return [];
    },
    execute(sql, params) {
      const text = String(sql);
      if (text.includes('UPDATE knowledge_validation_tasks')) {
        executes.push({ sql: text, params });
        if (detailUpdateError) throw detailUpdateError;
        const [, updatedAt, taskId, reason, executorId, epoch] = params;
        if (row.taskId !== taskId || row.state !== 'RETRY' || row.reason !== reason
          || row.executorId !== executorId || row.executionEpoch !== epoch) return 0;
        row.detail = JSON.parse(String(params[0]));
        row.updatedAt = updatedAt;
        return detailUpdateChanges;
      }
      return 1;
    },
  };
  const store = {
    getConnection: () => conn,
    event: (id, revision, operation, details, namespace) => events.push({ id, revision, operation, details, namespace }),
    scoped: () => [],
    transaction(action) {
      const snapshot = { ...row, ...(row.detail ? { detail: { ...row.detail } } : { detail: undefined }) };
      const eventMark = events.length;
      try {
        return action();
      } catch (error) {
        Object.assign(row, snapshot); // 异常全回滚：retry/延后计数/延后审计一起恢复到事务前
        events.length = eventMark;
        throw error;
      }
    },
    validationRequestByKey: () => undefined,
    validationRequestInsert: () => true,
    receiptPermissionInsert: () => true,
    validationRequest: () => undefined,
    receiptPermission: () => undefined,
    receiptByDigest: () => undefined,
    receiptByRequest: () => undefined,
    consumeReceiptPermission: () => true,
    releaseWithdrawal: () => undefined,
    get: () => record,
    validation: () => {},
    recordReceipt: (r) => { recordedReceipts.push(r); onRecordReceipt?.(r); },
    validationOutcomeAppend: () => true,
    supersedeActive: () => {},
    setState: (...args) => stateWrites.push(args),
    validationTaskClaim: (executorId, nowIso) => {
      if (row.state !== 'QUEUED' && row.state !== 'RETRY') return null;
      if (row.state === 'RETRY' && row.nextAttemptAt > nowIso) return null;
      row.state = 'LEASED';
      row.attempt += 1;
      row.executionEpoch += 1;
      row.executorId = executorId;
      return { ...row, ...(row.detail ? { detail: { ...row.detail } } : { detail: undefined }) };
    },
    validationTaskRetry: (taskId, executorId, epoch, nextAttemptAt, reason, dead, updatedAt) => {
      retryCalls.push([taskId, executorId, epoch, nextAttemptAt, reason, dead, updatedAt]);
      if (failRetry) return false;
      if (row.state !== 'LEASED' || row.executorId !== executorId || row.executionEpoch !== epoch || row.taskId !== taskId) return false;
      row.state = dead ? 'DEAD' : 'RETRY';
      row.reason = reason;
      row.nextAttemptAt = nextAttemptAt;
      row.updatedAt = updatedAt;
      return true;
    },
    validationTaskComplete: (...args) => { completeCalls.push(args); return true; },
  };
  return {
    store, row, events, retryCalls, completeCalls, recordedReceipts, stateWrites, executes, holdQueryCount,
    deps: { get: () => record, suites: new Map([['p:v', suite]]) },
    releaseHold: () => { holdRows.splice(0, holdRows.length, { held: false }); },
  };
}

const drain = (harness, options = {}) =>
  drainValidationTasks(harness.store, harness.deps, { executorId: EXECUTOR, ...options });

test('暂 hold 候选延后：RETRY 有界延迟、延后计数原子累加进 detail、逐轮审计防去重、不完成不激活', async () => {
  const harness = taskStoreStub(holdTask(), { holdRows: [{ held: true }] });
  const result = await drain(harness, { now: NOW });
  assert.deepEqual(result, { claimed: 1, activated: 0, notActivated: 0, retried: 1, dead: 0 }, '延后计入 retried，不 DEAD');
  assert.equal(harness.row.reason, 'KNOWLEDGE_REVISION_HELD', '延后落专用 reason');
  assert.equal(harness.row.state, 'RETRY');
  assert.deepEqual(harness.row.detail, { holdDeferrals: 1 }, '延后计数写入 detail 专属键');
  const update = harness.executes.find((e) => e.sql.includes('UPDATE knowledge_validation_tasks'));
  assert.ok(update, '延后经精确单行条件更新落库');
  assert.ok(update.sql.includes("state='RETRY'") && update.sql.includes('reason=?') && update.sql.includes('execution_epoch=?'), '更新带围栏条件');
  assert.deepEqual(update.params.slice(1), [NOW.toISOString(), 't1', 'KNOWLEDGE_REVISION_HELD', EXECUTOR, 2], 'taskId/reason/executor/epoch 围栏参数');
  assert.equal(harness.retryCalls[0][3], new Date(NOW.getTime() + 60_000).toISOString(), '首轮延后 60s 有界延迟，不忙等');
  assert.deepEqual(harness.events[0]?.details, {
    taskId: 't1', validatorId: 'v', executorId: EXECUTOR, attempt: 1, holdDeferralRound: 1, source: 'PRECHECK',
  }, '延后审计带轮次/attempt/来源，逐轮内容不同防去重');
  assert.deepEqual(harness.events[0]?.namespace, { orgId: 'o', region: 'r' });
  assert.equal(harness.completeCalls.length, 0, '不完成不激活');
});

test('提交时刚被 hold：事务内 driftKind 判延后——保持原码、无事务后复查、不激活', async () => {
  const holdRows = [];
  const suite = passingSuite({
    execute: async (_record, testCase) => {
      holdRows.push({ held: true }); // 用例执行中落隔离标记：预检已过、提交时刚被 hold
      return structuredClone(testCase.expected);
    },
  });
  const harness = taskStoreStub(holdTask(), { holdRows, suite });
  const result = await drain(harness, { now: NOW });
  assert.deepEqual(result, { claimed: 1, activated: 0, notActivated: 0, retried: 1, dead: 0 }, '提交时 hold 不死刑只延后');
  assert.equal(harness.row.reason, 'KNOWLEDGE_RECEIPT_REVISION_DRIFT', '错误码保持原码（409 合同不变）');
  assert.deepEqual(harness.row.detail, { holdDeferrals: 1 }, '事务内判定 REVISION_HELD → 延后计数');
  assert.equal(harness.holdQueryCount, 2, '只预检+事务内各读一次 hold，无事务后复查');
  const stale = harness.events.find((event) => event.operation === 'VALIDATION_RECEIPT_STALE');
  assert.equal(stale?.details?.reason, 'REVISION_HELD', '回执漂移审计带事务内精确原因');
  const update = harness.executes.find((e) => e.sql.includes('UPDATE knowledge_validation_tasks'));
  assert.equal(update?.params[3], 'KNOWLEDGE_RECEIPT_REVISION_DRIFT', 'CR-01：detail WHERE 用与 retry 同一实际落库 reason');
  const heldAudit = harness.events.find((event) => event.operation === 'KNOWLEDGE_REVISION_HELD');
  assert.equal(heldAudit?.details?.source, 'RECEIPT_DRIFT', '提交中分支延后审计同事务补落');
  assert.equal(heldAudit?.details?.holdDeferralRound, 1);
  assert.equal(harness.recordedReceipts[0]?.outcome, 'REVISION_HELD', '回执结局如实记账，不误导为验证失败');
  assert.equal(harness.stateWrites.length, 0, '不激活：无任何状态写');
});

test('漂移与暂挂竞态：事务内未隔离的真漂移按真实失败计——即使事务后刚被 hold 也不改判', async () => {
  const holdRows = [{ held: false }];
  const record = candidateRecord();
  const suite = passingSuite({
    execute: async (_record, testCase) => {
      record.revision = 2; // 用例执行中修订漂移：事务内 current.revision ≠ 回执修订
      record.contentDigest = 'dg-2';
      return structuredClone(testCase.expected);
    },
  });
  const harness = taskStoreStub(holdTask(), {
    holdRows, suite, record,
    onRecordReceipt: () => { holdRows[0].held = true; }, // 事务内 hold 读之后才被 hold
  });
  const result = await drain(harness, { now: NOW });
  assert.deepEqual(result, { claimed: 1, activated: 0, notActivated: 0, retried: 1, dead: 0 }, '首笔真实失败不越阈值');
  assert.equal(harness.row.reason, 'KNOWLEDGE_RECEIPT_REVISION_DRIFT', '真漂移保持原错误码');
  assert.equal(harness.row.detail?.holdDeferrals, undefined, '事务内非暂挂：不记延后、不挤占预算');
  assert.equal(harness.holdQueryCount, 2, '无事务后复查：即使此刻 held=true 也不改判');
  const stale = harness.events.find((event) => event.operation === 'VALIDATION_RECEIPT_STALE');
  assert.equal(stale?.details?.reason, 'REVISION_DRIFT', '审计带事务内精确原因');
  assert.equal(harness.events.some((event) => event.operation === 'KNOWLEDGE_REVISION_HELD'), false, '真漂移不留延后审计');
});

test('多次暂挂夹解除后真实失败：预算只按真实次数——与无暂挂基线同轮到阈值，暂停前失败保留', async () => {
  const held = taskStoreStub(holdTask(), { holdRows: [{ held: true }], suite: throwingSuite('EXEC_TRANSIENT') });
  const options = { maxAttempts: 3 };
  for (const round of [0, 1, 2]) {
    const result = await drain(held, { now: at(round), ...options });
    assert.deepEqual(result, { claimed: 1, activated: 0, notActivated: 0, retried: 1, dead: 0 }, `第 ${round + 1} 轮暂挂只延后`);
  }
  assert.equal(held.row.attempt, 3, 'attempt 随认领原始递增');
  assert.deepEqual(held.row.detail, { holdDeferrals: 3 }, '三轮延后如实累计');
  held.releaseHold();
  const fourth = await drain(held, { now: at(3), ...options });
  assert.deepEqual(fourth, { claimed: 1, activated: 0, notActivated: 0, retried: 1, dead: 0 }, '解除后首次真实失败：真实次数 1 未到阈值');
  assert.equal(held.row.reason, 'EXEC_TRANSIENT');
  assert.deepEqual(held.row.detail, { holdDeferrals: 3 }, '真实失败不改延后计数');
  const fifth = await drain(held, { now: at(4), ...options });
  assert.deepEqual(fifth, { claimed: 1, activated: 0, notActivated: 0, retried: 0, dead: 1 }, '解除后第二次真实失败到阈值 DEAD');
  assert.equal(held.row.state, 'DEAD');
  assert.equal(held.row.reason, 'EXEC_TRANSIENT', '暂停前失败保留为终态原因');
  assert.equal(held.row.attempt, 5);
  assert.deepEqual(held.row.detail, { holdDeferrals: 3 }, '延后轮次不进真实预算');

  const baseline = taskStoreStub(holdTask(), { suite: throwingSuite('EXEC_TRANSIENT') });
  const first = await drain(baseline, { now: at(0), ...options });
  assert.deepEqual(first, { claimed: 1, activated: 0, notActivated: 0, retried: 1, dead: 0 });
  const second = await drain(baseline, { now: at(1), ...options });
  assert.deepEqual(second, { claimed: 1, activated: 0, notActivated: 0, retried: 0, dead: 1 }, '无暂挂基线同样第 2 次真实失败 DEAD');
});

test('hold 解除后进入真实验证；确定性拒绝仍立即 DEAD；普通任务退避语义逐字不变', async () => {
  const released = taskStoreStub(holdTask(), {
    record: candidateRecord({ preconditions: [], counterexamples: [], sources: [] }),
  });
  const result = await drain(released, { now: NOW });
  assert.deepEqual(result, { claimed: 1, activated: 0, notActivated: 0, retried: 0, dead: 1 });
  assert.equal(released.events.some((event) => event.operation === 'KNOWLEDGE_REVISION_HELD'), false, '解除后不再命中隔离闸');
  assert.equal(released.retryCalls[0][4], 'KNOWLEDGE_EVIDENCE_INCOMPLETE', '确定性拒绝照常分类');
  assert.equal(released.retryCalls[0][5], true, 'FATAL 照常 DEAD');

  const plain = taskStoreStub(holdTask(), { suite: throwingSuite('EXEC_TRANSIENT') });
  const options = { maxAttempts: 5 };
  for (const round of [0, 1, 2]) await drain(plain, { now: at(round), ...options });
  assert.deepEqual(
    plain.retryCalls.map((call) => call[3]),
    [60_000, 120_000, 240_000].map((ms) => new Date(NOW.getTime() + ms).toISOString()),
    '无暂挂任务按 attempt 指数退避，公式与既有语义逐字相同',
  );
  const fourth = await drain(plain, { now: at(3), ...options });
  assert.deepEqual(fourth, { claimed: 1, activated: 0, notActivated: 0, retried: 0, dead: 1 }, 'attempt=4 时 4+1>=5 照旧 DEAD');
});

test('失租：fenced retry 未命中不记账不延后，任务保持认领态等待接管', async () => {
  const harness = taskStoreStub(holdTask(), { holdRows: [{ held: true }], failRetry: true });
  const result = await drain(harness, { now: NOW });
  assert.deepEqual(result, { claimed: 1, activated: 0, notActivated: 0, retried: 0, dead: 0 }, '围栏未命中不计任何结果');
  assert.equal(harness.row.state, 'LEASED', 'retry 被拒后保持认领态');
  assert.equal(harness.row.reason, undefined, '不写延后 reason');
  assert.equal(harness.row.detail, undefined, '不记延后计数');
  assert.equal(harness.executes.length, 0, '未做 detail 条件更新');
  assert.equal(harness.events.length, 0, 'CR-02：失租不留延后审计误报');
});

test('原子性：延后计数更新失败/影响行数≠1 → retry 整体回滚并显式上抛', async () => {
  const thrown = taskStoreStub(holdTask(), {
    holdRows: [{ held: true }], detailUpdateError: new Error('PG.DetailWriteFailed'),
  });
  await assert.rejects(drain(thrown, { now: NOW }), /PG\.DetailWriteFailed/, '底层异常不静默');
  assert.equal(thrown.row.state, 'LEASED', 'retry 随事务回滚');
  assert.equal(thrown.row.reason, undefined);
  assert.equal(thrown.row.detail, undefined, '延后计数不落库');
  assert.equal(thrown.events.length, 0, 'CR-02：回滚不留延后审计');

  const missed = taskStoreStub(holdTask(), { holdRows: [{ held: true }], detailUpdateChanges: 0 });
  await assert.rejects(drain(missed, { now: NOW }), /KNOWLEDGE_HOLD_DEFER_DETAIL_UPDATE_MISSED/, '影响行数≠1 显式报错');
  assert.equal(missed.row.state, 'LEASED');
  assert.equal(missed.row.detail, undefined);
  assert.equal(missed.events.length, 0, 'CR-02：行数≠1 回滚不留延后审计');
});

test('enqueue：常规幂等键契约不变（首次 true、同键 false）', () => {
  const input = {
    context: { pluginId: 'p', orgId: 'o', region: 'r' },
    record: { knowledgeId: 'k1', revision: 1, contentDigest: 'dg-1', state: 'CANDIDATE', kind: 'technical_method' },
    validatorId: 'v',
  };
  const keys = [];
  const store = {
    validationTaskInsert: (row) => {
      if (keys.includes(row.idempotencyKey)) return false; // 模拟 ON CONFLICT DO NOTHING
      keys.push(row.idempotencyKey);
      return true;
    },
  };
  assert.equal(enqueueValidationTask(store, input), true);
  assert.equal(enqueueValidationTask(store, input), false);
  assert.equal(keys.length, 1);
});

// —— 隔离 PG 真测 ——

const HOLDS_DDL = `CREATE TABLE IF NOT EXISTS knowledge_revision_holds(
  org_id TEXT NOT NULL, region TEXT NOT NULL, knowledge_id TEXT NOT NULL, revision BIGINT NOT NULL,
  held BOOLEAN NOT NULL DEFAULT FALSE, version BIGINT NOT NULL DEFAULT 1,
  PRIMARY KEY(org_id,region,knowledge_id,revision))`;

function revisionInsert({ id, revision, state, title, orgId = 'acme', region = 'eu', evidence = false }) {
  const body = normalizeDraft({
    knowledgeId: id, scope: 'plugin', pluginId: 'p', kind: 'technical_method',
    title, problemSignal: 's', cause: 'c', method: 'm',
    scenarios: [], edc: [], topics: [],
    preconditions: evidence ? ['pre'] : [], notApplicable: [],
    counterexamples: evidence ? ['counter'] : [], sources: evidence ? ['src'] : [],
    orgId, region,
  });
  const chars = [...title].map((ch) => `'${ch}'`).join(',');
  const text = JSON.stringify(body).replace(/'/g, "''");
  return `('${id}',${revision},'${digest(body)}','${state}','plugin','p','${text}','2026-01-01T00:00:00Z','${orgId}','${region}',ARRAY[${chars}]::text[])`;
}

const FIXTURE_ROWS = [
  revisionInsert({ id: 'c-hold', revision: 1, state: 'CANDIDATE', title: '隔离候选卡' }),
  revisionInsert({ id: 'c-free', revision: 1, state: 'CANDIDATE', title: '自由候选卡' }),
  revisionInsert({ id: 'a-hold', revision: 2, state: 'ACTIVE', title: '生效卡' }),
].join(',');

function psqlMulti(database, sql) {
  const result = spawnSync(PG.psqlBin, ['-X', '-v', 'ON_ERROR_STOP=1', '-d', testPgUrl(database), '-q', '-c', sql], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql 多语句失败：${result.stderr}`);
}

function runScenario(name, database, scriptBody) {
  const childDir = mkdtempSync(join(tmpdir(), 'kg5-hold-consume-'));
  try {
    const file = join(childDir, `${name}.mjs`);
    writeFileSync(file, `
import { PgKnowledgeStore } from '${PKG_URL}/src/pg/pg-knowledge-store.ts';
import { drainValidationTasks, enqueueValidationTask } from '${PKG_URL}/src/validation-task.ts';
import { scoped, ftsPage } from '${PKG_URL}/src/pg/store/search.ts';
import * as coreCrud from '${PKG_URL}/src/pg/store/core-crud.ts';
import { digest, normalizeDraft } from '${PKG_URL}/src/schema.ts';
try {
  const store = new PgKnowledgeStore({ connectionString: process.env.KNOWLEDGE_PG_URL });
  const conn = store.getConnection();
  ${scriptBody}
  console.log('RESULT:' + JSON.stringify(out));
} catch (error) {
  console.log('ERROR:' + (error && error.message ? error.message : String(error)));
  process.exit(0);
}
`, 'utf8');
    const result = spawnSync(process.execPath, ['--import', TSX_LOADER, file], { env: { ...env, KNOWLEDGE_PG_URL: testPgUrl(database) }, encoding: 'utf8' });
    assert.equal(result.status, 0, `子进程失败：${result.stderr}`);
    const line = (result.stdout + result.stderr).split('\n').find((text) => text.startsWith('RESULT:') || text.startsWith('ERROR:'));
    assert.ok(line, `子进程无结果输出：${result.stderr}`);
    return line.startsWith('ERROR:') ? { error: line.slice(6) } : JSON.parse(line.slice(7));
  } finally {
    rmSync(childDir, { recursive: true, force: true });
  }
}

const TENANT = { orgId: 'acme', region: 'eu' };

test('PG：scoped/ftsPage 排除 held 候选、ACTIVE 不受限、他租户 hold 不串、解除后恢复可见', { skip: PG_READY ? false : SKIP_REASON }, () => {
  const database = 'ec_kg5_hold_consume';
  createFixtureDatabase({ prefix: 'ecpknw_', name: database });
  for (const schema of ['pg/knowledge-schema.sql', 'pg/search-indexes.sql']) {
    spawnSync(PG.psqlBin, ['-X', '-v', 'ON_ERROR_STOP=1', '-d', testPgUrl(database), '-qf', join(PACKAGE_ROOT, schema)], { env, encoding: 'utf8' });
  }
  psqlMulti(database, [
    HOLDS_DDL,
    `INSERT INTO knowledge_revisions(id,revision,digest,state,scope,plugin_id,body,created_at,org_id,region,body_chars) VALUES ${FIXTURE_ROWS}`,
    `INSERT INTO knowledge_revision_holds(org_id,region,knowledge_id,revision,held,version) VALUES
      ('acme','eu','c-hold',1,TRUE,1),
      ('acme','eu','a-hold',2,TRUE,1),
      ('other','eu','c-free',1,TRUE,1)`,
  ].join(';\n'));
  const out = runScenario('consume', database, `
  const visible = scoped(conn, 'p', undefined, { orgId: 'acme', region: 'eu' }).map((r) => r.knowledgeId).sort();
  const page = ftsPage(conn, '"候"', ['CANDIDATE', 'ACTIVE'], 'p', undefined, {}, 0, 10, { orgId: 'acme', region: 'eu' });
  out = { visible, ftsIds: page.refs.map((r) => r.id).sort(), ftsTotal: page.total };`);
  assert.equal(out.error, undefined);
  assert.deepEqual(out.visible, ['a-hold', 'c-free'], 'held 候选不可见；ACTIVE 残留 hold 不受限；他租户 hold 不串');
  assert.deepEqual(out.ftsIds, ['c-free'], 'ftsPage 同样排除 held 候选');
  assert.equal(out.ftsTotal, 1);
});

test('PG：setState 行锁后拒绝 held 候选激活；ACTIVE 迁移不受限；hold 解除后恢复迁移与可见', { skip: PG_READY ? false : SKIP_REASON }, () => {
  const database = 'ec_kg5_hold_consume_state';
  createFixtureDatabase({ prefix: 'ecpknw_', name: database });
  for (const schema of ['pg/knowledge-schema.sql', 'pg/search-indexes.sql']) {
    spawnSync(PG.psqlBin, ['-X', '-v', 'ON_ERROR_STOP=1', '-d', testPgUrl(database), '-qf', join(PACKAGE_ROOT, schema)], { env, encoding: 'utf8' });
  }
  psqlMulti(database, [
    HOLDS_DDL,
    `INSERT INTO knowledge_revisions(id,revision,digest,state,scope,plugin_id,body,created_at,org_id,region,body_chars) VALUES ${FIXTURE_ROWS}`,
    `INSERT INTO knowledge_revision_holds(org_id,region,knowledge_id,revision,held,version) VALUES
      ('acme','eu','c-hold',1,TRUE,1),
      ('acme','eu','a-hold',2,TRUE,1)`,
  ].join(';\n'));
  const out = runScenario('state', database, `
  let heldError;
  try {
    store.transaction(() => coreCrud.setState(conn, 'c-hold', 1, 'ACTIVE', { reason: 'x' }, { orgId: 'acme', region: 'eu' }));
  } catch (error) { heldError = String(error && error.message); }
  store.transaction(() => coreCrud.setState(conn, 'a-hold', 2, 'SUPERSEDED', { reason: 'x' }, { orgId: 'acme', region: 'eu' }));
  conn.execute("UPDATE knowledge_revision_holds SET held=FALSE WHERE org_id='acme' AND region='eu' AND knowledge_id='c-hold' AND revision=1");
  store.transaction(() => coreCrud.setState(conn, 'c-hold', 1, 'ACTIVE', { reason: 'released' }, { orgId: 'acme', region: 'eu' }));
  const visible = scoped(conn, 'p', undefined, { orgId: 'acme', region: 'eu' }).map((r) => r.knowledgeId).sort();
  out = { heldError, visible };`);
  assert.equal(out.error, undefined);
  assert.equal(out.heldError, 'KNOWLEDGE_REVISION_HELD', '隔离中的候选拒绝激活');
  assert.ok(out.visible.includes('c-hold'), 'hold 解除后恢复可见');
});

test('PG：drain 全链——三轮暂挂只延后并逐轮留痕，解除后按真实次数到阈值 DEAD；提交中暂挂（CR-01/02）同事务持久', { skip: PG_READY ? false : SKIP_REASON }, () => {
  const database = 'ec_kg5_hold_drain';
  createFixtureDatabase({ prefix: 'ecpknw_', name: database });
  for (const schema of ['pg/knowledge-schema.sql', 'pg/search-indexes.sql']) {
    spawnSync(PG.psqlBin, ['-X', '-v', 'ON_ERROR_STOP=1', '-d', testPgUrl(database), '-qf', join(PACKAGE_ROOT, schema)], { env, encoding: 'utf8' });
  }
  psqlMulti(database, [
    HOLDS_DDL,
    `INSERT INTO knowledge_revisions(id,revision,digest,state,scope,plugin_id,body,created_at,org_id,region,body_chars) VALUES ${revisionInsert({ id: 'k1', revision: 1, state: 'CANDIDATE', title: '暂挂预算卡', evidence: true })},${revisionInsert({ id: 'k2', revision: 1, state: 'CANDIDATE', title: '提交中暂挂卡', evidence: true })}`,
    `INSERT INTO knowledge_revision_holds(org_id,region,knowledge_id,revision,held,version) VALUES
      ('acme','eu','k1',1,TRUE,1),
      ('acme','eu','k2',1,FALSE,1)`,
  ].join(';\n'));
  const out = runScenario('drain', database, `
  const body = normalizeDraft({
    knowledgeId: 'k1', scope: 'plugin', pluginId: 'p', kind: 'technical_method',
    title: '暂挂预算卡', problemSignal: 's', cause: 'c', method: 'm',
    scenarios: [], edc: [], topics: [], preconditions: ['pre'], notApplicable: [],
    counterexamples: ['counter'], sources: ['src'], orgId: 'acme', region: 'eu',
  });
  const enqueued = enqueueValidationTask(store, {
    context: { pluginId: 'p', orgId: 'acme', region: 'eu' },
    record: { knowledgeId: 'k1', revision: 1, contentDigest: digest(body), state: 'CANDIDATE', kind: 'technical_method' },
    validatorId: 'v',
    now: new Date(Date.parse('2026-01-02T00:00:00Z')),
  });
  const suite = {
    id: 's', version: '1', knowledgeIds: ['k1'],
    cases: [{ id: 'c1', group: 'positive', expected: { out: 'x' } }],
    execute: async (record, testCase) => {
      if (record.knowledgeId === 'k2') {
        // 同一运行中提交时才被 hold：预检已过（held=FALSE），用例执行内置 held=TRUE
        conn.execute("UPDATE knowledge_revision_holds SET held=TRUE WHERE org_id='acme' AND region='eu' AND knowledge_id='k2' AND revision=1");
        return structuredClone(testCase.expected);
      }
      throw new Error('EXEC_TRANSIENT');
    },
  };
  const deps = { get: (ctx, id, rev) => store.get(ctx, id, rev), suites: new Map([['p:v', suite]]) };
  const base = Date.parse('2026-01-02T00:00:00Z');
  const drainAt = (hours) => drainValidationTasks(store, deps, {
    executorId: 'validator:x', now: new Date(base + hours * 3_600_000), maxAttempts: 3, leaseTtlMs: 60_000,
  });
  const r1 = await drainAt(0);
  const r2 = await drainAt(1);
  const r3 = await drainAt(2);
  conn.execute("UPDATE knowledge_revision_holds SET held=FALSE WHERE org_id='acme' AND region='eu' AND knowledge_id='k1' AND revision=1");
  const r4 = await drainAt(3);
  const r5 = await drainAt(4);
  const row = conn.query("SELECT state,reason,attempt,execution_epoch,detail FROM knowledge_validation_tasks WHERE knowledge_id='k1'")[0];
  const heldRounds = conn.query("SELECT details FROM knowledge_events WHERE operation='KNOWLEDGE_REVISION_HELD' AND id='k1' ORDER BY sequence")
    .map((e) => JSON.parse(String(e.details)).holdDeferralRound);
  const enqueued2 = enqueueValidationTask(store, {
    context: { pluginId: 'p', orgId: 'acme', region: 'eu' },
    record: { knowledgeId: 'k2', revision: 1, contentDigest: digest(normalizeDraft({
      knowledgeId: 'k2', scope: 'plugin', pluginId: 'p', kind: 'technical_method',
      title: '提交中暂挂卡', problemSignal: 's', cause: 'c', method: 'm',
      scenarios: [], edc: [], topics: [], preconditions: ['pre'], notApplicable: [],
      counterexamples: ['counter'], sources: ['src'], orgId: 'acme', region: 'eu',
    })), state: 'CANDIDATE', kind: 'technical_method' },
    validatorId: 'v',
    now: new Date(base + 5 * 3_600_000),
  });
  const r6 = await drainAt(5);
  const row2 = conn.query("SELECT state,reason,attempt,detail FROM knowledge_validation_tasks WHERE knowledge_id='k2'")[0];
  const audit2 = conn.query("SELECT details FROM knowledge_events WHERE operation='KNOWLEDGE_REVISION_HELD' AND id='k2' ORDER BY sequence")
    .map((e) => JSON.parse(String(e.details)));
  const stale2 = conn.query("SELECT details FROM knowledge_events WHERE operation='VALIDATION_RECEIPT_STALE' AND id='k2'")
    .map((e) => JSON.parse(String(e.details)).reason);
  out = { enqueued, r1, r2, r3, r4, r5, row, heldRounds, enqueued2, r6, row2, audit2, stale2 };`);
  assert.equal(out.error, undefined);
  assert.equal(out.enqueued, true);
  const deferred = { claimed: 1, activated: 0, notActivated: 0, retried: 1, dead: 0 };
  assert.deepEqual(out.r1, deferred, '第 1 轮暂挂只延后');
  assert.deepEqual(out.r2, deferred, '第 2 轮暂挂只延后');
  assert.deepEqual(out.r3, deferred, '第 3 轮暂挂只延后');
  assert.deepEqual(out.r4, deferred, '解除后首次真实失败：真实次数 1 未到阈值（maxAttempts=3）');
  assert.deepEqual(out.r5, { claimed: 1, activated: 0, notActivated: 0, retried: 0, dead: 1 }, '第二次真实失败到阈值 DEAD');
  assert.equal(String(out.row.state), 'DEAD');
  assert.equal(String(out.row.reason), 'EXEC_TRANSIENT', '暂停前失败保留为终态原因');
  assert.equal(Number(out.row.attempt), 5, 'attempt 随认领原始递增（含暂挂轮）');
  assert.deepEqual(JSON.parse(String(out.row.detail)), { holdDeferrals: 3 }, '三轮延后累计在 detail 专属键');
  assert.deepEqual(out.heldRounds, [1, 2, 3], '每轮延后各留一条审计事件（防去重）；真实失败轮不留延后审计');
  assert.equal(out.enqueued2, true);
  assert.deepEqual(out.r6, { claimed: 1, activated: 0, notActivated: 0, retried: 1, dead: 0 }, '同一运行提交中暂挂：CR-01 路径只延后');
  assert.equal(String(out.row2.state), 'RETRY');
  assert.equal(String(out.row2.reason), 'KNOWLEDGE_RECEIPT_REVISION_DRIFT', '提交中暂挂落原漂移码（409 不变）');
  assert.deepEqual(JSON.parse(String(out.row2.detail)), { holdDeferrals: 1 }, 'CR-01：WHERE 同一 reason 命中，延后计数持久');
  assert.deepEqual(out.stale2, ['REVISION_HELD'], '事务内原有漂移证据保留');
  assert.equal(out.audit2.length, 1, '延后专属审计恰一条（retry+计数成功后同事务补落）');
  assert.equal(out.audit2[0].source, 'RECEIPT_DRIFT');
  assert.equal(out.audit2[0].holdDeferralRound, 1);
});
