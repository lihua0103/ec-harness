// L01 种子 topics（目录元数据）专项：目录审定的 topics 随种子入库并参与 facet 检索；
// 重复/未批准/超量/非法字符一律失败关闭且不落库；模型侧 captureSafeAbstract 的 topics 是
// 受控通道（P0-P4）：只有目录审定对生效，未审定对精确拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, SAFE_SEED_TOPIC_LIMIT, parseSafeSeed } from '../src/index.ts';
import { SAFE_ABSTRACTIONS, SAFE_TOPICS, safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const open = (name) => {
  const root = mkdtempSync(join(tmpdir(), `pk-seed-topics-${name}-`));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  return { root, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};
const ctx = { pluginId: 'p' };
const rows = (service) => service.search(ctx, { states: ['CANDIDATE'], limit: 100 }).total;

test('catalogue topics are preserved on the record and drive facet retrieval', () => {
  const { service, close } = open('facet');
  try {
    const seed = safeSeed('p.faceted', 'faceted');
    const record = service.capture(ctx, seed);
    assert.deepEqual(record.topics, [...SAFE_TOPICS.faceted], '种子 topics 原样进入记录');
    assert.equal(parseSafeSeed(seed).topics.length, 2, '公开解析器接受审定 topics');

    const hit = service.search(ctx, { topics: [SAFE_TOPICS.faceted[0]], states: ['CANDIDATE'] });
    assert.equal(hit.total, 1, 'facet 命中审定 topic');
    assert.equal(service.search(ctx, { topics: ['not-a-facet'], states: ['CANDIDATE'] }).total, 0);
    // 检索词命中也应工作（topics 与正文一起进入检索面）。
    assert.equal(service.search(ctx, { query: 'synthetic facet', states: ['CANDIDATE'] }).total, 1);
  } finally {
    close();
  }
});

test('duplicate, unapproved, oversized and malformed topics fail closed without persistence', () => {
  const { service, close } = open('closed');
  try {
    const faceted = safeSeed('p.faceted', 'faceted');
    const cases = [
      ['duplicate', { ...safeSeed('p.dup'), topics: ['a.topic', 'a.topic'] }],
      ['oversized', { ...safeSeed('p.big'), topics: Array.from({ length: SAFE_SEED_TOPIC_LIMIT + 1 }, (_, i) => `topic.${i}`) }],
      ['malformed', { ...safeSeed('p.bad'), topics: ['has space'] }],
      ['not-array', { ...safeSeed('p.notarray'), topics: 'one' }],
      ['missing', { knowledgeId: 'p.missing', abstraction: structuredClone(SAFE_ABSTRACTIONS.generic) }],
      ['extra-field', { ...faceted, sources: ['raw fragment'] }],
    ];
    for (const [label, seed] of cases) {
      assert.equal(parseSafeSeed(seed), undefined, `${label} 在解析层即拒绝`);
      assert.throws(() => service.capture(ctx, seed), /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/, `${label} 捕获拒绝`);
    }
    assert.equal(rows(service), 0, '被拒种子没有落库');
    // 每个 topic 本身合法、但这一组 topics 不属于该抽象（目录键不匹配）：形态通过，检查器拒绝。
    const mismatched = { ...safeSeed('p.mismatched', 'faceted'), topics: [...SAFE_TOPICS.tenantMarker] };
    assert.notEqual(parseSafeSeed(mismatched), undefined, '单个 topic 合法时解析通过');
    assert.throws(() => service.capture(ctx, mismatched), /KNOWLEDGE_SAFETY_REJECTED/, '未批准的 topic 集合被检查器拒绝');
    assert.equal(rows(service), 0, '未批准 topics 不落库');
    // 审定抽象但未审定的 topics：解析通过（形态合法），检查器按目录键拒绝。
    assert.equal(parseSafeSeed({ ...faceted, topics: ['not-in-catalogue'] }) !== undefined, true);
    assert.throws(
      () => service.capture(ctx, { ...faceted, topics: ['not-in-catalogue'] }),
      /KNOWLEDGE_SAFETY_REJECTED/,
    );
    assert.equal(rows(service), 0);
    // 批量导入同样在写事务前失败关闭：形态错误 → SAFE_ABSTRACT_REQUIRED，未审定 topics → SAFETY_REJECTED。
    assert.throws(
      () => service.importSeeds('p', '1', [safeSeed('p.imported', 'faceted'), { ...safeSeed('p.imp.bad'), topics: ['a', 'a'] }]),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    assert.throws(
      () => service.importSeeds('p', '1', [safeSeed('p.imported', 'faceted'), { ...safeSeed('p.imp.bad2'), topics: ['nope'] }]),
      /KNOWLEDGE_SAFETY_REJECTED/,
    );
    assert.equal(rows(service), 0, '批量失败不留下前半批');
    const imported = service.importSeeds('p', '1', [safeSeed('p.imported', 'faceted')]);
    assert.equal(imported.imported, 1);
    assert.deepEqual(service.get(ctx, 'p.imported').topics, [...SAFE_TOPICS.faceted]);
  } finally {
    close();
  }
});

test('captureSafeAbstract topics 是受控通道：目录未审定的对精确拒绝，核准对才生效（P0-P4 合同更新）', () => {
  const { service, close } = open('safe-capture');
  try {
    // ADR-0005 D3：候选必须从 PENDING 学习个案提案（sourceCaseId）。
    const caseCtx = { ...ctx, projectId: 'proj-a' };
    const caseId = service.learningCaseOpen(caseCtx, {
      sourceEvent: { eventId: 'run-1', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-1' },
      hypothesisKey: 'PENDING_ANALYSIS',
    }).case.caseId;
    const input = {
      schemaVersion: 1,
      idempotencyKey: randomUUID(),
      sourceCaseId: caseId,
      abstraction: structuredClone(SAFE_ABSTRACTIONS.generic),
    };
    const accepted = service.captureSafeAbstract(caseCtx, input);
    assert.equal(accepted.status, 'DELIVERED');
    assert.deepEqual(service.get(ctx, accepted.knowledgeId).topics, [], '不带 topics 的捕获仍是空 topics');
    // P0-P4：topics 成为受控元数据通道——形状合法但目录未审定的 (abstraction, topics) 对
    // 不再是形状错（旧 KNOWLEDGE_SAFE_SHAPE_INVALID），而是精确拒绝 KNOWLEDGE_SAFETY_REJECTED；
    // 模型仍然不能自选 topics 绕过目录白名单。注意：topics 裁决在个案 PENDING 检查与卫生闸之后，
    // 已提案个案会先抛 ALREADY_PROPOSED——被拒捕获须用新的 PENDING 个案。
    const rejectedCaseId = service.learningCaseOpen(caseCtx, {
      sourceEvent: { eventId: 'run-2', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-2' },
      hypothesisKey: 'PENDING_ANALYSIS',
    }).case.caseId;
    const withTopics = service.captureSafeAbstract(caseCtx, { ...input, idempotencyKey: randomUUID(), sourceCaseId: rejectedCaseId, topics: ['synthetic.facet'] });
    assert.equal(withTopics.status, 'NO_OUTPUT');
    assert.equal(withTopics.code, 'KNOWLEDGE_SAFETY_REJECTED');
    // 目录审定过的对（faceted 条目）现在可以带 topics 捕获——学习候选自此可寻址（AF-2 修复）。
    const facetedCaseId = service.learningCaseOpen(caseCtx, {
      sourceEvent: { eventId: 'run-3', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-3' },
      hypothesisKey: 'PENDING_ANALYSIS',
    }).case.caseId;
    const faceted = service.captureSafeAbstract(caseCtx, {
      schemaVersion: 1,
      idempotencyKey: randomUUID(),
      sourceCaseId: facetedCaseId,
      abstraction: structuredClone(SAFE_ABSTRACTIONS.faceted),
      topics: [...SAFE_TOPICS.faceted],
    });
    assert.equal(faceted.status, 'DELIVERED');
    assert.deepEqual(service.get(ctx, faceted.knowledgeId).topics, [...SAFE_TOPICS.faceted]);
    // 已交付两次 + 被拒一次，共两条记录。
    assert.equal(rows(service), 2);
  } finally {
    close();
  }
});
