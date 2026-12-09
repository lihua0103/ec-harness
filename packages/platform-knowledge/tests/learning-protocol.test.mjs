// KA12/13/14：运行事件候选、跨进程验证协议、快照影响查询。纯函数级断言。
// L01 边界之后：captureFromRunEvent 写入口关闭（KNOWLEDGE_SAFE_ABSTRACT_REQUIRED），
// 正向验证一律使用固定手写 SafeSeed（safe-catalogue 的 narrowClaim）+ 固定检查器。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KnowledgeService,
  createValidationRequest,
  createValidationReceipt,
  verifyValidationReceipt,
  caseSetDigest,
  validatorDigest,
  receiptDigest,
  bindRequestCandidate,
  canonical,
  digest,
} from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-protocol-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  return {
    root,
    service,
    close: () => {
      service.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

test('KA12: captureFromRunEvent 写入口关闭；事件候选改由受限合成捕获，runId/摘要不再可自报', () => {
  const { root, service, close } = makeService();
  try {
    const ctx = { pluginId: 'p', projectId: 'SYN-1', orgId: 'acme' };
    // 缺项目上下文时仍在最前拒绝（事件候选必须绑定到项目，防止误升通用方法）。
    assert.throws(
      () => service.captureFromRunEvent({ pluginId: 'p' }, { kind: 'run.failed', runId: 'r' }, { knowledgeId: 'x' }),
      /KNOWLEDGE_EVENT_CONTEXT_REQUIRED/,
    );
    // 上下文完整也拒绝：模型/调用方不能再把运行事件写成候选。
    assert.throws(
      () => service.captureFromRunEvent(
        ctx,
        { kind: 'qc.completed', runId: 'run-42', inputDigest: 'a'.repeat(64), artifactDigest: 'b'.repeat(64) },
        { knowledgeId: 'event.method' },
      ),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    assert.throws(() => service.get(ctx, 'event.method'), /KNOWLEDGE_NOT_FOUND/, '被拒的事件候选没有落库');
    assert.equal(service.search(ctx).total, 0);

    // 正向：受限合成捕获仍是 CANDIDATE，并写入可审计的 CANDIDATE_CAPTURED 事件。
    const writeCtx = { pluginId: 'p', orgId: 'acme' };
    const rec = service.capture(writeCtx, safeSeed('event.method', 'narrowClaim'));
    assert.equal(rec.state, 'CANDIDATE');
    assert.equal(rec.eventRef, undefined, 'safe capture 不携带调用方自报的事件引用');
    const feed = service.events(writeCtx, 'event.method');
    assert.ok(feed.items.some((e) => e.operation === 'CANDIDATE_CAPTURED'));
    assert.ok(feed.total >= 1);
  } finally {
    close();
  }
});

test('KA13: request/receipt bind digests; verification rejects unapproved executors and tampered bindings', async () => {
  const { root, service, close } = makeService();
  try {
    const ctx = { pluginId: 'p' };
    // 固定手写白名单条目 narrowClaim：claims 来自目录的 validationStrategy，不经请求派生。
    const captured = service.capture(ctx, safeSeed('proto.method', 'narrowClaim'));
    assert.deepEqual(captured.claims, ['narrow claim']);
    const suite = {
      id: 'proto-suite', version: '1', knowledgeIds: ['proto.method'],
      coverage: [{ knowledgeId: 'proto.method', candidateDigest: captured.contentDigest, claims: ['narrow claim'] }],
      cases: [
        { id: 'pos', group: 'positive', input: 1, expected: 1 },
        { id: 'neg', group: 'negative', input: 2, expected: 2 },
        { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
      ],
      execute: async (_r, c) => c.input,
    };
    const request = createValidationRequest({
      requestId: 'req-1', actor: 'service:worker', pluginId: 'p',
      knowledgeId: 'proto.method', revision: captured.revision, candidateDigest: captured.contentDigest,
      validatorId: suite.id, validatorVersion: suite.version,
      validatorDigest: validatorDigest(suite), caseSetDigest: caseSetDigest(suite),
      executionEpoch: 1, issuedAt: new Date().toISOString(),
    });
    assert.ok(request.idempotencyKey, '幂等键必须由绑定字段派生');
    assert.ok(bindRequestCandidate(request, service.get(ctx, 'proto.method')), '请求必须绑定真实候选摘要');
    const receipt = createValidationReceipt(request, 'executor-approved', [
      { id: 'pos', group: 'positive', passed: true, actualDigest: digest(1), expectedDigest: digest(1) },
      { id: 'neg', group: 'negative', passed: true, actualDigest: digest(2), expectedDigest: digest(2) },
      { id: 'bnd', group: 'boundary', passed: true, actualDigest: digest(3), expectedDigest: digest(3) },
    ]);
    assert.equal(verifyValidationReceipt(request, receipt, ['executor-approved']).ok, true);
    assert.equal(verifyValidationReceipt(request, receipt, ['other-executor']).ok, false);
    // 篡改回执绑定 → 拒绝
    const tampered = { ...receipt, requestDigest: '0'.repeat(64) };
    assert.equal(verifyValidationReceipt(request, tampered, ['executor-approved']).ok, false);
    const empty = { ...receipt, results: [] };
    assert.equal(verifyValidationReceipt(request, empty, ['executor-approved']).ok, false);
    // receiptDigest 稳定：同内容同摘要
    assert.equal(receiptDigest(receipt), receiptDigest({ ...receipt }));
    // 实际激活仍走 service.validate（claims/coverage）
    service.registerValidator('p', suite);
    const activation = await service.validate(ctx, 'proto.method', captured.revision, 'proto-suite', { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' });
    assert.equal(activation.state, 'ACTIVE');
  } finally {
    close();
  }
});

test('KA14: snapshot impact reports revoked/superseded bindings without rewriting history', async () => {
  const { root, service, close } = makeService();
  try {
    const ctx = { pluginId: 'p' };
    const captured = service.capture(ctx, safeSeed('impact.method', 'narrowClaim'));
    service.registerValidator('p', {
      id: 'impact-suite', version: '1', knowledgeIds: ['impact.method'],
      coverage: [{ knowledgeId: 'impact.method', candidateDigest: captured.contentDigest, claims: ['narrow claim'] }],
      cases: [
        { id: 'pos', group: 'positive', input: 1, expected: 1 },
        { id: 'neg', group: 'negative', input: 2, expected: 2 },
        { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
      ],
      execute: async (_r, c) => c.input,
    });
    await service.validate(ctx, 'impact.method', captured.revision, 'impact-suite', { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' });
    const snapshot = service.snapshot(ctx, 'run-impact');
    assert.equal(service.checkSnapshotImpact(ctx, snapshot).affected.length, 0);
    // 撤回后：快照引用进入 affected，历史不改写
    service.setState(ctx, 'impact.method', 1, 'REVOKED', 'bad applicability');
    const impact = service.checkSnapshotImpact(ctx, snapshot);
    assert.equal(impact.affected.length, 1);
    assert.equal(impact.affected[0].currentState, 'REVOKED');
    assert.deepEqual(service.readSnapshot(ctx, 'run-impact'), snapshot, '快照不可变');
    // 不可见引用不泄露
    const foreign = service.checkSnapshotImpact({ pluginId: 'other' }, snapshot);
    assert.equal(foreign.affected.length, 0);
    assert.equal(foreign.unchanged, snapshot.records.length);
  } finally {
    close();
  }
});