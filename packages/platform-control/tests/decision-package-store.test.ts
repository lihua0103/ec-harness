import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformStore } from '../src/store.js';
import {
  decisionPackageDue,
  decisionPackageGet,
  decisionPackageInsert,
  decisionPackageListByRun,
  decisionPackageListForAssignee,
  decisionPackageListOpen,
  decisionPackageQuery,
  decisionPackageSave,
  type DecisionPackageRecord,
} from '../src/decision-package-store.js';

const packageRecord = (packageId: string, patch: Partial<DecisionPackageRecord> = {}): DecisionPackageRecord => ({
  packageId,
  runId: 'run-1',
  workId: 'work-1',
  scenarioId: 'scenario.a',
  subject: 'runtime.upgrade',
  status: 'PENDING',
  level: 2,
  validUntil: '2026-01-02T00:00:00.000Z',
  document: '{"kind":"runtime.upgrade"}',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...patch,
});

test('a decision package round-trips with null work and null validity kept null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-package-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        decisionPackageInsert(db, packageRecord('pkg-1', { workId: null, validUntil: null, level: 3 }));
        const read = decisionPackageGet(db, 'pkg-1');
        assert.deepEqual(read, packageRecord('pkg-1', { workId: null, validUntil: null, level: 3 }));
        assert.equal(decisionPackageGet(db, 'pkg-missing'), undefined);
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saving a decision package updates the mutable columns and reports a missing row as false', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-package-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        assert.equal(decisionPackageSave(db, packageRecord('pkg-missing')), false);
        assert.equal(decisionPackageGet(db, 'pkg-missing'), undefined);

        decisionPackageInsert(db, packageRecord('pkg-2'));
        const changed = packageRecord('pkg-2', {
          status: 'DECIDED',
          level: 4,
          validUntil: '2026-01-03T00:00:00.000Z',
          document: '{"kind":"runtime.upgrade","approved":true}',
          updatedAt: '2026-01-02T00:00:00.000Z',
        });
        assert.equal(decisionPackageSave(db, changed), true);
        assert.deepEqual(decisionPackageGet(db, 'pkg-2'), changed);
        // 只整体更新可变列：run_id / subject / created_at 保持插入时的值。
        const untouched = decisionPackageGet(db, 'pkg-2');
        assert.equal(untouched?.runId, 'run-1');
        assert.equal(untouched?.subject, 'runtime.upgrade');
        assert.equal(untouched?.createdAt, '2026-01-01T00:00:00.000Z');
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the due query returns only expired open packages in valid_until order and honours limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-package-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        const now = '2026-01-05T00:00:00.000Z';
        decisionPackageInsert(db, packageRecord('pkg-late', { validUntil: '2026-01-04T00:00:00.000Z' }));
        decisionPackageInsert(db, packageRecord('pkg-early', {
          status: 'ESCALATED', validUntil: '2026-01-02T00:00:00.000Z',
        }));
        // 已决、已过期、未到期、不设到期都不进到期结果。
        decisionPackageInsert(db, packageRecord('pkg-decided', {
          status: 'DECIDED', validUntil: '2026-01-01T00:00:00.000Z',
        }));
        decisionPackageInsert(db, packageRecord('pkg-expired', {
          status: 'EXPIRED', validUntil: '2026-01-01T00:00:00.000Z',
        }));
        decisionPackageInsert(db, packageRecord('pkg-future', { validUntil: '2026-01-06T00:00:00.000Z' }));
        decisionPackageInsert(db, packageRecord('pkg-open-ended', { validUntil: null }));

        assert.deepEqual(decisionPackageDue(db, now, 10).map((row) => row.packageId), ['pkg-early', 'pkg-late']);
        assert.deepEqual(decisionPackageDue(db, now, 1).map((row) => row.packageId), ['pkg-early']);
        // 到期边界是闭区间：valid_until 恰等于 now 也算到期。
        assert.deepEqual(
          decisionPackageDue(db, '2026-01-04T00:00:00.000Z', 10).map((row) => row.packageId),
          ['pkg-early', 'pkg-late'],
        );
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run listing filters by run while open listing returns only pending and escalated packages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-package-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        decisionPackageInsert(db, packageRecord('pkg-1', { createdAt: '2026-01-01T00:00:00.000Z' }));
        decisionPackageInsert(db, packageRecord('pkg-2', {
          runId: 'run-2', status: 'ESCALATED', createdAt: '2026-01-03T00:00:00.000Z',
        }));
        decisionPackageInsert(db, packageRecord('pkg-3', {
          runId: 'run-2', status: 'WITHDRAWN', createdAt: '2026-01-02T00:00:00.000Z',
        }));

        assert.deepEqual(decisionPackageListByRun(db, 'run-2').map((row) => row.packageId), ['pkg-3', 'pkg-2']);
        assert.deepEqual(decisionPackageListByRun(db, 'run-missing'), []);
        // 跨 Run 按 created_at 升序，只留未决。
        assert.deepEqual(decisionPackageListOpen(db).map((row) => row.packageId), ['pkg-1', 'pkg-2']);
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 带候选人数组的决定包：document 里 routing.assignees 是查询读口唯一认的候选人来源。 */
const packageWithAssignees = (
  packageId: string,
  assignees: string[],
  patch: Partial<DecisionPackageRecord> = {},
): DecisionPackageRecord => packageRecord(packageId, {
  document: JSON.stringify({ kind: 'runtime.upgrade', routing: { postId: 'post-x', level: 2, assignees } }),
  ...patch,
});

/** 查询读口的固定样本：6 个包覆盖 5 种状态、2 个 Run、2 个工作，含一人多包与一包多人。 */
const seedQueryFixture = (db: DatabaseSync): void => {
  decisionPackageInsert(db, packageWithAssignees('pkg-a', ['u1', 'u2'], {
    runId: 'run-1', workId: 'work-1', status: 'PENDING',
    validUntil: '2026-01-10T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
  }));
  decisionPackageInsert(db, packageWithAssignees('pkg-b', ['u2'], {
    runId: 'run-1', workId: 'work-2', status: 'ESCALATED',
    validUntil: '2026-01-05T00:00:00.000Z', createdAt: '2026-01-02T00:00:00.000Z',
  }));
  decisionPackageInsert(db, packageWithAssignees('pkg-c', ['u1'], {
    runId: 'run-2', workId: 'work-1', status: 'DECIDED',
    validUntil: '2026-01-20T00:00:00.000Z', createdAt: '2026-01-03T00:00:00.000Z',
  }));
  decisionPackageInsert(db, packageWithAssignees('pkg-d', ['u3'], {
    runId: 'run-2', workId: 'work-1', status: 'EXPIRED',
    validUntil: '2026-01-06T00:00:00.000Z', createdAt: '2026-01-04T00:00:00.000Z',
  }));
  decisionPackageInsert(db, packageWithAssignees('pkg-e', [], {
    runId: 'run-1', workId: 'work-1', status: 'WITHDRAWN',
    validUntil: null, createdAt: '2026-01-05T00:00:00.000Z',
  }));
  decisionPackageInsert(db, packageWithAssignees('pkg-f', ['u2', 'u3'], {
    runId: 'run-2', workId: 'work-2', status: 'PENDING',
    validUntil: '2026-01-08T00:00:00.000Z', createdAt: '2026-01-06T00:00:00.000Z',
  }));
};

test('the query filters by run, work, status and assignee with AND stacking and created_at DESC paging', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-package-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        seedQueryFixture(db);
        const ids = (query: Parameters<typeof decisionPackageQuery>[1]): string[] =>
          decisionPackageQuery(db, query).items.map((row) => row.packageId);
        const window = { limit: 10, offset: 0 };

        // 无条件：全部 6 条，created_at 降序、package_id 升序。
        const all = decisionPackageQuery(db, window);
        assert.equal(all.total, 6);
        assert.deepEqual(all.items.map((row) => row.packageId), ['pkg-f', 'pkg-e', 'pkg-d', 'pkg-c', 'pkg-b', 'pkg-a']);
        // 单条件。
        assert.deepEqual(ids({ runId: 'run-1', ...window }), ['pkg-e', 'pkg-b', 'pkg-a']);
        assert.deepEqual(ids({ workId: 'work-2', ...window }), ['pkg-f', 'pkg-b']);
        assert.deepEqual(ids({ status: 'DECIDED', ...window }), ['pkg-c']);
        assert.deepEqual(ids({ status: 'OPEN', ...window }), ['pkg-f', 'pkg-b', 'pkg-a']);
        // 一包多人：pkg-a 同时命中 u1 与 u2。
        assert.deepEqual(ids({ assignee: 'u1', ...window }), ['pkg-c', 'pkg-a']);
        assert.deepEqual(ids({ assignee: 'u2', ...window }), ['pkg-f', 'pkg-b', 'pkg-a']);
        // 两条件叠加。
        assert.deepEqual(ids({ runId: 'run-1', status: 'OPEN', ...window }), ['pkg-b', 'pkg-a']);
        assert.deepEqual(ids({ runId: 'run-2', workId: 'work-1', ...window }), ['pkg-d', 'pkg-c']);
        assert.deepEqual(ids({ runId: 'run-1', assignee: 'u2', ...window }), ['pkg-b', 'pkg-a']);
        // 条件互斥时命中为零，total 同步为 0。
        assert.deepEqual(decisionPackageQuery(db, { runId: 'run-1', workId: 'work-2', assignee: 'u1', ...window }),
          { items: [], total: 0 });
        // 分页：limit 2 翻三页，total 恒为过滤后的总数。
        const page1 = decisionPackageQuery(db, { limit: 2, offset: 0 });
        const page2 = decisionPackageQuery(db, { limit: 2, offset: 2 });
        const page3 = decisionPackageQuery(db, { limit: 2, offset: 4 });
        assert.equal(page1.total, 6);
        assert.equal(page2.total, 6);
        assert.equal(page3.total, 6);
        assert.deepEqual(page1.items.map((row) => row.packageId), ['pkg-f', 'pkg-e']);
        assert.deepEqual(page2.items.map((row) => row.packageId), ['pkg-d', 'pkg-c']);
        assert.deepEqual(page3.items.map((row) => row.packageId), ['pkg-b', 'pkg-a']);
        assert.deepEqual(decisionPackageQuery(db, { limit: 2, offset: 6 }), { items: [], total: 6 });
        // 当页行是完整行：document 原样带回。
        assert.equal(page1.items[0]?.document.includes('"u2","u3"'), true);
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the query rejects windows outside limit 1..200 and offset >= 0 with the offending field', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-package-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        seedQueryFixture(db);
        const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;
        const fieldOf = (error: unknown): string => String((error as Error).message);
        for (const limit of [0, 201, -1, 1.5, Number.NaN]) {
          assert.throws(() => decisionPackageQuery(db, { limit, offset: 0 }), (error) => {
            assert.equal(codeOf(error), 'DECISION_PACKAGE_QUERY_INVALID');
            assert.equal(fieldOf(error), 'limit');
            return true;
          });
        }
        for (const offset of [-1, 1.5, Number.NaN]) {
          assert.throws(() => decisionPackageQuery(db, { limit: 10, offset }), (error) => {
            assert.equal(codeOf(error), 'DECISION_PACKAGE_QUERY_INVALID');
            assert.equal(fieldOf(error), 'offset');
            return true;
          });
        }
        // 边界值合法：limit 1 与 200、offset 0 都放行。
        assert.equal(decisionPackageQuery(db, { limit: 1, offset: 0 }).items.length, 1);
        assert.equal(decisionPackageQuery(db, { limit: 200, offset: 0 }).items.length, 6);
        assert.throws(() => decisionPackageListForAssignee(db, 'u2', 0, 0), (error) => {
          assert.equal(codeOf(error), 'DECISION_PACKAGE_QUERY_INVALID');
          assert.equal(fieldOf(error), 'limit');
          return true;
        });
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the assignee queue keeps only open packages for that person in earliest-validity order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-package-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const db = new DatabaseSync(path, { allowExtension: false });
      try {
        seedQueryFixture(db);
        // 一人多包：u2 有 a/b/f 三个，其中已决/已过期/撤回的包不进队列。
        const queue = decisionPackageListForAssignee(db, 'u2', 10, 0);
        assert.equal(queue.total, 3);
        assert.deepEqual(queue.items.map((row) => row.packageId), ['pkg-b', 'pkg-f', 'pkg-a']);
        // u1 只有 pkg-a 未决；pkg-c 已决被排除。
        assert.deepEqual(decisionPackageListForAssignee(db, 'u1', 10, 0).items.map((row) => row.packageId), ['pkg-a']);
        // 没有待办的人与不存在的候选人返回空页而不是 undefined。
        assert.deepEqual(decisionPackageListForAssignee(db, 'u9', 10, 0), { items: [], total: 0 });
        // 分页与 total 语义和组合查询一致。
        const first = decisionPackageListForAssignee(db, 'u2', 2, 0);
        const second = decisionPackageListForAssignee(db, 'u2', 2, 2);
        assert.equal(first.total, 3);
        assert.deepEqual(first.items.map((row) => row.packageId), ['pkg-b', 'pkg-f']);
        assert.deepEqual(second.items.map((row) => row.packageId), ['pkg-a']);
      } finally {
        db.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

