// 控制面只读供数回归：运行知识引用事实（一条引用一条，locator 固定形状；卡元数据与验证范围只在
// 来源确有时给出）、覆盖矩阵事实（appliesTo 展开 pageSet × edcFamilies，无卡记录计入 skipped，
// 租户两行规则：他租户不出现、NULL 旧行出现、pluginIds 过滤、validators 取回执→验证请求的
// validatorId）、项目档案（confirmed 直返，未知项目 undefined）。纯映射函数与 service 编排分层测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeService, KnowledgeStore, digest } from '../lib/index.js';
import { registerProfileExtraction, confirmProfile } from '../lib/profile/index.js';
import { runCitationFactsOf } from '../src/read-facts/citation-facts.ts';
import { coverageFactsOf } from '../src/read-facts/coverage-facts.ts';
import { safeChecker, safeSeed, SAFE_TOPICS, SAFE_ABSTRACTIONS } from './fixtures/safe-catalogue.mjs';

const writeCtx = { pluginId: 'p', orgId: 'org-a' };
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };

const cardMeta = () => ({
  scenarioFamily: 'rule-design',
  appliesTo: { pageSet: ['EC', 'FEC'], edcFamilies: ['edc-a', 'edc-b'] },
  evidenceSlots: [{ slot: 'slot-a', sourcePriority: ['manual-review'], requiredWhen: 'always' }],
  triage: [{ page: 'EC', rule: 'route-a' }],
  conflictsWith: [],
});
const cardSeed = (knowledgeId, name = 'generic') => ({
  knowledgeId,
  topics: [...SAFE_TOPICS[name]],
  cardMeta: cardMeta(),
  abstraction: structuredClone(SAFE_ABSTRACTIONS[name]),
});

const suiteFor = (knowledgeId, candidateDigest, claims) => ({
  id: 'read-facts-suite',
  version: '1.0.0',
  knowledgeIds: [knowledgeId],
  cases: [
    { id: 'pos', group: 'positive', input: 1, expected: 1 },
    { id: 'neg', group: 'negative', input: 2, expected: 2 },
    { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
  ],
  execute: async (_record, testCase) => testCase.input,
  coverage: [{ knowledgeId, candidateDigest, claims }],
});

const activate = async (service, record) => {
  const dispose = service.registerValidator('p', suiteFor(record.knowledgeId, record.contentDigest, [...(record.claims ?? [])]));
  try {
    const receipt = await service.validate(writeCtx, record.knowledgeId, record.revision, 'read-facts-suite', validator);
    assert.equal(receipt.state, 'ACTIVE');
  } finally {
    dispose();
  }
};

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-read-facts-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  const card = service.capture(writeCtx, cardSeed('k-card'));
  const foreign = service.capture({ pluginId: 'p', orgId: 'org-b' }, cardSeed('k-foreign'));
  const legacy = service.capture({ pluginId: 'p' }, cardSeed('k-legacy'));
  const plain = service.capture(writeCtx, safeSeed('k-plain'));
  return { root, service, card, foreign, legacy, plain };
};
const teardown = ({ root, service }) => {
  service.close();
  rmSync(root, { recursive: true, force: true });
};

test('runCitationFactsOf：一条引用对应一条，locator 固定形状，来源缺失只保留引用自带字段', () => {
  const citations = [
    { runId: 'run-1', snapshotDigest: 's1', knowledgeId: 'k-card', revision: 2, contentDigest: 'd1', citedBy: 'plugin:p', citedAt: '2026-01-01T00:00:00.000Z' },
    { runId: 'run-1', snapshotDigest: 's1', knowledgeId: 'k-ghost', revision: 1, contentDigest: 'd2', citedBy: 'plugin:p', citedAt: '2026-01-01T00:00:00.000Z' },
  ];
  const recordOf = (knowledgeId) =>
    knowledgeId === 'k-card'
      ? { cardMeta: { ...cardMeta(), conflictsWith: [{ knowledgeId: 'k-other', relation: 'contradicts' }] }, validationScope: 'CONTENT_CLAIMS' }
      : undefined;
  const facts = runCitationFactsOf(citations, recordOf);
  assert.equal(facts.length, 2);
  assert.equal(facts[0].locator, 'knowledge:k-card@2');
  assert.equal(facts[0].scenarioFamily, 'rule-design');
  assert.deepEqual(facts[0].pageSet, ['EC', 'FEC']);
  assert.deepEqual(facts[0].edcFamilies, ['edc-a', 'edc-b']);
  assert.deepEqual(facts[0].conflictsWith, ['k-other']);
  assert.equal(facts[0].validationScope, 'CONTENT_CLAIMS');
  assert.equal(facts[1].locator, 'knowledge:k-ghost@1');
  assert.deepEqual(facts[1].conflictsWith, []);
  assert.deepEqual(facts[1].edcFamilies, []);
  assert.equal('scenarioFamily' in facts[1], false);
  assert.equal('validationScope' in facts[1], false);
});

test('coverageFactsOf：appliesTo 展开 pageSet × edcFamilies，无卡记录计入 skipped', () => {
  const validatorsOf = (record) => (record.knowledgeId === 'k-card' ? ['suite-a'] : []);
  const { facts, skipped } = coverageFactsOf(
    [
      { pluginId: 'p', knowledgeId: 'k-card', revision: 1, state: 'ACTIVE', cardMeta: cardMeta() },
      { pluginId: 'p', knowledgeId: 'k-plain', revision: 1, state: 'CANDIDATE', cardMeta: null },
      { pluginId: 'p', knowledgeId: 'k-broken', revision: 1, state: 'CANDIDATE', cardMeta: { scenarioFamily: 'rule-design' } },
    ],
    validatorsOf,
  );
  assert.equal(facts.length, 4);
  assert.equal(skipped, 2);
  assert.deepEqual(
    facts.map((fact) => `${fact.pageSet}/${fact.edcFamily}`).sort(),
    ['EC/edc-a', 'EC/edc-b', 'FEC/edc-a', 'FEC/edc-b'],
  );
  assert.equal(facts[0].state, 'ACTIVE');
  assert.deepEqual(facts[0].validators, ['suite-a']);
  assert.deepEqual(facts.find((fact) => fact.pageSet === 'FEC').validators, ['suite-a']);
});

test('coverageFacts：租户两行规则 + pluginIds 过滤 + validators 来自回执对应的验证请求', async () => {
  const env = setup();
  try {
    await activate(env.service, env.card);
    // 回执 → 验证请求（validatorId）经独立只读连接补齐：他路径的回执没有可解析验证者则给空数组。
    const probe = new KnowledgeStore(env.service.storePath);
    try {
      probe.validationRequestInsert({
        requestId: 'req-legacy-1', idempotencyKey: 'idem-legacy-1', pluginId: 'p', orgId: 'org-b', region: 'eu',
        knowledgeId: env.legacy.knowledgeId, revision: env.legacy.revision, candidateDigest: env.legacy.contentDigest,
        validatorId: 'suite-x', validatorVersion: '1.0.0', validatorDigest: 'd'.repeat(64), caseSetDigest: 'c'.repeat(64),
        executionEpoch: 1, issuedAt: '2026-01-01T00:00:00.000Z', body: {},
      });
      probe.recordReceipt({
        receiptDigest: 'r'.repeat(64), requestId: 'req-legacy-1', pluginId: 'p', knowledgeId: env.legacy.knowledgeId,
        revision: env.legacy.revision, executorId: 'exec-1', outcome: 'ACTIVATED', validationScope: 'TOOL_REGRESSION_ONLY',
        detail: {}, appliedAt: '2026-01-01T00:00:00.000Z',
      });
    } finally {
      probe.close();
    }
    const principal = { actorId: 'ctl-1', kind: 'service', orgId: 'org-a' };
    const all = env.service.coverageFacts(principal);
    const ids = () => new Set(all.facts.map((fact) => fact.knowledgeId));
    assert.equal(ids().has('k-card'), true);
    assert.equal(ids().has('k-legacy'), true);
    assert.equal(ids().has('k-foreign'), false);
    assert.deepEqual([...new Set(all.facts.filter((fact) => fact.knowledgeId === 'k-card').map((fact) => fact.state))], ['ACTIVE']);
    assert.equal(all.facts.length, 8);
    assert.equal(all.skipped, 1);
    assert.deepEqual(all.facts.find((fact) => fact.knowledgeId === 'k-legacy').validators, ['suite-x']);
    assert.deepEqual(all.facts.find((fact) => fact.knowledgeId === 'k-card').validators, []);
    const excluded = env.service.coverageFacts(principal, { pluginIds: ['other-plugin'] });
    assert.deepEqual(excluded.facts, []);
    assert.equal(excluded.skipped, 0);
    const foreignPrincipal = { actorId: 'ctl-2', kind: 'service', orgId: 'org-b' };
    const onlyForeign = env.service.coverageFacts(foreignPrincipal);
    assert.equal(onlyForeign.facts.some((fact) => fact.knowledgeId === 'k-card'), false);
    assert.equal(onlyForeign.facts.some((fact) => fact.knowledgeId === 'k-foreign'), true);
  } finally {
    teardown(env);
  }
});

test('runCitationFacts：引用事实带 locator 与卡元数据，验证范围来自该修订验证证据', async () => {
  const env = setup();
  try {
    await activate(env.service, env.card);
    const body = {
      context: writeCtx,
      records: [env.card, env.plain].map((record) => ({
        knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest,
      })),
    };
    const snapshot = { ...body, snapshotDigest: digest(body) };
    env.service.cite(writeCtx, 'run-cite-1', snapshot, [
      { knowledgeId: env.card.knowledgeId, revision: env.card.revision, contentDigest: env.card.contentDigest },
      { knowledgeId: env.plain.knowledgeId, revision: env.plain.revision, contentDigest: env.plain.contentDigest },
    ], 'plugin:p');
    const facts = env.service.runCitationFacts('run-cite-1');
    assert.equal(facts.length, 2);
    const cardFact = facts.find((fact) => fact.knowledgeId === 'k-card');
    assert.equal(cardFact.locator, `knowledge:k-card@${env.card.revision}`);
    assert.equal(cardFact.validationScope, 'CONTENT_CLAIMS');
    assert.deepEqual(cardFact.edcFamilies, ['edc-a', 'edc-b']);
    assert.equal(cardFact.citedBy, 'plugin:p');
    const plainFact = facts.find((fact) => fact.knowledgeId === 'k-plain');
    assert.equal('validationScope' in plainFact, false);
    assert.equal('scenarioFamily' in plainFact, false);
    assert.deepEqual(env.service.runCitationFacts('run-none'), []);
  } finally {
    teardown(env);
  }
});

test('projectProfile：confirmed 档案直返，未知项目 undefined', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-read-facts-profile-'));
  const dbPath = join(root, 'knowledge.sqlite');
  const bootstrap = new KnowledgeStore(dbPath);
  bootstrap.close();
  const db = new DatabaseSync(dbPath);
  try {
    registerProfileExtraction(db, {
      projectId: 'proj-a', inputDigest: '1'.repeat(64), protocolVersion: 'v3.0', alsVersion: 'v1.2',
      document: {
        edcFamily: { value: 'Rave', confidence: 'high', evidence: [{ kind: 'protocol', locator: 'protocol.pdf#p.3', digest: 'a'.repeat(64) }] },
        edcVersion: { value: 'v2.1', confidence: 'high', evidence: [{ kind: 'als', locator: 'als.xlsx#B2', digest: 'b'.repeat(64) }] },
        studyType: { value: 'interventional', confidence: 'high', evidence: [] },
        phase: { value: 'III', confidence: 'high', evidence: [] },
        design: { value: 'parallel', confidence: 'high', evidence: [] },
        visitStructureSummary: { value: 'baseline, week 4', confidence: 'high', evidence: [] },
        therapeuticArea: { value: 'oncology', confidence: 'high', evidence: [] },
        deliveryLanguage: { value: 'zh-CN', confidence: 'high', evidence: [] },
        protocolVersion: { value: 'v3.0', confidence: 'high', evidence: [{ kind: 'protocol', locator: 'protocol.pdf#cover', digest: 'c'.repeat(64) }] },
        alsVersion: { value: 'v1.2', confidence: 'high', evidence: [{ kind: 'als', locator: 'als.xlsx#A1', digest: 'd'.repeat(64) }] },
      },
      actor: 'extractor-1',
    });
    confirmProfile(db, { projectId: 'proj-a', revision: 1, actor: 'cra-1', reason: '低置信项已核对' });
  } finally {
    db.close();
  }
  const service = new KnowledgeService(dbPath, { safetyChecker: safeChecker });
  try {
    const profile = service.projectProfile('proj-a');
    assert.equal(profile.status, 'confirmed');
    assert.equal(profile.revision, 1);
    assert.equal(service.projectProfile('proj-missing'), undefined);
  } finally {
    teardown({ root, service });
  }
});
