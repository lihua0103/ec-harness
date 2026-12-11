// ENT-07 按 Work 用量对账内核：齐全且一致即对平、缺报保留 UNKNOWN 且三项合计
// 一律为 null（不填 0）、上报与实耗不等逐来源出差异、别的 Work 的报告不计入。
import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileWorkUsage, type UsageReport } from '../src/integration/usage-reconciliation.js';

const report = (overrides: Partial<UsageReport> = {}): UsageReport => ({
  source: 'gateway',
  workId: 'work-r1',
  reportedUsage: 5,
  actualUsage: 5,
  retries: 1,
  at: '2026-12-09T00:00:00.000Z',
  ...overrides,
});

test('all expected sources present and matching reconciles with summed totals', () => {
  const result = reconcileWorkUsage({
    workId: 'work-r1',
    expectedSources: ['gateway', 'ledger'],
    reports: [
      report({ source: 'gateway', reportedUsage: 5, actualUsage: 5, retries: 1 }),
      report({ source: 'ledger', reportedUsage: 3, actualUsage: 3, retries: 0 }),
    ],
  });
  assert.equal(result.status, 'RECONCILED');
  assert.equal(result.reportedTotal, 8);
  assert.equal(result.actualTotal, 8);
  assert.equal(result.retryTotal, 1);
  assert.deepEqual(result.missingSources, []);
  assert.deepEqual(result.discrepancies, []);
});

test('a missing expected source keeps UNKNOWN with null totals and no filled zero', () => {
  const result = reconcileWorkUsage({
    workId: 'work-r1',
    expectedSources: ['gateway', 'ledger'],
    reports: [report({ source: 'gateway' })],
  });
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.reportedTotal, null);
  assert.equal(result.actualTotal, null);
  assert.equal(result.retryTotal, null);
  assert.deepEqual(result.missingSources, ['ledger']);
  assert.deepEqual(result.discrepancies, []);
});

test('present sources with reported usage differing from actual produce per-source discrepancies', () => {
  const result = reconcileWorkUsage({
    workId: 'work-r1',
    expectedSources: ['gateway', 'ledger'],
    reports: [
      report({ source: 'gateway', reportedUsage: 5, actualUsage: 4, retries: 1 }),
      report({ source: 'ledger', reportedUsage: 3, actualUsage: 3, retries: 0 }),
    ],
  });
  assert.equal(result.status, 'DISCREPANCY');
  assert.equal(result.reportedTotal, 8);
  assert.equal(result.actualTotal, 7);
  assert.equal(result.retryTotal, 1);
  assert.equal(result.discrepancies.length, 1);
  assert.ok(result.discrepancies[0].includes('gateway'));
  assert.ok(result.discrepancies[0].includes('5'));
  assert.ok(result.discrepancies[0].includes('4'));
});

test('reports belonging to other works are not counted into this reconciliation', () => {
  const result = reconcileWorkUsage({
    workId: 'work-r1',
    expectedSources: ['gateway'],
    reports: [
      report({ source: 'gateway', reportedUsage: 5, actualUsage: 5, retries: 1 }),
      report({ source: 'gateway', workId: 'work-other', reportedUsage: 100, actualUsage: 100, retries: 9 }),
    ],
  });
  assert.equal(result.status, 'RECONCILED');
  assert.equal(result.reportedTotal, 5);
  assert.equal(result.actualTotal, 5);
  assert.equal(result.retryTotal, 1);
});

test('an empty expected-source list stays UNKNOWN with null totals', () => {
  const result = reconcileWorkUsage({ workId: 'work-r1', expectedSources: [], reports: [report()] });
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.reportedTotal, null);
  assert.equal(result.actualTotal, null);
  assert.equal(result.retryTotal, null);
  assert.deepEqual(result.missingSources, []);
});

test('the reconciliation result is deeply frozen', () => {
  const result = reconcileWorkUsage({
    workId: 'work-r1',
    expectedSources: ['gateway'],
    reports: [report()],
  });
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.missingSources));
  assert.ok(Object.isFrozen(result.discrepancies));
});
