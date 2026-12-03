// KT-3：规则级采用账（对账四元组）的平台权威面回归。
// 覆盖：引用校验（越快照 / 摘要不符抛对应码）、落账幂等（同 runId 重复 upsert 不重复计）、
// runRuleUsage 读回一致。全部合成数据；从构建产物 lib/index.js 导入（verify 先 build 再 test）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { createHash } from 'node:crypto';

import { searchChecker, searchSeed } from './fixtures/safe-search-catalogue.mjs';

const PLUGIN = 't-plugin';
// 确定性合成 64 位十六进制"摘要"：只作 fixture，不是任何真实内容的摘要。
const hex = (seed) => createHash('sha256').update(`synthetic:${seed}`).digest('hex');
const servicePrincipal = { actorId: 'service:platform-control', kind: 'service' };
const operatorPrincipal = { actorId: 'session:operator', kind: 'operator' };

function withService(fn) {
  const root = mkdtempSync(join(tmpdir(), 'pk-rule-usage-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: searchChecker });
  try {
    const a = service.capture({ pluginId: PLUGIN }, searchSeed('method-a'));
    const b = service.capture({ pluginId: PLUGIN }, searchSeed('method-b'));
    fn(service, { a, b });
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const syntheticInput = (refs, refsFieldLevel = []) => ({
  runId: 'run-synth-1',
  matrixDigest: hex('matrix'),
  rules: [
    {
      ruleId: 'EC-VISIT-001',
      artifactRef: { sha256: hex('artifact'), page: 'Edit Checks', rowKey: 'EC-VISIT-001' },
      knowledgeRefs: refs,
    },
    {
      // 零产物（artifactRef null）但有知识引用：读回时 artifactRef 如实为 null。
      ruleId: 'EC-FIELD-003',
      artifactRef: null,
      knowledgeRefs: refsFieldLevel,
    },
  ],
});

test('引用校验：knowledgeId 不在库 → KNOWLEDGE_REF_NOT_IN_SNAPSHOT', () => {
  withService((service, { a }) => {
    assert.throws(
      () => service.recordRunRuleUsage(servicePrincipal, syntheticInput([
        { knowledgeId: 'dm-dvp.ghost', revision: 1, contentDigest: a.contentDigest },
      ])),
      (error) => error instanceof Error && error.message === 'KNOWLEDGE_REF_NOT_IN_SNAPSHOT',
      '越快照（库里没有该 id）按合同拒绝',
    );
  });
});

test('引用校验：同 (id, revision) 摘要不符 → KNOWLEDGE_REF_DIGEST_MISMATCH', () => {
  withService((service, { a }) => {
    const other = hex('other-digest');
    assert.notEqual(a.contentDigest, other);
    assert.throws(
      () => service.recordRunRuleUsage(servicePrincipal, syntheticInput([
        { knowledgeId: a.knowledgeId, revision: a.revision, contentDigest: other },
      ])),
      (error) => error instanceof Error && error.message === 'KNOWLEDGE_REF_DIGEST_MISMATCH',
      '引用漂移（摘要与当前记录不一致）按合同拒绝',
    );
  });
});

test('身份与形状：非 service 身份拒绝；matrixDigest 非 hex64 / 重复 ruleId 拒绝', () => {
  withService((service, { a }) => {
    assert.throws(
      () => service.recordRunRuleUsage(operatorPrincipal, syntheticInput([
        { knowledgeId: a.knowledgeId, revision: a.revision, contentDigest: a.contentDigest },
      ])),
      (error) => error instanceof Error && error.message === 'KNOWLEDGE_RUN_USAGE_NOT_ALLOWED',
      '只接受服务身份（控制面/评分端），员工通道拒绝',
    );
    const badDigest = syntheticInput([{ knowledgeId: a.knowledgeId, revision: a.revision, contentDigest: a.contentDigest }]);
    badDigest.matrixDigest = 'nothex';
    assert.throws(
      () => service.recordRunRuleUsage(servicePrincipal, badDigest),
      (error) => error instanceof Error && error.message === 'KNOWLEDGE_RUN_RULE_USAGE_INVALID',
    );
    const dupRule = syntheticInput([{ knowledgeId: a.knowledgeId, revision: a.revision, contentDigest: a.contentDigest }]);
    dupRule.rules = [
      { ruleId: 'EC-1', artifactRef: null, knowledgeRefs: [] },
      { ruleId: 'EC-1', artifactRef: null, knowledgeRefs: [] },
    ];
    assert.throws(
      () => service.recordRunRuleUsage(servicePrincipal, dupRule),
      (error) => error instanceof Error && error.message === 'KNOWLEDGE_RUN_RULE_USAGE_INVALID',
      '同一 run 内重复 ruleId 拒绝（对账矩阵按规则唯一）',
    );
  });
});

test('落账幂等：同 runId 重复 upsert 不重复计，读回规则数与引用数稳定', () => {
  withService((service, { a, b }) => {
    const refs = [
      { knowledgeId: a.knowledgeId, revision: a.revision, contentDigest: a.contentDigest },
      { knowledgeId: b.knowledgeId, revision: b.revision, contentDigest: b.contentDigest },
    ];
    const refsFieldLevel = [
      { knowledgeId: b.knowledgeId, revision: b.revision, contentDigest: b.contentDigest },
    ];
    const first = service.recordRunRuleUsage(servicePrincipal, syntheticInput(refs, refsFieldLevel));
    assert.equal(first.recorded, 3, 'recorded 按引用行计（2 + 1）');
    assert.equal(first.rules, 2, '两条规则都落账');
    // 幂等重放：同一 runId 重复上报同一矩阵 → 行级 upsert，不产生重复计数。
    const second = service.recordRunRuleUsage(servicePrincipal, syntheticInput(refs, refsFieldLevel));
    assert.equal(second.recorded, 3);
    const readback = service.runRuleUsage(servicePrincipal, { runId: 'run-synth-1' });
    assert.equal(readback.rules.length, 2, '重复 upsert 不重复计');
    const rule = readback.rules.find((entry) => entry.ruleId === 'EC-VISIT-001');
    assert.equal(rule.knowledgeRefs.length, 2, '每条规则的引用集合不因重放而翻倍');
    assert.deepEqual(
      rule.knowledgeRefs.map((ref) => `${ref.knowledgeId}@${ref.revision}:${ref.contentDigest.slice(0, 8)}`).sort(),
      refs.map((ref) => `${ref.knowledgeId}@${ref.revision}:${ref.contentDigest.slice(0, 8)}`).sort(),
      '引用三元组与提交一致',
    );
  });
});

test('runRuleUsage 读回一致：artifactRef/摘要/recordedAt 与落账一致；未知 runId 返回空', () => {
  withService((service, { a, b }) => {
    service.recordRunRuleUsage(servicePrincipal, syntheticInput([
      { knowledgeId: a.knowledgeId, revision: a.revision, contentDigest: a.contentDigest },
    ], [
      { knowledgeId: b.knowledgeId, revision: b.revision, contentDigest: b.contentDigest },
    ]));
    const readback = service.runRuleUsage(servicePrincipal, { runId: 'run-synth-1' });
    assert.equal(readback.runId, 'run-synth-1');
    const rule = readback.rules.find((entry) => entry.ruleId === 'EC-VISIT-001');
    assert.deepEqual(rule.artifactRef, { sha256: hex('artifact'), page: 'Edit Checks', rowKey: 'EC-VISIT-001' });
    assert.deepEqual(
      rule.knowledgeRefs[0],
      { knowledgeId: a.knowledgeId, revision: a.revision, contentDigest: a.contentDigest },
    );
    assert.match(readback.recordedAt, /^\d{4}-\d{2}-\d{2}T/);
    const fieldLevel = readback.rules.find((entry) => entry.ruleId === 'EC-FIELD-003');
    assert.deepEqual(fieldLevel.artifactRef, null, '零产物规则的 artifactRef 如实为 null');
    assert.equal(fieldLevel.knowledgeRefs.length, 1);
    // 零引用规则不留行（账按引用行落）；读回只含带引用的规则。
    service.recordRunRuleUsage(servicePrincipal, {
      runId: 'run-synth-empty',
      matrixDigest: hex('matrix-empty'),
      rules: [{ ruleId: 'EC-NOREFS', artifactRef: null, knowledgeRefs: [] }],
    });
    const emptyRuleReadback = service.runRuleUsage(servicePrincipal, { runId: 'run-synth-empty' });
    assert.deepEqual(emptyRuleReadback.rules, [], '零引用规则零行：读回不含幽灵规则');
    assert.equal(emptyRuleReadback.recordedAt, null);
    const unknown = service.runRuleUsage(servicePrincipal, { runId: 'run-never-recorded' });
    assert.deepEqual(unknown.rules, []);
    assert.equal(unknown.recordedAt, null);
  });
});
