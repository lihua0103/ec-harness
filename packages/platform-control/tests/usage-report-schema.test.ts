import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  applyUsageReportSchema,
  migrateUsageReportsPrimaryKey,
  usageReportsShapeOf,
} from '../src/integration/usage-report-schema.js';

/** 旧形状的建表原文：report_id 单列主键 + (work_id, source, report_id) 唯一约束。 */
const LEGACY_DDL = `
  CREATE TABLE usage_reports(
    report_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    work_id TEXT NOT NULL,
    run_id TEXT,
    source TEXT NOT NULL,
    role_id TEXT,
    model_id TEXT,
    model_version TEXT,
    completeness TEXT NOT NULL CHECK (completeness IN ('COMPLETE','PARTIAL')),
    payload TEXT NOT NULL,
    payload_digest TEXT NOT NULL,
    reported_at TEXT NOT NULL,
    received_at TEXT NOT NULL,
    PRIMARY KEY(report_id),
    UNIQUE(work_id, source, report_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS usage_reports_work ON usage_reports(work_id, reported_at);
  CREATE INDEX IF NOT EXISTS usage_reports_project ON usage_reports(project_id, received_at);
`;

/** 旧形状一行的列值；可空列给 null。 */
type LegacyRow = Record<string, string | null>;

/** 一行旧形状数据；patch 覆盖需变化的字段。 */
const legacyRow = (patch: LegacyRow = {}): LegacyRow => ({
  report_id: 'report-1',
  tenant_id: 'tenant-1',
  project_id: 'project-1',
  work_id: 'work-1',
  run_id: 'run-1',
  source: 'worker-receipt',
  role_id: 'role-a',
  model_id: 'model-a',
  model_version: '2026-01',
  completeness: 'COMPLETE',
  payload: '{"metrics":{"tokens":{"input":10,"output":20}}}',
  payload_digest: 'digest-1',
  reported_at: '2026-01-01T00:00:00.000Z',
  received_at: '2026-01-01T00:00:01.000Z',
  ...patch,
});

/** 按旧形状建表并插入三行，其中一行可空列为 NULL。 */
const openLegacyDb = (): DatabaseSync => {
  const db = new DatabaseSync(':memory:');
  db.exec(LEGACY_DDL);
  const insert = db.prepare(
    `INSERT INTO usage_reports(report_id,tenant_id,project_id,work_id,run_id,source,role_id,
       model_id,model_version,completeness,payload,payload_digest,reported_at,received_at)
     VALUES(:report_id,:tenant_id,:project_id,:work_id,:run_id,:source,:role_id,
       :model_id,:model_version,:completeness,:payload,:payload_digest,:reported_at,:received_at)`,
  );
  insert.run(legacyRow());
  insert.run(legacyRow({
    report_id: 'report-2', work_id: 'work-2', run_id: null, role_id: null,
    model_id: null, model_version: null, completeness: 'PARTIAL',
    payload: '{}', payload_digest: 'digest-2',
  }));
  insert.run(legacyRow({
    report_id: 'report-3', work_id: 'work-1', source: 'worker-ack',
    payload_digest: 'digest-3', reported_at: '2026-01-02T00:00:00.000Z',
  }));
  return db;
};

/** 主键列名，按 pk 序号排；只读。 */
const primaryKeyColumns = (db: DatabaseSync): string[] =>
  (db.prepare('PRAGMA table_info(usage_reports)').all() as Array<{ name: string; pk: number }>)
    .filter((column) => Number(column.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((column) => String(column.name));

/** 全表按 report_id 升序读出；只读。 */
const allRows = (db: DatabaseSync): Array<Record<string, unknown>> =>
  db.prepare('SELECT * FROM usage_reports ORDER BY report_id').all() as Array<Record<string, unknown>>;

test('旧单列主键表被重建为复合主键，三行逐字段保留', () => {
  const db = openLegacyDb();
  try {
    assert.equal(usageReportsShapeOf(db), 'LEGACY');
    const before = allRows(db);

    assert.equal(migrateUsageReportsPrimaryKey(db), true);

    assert.equal(usageReportsShapeOf(db), 'COMPOSITE');
    assert.deepEqual(primaryKeyColumns(db), ['work_id', 'source', 'report_id']);
    assert.deepEqual(allRows(db), before);
    assert.equal(allRows(db).length, 3);
    // 两条查询索引照 DDL 重建在新表上。
    assert.deepEqual(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='usage_reports' AND name LIKE 'usage_reports_%'")
        .all() as Array<{ name: string }>).map((index) => String(index.name)).sort(),
      ['usage_reports_project', 'usage_reports_work'],
    );
    // 重建的中间表不留在库里。
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name='usage_reports_pre_composite'").get()?.count,
      0,
    );
  } finally {
    db.close();
  }
});

test('apply 在旧形状库上完成重建，再跑一次不重建', () => {
  const db = openLegacyDb();
  try {
    const before = allRows(db);
    applyUsageReportSchema(db);
    assert.equal(usageReportsShapeOf(db), 'COMPOSITE');
    assert.deepEqual(allRows(db), before);

    // 已迁移的库：迁移函数报告没做事，apply 也不改数据。
    assert.equal(migrateUsageReportsPrimaryKey(db), false);
    applyUsageReportSchema(db);
    assert.equal(migrateUsageReportsPrimaryKey(db), false);
    assert.deepEqual(allRows(db), before);
  } finally {
    db.close();
  }
});

test('全新内存库跑两次 apply：表存在且两次都不触发迁移', () => {
  const db = new DatabaseSync(':memory:');
  try {
    assert.equal(usageReportsShapeOf(db), 'MISSING');
    assert.equal(migrateUsageReportsPrimaryKey(db), false);
    applyUsageReportSchema(db);
    assert.equal(usageReportsShapeOf(db), 'COMPOSITE');
    assert.equal(migrateUsageReportsPrimaryKey(db), false);
    applyUsageReportSchema(db);
    assert.equal(migrateUsageReportsPrimaryKey(db), false);
    assert.equal(primaryKeyColumns(db).length, 3);
  } finally {
    db.close();
  }
});

test('复合主键拒绝重复键，不同 Work 下同一 report_id 各自入库', () => {
  const db = openLegacyDb();
  try {
    applyUsageReportSchema(db);
    const insert = (workId: string, source: string): void => {
      db.prepare(
        `INSERT INTO usage_reports(report_id,tenant_id,project_id,work_id,source,completeness,
           payload,payload_digest,reported_at,received_at)
         VALUES('report-1','tenant-1','project-1',?,?,'COMPLETE','{}','digest-x',
           '2026-01-03T00:00:00.000Z','2026-01-03T00:00:01.000Z')`,
      ).run(workId, source);
    };

    assert.throws(() => insert('work-1', 'worker-receipt'), /UNIQUE|PRIMARY KEY|constraint/i);
    insert('work-2', 'worker-receipt');
    insert('work-1', 'worker-ack');
    assert.equal(allRows(db).length, 5);
  } finally {
    db.close();
  }
});
