#!/usr/bin/env node
// ENT-07 本机合成演练：取消、重试与供应方少报用量分别核对预算/账单/追踪 ID，
// 重复上报不重复计费，缺报保留 UNKNOWN（不填 0）。
// 全部为合成台账与合成用量，不接真实供应商账单/SIEM，不读项目数据或 .runtime。
// 用法：node scripts/ent-07-usage-reconciliation-drill.mjs [--out <json 路径>]
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const opt = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : undefined;
};
const outPath = opt('--out') ? resolve(process.cwd(), opt('--out')) : null;

createRequire(join(REPO, 'packages', 'platform-control', 'package.json'))('tsx/esm/api').register();
const load = (relative) => import(pathToFileURL(join(REPO, 'packages', 'platform-control', 'src', relative)).href);
const { applyUsageReportSchema } = await load('integration/usage-report-schema.ts');
const { usageReportInsert, usageReportsForWork } = await load('integration/usage-report-store.ts');
const { createUsageReportService } = await load('integration/usage-report-service.ts');
const { reconcileWorkUsage } = await load('integration/usage-reconciliation.ts');
const { createCostCenterLedger } = await load('enterprise/cost-center.ts');

const NOW = '2026-12-13T00:00:00.000Z';
const TENANT = 'tenant-a';
const PROJECT = 'PROJ-ALPHA';
const results = [];
const failures = [];
function check(name, expected, actual) {
  const ok = JSON.stringify(expected) === JSON.stringify(actual);
  results.push({ name, expected, actual, ok });
  if (!ok) failures.push(name);
  return ok;
}
function codeOf(fn) {
  try {
    fn();
    return 'NO_ERROR';
  } catch (error) {
    return String(error?.code ?? error?.message ?? 'UNKNOWN_ERROR');
  }
}

const db = new DatabaseSync(':memory:');
applyUsageReportSchema(db);
const service = createUsageReportService({
  insert: (record) => usageReportInsert(db, record),
  forWork: (workId) => usageReportsForWork(db, workId),
  forProject: () => [],
  now: () => NOW,
});

const report = (overrides = {}) => ({
  reportId: 'r-gw-1',
  tenantId: TENANT,
  projectId: PROJECT,
  workId: 'work-w1',
  runId: 'run-1',
  source: 'gateway',
  roleId: 'DM',
  model: { id: 'model-a', version: 'v1' },
  completeness: 'COMPLETE',
  payload: { metrics: { tokens: { input: 100, output: 50 }, validationCost: 20, queueMs: 120, serviceMs: 800 } },
  reportedAt: '2026-12-12T10:00:00.000Z',
  ...overrides,
});

// ── 1. 首次上报与幂等：同一 reportId 重复上报不重复计费 ─────────────────────
check('首次上报入库', 'INSERTED', service.report(report()));
check('同一摘要重复上报判同', 'SAME', service.report(report()));
check('重复上报不新增行', 1, usageReportsForWork(db, 'work-w1').length);
const digestBeforeConflict = usageReportsForWork(db, 'work-w1')[0].payloadDigest;
check('同号不同摘要判冲突', 'USAGE_REPORT_IDEMPOTENCY_CONFLICT', codeOf(() => service.report(report({
  payload: { metrics: { tokens: { input: 999, output: 999 } } },
}))));
check('冲突不写第二行', 1, usageReportsForWork(db, 'work-w1').length);
check('冲突不改首见摘要', digestBeforeConflict, usageReportsForWork(db, 'work-w1')[0].payloadDigest);

// ── 2. 第二来源到齐后的汇总：全部 COMPLETE 才给合计 ─────────────────────────
service.report(report({
  reportId: 'r-led-1', source: 'ledger', roleId: 'PM', runId: 'run-1',
  payload: { metrics: { tokens: { input: 10, output: 5 }, validationCost: 5 } },
}));
const workUsage = service.workUsage('work-w1');
check('工作用量状态', 'REPORTED', workUsage.status);
check('工作用量报告数', 2, workUsage.reportCount);
check('输入 token 合计', 110, workUsage.totals?.inputTokens);
check('输出 token 合计', 55, workUsage.totals?.outputTokens);
check('验证成本合计', 25, workUsage.totals?.validationCost);
check('按角色计数', [{ roleId: 'DM', reportCount: 1 }, { roleId: 'PM', reportCount: 1 }], workUsage.byRole);
check('追踪 ID 保留', ['run-1', 'r-gw-1'], [usageReportsForWork(db, 'work-w1')[0].runId, usageReportsForWork(db, 'work-w1')[0].reportId]);

// ── 3. 取消：缺来源的 Work 汇总为 UNKNOWN/PARTIAL，不填 0 ───────────────────
service.report(report({
  reportId: 'r-cancel-1', workId: 'work-w2', runId: 'run-2', source: 'gateway',
  completeness: 'PARTIAL',
  payload: { metrics: { tokens: { input: 30, output: 0 } } },
}));
const canceled = service.workUsage('work-w2');
check('取消后用量状态', 'PARTIAL', canceled.status);
check('取消后合计不填 0', null, canceled.totals);
check('取消后报告数仍可见', 1, canceled.reportCount);

// ── 4. 重试：重试次数单列，同一重试报告重复上报不重复计 ─────────────────────
service.report(report({
  reportId: 'r-retry-1', workId: 'work-w3', runId: 'run-3', source: 'gateway',
  payload: { metrics: { tokens: { input: 12, output: 6 }, serviceMs: 900 } },
}));
check('重试报告重复上报判同', 'SAME', service.report(report({
  reportId: 'r-retry-1', workId: 'work-w3', runId: 'run-3', source: 'gateway',
  payload: { metrics: { tokens: { input: 12, output: 6 }, serviceMs: 900 } },
})));
service.report(report({
  reportId: 'r-retry-ledger-1', workId: 'work-w3', runId: 'run-3', source: 'ledger', roleId: 'DM',
  payload: { metrics: { tokens: { input: 5, output: 2 }, validationCost: 3 } },
}));
const retryReconciled = reconcileWorkUsage({
  workId: 'work-w3',
  expectedSources: ['gateway', 'ledger'],
  reports: [
    { source: 'gateway', workId: 'work-w3', reportedUsage: 12, actualUsage: 12, retries: 2, at: NOW },
    { source: 'ledger', workId: 'work-w3', reportedUsage: 5, actualUsage: 5, retries: 0, at: NOW },
  ],
});
check('重试后对平', 'RECONCILED', retryReconciled.status);
check('重试次数单列', 2, retryReconciled.retryTotal);
check('重试后上报合计', 17, retryReconciled.reportedTotal);
check('重试后实耗合计', 17, retryReconciled.actualTotal);

// ── 5. 供应方少报：逐来源出差异，不自动补数 ─────────────────────────────────
const underreport = reconcileWorkUsage({
  workId: 'work-w4',
  expectedSources: ['gateway', 'supplier'],
  reports: [
    { source: 'gateway', workId: 'work-w4', reportedUsage: 100, actualUsage: 100, retries: 0, at: NOW },
    { source: 'supplier', workId: 'work-w4', reportedUsage: 80, actualUsage: 100, retries: 0, at: NOW },
  ],
});
check('少报判差异', 'DISCREPANCY', underreport.status);
check('少报上报合计', 180, underreport.reportedTotal);
check('少报实耗合计', 200, underreport.actualTotal);
check('少报差异指向供应方', true, underreport.discrepancies.some((entry) => entry.includes('supplier') && entry.includes('80') && entry.includes('100')));

const missing = reconcileWorkUsage({
  workId: 'work-w5',
  expectedSources: ['gateway', 'supplier'],
  reports: [{ source: 'gateway', workId: 'work-w5', reportedUsage: 42, actualUsage: 42, retries: 0, at: NOW }],
});
check('缺报保留 UNKNOWN', 'UNKNOWN', missing.status);
check('缺报列出来源', ['supplier'], missing.missingSources);
check('缺报合计为 null', [null, null, null], [missing.reportedTotal, missing.actualTotal, missing.retryTotal]);

const empty = service.workUsage('work-none');
check('零报告为 UNKNOWN', 'UNKNOWN', empty.status);
check('零报告合计为 null', null, empty.totals);

// ── 6. 预算与告警：超阈告警同账期幂等，用量条目首见为准 ─────────────────────
const auditEvents = [];
const costCenter = createCostCenterLedger((event) => auditEvents.push(event), () => NOW);
costCenter.recordBudget({ costCenterId: 'cc-1', period: '2026-12', budgetCents: 1000 });
costCenter.recordUsage({ entryId: 'e-1', costCenterId: 'cc-1', period: '2026-12', quantity: 100, unitPriceCents: 10 });
costCenter.recordUsage({ entryId: 'e-1', costCenterId: 'cc-1', period: '2026-12', quantity: 999, unitPriceCents: 99 });
costCenter.recordUsage({ entryId: 'e-2', costCenterId: 'cc-1', period: '2026-12', quantity: 100, unitPriceCents: 10 });
const firstReconcile = costCenter.reconcile('cc-1', '2026-12', NOW);
check('预算对账用量不重复计', 2000, firstReconcile.usageCents);
check('超预算判定', true, firstReconcile.overBudget);
check('告警超出金额', 1000, firstReconcile.alert?.overByCents);
const secondReconcile = costCenter.reconcile('cc-1', '2026-12', NOW);
check('同账期重复对账不重复告警', null, secondReconcile.alert);
check('告警台账只有一条', 1, costCenter.alerts('cc-1').length);
check('审计事件只有一条', 1, auditEvents.length);
check('审计事件带告警 ID', 'cost-center-over-budget:cc-1:2026-12', auditEvents[0]?.alertId);
const noBudget = costCenter.reconcile('cc-none', '2026-12', NOW);
check('无预算不臆造差异', [null, false], [noBudget.varianceCents, noBudget.overBudget]);

const passed = results.filter((entry) => entry.ok).length;
const evidence = {
  schema: 'dsh.ent-07.usage-reconciliation-drill/1',
  capturedAt: '2026-12-13',
  scope: '本机合成演练：取消、重试与供应方少报的用量/预算/追踪 ID 对账；不含真实供应商账单与 SIEM，不能替代 ENT-07 的 B3 环境取证。',
  synthetic: true,
  fixture: {
    tenantId: TENANT,
    projectId: PROJECT,
    works: ['work-w1', 'work-w2', 'work-w3', 'work-w4', 'work-w5'],
    now: NOW,
  },
  totals: { checks: results.length, passed, failed: results.length - passed },
  checks: results,
  notCovered: [
    '真实供应商账单与 SIEM 接入（B3）',
    '扩量后租户实耗与同批交付质量证明',
    '真实取消/重试流量下的计费链路',
  ],
  targetEnv: {
    status: 'ENV_BLOCKED',
    reason: '缺真实供应方账单与 SIEM：少报、取消与重试只在合成台账核对，B3 需接真实计量与账单。',
    requires: ['供应商账单导出与对账接口', 'SIEM/计量流水', '扩量后租户实耗数据'],
  },
};

console.log(JSON.stringify({ totals: evidence.totals, failed: failures }, null, 2));
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`ENT-07_EVIDENCE_WRITTEN=${outPath}`);
}
console.log(`ENT-07_DRILL_EXIT=${passed === results.length ? 0 : 1}`);
process.exitCode = passed === results.length ? 0 : 1;
