/** KNW-05/KNW-06 接线：运行事件投影 → 学习信号自动开案 + 成功轮 20% 预算闸。
 *
 *  走真实 KnowledgeService.captureFromProjection（控制面投递的入口），断言：
 *  - 成功轮/失败/QC/纠正按信号种类开立对应假设键的 PENDING 个案；
 *  - 同一事件重复投递不重复开立；
 *  - 成功轮超预算不再开立，失败/QC/纠正不受预算影响。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';

const context = { pluginId: 'p', projectId: 'PROJ-A', orgId: 'org-a', region: 'cn' };

const withService = (options, action) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw0506-wiring-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), options);
  try {
    return action(service);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
};

const project = (service, kind, eventId, projectionVersion = 'l01/1') =>
  service.captureFromProjection(context, {
    event: {
      eventId,
      contributor: 'platform-control',
      projectionVersion,
      kind,
      runId: `run-${eventId}`,
    },
    disposition: 'PENDING_ANALYSIS',
  });

const hypothesisOf = (service, eventId) =>
  service.learningCases(context).find((record) => record.sourceEvent.eventId === eventId)?.hypothesisKey;

test('成功轮投影自动开一条 SUCCEEDED PENDING 个案', () => {
  withService({}, (service) => {
    project(service, 'run.succeeded', 'e-success');
    const cases = service.learningCases(context);
    assert.equal(cases.length, 1);
    assert.equal(cases[0].hypothesisKey, 'SUCCEEDED');
    assert.equal(cases[0].status, 'PENDING', '不自动激活');
    assert.equal(cases[0].sourceEvent.runId, 'run-e-success');
  });
});

test('四类信号各自映射到对应假设键', () => {
  withService({}, (service) => {
    project(service, 'run.failed', 'e-failed');
    project(service, 'qc.completed', 'e-qc');
    project(service, 'business.clarified', 'e-corrected');
    assert.equal(hypothesisOf(service, 'e-failed'), 'FAILED');
    assert.equal(hypothesisOf(service, 'e-qc'), 'QC');
    assert.equal(hypothesisOf(service, 'e-corrected'), 'CORRECTION');
  });
});

test('同一事件重复投递不重复开立', () => {
  withService({}, (service) => {
    project(service, 'run.succeeded', 'e-dup', 'l01/1');
    project(service, 'run.succeeded', 'e-dup', 'l01/2');
    assert.equal(service.learningCases(context).length, 1);
  });
});

test('成功轮超 20% 预算不再开立；失败/QC/纠正不受预算影响', () => {
  // 容量 5 → 成功轮上限 floor(5×20%)=1。
  withService({ learningBudgetTotalCases: 5 }, (service) => {
    const opened = project(service, 'run.succeeded', 'e-s1');
    assert.equal(opened.reason, undefined, '预算内的成功轮照常开立，不带拒绝码');
    const blocked = project(service, 'run.succeeded', 'e-s2');
    // 超预算拒绝必须有可观测结果：显式 BUDGET_EXCEEDED 拒绝码，非重复、非成功结局。
    assert.equal(blocked.reason, 'BUDGET_EXCEEDED', '超预算拒绝不得吞成 PENDING_ANALYSIS 成功结局');
    assert.equal(blocked.duplicate, false);
    assert.equal(blocked.knowledgeId, undefined);
    assert.equal(service.learningCases(context).length, 1, '第二条成功轮被预算闸阻断');
    project(service, 'run.failed', 'e-f1');
    project(service, 'qc.completed', 'e-q1');
    project(service, 'business.clarified', 'e-c1');
    assert.equal(service.learningCases(context).length, 4, '其余信号照常开立');
  });
});
