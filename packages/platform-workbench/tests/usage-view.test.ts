import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunDiagnosisView, UsageTotalsView } from '../src/api.js';
import { diagnosisRows, usageRows } from '../src/view-models/usage-view.js';

const TOTALS = {
  inputTokens: 1200,
  outputTokens: 340,
  toolCalls: 7,
  queueMs: 12,
  serviceMs: 950,
  validationCost: 3,
  failures: 1,
  recalls: 0,
};

const usage = (patch: Partial<UsageTotalsView>): UsageTotalsView => ({
  status: 'REPORTED',
  reportCount: 1,
  totals: TOTALS,
  byRole: [{ roleId: 'drafter', reportCount: 1 }],
  byModel: [{ modelId: 'm-1', modelVersion: 'v1', reportCount: 1 }],
  ...patch,
});

test('WB-07 UNKNOWN usage renders every value as null, never as 0', () => {
  const rows = usageRows(usage({ status: 'UNKNOWN', reportCount: 0, totals: null, byRole: [], byModel: [] }));
  assert.equal(rows.statusKey, 'panel.usage.status.UNKNOWN');
  assert.equal(rows.reportCount, 0);
  assert.equal(rows.rows.length, 8);
  assert.ok(rows.rows.every((row) => row.value === null));
  assert.deepEqual(rows.rows.map((row) => row.labelKey), [
    'panel.usage.inputTokens', 'panel.usage.outputTokens', 'panel.usage.toolCalls',
    'panel.usage.queueMs', 'panel.usage.serviceMs', 'panel.usage.validationCost',
    'panel.usage.failures', 'panel.usage.recalls',
  ]);
  assert.deepEqual(rows.byRole, []);
  assert.deepEqual(rows.byModel, []);
});

test('WB-07 REPORTED usage keeps the reported numbers as they are', () => {
  const rows = usageRows(usage({ reportCount: 2 }));
  assert.equal(rows.statusKey, 'panel.usage.status.REPORTED');
  assert.equal(rows.reportCount, 2);
  assert.deepEqual(rows.rows.map((row) => row.value), [1200, 340, 7, 12, 950, 3, 1, 0]);
  assert.deepEqual(rows.byRole, [{ key: 'drafter', count: 1 }]);
  assert.deepEqual(rows.byModel, [{ key: 'm-1', count: 1, version: 'v1' }]);
});

test('WB-07 PARTIAL usage with no totals stays unknown instead of showing zeros', () => {
  const rows = usageRows(usage({ status: 'PARTIAL', totals: null }));
  assert.equal(rows.statusKey, 'panel.usage.status.PARTIAL');
  assert.ok(rows.rows.every((row) => row.value === null));
});

test('WB-07 a model without a recorded version keeps null, and the diagnosis maps all three dimensions', () => {
  const rows = usageRows(usage({ byModel: [{ modelId: 'm-2', modelVersion: null, reportCount: 3 }] }));
  assert.deepEqual(rows.byModel, [{ key: 'm-2', count: 3, version: null }]);

  const view: RunDiagnosisView = {
    generatedAt: '2026-12-10T00:00:00.000Z',
    byState: [{ key: 'SUCCEEDED', count: 4 }, { key: 'FAILED', count: 1 }],
    byRole: [{ key: 'reviewer', count: 2 }],
    byProject: [{ key: 'p-1', count: 5 }],
    recentFailures: [{ runId: 'r-1', at: '2026-12-10T00:00:00.000Z', code: 'EXECUTOR_TIMEOUT' }],
  };
  const groups = diagnosisRows(view);
  assert.deepEqual(groups.map((group) => group.labelKey), [
    'panel.diagnosis.byState', 'panel.diagnosis.byRole', 'panel.diagnosis.byProject',
  ]);
  assert.deepEqual(groups.map((group) => group.rows), [
    [{ key: 'SUCCEEDED', count: 4 }, { key: 'FAILED', count: 1 }],
    [{ key: 'reviewer', count: 2 }],
    [{ key: 'p-1', count: 5 }],
  ]);
});
