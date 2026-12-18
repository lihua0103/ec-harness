// D1 / KT-0a：学习停用开关必须覆盖 captureSafeAbstract（与 capture / captureFromRunEvent 同款语义）。
// 停用只关经验写入：候选提案失败关闭（LEARNING_DISABLED），个案保持 PENDING、不落半个候选；
// 检索与已存在知识不受影响；租户键优先、未设租户键回落全局。全部合成数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/service.ts';
import { safeChecker } from './fixtures/safe-catalogue.mjs';

const rig = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-capture-off-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  return service;
};

const ctx = (over = {}) => ({ pluginId: 'dm-dvp', projectId: 'PROJ-A', orgId: 'org-a', region: 'cn', ...over });
const operator = { pluginId: 'dm-dvp', orgId: 'org-a', region: 'cn', actorId: 'synthetic-operator', kind: 'operator' };

const cleanAbstraction = () => ({
  applicability: ['Synthetic duplicate-row marking'],
  method: 'Mark each synthetic duplicate member by an explicit key without filtering other rows.',
  validationStrategy: 'narrow claim',
  limitations: ['Synthetic only; not a clinical claim.'],
  syntheticCases: [{ input: 'A,A,B', expected: 'true,true,false' }],
  version: '1.0.0',
});

let serial = 0;
const payload = (caseId) => ({
  schemaVersion: 1,
  idempotencyKey: `12345678-1234-4abc-8${String(serial++).padStart(3, '0')}-abcabcabcabc`,
  sourceCaseId: caseId,
  abstraction: cleanAbstraction(),
});

const openCase = (service, context, eventId = 'run-1') => service.learningCaseOpen(
  { pluginId: context.pluginId, projectId: context.projectId, orgId: context.orgId, region: context.region },
  {
    sourceEvent: { eventId, contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: eventId },
    hypothesisKey: 'PENDING_ANALYSIS',
  },
).case.caseId;

test('global DISABLED: captureSafeAbstract fails closed, case stays PENDING, no candidate written', (t) => {
  const service = rig(t);
  const context = ctx();
  const caseId = openCase(service, context);
  service.setLearningEnabled(operator, false);
  assert.throws(() => service.captureSafeAbstract(context, payload(caseId)), /LEARNING_DISABLED/);
  assert.equal(service.search(context, { states: ['CANDIDATE'] }).total, 0, '停用时不留候选');
  assert.equal(service.learningCaseVisible(context, caseId).status, 'PENDING', '个案不推进');
});

test('tenant DISABLED blocks only that tenant; sibling tenant unaffected', (t) => {
  const service = rig(t);
  const a = ctx({ orgId: 'org-a' });
  const b = ctx({ orgId: 'org-b' });
  const caseA = openCase(service, a, 'run-a');
  const caseB = openCase(service, b, 'run-b');
  service.setTenantLearningEnabled(operator, { orgId: 'org-a', region: 'cn' }, false);
  assert.throws(() => service.captureSafeAbstract(a, payload(caseA)), /LEARNING_DISABLED/);
  const delivered = service.captureSafeAbstract(b, payload(caseB));
  assert.equal(delivered.status, 'DELIVERED', '其他租户不受影响');
});

test('no flag or re-enabled: behaviour unchanged, and disabled learning does not block retrieval', (t) => {
  const service = rig(t);
  const context = ctx();
  const caseId = openCase(service, context);
  service.setLearningEnabled(operator, false);
  service.setLearningEnabled(operator, true);
  const delivered = service.captureSafeAbstract(context, payload(caseId));
  assert.equal(delivered.status, 'DELIVERED');
  assert.equal(service.learningCaseVisible(context, caseId).status, 'PROPOSED');
  // 停用只关学习：检索/消费继续工作（已有候选仍可被检索通道看到）。
  service.setLearningEnabled(operator, false);
  assert.ok(service.search(context, { states: ['CANDIDATE'] }).total >= 1, '停用期间检索不受影响');
});

test('DVP witnessed run must match the authorized case before capture and on idempotent replay', (t) => {
  const service = rig(t);
  const context = ctx();
  const input = payload(openCase(service, context, 'run-1'));
  const propose = runId => service.captureSafeAbstract(context, input, operator.actorId, runId);
  assert.throws(() => propose('run-2'), /LEARNING_CASE_NOT_FOUND/);
  assert.equal(service.learningCaseVisible(context, input.sourceCaseId).status, 'PENDING');
  assert.equal(propose('run-1').status, 'DELIVERED');
  assert.throws(() => propose('run-2'), /LEARNING_CASE_NOT_FOUND/);
  assert.equal(propose('run-1').duplicate, true);
});
