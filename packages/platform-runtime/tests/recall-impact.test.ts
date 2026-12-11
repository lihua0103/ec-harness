import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRecallImpact, DefectRef, DeliveredArtifact, RecallImpactError } from '../src/delivery/index.js';

const defect = (overrides: Partial<DefectRef> = {}): DefectRef => ({
  programRef: 'program-v7',
  ruleRefs: ['rule-a', 'rule-b'],
  environmentVersion: 'env-prod-3',
  ...overrides,
});

const delivery = (overrides: Partial<DeliveredArtifact> = {}): DeliveredArtifact => ({
  deliveryId: 'dlv-1',
  state: 'DELIVERED',
  recipients: ['receiver-x'],
  runId: 'run-1',
  facts: { programRef: 'program-v7', ruleRefs: ['rule-a', 'rule-b'], environmentVersion: 'env-prod-3' },
  ...overrides,
});

test('按程序引用命中：只列程序一致的交付物，matchedBy 记命中的程序引用', () => {
  const impact = buildRecallImpact({
    defect: defect({ ruleRefs: [], environmentVersion: undefined }),
    deliveries: [
      delivery({ deliveryId: 'dlv-hit', facts: { programRef: 'program-v7' } }),
      delivery({ deliveryId: 'dlv-miss', facts: { programRef: 'program-v6' } }),
    ],
  });
  assert.deepEqual([...impact.impacted.map((entry) => entry.deliveryId)], ['dlv-hit']);
  assert.deepEqual([...impact.impacted[0].matchedBy], ['program:program-v7']);
  assert.deepEqual([...impact.unknown], []);
});

test('按规则引用命中：缺陷规则与交付物规则列表相交即受影响', () => {
  const impact = buildRecallImpact({
    defect: defect({ programRef: undefined, ruleRefs: ['rule-b'], environmentVersion: undefined }),
    deliveries: [
      delivery({ deliveryId: 'dlv-b', facts: { ruleRefs: ['rule-a', 'rule-b'] } }),
      delivery({ deliveryId: 'dlv-none', facts: { ruleRefs: ['rule-c'] } }),
    ],
  });
  assert.deepEqual([...impact.impacted.map((entry) => entry.deliveryId)], ['dlv-b']);
  assert.deepEqual([...impact.impacted[0].matchedBy], ['rule:rule-b']);
});

test('按环境版本命中：环境版本一致即受影响', () => {
  const impact = buildRecallImpact({
    defect: defect({ programRef: undefined, ruleRefs: [], environmentVersion: 'env-prod-3' }),
    deliveries: [
      delivery({ deliveryId: 'dlv-env', facts: { environmentVersion: 'env-prod-3' } }),
      delivery({ deliveryId: 'dlv-other', facts: { environmentVersion: 'env-prod-2' } }),
    ],
  });
  assert.deepEqual([...impact.impacted.map((entry) => entry.deliveryId)], ['dlv-env']);
  assert.deepEqual([...impact.impacted[0].matchedBy], ['environment:env-prod-3']);
});

test('缺陷给了某类引用而交付物该类无事实：交付 id 进 unknown，不猜测', () => {
  const impact = buildRecallImpact({
    defect: defect(),
    deliveries: [delivery({ deliveryId: 'dlv-blank', facts: {} })],
  });
  assert.deepEqual([...impact.impacted], []);
  assert.deepEqual([...impact.unknown], ['dlv-blank']);
});

test('交付物命中一类但另一类无事实：既受影响也进 unknown', () => {
  const impact = buildRecallImpact({
    defect: defect(),
    deliveries: [delivery({ deliveryId: 'dlv-partial', facts: { programRef: 'program-v7' } })],
  });
  assert.deepEqual([...impact.impacted.map((entry) => entry.deliveryId)], ['dlv-partial']);
  assert.deepEqual([...impact.unknown], ['dlv-partial']);
});

test('已撤回的交付物命中后仍列出且 alreadyWithdrawn 为 true', () => {
  const impact = buildRecallImpact({
    defect: defect({ ruleRefs: [], environmentVersion: undefined }),
    deliveries: [
      delivery({ deliveryId: 'dlv-withdrawn', state: 'WITHDRAWN' }),
      delivery({ deliveryId: 'dlv-open' }),
    ],
  });
  assert.deepEqual([...impact.impacted.map((entry) => entry.deliveryId)], ['dlv-withdrawn', 'dlv-open']);
  assert.equal(impact.impacted[0].alreadyWithdrawn, true);
  assert.equal(impact.impacted[1].alreadyWithdrawn, false);
});

test('多交付物的接收对象与受影响 Run 去重并按字典序排序', () => {
  const impact = buildRecallImpact({
    defect: defect({ ruleRefs: [], environmentVersion: undefined }),
    deliveries: [
      delivery({ deliveryId: 'dlv-a', runId: 'run-2', recipients: ['receiver-b', 'receiver-a'] }),
      delivery({ deliveryId: 'dlv-b', runId: 'run-1', recipients: ['receiver-b', 'receiver-c'] }),
      delivery({ deliveryId: 'dlv-c', runId: 'run-2', recipients: ['receiver-a'] }),
    ],
  });
  assert.deepEqual([...impact.recipients], ['receiver-a', 'receiver-b', 'receiver-c']);
  assert.deepEqual([...impact.impactedRuns], ['run-1', 'run-2']);
});

test('缺陷三类引用全空抛 RECALL_DEFECT_REF_EMPTY', () => {
  assert.throws(
    () => buildRecallImpact({ defect: { programRef: undefined, ruleRefs: [], environmentVersion: '' }, deliveries: [] }),
    (error: unknown) => error instanceof RecallImpactError && error.code === 'RECALL_DEFECT_REF_EMPTY',
    '期望 RECALL_DEFECT_REF_EMPTY',
  );
});

test('构建召回影响不改入参', () => {
  const input = { defect: defect(), deliveries: [delivery()] };
  const snapshot = structuredClone(input);
  buildRecallImpact(input);
  assert.deepEqual(input, snapshot);
});

test('程序与环境版本两侧带首尾空白仍判为命中，matchedBy 记去空白后的引用', () => {
  const impact = buildRecallImpact({
    defect: defect({ programRef: ' program-v7 ', ruleRefs: [], environmentVersion: 'env-prod-3 ' }),
    deliveries: [
      delivery({ deliveryId: 'dlv-spaced', facts: { programRef: 'program-v7  ', environmentVersion: ' env-prod-3' } }),
      delivery({ deliveryId: 'dlv-other', facts: { programRef: 'program-v6', environmentVersion: 'env-prod-2' } }),
    ],
  });
  assert.deepEqual([...impact.impacted.map((entry) => entry.deliveryId)], ['dlv-spaced']);
  assert.deepEqual([...impact.impacted[0].matchedBy], ['program:program-v7', 'environment:env-prod-3']);
  assert.deepEqual([...impact.unknown], []);
});

test('规则引用重复给出只记一次命中，保持首次出现顺序', () => {
  const impact = buildRecallImpact({
    defect: defect({ programRef: undefined, ruleRefs: ['rule-b', 'rule-a', 'rule-b '], environmentVersion: undefined }),
    deliveries: [delivery({ deliveryId: 'dlv-dup', facts: { ruleRefs: ['rule-a', 'rule-b', 'rule-a'] } })],
  });
  assert.deepEqual([...impact.impacted.map((entry) => entry.deliveryId)], ['dlv-dup']);
  assert.deepEqual([...impact.impacted[0].matchedBy], ['rule:rule-b', 'rule:rule-a']);
});
