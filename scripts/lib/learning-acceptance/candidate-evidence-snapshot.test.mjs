/** DEC2B3B2AX：candidate-evidence-snapshot.mjs 无库契约测试（node:test，全内存假源，不触 PG）。
 *
 *  覆盖：单次远程预取与精确引用集绑定；候选 ID 不可空、不得自报证据或裸枚举；读取器响应不得
 *  多/缺/重复/串域；记录与候选修订摘要、run、域、知识引用逐项绑定；错修订、串域、重放、撤回；
 *  五口预取拒异常/thenable/空值/形状坏；防可变引用（克隆深冻结、危险键拒收）；同步回调与 finally 关闭；
 *  与真实 evidence-binder 联测（Node 24 registerHooks 精确映射真实 TS 原件取得真实摘要，动态加载后
 *  立即注销；合法快照端口消费三口实际绑定、越域、重放、撤回、篡改摘要由真实摘要链拒）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import {
  CANDIDATE_SNAPSHOT_METHODS,
  withCandidateEvidenceSnapshot,
} from './candidate-evidence-snapshot.mjs';

const BINDER_URL = new URL('./evidence-binder.mjs', import.meta.url).href;
const PATTERN_PUBLIC_LIB_URL = new URL('../../../packages/platform-knowledge/lib/experience/pattern-public.js', import.meta.url).href;
const SRC_ROOT_URL = new URL('../../../packages/platform-knowledge/src/', import.meta.url).href;
const PATTERN_PUBLIC_SRC_URL = new URL('experience/pattern-public.ts', SRC_ROOT_URL).href;
const PATTERN_V1_SRC_URL = new URL('experience/pattern-v1.ts', SRC_ROOT_URL).href;
const CANDIDATE_PATTERN_SRC_URL = new URL('experience/candidate-pattern.ts', SRC_ROOT_URL).href;
const DECISION_EVIDENCE_V1_SRC_URL = new URL('feedback/decision-evidence-v1.ts', SRC_ROOT_URL).href;
const NEXT_ROUND_AUTHORITY_SRC_URL = new URL('feedback/next-round-authority.ts', SRC_ROOT_URL).href;
/** 精确父+精确说明符→真实 TS 原件（逐条列出，不泛化目录匹配；缺项由 nextResolve 显式报具体路径）。 */
const TS_IMPORT_MAP = new Map([
  [`${PATTERN_PUBLIC_SRC_URL}\n./pattern-v1.js`, PATTERN_V1_SRC_URL],
  [`${PATTERN_PUBLIC_SRC_URL}\n./candidate-pattern.js`, CANDIDATE_PATTERN_SRC_URL],
  [`${PATTERN_V1_SRC_URL}\n../feedback/decision-evidence-v1.js`, DECISION_EVIDENCE_V1_SRC_URL],
  [`${DECISION_EVIDENCE_V1_SRC_URL}\n./next-round-authority.js`, NEXT_ROUND_AUTHORITY_SRC_URL],
  [`${CANDIDATE_PATTERN_SRC_URL}\n./pattern-v1.js`, PATTERN_V1_SRC_URL],
]);

let realBinder = null;

/** 仅测试进程内：限定精确父（真实 binder）与精确目标（正式产物路径）映射到真实 TS 原件，
 *  动态加载完成后 finally 注销，不注册全局解析、不构建、不写 lib、不影响生产。 */
async function getRealBinder() {
  if (realBinder !== null) return realBinder;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === PATTERN_PUBLIC_LIB_URL && context.parentURL === BINDER_URL) {
        return { url: PATTERN_PUBLIC_SRC_URL, shortCircuit: true };
      }
      const mapped = TS_IMPORT_MAP.get(`${context.parentURL}\n${specifier}`);
      if (mapped !== undefined) return { url: mapped, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  try {
    realBinder = await import(BINDER_URL);
    return realBinder;
  } finally {
    hooks.deregister();
  }
}

const TARGET = { objectType: 'artifact', businessObjectId: 'k-1', version: '1.0.0', revision: 2, sha256: 'a'.repeat(64) };
const KNOWLEDGE_REF = { entryId: 'k-1', revision: 3, contentDigest: 'b'.repeat(64), scope: 'project' };
const NEXT_CHECK = { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING' };
const DEFAULT_CANDIDATE = Object.freeze({
  knowledgeId: 'k-1',
  revision: 3,
  contentDigest: 'b'.repeat(64),
  runId: 'run-R1',
  projectId: 'proj-1',
  scenarioId: 'scene-1',
  evidenceRefs: Object.freeze([
    Object.freeze({ evidenceId: 'ev-1', digest: 'c'.repeat(64) }),
    Object.freeze({ evidenceId: 'ev-2', digest: 'd'.repeat(64) }),
  ]),
});

function makeRecord(evidenceId, over = {}) {
  return {
    schemaVersion: 'decision-evidence/v1',
    evidenceId,
    idempotencyKey: `idem-${evidenceId}`,
    runId: 'run-R1',
    projectId: 'proj-1',
    scenarioId: 'scene-1',
    roleId: 'role-1',
    target: { ...TARGET },
    knowledgeRef: { ...KNOWLEDGE_REF },
    decision: 'ADOPTED',
    reasonCode: 'APPLICABLE',
    rationale: 'ok',
    nextRoundCheck: { ...NEXT_CHECK },
    usageEvents: [{ kind: 'RETRIEVED', eventId: `u-${evidenceId}`, runId: 'run-R1' }],
    observedAt: '2026-01-01T00:00:00Z',
    sourceEventId: `src-${evidenceId}`,
    state: 'ACTIVE',
    ...over,
  };
}

function makeReceipt(evidenceId, receiptId) {
  return {
    evidenceId,
    plannedRoundId: 'round-2',
    criterionId: 'crit-1',
    outcome: 'IMPROVED',
    receiptId,
    observedAt: '2026-01-02T00:00:00Z',
  };
}

function defaultRecords() {
  return new Map([['ev-1', makeRecord('ev-1')], ['ev-2', makeRecord('ev-2')]]);
}

function defaultReceipts() {
  return new Map([
    ['ev-1', [makeReceipt('ev-1', 'rcpt-2')]],
    ['ev-2', [makeReceipt('ev-2', 'rcpt-3')]],
  ]);
}

function defaultLinks() {
  return new Map([
    ['ev-1', { evidenceId: 'ev-1', receiptId: 'rcpt-r1' }],
    ['ev-2', { evidenceId: 'ev-2', receiptId: 'rcpt-r1' }],
  ]);
}

function makeSource(over = {}) {
  const state = {
    records: over.records ?? defaultRecords(),
    knowledge: over.knowledge ?? new Map([['k-1', { revision: 3, contentDigest: 'b'.repeat(64), scope: 'project' }]]),
    retracted: over.retracted ?? new Set(),
    receipts: over.receipts ?? defaultReceipts(),
    links: over.links ?? defaultLinks(),
  };
  const calls = { get: [], retracted: [], receipts: [], knowledge: [], link: [] };
  const port = {
    decisionEvidenceGet: (id) => { calls.get.push(id); return state.records.get(id); },
    decisionEvidenceRetracted: (id) => { calls.retracted.push(id); return state.retracted.has(id); },
    nextRoundReceiptsFor: (id) => { calls.receipts.push(id); return state.receipts.get(id); },
    knowledgeRevisionGet: (id) => { calls.knowledge.push(id); return state.knowledge.get(id); },
    evidenceReceiptLinkGet: (id) => { calls.link.push(id); return state.links.get(id); },
    ...(over.methods ?? {}),
  };
  return { state, calls, port };
}

function buildParts(over = {}) {
  const source = makeSource(over.sourceOver);
  const readerCalls = [];
  const reader = over.reader ?? (async (locator) => {
    readerCalls.push(locator);
    return Object.prototype.hasOwnProperty.call(over, 'response') ? over.response : DEFAULT_CANDIDATE;
  });
  const base = {
    trustedReader: reader,
    candidateLocator: over.locator ?? { knowledgeId: 'k-1', revision: 3 },
    trustedPort: over.port ?? source.port,
  };
  const options = over.options ? { ...base, ...over.options } : base;
  if (over.omit) delete options[over.omit];
  return { source, readerCalls, options };
}

function assertSnapshotCode(error, code) {
  assert.ok(error instanceof Error, 'expected Error');
  assert.equal(error.message, `CANDIDATE_SNAPSHOT_${code}`);
}

async function expectFail(over, code) {
  const { options, readerCalls } = buildParts(over);
  await assert.rejects(
    () => withCandidateEvidenceSnapshot(options, () => 'never'),
    (error) => {
      assertSnapshotCode(error, code);
      return true;
    },
  );
  return readerCalls;
}

/** 以真实 binder 的真实摘要函数为默认引用集生成 pattern（无假摘要）。 */
async function realPattern(over = {}) {
  const binder = await getRealBinder();
  const records = defaultRecords();
  return {
    evidenceRefs: ['ev-1', 'ev-2'].map((id) => ({
      evidenceId: id,
      digest: binder.candidateEvidenceDigest(records.get(id)),
    })),
    scope: { projectId: 'proj-1', sceneId: 'scene-1' },
    ...over,
  };
}

async function runBinder(over = {}) {
  const binder = await getRealBinder();
  const { options, source, readerCalls } = buildParts(over);
  let captured = null;
  const pattern = over.pattern ?? await realPattern();
  const value = await withCandidateEvidenceSnapshot(options, (port, snapshot) => {
    captured = { port, snapshot };
    return binder.bindTrustedPatternEvidence({
      pattern,
      trustedPort: port,
      candidateKnowledgeId: 'k-1',
      candidateRevision: over.candidateRevision ?? 3,
      reviewRunId: over.reviewRunId ?? 'run-R1',
      currentRoundId: 'round-3',
      receiptId: 'rcpt-r1',
      registeredReceiptId: 'rcpt-r1',
    });
  });
  return { value, source, readerCalls, captured };
}

test('五口方法名与真实 binder 签名一致', async () => {
  const binder = await getRealBinder();
  assert.deepEqual([...CANDIDATE_SNAPSHOT_METHODS], [...binder.TRUSTED_PORT_METHODS]);
});

test('单次远程预取、精确引用集绑定、同步回调后端口关闭', async () => {
  const { options, source, readerCalls } = buildParts();
  let captured = null;
  const result = await withCandidateEvidenceSnapshot(options, (port, snapshot) => {
    captured = {
      port,
      snapshot,
      record: port.decisionEvidenceGet('ev-1'),
      retracted: port.decisionEvidenceRetracted('ev-1'),
      receipts: port.nextRoundReceiptsFor('ev-1'),
      link: port.evidenceReceiptLinkGet('ev-1'),
      knowledge: port.knowledgeRevisionGet('k-1'),
    };
    assert.throws(() => port.decisionEvidenceGet('ev-9'), /CANDIDATE_SNAPSHOT_NOT_PREFETCHED/);
    assert.throws(() => port.knowledgeRevisionGet('k-2'), /CANDIDATE_SNAPSHOT_NOT_PREFETCHED/);
    return 'done';
  });
  assert.equal(result, 'done');
  assert.equal(readerCalls.length, 1);
  assert.deepEqual(readerCalls[0], { knowledgeId: 'k-1', revision: 3 });
  assert.equal(Object.isFrozen(readerCalls[0]), true);
  assert.deepEqual(source.calls.knowledge, ['k-1']);
  assert.deepEqual(source.calls.get, ['ev-1', 'ev-2']);
  assert.deepEqual(source.calls.retracted, ['ev-1', 'ev-2']);
  assert.deepEqual(source.calls.receipts, ['ev-1', 'ev-2']);
  assert.deepEqual(source.calls.link, ['ev-1', 'ev-2']);
  assert.equal(captured.record.evidenceId, 'ev-1');
  assert.equal(captured.retracted, false);
  assert.equal(captured.receipts.length, 1);
  assert.equal(captured.link.receiptId, 'rcpt-r1');
  assert.equal(captured.knowledge.revision, 3);
  assert.equal(captured.snapshot.finalAuthorization, false);
  assert.deepEqual([...captured.snapshot.candidate.evidenceIds], ['ev-1', 'ev-2']);
  assert.deepEqual(Object.keys(captured.port).sort(), [...CANDIDATE_SNAPSHOT_METHODS].sort());
  for (const method of CANDIDATE_SNAPSHOT_METHODS) assert.equal(captured.port[method].length, 1);
  assert.throws(() => captured.port.decisionEvidenceGet('ev-1'), /CANDIDATE_SNAPSHOT_CLOSED/);
  assert.throws(() => captured.port.knowledgeRevisionGet('k-1'), /CANDIDATE_SNAPSHOT_CLOSED/);
});

test('输入守卫：候选ID不可空，不得夹带自报证据或裸枚举', async () => {
  assert.equal((await expectFail({ locator: { knowledgeId: '', revision: 3 } }, 'LOCATOR_INVALID')).length, 0);
  assert.equal((await expectFail({ locator: { knowledgeId: ' k-1 ', revision: 3 } }, 'LOCATOR_INVALID')).length, 0);
  assert.equal((await expectFail({ locator: { knowledgeId: 7, revision: 3 } }, 'LOCATOR_INVALID')).length, 0);
  assert.equal((await expectFail({ locator: { knowledgeId: 'k-1', revision: 0 } }, 'LOCATOR_INVALID')).length, 0);
  assert.equal((await expectFail({ locator: { knowledgeId: 'k-1', revision: '3' } }, 'LOCATOR_INVALID')).length, 0);
  assert.equal((await expectFail({ locator: { knowledgeId: 'k-1', revision: 3, evidenceRefs: [] } }, 'LOCATOR_INVALID')).length, 0);
  assert.equal((await expectFail({ options: { evidenceRefs: [] } }, 'OPTIONS_KEY')).length, 0);
  assert.equal((await expectFail({ options: { evidence: [] } }, 'OPTIONS_KEY')).length, 0);
  assert.equal((await expectFail({ options: { evidenceIds: ['ev-1'] } }, 'OPTIONS_KEY')).length, 0);
  assert.equal((await expectFail({ options: { records: [] } }, 'OPTIONS_KEY')).length, 0);
  await expectFail({ omit: 'trustedReader' }, 'OPTIONS_SHAPE');
  await expectFail({ options: { trustedReader: 'nope' } }, 'READER_NOT_FUNCTION');
  const { port } = makeSource();
  await expectFail({ port: { ...port, nextRoundReceiptsFor: undefined } }, 'PORT_UNAVAILABLE');
  await assert.rejects(
    () => withCandidateEvidenceSnapshot(buildParts().options, 'not-a-function'),
    (error) => {
      assertSnapshotCode(error, 'CALLBACK_NOT_FUNCTION');
      return true;
    },
  );
});

test('读取器响应不得多缺重复，且必须与权威定位一致', async () => {
  await expectFail({ response: { ...DEFAULT_CANDIDATE, extra: 1 } }, 'READER_RESPONSE_INVALID');
  const { runId, ...withoutRunId } = DEFAULT_CANDIDATE;
  await expectFail({ response: withoutRunId }, 'READER_RESPONSE_INVALID');
  await expectFail({ response: { ...DEFAULT_CANDIDATE, knowledgeId: 'k-2' } }, 'CANDIDATE_MISMATCH');
  await expectFail({ response: { ...DEFAULT_CANDIDATE, revision: 4 } }, 'CANDIDATE_MISMATCH');
  await expectFail({ response: { ...DEFAULT_CANDIDATE, contentDigest: 'bad' } }, 'READER_RESPONSE_INVALID');
  await expectFail({ response: { ...DEFAULT_CANDIDATE, evidenceRefs: [] } }, 'REFS_INVALID');
  await expectFail({
    response: {
      ...DEFAULT_CANDIDATE,
      evidenceRefs: [{ evidenceId: 'ev-1', digest: 'c'.repeat(64) }, { evidenceId: 'ev-1', digest: 'd'.repeat(64) }],
    },
  }, 'REFS_DUPLICATE');
  await expectFail({
    response: {
      ...DEFAULT_CANDIDATE,
      evidenceRefs: [{ evidenceId: 'ev-1', digest: 'c'.repeat(64) }, { evidenceId: 'ev-2', digest: 'c'.repeat(64) }],
    },
  }, 'REFS_DUPLICATE');
  await expectFail({
    response: { ...DEFAULT_CANDIDATE, evidenceRefs: [{ evidenceId: 'ev-1', digest: 'c'.repeat(64), extra: 1 }] },
  }, 'REFS_INVALID');
  await expectFail({ reader: async () => { throw new Error('remote-down'); } }, 'READER_FAILED');
  await expectFail({ response: null }, 'READER_RESPONSE_INVALID');
});

test('绑定失配：错修订/错摘要/串域/重放/证据ID错配/知识漂移一律拒', async () => {
  const withRecord = (evidenceId, over) => new Map([
    ['ev-1', makeRecord('ev-1', over)],
    ['ev-2', makeRecord('ev-2')],
  ]);
  await expectFail({ sourceOver: { records: withRecord('ev-1', { knowledgeRef: { ...KNOWLEDGE_REF, revision: 4 } }) } }, 'RECORD_REVISION_MISMATCH');
  await expectFail({ sourceOver: { records: withRecord('ev-1', { knowledgeRef: { ...KNOWLEDGE_REF, contentDigest: 'e'.repeat(64) } }) } }, 'RECORD_DIGEST_MISMATCH');
  await expectFail({ sourceOver: { records: withRecord('ev-1', { knowledgeRef: { ...KNOWLEDGE_REF, entryId: 'k-2' } }) } }, 'RECORD_MISMATCH');
  await expectFail({ sourceOver: { records: withRecord('ev-1', { knowledgeRef: { ...KNOWLEDGE_REF, scope: 'shared' } }) } }, 'RECORD_MISMATCH');
  await expectFail({ sourceOver: { records: withRecord('ev-1', { projectId: 'proj-2' }) } }, 'RECORD_DOMAIN_MISMATCH');
  await expectFail({ sourceOver: { records: withRecord('ev-1', { scenarioId: 'scene-2' }) } }, 'RECORD_DOMAIN_MISMATCH');
  await expectFail({ sourceOver: { records: withRecord('ev-1', { runId: 'run-R9' }) } }, 'RECORD_RUN_MISMATCH');
  await expectFail({ sourceOver: { records: withRecord('ev-1', { evidenceId: 'ev-9' }) } }, 'RECORD_MISMATCH');
  await expectFail({ sourceOver: { records: withRecord('ev-1', { target: { ...TARGET, businessObjectId: 'k-2' } }) } }, 'RECORD_MISMATCH');
  await expectFail({ sourceOver: { knowledge: new Map([['k-1', { revision: 4, contentDigest: 'b'.repeat(64), scope: 'project' }]]) } }, 'KNOWLEDGE_MISMATCH');
  await expectFail({ sourceOver: { knowledge: new Map([['k-1', { revision: 3, contentDigest: 'e'.repeat(64), scope: 'project' }]]) } }, 'KNOWLEDGE_MISMATCH');
  await expectFail({ sourceOver: { knowledge: new Map([['k-1', { revision: 3, contentDigest: 'b'.repeat(64), scope: 'shared' }]]) } }, 'RECORD_MISMATCH');
  await expectFail({ sourceOver: { records: new Map([['ev-1', makeRecord('ev-1')]]) } }, 'PORT_EMPTY');
});

test('五口预取拒异常、thenable、空值伪成功与形状坏', async () => {
  await expectFail({ sourceOver: { methods: { decisionEvidenceGet: () => { throw new Error('boom'); } } } }, 'PORT_CALL_FAILED');
  await expectFail({ sourceOver: { methods: { decisionEvidenceGet: () => Promise.resolve(makeRecord('ev-1')) } } }, 'PORT_THENABLE');
  await expectFail({ sourceOver: { methods: { decisionEvidenceRetracted: () => undefined } } }, 'PORT_EMPTY');
  await expectFail({ sourceOver: { methods: { decisionEvidenceRetracted: () => 'false' } } }, 'RETRACT_SHAPE_INVALID');
  await expectFail({ sourceOver: { methods: { nextRoundReceiptsFor: () => null } } }, 'PORT_EMPTY');
  await expectFail({ sourceOver: { methods: { nextRoundReceiptsFor: () => ({}) } } }, 'RECEIPTS_INVALID');
  await expectFail({
    sourceOver: {
      receipts: new Map([['ev-1', [makeReceipt('ev-1', 'rcpt-2')]], ['ev-2', [makeReceipt('ev-2', 'rcpt-2')]]]),
    },
  }, 'RECEIPT_DUPLICATE');
  await expectFail({
    sourceOver: { receipts: new Map([['ev-1', [makeReceipt('ev-9', 'rcpt-2')]], ['ev-2', [makeReceipt('ev-2', 'rcpt-3')]]]) },
  }, 'RECEIPT_MISMATCH');
  await expectFail({
    sourceOver: { receipts: new Map([['ev-1', [{ ...makeReceipt('ev-1', 'rcpt-2'), extra: 1 }]], ['ev-2', [makeReceipt('ev-2', 'rcpt-3')]]]) },
  }, 'RECEIPTS_INVALID');
  await expectFail({ sourceOver: { links: new Map([['ev-1', { evidenceId: 'ev-1', receiptId: 'rcpt-r1' }]]) } }, 'PORT_EMPTY');
  await expectFail({
    sourceOver: { links: new Map([['ev-1', { evidenceId: 'ev-9', receiptId: 'rcpt-r1' }], ['ev-2', { evidenceId: 'ev-2', receiptId: 'rcpt-r1' }]]) },
  }, 'LINK_INVALID');
  await expectFail({
    sourceOver: { methods: { knowledgeRevisionGet: () => Promise.resolve({ revision: 3, contentDigest: 'b'.repeat(64), scope: 'project' }) } },
  }, 'PORT_THENABLE');
  await expectFail({
    sourceOver: { methods: { evidenceReceiptLinkGet: () => { throw new Error('link-boom'); } } },
  }, 'PORT_CALL_FAILED');
});

test('防可变引用：预取值克隆深冻结，源对象事后改写不影响', async () => {
  const { options, source } = buildParts();
  let captured = null;
  await withCandidateEvidenceSnapshot(options, (port, snapshot) => {
    source.state.records.get('ev-1').runId = 'run-X';
    source.state.records.get('ev-1').knowledgeRef.revision = 9;
    source.state.knowledge.get('k-1').revision = 9;
    captured = {
      snapshot,
      record: port.decisionEvidenceGet('ev-1'),
      knowledge: port.knowledgeRevisionGet('k-1'),
    };
  });
  assert.equal(captured.record.runId, 'run-R1');
  assert.equal(captured.record.knowledgeRef.revision, 3);
  assert.equal(captured.knowledge.revision, 3);
  assert.equal(Object.isFrozen(captured.record), true);
  assert.equal(Object.isFrozen(captured.record.knowledgeRef), true);
  assert.equal(Object.isFrozen(captured.snapshot), true);
  assert.equal(Object.isFrozen(captured.snapshot.candidate), true);
  assert.equal(Object.isFrozen(captured.snapshot.evidenceRefs), true);
  assert.equal(Object.isFrozen(captured.snapshot.entries[0].nextRoundReceipts), true);
  assert.throws(() => { captured.record.runId = 'run-Y'; }, TypeError);
  assert.throws(() => { captured.snapshot.candidate.evidenceIds.push('ev-9'); }, TypeError);
});

test('危险键拒收：JSON.parse 产生的自有 __proto__/constructor/prototype 键不得被吞或污染原型', async () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const response = JSON.parse(
      `{"knowledgeId":"k-1","revision":3,"contentDigest":"${'b'.repeat(64)}","runId":"run-R1","projectId":"proj-1","scenarioId":"scene-1","evidenceRefs":[{"evidenceId":"ev-1","digest":"${'c'.repeat(64)}"},{"evidenceId":"ev-2","digest":"${'d'.repeat(64)}"}],"${key}":{"polluted":true}}`,
    );
    assert.equal(Object.prototype.hasOwnProperty.call(response, key), true);
    await expectFail({ response }, 'RESPONSE_SHAPE');
  }
  const recordWithProto = JSON.parse(
    `{"evidenceId":"ev-1","runId":"run-R1","projectId":"proj-1","scenarioId":"scene-1","target":{"businessObjectId":"k-1"},"knowledgeRef":{"entryId":"k-1","revision":3,"contentDigest":"${'b'.repeat(64)}","scope":"project"},"__proto__":{"polluted":true}}`,
  );
  assert.equal(Object.prototype.hasOwnProperty.call(recordWithProto, '__proto__'), true);
  await expectFail({
    sourceOver: { records: new Map([['ev-1', recordWithProto], ['ev-2', makeRecord('ev-2')]]) },
  }, 'RESPONSE_SHAPE');
});

test('回调必须同步：异常上抛、thenable 拒绝且端口仍关闭', async () => {
  const boom = new Error('callback-boom');
  const { options: optsA } = buildParts();
  let retainedA = null;
  await assert.rejects(
    () => withCandidateEvidenceSnapshot(optsA, (port) => {
      retainedA = port;
      throw boom;
    }),
    (error) => error === boom,
  );
  assert.throws(() => retainedA.decisionEvidenceGet('ev-1'), /CANDIDATE_SNAPSHOT_CLOSED/);

  const { options: optsB } = buildParts();
  let retainedB = null;
  await assert.rejects(
    () => withCandidateEvidenceSnapshot(optsB, (port) => {
      retainedB = port;
      return Promise.resolve('late');
    }),
    (error) => {
      assertSnapshotCode(error, 'CALLBACK_ASYNC');
      return true;
    },
  );
  assert.throws(() => retainedB.decisionEvidenceGet('ev-1'), /CANDIDATE_SNAPSHOT_CLOSED/);
});

test('真实 binder 联测：真实摘要无过滤，三口实际绑定且不重复远程读取', async () => {
  const binder = await getRealBinder();
  const { value, source } = await runBinder();
  assert.deepEqual(value.blockers, []);
  assert.equal(value.ok, true);
  assert.equal(value.boundRefs.size, 2);
  for (const id of ['ev-1', 'ev-2']) {
    assert.equal(value.boundRefs.get(id), binder.candidateEvidenceDigest(source.state.records.get(id)));
  }
  assert.equal(source.calls.get.length, 2);
  assert.equal(source.calls.retracted.length, 2);
  assert.equal(source.calls.receipts.length, 2);
  assert.equal(source.calls.link.length, 2);
  assert.equal(source.calls.knowledge.length, 1);
});

test('真实 binder 联测：越域（pattern 域不符）命中 ACCEPTANCE_EVIDENCE_MISMATCH', async () => {
  const base = await realPattern();
  const projectMismatch = await runBinder({ pattern: { ...base, scope: { projectId: 'proj-2', sceneId: 'scene-1' } } });
  assert.equal(projectMismatch.value.ok, false);
  assert.ok(projectMismatch.value.blockers.includes('ACCEPTANCE_EVIDENCE_MISMATCH'));
  const sceneMismatch = await runBinder({ pattern: { ...base, scope: { projectId: 'proj-1', sceneId: 'scene-2' } } });
  assert.equal(sceneMismatch.value.ok, false);
  assert.ok(sceneMismatch.value.blockers.includes('ACCEPTANCE_EVIDENCE_MISMATCH'));
});

test('真实 binder 联测：重放（reviewRunId 不符）命中 ACCEPTANCE_EVIDENCE_MISMATCH', async () => {
  const { value } = await runBinder({ reviewRunId: 'run-R9' });
  assert.equal(value.ok, false);
  assert.ok(value.blockers.includes('ACCEPTANCE_EVIDENCE_MISMATCH'));
});

test('真实 binder 联测：撤回（retracted true）由 binder 命中 DECISION_EVIDENCE_RETRACTED', async () => {
  const { value, captured } = await runBinder({ sourceOver: { retracted: new Set(['ev-1']) } });
  assert.equal(value.ok, false);
  assert.ok(value.blockers.includes('DECISION_EVIDENCE_RETRACTED'));
  assert.equal(captured.snapshot.entries[0].retracted, true);
});

test('真实 binder 联测：篡改摘要（假摘要）被真实摘要链拒', async () => {
  const { value } = await runBinder({
    pattern: await realPattern({
      evidenceRefs: [{ evidenceId: 'ev-1', digest: 'c'.repeat(64) }, { evidenceId: 'ev-2', digest: 'd'.repeat(64) }],
    }),
  });
  assert.equal(value.ok, false);
  assert.ok(value.blockers.includes('ACCEPTANCE_EVIDENCE_MISMATCH'));
});

test('错修订在快照绑定层即拒，不进入 binder', async () => {
  const recordMismatch = await expectFail({
    sourceOver: {
      records: new Map([
        ['ev-1', makeRecord('ev-1', { knowledgeRef: { ...KNOWLEDGE_REF, revision: 4 } })],
        ['ev-2', makeRecord('ev-2')],
      ]),
    },
  }, 'RECORD_REVISION_MISMATCH');
  assert.equal(recordMismatch.length, 1);
  const knowledgeMismatch = await expectFail({
    sourceOver: { knowledge: new Map([['k-1', { revision: 4, contentDigest: 'b'.repeat(64), scope: 'project' }]]) },
  }, 'KNOWLEDGE_MISMATCH');
  assert.equal(knowledgeMismatch.length, 1);
});

test('快照不冒充最终授权：无授权/路由字段，仅证据与绑定', async () => {
  const { options } = buildParts();
  let snapshot = null;
  await withCandidateEvidenceSnapshot(options, (port, snap) => {
    snapshot = snap;
    return null;
  });
  assert.equal(snapshot.finalAuthorization, false);
  assert.equal('ok' in snapshot, false);
  assert.equal('route' in snapshot, false);
  assert.equal('authorized' in snapshot, false);
  assert.deepEqual(Object.keys(snapshot).sort(), ['candidate', 'entries', 'evidenceRefs', 'finalAuthorization']);
});
