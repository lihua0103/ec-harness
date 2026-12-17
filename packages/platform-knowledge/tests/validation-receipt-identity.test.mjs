// D23 · D05 V 族：中心签发请求（V-01）、一次性回执身份核验（V-02）、结局投影（V-03）。
// 负测对照 PLATFORM-KNOWLEDGE-VALIDATION-CONTRACT K01/K02/K05：伪造回执、自造请求、错误执行实例、
// epoch 不符、权限过期、重放幂等、同请求第二份回执冲突。错误码对照 DEV-D05 §5.2.1 #13–#19。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeStore } from '../lib/store.js';
import {
  KnowledgeService,
  createValidationReceiptV2,
  digest,
} from '../lib/index.js';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-receipt-id-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {safetyChecker:receiptChecker});
  return { root, dbPath: join(root, 'knowledge.sqlite'), service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const ctx = (over = {}) => ({ pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu', ...over });
const dispatcher = (over = {}) => ({ actorId: 'dispatch:coordinator', kind: 'operator', orgId: 'acme', region: 'eu', ...over });
const executor = (over = {}) => ({ actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu', ...over });
const agent = (over = {}) => ({ actorId: 'agent:planner', kind: 'agent', orgId: 'acme', region: 'eu', ...over });

import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';
const draft = (id, claims = ['claim-a']) => {
  assert.deepEqual(claims, ['claim-a']);
  return receiptSeed(id);
};

const suiteFor = (knowledgeId, candidateDigest, overrides = {}) => ({
  id: 'receipt-suite',
  version: '1.0.0',
  knowledgeIds: [knowledgeId],
  cases: [
    { id: 'pos', group: 'positive', input: 1, expected: 1 },
    { id: 'neg', group: 'negative', input: 2, expected: 2 },
    { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
  ],
  execute: async (_record, testCase) => testCase.input,
  coverage: [{ knowledgeId, candidateDigest, claims: ['claim-a'] }],
  ...overrides,
});

const executeCases = (suite) => suite.cases.map((testCase) => ({
  id: testCase.id,
  group: testCase.group,
  passed: true,
  actualDigest: digest(testCase.input),
  expectedDigest: digest(testCase.expected),
}));

/** 直接改库模拟"权限已过期"：服务没有改时钟入口，部署里过期就是 expires_at 已过。 */
const expirePermission = (dbPath, permissionId) => {
  // SQLite 文件口退役：经 PG 连接口改行（knw-23-27 的 writerOf 同款临时 store），服务实例不中断。
  const store = new KnowledgeStore(dbPath);
  try {
    store.getConnection().execute('UPDATE knowledge_receipt_permissions SET expires_at=? WHERE permission_id=?', ['2000-01-01T00:00:00.000Z', permissionId]);
  } finally {
    store.close();
  }
};

test('V-01→V-02→V-03 全链路：operator 签发、validator 回执、CAS 激活并留结局', () => {
  const s = makeService();
  try {
    const record = s.service.capture({pluginId: 'demo', orgId: 'acme', region: 'eu'}, draft('receipt.chain'));
    const suite = suiteFor('receipt.chain', record.contentDigest);
    s.service.registerValidator('demo', suite);

    const request = s.service.issueValidationRequest(dispatcher(), {
      pluginId: 'demo', projectId: 'P-1', knowledgeId: 'receipt.chain', revision: record.revision,
      validatorId: 'receipt-suite', executionEpoch: 3, executorId: 'exec-1',
    });
    assert.equal(request.duplicate, false);
    assert.equal(request.candidateDigest, record.contentDigest);
    assert.equal(request.receiptPermission.issuedTo, 'exec-1');
    assert.equal(request.receiptPermission.executionEpoch, 3);
    assert.match(request.executionPlanDigest, /^[a-f0-9]{64}$/);
    assert.match(request.runtimeBundleDigest, /^[a-f0-9]{64}$/);
    assert.ok(Date.parse(request.receiptPermission.expiresAt) > Date.parse(request.receiptPermission.issuedAt));

    // 同键同内容返回同一请求，不重签权限；epoch 变化才签发新请求。
    const replayIssue = s.service.issueValidationRequest(dispatcher(), {
      pluginId: 'demo', projectId: 'P-1', knowledgeId: 'receipt.chain', revision: record.revision,
      validatorId: 'receipt-suite', executionEpoch: 3, executorId: 'exec-1',
    });
    assert.equal(replayIssue.duplicate, true);
    assert.equal(replayIssue.requestId, request.requestId);
    assert.equal(replayIssue.receiptPermission.permissionId, request.receiptPermission.permissionId);
    const newEpoch = s.service.issueValidationRequest(dispatcher(), {
      pluginId: 'demo', projectId: 'P-1', knowledgeId: 'receipt.chain', revision: record.revision,
      validatorId: 'receipt-suite', executionEpoch: 4, executorId: 'exec-1',
    });
    assert.notEqual(newEpoch.requestId, request.requestId);
    assert.notEqual(newEpoch.receiptPermission.permissionId, request.receiptPermission.permissionId);

    const receipt = createValidationReceiptV2(request, 'exec-1', executeCases(suite), {
      startedAt: '2026-11-26T10:00:00.000Z',
      finishedAt: '2026-11-26T10:00:02.000Z',
      exit: { outcome: 'COMPLETED', code: 0 },
    });
    const applied = s.service.applyValidationReceipt(executor(), {
      requestId: request.requestId,
      executionEpoch: 3,
      permissionId: request.receiptPermission.permissionId,
      receipt,
    });
    assert.equal(applied.state, 'ACTIVE');
    assert.equal(applied.validationScope, 'CONTENT_CLAIMS');
    assert.equal(applied.duplicate, false);
    assert.match(applied.receiptDigest, /^[a-f0-9]{64}$/);
    assert.equal(s.service.get(ctx(), 'receipt.chain').state, 'ACTIVE');

    const outcome = s.service.queryValidationOutcome(dispatcher(), { pluginId: 'demo', knowledgeId: 'receipt.chain' });
    assert.equal(outcome.revision, record.revision);
    assert.equal(outcome.outcomes.length, 1);
    assert.equal(outcome.outcomes[0].kind, 'ANALYSED');
    assert.equal(outcome.outcomes[0].receiptDigest, applied.receiptDigest);
    assert.equal(outcome.lastActivation.receiptDigest, applied.receiptDigest);
    assert.equal(outcome.lastActivation.executionEpoch, 3);
  } finally {
    s.close();
  }
});

test('普通通道无激活权：agent 不能签发请求，agent/operator 提交回执一律拒绝', () => {
  const s = makeService();
  try {
    const record = s.service.capture({pluginId: 'demo', orgId: 'acme', region: 'eu'}, draft('receipt.noagent'));
    s.service.registerValidator('demo', suiteFor('receipt.noagent', record.contentDigest));
    assert.throws(
      () => s.service.issueValidationRequest(agent(), {
        pluginId: 'demo', projectId: 'P-1', knowledgeId: 'receipt.noagent', revision: record.revision,
        validatorId: 'receipt-suite', executionEpoch: 1, executorId: 'agent:planner',
      }),
      /KNOWLEDGE_RECEIPT_ISSUE_NOT_ALLOWED/,
      'D05 #19：签发归 operator/service，普通 Agent 拿不到请求与权限',
    );
    const request = s.service.issueValidationRequest(dispatcher(), {
      pluginId: 'demo', projectId: 'P-1', knowledgeId: 'receipt.noagent', revision: record.revision,
      validatorId: 'receipt-suite', executionEpoch: 1, executorId: 'exec-1',
    });
    const receipt = createValidationReceiptV2(request, 'exec-1', executeCases(suiteFor('receipt.noagent', record.contentDigest)), { startedAt: '2026-12-05T00:00:00.000Z', finishedAt: '2026-12-05T00:00:02.000Z', exit: { outcome: 'COMPLETED', code: 0 } });
    const forgedByAgent = { ...receipt, executorId: 'agent:planner' };
    assert.throws(
      () => s.service.applyValidationReceipt(agent(), {
        requestId: request.requestId, executionEpoch: 1,
        permissionId: request.receiptPermission.permissionId, receipt: forgedByAgent,
      }),
      /KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH/,
      'D05 #16：Agent 自报执行实例不构成激活权',
    );
    assert.throws(
      () => s.service.applyValidationReceipt(dispatcher(), {
        requestId: request.requestId, executionEpoch: 1,
        permissionId: request.receiptPermission.permissionId, receipt,
      }),
      /KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH/,
      'D05 #16：操作者身份同样没有激活权，激活只归被分配的执行实例',
    );
    assert.equal(s.service.get(ctx(), 'receipt.noagent').state, 'CANDIDATE');
  } finally {
    s.close();
  }
});

test('K02 伪造回执：自造 requestId、借用他人权限、跨租户执行器都失败关闭', () => {
  const s = makeService();
  try {
    const record = s.service.capture({pluginId: 'demo', orgId: 'acme', region: 'eu'}, draft('receipt.forge'));
    const suite = suiteFor('receipt.forge', record.contentDigest);
    s.service.registerValidator('demo', suite);
    const request = s.service.issueValidationRequest(dispatcher(), {
      pluginId: 'demo', projectId: 'P-1', knowledgeId: 'receipt.forge', revision: record.revision,
      validatorId: 'receipt-suite', executionEpoch: 2, executorId: 'exec-1',
    });
    const receipt = createValidationReceiptV2(request, 'exec-1', executeCases(suite), { startedAt: '2026-12-05T00:00:00.000Z', finishedAt: '2026-12-05T00:00:02.000Z', exit: { outcome: 'COMPLETED', code: 0 } });

    // 执行器自造请求：中心没有签发记录。
    assert.throws(
      () => s.service.applyValidationReceipt(executor(), {
        requestId: 'self-made-request', executionEpoch: 2,
        permissionId: request.receiptPermission.permissionId, receipt: { ...receipt, requestId: 'self-made-request' },
      }),
      /KNOWLEDGE_RECEIPT_PERMISSION_ABSENT/,
      'D05 #13：中心没有该请求/权限即拒绝',
    );
    // 借用别人的权限 ID（同一请求但不是本请求签发的权限）。
    assert.throws(
      () => s.service.applyValidationReceipt(executor({ actorId: 'exec-1' }), {
        requestId: request.requestId, executionEpoch: 2,
        permissionId: 'someone-elses-permission', receipt,
      }),
      /KNOWLEDGE_RECEIPT_PERMISSION_ABSENT/,
      'D05 #13：权限 ID 不存在',
    );
    // 另一个"验证器"拿同一请求提交：不是被分配的实例。
    assert.throws(
      () => s.service.applyValidationReceipt(executor({ actorId: 'exec-2' }), {
        requestId: request.requestId, executionEpoch: 2,
        permissionId: request.receiptPermission.permissionId, receipt: { ...receipt, executorId: 'exec-2' },
      }),
      /KNOWLEDGE_RECEIPT_EXECUTOR_MISMATCH/,
      'D05 #16：issuedTo 与提交实例不符',
    );
    // 跨租户主体按不存在掩蔽。
    assert.throws(
      () => s.service.applyValidationReceipt(executor({ orgId: 'other-org' }), {
        requestId: request.requestId, executionEpoch: 2,
        permissionId: request.receiptPermission.permissionId, receipt,
      }),
      /KNOWLEDGE_RECEIPT_PERMISSION_ABSENT/,
      '跨租户与无权限不可区分',
    );
    // 回执摘要被替换（不绑定中心请求）→ 请求绑定不符。
    const tampered = { ...receipt, requestDigest: digest({ forged: true }) };
    assert.throws(
      () => s.service.applyValidationReceipt(executor(), {
        requestId: request.requestId, executionEpoch: 2,
        permissionId: request.receiptPermission.permissionId, receipt: tampered,
      }),
      /KNOWLEDGE_REQUEST_DIGEST_MISMATCH/,
    );
    assert.equal(s.service.get(ctx(), 'receipt.forge').state, 'CANDIDATE');
  } finally {
    s.close();
  }
});

test('epoch 不符与权限过期：回执不入库为有效证据', () => {
  const s = makeService();
  try {
    const record = s.service.capture({pluginId: 'demo', orgId: 'acme', region: 'eu'}, draft('receipt.epoch'));
    const suite = suiteFor('receipt.epoch', record.contentDigest);
    s.service.registerValidator('demo', suite);
    const request = s.service.issueValidationRequest(dispatcher(), {
      pluginId: 'demo', projectId: 'P-1', knowledgeId: 'receipt.epoch', revision: record.revision,
      validatorId: 'receipt-suite', executionEpoch: 5, executorId: 'exec-1',
    });
    const receipt = createValidationReceiptV2(request, 'exec-1', executeCases(suite), { startedAt: '2026-12-05T00:00:00.000Z', finishedAt: '2026-12-05T00:00:02.000Z', exit: { outcome: 'COMPLETED', code: 0 } });
    assert.throws(
      () => s.service.applyValidationReceipt(executor(), {
        requestId: request.requestId, executionEpoch: 6,
        permissionId: request.receiptPermission.permissionId, receipt,
      }),
      /KNOWLEDGE_RECEIPT_EPOCH_MISMATCH/,
      'D05 #15：提交 epoch 与签发 epoch 不符',
    );
    assert.throws(
      () => s.service.applyValidationReceipt(executor(), {
        requestId: request.requestId, executionEpoch: 5,
        permissionId: request.receiptPermission.permissionId, receipt: { ...receipt, executionEpoch: 6 },
      }),
      /KNOWLEDGE_RECEIPT_EPOCH_MISMATCH/,
      'D05 #15：回执自称的 epoch 与请求不符',
    );
    expirePermission(s.dbPath, request.receiptPermission.permissionId);
    assert.throws(
      () => s.service.applyValidationReceipt(executor(), {
        requestId: request.requestId, executionEpoch: 5,
        permissionId: request.receiptPermission.permissionId, receipt,
      }),
      /KNOWLEDGE_RECEIPT_PERMISSION_EXPIRED/,
      'D05 #14：过期权限不可用，续期=新请求',
    );
    assert.equal(s.service.get(ctx(), 'receipt.epoch').state, 'CANDIDATE');
  } finally {
    s.close();
  }
});

test('K05 一次性回执：重复回执幂等返回原结局，同请求第二份不同回执冲突', () => {
  const s = makeService();
  try {
    const record = s.service.capture({pluginId: 'demo', orgId: 'acme', region: 'eu'}, draft('receipt.once'));
    const suite = suiteFor('receipt.once', record.contentDigest);
    s.service.registerValidator('demo', suite);
    const request = s.service.issueValidationRequest(dispatcher(), {
      pluginId: 'demo', projectId: 'P-1', knowledgeId: 'receipt.once', revision: record.revision,
      validatorId: 'receipt-suite', executionEpoch: 1, executorId: 'exec-1',
    });
    const receipt = createValidationReceiptV2(request, 'exec-1', executeCases(suite), { startedAt: '2026-12-05T00:00:00.000Z', finishedAt: '2026-12-05T00:00:02.000Z', exit: { outcome: 'COMPLETED', code: 0 } });
    const first = s.service.applyValidationReceipt(executor(), {
      requestId: request.requestId, executionEpoch: 1,
      permissionId: request.receiptPermission.permissionId, receipt,
    });
    assert.equal(first.duplicate, false);
    const eventsAfterFirst = s.service.events(ctx(), 'receipt.once').items.length;

    const replay = s.service.applyValidationReceipt(executor(), {
      requestId: request.requestId, executionEpoch: 1,
      permissionId: request.receiptPermission.permissionId, receipt,
    });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.state, 'ACTIVE');
    assert.equal(replay.receiptDigest, first.receiptDigest);
    assert.equal(s.service.events(ctx(), 'receipt.once').items.length, eventsAfterFirst, '重复回执不得再写状态事件');

    const competing = createValidationReceiptV2(request, 'exec-1', executeCases(suite).map((result) => ({
      ...result, actualDigest: digest({ altered: result.id }),
    })));
    assert.throws(
      () => s.service.applyValidationReceipt(executor(), {
        requestId: request.requestId, executionEpoch: 1,
        permissionId: request.receiptPermission.permissionId, receipt: competing,
      }),
      /KNOWLEDGE_RECEIPT_ALREADY_APPLIED/,
      '同 requestId 的第二份不同回执不能被当成新证据',
    );
  } finally {
    s.close();
  }
});