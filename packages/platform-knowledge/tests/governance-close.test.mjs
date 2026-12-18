// L01-B/C 收口：纠正阈值自动召回（opt-in）、组织级学习开关、再验证请求生命周期、
// 运行使用聚合（跨服务评估通道）与评估报告的 usage 指标。全部合成数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/service.ts';
import { createValidationReceipt } from '../src/validation-protocol.ts';
// 内容激活要求回执携带真实退出证据（V-01 与 V-02 同口径）；期望激活的回执一律带上。
const EXIT_PROOF = { exit: { outcome: 'COMPLETED', code: 0 } };
import { digest } from '../src/schema.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const context = { pluginId: 'demo', orgId: 'synthetic-org', region: 'test' };
const operator = { ...context, actorId: 'synthetic-operator', kind: 'operator' };
const agent = { ...context, actorId: 'synthetic-agent', kind: 'agent' };
const validator = { ...context, actorId: 'executor-1', kind: 'validator' };

const rig = (t, options = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-governance-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker, ...options });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  return service;
};

const casesFor = () => ['positive', 'negative', 'boundary'].map((group) => ({ id: group, group, input: group, expected: group }));
const resultsFor = (cases) => cases.map((c) => ({
  id: c.id, group: c.group, passed: true, actualDigest: digest(c.input), expectedDigest: digest(c.expected),
}));

const activate = (service, id, name = 'claimA') => {
  const record = service.capture(context, safeSeed(id, name));
  const cases = casesFor();
  service.registerValidator(context.pluginId, {
    id: `suite-${id}`, version: '1', knowledgeIds: [id], cases,
    coverage: [{ knowledgeId: id, candidateDigest: record.contentDigest, claims: record.claims }],
    execute: (_r, c) => c.input,
  });
  const request = service.createValidationRequestFor(context, id, record.revision, `suite-${id}`, 'worker-1');
  const receipt = createValidationReceipt(request, validator.actorId, resultsFor(cases), EXIT_PROOF);
  const applied = service.validateWithReceipt(context, id, record.revision, request, receipt, [validator.actorId]);
  assert.equal(applied.state, 'ACTIVE');
  return record;
};

test('auto-recall fires only when the opt-in threshold is reached; no policy means no auto revocation', async (t) => {
  const seed = (service, id) => activate(service, id).revision;
  // 无策略：两条纠正也不召回。
  const plain = rig(t);
  const plainRev = seed(plain, 'g.m');
  for (let i = 1; i <= 2; i++) {
    plain.recordFeedback(context, { ...operator, actorId: `op-${i}` }, { knowledgeId: 'g.m', revision: plainRev, kind: 'CORRECTED', correctionCode: 'INCORRECT' });
  }
  assert.equal(plain.get(context, 'g.m').state, 'ACTIVE', '未配置策略时纠正只记账');

  // 策略阈值 2：第一条不召回，第二条自动撤回并留 AUTO_RECALLED 事件。
  const strict = rig(t, { feedbackPolicy: { autoRecall: { correctionsThreshold: 2 } } });
  const rev = seed(strict, 's.m');
  strict.recordFeedback(context, { ...operator, actorId: 'op-1' }, { knowledgeId: 's.m', revision: rev, kind: 'CORRECTED', correctionCode: 'INCORRECT' });
  assert.equal(strict.get(context, 's.m').state, 'ACTIVE', '单条纠正绝不召回');
  strict.recordFeedback(context, { ...operator, actorId: 'op-2' }, { knowledgeId: 's.m', revision: rev, kind: 'CORRECTED', correctionCode: 'MISAPPLIED' });
  assert.equal(strict.get(context, 's.m').state, 'REVOKED');
  const events = JSON.stringify(strict.events(context, 's.m').items);
  assert.match(events, /AUTO_RECALLED/);
  assert.match(events, /AUTO_RECALLED_BY_CORRECTIONS|code/);

  // 非法阈值在构造期拒绝。
  assert.throws(() => rig(t, { feedbackPolicy: { autoRecall: { correctionsThreshold: 1 } } }), /KNOWLEDGE_FEEDBACK_POLICY_INVALID/);
});

test('tenant learning switch overrides the global flag per org/region', async (t) => {
  const service = rig(t);
  activate(service, 'keep.m');
  service.setTenantLearningEnabled(operator, { orgId: 'org-a', region: 'cn' }, false, 'INCIDENT');
  assert.equal(service.tenantLearningState({ orgId: 'org-a', region: 'cn' }).scope, 'tenant');
  assert.equal(service.tenantLearningState({ orgId: 'org-a', region: 'cn' }).enabled, false);
  assert.throws(
    () => service.capture({ pluginId: 'demo', orgId: 'org-a', region: 'cn' }, safeSeed('blocked-a.m')),
    /LEARNING_DISABLED/,
  );
  // 其他租户不受影响（回落全局 ENABLED）。
  service.capture({ pluginId: 'demo', orgId: 'org-b', region: 'cn' }, safeSeed('ok-b.m'));
  assert.throws(
    () => service.recordFeedback(
      { pluginId: 'demo', orgId: 'org-a', region: 'cn' }, agent,
      { knowledgeId: 'keep.m', revision: service.get(context, 'keep.m').revision, kind: 'USED', runId: 'run-t' },
    ),
    /LEARNING_DISABLED/,
  );
  service.setTenantLearningEnabled(operator, { orgId: 'org-a', region: 'cn' }, true, 'OPERATOR_REQUEST');
  service.capture({ pluginId: 'demo', orgId: 'org-a', region: 'cn' }, safeSeed('resumed-a.m'));
  assert.throws(() => service.setTenantLearningEnabled(agent, { orgId: 'org-a' }, false), /LEARNING_FLAG_PRINCIPAL_INVALID/);
});

test('revalidation requests flag search results, gate on role, and auto-close when a newer revision activates', async (t) => {
  const service = rig(t);
  const record = activate(service, 'rv.m');
  assert.throws(
    () => service.requestRevalidation(context, agent, { knowledgeId: record.knowledgeId, reasonCode: 'OUTDATED' }),
    /KNOWLEDGE_REVALIDATION_NOT_ALLOWED/,
  );
  assert.throws(
    () => service.requestRevalidation(context, operator, { knowledgeId: record.knowledgeId, reasonCode: 'BAD' }),
    /KNOWLEDGE_REVALIDATION_REASON_INVALID/,
  );
  const { request, duplicate } = service.requestRevalidation(context, operator, {
    knowledgeId: record.knowledgeId, reasonCode: 'OUTDATED', note: 'Synthetic revalidation request',
  });
  assert.equal(duplicate, false);
  const again = service.requestRevalidation(context, operator, { knowledgeId: record.knowledgeId, reasonCode: 'OTHER' });
  assert.equal(again.duplicate, true, '同一目标的 OPEN 请求幂等');
  assert.equal(again.request.requestId, request.requestId);

  const flagged = service.search(context).items.find((item) => item.knowledgeId === record.knowledgeId);
  assert.equal(flagged?.revalidationPending, true);

  const listed = service.revalidationRequests(context, { state: 'OPEN' });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].requestId, request.requestId);
  assert.equal(listed[0].requestedBy, operator.actorId);

  // 新修订激活：旧修订的 OPEN 请求被“替代”自动关闭，检索标记随之消失。
  const revised = service.capture(context, safeSeed('rv.m', 'revised'), record.revision);
  const cases = casesFor();
  service.registerValidator(context.pluginId, {
    id: 'suite-rv2', version: '1', knowledgeIds: [record.knowledgeId], cases,
    coverage: [{ knowledgeId: record.knowledgeId, candidateDigest: revised.contentDigest, claims: revised.claims }],
    execute: (_r, c) => c.input,
  });
  const request2 = service.createValidationRequestFor(context, record.knowledgeId, revised.revision, 'suite-rv2', 'worker-1');
  const receipt = createValidationReceipt(request2, validator.actorId, resultsFor(cases), EXIT_PROOF);
  service.validateWithReceipt(context, record.knowledgeId, revised.revision, request2, receipt, [validator.actorId]);
  assert.equal(service.revalidationRequests(context, { state: 'OPEN' }).length, 0);
  const cleared = service.search(context).items.find((item) => item.knowledgeId === record.knowledgeId);
  assert.equal(cleared?.revalidationPending, undefined);
  assert.equal(service.revalidationRequests(context, { state: 'DONE' })[0]?.requestId, request.requestId);

  // 历史验证不能关闭新请求。独立执行者重新核验后仍须由 operator 关闭。
  const manual = service.requestRevalidation(context, operator, { knowledgeId: record.knowledgeId, revision: revised.revision, reasonCode: 'OTHER' });
  assert.throws(() => service.resolveRevalidation(context, manual.request.requestId, operator), /REVALIDATION_REQUIRED/);
  const verified = await service.validate(context, record.knowledgeId, revised.revision, 'suite-rv2', validator);
  assert.equal(verified.revalidationRequestId, manual.request.requestId);
  assert.equal(service.revalidationRequests(context, { state: 'OPEN' }).length, 1);
  service.resolveRevalidation(context, manual.request.requestId, operator);
  assert.equal(service.revalidationRequests(context, { state: 'OPEN' }).length, 0);
  assert.equal(service.revalidationRequests(context, { state: 'OPEN' }).length, 0);
});

test('run usage aggregate feeds evaluationReport failure rates; service identity only', async (t) => {
  const service = rig(t);
  const record = activate(service, 'usage.m');
  assert.throws(
    () => service.recordRunKnowledgeUsage(agent, { runId: 'run-1', usages: [{ knowledgeId: record.knowledgeId, revision: record.revision, outcome: 'SUCCEEDED' }] }),
    /KNOWLEDGE_RUN_USAGE_NOT_ALLOWED/,
  );
  assert.throws(
    () => service.recordRunKnowledgeUsage({ ...operator, kind: 'service' }, { runId: 'run-1', usages: [{ knowledgeId: 'missing.m', revision: 1, outcome: 'FAILED' }] }),
    /KNOWLEDGE_NOT_FOUND/,
  );
  const push = (runId, outcome) => service.recordRunKnowledgeUsage(
    { ...operator, kind: 'service' },
    { runId, usages: [{ knowledgeId: record.knowledgeId, revision: record.revision, outcome }] },
  );
  push('run-1', 'SUCCEEDED');
  push('run-2', 'FAILED');
  push('run-2', 'SUCCEEDED'); // 幂等 upsert：同一 run 覆盖结局
  const report = service.evaluationReport(operator, { pluginId: context.pluginId });
  const item = report.items.find((entry) => entry.knowledgeId === record.knowledgeId);
  assert.equal(item.runUsage.runs, 2);
  assert.equal(item.runUsage.succeeded, 2);
  assert.equal(item.runUsage.failed, 0);
  assert.equal(item.runUsage.failureRate, 0);
  assert.equal(report.totals.usage.runs, 2);
  assert.equal(report.totals.usage.failureRate, 0);
  // 复发/回归的语义分类仍需要独立评测；报告如实保留该项。
  assert.ok(report.requiresRunHistory.includes('recurrenceRate'));
});