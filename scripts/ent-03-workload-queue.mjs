#!/usr/bin/env node
// ENT-03 容量试验：纯合成负载，验证交互/批处理分队列、分租户轮转与 p95/饿死率/资源占用输出。
// 不读任何项目数据或 .runtime 目录；负荷由固定种子生成，同样参数得同样结果。
// 目标环境实测须用同一脚本与同一参数重跑，并把结果写入证据。
// 用法：node scripts/ent-03-workload-queue.mjs [--out <json 路径>]
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { scheduleWorkloads } from '../packages/platform-runtime/lib/index.js';

const opt = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : undefined;
};
const outPath = opt('--out') ? resolve(process.cwd(), opt('--out')) : null;

const TENANTS = ['t-alpha', 't-beta', 't-gamma', 't-delta'];
const HORIZON_MS = 120_000;
const INTERACTIVE_ARRIVAL_MS = 1_000;
const BATCH_ARRIVAL_MS = 1_000;

const items = [];
for (const [tenantIndex, tenantId] of TENANTS.entries()) {
  for (let i = 0; i < 60; i += 1) {
    items.push({
      id: `i-${tenantId}-${i}`,
      tenantId,
      workload: 'interactive',
      enqueuedAt: 500 + i * INTERACTIVE_ARRIVAL_MS + tenantIndex * 50,
      serviceMs: 120,
      cost: 5,
    });
  }
  for (let i = 0; i < 60; i += 1) {
    items.push({
      id: `b-${tenantId}-${i}`,
      tenantId,
      workload: 'batch',
      enqueuedAt: i * BATCH_ARRIVAL_MS + tenantIndex * 30,
      serviceMs: 400,
      cost: 20,
    });
  }
}
// 突发：一个租户在 30s 时一次涌入 30 条交互请求，检验不挤占其他租户。
for (let i = 0; i < 30; i += 1) {
  items.push({
    id: `burst-${i}`,
    tenantId: 't-alpha',
    workload: 'interactive',
    enqueuedAt: 30_000,
    serviceMs: 120,
    cost: 5,
  });
}

const policy = {
  classes: {
    interactive: { concurrencySlots: 6, tokenBudget: 100_000, maxInflightPerTenant: 2 },
    batch: { concurrencySlots: 3, tokenBudget: 200_000, maxInflightPerTenant: 1 },
  },
  starvationMs: { interactive: 1_500, batch: 5_000 },
  horizonMs: HORIZON_MS,
};
const slo = { interactiveP95Ms: 1_500, batchP95Ms: 15_000, interactiveStarvationRate: 0.02, batchStarvationRate: 0.2 };

const result = scheduleWorkloads(items, policy);
const classOf = (workload) => result.metrics.classes.find((entry) => entry.workload === workload);
const interactive = classOf('interactive');
const batch = classOf('batch');
const verdict = {
  interactiveP95: interactive.p95WaitMs !== null && interactive.p95WaitMs <= slo.interactiveP95Ms ? 'PASS' : 'FAIL',
  batchP95: batch.p95WaitMs !== null && batch.p95WaitMs <= slo.batchP95Ms ? 'PASS' : 'FAIL',
  interactiveStarvation:
    interactive.starvationRate !== null && interactive.starvationRate <= slo.interactiveStarvationRate ? 'PASS' : 'FAIL',
  batchStarvation:
    batch.starvationRate !== null && batch.starvationRate <= slo.batchStarvationRate ? 'PASS' : 'FAIL',
};
const ok = Object.values(verdict).every((value) => value === 'PASS');

const evidence = {
  schema: 'dsh.ent-03-workload-queue/1',
  capturedAt: '2026-12-13',
  scope: '本机合成容量试验：验证分队列与指标输出；不是目标环境实测，不能替代 ENT-03 的环境取证。',
  synthetic: true,
  scenario: {
    tenants: TENANTS,
    interactiveItems: items.filter((entry) => entry.workload === 'interactive').length,
    batchItems: items.filter((entry) => entry.workload === 'batch').length,
    horizonMs: HORIZON_MS,
    policy,
    slo,
  },
  result,
  verdict,
  targetEnv: {
    status: 'ENV_BLOCKED',
    reason: '真实多租户混合/突发负载与资源占用需在目标环境实测。',
    command: 'node scripts/ent-03-workload-queue.mjs --out <证据路径>',
  },
};

console.log(JSON.stringify(evidence, null, 2));
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`ENT-03_EVIDENCE_WRITTEN=${outPath}`);
}
console.log(`ENT-03_CAPACITY_EXIT=${ok ? 0 : 1}`);
process.exitCode = ok ? 0 : 1;
