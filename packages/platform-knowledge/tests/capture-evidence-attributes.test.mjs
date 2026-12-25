// KNW-15：知识候选沉淀时由服务端自动派生去项目化维度写入记录 evidenceAttributes（evidenceTags
// 由 normalizeDraft 派生）：edcFamily 以本次 Run 绑定解析到的 EDC 为准（绑定空才回退项目档案
// 高置信 edcFamily，主控裁定），phase/studyType 只取档案高置信字段；低置信/无档案一律不写维度；
// 模型传入不参与（SAFE_CAPTURE_KEYS 不含该键）；档案读取异常不阻断 capture 与幂等重放。
// 参照 capture-topics-cardmeta.test.mjs 的夹具走 captureSafeAbstract 完整路径。全部合成数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, digest } from '../lib/index.js';
import { registerProfileExtraction } from '../lib/profile/index.js';
import { safeChecker, SAFE_ABSTRACTIONS } from './fixtures/safe-catalogue.mjs';

const ctx = { pluginId: 'p', projectId: 'proj-1' };

const field = (value, confidence) => ({ value, confidence, evidence: [] });
const profile = (over = {}) => ({
  edcFamily: field('Rave', 'high'),
  edcVersion: field('v2.1', 'low'),
  studyType: field('interventional', 'high'),
  phase: field('III', 'high'),
  design: field('parallel', 'low'),
  visitStructureSummary: field('baseline, week 4', 'low'),
  therapeuticArea: field('oncology', 'low'),
  deliveryLanguage: field('zh-CN', 'low'),
  protocolVersion: field('v3.0', 'high'),
  alsVersion: field('v1.2', 'high'),
  ...over,
});

let digestSerial = 0;
const registerProfile = (service, document) => registerProfileExtraction(service.store.getConnection(), {
  projectId: 'proj-1',
  inputDigest: 'aa'.repeat(31) + String(digestSerial++).padStart(2, '0'),
  protocolVersion: 'v3.0',
  alsVersion: 'v1.2',
  document,
  actor: 'extractor-1',
});

const rig = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-capture-evidence-attr-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  return service;
};

/** 装配快照式 Run 绑定解析：boundEdc 给定时绑定上下文带该 EDC；undefined 时绑定无 edc（空绑定）。 */
const bindRunEdc = (service, boundEdc) => {
  const boundContext = boundEdc === undefined ? { ...ctx } : { ...ctx, edc: boundEdc };
  const snapshot = { context: boundContext, records: [], snapshotDigest: digest({ context: boundContext, records: [] }) };
  service.setRunBindingResolver((runId) =>
    runId === 'run-evidence-attr' ? { snapshot, context: boundContext } : undefined);
};

const openCase = (service) => service.learningCaseOpen(
  ctx,
  {
    sourceEvent: { eventId: 'run-evidence-attr', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-evidence-attr' },
    hypothesisKey: 'PENDING_ANALYSIS',
  },
).case.caseId;

let serial = 0;
const capturePayload = (caseId) => ({
  schemaVersion: 1,
  idempotencyKey: `23456789-2345-4abc-9${String(serial++).padStart(3, '0')}-abcabcabcabc`,
  sourceCaseId: caseId,
  abstraction: SAFE_ABSTRACTIONS.faceted,
});

test('档案高置信字段派生维度：evidenceAttributes 只含高置信三键，evidenceTags 含三类标签；低置信字段不入', (t) => {
  const service = rig(t);
  registerProfile(service, profile());
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract(ctx, capturePayload(caseId));
  assert.equal(delivered.status, 'DELIVERED');
  const candidate = service.get(ctx, delivered.knowledgeId);
  assert.deepEqual(candidate.evidenceAttributes, {
    edcFamily: 'Rave',
    phase: 'III',
    studyType: 'interventional',
  }, '只写高置信的 edcFamily/phase/studyType，低置信 design 不入');
  assert.deepEqual(
    ['edc-family:rave', 'phase:iii', 'study-type:interventional'].every((tag) => candidate.evidenceTags?.includes(tag)),
    true,
    'evidenceTags 含 edc-family/phase/study-type 三类派生标签',
  );
});

test('无档案时不写 evidenceAttributes 与 evidenceTags', (t) => {
  const service = rig(t);
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract(ctx, capturePayload(caseId));
  assert.equal(delivered.status, 'DELIVERED');
  const candidate = service.get(ctx, delivered.knowledgeId);
  assert.equal(candidate.evidenceAttributes, undefined, '无档案不写维度属性');
  assert.equal(candidate.evidenceTags, undefined, '无档案不写派生标签');
});

test('三键全部低置信时同样不写 evidenceAttributes（空则省略）', (t) => {
  const service = rig(t);
  registerProfile(service, profile({
    edcFamily: field('Rave', 'low'),
    studyType: field('interventional', 'low'),
    phase: field('III', 'low'),
  }));
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract(ctx, capturePayload(caseId));
  assert.equal(delivered.status, 'DELIVERED');
  const candidate = service.get(ctx, delivered.knowledgeId);
  assert.equal(candidate.evidenceAttributes, undefined, '低置信维度不落键');
  assert.equal(candidate.evidenceTags, undefined, '低置信维度不派生标签');
});

test('绑定 edc 与档案 edcFamily 不同时以 Run 绑定为准：edc 标签与 evidenceAttributes.edcFamily 同取绑定值', (t) => {
  const service = rig(t);
  registerProfile(service, profile());
  bindRunEdc(service, 'Medidata Rave');
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract(ctx, capturePayload(caseId));
  assert.equal(delivered.status, 'DELIVERED');
  const candidate = service.get(ctx, delivered.knowledgeId);
  assert.equal(candidate.evidenceAttributes.edcFamily, 'Medidata Rave', 'edcFamily 取 Run 绑定值而非档案值');
  assert.notEqual(candidate.evidenceAttributes.edcFamily, 'Rave');
  assert.deepEqual(candidate.evidenceAttributes.phase, 'III', 'phase 仍取档案高置信');
  assert.deepEqual(candidate.evidenceAttributes.studyType, 'interventional', 'studyType 仍取档案高置信');
  assert.ok(candidate.edc.includes('medidata rave'), 'KNW-04 的 edc 标签同样来自 Run 绑定（小写、保留原空格）');
  assert.ok(candidate.evidenceTags.includes('edc-family:medidata-rave'), '派生标签与绑定值一致');
});

test('绑定 edc 为空时 edcFamily 回退档案高置信值，edc 标签保持空（不伪造）', (t) => {
  const service = rig(t);
  registerProfile(service, profile());
  bindRunEdc(service, undefined);
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract(ctx, capturePayload(caseId));
  assert.equal(delivered.status, 'DELIVERED');
  const candidate = service.get(ctx, delivered.knowledgeId);
  assert.equal(candidate.evidenceAttributes.edcFamily, 'Rave', '空绑定回退档案 edcFamily');
  assert.deepEqual([...candidate.edc], [], '空绑定不伪造 edc 标签');
  assert.ok(candidate.evidenceTags.includes('edc-family:rave'));
});

test('同一 idempotencyKey 重复提交幂等命中 duplicate（维度派生不破坏重放）', (t) => {
  const service = rig(t);
  registerProfile(service, profile());
  const caseId = openCase(service);
  const payload = capturePayload(caseId);
  const first = service.captureSafeAbstract(ctx, payload);
  assert.equal(first.status, 'DELIVERED');
  assert.equal(first.duplicate, false);
  const replay = service.captureSafeAbstract(ctx, payload);
  assert.equal(replay.status, 'DELIVERED');
  assert.equal(replay.duplicate, true, '重放返回原回执');
  assert.equal(replay.knowledgeId, first.knowledgeId);
  assert.equal(replay.revision, first.revision);
});
