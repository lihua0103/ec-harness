/** KG5 r1 AC3 + KG5-TX r3/r4 修订隔离核心合同：setRevisionHold/isRevisionHeld。
 *  r4 主控裁决口径：held 冻结验证/激活/终态处置（review.ts/validation.ts 同款守卫），
 *  释放仅撤标记、不复活不改终态，解除后操作仍走原审批。
 *  历史修订既有标记可解除（旧标记释放）、种子按 plugin+knowledge 精确对齐（跨插件不误判）、
 *  已暂挂候选拒绝 capture 穿透（同摘要幂等不受影响）、拒绝（ACTIVE/终态/历史修订/种子/非法
 *  reasonCode/evidenceRef/缺 actor）、交叉租户不可见、同事务哈希链审计；
 *  以及独立连接/独立进程真并发：双向锁等待+超时（隔离↔capture）、同版 CAS、捕获↔状态迁移。
 *  全部合成数据，不接 HTTP（接线另行负责）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { KnowledgeService, KnowledgeStore } from '../lib/index.js';
import { isRevisionHeld, setRevisionHold } from '../lib/revision-hold.js';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const makeEnv = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-revision-hold-'));
  const store = new KnowledgeStore(join(root, 'knowledge.sqlite'));
  const service = new KnowledgeService(store, { safetyChecker: receiptChecker });
  return { root, store, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};
const ctx = (over = {}) => ({ pluginId: 'demo', orgId: 'acme', region: 'eu', ...over });
const actor = (over = {}) => ({ ...ctx(), actorId: 'op-hold-1', ...over });
const operator = { actorId: 'op-hold-1', kind: 'operator', orgId: 'acme', region: 'eu' };
const validator = { actorId: 'exec-hold-1', kind: 'validator', orgId: 'acme', region: 'eu' };
const cases = [
  { id: 'pos', group: 'positive', input: 1, expected: 1 },
  { id: 'neg', group: 'negative', input: 2, expected: 2 },
  { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
];
const release = (store, revision, expectedVersion, over = {}) =>
  setRevisionHold(store, actor(), {
    knowledgeId: 'k-hold-1', revision, expectedVersion, held: false,
    reasonCode: 'DISPROVED', evidenceRef: 'EVID-KG5-0002', ...over,
  });
const hold = (store, over = {}) =>
  setRevisionHold(store, actor(), {
    knowledgeId: 'k-hold-1', revision: 1, expectedVersion: 0, held: true,
    reasonCode: 'TEST_ARTIFACT', evidenceRef: 'EVID-KG5-0001', ...over,
  });
const capture = (service, id, over = {}, expectedRevision = 0) =>
  service.capture(ctx(), { ...receiptSeed(id), ...over }, expectedRevision);
const registerSuite = (service, record) => {
  service.registerValidator('demo', {
    id: `suite-${record.knowledgeId}`, version: '1.0.0', knowledgeIds: [record.knowledgeId], cases,
    execute: async (_r, c) => c.input,
    coverage: [{ knowledgeId: record.knowledgeId, candidateDigest: record.contentDigest, claims: ['claim-a'] }],
  });
};
const activate = (service, record) => {
  const out = service.validate(ctx(), record.knowledgeId, record.revision, `suite-${record.knowledgeId}`, validator);
  assert.equal(out.state, 'ACTIVE');
};
const holdEvents = (service, id) =>
  service.events(ctx(), id).items.filter((e) => e.operation.startsWith('REVISION_HOLD_'));

test('隔离当前 CANDIDATE：version=1，原状态/摘要不变，审计同链', () => {
  const { store, service, close } = makeEnv();
  try {
    const record = capture(service, 'k-hold-1');
    assert.deepEqual(hold(store, { revision: record.revision }), { held: true, version: 1, changed: true });
    assert.equal(isRevisionHeld(store, ctx(), 'k-hold-1', record.revision), true);
    const after = service.get(ctx(), 'k-hold-1');
    assert.equal(after.state, 'CANDIDATE');
    assert.equal(after.contentDigest, record.contentDigest);
    const evt = holdEvents(service, 'k-hold-1')[0];
    assert.ok(evt, '必须存在 REVISION_HOLD_SET 审计事件');
    assert.equal(evt.revision, record.revision);
    assert.equal(evt.details.reasonCode, 'TEST_ARTIFACT');
    assert.equal(evt.details.evidenceRef, 'EVID-KG5-0001');
    assert.equal(evt.details.actorId, 'op-hold-1');
    assert.equal(evt.details.previousHeld, false);
    assert.equal(store.verifyAuditChain().chainValid, true);
  } finally { close(); }
});

test('幂等重放：同版本同目标 changed=false，不重复写审计', () => {
  const { store, service, close } = makeEnv();
  try {
    const record = capture(service, 'k-hold-1');
    hold(store, { revision: record.revision });
    assert.deepEqual(setRevisionHold(store, actor(), {
      knowledgeId: 'k-hold-1', revision: record.revision, expectedVersion: 1, held: true,
      reasonCode: 'TEST_ARTIFACT', evidenceRef: 'EVID-KG5-0001',
    }), { held: true, version: 1, changed: false });
    assert.equal(holdEvents(service, 'k-hold-1').length, 1);
  } finally { close(); }
});

test('CAS 陈旧/ABA：错版本一律拒绝，version 单调', () => {
  const { store, service, close } = makeEnv();
  try {
    assert.throws(() => hold(store), /KNOWLEDGE_HOLD_VERSION_STALE/, '无行时 expectedVersion 必须为 0');
    const record = capture(service, 'k-hold-1');
    hold(store, { revision: record.revision });
    assert.throws(() => hold(store, { revision: record.revision, expectedVersion: 9 }), /KNOWLEDGE_HOLD_VERSION_STALE/);
    assert.deepEqual(release(store, record.revision, 1), { held: false, version: 2, changed: true });
    assert.equal(isRevisionHeld(store, ctx(), 'k-hold-1', record.revision), false);
    assert.deepEqual(release(store, record.revision, 2), { held: false, version: 2, changed: false }, '恢复重放幂等');
    assert.throws(() => release(store, record.revision, 3), /KNOWLEDGE_HOLD_VERSION_STALE/, '恢复错版本拒绝');
    assert.throws(() => hold(store, { revision: record.revision, expectedVersion: 1 }), /KNOWLEDGE_HOLD_VERSION_STALE/, 'ABA');
    assert.deepEqual(hold(store, { revision: record.revision, expectedVersion: 2, reasonCode: 'RELEASE_HOLD' }),
      { held: true, version: 3, changed: true });
    assert.throws(() => hold(store, { revision: record.revision, expectedVersion: 2 }), /KNOWLEDGE_HOLD_VERSION_STALE/, '陈旧重放');
  } finally { close(); }
});

test('held 冻结终态处置：撤销被准确拒绝且状态不变；解除后同一操作按原审批放行', () => {
  const { store, service, close } = makeEnv();
  try {
    const record = capture(service, 'k-hold-1');
    hold(store, { revision: record.revision });
    assert.throws(() =>
      service.setReviewCandidateState(operator, ctx(), 'k-hold-1', record.revision, 'REVOKED', 'operator revoked', 'INCORRECT'),
    /KNOWLEDGE_REVIEW_CANDIDATE_HELD/, 'held 冻结终态处置（review.ts 同款守卫）');
    assert.equal(service.get(ctx(), 'k-hold-1').state, 'CANDIDATE', '拒绝后状态不变');
    assert.deepEqual(release(store, record.revision, 1), { held: false, version: 2, changed: true }, '释放仅撤标记');
    service.setReviewCandidateState(operator, ctx(), 'k-hold-1', record.revision, 'REVOKED', 'operator revoked', 'INCORRECT');
    assert.equal(service.get(ctx(), 'k-hold-1').state, 'REVOKED', '解除后处置按原审批放行');
    assert.equal(isRevisionHeld(store, ctx(), 'k-hold-1', record.revision), false);
    assert.throws(() => hold(store, { revision: record.revision, expectedVersion: 2 }), /KNOWLEDGE_HOLD_STATE_INVALID/, '终态拒隔离');
    assert.deepEqual(release(store, record.revision, 2), { held: false, version: 2, changed: false }, '终态后恢复重放仍幂等');
  } finally { close(); }
});

test('held 冻结验证激活：validate 被准确拒绝且状态不变；解除后放行，ACTIVE 拒隔离', () => {
  const { store, service, close } = makeEnv();
  try {
    const record = capture(service, 'k-hold-1');
    hold(store, { revision: record.revision });
    registerSuite(service, record);
    assert.throws(() =>
      service.validate(ctx(), record.knowledgeId, record.revision, `suite-${record.knowledgeId}`, validator),
    /KNOWLEDGE_REVISION_HELD/, 'held 冻结验证激活（validation.ts 同款守卫）');
    assert.equal(service.get(ctx(), 'k-hold-1').state, 'CANDIDATE', '拒绝后状态不变');
    assert.deepEqual(release(store, record.revision, 1, { reasonCode: 'EMPTY_PAYLOAD', evidenceRef: 'EVID-KG5-0003' }),
      { held: false, version: 2, changed: true }, '释放仅撤标记');
    activate(service, record);
    assert.equal(service.get(ctx(), 'k-hold-1').state, 'ACTIVE', '解除后验证激活放行');
    assert.throws(() => hold(store, { revision: record.revision, expectedVersion: 2 }), /KNOWLEDGE_HOLD_STATE_INVALID/, 'ACTIVE 拒隔离');
  } finally { close(); }
});

test('历史修订拒隔离：只允许当前修订', () => {
  const { store, service, close } = makeEnv();
  try {
    capture(service, 'k-hold-1');
    const record2 = capture(service, 'k-hold-1', { title: 'k-hold-1 修订二' }, 1);
    assert.equal(record2.revision, 2);
    assert.throws(() => hold(store, { revision: 1 }), /KNOWLEDGE_HOLD_REVISION_NOT_CURRENT/);
    assert.deepEqual(hold(store, { revision: 2 }), { held: true, version: 1, changed: true });
    assert.equal(isRevisionHeld(store, ctx(), 'k-hold-1', 1), false, '历史修订无隔离判定');
  } finally { close(); }
});

test('种子登记拒隔离：knowledge_seed_states 命中即拒', () => {
  const { store, service, close } = makeEnv();
  try {
    const record = capture(service, 'k-hold-seed');
    store.setSeedState('demo', 'k-hold-seed', 'digest-seed-1', '1.0.0');
    assert.throws(() => hold(store, { knowledgeId: 'k-hold-seed', revision: record.revision }), /KNOWLEDGE_HOLD_SEED_REJECTED/);
    assert.equal(isRevisionHeld(store, ctx(), 'k-hold-seed', record.revision), false);
  } finally { close(); }
});

test('交叉租户：他租户不可见、不可判、不可隔', () => {
  const { store, service, close } = makeEnv();
  try {
    const record = capture(service, 'k-hold-1');
    hold(store, { revision: record.revision });
    assert.equal(isRevisionHeld(store, ctx({ orgId: 'other-org' }), 'k-hold-1', record.revision), false);
    assert.throws(() => setRevisionHold(store, actor({ orgId: 'other-org' }), {
      knowledgeId: 'k-hold-1', revision: record.revision, expectedVersion: 0, held: true,
      reasonCode: 'TEST_ARTIFACT', evidenceRef: 'EVID-KG5-0001',
    }), /KNOWLEDGE_NOT_FOUND/, '他租户隔离拒绝');
    assert.throws(() => release(store, record.revision, 1), /KNOWLEDGE_NOT_FOUND/, '租户不匹配恢复拒绝');
  } finally { close(); }
});

test('输入校验 fail-closed：actor/reasonCode/evidenceRef/revision', () => {
  const { store, service, close } = makeEnv();
  try {
    const record = capture(service, 'k-hold-1');
    assert.throws(() => setRevisionHold(store, ctx(), {
      knowledgeId: 'k-hold-1', revision: record.revision, expectedVersion: 0, held: true,
      reasonCode: 'TEST_ARTIFACT', evidenceRef: 'EVID-KG5-0001',
    }), /KNOWLEDGE_HOLD_ACTOR_INVALID/, '缺 actor 拒绝');
    assert.throws(() => hold(store, { revision: record.revision, reasonCode: 'MADE_UP' }), /KNOWLEDGE_HOLD_INPUT_INVALID/);
    for (const bad of ['../etc/passwd', 'http://x.example/z', 'a@b.c', 'has space', '']) {
      assert.throws(() => hold(store, { revision: record.revision, evidenceRef: bad }), /KNOWLEDGE_HOLD_EVIDENCE_INVALID/, bad);
    }
    const refRecord = capture(service, 'k-hold-ref');
    assert.deepEqual(hold(store, { knowledgeId: 'k-hold-ref', revision: refRecord.revision, evidenceRef: 'EVID.9001-ok' }),
      { held: true, version: 1, changed: true }, '封闭格式内 evidenceRef 可用');
    assert.throws(() => hold(store, { revision: 0 }), /KNOWLEDGE_REVISION_INVALID/);
  } finally { close(); }
});

test('种子判定按 plugin+knowledge 精确对齐：跨插件种子不误判、同插件种子仍拒绝（r3）', () => {
  const { store, service, close } = makeEnv();
  try {
    const record = capture(service, 'k-hold-seed');
    store.setSeedState('other-plugin', 'k-hold-seed', 'digest-seed-cross', '1.0.0');
    assert.deepEqual(hold(store, { knowledgeId: 'k-hold-seed', revision: record.revision }),
      { held: true, version: 1, changed: true }, '他插件同名 knowledge_id 种子不得拦截');
    assert.deepEqual(release(store, record.revision, 1), { held: false, version: 2, changed: true });
    store.setSeedState('demo', 'k-hold-seed', record.contentDigest, '1.0.0');
    assert.throws(() => hold(store, { knowledgeId: 'k-hold-seed', revision: record.revision, expectedVersion: 2 }),
      /KNOWLEDGE_HOLD_SEED_REJECTED/, '同插件种子仍拒绝');
  } finally { close(); }
});

test('已暂挂当前 CANDIDATE 拒 capture 穿透；同摘要幂等不受影响；解除后可换版（r3）', () => {
  const { store, service, close } = makeEnv();
  try {
    const record = capture(service, 'k-hold-1');
    hold(store, { revision: record.revision });
    assert.throws(() => capture(service, 'k-hold-1', { title: '穿透修订' }, record.revision),
      /KNOWLEDGE_REVISION_HELD/, '已暂挂候选不得被 capture 穿透');
    const replay = capture(service, 'k-hold-1', {}, record.revision);
    assert.equal(replay.revision, record.revision, '同摘要幂等重放无副作用');
    assert.equal(service.get(ctx(), 'k-hold-1').revision, record.revision, '穿透拒绝后无新修订');
    assert.deepEqual(release(store, record.revision, 1), { held: false, version: 2, changed: true });
    const record2 = capture(service, 'k-hold-1', { title: 'k-hold-1 修订二' }, record.revision);
    assert.equal(record2.revision, 2, '解除隔离后可正常换版');
  } finally { close(); }
});

test('旧标记可解除：历史修订恢复走 CAS，不复活不改终态（r3）', () => {
  const { store, service, close } = makeEnv();
  try {
    const record = capture(service, 'k-hold-1');
    hold(store, { revision: record.revision });
    // r4 冻结后 activate 不再能制造 ACTIVE+held；此处参数化 UPDATE 仅模拟 r2 时代激活先于冻结的
    // 残留旧标记历史现场（生产侧此类残留经迁移清理，不经业务流再造）。
    store.getConnection().execute(
      "UPDATE knowledge_revisions SET state=? WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=?",
      ['ACTIVE', 'k-hold-1', record.revision, 'acme', 'eu'],
    );
    const record2 = capture(service, 'k-hold-1', { title: 'k-hold-1 修订二' }, record.revision);
    assert.equal(record2.revision, 2, 'ACTIVE 残留旧标记不拦截 capture（与 setState 仅约束 CANDIDATE 同口径）');
    assert.throws(() => hold(store, { revision: record.revision, expectedVersion: 1 }),
      /KNOWLEDGE_HOLD_REVISION_NOT_CURRENT/, '历史修订拒隔离');
    assert.throws(() => hold(store, { revision: 99 }), /KNOWLEDGE_HOLD_REVISION_NOT_CURRENT/, '不存在修订拒绝');
    assert.throws(() => release(store, record2.revision, 0), /KNOWLEDGE_HOLD_NOT_HELD/, '无生效标记恢复拒绝');
    assert.deepEqual(release(store, record.revision, 1), { held: false, version: 2, changed: true }, '历史精确标记可解除');
    assert.equal(isRevisionHeld(store, ctx(), 'k-hold-1', record.revision), false);
    assert.equal(store.get('k-hold-1', record.revision, { orgId: 'acme', region: 'eu' }).state, 'ACTIVE', '不复活不改终态');
    assert.equal(store.get('k-hold-1', record2.revision, { orgId: 'acme', region: 'eu' }).state, 'CANDIDATE');
  } finally { close(); }
});

// ---- KG5-TX r3 真并发（独立连接/独立进程）：双向锁等待+超时、同版 CAS、捕获↔状态迁移 ----
const TSX_LOADER = createRequire(join(PACKAGE_ROOT, 'scripts', 'run-tests.mjs')).resolve('tsx');
const SRC_STORE_URL = pathToFileURL(join(PACKAGE_ROOT, 'src', 'store.ts')).href;
const SRC_HOLD_URL = pathToFileURL(join(PACKAGE_ROOT, 'src', 'revision-hold.ts')).href;
const SRC_FIXTURE_URL = pathToFileURL(join(PACKAGE_ROOT, 'tests', 'fixtures', 'safe-receipt-catalogue.mjs')).href;
/** 并发夹具 worker：独立进程开独立连接，ready→start 握手后按场景执行；hold-commit/capture-commit
 *  在外层事务内持锁 sleepSync(holdMs) 制造真实锁等待窗口（Atomics.wait 同步睡眠）。 */
const RACE_WORKER_SOURCE = `
const [storeUrl, holdUrl, fixtureUrl, specJson] = process.argv.slice(-4);
const { KnowledgeStore, KnowledgeService } = await import(storeUrl);
const { setRevisionHold } = await import(holdUrl);
const { receiptSeed } = await import(fixtureUrl);
const spec = JSON.parse(specJson);
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const send = (m) => { try { process.send(m); } catch { /* ipc 已断开 */ } };
const store = new KnowledgeStore(spec.path);
const service = new KnowledgeService(store);
process.once('message', () => {
  try {
    let result;
    if (spec.scenario === 'hold-commit') {
      result = store.transaction(() => {
        const r = setRevisionHold(store, spec.context, spec.input);
        send({ locked: true });
        sleepSync(spec.holdMs);
        return r;
      });
    } else if (spec.scenario === 'hold') {
      result = setRevisionHold(store, spec.context, spec.input);
    } else if (spec.scenario === 'capture-commit') {
      result = store.transaction(() => {
        const r = store.insert({ ...receiptSeed(spec.draft.knowledgeId, 2), ...spec.draft }, spec.expectedRevision);
        send({ locked: true });
        sleepSync(spec.holdMs);
        return r;
      });
    } else if (spec.scenario === 'capture') {
      result = service.capture(spec.context, { ...receiptSeed(spec.draft.knowledgeId, 2), ...spec.draft }, spec.expectedRevision);
    } else if (spec.scenario === 'revoke') {
      result = service.setReviewCandidateState(spec.principal, spec.context,
        spec.input.knowledgeId, spec.input.revision, 'REVOKED', 'race', 'INCORRECT');
    } else if (spec.scenario === 'revoke-commit') {
      result = store.transaction(() => {
        const r = service.setReviewCandidateState(spec.principal, spec.context,
          spec.input.knowledgeId, spec.input.revision, 'REVOKED', 'race', 'INCORRECT');
        send({ locked: true });
        sleepSync(spec.holdMs);
        return r;
      });
    } else throw new Error('UNKNOWN_SCENARIO:' + spec.scenario);
    send({ result });
  } catch (error) {
    send({ error: String(error && error.message ? error.message : error) });
    process.exitCode = 1;
  } finally {
    try { service.close(); } catch { /* 关闭失败不阻塞退出 */ }
    process.disconnect();
  }
});
send({ ready: true });
`;
const spawnRaceWorker = (spec) => {
  const child = spawn(process.execPath,
    ['--import', pathToFileURL(TSX_LOADER).href, '--input-type=module', '-e', RACE_WORKER_SOURCE,
      SRC_STORE_URL, SRC_HOLD_URL, SRC_FIXTURE_URL, JSON.stringify(spec)],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  child.stderr.on('data', (d) => process.stderr.write(d));
  return child;
};
const waitMessage = (child, pred) => new Promise((resolvePromise, rejectPromise) => {
  const onMessage = (m) => { if (pred(m)) { child.off('message', onMessage); resolvePromise(m); } };
  child.on('message', onMessage);
  child.once('exit', (code) => rejectPromise(new Error('race worker exit ' + code)));
});
const raceCtx = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
const raceHoldInput = (knowledgeId, revision, expectedVersion, evidenceRef) => ({
  knowledgeId, revision, expectedVersion, held: true,
  reasonCode: 'TEST_ARTIFACT', evidenceRef,
});

test('真并发：隔离事务持锁提交后，capture 等锁重读拒穿透（独立连接，等待≥持锁窗口）', { timeout: 60000 }, async () => {
  const { root, store, service, close } = makeEnv();
  try {
    const record = capture(service, 'k-race');
    const holder = spawnRaceWorker({ scenario: 'hold-commit', path: join(root, 'knowledge.sqlite'), holdMs: 600,
      context: { ...raceCtx, actorId: 'op-race-1' }, input: raceHoldInput('k-race', record.revision, 0, 'EVID-KG5-RACE-1') });
    const capturer = spawnRaceWorker({ scenario: 'capture', service: true, path: join(root, 'knowledge.sqlite'),
      context: raceCtx, draft: { knowledgeId: 'k-race', title: 'race-penetration' }, expectedRevision: record.revision });
    try {
      await waitMessage(holder, (m) => m && m.ready);
      await waitMessage(capturer, (m) => m && m.ready);
      await waitMessage(holder, (m) => m && m.locked);
      holder.send('start');
      const startedAt = Date.now();
      capturer.send('start');
      const outcome = await waitMessage(capturer, (m) => m && (m.result !== undefined || m.error));
      const waitedMs = Date.now() - startedAt;
      const committed = await waitMessage(holder, (m) => m && (m.result !== undefined || m.error));
      assert.equal(committed.error, undefined, '持有者事务应正常提交');
      assert.match(outcome.error ?? '', /KNOWLEDGE_REVISION_HELD/, '等锁后重读最新版本必须拒穿透');
      assert.ok(waitedMs >= 300, 'capture 必须真实等待行锁（实测 ' + waitedMs + 'ms），不得伪锁断言');
      assert.equal(isRevisionHeld(store, raceCtx, 'k-race', record.revision), true, '隔离已提交生效');
      assert.equal(store.get('k-race', undefined, { orgId: 'acme', region: 'eu' }).revision, record.revision, '无穿透新修订');
    } finally { holder.kill(); capturer.kill(); }
  } finally { close(); }
});

test('真并发：capture 事务持锁换版提交后，隔离等锁重读拒历史修订（独立连接，双向覆盖）', { timeout: 60000 }, async () => {
  const { root, store, service, close } = makeEnv();
  try {
    const record = capture(service, 'k-race2');
    const capturer = spawnRaceWorker({ scenario: 'capture-commit', path: join(root, 'knowledge.sqlite'), holdMs: 600,
      draft: { knowledgeId: 'k-race2', title: 'race-newrev' }, expectedRevision: record.revision });
    const holder = spawnRaceWorker({ scenario: 'hold', path: join(root, 'knowledge.sqlite'),
      context: { ...raceCtx, actorId: 'op-race-1' }, input: raceHoldInput('k-race2', record.revision, 0, 'EVID-KG5-RACE-2') });
    try {
      await waitMessage(capturer, (m) => m && m.ready);
      await waitMessage(holder, (m) => m && m.ready);
      await waitMessage(capturer, (m) => m && m.locked);
      capturer.send('start');
      const startedAt = Date.now();
      holder.send('start');
      const outcome = await waitMessage(holder, (m) => m && (m.result !== undefined || m.error));
      const waitedMs = Date.now() - startedAt;
      const committed = await waitMessage(capturer, (m) => m && (m.result !== undefined || m.error));
      assert.equal(committed.error, undefined, 'capture 事务应正常提交');
      assert.match(outcome.error ?? '', /KNOWLEDGE_HOLD_REVISION_NOT_CURRENT/, '等锁重读后目标已是新修订，拒隔离');
      assert.ok(waitedMs >= 300, 'setRevisionHold 必须真实等待行锁（实测 ' + waitedMs + 'ms）');
      const latest = store.get('k-race2', undefined, { orgId: 'acme', region: 'eu' });
      assert.equal(latest.revision, record.revision + 1, 'capture 换版已提交');
      assert.equal(isRevisionHeld(store, raceCtx, 'k-race2', record.revision), false, '旧修订未被隔离');
    } finally { capturer.kill(); holder.kill(); }
  } finally { close(); }
});

test('真并发：同版 CAS 同刻竞争，恰好一胜一 KNOWLEDGE_HOLD_VERSION_STALE（独立连接）', { timeout: 60000 }, async () => {
  const { root, store, service, close } = makeEnv();
  try {
    const record = capture(service, 'k-race3');
    const workers = [0, 1].map(() => spawnRaceWorker({ scenario: 'hold', path: join(root, 'knowledge.sqlite'),
      context: { ...raceCtx, actorId: 'op-race-1' },
      input: raceHoldInput('k-race3', record.revision, 0, 'EVID-KG5-RACE-3') }));
    try {
      await Promise.all(workers.map((w) => waitMessage(w, (m) => m && m.ready)));
      workers.forEach((w) => w.send('start'));
      const outcomes = await Promise.all(
        workers.map((w) => waitMessage(w, (m) => m && (m.result !== undefined || m.error))));
      const wins = outcomes.filter((o) => o.result !== undefined);
      const stales = outcomes.filter((o) => /KNOWLEDGE_HOLD_VERSION_STALE/.test(o.error ?? ''));
      assert.equal(wins.length, 1, '同版 CAS 恰好一胜');
      assert.equal(stales.length, 1, '败者必须 KNOWLEDGE_HOLD_VERSION_STALE');
      assert.deepEqual(wins[0].result, { held: true, version: 1, changed: true });
      assert.equal(isRevisionHeld(store, raceCtx, 'k-race3', record.revision), true);
    } finally { workers.forEach((w) => w.kill()); }
  } finally { close(); }
});

test('真并发双向交错：capture↔撤销同修订行，两方向各覆盖合法结局、状态一致、持锁信号+阻塞证据', { timeout: 60000 }, async () => {
  const { root, store, service, close } = makeEnv();
  const ns = { orgId: 'acme', region: 'eu' };
  const dbPath = join(root, 'knowledge.sqlite');
  const raceOperator = { actorId: 'op-race-1', kind: 'operator', orgId: 'acme', region: 'eu' };
  try {
    // 方向一：capture 先锁（撤销方在 locked 信号后才启动）→ 撤销撞 CAS CONFLICT（合法结局 A），旧状态不变。
    const record = capture(service, 'k-race4');
    const capturer = spawnRaceWorker({ scenario: 'capture-commit', path: dbPath, holdMs: 500,
      draft: { knowledgeId: 'k-race4', title: 'race-vs-revoke-a' }, expectedRevision: record.revision });
    const revoker = spawnRaceWorker({ scenario: 'revoke', path: dbPath,
      principal: raceOperator, context: raceCtx, input: { knowledgeId: 'k-race4', revision: record.revision } });
    try {
      await waitMessage(capturer, (m) => m && m.ready);
      await waitMessage(revoker, (m) => m && m.ready);
      await waitMessage(capturer, (m) => m && m.locked);
      capturer.send('start');
      revoker.send('start');
      const captureOutcome = await waitMessage(capturer, (m) => m && (m.result !== undefined || m.error));
      const revokeOutcome = await waitMessage(revoker, (m) => m && (m.result !== undefined || m.error));
      assert.equal(captureOutcome.error, undefined, 'capture 事务应正常提交');
      assert.match(revokeOutcome.error ?? '', /KNOWLEDGE_REVIEW_REVISION_CONFLICT/,
        '换版提交后撤销旧修订必须 CAS 冲突（串行化证明），不得丢逻辑');
      assert.equal(store.get('k-race4', record.revision, ns).state, 'CANDIDATE', '旧修订状态未被并发改写');
      assert.equal(store.get('k-race4', record.revision + 1, ns).state, 'CANDIDATE', '新修订已提交');
      assert.equal(isRevisionHeld(store, raceCtx, 'k-race4', record.revision), false);
    } finally { capturer.kill(); revoker.kill(); }
    // 方向二：撤销先锁（capture 方在 locked 信号后才启动）→ capture 等锁后在 REVOKED 基线上换版（合法结局 B），旧状态不变。
    const record2 = capture(service, 'k-race4b');
    const revoker2 = spawnRaceWorker({ scenario: 'revoke-commit', path: dbPath, holdMs: 500,
      principal: raceOperator, context: raceCtx, input: { knowledgeId: 'k-race4b', revision: record2.revision } });
    const capturer2 = spawnRaceWorker({ scenario: 'capture', path: dbPath,
      context: raceCtx, draft: { knowledgeId: 'k-race4b', title: 'race-vs-revoke-b' }, expectedRevision: record2.revision });
    try {
      await waitMessage(revoker2, (m) => m && m.ready);
      await waitMessage(capturer2, (m) => m && m.ready);
      await waitMessage(revoker2, (m) => m && m.locked);
      revoker2.send('start');
      const startedAt = Date.now();
      capturer2.send('start');
      const capOutcome = await waitMessage(capturer2, (m) => m && (m.result !== undefined || m.error));
      const waitedMs = Date.now() - startedAt;
      const revOutcome = await waitMessage(revoker2, (m) => m && (m.result !== undefined || m.error));
      assert.equal(revOutcome.error, undefined, '撤销事务应正常提交');
      assert.equal(capOutcome.error, undefined, '等锁后 capture 应在 REVOKED 基线上换版成功');
      assert.equal(capOutcome.result?.revision, record2.revision + 1, 'capture 产出下一修订');
      assert.ok(waitedMs >= 300, 'capture 必须真实等待撤销方行锁（实测 ' + waitedMs + 'ms，辅助阻塞证据）');
      assert.equal(store.get('k-race4b', record2.revision, ns).state, 'REVOKED', '撤销保持，capture 不改旧终态');
      assert.equal(store.get('k-race4b', record2.revision + 1, ns).state, 'CANDIDATE', '新修订为候选');
      assert.equal(isRevisionHeld(store, raceCtx, 'k-race4b', record2.revision), false);
    } finally { revoker2.kill(); capturer2.kill(); }
  } finally { close(); }
});
