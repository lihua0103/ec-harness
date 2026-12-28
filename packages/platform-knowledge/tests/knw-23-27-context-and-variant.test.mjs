// KNW-23（上下文装配：过滤顺序 + 预算截断 + 冲突/缺槽披露）与
// KNW-27（appliesTo 边界比较：同边界→新修订、边界不同→变体/新 ID、未解冲突→阻断）。
// 全部为合成数据：卡片、方法、EDC 族均为编造，不指向任何真实项目或规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KnowledgeService,
  KnowledgeStore,
  digest,
  assembleContext,
  KNOWLEDGE_CONTEXT_BUDGET_INVALID,
} from '../src/index.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const ctx = { pluginId: 'p' };

/** 合成卡元数据：字段与枚举均为平台合同示例值。 */
const cardMeta = (over = {}) => ({
  scenarioFamily: 'visit-applicability',
  appliesTo: { pageSet: ['EC'], edcFamilies: ['any'] },
  evidenceSlots: [{ slot: 'visit_list_per_form', sourcePriority: ['visit_activation_config'], requiredWhen: 'always' }],
  triage: [{ page: 'EC', rule: 'one_row_per_visit' }],
  conflictsWith: [],
  ...over,
});
const cardSeed = (id, meta = cardMeta(), name = 'generic') => ({ ...safeSeed(id, name), cardMeta: meta });

/** 普通草稿（带旧式 edc 标签）：用于验证适用性过滤；不经 SafeSeed 封闭形状。 */
const draftOf = (id, over = {}) => ({
  knowledgeId: id,
  scope: 'plugin',
  pluginId: 'p',
  kind: 'technical_method',
  title: '合成方法',
  problemSignal: '合成信号',
  cause: '合成原因',
  method: '合成方法正文',
  scenarios: [],
  edc: [],
  topics: [],
  preconditions: [],
  notApplicable: [],
  counterexamples: [],
  sources: [],
  ...over,
});

const withService = (action) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw2327-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  try {
    return action(service);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
};

const writerOf = (service, action) => {
  const writer = new KnowledgeStore(service.storePath);
  try {
    return action(writer);
  } finally {
    writer.close();
  }
};

const activate = (service, record) =>
  writerOf(service, (writer) => {
    writer.setState(record.knowledgeId, record.revision, 'ACTIVE', '测试激活');
    return record;
  });

const snapshotOf = (context, records) => {
  const body = { context, records };
  return { ...body, snapshotDigest: digest(body) };
};
const refOf = (record) => ({ knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest });

test('KNW-23: 过滤顺序为可见性 → 撤回/冲突 → 适用性，排除项逐条给原因', () =>
  withService((service) => {
    // 1) 不可见（跨插件作用域；同 '' 命名空间可取得真实行）：即使随后被撤回，原因仍是 NOT_VISIBLE（可见性先行）。
    const hidden = service.capture({ pluginId: 'other' }, cardSeed('p.hidden'));
    writerOf(service, (writer) => writer.setState('p.hidden', hidden.revision, 'REVOKED', '测试撤回'));
    // 2) 可见但已撤回：撤回先于适用性/状态过滤。
    const revoked = activate(service, service.capture(ctx, cardSeed('p.revoked')));
    writerOf(service, (writer) => writer.setState('p.revoked', revoked.revision, 'REVOKED', '测试撤回'));
    // 3) 可见且 ACTIVE，但 EDC 不适用：进 excludedReasons 而不是静默丢弃。
    const wrongEdc = activate(service, writerOf(service, (writer) => writer.insert(draftOf('p.edc', { edc: ['zelta'] }), 0)));
    // 4) 可见且适用：正常返回。
    const kept = activate(service, writerOf(service, (writer) => writer.insert(draftOf('p.kept', { edc: ['rave'] }), 0)));

    const snapshot = snapshotOf(ctx, [hidden, revoked, wrongEdc, kept].map(refOf));
    const page = service.searchPinned({ ...ctx, edc: 'rave' }, snapshot, { limit: 100 });

    const reasons = new Map(page.evidence.excluded.map((entry) => [entry.knowledgeId, entry.reason]));
    assert.equal(reasons.get('p.hidden'), 'NOT_VISIBLE', '不可见先于撤回判定');
    assert.equal(reasons.get('p.revoked'), 'REVOKED', '撤回条目保留排除事实');
    assert.deepEqual(page.excludedReasons, [{ knowledgeId: 'p.edc', revision: 1, reason: 'EDC_NOT_APPLICABLE' }]);
    assert.deepEqual(page.items.map((item) => item.knowledgeId), ['p.kept'], '只有适用条目进入上下文');
  }));

test('KNW-23: 预算不足时按序截断并如实报告，冲突与缺槽随上下文披露', () =>
  withService((service) => {
    // 先建冲突目标，再建引用方（写入时核对目标可达）。
    const target = activate(service, service.capture(ctx, cardSeed('p.b')));
    const source = activate(service, service.capture(ctx, cardSeed('p.a', cardMeta({
      conflictsWith: [{ knowledgeId: 'p.b', relation: 'refines' }],
    }))));
    const snapshot = snapshotOf(ctx, [source, target].map(refOf));

    const page = service.searchPinned(ctx, snapshot, { limit: 100, budget: { maxItems: 1 } });
    assert.equal(page.items.length, 2, '预算不改变命中集合，只决定装入');
    assert.deepEqual(page.contextAssembly.loaded.map((entry) => entry.knowledgeId), ['p.a']);
    assert.deepEqual(page.contextAssembly.dropped, [{ knowledgeId: 'p.b', revision: 1, reason: 'BUDGET_EXCEEDED' }]);
    assert.equal(page.contextAssembly.budget.truncated, true);
    assert.equal(page.contextAssembly.budget.usedItems, 1);
    assert.equal(page.contextAssembly.missingSlots.length, 2, '缺槽（无工件清单）如实披露');
    assert.equal(page.contextAssembly.conflicts.length, 1);
    assert.equal(page.contextAssembly.conflicts[0].status, 'PRESENT_IN_SNAPSHOT');

    const byChars = service.searchPinned(ctx, snapshot, { limit: 100, budget: { maxChars: 10, measure: () => 10 } });
    assert.equal(byChars.contextAssembly.loaded.length, 1, '字符预算只装入一条');
    assert.equal(byChars.contextAssembly.dropped.length, 1);
    assert.equal(byChars.contextAssembly.budget.usedChars, 10);
    assert.throws(
      () => assembleContext({ items: [], ranking: 'topics-only', missingSlots: [], conflicts: [] }, { maxItems: -1 }),
      new RegExp(KNOWLEDGE_CONTEXT_BUDGET_INVALID),
    );
  }));

test('KNW-27: 同一方法同范围更新建新修订；适用边界不同必须另建变体/新 ID', () =>
  withService((service) => {
    const meta = cardMeta();
    const first = service.capture(ctx, cardSeed('p.method', meta));
    assert.equal(first.revision, 1);

    // 同边界更新 → 新修订（方法正文可更新，适用面不变）。
    const second = service.capture(ctx, { ...safeSeed('p.method', 'revised'), cardMeta: meta }, first.revision);
    assert.equal(second.knowledgeId, 'p.method');
    assert.equal(second.revision, 2);

    // 边界不同（页集 EC → MR）→ 同 ID 覆盖被拒，必须另建变体/新 ID。
    assert.throws(
      () => service.capture(ctx, cardSeed('p.method', cardMeta({ appliesTo: { pageSet: ['MR'], edcFamilies: ['any'] } }), 'revised'), 2),
      /KNOWLEDGE_VARIANT_REQUIRES_NEW_ID/,
    );
    const variant = service.capture(ctx, cardSeed('p.method.variant', cardMeta({
      appliesTo: { pageSet: ['MR'], edcFamilies: ['any'] },
      conflictsWith: [{ knowledgeId: 'p.method', relation: 'variant-of' }],
    })));
    assert.equal(variant.knowledgeId, 'p.method.variant');
    assert.equal(variant.revision, 1);
    assert.equal(variant.cardMeta.conflictsWith[0].relation, 'variant-of', '变体保留与原方法的来源/冲突关系');
    assert.equal(service.get(ctx, 'p.method').revision, 2, '原 ID 修订不被变体改写');
  }));

test('KNW-27: 未解冲突阻断所涉判断——冲突方不进上下文，披露状态标明不可见', () =>
  withService((service) => {
    const target = activate(service, service.capture(ctx, cardSeed('p.conflict-b')));
    const source = activate(service, service.capture(ctx, cardSeed('p.conflict-a', cardMeta({
      conflictsWith: [{ knowledgeId: 'p.conflict-b', relation: 'conflicts' }],
    }))));
    writerOf(service, (writer) => writer.setState('p.conflict-b', target.revision, 'CONFLICT', '未解冲突'));

    const snapshot = snapshotOf(ctx, [source, target].map(refOf));
    const page = service.searchPinned(ctx, snapshot, { limit: 100 });
    assert.deepEqual(page.items.map((item) => item.knowledgeId), ['p.conflict-a'], '未解冲突方被阻断');
    assert.equal(page.evidence.excluded[0].reason, 'CONFLICT');
    assert.equal(page.conflicts[0].status, 'TARGET_NOT_VISIBLE');
    assert.equal(page.conflicts[0].exclusionReason, 'CONFLICT');
  }));
