// KNW-26：其余变更类型接入同一影响索引机制——用例套件换版与翻译版本变更后，
// 受影响知识落 knowledge_impact_index（PENDING_VALIDATION），并复用既有
// REVALIDATION_REQUESTED 重评队列；旧回执不因新正文而复活（见 knw-26-impact-index.test.ts）。
// 全部为合成数据：插件、知识、租户均为编造，不指向任何真实项目或规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeService, KnowledgeStore } from '../src/index.ts';
import { registerSource } from '../src/sources/registry.ts';
import { registerProfileExtraction } from '../src/profile/register.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';
import { legacyDraft, withLegacyStore } from './fixtures/legacy-store.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw26-kinds-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  return { root, service };
};

/** 合成套件：同一 id、不同版本，覆盖同一批知识（三组用例齐全即可注册）。 */
const suiteOf = (version, knowledgeIds) => ({
  id: 'suite-change',
  version,
  knowledgeIds,
  cases: [
    { id: 'pos', group: 'positive', input: 1, expected: 1 },
    { id: 'neg', group: 'negative', input: 2, expected: 2 },
    { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
  ],
  execute: async (_record, testCase) => testCase.input,
});

test('KNW-26：用例套件换版落影响索引（PENDING_VALIDATION）并复用重评队列', async () => {
  const { root, service } = makeService();
  try {
    const writeContext = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
    const captured = service.capture(writeContext, safeSeed('knw26c.suite'));
    // 首次安装不是变更事件；dispose 后同 id 注册新版本才是换版。
    const dispose = service.registerValidator('demo', suiteOf('1', [captured.knowledgeId]));
    dispose();
    service.registerValidator('demo', suiteOf('2', [captured.knowledgeId]));

    const store = new KnowledgeStore(service.storePath);
    try {
      const rows = store.impactIndexList({ knowledgeId: captured.knowledgeId });
      assert.equal(rows.length, 1, '换版只记一条影响');
      assert.equal(rows[0].changeKind, 'SUITE_CHANGED');
      assert.equal(rows[0].revision, captured.revision);
      assert.equal(rows[0].status, 'PENDING_VALIDATION');
      assert.deepEqual(rows[0].scope, { audiences: [], regions: ['eu'], projects: [] });
      assert.deepEqual(rows[0].affectedReleaseIds, []);

      const requests = store.revalidationList(undefined, 'OPEN');
      assert.equal(requests.length, 1);
      assert.equal(requests[0].knowledgeId, captured.knowledgeId);
      assert.equal(requests[0].revision, captured.revision);
      assert.equal(requests[0].reasonCode, 'OUTDATED');
      assert.equal(requests[0].note, 'SUITE_CHANGED');
      const operations = store.recentEvents(captured.knowledgeId, 0, 50).map((event) => event.operation);
      assert.ok(operations.includes('REVALIDATION_REQUESTED'), '重评请求写入既有 REVALIDATION_REQUESTED 事件');
    } finally {
      store.close();
    }
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-26：翻译版本变更落影响索引（PENDING_VALIDATION）并复用重评队列', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw26-kinds-'));
  const path = join(root, 'knowledge.sqlite');
  try {
    withLegacyStore(path, (store) => {
      const i18n = (state) => ({
        primaryLocale: 'zh-CN',
        locales: ['zh-CN', 'en-US'],
        aliases: { 'en-US': ['translated marker'] },
        translation: { fromLocale: 'zh-CN', fromRevision: 1, state },
      });
      store.insert(legacyDraft({ knowledgeId: 'knw26c.tr', orgId: 'acme', region: 'eu', i18n: i18n('translated') }), 0);
      store.insert(legacyDraft({ knowledgeId: 'knw26c.tr', orgId: 'acme', region: 'eu', i18n: i18n('stale') }), 1);

      const rows = store.impactIndexList({ knowledgeId: 'knw26c.tr' });
      assert.equal(rows.length, 1, '翻译版本变化只记一条影响');
      assert.equal(rows[0].changeKind, 'TRANSLATION_CHANGED');
      assert.equal(rows[0].revision, 2, '影响挂在变更后的新修订');
      assert.equal(rows[0].status, 'PENDING_VALIDATION');
      assert.deepEqual(rows[0].scope, { audiences: [], regions: ['eu'], projects: [] });

      const requests = store.revalidationList(undefined, 'OPEN');
      assert.deepEqual(
        requests.map((row) => [row.knowledgeId, row.revision, row.reasonCode, row.note]),
        [['knw26c.tr', 2, 'OUTDATED', 'TRANSLATION_CHANGED']],
      );
      const operations = store.recentEvents('knw26c.tr', 0, 50).map((event) => event.operation);
      assert.ok(operations.includes('REVALIDATION_REQUESTED'), '重评请求写入既有 REVALIDATION_REQUESTED 事件');
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-26：权威/权利到期在评估路径首次触发影响索引且幂等', () => {
  const { root, service } = makeService();
  try {
    withLegacyStore(service.storePath, (store) => {
      const seeded = store.insert(legacyDraft({
        knowledgeId: 'knw26c.rights',
        orgId: 'acme',
        region: 'eu',
        authority: { category: 'regulation', authority: 'EMA', expiresAt: '2020-01-01' },
      }), 0);
      store.setState(seeded.knowledgeId, seeded.revision, 'ACTIVE', { seeded: true });
    });
    const context = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
    service.search(context);
    service.search(context);
    const store = new KnowledgeStore(service.storePath);
    try {
      const rows = store.impactIndexList({ knowledgeId: 'knw26c.rights' });
      assert.equal(rows.length, 1, '同一 knowledge+revision+kind 只记一次');
      assert.equal(rows[0].changeKind, 'RIGHTS_EXPIRED');
      assert.equal(rows[0].revision, 1);
      assert.equal(rows[0].status, 'PENDING_VALIDATION');
      assert.deepEqual(rows[0].scope, { audiences: [], regions: ['eu'], projects: [] });
      const requests = store.revalidationList(undefined, 'OPEN');
      assert.deepEqual(
        requests.map((row) => [row.knowledgeId, row.revision, row.reasonCode, row.note]),
        [['knw26c.rights', 1, 'OUTDATED', 'RIGHTS_EXPIRED']],
      );
    } finally {
      store.close();
    }
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/** 合成项目档案：十字段封闭键，全部为编造值。 */
const profileField = (value: string, confidence: 'high' | 'medium' | 'low' | 'unknown') => ({ value, confidence, evidence: [] });
const profileDocument = () => ({
  edcFamily: profileField('Rave', 'high'),
  edcVersion: profileField('v2.1', 'high'),
  studyType: profileField('interventional', 'high'),
  phase: profileField('III', 'high'),
  design: profileField('parallel', 'low'),
  visitStructureSummary: profileField('baseline, week 4', 'low'),
  therapeuticArea: profileField('oncology', 'unknown'),
  deliveryLanguage: profileField('zh-CN', 'high'),
  protocolVersion: profileField('v3.0', 'high'),
  alsVersion: profileField('v1.2', 'high'),
});

test('KNW-26：项目输入协议换版对已存在知识记 INPUT_PROTOCOL_CHANGED（首次登记不触发）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw26-kinds-'));
  const path = join(root, 'knowledge.sqlite');
  const store = new KnowledgeStore(path);
  const db = new DatabaseSync(path);
  try {
    const seeded = store.insert(legacyDraft({
      knowledgeId: 'knw26c.protocol',
      scope: 'project',
      projectId: 'P-1',
      orgId: 'acme',
      region: 'eu',
    }), 0);
    const base = {
      projectId: 'P-1',
      inputDigest: 'a'.repeat(64),
      protocolVersion: 'v3.0',
      alsVersion: 'v1.2',
      document: profileDocument(),
      actor: 'extractor-1',
    };
    registerProfileExtraction(db, base, store);
    assert.equal(store.impactIndexList({ knowledgeId: 'knw26c.protocol' }).length, 0, '首次登记不触发');
    registerProfileExtraction(db, { ...base, inputDigest: 'b'.repeat(64), protocolVersion: 'v4.0' }, store);
    const rows = store.impactIndexList({ knowledgeId: 'knw26c.protocol' });
    assert.equal(rows.length, 1, '换版只记一条影响');
    assert.equal(rows[0].changeKind, 'INPUT_PROTOCOL_CHANGED');
    assert.equal(rows[0].revision, seeded.revision);
    assert.equal(rows[0].status, 'PENDING_VALIDATION');
    const requests = store.revalidationList(undefined, 'OPEN');
    assert.deepEqual(
      requests.map((row) => [row.knowledgeId, row.revision, row.reasonCode, row.note]),
      [['knw26c.protocol', seeded.revision, 'OUTDATED', 'INPUT_PROTOCOL_CHANGED']],
    );
  } finally {
    db.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-26：recordRouteChangeImpact 落影响索引且 change_kind 正确', () => {
  const { root, service } = makeService();
  try {
    const writeContext = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
    const captured = service.capture(writeContext, safeSeed('knw26c.route'));
    const result = service.recordRouteChangeImpact('route-synth-1', { knowledgeIds: [captured.knowledgeId] });
    assert.deepEqual(result, { routeId: 'route-synth-1', recorded: 1 });
    const store = new KnowledgeStore(service.storePath);
    try {
      const rows = store.impactIndexList({ knowledgeId: captured.knowledgeId });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].changeKind, 'ROUTE_CHANGED');
      assert.equal(rows[0].revision, captured.revision);
      assert.equal(rows[0].status, 'PENDING_VALIDATION');
      assert.deepEqual(rows[0].scope, { audiences: [], regions: ['eu'], projects: [] });
      const requests = store.revalidationList(undefined, 'OPEN');
      assert.deepEqual(
        requests.map((row) => [row.knowledgeId, row.revision, row.reasonCode, row.note]),
        [[captured.knowledgeId, captured.revision, 'OUTDATED', 'ROUTE_CHANGED']],
      );
    } finally {
      store.close();
    }
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/** 合成文控来源：同一 sourceId 的修订链，全部为编造值。 */
const sourceOf = (revision: number) => ({
  sourceId: 'src-knw26c-doc',
  revision,
  category: 'protocol',
  authority: 'sponsor',
  locator: { document: 'synthetic-protocol', section: '3.1' },
  owner: 'doc-control',
  rights: { purpose: 'review', audience: 'internal', license: 'synthetic-license' },
  bodyClass: 'generic' as const,
  shared: true,
});

test('KNW-26：文控源换版对已链接知识记 SOURCE_CHANGED 并复用重评队列（首次登记不触发）', () => {
  const { root, service } = makeService();
  try {
    const writeContext = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
    const captured = service.capture(writeContext, safeSeed('knw26c.source'));
    service.linkKnowledgeToSource(captured.knowledgeId, captured.revision, 'src-knw26c-doc', 1);
    const db = new DatabaseSync(service.storePath);
    const store = new KnowledgeStore(service.storePath);
    try {
      assert.deepEqual(store.knowledgeLinkedToSource('src-knw26c-doc'), [
        { knowledgeId: captured.knowledgeId, revision: captured.revision },
      ]);
      assert.deepEqual(registerSource(db, sourceOf(1), 'doc-control', store), {
        sourceId: 'src-knw26c-doc',
        revision: 1,
        created: true,
      });
      assert.equal(store.impactIndexList({ knowledgeId: captured.knowledgeId }).length, 0, '首次登记不触发');
      assert.equal(registerSource(db, sourceOf(2), 'doc-control', store).created, true);
      const rows = store.impactIndexList({ knowledgeId: captured.knowledgeId });
      assert.equal(rows.length, 1, '换版只记一条影响');
      assert.equal(rows[0].changeKind, 'SOURCE_CHANGED');
      assert.equal(rows[0].revision, captured.revision);
      assert.equal(rows[0].status, 'PENDING_VALIDATION');
      assert.deepEqual(rows[0].scope, { audiences: [], regions: ['eu'], projects: [] });
      const requests = store.revalidationList(undefined, 'OPEN');
      assert.deepEqual(
        requests.map((row) => [row.knowledgeId, row.revision, row.reasonCode, row.note]),
        [[captured.knowledgeId, captured.revision, 'OUTDATED', 'SOURCE_CHANGED']],
      );
      const operations = store.recentEvents(captured.knowledgeId, 0, 50).map((event) => event.operation);
      assert.ok(operations.includes('REVALIDATION_REQUESTED'), '重评请求写入既有 REVALIDATION_REQUESTED 事件');
    } finally {
      db.close();
      store.close();
    }
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-26：未被链接的知识不受文控源换版影响', () => {
  const { root, service } = makeService();
  try {
    const writeContext = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
    const captured = service.capture(writeContext, safeSeed('knw26c.source-unlinked'));
    const db = new DatabaseSync(service.storePath);
    const store = new KnowledgeStore(service.storePath);
    try {
      registerSource(db, sourceOf(1), 'doc-control', store);
      registerSource(db, sourceOf(2), 'doc-control', store);
      assert.deepEqual(store.knowledgeLinkedToSource('src-knw26c-doc'), []);
      assert.equal(store.impactIndexList({ knowledgeId: captured.knowledgeId }).length, 0);
      assert.equal(store.revalidationList(undefined, 'OPEN').length, 0);
    } finally {
      db.close();
      store.close();
    }
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-26：重复换版幂等——同一 knowledge@revision 不追加影响与重评请求', () => {
  const { root, service } = makeService();
  try {
    const writeContext = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
    const captured = service.capture(writeContext, safeSeed('knw26c.source-idempotent'));
    service.linkKnowledgeToSource(captured.knowledgeId, captured.revision, 'src-knw26c-doc', 1);
    const db = new DatabaseSync(service.storePath);
    const store = new KnowledgeStore(service.storePath);
    try {
      registerSource(db, sourceOf(1), 'doc-control', store);
      registerSource(db, sourceOf(2), 'doc-control', store);
      registerSource(db, sourceOf(3), 'doc-control', store);
      assert.equal(store.impactIndexList({ knowledgeId: captured.knowledgeId }).length, 1);
      assert.equal(store.revalidationList(undefined, 'OPEN').length, 1);
      const operations = store.recentEvents(captured.knowledgeId, 0, 50).map((event) => event.operation);
      assert.equal(operations.filter((operation) => operation === 'REVALIDATION_REQUESTED').length, 1);
    } finally {
      db.close();
      store.close();
    }
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
