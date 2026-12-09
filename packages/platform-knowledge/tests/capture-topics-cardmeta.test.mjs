// P0-P4 / AF-2：学习候选元数据通道——captureSafeAbstract 接受受控 topics 与 cardMeta 透传。
// topics 只有已安装目录检查器核准的 (abstraction, topics) 对才生效：未核准对或未装检查器
// 一律 NO_OUTPUT/KNOWLEDGE_SAFETY_REJECTED（绝不静默降级空 topics）；cardMeta 不合规精确报
// KNOWLEDGE_CARD_META_INVALID。带元数据的候选经证据验收激活后，topics/cardMeta 保留、可被
// ACTIVE 检索寻址（主题排序寻址本身由 KT-2 检索合同测试覆盖）。全部合成数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, buildAcceptanceSuite } from '../lib/index.js';
import { safeChecker, SAFE_ABSTRACTIONS, SAFE_TOPICS } from './fixtures/safe-catalogue.mjs';

const ctx = { pluginId: 'p', projectId: 'proj-1' };
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };

const cardMeta = () => ({
  scenarioFamily: 'visit-applicability',
  appliesTo: { pageSet: ['EC'], edcFamilies: ['any'] },
  evidenceSlots: [{
    slot: 'visit_list_per_form',
    sourcePriority: ['visit_activation_config', 'als_form_visit_matrix'],
    requiredWhen: 'always',
    onMissing: 'leave_blank_and_flag',
  }],
  triage: [{ page: 'EC', rule: 'one_row_per_check_with_visit_column_filled' }],
  conflictsWith: [],
});

const CLAIM = SAFE_ABSTRACTIONS.faceted.validationStrategy; // 'synthetic facet claim'
const FACTS = { tail: { rate: 100 }, rows: { std: 242 }, provenance: { evidenceIsCandidate: false } };
const spec = () => ({
  suiteId: 'accept.p0p4',
  checks: [{ claim: CLAIM, evidence: 'facts.json', pointer: '/tail/rate', op: 'eq', value: 100 }],
  guards: [
    { id: 'evidence-not-candidate', group: 'negative', evidence: 'facts.json', pointer: '/provenance/evidenceIsCandidate', op: 'eq', value: false },
    { id: 'rows-nonzero', group: 'boundary', evidence: 'facts.json', pointer: '/rows/std', op: 'gt', value: 0 },
  ],
});
const evidence = (sha = 'a'.repeat(64)) => ({ documents: { 'facts.json': FACTS }, sha256: { 'facts.json': sha } });

const rig = (t, withChecker = true) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-capture-meta-'));
  const service = withChecker
    ? new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker })
    : new KnowledgeService(join(root, 'knowledge.sqlite'));
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  return service;
};

const openCase = (service) => service.learningCaseOpen(
  ctx,
  {
    sourceEvent: { eventId: 'run-p0p4', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-p0p4' },
    hypothesisKey: 'PENDING_ANALYSIS',
  },
).case.caseId;

let serial = 0;
const capturePayload = (caseId, over = {}) => ({
  schemaVersion: 1,
  idempotencyKey: `23456789-2345-4abc-8${String(serial++).padStart(3, '0')}-abcabcabcabc`,
  sourceCaseId: caseId,
  abstraction: SAFE_ABSTRACTIONS.faceted,
  ...over,
});

test('目录核准的 (abstraction, topics) 对落库：候选带 topics 与 cardMeta，激活后保留并可被 ACTIVE 检索寻址', async (t) => {
  const service = rig(t, true);
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract(ctx, capturePayload(caseId, {
    topics: [...SAFE_TOPICS.faceted],
    cardMeta: cardMeta(),
  }));
  assert.equal(delivered.status, 'DELIVERED');
  const candidate = service.get(ctx, delivered.knowledgeId);
  assert.equal(candidate.state, 'CANDIDATE');
  assert.deepEqual([...candidate.topics], [...SAFE_TOPICS.faceted], '候选带目录审定的 topics');
  assert.equal(candidate.cardMeta?.scenarioFamily, 'visit-applicability', 'cardMeta 随候选落盘');

  // 激活（已安装套件通道）：证据验收通过 → ACTIVE；元数据保留，进入 ACTIVE 检索。
  const suite = buildAcceptanceSuite({ record: candidate, spec: spec(), evidence: evidence() });
  service.registerValidator('p', suite);
  const out = await service.validate(ctx, delivered.knowledgeId, delivered.revision, suite.id, validator);
  assert.equal(out.state, 'ACTIVE');
  const active = service.get(ctx, delivered.knowledgeId);
  assert.deepEqual([...active.topics], [...SAFE_TOPICS.faceted], '激活后 topics 保留（主题寻址输入）');
  assert.ok(active.cardMeta, '激活后 cardMeta 保留（isCard 寻址输入）');
  assert.equal(service.search(ctx, { states: ['ACTIVE'] }).total, 1, '激活后进入 ACTIVE 检索');
  // P0-P4 验收字面口径：主题命中 > 0（topics 过滤检索寻址到激活后的卡候选）。
  assert.equal(
    service.search(ctx, { topics: [SAFE_TOPICS.faceted[0]], states: ['ACTIVE'] }).total, 1,
    '激活后的候选按目录 topics 命中检索（主题寻址）',
  );
});

test('目录未审定的 topics 对整条拒绝，不留候选', (t) => {
  const service = rig(t, true);
  const caseId = openCase(service);
  const rejected = service.captureSafeAbstract(ctx, capturePayload(caseId, { topics: ['rogue-topic'] }));
  assert.equal(rejected.status, 'NO_OUTPUT');
  assert.equal(rejected.code, 'KNOWLEDGE_SAFETY_REJECTED');
  assert.equal(service.search(ctx, { states: ['CANDIDATE'] }).total, 0, '不落候选');
});

test('未安装目录检查器时请求 topics 同样拒绝（installed code decides：无可核准源即不生效）', (t) => {
  const service = rig(t, false);
  const caseId = openCase(service);
  const rejected = service.captureSafeAbstract(ctx, capturePayload(caseId, { topics: [...SAFE_TOPICS.faceted] }));
  assert.equal(rejected.status, 'NO_OUTPUT');
  assert.equal(rejected.code, 'KNOWLEDGE_SAFETY_REJECTED');
});

test('cardMeta 不合规精确拒绝（KNOWLEDGE_CARD_META_INVALID），不折泛化形状错', (t) => {
  const service = rig(t, true);
  const caseId = openCase(service);
  assert.throws(
    () => service.captureSafeAbstract(ctx, capturePayload(caseId, { cardMeta: { ...cardMeta(), bogusKey: 1 } })),
    /KNOWLEDGE_CARD_META_INVALID/,
  );
  assert.equal(service.search(ctx, { states: ['CANDIDATE'] }).total, 0);
});

test('新候选抽象（不在精确摘要目录）+ 受控词表 topics：按词表放行并沉淀', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-capture-topic-vocab-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {
    safetyChecker: safeChecker,
    topicVocabulary: new Set(SAFE_TOPICS.faceted),
  });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  const caseId = openCase(service);
  const novel = { ...SAFE_ABSTRACTIONS.faceted, method: 'Apply a novel synthetic transformation never catalogued' };
  const delivered = service.captureSafeAbstract(ctx, capturePayload(caseId, {
    abstraction: novel,
    topics: [SAFE_TOPICS.faceted[0]],
  }));
  assert.equal(delivered.status, 'DELIVERED');
  const candidate = service.get(ctx, delivered.knowledgeId);
  assert.equal(candidate.state, 'CANDIDATE');
  assert.deepEqual([...candidate.topics], [SAFE_TOPICS.faceted[0]]);
});

test('新候选抽象 + 词表外 topic 仍拒绝（受控词表不是自由文本）', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-capture-topic-vocab-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {
    safetyChecker: safeChecker,
    topicVocabulary: new Set(SAFE_TOPICS.faceted),
  });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  const caseId = openCase(service);
  const rejected = service.captureSafeAbstract(ctx, capturePayload(caseId, {
    abstraction: { ...SAFE_ABSTRACTIONS.faceted, method: 'Apply another novel synthetic transformation' },
    topics: ['rogue-topic'],
  }));
  assert.equal(rejected.status, 'NO_OUTPUT');
  assert.equal(rejected.code, 'KNOWLEDGE_SAFETY_REJECTED');
  assert.equal(service.search(ctx, { states: ['CANDIDATE'] }).total, 0);
});

test('不带 topics/cardMeta 时行为与既有合同一致（候选 topics 为空、可交付）', (t) => {
  const service = rig(t, true);
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract(ctx, capturePayload(caseId));
  assert.equal(delivered.status, 'DELIVERED');
  const candidate = service.get(ctx, delivered.knowledgeId);
  assert.deepEqual([...(candidate.topics ?? [])], [], '无 topics 请求不引入目录 topics（既有行为不变）');
  assert.equal(candidate.cardMeta, undefined, '无 cardMeta 请求不落卡元数据');
});
