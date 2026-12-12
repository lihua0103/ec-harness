/** KNW-13：七类知识使用事实账本持久化与调用点接线。
 *
 *  - 账本：七类事实落库、重复写幂等（fact_id 与自然键）、缺观测读回仍是未知；
 *  - 接线：固定读记 RECALLED/CONTEXT_LOADED、引用记 CITED、运行终态记 FINAL_OUTCOME、
 *    规则采用记 ARTIFACT_ADOPTED、人工纠正记 HUMAN_CORRECTED。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, KnowledgeStore, buildUsageFact, digest } from '../lib/index.js';
import { createApprovedAbstractionChecker } from '../lib/safety.js';

const KINDS = [
  'RECALLED',
  'CANDIDATE_SELECTED',
  'CONTEXT_LOADED',
  'CITED',
  'ARTIFACT_ADOPTED',
  'HUMAN_CORRECTED',
  'FINAL_OUTCOME',
];

const ABSTRACTION = {
  applicability: ['Synthetic usage fact fixture only'],
  method: 'Apply the synthetic usage fact transformation',
  validationStrategy: 'synthetic usage fact claim',
  limitations: ['Not a clinical or production rule'],
  syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
  version: '1.0.0',
};

const ctx = { pluginId: 'p', orgId: 'org-a', region: 'cn' };
const checker = createApprovedAbstractionChecker([{ abstraction: ABSTRACTION, topics: ['template'] }]);
const seed = { knowledgeId: 'knw-1', topics: ['template'], cardMeta: null, abstraction: structuredClone(ABSTRACTION) };

const withStore = (action) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw13-'));
  const store = new KnowledgeStore(join(root, 'knowledge.sqlite'));
  try {
    return action(store);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
};

const factInput = (patch = {}) => ({
  factId: `fact-${patch.kind ?? 'RECALLED'}`,
  kind: 'RECALLED',
  runId: 'run-ledger',
  roleId: 'operator',
  knowledge: { knowledgeId: 'knw-1', revision: 3 },
  observation: { observed: true, at: '2026-12-11T00:00:00.000Z', evidenceRef: 'receipt:r-1' },
  ...patch,
});

test('七类事实落库且读回保持类别与绑定', () => {
  withStore((store) => {
    for (const kind of KINDS) {
      const fact = buildUsageFact(factInput({ kind }));
      assert.notEqual(fact, null, kind);
      assert.equal(store.usageFactRecord(fact), true, kind);
    }
    const facts = store.usageFactsFor('run-ledger');
    assert.equal(facts.length, KINDS.length);
    assert.deepEqual(facts.map((fact) => fact.kind).sort(), [...KINDS].sort());
    const recalled = facts.find((fact) => fact.kind === 'RECALLED');
    assert.deepEqual(recalled.knowledge, { knowledgeId: 'knw-1', revision: 3 });
    assert.equal(recalled.observation.observed, true);
  });
});

test('重复写幂等：同一事实与同自然键都不新增行', () => {
  withStore((store) => {
    const fact = buildUsageFact(factInput());
    assert.equal(store.usageFactRecord(fact), true);
    assert.equal(store.usageFactRecord(fact), false, '同 fact_id 不新增');
    // 不同 fact_id、同 (run, kind, role, 知识修订) 自然键也不新增。
    const regenerated = buildUsageFact(factInput({ factId: 'fact-regenerated' }));
    assert.equal(store.usageFactRecord(regenerated), false, '同自然键不新增');
    assert.equal(store.usageFactsFor('run-ledger').length, 1);
  });
});

test('缺观测事实以未知读回，不伪装成已观测', () => {
  withStore((store) => {
    const fact = buildUsageFact(factInput({ kind: 'CANDIDATE_SELECTED', observation: { observed: false } }));
    assert.equal(store.usageFactRecord(fact), true);
    const [read] = store.usageFactsFor('run-ledger');
    assert.deepEqual(read.observation, { observed: false });
  });
});

test('服务调用点写入 RECALLED/CONTEXT_LOADED/CITED/FINAL_OUTCOME/ARTIFACT_ADOPTED/HUMAN_CORRECTED', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw13-wiring-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: checker });
  const store = new KnowledgeStore(service.storePath);
  try {
    const record = service.capture(ctx, seed);
    store.setState(record.knowledgeId, record.revision, 'ACTIVE', '测试激活');
    const ref = { knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest };
    const snapshot = { context: ctx, records: [ref], snapshotDigest: digest({ context: ctx, records: [ref] }) };
    service.setRunSnapshotResolver(() => ({ snapshot, context: ctx }));

    service.readPinned(ctx, { runId: 'run-read', pluginId: 'p' }, { budget: { maxItems: 5 } });
    service.cite(ctx, 'run-read', snapshot, [{ knowledgeId: ref.knowledgeId, revision: ref.revision }]);
    service.recordRunKnowledgeUsage(
      { actorId: 'service:platform-control', kind: 'service' },
      { runId: 'run-outcome', usages: [{ knowledgeId: ref.knowledgeId, revision: ref.revision, outcome: 'SUCCEEDED' }] },
    );
    service.recordRunRuleUsage(
      { actorId: 'service:platform-control', kind: 'service' },
      {
        runId: 'run-artifact',
        matrixDigest: 'a'.repeat(64),
        rules: [
          {
            ruleId: 'rule-1',
            artifactRef: { sha256: 'b'.repeat(64), page: 'EC', rowKey: '1' },
            knowledgeRefs: [{ knowledgeId: ref.knowledgeId, revision: ref.revision, contentDigest: ref.contentDigest }],
          },
        ],
      },
    );
    service.recordFeedback(
      ctx,
      { actorId: 'op-1', kind: 'operator' },
      { knowledgeId: ref.knowledgeId, revision: ref.revision, kind: 'CORRECTED', runId: 'run-corrected', correctionCode: 'INCORRECT' },
    );

    const kinds = (runId) => store.usageFactsFor(runId).map((fact) => fact.kind);
    assert.ok(kinds('run-read').includes('RECALLED'));
    assert.ok(kinds('run-read').includes('CONTEXT_LOADED'));
    assert.ok(kinds('run-read').includes('CITED'));
    assert.deepEqual(kinds('run-outcome'), ['FINAL_OUTCOME']);
    assert.deepEqual(kinds('run-artifact'), ['ARTIFACT_ADOPTED']);
    assert.deepEqual(kinds('run-corrected'), ['HUMAN_CORRECTED']);
  } finally {
    store.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
