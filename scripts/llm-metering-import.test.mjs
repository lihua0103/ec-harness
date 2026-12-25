// llm-metering-import 定向回归（CODE-REVIEW-20261221 S-12）：
// 1) 组内全部记录缺 requestId 时，reportId 退化为按 model/source/role 派生的确定性 id——
//    不同模型/来源不再共享同一常量 reportId（此前会互相 409 冲突吞掉整组记录）；同输入重导仍幂等。
// 2) submitReports 对 409 conflict 归入 conflict 计数；入口脚本据此把 conflict 当失败退出。
// 3) 入口退出码把 conflict 与 error 一并视为失败（源码守护断言）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { aggregateMeteringRecords } = await import('./lib/llm-metering-import/aggregate.mjs');
const { submitReports } = await import('./lib/llm-metering-import/submit.mjs');

const record = (overrides = {}) => ({
  at: '2026-12-21T00:00:00.000Z',
  model: 'glm-5.3-flash',
  inputTokens: 10,
  outputTokens: 20,
  ...overrides,
});

test('S-12: requestId 缺失的组不再共享常量 reportId，且同输入保持确定性', () => {
  const modelA = aggregateMeteringRecords([record({ model: 'model-a' })]);
  const modelB = aggregateMeteringRecords([record({ model: 'model-b' })]);
  assert.notEqual(modelA[0].reportId, modelB[0].reportId);
  assert.match(modelA[0].reportId, /^meter-[0-9a-f]{16}$/);
  // 同输入重导：reportId 必须稳定（服务端幂等去重依赖它）。
  assert.equal(modelA[0].reportId, aggregateMeteringRecords([record({ model: 'model-a' })])[0].reportId);
  // source/role 不同也派生不同 id，避免不同部署互相 409。
  const otherSource = aggregateMeteringRecords([record({ model: 'model-a' })], { source: 'other-source' });
  assert.notEqual(otherSource[0].reportId, modelA[0].reportId);
  // 有 requestId 的路径不受影响：仍然由 requestIds 决定。
  const withIds = aggregateMeteringRecords([record({ requestId: 'req-1' })]);
  assert.equal(withIds[0].reportId, aggregateMeteringRecords([record({ requestId: 'req-1' })])[0].reportId);
  assert.notEqual(withIds[0].reportId, modelA[0].reportId);
});

test('S-12: submitReports 把 409 conflict 计入 conflict 计数', async () => {
  const reports = aggregateMeteringRecords([record({ requestId: 'req-1' })]);
  const { results, counts } = await submitReports({
    baseUrl: 'http://127.0.0.1:8787',
    workId: 'work-1',
    reports,
    fetchImpl: async () => ({ status: 409, text: async () => 'report conflict' }),
  });
  assert.equal(counts.conflict, 1);
  assert.equal(counts.error, 0);
  assert.equal(results[0].outcome, 'conflict');
});

test('S-12: 入口退出码把 conflict 与 error 一并视为失败', () => {
  const entry = readFileSync(new URL('./llm-metering-import.mjs', import.meta.url), 'utf8');
  assert.match(entry, /counts\.error > 0 \|\| counts\.conflict > 0 \? 1 : 0/);
});
