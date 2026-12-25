/** DEC1C3D2B2B1 签发前受信制品定位器无库测试：内存连接（同步事务 + 真实行锁模拟）与真实解析
 *  （createExplicitDecisionScopeSources / createServerFinalReceiptSources /
 *  resolveAuditedArtifactRevision / resolveCurrentReviewAttempt）驱动真实
 *  locateTrustedIssuanceArtifact：
 *  - 正常定位输出真实审定 revision、sha、权威回执号与正式源 formationVersion；
 *  - 同 sha 异版（更高同 sha 版存在）拒绝，不用最大同 sha 冒充；
 *  - 跨 run / 跨域 / 缺行 / 错配 / 歧义一律 null（fail-closed），不泄域存在性；
 *  - 正式制品序列化锁 → 真实 run 行锁（FOR UPDATE）→ 锁后重解四域，锁后变化即拒；
 *  - 只读（写路径 run 即抛且零调用）；连接/存储/锁真实异常原样上抛；不连任何真实数据库。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  locateTrustedIssuanceArtifact,
  type TrustedIssuanceArtifactLock,
} from '../src/delivery/explicit-decision-artifact.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

type Row = Record<string, unknown>;

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);
const HEX_C = 'c'.repeat(64);

interface AttemptRow {
  attempt_id: string;
  tenant_id: string;
  project_id: string;
  artifact_id: string;
  formation_id: string;
  state: string;
  superseded_by_attempt_id: string | null;
  created_at: string;
}

interface RevisionRow {
  tenant_id: string;
  project_id: string;
  artifact_id: string;
  attempt_id: string;
  revision: number;
  artifact_sha256: string;
  receipt_id: string;
  receipt_type: string;
}

interface MemState {
  runs: Map<string, Row>;
  works: Map<string, Row>;
  stepAttempts: Row[];
  formations: Map<string, Row>;
  steps: Map<string, Row>;
  tenants: Map<string, string | undefined>;
  attempts: AttemptRow[];
  revisions: RevisionRow[];
}

interface MemEvent {
  tag: string;
  depth: number;
}

interface MemHooks {
  onSerialization?: (state: MemState) => void;
  onRunLock?: (state: MemState) => void;
  failOn?: (tag: string) => Error | undefined;
}

interface MemHarness {
  db: PgConnection;
  lock: TrustedIssuanceArtifactLock;
  events: MemEvent[];
  depthOf: () => number;
}

const tagOf = (sql: string): string => {
  if (sql.includes('FOR UPDATE')) return 'lock:runs';
  if (sql.includes('FROM runs')) return 'read:runs';
  if (sql.includes('FROM works')) return 'read:works';
  if (sql.includes('FROM formation_step_attempts')) return 'read:formation_step_attempts';
  if (sql.includes('FROM formations')) return 'read:formations';
  if (sql.includes('FROM formation_steps')) return 'read:formation_steps';
  if (sql.includes('FROM tenant_directory')) return 'read:tenant_directory';
  if (sql.includes('FROM review_attempts')) return 'read:review_attempts';
  if (sql.includes('FROM collaboration_revisions')) return 'read:collaboration_revisions';
  return 'read:unknown';
};

/** 内存连接：同步事务（depth 计数）、真实行锁模拟（锁获取瞬间可注入并发已提交变化）、
 *  读 SELECT 按真实表语义过滤/排序/截断，写路径 run() 一律抛错并留痕。 */
const createMemHarness = (state: MemState, hooks: MemHooks = {}): MemHarness => {
  const events: MemEvent[] = [];
  let depth = 0;
  let serializationHook = hooks.onSerialization;
  let runLockHook = hooks.onRunLock;
  const enter = (sql: string): string => {
    const tag = tagOf(sql);
    events.push({ tag, depth });
    const failure = hooks.failOn?.(tag);
    if (failure !== undefined) throw failure;
    return tag;
  };
  const revisionsOf = (sql: string, params: readonly unknown[]): Row[] => {
    if (sql.includes('artifact_sha256=?')) {
      const [tenantId, projectId, artifactId, attemptId, sha] = params.map(String);
      return state.revisions
        .filter((revision) => revision.tenant_id === tenantId && revision.project_id === projectId
          && revision.artifact_id === artifactId && revision.attempt_id === attemptId
          && revision.artifact_sha256.toLowerCase() === sha
          && (revision.receipt_type === 'integrated' || revision.receipt_type === 'revision'))
        .sort((left, right) => right.revision - left.revision)
        .slice(0, 1)
        .map((revision) => ({
          revision: revision.revision,
          artifact_sha256: revision.artifact_sha256,
          receipt_id: revision.receipt_id,
        }));
    }
    const [tenantId, projectId, artifactId, attemptId, revision] = params.map(String);
    return state.revisions
      .filter((row) => row.tenant_id === tenantId && row.project_id === projectId
        && row.artifact_id === artifactId && row.attempt_id === attemptId
        && String(row.revision) === revision)
      .slice(0, 2)
      .map((row) => ({
        revision: row.revision,
        artifact_sha256: row.artifact_sha256,
        receipt_id: row.receipt_id,
        receipt_type: row.receipt_type,
      }));
  };
  const db = {
    get transactionDepth(): number {
      return depth;
    },
    transaction: <T>(action: () => T): T => {
      depth += 1;
      try {
        return action();
      } finally {
        depth -= 1;
      }
    },
    prepare: (sql: string) => ({
      get: (...params: unknown[]): Row | undefined => {
        const tag = enter(sql);
        const first = String(params[0]);
        if (tag === 'lock:runs') {
          if (runLockHook !== undefined) {
            const hook = runLockHook;
            runLockHook = undefined;
            hook(state);
          }
          return state.runs.has(first) ? { run_id: first } : undefined;
        }
        if (sql.includes('SELECT body FROM runs')) {
          const run = state.runs.get(first);
          return run === undefined ? undefined : { body: JSON.stringify(run) };
        }
        if (sql.includes('SELECT body FROM works')) {
          const work = state.works.get(first);
          return work === undefined ? undefined : { body: JSON.stringify(work) };
        }
        if (tag === 'read:formations') {
          const formation = state.formations.get(first);
          return formation === undefined ? undefined : { ...formation };
        }
        if (tag === 'read:formation_steps') {
          const step = state.steps.get(`${first}|${String(params[1])}`);
          return step === undefined ? undefined : { ...step };
        }
        if (tag === 'read:tenant_directory') {
          const region = state.tenants.get(first);
          return region === undefined ? undefined : { region };
        }
        if (tag === 'read:review_attempts') {
          const row = state.attempts.find((attempt) => attempt.attempt_id === first);
          return row === undefined ? undefined : { ...row };
        }
        if (tag === 'read:collaboration_revisions') {
          return revisionsOf(sql, params)[0];
        }
        return undefined;
      },
      all: (...params: unknown[]): Row[] => {
        const tag = enter(sql);
        if (tag === 'read:formation_step_attempts') {
          const runId = String(params[0]);
          return state.stepAttempts
            .filter((row) => row.run_id === runId)
            .map((row) => ({ formation_id: row.formation_id, step_id: row.step_id }));
        }
        if (tag === 'read:review_attempts') {
          const [tenantId, projectId, artifactId] = params.map(String);
          const matched = state.attempts
            .filter((attempt) => attempt.tenant_id === tenantId && attempt.project_id === projectId
              && attempt.artifact_id === artifactId
              && (attempt.superseded_by_attempt_id === null || attempt.superseded_by_attempt_id === undefined))
            .sort((left, right) => (left.created_at === right.created_at
              ? right.attempt_id.localeCompare(left.attempt_id)
              : right.created_at.localeCompare(left.created_at)))
            .slice(0, 2);
          if (sql.includes('SELECT attempt_id FROM review_attempts')) {
            return matched.map((attempt) => ({ attempt_id: attempt.attempt_id }));
          }
          return matched.map((attempt) => ({
            attempt_id: attempt.attempt_id,
            formation_id: attempt.formation_id,
            tenant_id: attempt.tenant_id,
            project_id: attempt.project_id,
            artifact_id: attempt.artifact_id,
            superseded_by_attempt_id: attempt.superseded_by_attempt_id,
          }));
        }
        if (tag === 'read:collaboration_revisions') {
          return revisionsOf(sql, params);
        }
        return [];
      },
      run: (): never => {
        events.push({ tag: 'write-forbidden', depth });
        throw new Error('explicit-decision-artifact:write-forbidden');
      },
    }),
  };
  const lock: TrustedIssuanceArtifactLock = {
    withArtifactSerialization: <T>(
      identity: { tenantId: string; projectId: string; artifactId: string },
      action: () => T,
    ): T => {
      events.push({ tag: `serialization:${identity.tenantId}/${identity.projectId}/${identity.artifactId}`, depth });
      if (serializationHook !== undefined) {
        const hook = serializationHook;
        serializationHook = undefined;
        hook(state);
      }
      return action();
    },
  };
  return { db: db as unknown as PgConnection, lock, events, depthOf: () => depth };
};

const baseState = (): MemState => ({
  runs: new Map([['run-1', {
    runId: 'run-1',
    workId: 'work-1',
    knowledge: { orgId: 't1', projectId: 'p1', region: 'r1', snapshotDigest: HEX_A },
  }]]),
  works: new Map([['work-1', { workId: 'work-1', projectId: 'p1' }]]),
  stepAttempts: [{ run_id: 'run-1', formation_id: 'f-1', step_id: 's-1' }],
  formations: new Map([['f-1', { work_id: 'work-1', scenario_id: 'sc-1', plan_version: 3, state: 'FROZEN' }]]),
  steps: new Map([['f-1|s-1', { role_id: 'role-producer' }]]),
  tenants: new Map([['t1', 'r1']]),
  attempts: [{
    attempt_id: 'att-1',
    tenant_id: 't1',
    project_id: 'p1',
    artifact_id: 'art-1',
    formation_id: 'f-1',
    state: 'FROZEN',
    superseded_by_attempt_id: null,
    created_at: '2026-01-01T00:00:00.000Z',
  }],
  revisions: [
    { tenant_id: 't1', project_id: 'p1', artifact_id: 'art-1', attempt_id: 'att-1', revision: 2, artifact_sha256: HEX_B, receipt_id: 'rcpt-rev-2', receipt_type: 'integrated' },
    { tenant_id: 't1', project_id: 'p1', artifact_id: 'art-1', attempt_id: 'att-1', revision: 5, artifact_sha256: HEX_B, receipt_id: 'rcpt-rev-5', receipt_type: 'revision' },
    { tenant_id: 't1', project_id: 'p1', artifact_id: 'art-1', attempt_id: 'att-1', revision: 4, artifact_sha256: HEX_C, receipt_id: 'rcpt-rev-4', receipt_type: 'revision' },
  ],
});

const queryOf = (overrides: Partial<{ runId: string; artifactId: string; revision: number }> = {}) => ({
  runId: 'run-1',
  artifactId: 'art-1',
  revision: 5,
  ...overrides,
});

test('正常定位：输出真实审定 revision、sha、权威回执号与正式源 formationVersion', () => {
  const harness = createMemHarness(baseState());
  const located = locateTrustedIssuanceArtifact(harness.db, queryOf(), harness.lock);
  assert.deepEqual(located, {
    tenantId: 't1',
    projectId: 'p1',
    orgId: 't1',
    regionId: 'r1',
    reviewAttemptId: 'att-1',
    artifactId: 'art-1',
    revision: 5,
    sha256: HEX_B,
    materializedReceiptId: 'rcpt-rev-5',
    formationVersion: '3',
  });
  assert.equal(harness.events.some((event) => event.tag === 'write-forbidden'), false);
  assert.equal(harness.depthOf(), 0);
});

test('指定不同 sha 版本精确命中对应行，不串版', () => {
  const harness = createMemHarness(baseState());
  const located = locateTrustedIssuanceArtifact(harness.db, queryOf({ revision: 4 }), harness.lock);
  assert.equal(located?.revision, 4);
  assert.equal(located?.sha256, HEX_C);
  assert.equal(located?.materializedReceiptId, 'rcpt-rev-4');
});

test('同 sha 异版：指定低版被更高同 sha 版覆盖时拒绝，不用最大同 sha 冒充', () => {
  const harness = createMemHarness(baseState());
  assert.equal(locateTrustedIssuanceArtifact(harness.db, queryOf({ revision: 2 }), harness.lock), null);
  // 同 sha 只存在指定这一版时可定位，证明按指定 revision 精确读而非取最大同 sha。
  const state = baseState();
  state.revisions = state.revisions.filter((row) => row.revision === 2);
  const single = createMemHarness(state);
  const located = locateTrustedIssuanceArtifact(single.db, queryOf({ revision: 2 }), single.lock);
  assert.equal(located?.revision, 2);
  assert.equal(located?.sha256, HEX_B);
  assert.equal(located?.materializedReceiptId, 'rcpt-rev-2');
});

test('跨 run / 跨域 / 缺行 / 错配一律拒绝，不泄域存在性', () => {
  const mutate = (change: (state: MemState) => void, query = queryOf()): MemState => {
    const state = baseState();
    change(state);
    return state;
  };
  const cases: Array<[string, MemState, ReturnType<typeof queryOf>]> = [
    ['run-missing', baseState(), queryOf({ runId: 'run-x' })],
    ['run-work-project-mismatch', mutate((state) => {
      state.works.set('work-1', { workId: 'work-1', projectId: 'p2' });
    }), queryOf()],
    ['run-knowledge-project-mismatch', mutate((state) => {
      state.runs.set('run-1', {
        runId: 'run-1', workId: 'work-1',
        knowledge: { orgId: 't1', projectId: 'p2', region: 'r1', snapshotDigest: HEX_A },
      });
    }), queryOf()],
    ['artifact-cross-domain', baseState(), queryOf({ artifactId: 'art-2' })],
    ['attempt-cross-tenant', mutate((state) => {
      state.attempts[0] = { ...state.attempts[0], tenant_id: 't2' };
    }), queryOf()],
    ['attempt-cross-project', mutate((state) => {
      state.attempts[0] = { ...state.attempts[0], project_id: 'p2' };
    }), queryOf()],
    ['attempt-cross-run-formation', mutate((state) => {
      state.attempts[0] = { ...state.attempts[0], formation_id: 'f-2' };
    }), queryOf()],
    ['attempt-superseded', mutate((state) => {
      state.attempts[0] = { ...state.attempts[0], superseded_by_attempt_id: 'att-0' };
    }), queryOf()],
    ['revision-cross-attempt', mutate((state) => {
      state.revisions = state.revisions.map((row) => ({ ...row, attempt_id: 'att-0' }));
    }), queryOf()],
    ['revision-missing', baseState(), queryOf({ revision: 9 })],
    ['revision-type-draft', mutate((state) => {
      state.revisions = state.revisions.map((row) => (row.revision === 5 ? { ...row, receipt_type: 'draft' } : row));
    }), queryOf()],
    ['revision-sha-malformed', mutate((state) => {
      state.revisions = state.revisions.map((row) => (row.revision === 5 ? { ...row, artifact_sha256: 'zz' } : row));
    }), queryOf()],
    ['provenance-role-missing', mutate((state) => {
      state.steps.clear();
    }), queryOf()],
    ['provenance-plan-version-invalid', mutate((state) => {
      state.formations.set('f-1', { work_id: 'work-1', scenario_id: 'sc-1', plan_version: 0, state: 'FROZEN' });
    }), queryOf()],
  ];
  for (const [name, state, query] of cases) {
    const harness = createMemHarness(state);
    assert.equal(locateTrustedIssuanceArtifact(harness.db, query, harness.lock), null, name);
    assert.equal(harness.events.some((event) => event.tag === 'write-forbidden'), false, name);
    assert.equal(harness.depthOf(), 0, name);
  }
});

test('歧义（多当前尝试 / 多队形绑定 / 重复 revision 行）一律拒绝', () => {
  const duplicateAttempt = baseState();
  duplicateAttempt.attempts.push({
    attempt_id: 'att-2', tenant_id: 't1', project_id: 'p1', artifact_id: 'art-1',
    formation_id: 'f-1', state: 'FROZEN', superseded_by_attempt_id: null,
    created_at: '2026-01-02T00:00:00.000Z',
  });
  const duplicateBinding = baseState();
  duplicateBinding.stepAttempts.push({ run_id: 'run-1', formation_id: 'f-1', step_id: 's-2' });
  const duplicateRevision = baseState();
  duplicateRevision.revisions.push({
    tenant_id: 't1', project_id: 'p1', artifact_id: 'art-1', attempt_id: 'att-1',
    revision: 5, artifact_sha256: HEX_B, receipt_id: 'rcpt-rev-5b', receipt_type: 'revision',
  });
  for (const [name, state] of [
    ['duplicate-attempt', duplicateAttempt],
    ['duplicate-binding', duplicateBinding],
    ['duplicate-revision', duplicateRevision],
  ] as Array<[string, MemState]>) {
    const harness = createMemHarness(state);
    assert.equal(locateTrustedIssuanceArtifact(harness.db, queryOf(), harness.lock), null, name);
  }
});

test('正式锁序：预解析 → 同步事务内制品序列化锁 → 真实 run 行锁（FOR UPDATE）→ 锁后重解四域', () => {
  const harness = createMemHarness(baseState());
  const located = locateTrustedIssuanceArtifact(harness.db, queryOf(), harness.lock);
  assert.notEqual(located, null);
  const tags = harness.events.map((event) => event.tag);
  const serializationIndex = tags.findIndex((tag) => tag.startsWith('serialization:'));
  const runLockIndex = tags.indexOf('lock:runs');
  assert.ok(serializationIndex > 0, 'serialization lock after pre-resolve');
  assert.ok(runLockIndex > serializationIndex, 'run row lock after serialization lock');
  assert.ok(tags.lastIndexOf('read:runs') > runLockIndex, 'four-domain re-resolve after run lock');
  assert.ok(tags.indexOf('read:review_attempts') > runLockIndex, 'attempt read after run lock');
  for (const event of harness.events.slice(0, serializationIndex)) {
    assert.equal(event.depth, 0, `pre-resolve ${event.tag}`);
  }
  for (const event of harness.events.slice(serializationIndex)) {
    assert.ok(event.depth >= 1, `locked ${event.tag}@${event.depth}`);
  }
  const serialization = harness.events[serializationIndex];
  assert.equal(serialization?.tag, 'serialization:t1/p1/art-1');
  assert.equal(harness.depthOf(), 0);
});

test('锁后变化：序列化锁内 run 域被并发改写，锁后重解不一致即拒', () => {
  const harness = createMemHarness(baseState(), {
    onSerialization: (state) => {
      const run = state.runs.get('run-1') as Row;
      state.runs.set('run-1', {
        ...run,
        knowledge: { orgId: 't9', projectId: 'p1', region: 'r1', snapshotDigest: HEX_A },
      });
    },
  });
  assert.equal(locateTrustedIssuanceArtifact(harness.db, queryOf(), harness.lock), null);
  assert.ok(harness.events.some((event) => event.tag === 'lock:runs'));
  assert.equal(harness.depthOf(), 0);
});

test('锁后变化：run 行锁内工作/区域被改写，锁后重解不一致即拒', () => {
  const regionChanged = createMemHarness(baseState(), {
    onRunLock: (state) => {
      const run = state.runs.get('run-1') as Row;
      state.runs.set('run-1', {
        ...run,
        knowledge: { orgId: 't1', projectId: 'p1', region: 'r9', snapshotDigest: HEX_A },
      });
    },
  });
  assert.equal(locateTrustedIssuanceArtifact(regionChanged.db, queryOf(), regionChanged.lock), null);
  const workChanged = createMemHarness(baseState(), {
    onRunLock: (state) => {
      state.works.set('work-2', { workId: 'work-2', projectId: 'p9' });
      state.runs.set('run-1', { runId: 'run-1', workId: 'work-2', knowledge: { orgId: 't1', projectId: 'p9', region: 'r1', snapshotDigest: HEX_A } });
    },
  });
  assert.equal(locateTrustedIssuanceArtifact(workChanged.db, queryOf(), workChanged.lock), null);
});

test('锁后可见：锁前已提交的尝试切换按锁后权威记录定位（不用预读快照）', () => {
  const state = baseState();
  const harness = createMemHarness(state, {
    onSerialization: (current) => {
      current.attempts[0] = { ...current.attempts[0], superseded_by_attempt_id: 'att-2' };
      current.attempts.push({
        attempt_id: 'att-2', tenant_id: 't1', project_id: 'p1', artifact_id: 'art-1',
        formation_id: 'f-1', state: 'FROZEN', superseded_by_attempt_id: null,
        created_at: '2026-01-02T00:00:00.000Z',
      });
      current.revisions.push({
        tenant_id: 't1', project_id: 'p1', artifact_id: 'art-1', attempt_id: 'att-2',
        revision: 5, artifact_sha256: HEX_B, receipt_id: 'rcpt-att2-rev-5', receipt_type: 'integrated',
      });
    },
  });
  const located = locateTrustedIssuanceArtifact(harness.db, queryOf(), harness.lock);
  assert.equal(located?.reviewAttemptId, 'att-2');
  assert.equal(located?.materializedReceiptId, 'rcpt-att2-rev-5');
});

test('真实异常原样上抛，不静默降级；事务深度复位', () => {
  const failing = createMemHarness(baseState(), {
    failOn: (tag) => (tag === 'read:collaboration_revisions' ? new Error('conn-lost') : undefined),
  });
  assert.throws(
    () => locateTrustedIssuanceArtifact(failing.db, queryOf(), failing.lock),
    /conn-lost/,
  );
  assert.equal(failing.depthOf(), 0);

  const harness = createMemHarness(baseState());
  const throwingLock: TrustedIssuanceArtifactLock = {
    withArtifactSerialization: () => {
      throw new Error('lock-lost');
    },
  };
  assert.throws(
    () => locateTrustedIssuanceArtifact(harness.db, queryOf(), throwingLock),
    /lock-lost/,
  );
  assert.equal(harness.depthOf(), 0);
});

test('异步锁端口（thenable）fail-closed 拒绝', () => {
  const harness = createMemHarness(baseState());
  const asyncLock = {
    withArtifactSerialization: () => Promise.resolve(null),
  } as unknown as TrustedIssuanceArtifactLock;
  assert.equal(locateTrustedIssuanceArtifact(harness.db, queryOf(), asyncLock), null);
});

test('输入形状与连接能力 fail-closed：非法参数/缺事务连接/缺锁端口一律 null 且零查询零加锁', () => {
  const harness = createMemHarness(baseState());
  const badQueries: unknown[] = [
    null,
    queryOf({ runId: '' }),
    queryOf({ runId: '   ' }),
    queryOf({ runId: 'scoring' }),
    queryOf({ artifactId: '' }),
    queryOf({ revision: 0 }),
    queryOf({ revision: -1 }),
    queryOf({ revision: 1.5 }),
    queryOf({ revision: Number.NaN }),
  ];
  for (const bad of badQueries) {
    assert.equal(
      locateTrustedIssuanceArtifact(harness.db, bad as ReturnType<typeof queryOf>, harness.lock),
      null,
    );
  }
  assert.equal(harness.events.length, 0);

  const noTx = {
    prepare: () => {
      throw new Error('should-not-query');
    },
  } as unknown as PgConnection;
  assert.equal(locateTrustedIssuanceArtifact(noTx, queryOf(), harness.lock), null);
  assert.equal(harness.events.length, 0);

  const fresh = createMemHarness(baseState());
  assert.equal(locateTrustedIssuanceArtifact(fresh.db, queryOf(), null as unknown as TrustedIssuanceArtifactLock), null);
  assert.equal(fresh.events.length, 0);
});
