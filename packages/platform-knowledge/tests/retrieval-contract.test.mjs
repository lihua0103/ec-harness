// KT-2 场景检索合同：输入工件清单封闭校验、五级过滤链排序、缺证/冲突披露、零命中结构化。
// 全部为合成数据：卡片与方法均为编造，不指向任何真实项目或规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KnowledgeService,
  KnowledgeStore,
  buildRunInputManifest,
  parseRunInputManifest,
  digest,
  RUN_INPUT_MANIFEST_INVALID,
} from '../lib/index.js';
import { createApprovedAbstractionChecker } from '../lib/safety.js';

const ABSTRACTION = {
  applicability: ['Synthetic retrieval fixture only'],
  method: 'Apply the synthetic retrieval transformation',
  validationStrategy: 'synthetic retrieval claim',
  limitations: ['Not a clinical or production rule'],
  syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
  version: '1.0.0',
};

const checker = createApprovedAbstractionChecker(
  ['retrieval.card-visit', 'retrieval.card-window', 'retrieval.card-ghost', 'retrieval.plain'].map((knowledgeId) => ({
    abstraction: ABSTRACTION,
    topics: ['template'],
  })),
);

const ctx = { pluginId: 'p' };
const manualSnapshot = (context, records) => {
  const body = { context, records };
  return { ...body, snapshotDigest: digest(body) };
};

const card = (knowledgeId, scenarioFamily, over = {}) => ({
  knowledgeId,
  topics: ['template'],
  cardMeta: {
    scenarioFamily,
    appliesTo: { pageSet: ['EC'], edcFamilies: ['any'] },
    evidenceSlots: over.evidenceSlots ?? [
      { slot: 'visit_list_per_form', sourcePriority: ['visit_activation_config', 'als_form_visit_matrix'], requiredWhen: 'always' },
    ],
    triage: [{ page: 'EC', rule: 'one_row_per_visit' }],
    conflictsWith: over.conflictsWith ?? [],
  },
  abstraction: structuredClone(ABSTRACTION),
});

const plain = (knowledgeId) => ({ knowledgeId, topics: ['template'], cardMeta: null, abstraction: structuredClone(ABSTRACTION) });

const withService = (action) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-retrieval-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: checker });
  try {
    return action(service);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
};

/** 缺省绑定检索只取非候选状态：夹具记录经 store 置为 ACTIVE，避免排序断言被状态过滤带偏。 */
const activate = (service, record) => {
  const writer = new KnowledgeStore(service.storePath);
  try {
    writer.setState(record.knowledgeId, record.revision, 'ACTIVE', '测试激活');
  } finally {
    writer.close();
  }
  return record;
};

const pinnedOf = (service, seeds) => {
  const records = seeds.map((seed) => {
    const record = activate(service, service.capture(ctx, seed));
    return { knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest };
  });
  return manualSnapshot(ctx, records);
};

test('input manifest is closed: shape, token, dedupe and recomputed digest', () => {
  const built = buildRunInputManifest(['protocol_schedule_table', 'visit_activation_config', 'protocol_schedule_table']);
  assert.deepEqual([...built.artifacts], ['protocol_schedule_table', 'visit_activation_config'], '去重后按字典序规范化');
  assert.match(built.digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(parseRunInputManifest(built), { artifacts: built.artifacts, digest: built.digest });

  for (const bad of [[], 'x', ['Bad-Token'], ['ok', 1], Array.from({ length: 65 }, (_, i) => `t${i}`)]) {
    assert.throws(() => buildRunInputManifest(bad), new RegExp(RUN_INPUT_MANIFEST_INVALID));
  }
  assert.throws(
    () => parseRunInputManifest({ artifacts: ['a'], digest: 'f'.repeat(64) }),
    new RegExp(RUN_INPUT_MANIFEST_INVALID),
    '摘要必须可由工件集合复算',
  );
  assert.throws(
    () => parseRunInputManifest({ ...built, extra: true }),
    new RegExp(RUN_INPUT_MANIFEST_INVALID),
    '未知键整条拒绝',
  );
  assert.throws(() => parseRunInputManifest(null), new RegExp(RUN_INPUT_MANIFEST_INVALID));
});

test('slot satisfiability ranks cards first and discloses unfilled slots without dropping them', () =>
  withService((service) => {
    const snapshot = pinnedOf(service, [
      card('retrieval.card-window', 'date-window', {
        evidenceSlots: [{ slot: 'window_definition', sourcePriority: ['protocol_schedule_table'], requiredWhen: 'always' }],
      }),
      card('retrieval.card-visit', 'visit-applicability'),
      plain('retrieval.plain'),
    ]);
    const page = service.searchPinned(ctx, snapshot, { limit: 100 }, {
      inputManifest: buildRunInputManifest(['visit_activation_config']),
    });
    assert.equal(page.ranking, 'slots-scenario-topics');
    assert.equal(page.matched, 3);
    assert.equal(page.items[0].knowledgeId, 'retrieval.card-visit', '槽位可满足的卡排最前');
    assert.deepEqual(page.missingSlots.map((entry) => entry.slot), ['window_definition']);
    assert.equal(page.missingSlots[0].knowledgeId, 'retrieval.card-window');
    assert.equal(page.missingSlots[0].reason, 'ARTIFACT_TYPE_ABSENT');
    assert.equal(page.items.length, 3, '缺证只披露，不丢卡');
    assert.deepEqual(page.inputManifest?.artifacts, ['visit_activation_config']);
  }));

test('without a Run input manifest ranking degrades honestly and every slot is disclosed as unevaluable', () =>
  withService((service) => {
    const snapshot = pinnedOf(service, [card('retrieval.card-visit', 'visit-applicability'), plain('retrieval.plain')]);
    const page = service.searchPinned(ctx, snapshot, { limit: 100 });
    assert.equal(page.ranking, 'scenario-topics', '没有工件清单时不得谎称按槽位排序');
    assert.equal(page.inputManifest, null);
    assert.deepEqual(page.missingSlots.map((entry) => entry.reason), ['MANIFEST_ABSENT']);
  }));

test('declared scenario family is an exact-match signal, not project similarity', () =>
  withService((service) => {
    const snapshot = pinnedOf(service, [
      card('retrieval.card-visit', 'visit-applicability'),
      card('retrieval.card-window', 'date-window', {
        evidenceSlots: [{ slot: 'window_definition', sourcePriority: ['protocol_schedule_table'], requiredWhen: 'always' }],
      }),
    ]);
    const page = service.searchPinned({ ...ctx, scenario: 'date-window' }, snapshot, { limit: 100 });
    assert.equal(page.ranking, 'scenario-topics');
    assert.equal(page.items[0].knowledgeId, 'retrieval.card-window');
  }));

test('conflict declarations never drop a party: both cards return and the target status is disclosed', () =>
  withService((service) => {
    // 先建目标，再建引用方（写入时核对目标存在且可达：悬空引用被拒是 KT-1 合同）。
    activate(service, service.capture(ctx, card('retrieval.card-window', 'date-window', {
      evidenceSlots: [{ slot: 'window_definition', sourcePriority: ['protocol_schedule_table'], requiredWhen: 'always' }],
    })));
    const visit = activate(service, service.capture(ctx, card('retrieval.card-visit', 'visit-applicability', {
      conflictsWith: [{ knowledgeId: 'retrieval.card-window', relation: 'refines' }],
    })));
    const windowRef = service.get(ctx, 'retrieval.card-window');
    const onlyVisit = manualSnapshot(ctx, [
      { knowledgeId: visit.knowledgeId, revision: visit.revision, contentDigest: visit.contentDigest },
    ]);
    const solo = service.searchPinned(ctx, onlyVisit, { limit: 100 });
    assert.equal(solo.items.length, 1);
    assert.equal(solo.conflicts[0].status, 'TARGET_NOT_IN_SNAPSHOT');
    assert.equal(solo.conflicts[0].relation, 'refines');

    const both = manualSnapshot(ctx, [
      ...onlyVisit.records,
      { knowledgeId: windowRef.knowledgeId, revision: windowRef.revision, contentDigest: windowRef.contentDigest },
    ]);
    const page = service.searchPinned(ctx, both, { limit: 100 });
    assert.equal(page.items.length, 2, '冲突双方都返回');
    assert.equal(page.conflicts[0].status, 'PRESENT_IN_SNAPSHOT');
  }));

test('zero hits are structured and distinguishable, never a silent empty page', () =>
  withService((service) => {
    const empty = service.snapshot(ctx, 'run-empty');
    const emptyPage = service.searchPinned(ctx, empty);
    assert.equal(emptyPage.matched, 0);
    assert.equal(emptyPage.reason, 'SNAPSHOT_EMPTY');

    const missing = manualSnapshot(ctx, [{ knowledgeId: 'retrieval.absent', revision: 1, contentDigest: 'a'.repeat(64) }]);
    const excludedPage = service.searchPinned(ctx, missing);
    assert.equal(excludedPage.matched, 0);
    assert.equal(excludedPage.reason, 'ALL_EXCLUDED');
    assert.equal(excludedPage.evidence.excluded[0].reason, 'UNAVAILABLE');

    const snapshot = pinnedOf(service, [card('retrieval.card-visit', 'visit-applicability')]);
    const filtered = service.searchPinned(ctx, snapshot, { topics: ['no-such-topic'] });
    assert.equal(filtered.matched, 0);
    assert.equal(filtered.reason, 'FILTERS_EXCLUDED_ALL');
  }));

test('searchPinnedForRun passes the server-resolved manifest and rejects a tampered one', () =>
  withService((service) => {
    const snapshot = pinnedOf(service, [
      card('retrieval.card-visit', 'visit-applicability'),
      card('retrieval.card-window', 'date-window', {
        evidenceSlots: [{ slot: 'window_definition', sourcePriority: ['protocol_schedule_table'], requiredWhen: 'always' }],
      }),
    ]);
    const manifest = buildRunInputManifest(['visit_activation_config']);
    service.setRunSnapshotResolver((runId) =>
      runId === 'run-manifest' ? { snapshot, context: ctx, inputManifest: manifest } : undefined,
    );
    const page = service.searchPinnedForRun(ctx, 'run-manifest', { limit: 100 });
    assert.equal(page.ranking, 'slots-scenario-topics');
    assert.equal(page.items[0].knowledgeId, 'retrieval.card-visit');
    assert.equal(page.missingSlots.length, 1);

    service.setRunSnapshotResolver(() => ({
      snapshot,
      context: ctx,
      inputManifest: { artifacts: ['visit_activation_config'], digest: 'b'.repeat(64) },
    }));
    assert.throws(() => service.searchPinnedForRun(ctx, 'run-tampered', {}), new RegExp(RUN_INPUT_MANIFEST_INVALID));
  }));

test('a CANDIDATE never enters the Run snapshot, so no channel can return it', () =>
  withService((service) => {
    service.capture(ctx, card('retrieval.card-visit', 'visit-applicability'));
    const snapshot = service.snapshot(ctx, 'run-candidate');
    assert.equal(snapshot.records.length, 0, 'CANDIDATE 不进入固定快照');
    service.setRunSnapshotResolver(() => ({ snapshot, context: ctx }));
    const page = service.searchPinnedForRun(ctx, 'run-candidate', {});
    assert.equal(page.matched, 0);
    assert.equal(page.items.length, 0);
  }));
