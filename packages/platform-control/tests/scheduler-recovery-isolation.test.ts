/** EL06f 恢复阶段谱系冲突隔离（非 PG，显式源码测试）：枚举阶段只隔离明确 SCHEDULER_SCOPE_KEY_CONFLICT，
 *  按 job 计数并给脱敏结构化记录（不静默、不跨域），坏 job 不占 limit 不饿死正常项；单项操作严格拒；
 *  数据库等非预期异常上抛；历史前缀只按同域可证编码解码，合法 raw 明确保留不混用。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PgSchedulerProgressStore,
  schedulerScopedPhysicalKey,
  type RecoveryIsolationRecord,
  type RecoveryIsolationSink,
  type SchedulerScope,
} from '../src/pg/store/scheduler-progress.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  consumeRecoveredProgressJobs,
  type RecoverableProgressStore,
} from '../src/scheduling/progress-resume.js';
import { reclaimExpiredLeasesAcrossScopes } from '../src/scheduling/progress-recovery-store.js';
import {
  createSchedulerProgressWiring,
  reclaimExpiredProgressLeases,
} from '../src/scheduling/progress-wiring.js';
import type { SchedulerProgressBridge } from '../src/scheduling/progress-dispatch.js';
import { RunScheduler } from '../src/scheduler.js';
import type { PlatformControlService } from '../src/service.js';
import type { Principal } from '../src/policy.js';

interface FakeJobRow {
  tenant_id: string; project_id: string; job_id: string; step_id: string | null;
  state: string; lease_owner: string | null; lease_epoch: number; lease_expires_at_ms: number;
  lease_ttl_ms: number; lease_takeover_count: number; heartbeat_at: string | null;
  progress_seq: number; progress_digest: string | null; artifact_digest: string | null;
  contribution_count: number; attempt_count: number; next_attempt_at: string | null;
  dead_letter_reason: string | null; created_at: string; updated_at: string;
}

interface FakeAttemptRow {
  tenant_id: string; project_id: string; job_id: string; attempt: number;
  idempotency_key: string; failed_at: string | null; dead_lettered: boolean | string;
}

const jobRow = (scope: SchedulerScope, jobId: string, overrides: Partial<FakeJobRow> = {}): FakeJobRow => ({
  tenant_id: scope.tenantId, project_id: scope.projectId, job_id: jobId, step_id: null,
  state: 'QUEUED', lease_owner: null, lease_epoch: 1, lease_expires_at_ms: 0, lease_ttl_ms: 30_000,
  lease_takeover_count: 0, heartbeat_at: null, progress_seq: 0, progress_digest: null, artifact_digest: null,
  contribution_count: 0, attempt_count: 1, next_attempt_at: null, dead_letter_reason: null,
  created_at: '2026-12-23T00:00:00.000Z', updated_at: '2026-12-23T00:00:00.000Z', ...overrides,
});

const attemptRow = (
  scope: SchedulerScope, jobId: string, attempt: number, key: string, overrides: Partial<FakeAttemptRow> = {},
): FakeAttemptRow => ({
  tenant_id: scope.tenantId, project_id: scope.projectId, job_id: jobId, attempt,
  idempotency_key: key, failed_at: null, dead_lettered: false, ...overrides,
});

/** 最小投影连接替身：只覆盖恢复枚举/回收/单项认领用到的 SQL，WHERE 语义按本域 tenant/project + job IN 过滤；
 *  transaction 提供快照回滚语义，便于断言非冲突异常时整事务回滚。 */
class FakeDb {
  readonly jobs: FakeJobRow[] = [];
  readonly attempts: FakeAttemptRow[] = [];
  readonly jobWrites: string[] = [];
  failAttemptQueriesWith: Error | null = null;
  failAttemptQueriesAfter: number | null = null;
  /** EL06i：模拟持锁后并发变更使回收 UPDATE 未命中（changes=0），验证抛错回滚。 */
  missUpdateFor: string | null = null;
  private attemptQueries = 0;

  private attemptRows(params: unknown[]): FakeAttemptRow[] {
    this.attemptQueries += 1;
    if (this.failAttemptQueriesWith !== null
      && (this.failAttemptQueriesAfter === null || this.attemptQueries > this.failAttemptQueriesAfter)) {
      throw this.failAttemptQueriesWith;
    }
    const [tenantId, projectId, ...keys] = params;
    return this.attempts.filter((row) => row.tenant_id === tenantId && row.project_id === projectId
      && keys.includes(row.job_id));
  }

  prepare(sql: string) {
    return {
      all: (...params: unknown[]): Array<Record<string, unknown>> => this.all(sql, params),
      get: (...params: unknown[]): Record<string, unknown> | undefined => this.all(sql, params)[0],
      run: (...params: unknown[]): { changes: number } => this.run(sql, params),
    };
  }

  private run(sql: string, params: unknown[]): { changes: number } {
    if (sql.includes('UPDATE scheduler_jobs SET lease_owner=NULL, lease_epoch=?')) {
      const [newEpoch, takeoverCount, nextAttemptAt, updatedAt, tenantId, projectId, jobId, expectedEpoch] = params;
      const job = this.jobs.find((row) => row.tenant_id === tenantId && row.project_id === projectId
        && row.job_id === jobId && row.lease_epoch === Number(expectedEpoch));
      if (job === undefined) return { changes: 0 };
      if (this.missUpdateFor === String(jobId)) return { changes: 0 };
      this.jobWrites.push(String(jobId));
      job.lease_owner = null;
      job.lease_epoch = Number(newEpoch);
      job.lease_expires_at_ms = 0;
      job.lease_takeover_count = Number(takeoverCount);
      job.state = 'QUEUED';
      job.next_attempt_at = String(nextAttemptAt);
      job.updated_at = String(updatedAt);
      return { changes: 1 };
    }
    return { changes: 0 };
  }

  private all(sql: string, params: unknown[]): Array<Record<string, unknown>> {
    if (sql.includes('FROM scheduler_job_attempts')) {
      const rows = this.attemptRows(params);
      if (sql.includes('DISTINCT job_id AS physical_id')) {
        const distinct = new Map<string, Record<string, unknown>>();
        for (const row of rows) distinct.set(row.job_id, { physical_id: row.job_id });
        return [...distinct.values()];
      }
      if (sql.includes('failed_at IS NULL')) {
        return rows
          .filter((row) => row.failed_at === null && !(row.dead_lettered === true || String(row.dead_lettered) === 'true'))
          .sort((a, b) => b.attempt - a.attempt)
          .map((row) => ({ idempotency_key: row.idempotency_key }));
      }
      return rows.map((row) => ({ ...row }));
    }
    if (sql.includes('FROM scheduler_jobs')) {
      if (sql.includes('FOR UPDATE')) {
        if (sql.includes('lease_owner IS NOT NULL')) {
          const [tenantId, projectId, nowMs] = params;
          return this.jobs
            .filter((row) => row.tenant_id === tenantId && row.project_id === projectId && row.lease_owner !== null
              && row.lease_expires_at_ms <= Number(nowMs) && (row.state === 'QUEUED' || row.state === 'RUNNING'))
            .sort((a, b) => (a.job_id < b.job_id ? -1 : a.job_id > b.job_id ? 1 : 0))
            .map((row) => ({ ...row }));
        }
        const [tenantId, projectId, jobId] = params;
        const found = this.jobs.find((row) => row.tenant_id === tenantId && row.project_id === projectId && row.job_id === jobId);
        return found === undefined ? [] : [{ ...found }];
      }
      if (sql.includes('SELECT DISTINCT tenant_id, project_id')) {
        const nowMs = Number(params[0]);
        const seen = new Set<string>();
        const out: Array<Record<string, unknown>> = [];
        for (const row of this.jobs) {
          if ((row.state !== 'QUEUED' && row.state !== 'RUNNING')
            || row.lease_owner === null || row.lease_expires_at_ms > nowMs) continue;
          const token = `${row.tenant_id}/${row.project_id}`;
          if (seen.has(token)) continue;
          seen.add(token);
          out.push({ tenant_id: row.tenant_id, project_id: row.project_id });
        }
        return out;
      }
      if (sql.includes('SELECT tenant_id, project_id, job_id FROM scheduler_jobs')) {
        const nowIso = String(params[0]);
        return this.jobs
          .filter((row) => row.state === 'QUEUED' && row.lease_owner === null
            && (row.next_attempt_at === null || row.next_attempt_at <= nowIso))
          .map((row) => ({ tenant_id: row.tenant_id, project_id: row.project_id, job_id: row.job_id }));
      }
      const [tenantId, projectId, nowIso] = params;
      return this.jobs
        .filter((row) => row.tenant_id === tenantId && row.project_id === projectId && row.state === 'QUEUED'
          && row.lease_owner === null && (row.next_attempt_at === null || row.next_attempt_at <= String(nowIso)))
        .map((row) => ({ ...row }));
    }
    return [];
  }

  transaction<T>(action: () => T): T {
    const jobsSnapshot = this.jobs.map((row) => ({ ...row }));
    const attemptsSnapshot = this.attempts.map((row) => ({ ...row }));
    try {
      return action();
    } catch (error) {
      this.jobs.splice(0, this.jobs.length, ...jobsSnapshot);
      this.attempts.splice(0, this.attempts.length, ...attemptsSnapshot);
      throw error;
    }
  }
}

const SCOPE_A: SchedulerScope = { tenantId: 'tenant-a', projectId: 'proj-a' };
const SCOPE_B: SchedulerScope = { tenantId: 'tenant-b', projectId: 'proj-b' };

const storeOf = (db: FakeDb): PgSchedulerProgressStore =>
  new PgSchedulerProgressStore(db as unknown as PgConnection, { now: () => 1_000_000 });

test('EL06f 单域多任务：只隔离明确谱系冲突 job，按 job 计数与脱敏记录，坏 job 不占 limit 不饿死正常项', async () => {
  const db = new FakeDb();
  db.jobs.push(jobRow(SCOPE_A, 'a-conflict'), jobRow(SCOPE_A, 'b-healthy'));
  db.attempts.push(
    attemptRow(SCOPE_A, 'a-conflict', 1, 'raw-k'),
    attemptRow(SCOPE_A, schedulerScopedPhysicalKey(SCOPE_A, 'a-conflict'), 2, 'scoped-k'),
    attemptRow(SCOPE_A, 'b-healthy', 1, 'healthy-k'),
  );
  const store = storeOf(db);
  const records: RecoveryIsolationRecord[] = [];
  const jobs = store.listRecoverableJobs(SCOPE_A, (record) => records.push(record));
  assert.deepEqual(jobs.map((job) => [job.jobId, job.unfinishedAttemptKey]), [['b-healthy', 'healthy-k']]);
  assert.deepEqual(records, [{
    stage: 'listRecoverableJobs', tenantId: 'tenant-a', projectId: 'proj-a', jobId: 'a-conflict',
    errorCode: 'SCHEDULER_SCOPE_KEY_CONFLICT',
  }]);
  assert.deepEqual(Object.keys(records[0]!).sort(), ['errorCode', 'jobId', 'projectId', 'stage', 'tenantId'], '脱敏结构化记录字段固定');
  const dispatched: string[] = [];
  const wrapper: RecoverableProgressStore = {
    listRecoverableScopes: (sink) => store.listRecoverableScopes(sink),
    listRecoverableJobs: (target, sink) => store.listRecoverableJobs(target, sink),
    claimRecoverableJob: (_target, jobId, input) => ({ outcome: 'CLAIMED', jobId, owner: input.owner, leaseEpoch: 2 }),
    releaseRecoverableClaim: () => true,
    reportTerminal: () => undefined,
    deferRecoveredJob: () => ({ outcome: 'RETRY_SCHEDULED' }),
  };
  const summary = await consumeRecoveredProgressJobs({
    store: wrapper,
    reconcileAndRedispatch: async ({ jobId }) => { dispatched.push(jobId); return { kind: 'DISPATCHED' }; },
    owner: 'resume-1',
    limitPerScope: 1,
  });
  assert.deepEqual(dispatched, ['b-healthy'], '正常项在 limitPerScope=1 下仍被消费，坏 job 不占配额');
  assert.equal(summary.dispatched, 1);
  assert.equal(summary.isolationErrors, 2, '作用域枚举与 job 枚举各记录一次冲突');
  assert.equal(summary.isolationRecords.every((record) => record.jobId === 'a-conflict'
    && record.errorCode === 'SCHEDULER_SCOPE_KEY_CONFLICT'), true);
});

test('EL06f 多域冲突：A 域冲突只跳过该 job，不阻断同域其他 job 与其他域，记录不跨域', () => {
  const db = new FakeDb();
  db.jobs.push(jobRow(SCOPE_A, 'a-conflict'), jobRow(SCOPE_A, 'a-ok'), jobRow(SCOPE_B, 'b-ok'));
  db.attempts.push(
    attemptRow(SCOPE_A, 'a-conflict', 1, 'raw-a'),
    attemptRow(SCOPE_A, schedulerScopedPhysicalKey(SCOPE_A, 'a-conflict'), 2, 'scoped-a'),
    attemptRow(SCOPE_A, 'a-ok', 1, 'ok-a'),
    attemptRow(SCOPE_B, 'b-ok', 1, 'ok-b'),
  );
  const store = storeOf(db);
  const records: RecoveryIsolationRecord[] = [];
  assert.deepEqual(store.listRecoverableScopes((record) => records.push(record)), [SCOPE_A, SCOPE_B]);
  assert.deepEqual(records.map((record) => [record.stage, record.tenantId, record.projectId, record.jobId]), [
    ['listRecoverableScopes', 'tenant-a', 'proj-a', 'a-conflict'],
  ]);
  assert.deepEqual(
    store.listRecoverableJobs(SCOPE_A, (record) => records.push(record))
      .map((job) => [job.jobId, job.unfinishedAttemptKey]),
    [['a-ok', 'ok-a']],
  );
  assert.deepEqual(
    store.listRecoverableJobs(SCOPE_B, (record) => records.push(record))
      .map((job) => [job.jobId, job.unfinishedAttemptKey]),
    [['b-ok', 'ok-b']],
  );
  assert.equal(records.some((record) => record.tenantId === 'tenant-b'), false, 'B 域无冲突且不串 A 域记录');
  assert.equal(records.filter((record) => record.jobId === 'a-conflict').length, 2);
});

test('EL06f 非冲突异常反例：DB 等非预期异常上抛，不按隔离吞掉、不产出隔离记录', async () => {
  const db = new FakeDb();
  db.jobs.push(jobRow(SCOPE_A, 'job-db'));
  db.attempts.push(attemptRow(SCOPE_A, 'job-db', 1, 'k-db'));
  const store = storeOf(db);
  db.failAttemptQueriesWith = Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
  const records: RecoveryIsolationRecord[] = [];
  assert.throws(() => store.listRecoverableJobs(SCOPE_A, (record) => records.push(record)), /SQLITE_BUSY/);
  assert.throws(() => store.listRecoverableScopes((record) => records.push(record)), /SQLITE_BUSY/);
  assert.equal(records.length, 0, '非谱系冲突不得产出隔离记录');
  const failingClaimStore: RecoverableProgressStore = {
    listRecoverableScopes: () => [SCOPE_A],
    listRecoverableJobs: () => [{ jobId: 'job-db', nextAttemptAt: null }],
    claimRecoverableJob: () => { throw Object.assign(new Error('PG_CONNECT_FAILED'), { code: 'ECONNREFUSED' }); },
    releaseRecoverableClaim: () => true,
    reportTerminal: () => undefined,
    deferRecoveredJob: () => ({ outcome: 'RETRY_SCHEDULED' }),
  };
  await assert.rejects(
    consumeRecoveredProgressJobs({
      store: failingClaimStore,
      reconcileAndRedispatch: async () => ({ kind: 'DISPATCHED' }),
      owner: 'resume-db',
    }),
    /PG_CONNECT_FAILED/,
  );
});

test('EL06f 单项认领严格拒 + 消费端按 job 隔离认领冲突（不静默、不阻断正常 job）', async () => {
  const db = new FakeDb();
  db.jobs.push(jobRow(SCOPE_A, 'job-ambig'));
  db.attempts.push(
    attemptRow(SCOPE_A, 'job-ambig', 1, 'raw-c'),
    attemptRow(SCOPE_A, schedulerScopedPhysicalKey(SCOPE_A, 'job-ambig'), 2, 'scoped-c'),
  );
  const store = storeOf(db);
  assert.throws(
    () => store.claimRecoverableJob(SCOPE_A, 'job-ambig', { owner: 'resume-x' }),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_SCOPE_KEY_CONFLICT',
    '单项认领保留严格拒绝',
  );
  const mixedStore: RecoverableProgressStore = {
    listRecoverableScopes: () => [SCOPE_A],
    listRecoverableJobs: () => [
      { jobId: 'a-ambig', nextAttemptAt: null },
      { jobId: 'b-healthy', nextAttemptAt: null },
    ],
    claimRecoverableJob: (_target, jobId, input) => {
      if (jobId === 'a-ambig') return store.claimRecoverableJob(SCOPE_A, 'job-ambig', { owner: input.owner });
      return { outcome: 'CLAIMED', jobId, owner: input.owner, leaseEpoch: 3 };
    },
    releaseRecoverableClaim: () => true,
    reportTerminal: () => undefined,
    deferRecoveredJob: () => ({ outcome: 'RETRY_SCHEDULED' }),
  };
  const dispatched: string[] = [];
  const summary = await consumeRecoveredProgressJobs({
    store: mixedStore,
    reconcileAndRedispatch: async ({ jobId }) => { dispatched.push(jobId); return { kind: 'DISPATCHED' }; },
    owner: 'resume-x',
  });
  assert.deepEqual(dispatched, ['b-healthy']);
  assert.equal(summary.errors, 1);
  assert.equal(summary.isolationErrors, 1);
  assert.deepEqual(summary.isolationRecords, [{
    stage: 'claimRecoverableJob', tenantId: 'tenant-a', projectId: 'proj-a', jobId: 'a-ambig',
    errorCode: 'SCHEDULER_SCOPE_KEY_CONFLICT',
  }]);
});

test('EL06f 历史前缀兼容：跨域规范前缀/畸形前缀按合法 raw 保留，同域可证遮蔽按冲突拒，不混用', () => {
  const foreignCanonical = schedulerScopedPhysicalKey({ tenantId: 'tenant-x', projectId: 'proj-x' }, 'leaf');
  const malformedPrefix = 'el06d:v1:legacy-shape-job';
  const db = new FakeDb();
  db.jobs.push(jobRow(SCOPE_A, foreignCanonical), jobRow(SCOPE_A, malformedPrefix));
  db.attempts.push(attemptRow(SCOPE_A, foreignCanonical, 1, 'foreign-k'), attemptRow(SCOPE_A, malformedPrefix, 1, 'malformed-k'));
  const store = storeOf(db);
  const byId = new Map(store.listRecoverableJobs(SCOPE_A).map((job) => [job.jobId, job.unfinishedAttemptKey]));
  assert.equal(byId.get(foreignCanonical), 'foreign-k', '跨域规范前缀不按域化键解码成 leaf，按合法 raw 保留');
  assert.equal(byId.get(malformedPrefix), 'malformed-k');
  const shadowScope: SchedulerScope = { tenantId: 'tenant-shadow', projectId: 'proj-shadow' };
  const shadowRaw = schedulerScopedPhysicalKey(shadowScope, 'leaf');
  const shadowDb = new FakeDb();
  shadowDb.jobs.push(jobRow(shadowScope, shadowRaw));
  shadowDb.attempts.push(attemptRow(shadowScope, shadowRaw, 1, 'shadow-k'));
  const records: RecoveryIsolationRecord[] = [];
  const shadowJobs = storeOf(shadowDb).listRecoverableJobs(shadowScope, (record) => records.push(record));
  assert.deepEqual(shadowJobs, []);
  assert.deepEqual(records.map((record) => [record.jobId, record.errorCode]), [
    [shadowRaw, 'SCHEDULER_SCOPE_KEY_CONFLICT'],
  ], '同域规范形态被域化解释遮蔽时显式拒绝，不把疑义混用');
});

test('EL06g 过期租约混合顺序：同域坏 job 冲突只隔离不阻断正常回收，坏 job 零写且不跨域', () => {
  const db = new FakeDb();
  db.jobs.push(
    jobRow(SCOPE_A, 'a-healthy', { state: 'RUNNING', lease_owner: 'dead-a', lease_expires_at_ms: 500 }),
    jobRow(SCOPE_A, 'b-conflict', { state: 'RUNNING', lease_owner: 'dead-b', lease_expires_at_ms: 500 }),
    jobRow(SCOPE_A, 'c-healthy', { state: 'QUEUED', lease_owner: 'dead-c', lease_expires_at_ms: 500 }),
    jobRow(SCOPE_B, 'd-healthy', { state: 'RUNNING', lease_owner: 'dead-d', lease_expires_at_ms: 500 }),
  );
  db.attempts.push(
    attemptRow(SCOPE_A, 'a-healthy', 1, 'key-a'),
    attemptRow(SCOPE_A, 'b-conflict', 1, 'raw-b'),
    attemptRow(SCOPE_A, schedulerScopedPhysicalKey(SCOPE_A, 'b-conflict'), 2, 'scoped-b'),
    attemptRow(SCOPE_A, 'c-healthy', 1, 'key-c'),
    attemptRow(SCOPE_B, 'd-healthy', 1, 'key-d'),
  );
  const store = storeOf(db);
  const records: RecoveryIsolationRecord[] = [];
  const reclaimed = store.reclaimExpiredLeases(SCOPE_A, (record) => records.push(record));
  assert.deepEqual(reclaimed.map((entry) => [entry.jobId, entry.fromEpoch, entry.newEpoch, entry.unfinishedAttemptKey]), [
    ['a-healthy', 1, 2, 'key-a'],
    ['c-healthy', 1, 2, 'key-c'],
  ], '坏 job 位于混合顺序中不阻断前后正常过期租约回收');
  assert.deepEqual(records, [{
    stage: 'reclaimExpiredLeases', tenantId: 'tenant-a', projectId: 'proj-a', jobId: 'b-conflict',
    errorCode: 'SCHEDULER_SCOPE_KEY_CONFLICT',
  }]);
  const bad = db.jobs.find((job) => job.job_id === 'b-conflict')!;
  assert.equal(bad.lease_owner, 'dead-b', '冲突 job 零写：持有者不变');
  assert.equal(bad.lease_epoch, 1);
  assert.equal(bad.state, 'RUNNING');
  assert.equal(db.jobWrites.includes('b-conflict'), false, '冲突 job 未执行 UPDATE');
  const other = db.jobs.find((job) => job.job_id === 'd-healthy')!;
  assert.equal(other.lease_owner, 'dead-d', '跨域 job 不被本域回收触碰');
  assert.equal(other.lease_epoch, 1);
});

test('EL06g 仅坏 job 过期：回收返回空且只记冲突记录，不抛不写；消费入口透传同一 sink', async () => {
  const db = new FakeDb();
  db.jobs.push(jobRow(SCOPE_A, 'only-conflict', { state: 'RUNNING', lease_owner: 'dead', lease_expires_at_ms: 500 }));
  db.attempts.push(
    attemptRow(SCOPE_A, 'only-conflict', 1, 'raw-only'),
    attemptRow(SCOPE_A, schedulerScopedPhysicalKey(SCOPE_A, 'only-conflict'), 2, 'scoped-only'),
  );
  const store = storeOf(db);
  const records: RecoveryIsolationRecord[] = [];
  assert.deepEqual(store.reclaimExpiredLeases(SCOPE_A, (record) => records.push(record)), []);
  assert.deepEqual(records.map((record) => [record.stage, record.jobId]), [['reclaimExpiredLeases', 'only-conflict']]);
  assert.equal(db.jobWrites.length, 0);
  const bad = db.jobs[0]!;
  assert.equal(bad.lease_owner, 'dead');
  assert.equal(bad.lease_epoch, 1);
  const wrapper: RecoverableProgressStore = {
    listRecoverableScopes: (sink) => store.listRecoverableScopes(sink),
    reclaimExpiredLeases: (target, sink) => store.reclaimExpiredLeases(target, sink),
    listRecoverableJobs: (target, sink) => store.listRecoverableJobs(target, sink),
    claimRecoverableJob: () => ({ outcome: 'NOT_RECOVERABLE', jobId: 'x', reason: 'MISSING' }),
    releaseRecoverableClaim: () => true,
    reportTerminal: () => undefined,
    deferRecoveredJob: () => ({ outcome: 'RETRY_SCHEDULED' }),
  };
  const summary = await consumeRecoveredProgressJobs({
    store: wrapper,
    reconcileAndRedispatch: async () => ({ kind: 'DISPATCHED' }),
    owner: 'resume-g',
  });
  assert.equal(summary.reclaimed, 0);
  assert.equal(summary.isolationErrors, 1, 'reclaim 冲突进入 summary 隔离记录');
  assert.deepEqual(summary.isolationRecords.map((record) => [record.stage, record.jobId]), [
    ['reclaimExpiredLeases', 'only-conflict'],
  ]);
});

test('EL06g 跨域回收入口透传 sink：reclaimExpiredLeasesAcrossScopes 隔离坏 job 并保留 sink 记录', () => {
  const db = new FakeDb();
  db.jobs.push(
    jobRow(SCOPE_A, 'bad-exp', { state: 'RUNNING', lease_owner: 'dead-bad', lease_expires_at_ms: 500 }),
    jobRow(SCOPE_B, 'good-exp', { state: 'RUNNING', lease_owner: 'dead-good', lease_expires_at_ms: 500 }),
  );
  db.attempts.push(
    attemptRow(SCOPE_A, 'bad-exp', 1, 'raw-1'),
    attemptRow(SCOPE_A, schedulerScopedPhysicalKey(SCOPE_A, 'bad-exp'), 2, 'scoped-1'),
    attemptRow(SCOPE_B, 'good-exp', 1, 'key-b'),
  );
  const store = storeOf(db);
  const records: RecoveryIsolationRecord[] = [];
  const results = reclaimExpiredLeasesAcrossScopes(store, (record) => records.push(record));
  assert.deepEqual(results.map((entry) => [entry.scope.tenantId, entry.reclaimed.length]), [
    ['tenant-a', 0],
    ['tenant-b', 1],
  ]);
  assert.deepEqual(records.map((record) => [record.stage, record.tenantId, record.jobId]), [
    ['reclaimExpiredLeases', 'tenant-a', 'bad-exp'],
  ]);
});

test('EL06g 非冲突异常原样回滚上抛：回收事务内 DB 错误不被隔离吞掉，已写也回滚', () => {
  const db = new FakeDb();
  db.jobs.push(
    jobRow(SCOPE_A, 'a-healthy', { state: 'RUNNING', lease_owner: 'dead-a', lease_expires_at_ms: 500 }),
    jobRow(SCOPE_A, 'b-healthy', { state: 'RUNNING', lease_owner: 'dead-b', lease_expires_at_ms: 500 }),
  );
  db.attempts.push(attemptRow(SCOPE_A, 'a-healthy', 1, 'key-a'), attemptRow(SCOPE_A, 'b-healthy', 1, 'key-b'));
  const store = storeOf(db);
  db.failAttemptQueriesWith = Object.assign(new Error('SQLITE_IOERR: disk I/O error'), { code: 'SQLITE_IOERR' });
  db.failAttemptQueriesAfter = 1;
  const records: RecoveryIsolationRecord[] = [];
  assert.throws(() => store.reclaimExpiredLeases(SCOPE_A, (record) => records.push(record)), /SQLITE_IOERR/);
  assert.equal(records.length, 0, '非谱系冲突不得产出隔离记录');
  const healthy = db.jobs.find((job) => job.job_id === 'a-healthy')!;
  assert.equal(healthy.lease_owner, 'dead-a', '事务回滚：已更新行恢复原状');
  assert.equal(healthy.lease_epoch, 1);
  assert.equal(healthy.state, 'RUNNING');
});

test('EL06i V2 直连回收实际路径：显式 sink 混排隔离坏 job（零写跳过），好 job 继续回收且记录脱敏可追踪', () => {
  const db = new FakeDb();
  db.jobs.push(
    jobRow(SCOPE_A, 'a-healthy', { state: 'RUNNING', lease_owner: 'dead-a', lease_expires_at_ms: 500 }),
    jobRow(SCOPE_A, 'b-conflict', { state: 'RUNNING', lease_owner: 'dead-b', lease_expires_at_ms: 500 }),
    jobRow(SCOPE_A, 'c-healthy', { state: 'QUEUED', lease_owner: 'dead-c', lease_expires_at_ms: 500 }),
  );
  db.attempts.push(
    attemptRow(SCOPE_A, 'a-healthy', 1, 'key-a'),
    attemptRow(SCOPE_A, 'b-conflict', 1, 'raw-b'),
    attemptRow(SCOPE_A, schedulerScopedPhysicalKey(SCOPE_A, 'b-conflict'), 2, 'scoped-b'),
    attemptRow(SCOPE_A, 'c-healthy', 1, 'key-c'),
  );
  const wiring = createSchedulerProgressWiring({
    conn: db as unknown as PgConnection, scope: SCOPE_A, now: () => 1_000_000,
  });
  const records: RecoveryIsolationRecord[] = [];
  const outcome = reclaimExpiredProgressLeases(wiring.bridge, (record) => records.push(record));
  assert.deepEqual(outcome.scope, SCOPE_A);
  assert.deepEqual(outcome.reclaimed.map((entry) => [entry.jobId, entry.fromEpoch, entry.newEpoch]), [
    ['a-healthy', 1, 2],
    ['c-healthy', 1, 2],
  ], '坏 job 位于混排中不阻断前后正常过期租约回收');
  assert.deepEqual(records, [{
    stage: 'reclaimExpiredLeases', tenantId: 'tenant-a', projectId: 'proj-a', jobId: 'b-conflict',
    errorCode: 'SCHEDULER_SCOPE_KEY_CONFLICT',
  }]);
  assert.deepEqual(Object.keys(records[0]!).sort(), ['errorCode', 'jobId', 'projectId', 'stage', 'tenantId'], '沿用脱敏字段');
  const bad = db.jobs.find((job) => job.job_id === 'b-conflict')!;
  assert.equal(db.jobWrites.includes('b-conflict'), false, '坏 job 零写跳过');
  assert.equal(bad.lease_owner, 'dead-b');
  assert.equal(bad.lease_epoch, 1);
  assert.equal(bad.state, 'RUNNING');
});

test('EL06i V2 直连回收拍（scheduler tick）显式传 sink：坏 job 零写跳过、好 job 回收、隔离记录进 sink', async () => {
  const db = new FakeDb();
  db.jobs.push(
    jobRow(SCOPE_A, 'a-healthy', { state: 'RUNNING', lease_owner: 'dead-a', lease_expires_at_ms: 500 }),
    jobRow(SCOPE_A, 'b-conflict', { state: 'RUNNING', lease_owner: 'dead-b', lease_expires_at_ms: 500 }),
  );
  db.attempts.push(
    attemptRow(SCOPE_A, 'a-healthy', 1, 'key-a'),
    attemptRow(SCOPE_A, 'b-conflict', 1, 'raw-b'),
    attemptRow(SCOPE_A, schedulerScopedPhysicalKey(SCOPE_A, 'b-conflict'), 2, 'scoped-b'),
  );
  const wiring = createSchedulerProgressWiring({
    conn: db as unknown as PgConnection, scope: SCOPE_A, now: () => 1_000_000,
  });
  const records: RecoveryIsolationRecord[] = [];
  let sinkProvided = false;
  const bridge = {
    ...wiring.bridge,
    store: {
      reclaimExpiredLeases: (scope: SchedulerScope, onIsolation?: RecoveryIsolationSink) => {
        sinkProvided = typeof onIsolation === 'function';
        return wiring.store.reclaimExpiredLeases(scope, (record) => {
          records.push(record);
          onIsolation?.(record);
        });
      },
    },
  } as unknown as SchedulerProgressBridge;
  const service = {
    renewOpenLaunchLeases: () => undefined,
    reconcileExpiredLaunches: () => ({ reconciled: 0 }),
    pumpFormations: async () => ({ launched: 0, dispatched: 0 }),
    processRunCommands: async () => ({ claimed: 0 }),
    failClosedDeadBinds: async () => 0,
    advanceDecisionExpiry: () => ({ advanced: 0, expired: 0, unchanged: 0 }),
    dispatchOutbox: async () => ({ claimed: 0 }),
    replayKnowledgeUsage: async () => ({ claimed: 0, done: 0 }),
    drainKnowledgeCaptureOutbox: async () => ({ claimed: 0 }),
    drainKnowledgeValidation: async () => ({ claimed: 0 }),
    reconcileReleaseWithdrawals: async () => ({ pending: 0, reconciled: 0, backfilled: 0 }),
    publishRecallRequests: () => ({ claimed: 0 }),
  };
  const scheduler = new RunScheduler(
    service as unknown as PlatformControlService,
    1_000,
    {} as unknown as Principal,
    { schedulerProgress: bridge },
  );
  const previous = process.env.SCHEDULER_PROGRESS_V2;
  process.env.SCHEDULER_PROGRESS_V2 = 'true';
  try {
    await scheduler.tick();
  } finally {
    if (previous === undefined) delete process.env.SCHEDULER_PROGRESS_V2;
    else process.env.SCHEDULER_PROGRESS_V2 = previous;
  }
  assert.equal(sinkProvided, true, 'V2 直连回收拍必须向 store 显式传隔离 sink');
  assert.deepEqual(records, [{
    stage: 'reclaimExpiredLeases', tenantId: 'tenant-a', projectId: 'proj-a', jobId: 'b-conflict',
    errorCode: 'SCHEDULER_SCOPE_KEY_CONFLICT',
  }]);
  assert.equal(db.jobWrites.includes('b-conflict'), false, '坏 job 零写跳过');
  assert.equal(db.jobWrites.includes('a-healthy'), true, '好 job 继续回收');
  assert.equal(db.jobs.find((job) => job.job_id === 'a-healthy')?.lease_owner, null);
});

test('EL06i 写返回非 1 不得假成功：回收 UPDATE 未命中唯一行抛错并回滚本拍已写', () => {
  const db = new FakeDb();
  db.jobs.push(
    jobRow(SCOPE_A, 'a-healthy', { state: 'RUNNING', lease_owner: 'dead-a', lease_expires_at_ms: 500 }),
    jobRow(SCOPE_A, 'b-missed', { state: 'RUNNING', lease_owner: 'dead-b', lease_expires_at_ms: 500 }),
  );
  db.attempts.push(attemptRow(SCOPE_A, 'a-healthy', 1, 'key-a'), attemptRow(SCOPE_A, 'b-missed', 1, 'key-b'));
  db.missUpdateFor = 'b-missed';
  const store = storeOf(db);
  const records: RecoveryIsolationRecord[] = [];
  assert.throws(
    () => store.reclaimExpiredLeases(SCOPE_A, (record) => records.push(record)),
    (error: unknown) => (error as { code?: string }).code === 'SCHEDULER_RECLAIM_WRITE_MISSED',
  );
  const healthy = db.jobs.find((job) => job.job_id === 'a-healthy')!;
  assert.equal(healthy.lease_owner, 'dead-a', '抛错回滚：本拍已回收行恢复原状');
  assert.equal(healthy.lease_epoch, 1);
  assert.equal(healthy.state, 'RUNNING');
  assert.equal(records.length, 0);
});
