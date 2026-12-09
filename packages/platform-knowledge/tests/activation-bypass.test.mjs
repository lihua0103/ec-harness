/** H03-01：拆掉激活旁路、装配独立 Validator（P0 整改）。
 *
 *  合同（计划 H03-01）：
 *  1. 缺 principal 的 validate()（旧匿名进程内自检）一律拒绝，候选状态不变；
 *  2. 非 validator 主体（agent/operator/service）提交激活一律拒绝，候选状态不变；
 *  3. 模型伪 passed（伪造回执摘要）不激活，候选状态不变；
 *  4. 错执行实例/epoch、权限重放不改变状态（与 validation-receipt-identity.test.mjs 互补的端到端回归）；
 *  5. 真实独立 validator 主体走完整链路仍可激活（整改不破坏合法路径）。
 *  全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, createValidationReceiptV2, digest } from '../lib/index.js';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-h03-01-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: receiptChecker });
  return { root, dbPath: join(root, 'knowledge.sqlite'), service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const ctx = (over = {}) => ({ pluginId: 'demo', orgId: 'acme', region: 'eu', ...over });
const input = (over = {}) => ({ pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu', ...over });
const dispatcher = (over = {}) => ({ actorId: 'dispatch:coordinator', kind: 'operator', orgId: 'acme', region: 'eu', ...over });
const executor = (over = {}) => ({ actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu', ...over });

const draft = (id, claims = ['claim-a']) => {
  assert.deepEqual(claims, ['claim-a']);
  return receiptSeed(id);
};

const suiteFor = (knowledgeId, candidateDigest) => ({
  id: 'h03-01-suite',
  version: '1.0.0',
  knowledgeIds: [knowledgeId],
  cases: [
    { id: 'pos', group: 'positive', input: 1, expected: 1 },
    { id: 'neg', group: 'negative', input: 2, expected: 2 },
    { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
  ],
  execute: async (_record, testCase) => testCase.input,
  coverage: [{ knowledgeId, candidateDigest, claims: ['claim-a'] }],
});

const executeCases = (suite) => suite.cases.map((testCase) => ({
  id: testCase.id,
  group: testCase.group,
  passed: true,
  actualDigest: digest(testCase.input),
  expectedDigest: digest(testCase.expected),
}));

const setupCandidate = (service, id) => {
  const record = service.capture(ctx(), draft(id));
  service.registerValidator('demo', suiteFor(id, record.contentDigest));
  return record;
};

test('H03-01：缺 principal 的进程内 validate() 一律拒绝（旧匿名自检不是验证），候选状态不变', async () => {
  const s = makeService();
  try {
    const record = setupCandidate(s.service, 'bypass.noprincipal');
    assert.equal(record.state, 'CANDIDATE');
    await assert.rejects(
      () => s.service.validate(input(), 'bypass.noprincipal', record.revision, 'h03-01-suite'),
      /KNOWLEDGE_ACTIVATION_NOT_ALLOWED/,
      '旧匿名脚本（无主体）不得激活',
    );
    assert.equal(s.service.get(ctx(), 'bypass.noprincipal').state, 'CANDIDATE', '拒绝后状态不变');
    assert.equal(s.service.get(ctx(), 'bypass.noprincipal').revision, record.revision, '拒绝后修订不变');
  } finally {
    s.close();
  }
});

test('H03-01：非 validator 主体（agent/operator/service）提交激活一律拒绝，候选状态不变', async () => {
  const s = makeService();
  try {
    const record = setupCandidate(s.service, 'bypass.wrongkind');
    await assert.rejects(
      () => s.service.validate(input(), 'bypass.wrongkind', record.revision, 'h03-01-suite', { actorId: 'agent:planner', kind: 'agent' }),
      /KNOWLEDGE_ACTIVATION_NOT_ALLOWED/,
      'agent 主体没有激活权',
    );
    await assert.rejects(
      () => s.service.validate(input(), 'bypass.wrongkind', record.revision, 'h03-01-suite', dispatcher()),
      /KNOWLEDGE_ACTIVATION_NOT_ALLOWED/,
      'operator 主体没有激活权',
    );
    await assert.rejects(
      () => s.service.validate(input(), 'bypass.wrongkind', record.revision, 'h03-01-suite', { actorId: 'svc', kind: 'service' }),
      /KNOWLEDGE_ACTIVATION_NOT_ALLOWED/,
      'service 主体没有激活权',
    );
    assert.equal(s.service.get(ctx(), 'bypass.wrongkind').state, 'CANDIDATE', '拒绝后状态不变');
  } finally {
    s.close();
  }
});

test('H03-01：模型伪 passed（伪造回执摘要）不激活，候选状态不变', () => {
  const s = makeService();
  try {
    const record = setupCandidate(s.service, 'bypass.fakepass');
    const request = s.service.issueValidationRequest(dispatcher(), {
      pluginId: 'demo', projectId: 'P-1', knowledgeId: 'bypass.fakepass', revision: record.revision,
      validatorId: 'h03-01-suite', executionEpoch: 1, executorId: 'exec-1',
    });
    // 模型不跑套件，自报 passed=true 但 actualDigest 与真实输出不符。
    const suite = suiteFor('bypass.fakepass', record.contentDigest);
    const forged = createValidationReceiptV2(request, 'exec-1', executeCases(suite).map((r) => ({
      ...r, actualDigest: digest({ forged: true }),
    })));
    assert.throws(
      () => s.service.applyValidationReceipt(executor(), {
        requestId: request.requestId, executionEpoch: 1,
        permissionId: request.receiptPermission.permissionId, receipt: forged,
      }),
      /KNOWLEDGE_RECEIPT_FAKE_PASSED/,
      '伪 passed 回执被拒绝',
    );
    assert.equal(s.service.get(ctx(), 'bypass.fakepass').state, 'CANDIDATE', '模型伪 passed 不改变状态');
  } finally {
    s.close();
  }
});

test('H03-01：错执行实例/epoch 与权限重放不改变状态（端到端回归）', () => {
  const s = makeService();
  try {
    const record = setupCandidate(s.service, 'bypass.fencing');
    const request = s.service.issueValidationRequest(dispatcher(), {
      pluginId: 'demo', projectId: 'P-1', knowledgeId: 'bypass.fencing', revision: record.revision,
      validatorId: 'h03-01-suite', executionEpoch: 7, executorId: 'exec-1',
    });
    const suite = suiteFor('bypass.fencing', record.contentDigest);
    const receipt = createValidationReceiptV2(request, 'exec-1', executeCases(suite), { startedAt: '2026-12-05T00:00:00.000Z', finishedAt: '2026-12-05T00:00:02.000Z', exit: { outcome: 'COMPLETED', code: 0 } });
    // 错执行实例
    assert.throws(
      () => s.service.applyValidationReceipt(executor({ actorId: 'exec-2' }), {
        requestId: request.requestId, executionEpoch: 7,
        permissionId: request.receiptPermission.permissionId, receipt: { ...receipt, executorId: 'exec-2' },
      }),
      /KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH/,
    );
    // 错 epoch
    assert.throws(
      () => s.service.applyValidationReceipt(executor(), {
        requestId: request.requestId, executionEpoch: 8,
        permissionId: request.receiptPermission.permissionId, receipt,
      }),
      /KNOWLEDGE_RECEIPT_EPOCH_MISMATCH/,
    );
    // 合法回执首次激活
    const applied = s.service.applyValidationReceipt(executor(), {
      requestId: request.requestId, executionEpoch: 7,
      permissionId: request.receiptPermission.permissionId, receipt,
    });
    assert.equal(applied.state, 'ACTIVE');
    // 权限重放：同回执同请求 → 幂等返回原结局，不二次激活
    const replay = s.service.applyValidationReceipt(executor(), {
      requestId: request.requestId, executionEpoch: 7,
      permissionId: request.receiptPermission.permissionId, receipt,
    });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.state, 'ACTIVE');
    assert.equal(s.service.get(ctx(), 'bypass.fencing').state, 'ACTIVE', '重放不改变状态');
  } finally {
    s.close();
  }
});

test('H03-01：真实独立 validator 主体走完整链路仍可激活（整改不破坏合法路径）', async () => {
  const s = makeService();
  try {
    const record = setupCandidate(s.service, 'bypass.legit');
    const receipt = await s.service.validate(input(), 'bypass.legit', record.revision, 'h03-01-suite', executor());
    assert.equal(receipt.state, 'ACTIVE', '独立 validator 主体进程内验证仍可激活');
    assert.equal(receipt.validationScope, 'CONTENT_CLAIMS');
    assert.equal(s.service.get(ctx(), 'bypass.legit').state, 'ACTIVE');
  } finally {
    s.close();
  }
});
test('H03-01：回执照抄 expected 摘要但无退出证据 → 不激活（QA P0-6）', () => {
  const s = makeService();
  try {
    const record = setupCandidate(s.service, 'bypass.copyexpected');
    const request = s.service.issueValidationRequest(dispatcher(), {
      pluginId: 'demo', projectId: 'P-1', knowledgeId: 'bypass.copyexpected', revision: record.revision,
      validatorId: 'h03-01-suite', executionEpoch: 1, executorId: 'exec-1',
    });
    const suite = suiteFor('bypass.copyexpected', record.contentDigest);
    // 不执行套件：直接把 expected 的摘要填成 actual（此前可以骗过激活）。
    const forged = createValidationReceiptV2(request, 'exec-1', executeCases(suite).map((r) => ({
      ...r,
      actualDigest: r.expectedDigest,
    })));
    // 无 exit 证据 = 无法证明真实进程跑完 → 不得内容激活。
    const out = s.service.applyValidationReceipt(executor(), {
      requestId: request.requestId, executionEpoch: 1,
      permissionId: request.receiptPermission.permissionId, receipt: forged,
    });
    assert.notEqual(out.state, 'ACTIVE', '无退出证据的伪造回执不得激活');
    assert.equal(out.validationScope, 'TOOL_REGRESSION_ONLY');
    assert.equal(s.service.get(ctx(), 'bypass.copyexpected').state, 'CANDIDATE');
  } finally {
    s.close();
  }
});
