// L01-B/C：经验反馈账本、学习运行时开关、评估报告、替代关系、撤回原因码与评测引用语义。
// 全部合成数据；服务只接受经审定 SafeSeed，反馈账本没有自由文本通道。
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

const rig = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-feedback-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  return service;
};

const casesFor = () => ['positive', 'negative', 'boundary'].map((group) => ({ id: group, group, input: group, expected: group }));
const resultsFor = (cases) => cases.map((c) => ({
  id: c.id, group: c.group, passed: true, actualDigest: digest(c.input), expectedDigest: digest(c.expected),
}));

/** Capture one SafeSeed candidate and activate it through the independent receipt path. */
const activate = (service, id) => {
  const record = service.capture(context, safeSeed(id, 'claimA'));
  const cases = casesFor();
  const suite = {
    id: `suite-${id}`, version: '1', knowledgeIds: [id], cases,
    coverage: [{ knowledgeId: id, candidateDigest: record.contentDigest, claims: record.claims }],
    execute: (_r, c) => c.input,
  };
  service.registerValidator(context.pluginId, suite);
  const request = service.createValidationRequestFor(context, id, record.revision, suite.id, 'worker-1');
  const receipt = createValidationReceipt(request, validator.actorId, resultsFor(cases), EXIT_PROOF);
  const applied = service.validateWithReceipt(context, id, record.revision, request, receipt, [validator.actorId]);
  assert.equal(applied.state, 'ACTIVE');
  return { record, applied };
};

test('feedback separates retrieval, use, independent validation and correction', async (t) => {
  const service = rig(t);
  const { record, applied } = activate(service, 'fb.m');
  const base = { knowledgeId: record.knowledgeId, revision: record.revision };

  // 检索/采用必须带 runId；未知字段（自由文本）一律拒绝。
  assert.throws(() => service.recordFeedback(context, agent, { ...base, kind: 'RETRIEVED' }), /FEEDBACK_RUN_REQUIRED/);
  assert.throws(
    () => service.recordFeedback(context, agent, { ...base, kind: 'USED', runId: 'run-1', note: 'raw fragment' }),
    /FEEDBACK_SHAPE_INVALID/,
  );
  // 验证通过不能由工具成功产生：未激活候选上必须先有 ACTIVATED 回执。
  const pending = service.capture(context, safeSeed('pending.m', 'claimA'));
  assert.throws(
    () => service.recordFeedback(context, agent, { knowledgeId: pending.knowledgeId, revision: pending.revision, kind: 'VALIDATED' }),
    /FEEDBACK_VALIDATION_EVIDENCE_REQUIRED/,
  );

  const retrieved = service.recordFeedback(context, agent, { ...base, kind: 'RETRIEVED', runId: 'run-1' });
  const used = service.recordFeedback(context, agent, { ...base, kind: 'USED', runId: 'run-1' });
  assert.equal(retrieved.duplicate, false);
  assert.equal(used.duplicate, false);
  // 同一 (run, kind) 重复记录幂等，不追加第二条事实。
  const replay = service.recordFeedback(context, agent, { ...base, kind: 'USED', runId: 'run-1' });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.feedback.feedbackId, used.feedback.feedbackId);

  // 回执已 ACTIVATED：验证通过可记录，并指向同一修订。
  const validated = service.recordFeedback(context, agent, { ...base, kind: 'VALIDATED' });
  assert.equal(validated.feedback.kind, 'VALIDATED');
  assert.equal(validated.feedback.revision, record.revision);

  // 纠正只有 operator 能记，且必须带封闭原因码。
  assert.throws(
    () => service.recordFeedback(context, agent, { ...base, kind: 'CORRECTED', correctionCode: 'INCORRECT' }),
    /FEEDBACK_CORRECTION_PRINCIPAL_INVALID/,
  );
  assert.throws(
    () => service.recordFeedback(context, operator, { ...base, kind: 'CORRECTED' }),
    /FEEDBACK_CORRECTION_CODE_REQUIRED/,
  );
  assert.throws(
    () => service.recordFeedback(context, operator, { ...base, kind: 'CORRECTED', correctionCode: 'BAD' }),
    /FEEDBACK_CORRECTION_CODE_INVALID/,
  );
  const corrected = service.recordFeedback(context, operator, { ...base, kind: 'CORRECTED', correctionCode: 'MISAPPLIED' });
  assert.equal(corrected.feedback.correctionCode, 'MISAPPLIED');

  // 结构化撤回原因码：未知码在写入前拒绝，成功路径把码写进事件。
  assert.throws(
    () => service.setState(context, record.knowledgeId, record.revision, 'REVOKED', 'synthetic revocation', 'BAD'),
    /REVOCATION_CODE_INVALID/,
  );
  service.setState(context, record.knowledgeId, record.revision, 'REVOKED', 'synthetic revocation', 'SAFETY');
  const revoked = service.events(context, record.knowledgeId).items.find((item) => item.operation === 'REVOKED');
  assert.equal(revoked.details.code, 'SAFETY');

  const page = service.feedback(context, record.knowledgeId);
  assert.equal(page.total, 4);
  const events = JSON.stringify(service.events(context, record.knowledgeId).items);
  assert.match(events, /FEEDBACK_RETRIEVED/);
  assert.match(events, /FEEDBACK_VALIDATED/);
  // 反馈账本与事件都不携带自由文本（runId/枚举/记录者之外没有片段通道）。
  assert.equal(events.includes('raw fragment'), false);
  assert.equal(applied.receiptDigest.length, 64);
  // 跨租户不可见：另一个组织的上下文检索不到该目标。
  assert.throws(() => service.feedback({ pluginId: 'demo', orgId: 'other-org', region: 'test' }, record.knowledgeId), /KNOWLEDGE_NOT_FOUND/);
});

test('learning can be disabled at runtime without blocking the task path', async (t) => {
  const service = rig(t);
  const active = activate(service, 'keep.m');
  // 停用前先留一个候选，用于停用期间验证普通任务路径仍能验证/激活。
  const candidate = service.capture(context, safeSeed('later.m', 'claimA'));

  // 非 operator 不得切换开关；原因码必须封闭。
  assert.throws(() => service.setLearningEnabled(agent, false), /LEARNING_FLAG_PRINCIPAL_INVALID/);
  assert.throws(() => service.setLearningEnabled(operator, false, 'BAD'), /LEARNING_FLAG_CODE_INVALID/);
  service.setLearningEnabled(operator, false, 'INCIDENT');
  assert.equal(service.learningState().enabled, false);
  assert.equal(service.learningState().code, 'INCIDENT');
  assert.equal(service.learningState().events[0].code, 'INCIDENT');

  // 学习写入失败关闭；already-active 的检索/快照、候选验证与种子导入继续工作。
  assert.throws(() => service.capture(context, safeSeed('blocked.m', 'claimA')), /LEARNING_DISABLED/);
  assert.throws(
    () => service.recordFeedback(context, agent, { knowledgeId: active.record.knowledgeId, revision: active.record.revision, kind: 'USED', runId: 'run-off' }),
    /LEARNING_DISABLED/,
  );
  assert.equal(service.search(context).total, 1, 'active 知识在停用期间仍可检索');
  assert.equal(service.get(context, active.record.knowledgeId).state, 'ACTIVE');
  assert.ok(service.snapshot(context, 'run-off'));
  const imported = service.importSeeds('demo', '1.0.0', [safeSeed('seed.off', 'claimA')]);
  assert.equal(imported.imported, 1, '插件种子导入不属学习闭环，停用不阻断装配');

  const cases = casesFor();
  service.registerValidator(context.pluginId, {
    id: 'suite-later', version: '1', knowledgeIds: [candidate.knowledgeId], cases,
    coverage: [{ knowledgeId: candidate.knowledgeId, candidateDigest: candidate.contentDigest, claims: candidate.claims }],
    execute: (_r, c) => c.input,
  });
  const request = service.createValidationRequestFor(context, candidate.knowledgeId, candidate.revision, 'suite-later', 'worker-1');
  const receipt = createValidationReceipt(request, validator.actorId, resultsFor(cases), EXIT_PROOF);
  const applied = service.validateWithReceipt(context, candidate.knowledgeId, candidate.revision, request, receipt, [validator.actorId]);
  assert.equal(applied.state, 'ACTIVE', '停用学习不阻断独立验证与激活');

  service.setLearningEnabled(operator, true, 'OPERATOR_REQUEST');
  assert.equal(service.learningState().enabled, true);
  service.capture(context, safeSeed('resumed.m', 'claimA'));
  // 停用期间导入的插件种子与恢复后的新候选都仍在库。K-14：种子导入是无租户上下文的系统写入，
  // 行归 '' 命名空间，带租户上下文不再可见（旧行归属需显式迁移）；租户看到恢复后的新候选。
  const candidates = service.search(context, { states: ['CANDIDATE'] });
  assert.equal(candidates.total, 1);
  assert.deepEqual(candidates.items.map((row) => row.knowledgeId), ['resumed.m']);
  // 无租户上下文（系统/操作者全局视图）仍能看到停用期间导入的插件种子候选：导入不被停用阻断。
  const unscoped = service.search({ pluginId: 'demo' }, { states: ['CANDIDATE'] });
  assert.equal(unscoped.items.some((row) => row.knowledgeId === 'seed.off'), true);
});

test('evaluation report derives measurable rates from the ledger and receipts', async (t) => {
  const service = rig(t);
  const { record } = activate(service, 'eval.m');
  const base = { knowledgeId: record.knowledgeId, revision: record.revision };
  service.recordFeedback(context, agent, { ...base, kind: 'RETRIEVED', runId: 'run-a' });
  service.recordFeedback(context, agent, { ...base, kind: 'RETRIEVED', runId: 'run-b' });
  service.recordFeedback(context, agent, { ...base, kind: 'USED', runId: 'run-a' });
  service.recordFeedback(context, agent, { ...base, kind: 'VALIDATED' });
  service.recordFeedback(context, operator, { ...base, kind: 'CORRECTED', correctionCode: 'OUTDATED' });

  const report = service.evaluationReport(operator, { pluginId: context.pluginId });
  assert.equal(report.items.length, 1);
  const item = report.items[0];
  assert.deepEqual(item.feedback, { RETRIEVED: 2, USED: 1, VALIDATED: 1, CORRECTED: 1 });
  assert.equal(item.adoptionRate, 0.5);
  assert.equal(item.correctionRate, 1);
  assert.equal(item.validation.activated, 1);
  assert.equal(item.validation.passRate, 1);
  assert.equal(report.totals.feedback.RETRIEVED, 2);
  assert.equal(report.learning.enabled, true);
  // 复发率/回归需要控制面 Run 历史，报告显式列出而不是伪造数值。
  assert.ok(report.requiresRunHistory.includes('recurrenceRate'));
  assert.ok(report.requiresRunHistory.includes('regressionRate'));
});

test('supersession records the replacement and removes the old revision from default retrieval', async (t) => {
  const service = rig(t);
  const { record: replacement } = activate(service, 'new.m');
  const old = service.capture(context, safeSeed('old.m', 'claimA'));
  assert.throws(() => service.supersede(context, old.knowledgeId, old.revision, old.knowledgeId), /KNOWLEDGE_SUPERSEDE_INVALID/);
  // 未激活的替代目标不得被引用。
  const notActive = service.capture(context, safeSeed('draft.m', 'claimA'));
  assert.throws(
    () => service.supersede(context, old.knowledgeId, old.revision, notActive.knowledgeId),
    /KNOWLEDGE_SUPERSEDE_TARGET_NOT_ACTIVE/,
  );
  service.supersede(context, old.knowledgeId, old.revision, replacement.knowledgeId);
  assert.equal(service.get(context, old.knowledgeId).state, 'SUPERSEDED');
  assert.equal(service.search(context, { states: ['CANDIDATE'] }).total, 1, '被替代的候选不再默认返回');
  assert.equal(service.search(context).items[0].knowledgeId, replacement.knowledgeId);
  const event = service.events(context, old.knowledgeId).items.find((item) => item.operation === 'SUPERSEDED');
  assert.equal(event.details.replacementKnowledgeId, replacement.knowledgeId);
});

test('evalReportRef must resolve to an ACTIVATED receipt for a released entry', async (t) => {
  const service = rig(t);
  const { record, applied } = activate(service, 'release.m');
  const input = {
    pluginId: context.pluginId,
    audience: 'org:synthetic',
    entries: [{ knowledgeId: record.knowledgeId, revision: record.revision }],
    expectedVersion: 0,
  };
  // 形状合法但无法核对的句柄拒绝。
  assert.throws(() => service.publishRelease(operator, { ...input, evalReportRef: `sha256:${'a'.repeat(64)}` }), /RELEASE_EVAL_REF_UNKNOWN/);
  // 真实回执摘要：发布成功且原样引用。
  const trusted = `sha256:${applied.receiptDigest}`;
  const released = service.publishRelease(operator, { ...input, evalReportRef: trusted });
  assert.equal(released.release.evalReportRef, trusted);
  assert.equal(service.releasesList(operator, { pluginId: context.pluginId }).length, 1);
  // 结构化撤回原因码落台账；未知码拒绝。
  assert.throws(() => service.withdrawRelease(operator, released.release.releaseId, 'synthetic withdrawal', 'BAD'), /REVOCATION_CODE_INVALID/);
  const withdrawn = service.withdrawRelease(operator, released.release.releaseId, 'synthetic withdrawal', 'INCORRECT');
  assert.equal(withdrawn.code, 'INCORRECT');
  assert.equal(service.releasesList(operator, { pluginId: context.pluginId })[0].state, 'WITHDRAWN');
});