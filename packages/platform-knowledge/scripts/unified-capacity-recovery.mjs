// M6 容量/恢复测量（合成数据 + 隔离 PostgreSQL，经 scripts/lib/isolated-pg.cjs 启动）：
// 测量统一知识库录入/检索/简报延迟与重启后恢复事实；只报告实测数值，不作规模化承诺。
// 用法：node scripts/lib/isolated-pg.cjs node packages/platform-knowledge/scripts/unified-capacity-recovery.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, buildPracticeBrief, createPracticeBriefCache } from '../lib/index.js';

const tenant = { orgId: 'default', region: 'default' };
const N = Number(process.env.CAPACITY_ENTRIES ?? 200);
const QUERIES = Number(process.env.CAPACITY_QUERIES ?? 100);
const root = mkdtempSync(join(tmpdir(), 'uk-capacity-'));
const path = join(root, 'knowledge');
const latency = [];
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
const summarize = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: values.length,
    meanMs: Number((values.reduce((a, b) => a + b, 0) / Math.max(1, values.length)).toFixed(2)),
    p50Ms: Number((pct(sorted, 0.5) ?? 0).toFixed(2)),
    p95Ms: Number((pct(sorted, 0.95) ?? 0).toFixed(2)),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(2)),
  };
};
const topics = ['check-trigger-conditions', 'check-cases-and-boundaries', 'check-sheet-authoring', 'pre-delivery-check', 'protocol-rule-extraction'];
const point = {
  id: 'dvp.produce.capacity-check', scenario: 'dvp.produce', stage: '容量测量',
  retrievalRequirement: 'REQUIRED', topics: ['check-trigger-conditions'], failurePolicy: 'DRAFT_FOR_HUMAN',
};

let service = new KnowledgeService(path);
const ingestStarted = Date.now();
const ids = [];
for (let i = 0; i < N; i += 1) {
  const runtime = service.unifiedRuntime({ tenant });
  const out = runtime.ingestExperience({
    trigger: 'ZERO_HIT', originPluginId: 'dm-dvp', knowledgeType: 'METHOD', scopeCategory: 'GENERAL',
    knowledgeId: `capacity.entry.${i}`, topics: [topics[i % topics.length]],
    applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'] },
    fiveElements: {
      conclusion: `合成容量条目 ${i}：访视窗与逻辑检查方法`,
      reason: `合成原因 ${i}：锚点与窗口定义须一致`,
      method: `合成做法 ${i}：按方案锚点核对窗口并输出待核实清单`,
      applicability: ['方案声明访视窗口时'],
      counterexample: [`合成反例 ${i}：不得套用其他方案锚点`],
    },
    source: { type: 'AUTO_INGEST', pointer: `capacity:${i}`, registeredBy: 'capacity-probe' },
    detectConflicts: false,
  });
  if (out.status === 'INGESTED' && out.entry) ids.push(`${out.entry.knowledgeId}@${out.entry.revision}`);
}
const ingestMs = Date.now() - ingestStarted;
const runtime = service.unifiedRuntime({ tenant });
runtime.publishRelease();
// 验证前 10 条以覆盖简报合成（VERIFIED 才进入实践简报）
for (let i = 0; i < Math.min(10, N); i += 1) {
  const entry = runtime.getEntry(`capacity.entry.${i}`, 1);
  if (!entry) continue;
  runtime.applyValidationResult({
    knowledgeId: entry.knowledgeId, revision: entry.revision, suiteId: 'capacity-probe', suiteVersion: '1',
    cases: [{ id: 'p', group: 'positive', passed: true }, { id: 'n', group: 'negative', passed: true }, { id: 'b', group: 'boundary', passed: true }],
    exitCode: 0, exitEvidence: 'exit:0', actor: { actorId: 'validator:capacity', kind: 'validator' },
  });
}
runtime.publishRelease();

for (let q = 0; q < QUERIES; q += 1) {
  const runId = `capacity-run-${q}`;
  runtime.bindTask({ runId, pluginId: 'dm-dvp', scenario: 'dvp.produce', targetEdc: 'rave' });
  runtime.startDecisionPoint({
    runId, pluginId: 'dm-dvp', scenario: 'dvp.produce', decisionPointId: point.id,
    declaration: { ...point, topics: [topics[q % topics.length]] },
  });
  const t0 = performance.now();
  const outcome = runtime.retrieve({
    runId, decisionPointId: point.id, queryIntent: `访视窗 逻辑检查 锚点 合成检索 ${q}`, fresh: true,
    caller: { actorId: 'probe', principalKind: 'agent' },
  });
  latency.push(performance.now() - t0);
  if (outcome.zeroHit && q === 0) latency.push(-1); // 标记零命中（仅首次观察）
}
const briefCache = createPracticeBriefCache();
const briefs = [];
for (let b = 0; b < 20; b += 1) {
  const t0 = performance.now();
  buildPracticeBrief(runtime, { roleId: 'clinical.dm-programmer', cache: briefCache });
  briefs.push(performance.now() - t0);
}
// 恢复测量：撤回一条并持久化，然后关闭服务并以新实例重开同一存储。
runtime.revokeEntry({ knowledgeId: 'capacity.entry.1', revision: 1, reason: 'capacity-recovery-probe' });
runtime.publishRelease();
const releaseBefore = runtime.currentReleaseVersion();
const activeBefore = runtime.activeEntryCount();
service.close();
service = new KnowledgeService(path);
const recovered = service.unifiedRuntime({ tenant });
const releaseAfter = recovered.currentReleaseVersion();
const activeAfter = recovered.activeEntryCount();
const revokedEntry = recovered.getEntry('capacity.entry.1', 1);
recovered.bindTask({ runId: 'capacity-run-after-restart', pluginId: 'dm-dvp', scenario: 'dvp.produce', targetEdc: 'rave' });
recovered.startDecisionPoint({
  runId: 'capacity-run-after-restart', pluginId: 'dm-dvp', scenario: 'dvp.produce', decisionPointId: point.id,
  declaration: { ...point, topics: ['check-trigger-conditions'] },
});
const t0 = performance.now();
const afterRetrieve = recovered.retrieve({
  runId: 'capacity-run-after-restart', decisionPointId: point.id, queryIntent: '访视窗 逻辑检查 锚点 重启后检索', fresh: true,
  caller: { actorId: 'probe', principalKind: 'agent' },
});
const afterRetrieveMs = performance.now() - t0;
const revokedNotHit = ![...afterRetrieve.usage.hits, ...afterRetrieve.usage.referenceOnly]
  .some((hit) => hit.knowledgeId === 'capacity.entry.1');
const report = {
  environment: 'isolated PostgreSQL (synthetic data)',
  entriesIngested: ids.length,
  ingestTotalMs: ingestMs,
  ingestAvgMs: Number((ingestMs / Math.max(1, ids.length)).toFixed(2)),
  retrieveLatency: summarize(latency.filter((v) => v >= 0)),
  practiceBriefLatencyMs: summarize(briefs),
  accuracy: { firstQueryZeroHit: latency.includes(-1) },
  recovery: {
    releaseBefore, releaseAfter, releasePersisted: releaseBefore === releaseAfter,
    activeBefore, activeAfter, activePersisted: activeBefore === activeAfter,
    revokedEntryStatus: revokedEntry?.status ?? null,
    revokedEntryExcludedAfterRestart: revokedNotHit,
    postRestartRetrieveMs: Number(afterRetrieveMs.toFixed(2)),
    postRestartHits: afterRetrieve.usage.hits.length,
  },
  note: '仅合成数据实测；未定义规模化承诺；容量目标待 M0 核准后另行比对。',
};
console.log(JSON.stringify(report, null, 2));
try { service.close(); } catch { /* closed */ }
rmSync(root, { recursive: true, force: true });
