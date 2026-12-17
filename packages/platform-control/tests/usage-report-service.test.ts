import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { applyUsageReportSchema } from '../src/integration/usage-report-schema.js';
import {
  USAGE_REPORT_PAGE_SIZE,
  usageReportInsert,
  usageReportsForProject,
  usageReportsForWork,
} from '../src/integration/usage-report-store.js';
import { createUsageReportService, type UsageReportInput, type UsagePayload } from '../src/integration/usage-report-service.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

/** 起一个内存库并套用用量报告 schema。 */
const openDb = (t: TestContext): PgConnection => {
  const db = openFixtureDb(t);
  applyUsageReportSchema(db);
  return db;
};

/** 用内存库起服务；now 固定，便于断言 receivedAt。 */
const openService = (db: PgConnection, at = '2026-01-01T00:00:00.000Z') =>
  createUsageReportService({
    insert: (record) => usageReportInsert(db, record),
    forWork: (workId) => usageReportsForWork(db, workId),
    forProject: (projectId, limit, offset) => usageReportsForProject(db, projectId, limit, offset),
    now: () => at,
  });

const report = (patch: Partial<UsageReportInput> = {}): UsageReportInput => ({
  reportId: 'report-1',
  tenantId: 'tenant-1',
  projectId: 'project-1',
  workId: 'work-1',
  source: 'worker-receipt',
  roleId: 'role-a',
  model: { id: 'model-a', version: '2026-01' },
  completeness: 'COMPLETE',
  payload: { metrics: { tokens: { input: 10, output: 20 }, toolCalls: 3 } },
  reportedAt: '2026-01-01T00:00:00.000Z',
  ...patch,
});

test('invalid reports are rejected with USAGE_REPORT_INVALID', (t) => {
  const db = openDb(t);
  try {
    const service = openService(db);
    const rejected: Array<Partial<UsageReportInput>> = [
      { tenantId: '' },
      { projectId: '' },
      { workId: '' },
      { source: '' },
      { reportId: '' },
      { completeness: 'UNKNOWN' as UsageReportInput['completeness'] },
      { payload: { metrics: { tokens: { input: -1, output: 0 } } } },
      { payload: { metrics: { tokens: { input: 1, output: 1.5 } } } },
      { payload: { metrics: {} as UsageReportInput['payload']['metrics'] } },
      { model: null },
      { model: { id: '' } },
    ];
    for (const patch of rejected) {
      assert.throws(
        () => service.report(report(patch)),
        (error: unknown) => error instanceof PlatformError && error.code === 'USAGE_REPORT_INVALID',
      );
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM usage_reports').get()?.count, 0);
  } finally {
    closeFixtureDb(db);
  }
});

test('repeating the same report is idempotent and a changed digest conflicts', (t) => {
  const db = openDb(t);
  try {
    const service = openService(db);
    assert.equal(service.report(report()), 'INSERTED');
    assert.equal(service.report(report()), 'SAME');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM usage_reports').get()?.count, 1);

    assert.throws(
      () => service.report(report({ payload: { metrics: { tokens: { input: 99, output: 20 } } } })),
      (error: unknown) => error instanceof PlatformError
        && error.code === 'USAGE_REPORT_IDEMPOTENCY_CONFLICT',
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM usage_reports').get()?.count, 1);
  } finally {
    closeFixtureDb(db);
  }
});

test('no report yields UNKNOWN with null totals and empty breakdowns', (t) => {
  const db = openDb(t);
  try {
    const service = openService(db);
    assert.deepEqual(service.workUsage('work-missing'), {
      status: 'UNKNOWN',
      reportCount: 0,
      totals: null,
      byRole: [],
      byModel: [],
    });
    assert.deepEqual(service.projectUsage('project-missing'), {
      status: 'UNKNOWN',
      reportCount: 0,
      totals: null,
      byRole: [],
      byModel: [],
    });
  } finally {
    closeFixtureDb(db);
  }
});

test('any PARTIAL report keeps the summary PARTIAL with null totals', (t) => {
  const db = openDb(t);
  try {
    const service = openService(db);
    service.report(report());
    service.report(report({ reportId: 'report-2', completeness: 'PARTIAL' }));

    const summary = service.workUsage('work-1');
    assert.equal(summary.status, 'PARTIAL');
    assert.equal(summary.reportCount, 2);
    assert.equal(summary.totals, null);
    assert.deepEqual(summary.byRole, [{ roleId: 'role-a', reportCount: 2 }]);
    assert.deepEqual(summary.byModel, [{ modelId: 'model-a', modelVersion: '2026-01', reportCount: 2 }]);
  } finally {
    closeFixtureDb(db);
  }
});

test('all COMPLETE reports sum every metric and count roles and models', (t) => {
  const db = openDb(t);
  try {
    const service = openService(db);
    service.report(report({
      payload: {
        metrics: {
          tokens: { input: 10, output: 20 }, toolCalls: 3, queueMs: 5, serviceMs: 7,
          validationCost: 11, failures: 1, recalls: 2,
        },
      },
    }));
    service.report(report({
      reportId: 'report-2', roleId: 'role-b', model: { id: 'model-b' },
      payload: { metrics: { tokens: { input: 1, output: 2 } } },
    }));

    assert.deepEqual(service.workUsage('work-1'), {
      status: 'REPORTED',
      reportCount: 2,
      totals: {
        inputTokens: 11, outputTokens: 22, toolCalls: 3, queueMs: 5,
        serviceMs: 7, validationCost: 11, failures: 1, recalls: 2,
      },
      byRole: [
        { roleId: 'role-a', reportCount: 1 },
        { roleId: 'role-b', reportCount: 1 },
      ],
      byModel: [
        { modelId: 'model-a', modelVersion: '2026-01', reportCount: 1 },
        { modelId: 'model-b', modelVersion: null, reportCount: 1 },
      ],
    });
    assert.deepEqual(service.projectUsage('project-1').totals, {
      inputTokens: 11, outputTokens: 22, toolCalls: 3, queueMs: 5,
      serviceMs: 7, validationCost: 11, failures: 1, recalls: 2,
    });
    assert.deepEqual(service.projectUsage('project-other'), {
      status: 'UNKNOWN', reportCount: 0, totals: null, byRole: [], byModel: [],
    });
  } finally {
    closeFixtureDb(db);
  }
});

test('PARTIAL 报告缺 payload 或 metrics 不是对象时抛 USAGE_REPORT_INVALID，不抛 TypeError', (t) => {
  const db = openDb(t);
  try {
    const service = openService(db);
    const rejected = [
      { completeness: 'PARTIAL' as const, payload: undefined as unknown as UsagePayload },
      { completeness: 'PARTIAL' as const, payload: null as unknown as UsagePayload },
      { completeness: 'PARTIAL' as const, payload: { metrics: undefined } as unknown as UsagePayload },
      { completeness: 'PARTIAL' as const, payload: { metrics: [] } as unknown as UsagePayload },
    ];
    for (const patch of rejected) {
      assert.throws(
        () => service.report(report(patch)),
        (error: unknown) => error instanceof PlatformError && error.code === 'USAGE_REPORT_INVALID',
      );
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM usage_reports').get()?.count, 0);
  } finally {
    closeFixtureDb(db);
  }
});

test('COMPLETE 与 PARTIAL 都拒绝非法的可缺省计量（负数、小数、超安全整数）', (t) => {
  const db = openDb(t);
  try {
    const service = openService(db);
    const badMetrics: Array<Partial<UsagePayload['metrics']>> = [
      { toolCalls: -1 },
      { toolCalls: 1.5 },
      { toolCalls: Number.MAX_SAFE_INTEGER + 1 },
      { queueMs: -2 },
      { recalls: 0.5 },
    ];
    for (const completeness of ['COMPLETE', 'PARTIAL'] as const) {
      for (const metrics of badMetrics) {
        assert.throws(
          () => service.report(report({
            reportId: `bad-${completeness}-${String(Object.keys(metrics)[0])}-${String(Object.values(metrics)[0])}`,
            completeness,
            payload: { metrics: { tokens: { input: 1, output: 1 }, ...metrics } },
          })),
          (error: unknown) => error instanceof PlatformError && error.code === 'USAGE_REPORT_INVALID',
        );
      }
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM usage_reports').get()?.count, 0);
  } finally {
    closeFixtureDb(db);
  }
});

test('reportedAt 不是可解析时间戳时抛 USAGE_REPORT_INVALID', (t) => {
  const db = openDb(t);
  try {
    const service = openService(db);
    for (const reportedAt of ['', 'not-a-time', '2026-13-45T99:99:99Z']) {
      assert.throws(
        () => service.report(report({ reportId: `at-${reportedAt}`, reportedAt })),
        (error: unknown) => error instanceof PlatformError && error.code === 'USAGE_REPORT_INVALID',
      );
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM usage_reports').get()?.count, 0);
  } finally {
    closeFixtureDb(db);
  }
});

test('同号重发改 completeness 判幂等冲突', (t) => {
  const db = openDb(t);
  try {
    const service = openService(db);
    assert.equal(service.report(report()), 'INSERTED');
    assert.throws(
      () => service.report(report({ completeness: 'PARTIAL' })),
      (error: unknown) => error instanceof PlatformError
        && error.code === 'USAGE_REPORT_IDEMPOTENCY_CONFLICT',
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM usage_reports').get()?.count, 1);
  } finally {
    closeFixtureDb(db);
  }
});

test('同一 report_id 在不同 Work 下各自入库', (t) => {
  const db = openDb(t);
  try {
    const service = openService(db);
    assert.equal(service.report(report()), 'INSERTED');
    assert.equal(service.report(report({ workId: 'work-2' })), 'INSERTED');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM usage_reports').get()?.count, 2);
    assert.equal(service.workUsage('work-1').reportCount, 1);
    assert.equal(service.workUsage('work-2').reportCount, 1);
  } finally {
    closeFixtureDb(db);
  }
});

test('同键重复写入不抛原生 SQLITE_CONSTRAINT：摘要相同 SAME、不同 CONFLICT', (t) => {
  const db = openDb(t);
  try {
    const service = openService(db);
    assert.equal(service.report(report()), 'INSERTED');
    assert.equal(service.report(report()), 'SAME');
    // 直接走 store：同键同摘要仍然 SAME，不抛错。
    assert.equal(usageReportInsert(db, {
      reportId: 'report-1', tenantId: 'tenant-1', projectId: 'project-1', workId: 'work-1',
      runId: null, source: 'worker-receipt', roleId: null, modelId: null, modelVersion: null,
      completeness: 'COMPLETE', payload: '{}', payloadDigest: 'different-digest',
      reportedAt: '2026-01-01T00:00:00.000Z', receivedAt: '2026-01-01T00:00:00.000Z',
    }), 'CONFLICT');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM usage_reports').get()?.count, 1);
  } finally {
    closeFixtureDb(db);
  }
});

test('projectUsage 翻页读全：超过一页也计入全部报告，老的 PARTIAL 仍判 PARTIAL', (t) => {
  const db = openDb(t);
  try {
    const service = openService(db);
    const total = USAGE_REPORT_PAGE_SIZE + 20;
    for (let index = 0; index < total; index += 1) {
      service.report(report({
        reportId: `report-${String(index).padStart(4, '0')}`,
        workId: `work-${String(index).padStart(4, '0')}`,
        completeness: index === 0 ? 'PARTIAL' : 'COMPLETE',
        reportedAt: index === 0 ? '2025-01-01T00:00:00.000Z' : '2026-01-01T00:00:00.000Z',
      }));
    }
    const summary = service.projectUsage('project-1');
    assert.equal(summary.reportCount, total);
    assert.equal(summary.status, 'PARTIAL');
    assert.equal(summary.totals, null);
  } finally {
    closeFixtureDb(db);
  }
});

test('byModel 按 modelId + modelVersion 分桶，不同版本不合并', (t) => {
  const db = openDb(t);
  try {
    const service = openService(db);
    service.report(report());
    service.report(report({ reportId: 'report-2', model: { id: 'model-a', version: '2026-02' } }));
    service.report(report({ reportId: 'report-3', model: { id: 'model-a', version: '2026-02' } }));
    const summary = service.workUsage('work-1');
    assert.deepEqual(summary.byModel, [
      { modelId: 'model-a', modelVersion: '2026-01', reportCount: 1 },
      { modelId: 'model-a', modelVersion: '2026-02', reportCount: 2 },
    ]);
  } finally {
    closeFixtureDb(db);
  }
});
