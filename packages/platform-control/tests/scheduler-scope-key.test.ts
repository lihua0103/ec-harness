/** EL-06d 域化物理键纯函数验收（非 PG，不连库）：版本保留前缀 + 分量编码防分隔符碰撞、
 *  解码不把物理键当原 ID、伪前缀逻辑 ID 往返、空域/畸形物理键显式拒绝（fail-closed）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PgSchedulerDeadLetterLedger,
  PgSchedulerOutboxDedupStore,
  SCHEDULER_SCOPE_KEY_PREFIX,
  decodeSchedulerRowLogicalId,
  decodeSchedulerScopedPhysicalKey,
  schedulerScopedPhysicalKey,
  type SchedulerScope,
} from '../src/pg/store/scheduler-progress.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const scope: SchedulerScope = { tenantId: 'tenant-a', projectId: 'proj-a' };
const codeOf = (error: unknown): string | undefined => (error as { code?: string }).code;

test('域化物理键：版本保留前缀 + 租户/项目/逻辑 ID，不同域不互相占键', () => {
  const scopeB: SchedulerScope = { tenantId: 'tenant-b', projectId: 'proj-a' };
  const scopeC: SchedulerScope = { tenantId: 'tenant-a', projectId: 'proj-b' };
  const key = schedulerScopedPhysicalKey(scope, 'job-1');
  assert.equal(SCHEDULER_SCOPE_KEY_PREFIX, 'el06d:v1:');
  assert.equal(key.startsWith(SCHEDULER_SCOPE_KEY_PREFIX), true);
  assert.equal(key, 'el06d:v1:tenant-a:proj-a:job-1');
  const keys = new Set([
    schedulerScopedPhysicalKey(scope, 'job-1'),
    schedulerScopedPhysicalKey(scope, 'job-2'),
    schedulerScopedPhysicalKey(scopeB, 'job-1'),
    schedulerScopedPhysicalKey(scopeC, 'job-1'),
  ]);
  assert.equal(keys.size, 4, '租户/项目/逻辑 ID 任一不同都必须得到不同物理键');
  assert.throws(
    () => schedulerScopedPhysicalKey({ tenantId: ' ', projectId: '' }, 'job-1'),
    (error: unknown) => codeOf(error) === 'SCHEDULER_SCOPE_INVALID',
  );
  assert.throws(
    () => schedulerScopedPhysicalKey(scope, '  '),
    (error: unknown) => codeOf(error) === 'SCHEDULER_INPUT_INVALID',
  );
});

test('分隔符碰撞防护：含 ":"/"%" 的分量编码后仍精确往返，且不同切分方式不碰撞', () => {
  const trickyScopes: SchedulerScope[] = [
    { tenantId: 'a:b', projectId: 'c' },
    { tenantId: 'a', projectId: 'b:c' },
    { tenantId: 'a:b', projectId: 'c:d' },
    { tenantId: 'tenant%3A', projectId: 'proj%3A' },
  ];
  for (const target of trickyScopes) {
    const logicalId = 'id:with:colon%and:parts';
    const key = schedulerScopedPhysicalKey(target, logicalId);
    assert.equal(key.startsWith(SCHEDULER_SCOPE_KEY_PREFIX), true);
    assert.equal((key.match(/:/g) ?? []).length, 4, '分隔符数量固定（前缀 2 + 分量间 2），分量内 ":" 必须编码');
    assert.deepEqual(decodeSchedulerScopedPhysicalKey(key), {
      tenantId: target.tenantId,
      projectId: target.projectId,
      id: logicalId,
    });
  }
  const left = schedulerScopedPhysicalKey({ tenantId: 'a', projectId: 'b:c' }, 'd');
  const right = schedulerScopedPhysicalKey({ tenantId: 'a:b', projectId: 'c' }, 'd');
  assert.notEqual(left, right, '租户/项目切分不同不得碰撞为同一物理键');
  assert.deepEqual(decodeSchedulerScopedPhysicalKey(left), { tenantId: 'a', projectId: 'b:c', id: 'd' });
  assert.deepEqual(decodeSchedulerScopedPhysicalKey(right), { tenantId: 'a:b', projectId: 'c', id: 'd' });
});

test('解码边界：非保留前缀返回 undefined（历史原始 ID）；畸形/非规范编码物理键显式拒绝', () => {
  assert.equal(decodeSchedulerScopedPhysicalKey('legacy-job-id'), undefined);
  assert.equal(decodeSchedulerScopedPhysicalKey('el06d:v2:t:p:id'), undefined);
  assert.equal(decodeSchedulerScopedPhysicalKey(''), undefined);
  assert.equal(decodeSchedulerScopedPhysicalKey(undefined), undefined);
  const malformed = [
    'el06d:v1:t:p',
    'el06d:v1:t:p:id:extra',
    'el06d:v1::p:id',
    'el06d:v1:t::id',
    'el06d:v1:t:p:',
    'el06d:v1:%ZZ:p:id',
    'el06d:v1:t:p:%2f',
    'el06d:v1:t:p:a b',
    'el06d:v1:%20t:p:id',
  ];
  for (const key of malformed) {
    assert.throws(
      () => decodeSchedulerScopedPhysicalKey(key),
      (error: unknown) => codeOf(error) === 'SCHEDULER_SCOPE_KEY_INVALID',
      `畸形物理键必须拒绝：${key}`,
    );
  }
});

test('物理键不冒充原 ID：伪前缀逻辑 ID 编码后往返还原，不被解成其尾部片段', () => {
  const pseudo = 'el06d:v1:tenant-a:proj-a:leaf';
  const key = schedulerScopedPhysicalKey(scope, pseudo);
  assert.notEqual(key, pseudo, '物理键不得等于逻辑 ID');
  const decoded = decodeSchedulerScopedPhysicalKey(key);
  assert.equal(decoded?.id, pseudo, '伪前缀逻辑 ID 不得被当作域化物理键解出 leaf');
  assert.equal(decoded?.tenantId, scope.tenantId);
  assert.equal(decoded?.projectId, scope.projectId);
  const rawLooksLikeKey = 'el06d:v1:tenant-a:proj-a:legacy-leaf';
  const parsed = decodeSchedulerScopedPhysicalKey(rawLooksLikeKey);
  assert.equal(parsed?.id, 'legacy-leaf');
  assert.notEqual(parsed?.id, rawLooksLikeKey, '形似物理键的历史原始键与其解码值不同，调用方据此按歧义拒绝');
});

test('历史恰似前缀键：非规范/跨域前缀形态按原始 ID 兜底，不阻断读取；空域仍拒绝', () => {
  assert.equal(decodeSchedulerRowLogicalId('legacy-job', 't-1', 'p-1'), 'legacy-job');
  assert.equal(
    decodeSchedulerRowLogicalId(schedulerScopedPhysicalKey(scope, 'job-1'), scope.tenantId, scope.projectId),
    'job-1',
  );
  const malformedPrefix = 'el06d:v1:legacy-shape-job';
  assert.equal(decodeSchedulerRowLogicalId(malformedPrefix, scope.tenantId, scope.projectId), malformedPrefix);
  const foreignShape = schedulerScopedPhysicalKey({ tenantId: 'tenant-x', projectId: 'proj-x' }, 'leaf');
  assert.equal(decodeSchedulerRowLogicalId(foreignShape, scope.tenantId, scope.projectId), foreignShape);
  assert.throws(
    () => decodeSchedulerRowLogicalId('job-1', '', 'p-1'),
    (error: unknown) => codeOf(error) === 'SCHEDULER_SCOPE_KEY_INVALID',
  );
  assert.throws(
    () => decodeSchedulerRowLogicalId('  ', scope.tenantId, scope.projectId),
    (error: unknown) => codeOf(error) === 'SCHEDULER_SCOPE_KEY_INVALID',
  );
});

type FakeRow = Record<string, unknown>;

/** 极简投影替身：只返回 SQL SELECT 列表里列出的列（模拟真实 PG 返回列），WHERE 只支持 =? 与 IN (?,?) 等值谓词。 */
const createProjectionConn = (tables: Record<string, FakeRow[]>): PgConnection => {
  const whereFilter = (sql: string, rows: FakeRow[], params: unknown[]): FakeRow[] => {
    const whereIndex = sql.search(/\bWHERE\b/i);
    if (whereIndex < 0) return rows;
    let clause = sql.slice(whereIndex);
    const tail = clause.search(/\b(ORDER BY|LIMIT)\b/i);
    if (tail >= 0) clause = clause.slice(0, tail);
    const predicates: Array<{ column: string; kind: 'eq' | 'in' }> = [];
    const pattern = /([a-z_][a-z0-9_]*)\s*(?:=\s*\?|IN\s*\(\?,\?\))/gi;
    for (let match = pattern.exec(clause); match !== null; match = pattern.exec(clause)) {
      predicates.push({ column: match[1]!, kind: match[0].includes('IN') ? 'in' : 'eq' });
    }
    let cursor = 0;
    let filtered = [...rows];
    for (const predicate of predicates) {
      if (predicate.kind === 'eq') {
        const expected = params[cursor];
        cursor += 1;
        filtered = filtered.filter((row) => row[predicate.column] === expected);
      } else {
        const expected = params.slice(cursor, cursor + 2);
        cursor += 2;
        filtered = filtered.filter((row) => expected.includes(row[predicate.column]));
      }
    }
    return filtered;
  };
  const project = (sql: string, row: FakeRow): FakeRow => {
    const selectIndex = sql.search(/\bSELECT\b/i);
    const fromIndex = sql.search(/\bFROM\b/i);
    const columns = sql.slice(selectIndex + 6, fromIndex).split(',').map((part) => part.trim()).filter((part) => part !== '');
    const projected: FakeRow = {};
    for (const column of columns) {
      const aliased = /^([a-z_][a-z0-9_]*)\s+AS\s+([a-z_][a-z0-9_]*)$/i.exec(column);
      if (aliased !== null) {
        projected[aliased[2]!] = row[aliased[1]!];
      } else if (/^[a-z_][a-z0-9_]*$/i.test(column)) {
        projected[column] = row[column];
      }
    }
    return projected;
  };
  const conn = {
    prepare: (sql: string) => {
      const table = /\bFROM\s+([a-z_][a-z0-9_]*)/i.exec(sql)?.[1] ?? '';
      const all = (...params: unknown[]): FakeRow[] => whereFilter(sql, tables[table] ?? [], params).map((row) => project(sql, row));
      return {
        all,
        get: (...params: unknown[]): FakeRow | undefined => all(...params)[0],
        run: (): { changes: number } => ({ changes: 0 }),
      };
    },
  };
  return conn as unknown as PgConnection;
};

test('非PG模拟真实返回列回读：outbox find 与死信 list 只拿到 SELECT 列仍还原逻辑 ID（防漏选列）', () => {
  const scopedEvt = schedulerScopedPhysicalKey(scope, 'evt-1');
  const legacyPrefixEvt = 'el06d:v1:legacy-shape-evt';
  const scopedJob = schedulerScopedPhysicalKey(scope, 'job-1');
  const legacyPrefixJob = 'el06d:v1:legacy-shape-job';
  const conn = createProjectionConn({
    scheduler_outbox_dedup: [
      {
        tenant_id: scope.tenantId, project_id: scope.projectId, event_id: scopedEvt, event_type: 'run.dispatch',
        aggregate_id: 'run-1', recorded_at: '2026-12-23T00:00:00.000Z', suppression_count: 2,
        last_suppressed_at: '2026-12-23T00:00:05.000Z',
      },
      {
        tenant_id: scope.tenantId, project_id: scope.projectId, event_id: legacyPrefixEvt, event_type: 'run.legacy',
        aggregate_id: null, recorded_at: '2026-12-23T00:00:01.000Z', suppression_count: 0, last_suppressed_at: null,
      },
    ],
    scheduler_dead_letters: [
      {
        tenant_id: scope.tenantId, project_id: scope.projectId, job_id: scopedJob, attempts: 2, reason_code: 'R1',
        first_failed_at: '2026-12-23T00:00:02.000Z', last_failed_at: '2026-12-23T00:00:02.000Z',
        status: 'PENDING_REPLAY', approved_by: null, replayed_at: null,
      },
      {
        tenant_id: scope.tenantId, project_id: scope.projectId, job_id: legacyPrefixJob, attempts: 1, reason_code: 'R2',
        first_failed_at: '2026-12-23T00:00:01.000Z', last_failed_at: '2026-12-23T00:00:01.000Z',
        status: 'PENDING_REPLAY', approved_by: null, replayed_at: null,
      },
    ],
  });
  const dedup = new PgSchedulerOutboxDedupStore(conn, scope);
  const found = dedup.outboxDedupFind('evt-1');
  assert.equal(found?.eventId, 'evt-1');
  assert.equal(found?.suppressionCount, 2);
  assert.equal(found?.lastSuppressedAt, '2026-12-23T00:00:05.000Z');
  assert.equal(dedup.outboxDedupFind(legacyPrefixEvt)?.eventId, legacyPrefixEvt);
  const rows = new PgSchedulerDeadLetterLedger(conn).listDeadLetters(scope);
  assert.deepEqual(rows.map((row) => row.jobId), [legacyPrefixJob, 'job-1']);
  assert.equal(rows[1]?.reasonCode, 'R1');
});
