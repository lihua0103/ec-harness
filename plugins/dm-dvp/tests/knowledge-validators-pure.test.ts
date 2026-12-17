// 纯离线单文件测试：固定知识验证套件用例逐条回归（execute 为纯逻辑，不触 DB、不代表 Agent 真实采用链路）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { dvpMethodSuite } from '../src/knowledge-validators.js';
import type { KnowledgeRecord, MethodCase } from '@ec-clinical/platform-knowledge/schema';

const recordStub = {} as KnowledgeRecord;

test('every fixed suite case executes and matches its expected value', async () => {
  const results: Array<{ id: string; ok: boolean }> = [];
  for (const testCase of dvpMethodSuite.cases) {
    const actual = await dvpMethodSuite.execute(recordStub, testCase as MethodCase);
    assert.deepEqual(actual, testCase.expected, `case ${testCase.id} mismatch`);
    results.push({ id: testCase.id, ok: true });
  }
  assert.equal(results.length, dvpMethodSuite.cases.length);
  assert.ok(results.every((r) => r.ok));
});

test('coverage/evidence caseIds resolve to unique suite cases', () => {
  const caseIds = dvpMethodSuite.cases.map((c) => c.id);
  assert.equal(new Set(caseIds).size, caseIds.length, 'suite case ids must be unique');
  assert.ok(dvpMethodSuite.coverage, 'suite coverage must be defined');
  for (const entry of dvpMethodSuite.coverage) {
    assert.ok(entry.evidence, `coverage entry ${entry.knowledgeId} must have evidence`);
    for (const evidence of entry.evidence) {
      assert.equal(evidence.suiteId, dvpMethodSuite.id);
      for (const caseId of evidence.caseIds) {
        assert.ok(caseIds.includes(caseId), `evidence caseId ${caseId} not found in suite cases`);
      }
    }
  }
});

test('unknown op throws UNSUPPORTED_VALIDATION_OP', async () => {
  const probe = {
    id: 'unknown-op-probe', group: 'negative',
    input: { op: 'unknown-op' },
  } as unknown as MethodCase;
  await assert.rejects(
    dvpMethodSuite.execute(recordStub, probe),
    /UNSUPPORTED_VALIDATION_OP/,
  );
});
