/** H03-04 审核面（review.ts）：候选只读清单 + 操作者验收命令。
 *
 *  合同（计划 §3 H03-04）：
 *  1. 清单只列 CANDIDATE/ACTIVE（租户可见范围）；无证据候选 lifecycle=CANDIDATE、validation=UNKNOWN；
 *  2. 验收证据闸：无 ACTIVATED 回执一律 KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED（审核面不是自批入口）；
 *  3. 验收幂等：ACTIVE 重复验收直接返回，不重复记账；expectedRevision 不符即 CAS 冲突；
 *  4. 租户掩蔽：跨租户候选不可见，验收与不存在不可区分（KNOWLEDGE_NOT_FOUND）。
 *  全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-h03-04-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: receiptChecker });
  return { root, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const ctx = (over = {}) => ({ pluginId: 'demo', orgId: 'acme', region: 'eu', ...over });
const operator = { actorId: 'op-review-1', kind: 'operator', orgId: 'acme', region: 'eu' };
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };

const cases = [
  { id: 'pos', group: 'positive', input: 1, expected: 1 },
  { id: 'neg', group: 'negative', input: 2, expected: 2 },
  { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
];

const activateRecord = async (service, id, record) => {
  service.registerValidator('demo', {
    id: `suite-${id}`, version: '1.0.0', knowledgeIds: [id], cases,
    execute: async (_r, c) => c.input,
    coverage: [{ knowledgeId: id, candidateDigest: record.contentDigest, claims: ['claim-a'] }],
  });
  const out = await service.validate(ctx(), id, record.revision, `suite-${id}`, validator);
  assert.equal(out.state, 'ACTIVE', `${id} 应已激活`);
  return record;
};

const activate = async (service, id) => {
  const record = service.capture(ctx(), receiptSeed(id));
  return activateRecord(service, id, record);
};

test('H03-04：候选清单——无证据 CANDIDATE/UNKNOWN；激活后 ACTIVE/PASSED；验收幂等 + CAS 冲突', async () => {
  const { service, close } = makeService();
  try {
    const record = service.capture(ctx(), receiptSeed('k-review-1'));
    const before = service.reviewCandidates(operator, ctx());
    const row = before.find((r) => r.candidateId === 'k-review-1');
    assert.ok(row, '候选必须出现在审核面清单');
    assert.equal(row.lifecycle, 'CANDIDATE');
    assert.equal(row.revision, record.revision);
    assert.equal(row.validation.outcome, 'UNKNOWN');
    // 证据闸：无 ACTIVATED 回执的验收一律拒绝。
    assert.throws(
      () => service.acceptReviewCandidate(operator, ctx(), 'k-review-1', record.revision),
      /KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED/,
    );
    await activateRecord(service, 'k-review-1', record);
    const after = service.reviewCandidates(operator, ctx());
    const row2 = after.find((r) => r.candidateId === 'k-review-1');
    assert.equal(row2.lifecycle, 'ACTIVE');
    assert.equal(row2.validation.outcome, 'PASSED');
    // 幂等：ACTIVE 重复验收直接返回，不重复记账。
    const again = service.acceptReviewCandidate(operator, ctx(), 'k-review-1', record.revision);
    assert.equal(again.lifecycle, 'ACTIVE');
    // CAS：expectedRevision 不符即冲突（不接受最后写入覆盖）。
    assert.throws(
      () => service.acceptReviewCandidate(operator, ctx(), 'k-review-1', record.revision + 1),
      /KNOWLEDGE_REVIEW_REVISION_CONFLICT/,
    );
  } finally {
    close();
  }
});

test('H03-04：租户掩蔽——跨租户候选不可见；验收与不存在不可区分', async () => {
  const { service, close } = makeService();
  try {
    await activate(service, 'k-review-2');
    const outsider = { actorId: 'op-review-2', kind: 'operator', orgId: 'other', region: 'eu' };
    const listed = service.reviewCandidates(outsider, ctx({ orgId: 'other' }));
    assert.ok(!listed.some((r) => r.candidateId === 'k-review-2'), '跨租户候选不得出现在清单');
    assert.throws(
      () => service.acceptReviewCandidate(outsider, ctx({ orgId: 'other' }), 'k-review-2', 1),
      /KNOWLEDGE_NOT_FOUND/,
    );
  } finally {
    close();
  }
});

test('H03-04：插件过滤收窄——options.pluginId 只列该插件候选', async () => {
  const { service, close } = makeService();
  try {
    await activate(service, 'k-review-3');
    service.capture(ctx({ pluginId: 'other-plugin' }), receiptSeed('k-review-4'));
    const onlyDemo = service.reviewCandidates(operator, ctx(), { pluginId: 'demo' });
    assert.ok(onlyDemo.some((r) => r.candidateId === 'k-review-3'));
    assert.ok(!onlyDemo.some((r) => r.candidateId === 'k-review-4'), '插件过滤不得列入其它插件候选');
  } finally {
    close();
  }
});

test('H03-04 租户闸：同 id 跨租户直写失败关闭（KNOWLEDGE_TENANT_CONFLICT，不静默覆盖）', () => {
  const { service, close } = makeService();
  try {
    service.capture(ctx(), receiptSeed('k-review-5'));
    assert.throws(
      () => service.capture(ctx({ orgId: 'other' }), receiptSeed('k-review-5')),
      /KNOWLEDGE_TENANT_CONFLICT/,
    );
    // 原租户记录不受影响（仍是 revision 1）。
    assert.equal(service.get(ctx(), 'k-review-5').revision, 1);
  } finally {
    close();
  }
});