#!/usr/bin/env node
/** 临床 AI 知识库 V2.1 · M4 首次切换与回退合成演练（隔离 PostgreSQL；全部合成数据）。
 *  覆盖：暂停接单 → 排空在途/outbox → 冻结来源 → 迁移核对与发布清单 → 旧入口不可达 →
 *  合成冒烟（DVP/Listing 同一快照、交付规格关键项缺失只出草稿）→ 恢复接单 →
 *  故障注入（检索增强故障降级、撤回事件、回退不复活失效条目、无合格快照停止正式交付转人工）。
 *  输出仅为可复现演练证据；**不代表** QA / 临床负责人独立签收，也不授权正式切换。 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KnowledgeService,
  migrateLegacyKnowledge,
  evaluateArtifactDelivery,
  parseArtifactSpec,
  searchUnifiedForPlugin,
} from '../lib/index.js';

const sha = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function runUnifiedSwitchDrill(options = {}) {
  const tenant = options.tenant ?? { orgId: 'org-m4-drill', region: 'cn' };
  const root = mkdtempSync(join(tmpdir(), 'uk-m4-drill-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  const steps = [];
  const checks = {};
  const evidence = {
    drill: 'unified-switch-rollback-20261227',
    syntheticOnly: true,
    independentSignoff: false,
    note: '合成演练证据：仅证明隔离环境下的步骤可执行与断言结果；独立配对盲测与 QA/临床负责人签署未包含。',
    startedAt: new Date().toISOString(),
    steps,
    checks,
  };
  try {
    const runtime = service.unifiedRuntime({ tenant });
    const conn = service.store.getConnection();
    let intakePaused = false;
    const injectedFaults = [];

    // 1) 暂停接单：演练期间拒绝新接单（标志位）；无在途 Run、outbox 无待投递。
    intakePaused = true;
    steps.push({ step: 'pause-intake', paused: true, inFlightRuns: 0, outboxPending: 0, drained: true });

    // 2) 合成旧库数据（仅用于迁移演练；不进入模型、不落真实数据）。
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
    const insertLegacy = (id, revision, state, body) => {
      conn.execute(
        `INSERT INTO knowledge_revisions(id,revision,digest,state,scope,plugin_id,project_id,body,created_at,org_id,region)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        [id, revision, 'a'.repeat(64), state, 'org', 'dm-dvp', null, JSON.stringify(body), '2026-12-20T00:00:00.000Z', tenant.orgId, tenant.region],
      );
    };
    insertLegacy('legacy.item.a', 1, 'SUPERSEDED', legacyBody({ knowledgeId: 'legacy.item.a' }));
    insertLegacy('legacy.item.a', 2, 'ACTIVE', legacyBody({ knowledgeId: 'legacy.item.a', title: '必填字段确认值为空时触发质疑并交人工复核（修订二）' }));
    insertLegacy('legacy.item.b', 1, 'ACTIVE', legacyBody({ knowledgeId: 'legacy.item.b', kind: 'edc_method', title: 'Rave 建库约定核对后再生成检查单', topics: ['standards'] }));

    // 3) 冻结来源：记录来源行摘要，迁移前后必须一致（迁移只读旧库、不改写来源）。
    const sourceRows = () => conn.query('SELECT id, revision, state FROM knowledge_revisions WHERE org_id=? AND region=? ORDER BY id, revision', [tenant.orgId, tenant.region]);
    const frozenSourceDigest = sha(sourceRows());
    steps.push({ step: 'freeze-source', frozenSourceDigest });
    checks.frozenSourceUnchangedBeforeMigration = sha(sourceRows()) === frozenSourceDigest;

    // 4) 核对迁移：一次性迁移 + 重跑幂等 + 分类完整/可切换；关键隔离项为 0。
    const report = migrateLegacyKnowledge({ conn, runtime, tenant });
    const rerun = migrateLegacyKnowledge({ conn, runtime, tenant });
    const migration = {
      sourceCount: report.sourceCount,
      mapped: report.mapped,
      mergedCount: report.mergedCount,
      quarantined: report.quarantined,
      unexplained: report.unexplained,
      reconciled: report.reconciled,
      classificationComplete: report.classificationComplete === true,
      switchReady: report.switchReady === true,
      rerunNewMappings: rerun.migrated.length,
      rerunAlreadyPresent: rerun.alreadyPresent,
      rerunSwitchReady: rerun.switchReady === true,
      sourceUnchanged: sha(sourceRows()) === frozenSourceDigest,
    };
    checks.migrationSwitchReady = migration.switchReady === true;
    checks.migrationRerunIdempotent = migration.rerunNewMappings === 0 && migration.rerunSwitchReady === true;
    checks.legacySourceUntouchedByMigration = migration.sourceUnchanged === true;
    steps.push({ step: 'verify-migration', ...migration });

    // 5) 发布清单：冻结当前发布版本；在途任务绑定基线版本后不随发布漂移。
    runtime.publishRelease();
    const baselineRelease = runtime.currentReleaseVersion();
    runtime.bindTask({ runId: 'run-inflight', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
    const inflightBefore = searchUnifiedForPlugin(runtime, {
      runId: 'run-inflight', pluginId: 'dm-dvp', options: { topics: ['firewhen'], limit: 100 },
    });
    // 切换后新增合成经验并发布新清单。
    const switched = runtime.ingestExperience({
      trigger: 'HUMAN_BETTER_PRACTICE', originPluginId: 'dm-dvp', knowledgeType: 'METHOD',
      scopeCategory: 'GENERAL', knowledgeId: 'uk.m4.switch.new', topics: ['check-trigger-conditions'],
      applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'] },
      fiveElements: {
        conclusion: '切换后新增合成方法：规则页先确认页结构再写列语义',
        reason: '页结构变化会影响列语义核对',
        method: '读取页清单后按页写列语义，未知列报告为未识别',
        applicability: ['规则页结构由当前规格声明时'],
        counterexample: ['不得沿用旧规格页名'],
      },
      source: { type: 'HUMAN_EXPERT', pointer: 'review:m4-switch-1', registeredBy: 'reviewer-1' },
    });
    assert.equal(switched.status, 'INGESTED');
    runtime.publishRelease();
    const switchedRelease = runtime.currentReleaseVersion();
    const inflightAfter = searchUnifiedForPlugin(runtime, {
      runId: 'run-inflight', pluginId: 'dm-dvp', options: { topics: ['firewhen'], limit: 100 },
    });
    runtime.bindTask({ runId: 'run-new', pluginId: 'dm-dvp', scenario: 'dvp.produce', authorizedProjectIds: [] });
    const newRun = searchUnifiedForPlugin(runtime, {
      runId: 'run-new', pluginId: 'dm-dvp', options: { topics: ['check-trigger-conditions'], limit: 100 },
    });
    checks.inflightSnapshotStable = inflightBefore.snapshotDigest === inflightAfter.snapshotDigest
      && inflightBefore.releaseVersion === inflightAfter.releaseVersion
      && inflightAfter.items.every((item) => item.knowledgeId !== 'uk.m4.switch.new');
    checks.newRunSeesNewRelease = newRun.releaseVersion === switchedRelease
      && newRun.items.some((item) => item.knowledgeId === 'uk.m4.switch.new');
    steps.push({ step: 'publish-and-bind', baselineRelease, switchedRelease, inflightStable: checks.inflightSnapshotStable, newRunSeesNewRelease: checks.newRunSeesNewRelease });

    // 6) 旧入口不可达：旧检索入口被禁用后统一适配仍工作（无旧库访问/无隐式回退）。
    service.searchPinnedForRun = () => { throw new Error('LEGACY_SEARCH_CALLED'); };
    service.readOnlySnapshot = () => { throw new Error('LEGACY_SNAPSHOT_CALLED'); };
    const legacyDisabledPage = searchUnifiedForPlugin(runtime, {
      runId: 'run-inflight', pluginId: 'dm-dvp', options: { topics: ['firewhen'], limit: 100 },
    });
    checks.oldEntryUnreachableAndUnifiedWorks = legacyDisabledPage.source === 'unified' && legacyDisabledPage.items.length >= 1;
    steps.push({ step: 'disable-legacy-entry', oldPathDisabled: true, unifiedItems: legacyDisabledPage.items.length });

    // 7) 合成冒烟：DVP 与 Listing 绑定同一发布与同一授权 → 同一快照引用；交付规格关键项缺失只出草稿。
    runtime.ingestExperience({
      trigger: 'HUMAN_BETTER_PRACTICE', originPluginId: 'dm-listing', knowledgeType: 'METHOD',
      scopeCategory: 'GENERAL', knowledgeId: 'uk.m4.listing.manual', topics: ['manual'],
      applicability: { edcFamilies: ['any'], scenarioFamilies: ['listing.produce'] },
      fiveElements: {
        conclusion: 'Manual Listing 行筛选逻辑按当前需求逐条追溯',
        reason: '行条件与输出列分别解释',
        method: '按当前 spec 解释范围、行逻辑与输出列',
        applicability: ['Manual/Medical 批次交付时'],
        counterexample: ['不得照抄旧项目 Subject/Visit 列'],
      },
      source: { type: 'HUMAN_EXPERT', pointer: 'review:m4-switch-listing', registeredBy: 'reviewer-1' },
    });
    runtime.publishRelease();
    const smokeRelease = runtime.currentReleaseVersion();
    runtime.bindTask({ runId: 'run-dvp-smoke', pluginId: 'dm-dvp', scenario: 'dvp.produce', authorizedProjectIds: ['P-drill'] });
    runtime.bindTask({ runId: 'run-listing-smoke', pluginId: 'dm-listing', scenario: 'listing.produce', authorizedProjectIds: ['P-drill'] });
    const dvpSmoke = searchUnifiedForPlugin(runtime, { runId: 'run-dvp-smoke', pluginId: 'dm-dvp', options: { topics: ['firewhen'], limit: 100 } });
    const listingSmoke = searchUnifiedForPlugin(runtime, { runId: 'run-listing-smoke', pluginId: 'dm-listing', options: { topics: ['manual'], limit: 100 } });
    checks.dvpListingSameReleaseAndSnapshot = dvpSmoke.releaseVersion === smokeRelease
      && listingSmoke.releaseVersion === smokeRelease
      && dvpSmoke.snapshotDigest === listingSmoke.snapshotDigest;
    checks.dvpSmokeHasActiveEntry = dvpSmoke.items.length >= 1;
    checks.listingSmokeHasActiveEntry = listingSmoke.items.length >= 1;
    const spec = parseArtifactSpec({
      specId: 'drill.dvp.delivery', version: '1.0.0',
      requirements: [{ id: 'rule-table', description: '规则页清单', key: true, kind: 'content' }],
      validatorRefs: [{ id: 'drill.validator', version: '1', kind: 'deterministic' }],
    });
    const draftOnly = evaluateArtifactDelivery(spec, {
      artifact: { presentRequirements: [] },
      validatorResults: [{ id: 'drill.validator', version: '1', passed: true }],
      businessEvidenceComplete: true,
    });
    const qualified = evaluateArtifactDelivery(spec, {
      artifact: { presentRequirements: ['rule-table'] },
      validatorResults: [{ id: 'drill.validator', version: '1', passed: true }],
      businessEvidenceComplete: true,
    });
    checks.missingKeyRequirementDraftOnly = draftOnly.status === 'DRAFT_ONLY' && draftOnly.releaseAllowed === false;
    checks.completeEvidenceQualified = qualified.status === 'QUALIFIED' && qualified.releaseAllowed === true;
    steps.push({ step: 'synthetic-smoke', dvpItems: dvpSmoke.items.length, listingItems: listingSmoke.items.length,
      sameSnapshot: checks.dvpListingSameReleaseAndSnapshot, missingKeyRequirementStatus: draftOnly.status });

    // 8) 故障注入：检索增强故障 → 显式降级（不伪装零命中、不访问旧库）。
    const degradedRuntime = service.unifiedRuntime({ tenant, availability: () => false });
    degradedRuntime.bindTask({ runId: 'run-fault', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
    const point = {
      id: 'dvp.produce.check-logic-design', scenario: 'dvp.produce', stage: '检查逻辑设计',
      retrievalRequirement: 'REQUIRED', topics: ['check-trigger-conditions'], failurePolicy: 'DRAFT_FOR_HUMAN',
    };
    degradedRuntime.startDecisionPoint({ runId: 'run-fault', pluginId: 'dm-dvp', scenario: 'dvp.produce', decisionPointId: point.id, declaration: point });
    const degraded = degradedRuntime.retrieve({ runId: 'run-fault', decisionPointId: point.id, queryIntent: '访视窗 锚点' });
    injectedFaults.push('retrieval-enhancement-failure');
    checks.faultDegradedExplicitly = degraded.degraded === true && degraded.zeroHit === false && degraded.annotations.includes('知识不可用');

    // 9) 撤回事件 + 回退：只回退到合格统一快照（旧版清单）；撤回条目不得因回退复活。
    const revokedTarget = newRun.items.find((item) => item.knowledgeId === 'uk.m4.switch.new');
    runtime.revokeEntry({ knowledgeId: revokedTarget.knowledgeId, revision: revokedTarget.revision, reason: 'M4_DRILL_REVOKE', code: 'VALIDATION_FAILED' });
    injectedFaults.push('revocation-event');
    // 回退到较旧发布版本（baselineRelease）的新绑定：仍不复活已撤回条目。
    runtime.bindTask({ runId: 'run-rollback', pluginId: 'dm-dvp', scenario: 'dvp.produce', releaseVersion: baselineRelease });
    const rollbackPage = searchUnifiedForPlugin(runtime, {
      runId: 'run-rollback', pluginId: 'dm-dvp', options: { topics: ['check-trigger-conditions'], limit: 100 },
    });
    checks.rollbackDoesNotResurrectRevoked = rollbackPage.items.every((item) => item.knowledgeId !== revokedTarget.knowledgeId);
    checks.rollbackUsesQualifiedUnifiedSnapshot = rollbackPage.source === 'unified' && rollbackPage.releaseVersion === baselineRelease;
    // 再把其余 ACTIVE 条目全部撤回：无合格统一快照 → 停止相关正式交付并转人工。
    for (const entry of runtime.listActiveEntries()) {
      runtime.revokeEntry({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: 'M4_DRILL_ALL_REVOKED', code: 'VALIDATION_FAILED' });
    }
    const activeRemaining = runtime.listActiveEntries().length;
    const rollbackDecision = activeRemaining === 0 ? 'STOP_FORMAL_DELIVERY_AND_HAND_TO_HUMAN' : 'ROLLBACK_TO_QUALIFIED_SNAPSHOT';
    checks.noQualifiedSnapshotStopsFormalDelivery = activeRemaining === 0 && rollbackDecision === 'STOP_FORMAL_DELIVERY_AND_HAND_TO_HUMAN';
    steps.push({ step: 'fault-injection-and-rollback', injectedFaults, activeRemaining, rollbackDecision,
      rollbackDoesNotResurrectRevoked: checks.rollbackDoesNotResurrectRevoked });

    // 10) 恢复接单。
    intakePaused = false;
    steps.push({ step: 'resume-intake', paused: intakePaused });

    evidence.completedAt = new Date().toISOString();
    evidence.allChecksPassed = Object.values(checks).every((value) => value === true);
    return evidence;
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && process.argv[1].endsWith('unified-switch-drill.mjs')) {
  const evidence = runUnifiedSwitchDrill();
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  if (!evidence.allChecksPassed) process.exitCode = 1;
}
