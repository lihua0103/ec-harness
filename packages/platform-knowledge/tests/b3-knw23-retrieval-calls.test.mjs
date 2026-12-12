/** 批次 3 KNW-23：检索调用账（query/filters、字典/检索版本、绑定、命中及装入清单）。
 *  - 纯核：清单去重与非法修订拒绝；filters 规范化字节稳定；
 *  - 账本：同 call_id 幂等，读回保持命中/装入清单分开；
 *  - 接线：固定读一次落一条调用账，命中与装入清单分别来自结果与上下文装配。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, KnowledgeStore, buildRetrievalCall, digest } from '../lib/index.js';
import { createApprovedAbstractionChecker } from '../lib/safety.js';

const ABSTRACTION = {
  applicability: ['Synthetic retrieval call fixture only'],
  method: 'Apply the synthetic retrieval call transformation',
  validationStrategy: 'synthetic retrieval call claim',
  limitations: ['Not a clinical or production rule'],
  syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
  version: '1.0.0',
};

const ctx = { pluginId: 'p', orgId: 'org-a', region: 'cn' };
const checker = createApprovedAbstractionChecker([{ abstraction: ABSTRACTION, topics: ['template'] }]);
const seed = { knowledgeId: 'knw-call', topics: ['template'], cardMeta: null, abstraction: structuredClone(ABSTRACTION) };

const callInput = (patch = {}) => ({
  callId: 'call-1',
  runId: 'run-call',
  roleId: 'clinical.dm',
  snapshotDigest: 'a'.repeat(64),
  query: 'dup rows',
  filters: { topics: ['template'], limit: 5 },
  resultDigest: 'b'.repeat(64),
  hits: [{ knowledgeId: 'knw-call', revision: 2 }],
  loaded: [],
  at: '2026-12-12T00:00:00.000Z',
  ...patch,
});

test('KNW-23：命中/装入清单去重，非法修订拒绝', () => {
  const call = buildRetrievalCall(callInput({
    hits: [{ knowledgeId: 'knw-call', revision: 2 }, { knowledgeId: 'knw-call', revision: 2 }],
  }));
  assert.deepEqual(call.hits, [{ knowledgeId: 'knw-call', revision: 2 }]);
  assert.throws(() => buildRetrievalCall(callInput({ hits: [{ knowledgeId: 'knw-call', revision: 0 }] })), /RETRIEVAL_CALL_INVALID/);
  assert.throws(() => buildRetrievalCall(callInput({ runId: '  ' })), /RETRIEVAL_CALL_INVALID/);
});

test('KNW-23：filters 规范化字节稳定，同 call_id 幂等', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw23-ledger-'));
  const store = new KnowledgeStore(join(root, 'knowledge.sqlite'));
  try {
    const first = buildRetrievalCall(callInput({ filters: { limit: 5, topics: ['template'] } }));
    const second = buildRetrievalCall(callInput({ filters: { topics: ['template'], limit: 5 } }));
    assert.equal(first.filters, second.filters, '选项顺序不影响落账字节');
    assert.equal(first.dictionaryVersion, 'dsh.role-dictionary/1');
    assert.equal(first.retrievalVersion, 'dsh.retrieval/1');
    assert.equal(store.retrievalCallRecord(first), true);
    assert.equal(store.retrievalCallRecord(second), false, '同 call_id 不新增');
    const [read] = store.retrievalCallsFor('run-call');
    assert.equal(read.filters, first.filters);
    assert.deepEqual(read.loaded, []);
    assert.deepEqual(read.hits, [{ knowledgeId: 'knw-call', revision: 2 }]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-23：固定读落一条调用账，命中与装入清单分开', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw23-wiring-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: checker });
  const store = new KnowledgeStore(service.storePath);
  try {
    const record = service.capture(ctx, seed);
    store.setState(record.knowledgeId, record.revision, 'ACTIVE', '测试激活');
    const ref = { knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest };
    const snapshot = { context: ctx, records: [ref], snapshotDigest: digest({ context: ctx, records: [ref] }) };
    service.setRunSnapshotResolver(() => ({ snapshot, context: ctx }));
    service.readPinned(ctx, { runId: 'run-call-live', pluginId: 'p' }, {
      query: 'synthetic',
      topics: ['template'],
      limit: 5,
      budget: { maxItems: 5 },
    });
    const calls = service.retrievalCalls('run-call-live');
    assert.equal(calls.length, 1, '一次固定读只落一条调用账');
    const [call] = calls;
    assert.equal(call.query, 'synthetic');
    assert.deepEqual(JSON.parse(call.filters), {
      topics: ['template'],
      limit: 5,
      budget: { maxItems: 5 },
    });
    assert.equal(call.snapshotDigest, snapshot.snapshotDigest);
    assert.equal('bindId' in call, false, 'legacy 内嵌快照不伪造绑定');
    assert.deepEqual(call.hits, [{ knowledgeId: ref.knowledgeId, revision: ref.revision }]);
    assert.deepEqual(call.loaded, [{ knowledgeId: ref.knowledgeId, revision: ref.revision }]);
  } finally {
    store.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
