// KT-1 场景判定卡元数据（cardMeta）专项：封闭键解析、显式 null 合同、冲突目标存活性。
// 只读源码与合成夹具；不涉及任何项目正文、OID 或受试者级数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KnowledgeService, parseCardMeta, parseSafeSeed, parseSafeCapture,
  CARD_PAGES, KNOWLEDGE_CARD_META_INVALID,
} from '../src/index.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const open = (name) => {
  const root = mkdtempSync(join(tmpdir(), `pk-card-meta-${name}-`));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  return { root, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};
const ctx = { pluginId: 'p' };

/** 合成卡元数据：字段与枚举全部为平台合同的示例值，不含项目内容。 */
const cardMeta = (over = {}) => ({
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
  ...over,
});
const cardSeed = (knowledgeId, meta, name = 'generic') => ({ ...safeSeed(knowledgeId, name), cardMeta: meta });

test('cardMeta is closed-key: unknown keys, missing keys and off-enum values are rejected', () => {
  assert.equal(parseCardMeta(null), null, 'null = 显式声明不是卡');
  const parsed = parseCardMeta(cardMeta());
  assert.equal(parsed.scenarioFamily, 'visit-applicability');
  assert.equal(parsed.triage[0].page, 'EC');
  assert.ok(CARD_PAGES.includes(parsed.triage[0].page));

  // 2026-12-27：场景族是开放词表——内置族之外、形状合法的族名同样被接受（不再按内置清单拒绝）。
  assert.equal(parseCardMeta(cardMeta({ scenarioFamily: 'self-invented-family' })).scenarioFamily, 'self-invented-family');
  const rejects = [
    cardMeta({ extra: 'x' }),
    cardMeta({ scenarioFamily: 'MadeUp' }),
    cardMeta({ scenarioFamily: 'has space' }),
    cardMeta({ scenarioFamily: '' }),
    cardMeta({ scenarioFamily: 'x'.repeat(65) }),
    cardMeta({ scenarioFamily: 42 }),
    cardMeta({ appliesTo: { pageSet: ['EC'], edcFamilies: ['any'], extra: 'x' } }),
    cardMeta({ appliesTo: { pageSet: [], edcFamilies: ['any'] } }),
    cardMeta({ appliesTo: { pageSet: ['Other'], edcFamilies: ['any'] } }),
    cardMeta({ evidenceSlots: [] }),
    cardMeta({ evidenceSlots: [{ slot: 'visit_list', sourcePriority: ['x'] }] }),
    cardMeta({ evidenceSlots: [{ slot: 'visit_list', sourcePriority: ['x'], requiredWhen: 'always', onMissing: 'guess' }] }),
    cardMeta({ evidenceSlots: [cardMeta().evidenceSlots[0], cardMeta().evidenceSlots[0]] }),
    cardMeta({ triage: [] }),
    cardMeta({ triage: [{ page: 'EC', rule: 'r', unknown: 1 }] }),
    cardMeta({ triage: [{ page: 'EC', rule: 'has space' }] }),
    cardMeta({ conflictsWith: [{ knowledgeId: 'not a valid id', relation: 'conflicts' }] }),
    cardMeta({ conflictsWith: [{ knowledgeId: 'p.target', relation: 'replaces' }] }),
    cardMeta({ conflictsWith: [{ knowledgeId: 'p.target', relation: 'conflicts', extra: 1 }] }),
  ];
  for (const value of rejects) {
    assert.throws(() => parseCardMeta(value), new RegExp(KNOWLEDGE_CARD_META_INVALID), JSON.stringify(value));
  }
});

test('seeds must declare cardMeta explicitly (null for non-cards); no silent exemption', () => {
  const nonCard = safeSeed('p.non-card');
  assert.equal(parseSafeSeed(nonCard).cardMeta, null, '显式 null 合法');
  const missing = { knowledgeId: nonCard.knowledgeId, topics: nonCard.topics, abstraction: nonCard.abstraction };
  assert.equal(parseSafeSeed(missing), undefined, '缺 cardMeta 键的种子不被接受');
  const invented = parseSafeSeed({ ...missing, cardMeta: cardMeta({ scenarioFamily: 'made-up' }) });
  assert.equal(invented.cardMeta.scenarioFamily, 'made-up', '内置族之外的场景族可登记');
  assert.throws(() => parseSafeSeed({ ...missing, cardMeta: cardMeta({ scenarioFamily: 'Not-A-Token' }) }),
    new RegExp(KNOWLEDGE_CARD_META_INVALID));
  // capture 输入（模型侧）：cardMeta 可选，出现即封闭校验，显式 null 与缺省等价。
  const input = { schemaVersion: 1, idempotencyKey: '00000000-0000-4000-8000-000000000000', abstraction: nonCard.abstraction };
  assert.equal(parseSafeCapture(input).cardMeta, undefined);
  assert.equal(parseSafeCapture({ ...input, cardMeta: null }).cardMeta, undefined);
  assert.equal(parseSafeCapture({ ...input, cardMeta: cardMeta() }).cardMeta.scenarioFamily, 'visit-applicability');
  assert.throws(() => parseSafeCapture({ ...input, cardMeta: { scenarioFamily: 'made-up' } }),
    new RegExp(KNOWLEDGE_CARD_META_INVALID));
});

test('card records persist cardMeta; non-card records stay unannotated (isCard:false by absence)', () => {
  const { service, close } = open('persist');
  try {
    const nonCard = service.capture(ctx, safeSeed('p.plain'));
    assert.equal(nonCard.cardMeta, undefined, '非卡条目不写入 cardMeta（检索体 isCard:false）');
    const card = service.capture(ctx, cardSeed('p.card', cardMeta()));
    assert.equal(card.cardMeta.scenarioFamily, 'visit-applicability');
    assert.deepEqual(card.cardMeta.evidenceSlots[0].sourcePriority, ['visit_activation_config', 'als_form_visit_matrix']);
    // 读回同样保留：卡元数据随记录修订持久化，不是只在返回体上标注。
    assert.equal(service.get(ctx, 'p.card').cardMeta.triage[0].page, 'EC');
    assert.equal(service.search(ctx, { states: ['CANDIDATE'], limit: 100 }).items
      .filter((item) => Boolean(item.cardMeta)).map((item) => item.knowledgeId).sort().join(','), 'p.card');
  } finally {
    close();
  }
});

test('conflictsWith targets must exist and be reachable from the card scope', () => {
  const { service, close } = open('conflicts');
  try {
    // 悬空目标：库里没有该条目 → 整批拒绝，不落库。
    assert.throws(
      () => service.importSeeds('p', '1', [cardSeed('p.dangling', cardMeta({ conflictsWith: [{ knowledgeId: 'p.ghost', relation: 'conflicts' }] }))]),
      /KNOWLEDGE_CARD_CONFLICT_TARGET_INVALID/,
    );
    // 自引用同样拒绝。
    assert.throws(
      () => service.importSeeds('p', '1', [cardSeed('p.self', cardMeta({ conflictsWith: [{ knowledgeId: 'p.self', relation: 'refines' }] }))]),
      /KNOWLEDGE_CARD_CONFLICT_TARGET_INVALID/,
    );
    // 同插件内已存在的目标可引用（refines 语义），批量导入按序成立。
    const imported = service.importSeeds('p', '1', [
      safeSeed('p.base'),
      cardSeed('p.refining', cardMeta({ conflictsWith: [{ knowledgeId: 'p.base', relation: 'refines' }] })),
    ]);
    assert.equal(imported.imported, 2);
    assert.equal(service.get(ctx, 'p.refining').cardMeta.conflictsWith[0].knowledgeId, 'p.base');
    // 其他插件的 plugin-scope 条目不因卡声明而变得可达（卡声明不是越权读取通道）。
    service.importSeeds('q', '1', [safeSeed('q.other')]);
    assert.throws(
      () => service.importSeeds('p', '2', [cardSeed('p.cross', cardMeta({ conflictsWith: [{ knowledgeId: 'q.other', relation: 'variant-of' }] }))]),
      /KNOWLEDGE_CARD_CONFLICT_TARGET_INVALID/,
    );
  } finally {
    close();
  }
});
