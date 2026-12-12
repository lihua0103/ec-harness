/** NFR-08：按角色计量 token 与成本，场景成本上限判定；未声明用量时显示未知。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { UsageReportRecord } from '../src/integration/usage-report-store.js';
import {
  createUsageReportService,
  type UsageReportInput,
} from '../src/integration/usage-report-service.js';
import { scenarioCostVerdict } from '../src/scenarios/plan-from-scenario.js';

/** 内存依赖：按 Work / 项目过滤并分页，够本用例使用。 */
const memoryService = () => {
  const records: UsageReportRecord[] = [];
  return createUsageReportService({
    insert: (record) => {
      records.push(record);
      return 'INSERTED';
    },
    forWork: (workId) => records.filter((record) => record.workId === workId),
    forProject: (projectId, limit = records.length, offset = 0) =>
      records.filter((record) => record.projectId === projectId).slice(offset, offset + limit),
    now: () => '2026-01-01T00:00:00.000Z',
  });
};

const report = (patch: Partial<UsageReportInput> = {}): UsageReportInput => ({
  reportId: 'report-1',
  tenantId: 'tenant-1',
  projectId: 'project-1',
  workId: 'work-1',
  source: 'worker-receipt',
  roleId: 'role-a',
  model: { id: 'model-a', version: '2026-01' },
  completeness: 'COMPLETE',
  payload: { metrics: { tokens: { input: 10, output: 20 }, validationCost: 5 } },
  reportedAt: '2026-01-01T00:00:00.000Z',
  ...patch,
});

test('multi-role usage aggregates tokens and declared cost per role', () => {
  const service = memoryService();
  service.report(report());
  service.report(report({
    reportId: 'report-2',
    payload: { metrics: { tokens: { input: 1, output: 2 }, validationCost: 3 } },
  }));
  service.report(report({
    reportId: 'report-3',
    roleId: 'role-b',
    payload: { metrics: { tokens: { input: 4, output: 6 } } },
  }));

  assert.deepEqual(service.workCostByRole('work-1'), [
    { roleId: 'role-a', reportCount: 2, tokens: { input: 11, output: 22 }, cost: 8 },
    // role-b 没声明 validationCost：成本口径未知，不能按 0 计。
    { roleId: 'role-b', reportCount: 1, tokens: { input: 4, output: 6 }, cost: null },
  ]);
  assert.deepEqual(service.projectCostByRole('project-1'), service.workCostByRole('work-1'));
});

test('a PARTIAL report makes that role token usage UNKNOWN, not zero', () => {
  const service = memoryService();
  service.report(report());
  // 故意不声明 tokens：payload 类型要求 tokens，这里用局部断言表达「未声明」，被测语义不变。
  service.report(report({
    reportId: 'report-2',
    completeness: 'PARTIAL',
    payload: { metrics: { validationCost: 3 } } as UsageReportInput['payload'],
  }));

  assert.deepEqual(service.workCostByRole('work-1'), [
    { roleId: 'role-a', reportCount: 2, tokens: null, cost: 8 },
  ]);
});

test('scenario cost cap reports EXCEEDED only when cost and cap are both known', () => {
  assert.equal(scenarioCostVerdict(120, 100), 'EXCEEDED');
  assert.equal(scenarioCostVerdict(100, 100), 'WITHIN');
  assert.equal(scenarioCostVerdict(null, 100), 'UNKNOWN');
  assert.equal(scenarioCostVerdict(120, undefined), 'UNKNOWN');
});
