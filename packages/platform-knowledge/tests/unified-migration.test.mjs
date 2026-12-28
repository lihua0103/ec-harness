// 统一知识库 P1 旧库迁移验收（AC-18 / §4.2-E / D-02）：
// 旧 knowledge_revisions 最新 ACTIVE 修订一次性幂等迁入统一库（LEGACY_MIGRATION），
// 不建立反向镜像；重复运行幂等；对账报告逐项可核对。全部为合成数据，经隔离 PostgreSQL 运行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, migrateLegacyKnowledge } from '../lib/index.js';

const tenant = { orgId: 'org-uk-mig', region: 'cn' };
const openService = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'uk-mig-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  t.after(() => { try { service.close(); } catch { /* closed */ } rmSync(root, { recursive: true, force: true }); });
  return service;
};

const legacyBody = (overrides = {}) => ({
  knowledgeId: 'legacy.item.a',
  scope: 'org',
  kind: 'scenario_method',
  title: '必填字段确认值为空时触发质疑并交人工复核',
  problemSignal: '必填字段漏检导致数据质量下降',
  cause: '未按字段可空性生成触发条件',
  method: '按字段定义动态生成质疑逻辑并在交付前核对覆盖',
  scenarios: ['dvp.produce'],
  edc: ['rave'],
  topics: ['firewhen'],
  preconditions: ['字段可空性由方案参数配置时'],
  notApplicable: ['派生字段计算校验'],
  counterexamples: ['不适用于派生字段的计算校验'],
  pluginId: 'dm-dvp',
  ...overrides,
});

const insertLegacy = (service, { id, revision = 1, state = 'ACTIVE', body, orgId = tenant.orgId, region = tenant.region, scope = 'org', projectId = null }) => {
  const conn = service.store.getConnection();
  conn.execute(
    `INSERT INTO knowledge_revisions(id,revision,digest,state,scope,plugin_id,project_id,body,created_at,org_id,region)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    [id, revision, 'a'.repeat(64), state, scope, 'dm-dvp', projectId, JSON.stringify(body), '2026-12-20T00:00:00.000Z', orgId, region],
  );
};

test('AC-18 旧库迁移：只迁最新 ACTIVE；不镜像；幂等重跑；逐项对账', (t) => {
  const service = openService(t);
  const runtime = service.unifiedRuntime({ tenant });

  // 合法：旧修订 1 已 SUPERSEDED，最新 ACTIVE 修订 2 应迁移。
  insertLegacy(service, { id: 'legacy.item.a', revision: 1, state: 'SUPERSEDED', body: legacyBody({ knowledgeId: 'legacy.item.a' }) });
  insertLegacy(service, { id: 'legacy.item.a', revision: 2, body: legacyBody({ knowledgeId: 'legacy.item.a', title: '必填字段确认值为空时触发质疑并交人工复核（修订二）' }) });
  // 另一合法条目（edc_method → EDC_ADAPTATION）。
  insertLegacy(service, { id: 'legacy.item.b', body: legacyBody({ knowledgeId: 'legacy.item.b', kind: 'edc_method', title: 'Rave 建库约定核对后再生成检查单', topics: ['standards'] }) });
  // 主题不可解析 → 跳过，不臆造映射。
  insertLegacy(service, { id: 'legacy.item.topic', body: legacyBody({ knowledgeId: 'legacy.item.topic', topics: ['unknown-topic-xyz'] }) });
  // 五要素不全（缺反例）→ 跳过。
  insertLegacy(service, { id: 'legacy.item.incomplete', body: legacyBody({ knowledgeId: 'legacy.item.incomplete', counterexamples: [] }) });
  // 含项目标识 → 卫生闸拒绝并留痕。
  insertLegacy(service, { id: 'legacy.item.dirty', body: legacyBody({ knowledgeId: 'legacy.item.dirty', method: '按项目编号：ABC-1234 生成质疑逻辑' }) });
  // 非 ACTIVE → 不迁。
  insertLegacy(service, { id: 'legacy.item.revoked', state: 'REVOKED', body: legacyBody({ knowledgeId: 'legacy.item.revoked' }) });

  const report = migrateLegacyKnowledge({ conn: service.store.getConnection(), runtime, tenant });
  assert.equal(report.scanned, 5, '只扫描最新 ACTIVE 修订（非 ACTIVE 不计入）');
  assert.deepEqual(report.migrated.map((item) => [item.knowledgeId, item.legacyRevision, item.unifiedRevision]).sort(), [
    ['legacy.item.a', 2, 1],
    ['legacy.item.b', 1, 1],
  ]);
  assert.deepEqual(report.skipped.map((item) => [item.knowledgeId, item.reason]).sort(), [
    ['legacy.item.incomplete', 'INCOMPLETE_FIVE_ELEMENTS'],
    ['legacy.item.topic', 'TOPIC_UNRESOLVED'],
  ]);
  assert.equal(report.rejected.length, 1);
  assert.equal(report.rejected[0].knowledgeId, 'legacy.item.dirty');
  assert.ok(report.rejected[0].categories.length > 0);
  assert.equal(report.failed.length, 0);
  assert.equal(report.reconciled, false, '有跳过/拒绝项时不得报对账通过');
  assert.equal(report.unifiedActive, 2);

  const migrated = runtime.inspectEntry('legacy.item.a');
  assert.equal(migrated.knowledgeId, 'legacy.item.a');
  assert.equal(migrated.revision, 1);
  assert.equal(migrated.trigger, 'LEGACY_MIGRATION');
  assert.equal(migrated.source.type, 'LEGACY_MIGRATION');
  assert.equal(migrated.source.pointer, 'legacy:knowledge_revisions:legacy.item.a@2');
  assert.equal(migrated.knowledgeType, 'METHOD');
  assert.deepEqual(migrated.topics, ['check-trigger-conditions']);
  assert.deepEqual(migrated.applicability.scenarioFamilies, ['dvp.produce']);
  assert.deepEqual(migrated.applicability.edcFamilies, ['rave']);
  assert.equal(runtime.inspectEntry('legacy.item.b').knowledgeType, 'EDC_ADAPTATION');

  // D-02：LEGACY_MIGRATION 不建立反向镜像（旧库不出现统一迁移写入的新行）。
  const mirrorRows = service.store.getConnection().query(
    'SELECT id FROM knowledge_revisions WHERE id=?', ['legacy.item.a'],
  );
  assert.equal(mirrorRows.length, 2, '迁移不得向旧表写入反向镜像行');

  // 幂等：重复运行不重复写入，已存在条目记为 ALREADY_PRESENT。
  const rerun = migrateLegacyKnowledge({ conn: service.store.getConnection(), runtime, tenant });
  assert.equal(rerun.migrated.length, 0);
  assert.equal(rerun.skipped.filter((item) => item.reason === 'ALREADY_PRESENT').length, 2);
  assert.equal(rerun.unifiedActive, 2);

  // 迁移条目在统一检索可召回（shared 作用域，不依赖项目授权）。
  const point = {
    id: 'dvp.produce.check-logic-design', scenario: 'dvp.produce', stage: '检查逻辑设计',
    retrievalRequirement: 'REQUIRED', topics: ['check-trigger-conditions'], failurePolicy: 'DRAFT_FOR_HUMAN',
  };
  runtime.bindTask({ runId: 'run-mig', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  runtime.startDecisionPoint({ runId: 'run-mig', pluginId: 'dm-dvp', scenario: 'dvp.produce', decisionPointId: point.id, declaration: point });
  const got = runtime.retrieve({ runId: 'run-mig', decisionPointId: point.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  assert.ok(got.usage.hits.some((hit) => hit.knowledgeId === 'legacy.item.a'));
});

test('AC-18 全量合法旧库迁移后对账通过（reconciled=true）', (t) => {
  const service = openService(t);
  const runtime = service.unifiedRuntime({ tenant });
  insertLegacy(service, { id: 'legacy.ok.one', body: legacyBody({ knowledgeId: 'legacy.ok.one' }) });
  insertLegacy(service, { id: 'legacy.ok.two', body: legacyBody({ knowledgeId: 'legacy.ok.two', topics: ['cases'] }) });
  const report = migrateLegacyKnowledge({ conn: service.store.getConnection(), runtime, tenant });
  assert.equal(report.scanned, 2);
  assert.equal(report.migrated.length, 2);
  assert.equal(report.skipped.length, 0);
  assert.equal(report.rejected.length, 0);
  assert.equal(report.failed.length, 0);
  assert.equal(report.reconciled, true);
  assert.equal(report.unifiedActive, 2);
  assert.equal(report.quarantined, 0);
  assert.equal(report.classificationComplete, true);
  assert.equal(report.switchReady, true, '全量合法迁移且无隔离项时切换就绪');
});

test('M2 迁移范围守卫：旧库 project/plugin/未知作用域不自动共享，隔离待核实并阻断切换就绪', (t) => {
  const service = openService(t);
  const runtime = service.unifiedRuntime({ tenant });
  insertLegacy(service, { id: 'legacy.scope.shared', body: legacyBody({ knowledgeId: 'legacy.scope.shared' }) });
  insertLegacy(service, { id: 'legacy.scope.project', scope: 'project', projectId: 'proj-a', body: legacyBody({ knowledgeId: 'legacy.scope.project' }) });
  insertLegacy(service, { id: 'legacy.scope.plugin', scope: 'plugin', body: legacyBody({ knowledgeId: 'legacy.scope.plugin' }) });
  insertLegacy(service, { id: 'legacy.scope.unknown', scope: 'weird', body: legacyBody({ knowledgeId: 'legacy.scope.unknown' }) });
  // 撤回与候选不得复活/自动升级。
  insertLegacy(service, { id: 'legacy.scope.revoked', state: 'REVOKED', body: legacyBody({ knowledgeId: 'legacy.scope.revoked' }) });
  insertLegacy(service, { id: 'legacy.scope.candidate', state: 'CANDIDATE', body: legacyBody({ knowledgeId: 'legacy.scope.candidate' }) });

  const report = migrateLegacyKnowledge({ conn: service.store.getConnection(), runtime, tenant });
  assert.equal(report.scanned, 4, '只扫描最新 ACTIVE 修订');
  assert.deepEqual(report.migrated.map((item) => item.knowledgeId), ['legacy.scope.shared']);
  assert.deepEqual(report.skipped.map((item) => [item.knowledgeId, item.reason]).sort(), [
    ['legacy.scope.plugin', 'SCOPE_PLUGIN_REQUIRES_REVIEW'],
    ['legacy.scope.project', 'SCOPE_PROJECT_REQUIRES_REVIEW'],
    ['legacy.scope.unknown', 'SCOPE_UNKNOWN'],
  ]);
  assert.equal(report.quarantined, 3);
  assert.equal(report.classificationComplete, true, '每个旧修订归入迁移/隔离/拒绝/失败之一，无未解释差异');
  assert.equal(report.switchReady, false, '存在未决隔离项时阻断切换就绪');
  assert.equal(runtime.inspectEntry('legacy.scope.project'), undefined, '项目范围旧条目不自动迁为共享');
  assert.equal(runtime.inspectEntry('legacy.scope.plugin'), undefined, '插件范围旧条目不自动迁为共享');
  assert.equal(runtime.inspectEntry('legacy.scope.revoked'), undefined, '撤回条目不得复活');
  assert.equal(runtime.inspectEntry('legacy.scope.candidate'), undefined, '候选条目不得自动升级');
  assert.equal(report.unifiedActive, 1);
});

test('M2 迁移归并：内容相同的旧修订归并且保留来源，来源数等于三类之和，重跑新增为零', (t) => {
  const service = openService(t);
  const runtime = service.unifiedRuntime({ tenant });
  insertLegacy(service, { id: 'legacy.merge.a', body: legacyBody({ knowledgeId: 'legacy.merge.a' }) });
  insertLegacy(service, { id: 'legacy.merge.b', body: legacyBody({ knowledgeId: 'legacy.merge.b' }) });
  const report = migrateLegacyKnowledge({ conn: service.store.getConnection(), runtime, tenant });
  assert.equal(report.scanned, 2);
  assert.equal(report.mapped, 1);
  assert.equal(report.mergedCount, 1);
  assert.equal(report.quarantined, 0);
  assert.equal(report.unexplained, 0);
  assert.equal(report.mapped + report.mergedCount + report.quarantined, report.sourceCount, '来源数等于已映射 + 已归并 + 隔离待核实');
  assert.equal(report.classificationComplete, true);
  assert.equal(report.switchReady, true);
  assert.equal(report.merged[0].intoKnowledgeId, report.migrated[0].knowledgeId);
  assert.equal(report.merged[0].sourcePointer, 'legacy:knowledge_revisions:legacy.merge.b@1');
  const target = runtime.inspectEntry(report.migrated[0].knowledgeId);
  assert.ok(target.source.mergedSources.includes('legacy:knowledge_revisions:legacy.merge.b@1'), '归并须保留来源指针');
  assert.equal(runtime.activeEntryCount(), 1, '归并不新建重复条目');

  // 重跑：新增为零，归并不重复，来源分类仍闭合。
  const rerun = migrateLegacyKnowledge({ conn: service.store.getConnection(), runtime, tenant });
  assert.equal(rerun.mapped, 0);
  assert.equal(rerun.mergedCount, 0);
  assert.equal(rerun.alreadyPresent, 2);
  assert.equal(rerun.classificationComplete, true);
  assert.equal(rerun.switchReady, true);
  assert.equal(runtime.activeEntryCount(), 1);
  assert.deepEqual(runtime.inspectEntry(report.migrated[0].knowledgeId).source.mergedSources, ['legacy:knowledge_revisions:legacy.merge.b@1']);
});
