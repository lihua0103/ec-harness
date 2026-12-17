// TRN-01 角色 × 场景评测集服务：建/改/冻结的状态约束、未冻结不能评测、每次评测落一条运行记录、
// 升档门只看最近一次结论、对外视图不含评分母本明文。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { applyRoleEvaluationSchema } from '../src/training/role-evaluation-schema.js';
import {
  roleEvaluationRunInsert,
  roleEvaluationRunListFor,
  roleEvaluationSetGetById,
  roleEvaluationSetGetByRoleScenario,
  roleEvaluationSetInsert,
  roleEvaluationSetList,
  roleEvaluationSetMarkLocked,
  roleEvaluationSetUpdate,
} from '../src/training/role-evaluation-store.js';
import {
  createRoleEvaluationService,
  type RoleEvaluationService,
} from '../src/training/role-evaluation-service.js';
import type { EvaluationCase, EvaluationRun } from '../src/training/evaluation-set.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 母本内容摘要：64 位十六进制 sha256，由创建方按母本正文算出，服务层只校验形状。 */
const MASTER_DIGEST = 'a'.repeat(64);
const OTHER_MASTER_DIGEST = 'b'.repeat(64);

const caseOf = (caseId: string, patch: Partial<EvaluationCase> = {}): EvaluationCase => ({
  caseId,
  roleId: 'role-reviewer',
  scenarioId: 'scenario-s1',
  scoringKeyRef: `scoring-key:${caseId}`,
  ...patch,
});

/** 一对盲测用例：case-h1 是留出，case-t1 是它的配对。 */
const pairedCases = (): EvaluationCase[] => [
  caseOf('case-h1', { blindPairWith: 'case-t1' }),
  caseOf('case-t1', { blindPairWith: 'case-h1' }),
];

const runOf = (setId: string, caseId: string, arm: EvaluationRun['arm'], passed = true): EvaluationRun => ({
  setId,
  caseId,
  arm,
  passed,
  score: passed ? 1 : 0,
});

/** 内存库 + 真实存储端口；时钟固定，便于断言时间戳。seen 可在用例中改写，模拟训练/开发看过的用例。
 *  now 可整体替换：传固定时刻即可模拟「同一毫秒内的两次评测」。getByRoleScenario 也可替换，
 *  用来绕过存在性预检查、直接撞唯一约束。 */
function fixture(t: TestContext, options: {
  seen?: readonly string[];
  now?: () => string;
  getByRoleScenario?: (roleId: string, scenarioId: string) => ReturnType<typeof roleEvaluationSetGetByRoleScenario>;
} = {}) {
  const db = openFixtureDb(t);
  applyRoleEvaluationSchema(db);
  let clock = 0;
  const service: RoleEvaluationService = createRoleEvaluationService({
    get: (setId) => roleEvaluationSetGetById(db, setId),
    getByRoleScenario: options.getByRoleScenario
      ?? ((roleId, scenarioId) => roleEvaluationSetGetByRoleScenario(db, roleId, scenarioId)),
    list: (filter) => roleEvaluationSetList(db, filter),
    insert: (record) => roleEvaluationSetInsert(db, record),
    update: (record, expectedRevision) => roleEvaluationSetUpdate(db, record, expectedRevision),
    markLocked: (record, expectedRevision) => roleEvaluationSetMarkLocked(db, record, expectedRevision),
    runInsert: (record) => roleEvaluationRunInsert(db, record),
    runListFor: (setId) => roleEvaluationRunListFor(db, setId),
    seenCaseIds: () => options.seen ?? [],
    now: options.now ?? (() => new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString()),
  });
  return { db, service, options };
}

const createInput = (patch: Record<string, unknown> = {}) => ({
  roleId: 'role-reviewer',
  scenarioId: 'scenario-s1',
  cases: pairedCases(),
  holdoutCaseIds: ['case-h1'],
  minPassRate: 0.5,
  minSamples: 2,
  masterDigest: MASTER_DIGEST,
  ...patch,
});

test('新建评测集为 DRAFT 修订 1，条目与阈值原样存下', (t) => {
  const { db, service } = fixture(t);
  try {
    const created = service.createSet(createInput(), 'qc-lead');
    assert.equal(created.state, 'DRAFT');
    assert.equal(created.revision, 1);
    assert.equal(created.createdBy, 'qc-lead');
    assert.equal(created.minPassRate, 0.5);
    assert.equal(created.minSamples, 2);
    const stored = roleEvaluationSetGetById(db, created.setId);
    assert.deepEqual(stored?.entries.cases, pairedCases());
    assert.deepEqual(stored?.entries.holdoutCaseIds, ['case-h1']);
    assert.equal(created.masterDigest, MASTER_DIGEST);
    assert.deepEqual(service.publicSetOf(stored!), created);
  } finally {
    closeFixtureDb(db);
  }
});

test('同一角色 + 场景重复新建被拒，非法条目按内核失败码拒绝且不落库', (t) => {
  const { db, service } = fixture(t);
  try {
    service.createSet(createInput(), 'qc-lead');
    assert.throws(
      () => service.createSet(createInput(), 'qc-lead'),
      isPlatformError('ROLE_EVALUATION_SET_EXISTS'),
    );
    assert.throws(
      () => service.createSet(createInput({ scenarioId: 'scenario-s2', cases: [] }), 'qc-lead'),
      isPlatformError('EVALUATION_SET_EMPTY'),
    );
    assert.throws(
      () => service.createSet(createInput({ scenarioId: 'scenario-s2', minSamples: 0 }), 'qc-lead'),
      isPlatformError('ROLE_EVALUATION_INPUT_INVALID'),
    );
    assert.equal(roleEvaluationSetGetByRoleScenario(db, 'role-reviewer', 'scenario-s2'), undefined);
    assert.equal(roleEvaluationSetList(db).length, 1);
  } finally {
    closeFixtureDb(db);
  }
});

test('留出集命中训练/开发看过的用例时拒绝冻结', (t) => {
  const { db, service, options } = fixture(t);
  try {
    const created = service.createSet(createInput(), 'qc-lead');
    options.seen = ['case-h1'];
    assert.throws(
      () => service.lockSet(created.setId, 1, 'qc-lead'),
      isPlatformError('EVALUATION_SET_HOLDOUT_LEAK'),
    );
    assert.equal(roleEvaluationSetGetById(db, created.setId)?.state, 'DRAFT');
    assert.equal(roleEvaluationSetGetById(db, created.setId)?.revision, 1);
  } finally {
    closeFixtureDb(db);
  }
});

test('修改条目抬升修订号，冻结后再改是开新修订而非拒绝', (t) => {
  const { db, service } = fixture(t);
  try {
    const created = service.createSet(createInput(), 'qc-lead');
    const edited = service.editSet(created.setId, {
      cases: [...pairedCases(), caseOf('case-h2', { blindPairWith: 'case-t1' })],
      holdoutCaseIds: ['case-h1'],
      minPassRate: 0.75,
      expectedRevision: 1,
    }, 'qc-lead');
    assert.equal(edited.revision, 2);
    assert.equal(edited.state, 'DRAFT');
    assert.equal(edited.minPassRate, 0.75);
    assert.equal(edited.minSamples, 2);
    assert.equal(roleEvaluationSetGetById(db, created.setId)?.revision, 2);

    assert.throws(
      () => service.editSet(created.setId, { cases: pairedCases(), holdoutCaseIds: ['case-h1'], expectedRevision: 1 }, 'qc-lead'),
      isPlatformError('ROLE_EVALUATION_REVISION_STALE'),
    );

    const locked = service.lockSet(created.setId, 2, 'qc-lead');
    assert.equal(locked.state, 'LOCKED');
    assert.equal(locked.revision, 2);
    assert.equal(locked.updatedAt, roleEvaluationSetGetById(db, created.setId)?.lockedAt);

    // 冻结后再改：同一行上升修订到 3，回到 DRAFT，冻结时刻清空，旧修订的判定记录不删。
    const reopened = service.editSet(created.setId, {
      cases: pairedCases(),
      holdoutCaseIds: ['case-h1'],
      expectedRevision: 2,
    }, 'qc-lead');
    assert.equal(reopened.setId, locked.setId);
    assert.equal(reopened.revision, 3);
    assert.equal(reopened.state, 'DRAFT');
    assert.equal(roleEvaluationSetGetById(db, created.setId)?.lockedAt, null);
    assert.equal(roleEvaluationSetGetById(db, created.setId)?.revision, 3);
  } finally {
    closeFixtureDb(db);
  }
});

test('冻结后开新修订：升档门回到不放行，旧修订的评测记录仍可按集合列出', (t) => {
  const { db, service } = fixture(t);
  try {
    const created = service.createSet(createInput({ minPassRate: 0.75 }), 'qc-lead');
    const locked = service.lockSet(created.setId, 1, 'qc-lead');
    service.evaluate(locked.setId, [
      runOf(locked.setId, 'case-h1', 'treatment'),
      runOf(locked.setId, 'case-h1', 'control'),
      runOf(locked.setId, 'case-t1', 'treatment'),
    ], 'qc-lead');
    assert.equal(service.promotionGate('role-reviewer', 'scenario-s1').allowed, true);

    const reopened = service.editSet(created.setId, {
      cases: pairedCases(),
      holdoutCaseIds: ['case-h1'],
      expectedRevision: 1,
    }, 'qc-lead');
    assert.equal(reopened.revision, 2);
    assert.equal(reopened.state, 'DRAFT');
    assert.deepEqual(service.promotionGate('role-reviewer', 'scenario-s1'), { allowed: false });
    assert.equal(service.latestVerdict('role-reviewer', 'scenario-s1'), undefined);
    // 当前修订是 DRAFT：评测直接拒绝且不再落记录。
    assert.throws(
      () => service.evaluate(created.setId, [runOf(created.setId, 'case-h1', 'treatment')], 'qc-lead'),
      isPlatformError('EVALUATION_SET_NOT_LOCKED'),
    );
    const runs = roleEvaluationRunListFor(db, created.setId);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].setRevision, 1);

    // 修订 2 冻结并评测通过后，升档门重新放行。
    const relocked = service.lockSet(created.setId, 2, 'qc-lead');
    assert.equal(relocked.revision, 2);
    const passed = service.evaluate(relocked.setId, [
      runOf(relocked.setId, 'case-h1', 'treatment'),
      runOf(relocked.setId, 'case-h1', 'control'),
      runOf(relocked.setId, 'case-t1', 'treatment'),
    ], 'qc-lead');
    assert.deepEqual(service.promotionGate('role-reviewer', 'scenario-s1'), { allowed: true, verdict: passed });
    const finalRuns = roleEvaluationRunListFor(db, created.setId);
    assert.equal(finalRuns.length, 2);
    assert.equal(finalRuns[1].setRevision, 2);
  } finally {
    closeFixtureDb(db);
  }
});

test('未冻结的评测集不能评测，抛内核码 EVALUATION_SET_NOT_LOCKED 且不落运行记录', (t) => {
  const { db, service } = fixture(t);
  try {
    const created = service.createSet(createInput(), 'qc-lead');
    assert.throws(
      () => service.evaluate(created.setId, [runOf(created.setId, 'case-h1', 'treatment')], 'qc-lead'),
      isPlatformError('EVALUATION_SET_NOT_LOCKED'),
    );
    assert.deepEqual(roleEvaluationRunListFor(db, created.setId), []);
  } finally {
    closeFixtureDb(db);
  }
});

test('每次评测无论通过与否都落一条运行记录，verdict 原样保存', (t) => {
  const { db, service } = fixture(t);
  try {
    const created = service.createSet(createInput(), 'qc-lead');
    const locked = service.lockSet(created.setId, 1, 'qc-lead');

    const low = service.evaluate(locked.setId, [runOf(created.setId, 'case-h1', 'treatment')], 'qc-lead');
    assert.deepEqual(low, { ok: false, code: 'EVALUATION_LOW_SAMPLE' });
    const runs = roleEvaluationRunListFor(db, created.setId);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].setRevision, locked.revision);
    assert.equal(runs[0].actor, 'qc-lead');
    assert.equal(runs[0].samples, null);
    assert.equal(runs[0].passRate, null);
    assert.deepEqual(JSON.parse(runs[0].verdict), low);

    const pass = service.evaluate(locked.setId, [
      runOf(created.setId, 'case-h1', 'treatment'),
      runOf(created.setId, 'case-h1', 'control'),
      runOf(created.setId, 'case-t1', 'treatment'),
    ], 'qc-lead');
    assert.deepEqual(pass, { ok: true, passRate: 1, samples: 3 });
    const after = roleEvaluationRunListFor(db, created.setId);
    assert.equal(after.length, 2);
    assert.equal(after[1].samples, 3);
    assert.equal(after[1].passRate, 1);
    assert.deepEqual(JSON.parse(after[1].verdict), pass);
  } finally {
    closeFixtureDb(db);
  }
});

test('通过后升档门放行，未评测或未通过都不放行', (t) => {
  const { db, service } = fixture(t);
  try {
    const created = service.createSet(createInput({ minPassRate: 0.75 }), 'qc-lead');
    assert.deepEqual(service.promotionGate('role-reviewer', 'scenario-s1'), { allowed: false });
    assert.equal(service.latestVerdict('role-reviewer', 'scenario-s1'), undefined);
    assert.deepEqual(service.promotionGate('role-reviewer', 'scenario-other'), { allowed: false });

    const locked = service.lockSet(created.setId, 1, 'qc-lead');
    const failed = service.evaluate(locked.setId, [
      runOf(created.setId, 'case-h1', 'treatment'),
      runOf(created.setId, 'case-h1', 'control', false),
    ], 'qc-lead');
    assert.deepEqual(failed, { ok: false, code: 'EVALUATION_BELOW_THRESHOLD' });
    assert.deepEqual(service.promotionGate('role-reviewer', 'scenario-s1'), { allowed: false, verdict: failed });
    assert.deepEqual(service.latestVerdict('role-reviewer', 'scenario-s1'), failed);

    const passed = service.evaluate(locked.setId, [
      runOf(created.setId, 'case-h1', 'treatment'),
      runOf(created.setId, 'case-h1', 'control'),
      runOf(created.setId, 'case-t1', 'treatment'),
    ], 'qc-lead');
    assert.deepEqual(service.promotionGate('role-reviewer', 'scenario-s1'), { allowed: true, verdict: passed });
  } finally {
    closeFixtureDb(db);
  }
});

test('对外视图不返回评分母本明文，只给摘要与是否存在', (t) => {
  const { db, service } = fixture(t);
  try {
    const created = service.createSet(createInput(), 'qc-lead');
    const view = service.publicSetOf(roleEvaluationSetGetById(db, created.setId)!);
    const serialized = JSON.stringify(view);
    assert.equal(serialized.includes('scoring-key:case-h1'), false);
    assert.equal(serialized.includes('scoring-key:case-t1'), false);
    assert.equal(serialized.includes('scoringKeyRef'), false);
    assert.match(view.masterDigest, /^[0-9a-f]{64}$/);
    assert.deepEqual(view.cases.map((item) => item.caseId), ['case-h1', 'case-t1']);
    assert.deepEqual(view.cases.map((item) => item.hasScoringMaster), [true, true]);
    assert.equal(view.cases[0].blindPairWith, 'case-t1');
    assert.deepEqual(view.holdoutCaseIds, ['case-h1']);
  } finally {
    closeFixtureDb(db);
  }
});

test('三个写方法都返回公开视图：JSON 里不含评分母本引用', (t) => {
  const { db, service } = fixture(t);
  try {
    const created = service.createSet(createInput(), 'qc-lead');
    const edited = service.editSet(created.setId, {
      cases: pairedCases(),
      holdoutCaseIds: ['case-h1'],
      expectedRevision: 1,
    }, 'qc-lead');
    const locked = service.lockSet(created.setId, 2, 'qc-lead');
    // 已冻结再冻结的幂等分支也走同一公开视图。
    const relocked = service.lockSet(created.setId, 2, 'qc-lead');
    for (const view of [created, edited, locked, relocked]) {
      const serialized = JSON.stringify(view);
      assert.equal(serialized.includes('scoringKeyRef'), false);
      assert.equal(serialized.includes('scoring-key:'), false);
      assert.equal('entries' in view, false);
      assert.equal('lockedAt' in view, false);
    }
    assert.deepEqual(locked, relocked);
  } finally {
    closeFixtureDb(db);
  }
});

test('母本摘要取创建方声明值：引用相同、声明摘要不同的两套集合摘要不同；缺或形状不对抛 ROLE_EVALUATION_INPUT_INVALID', (t) => {
  const { db, service } = fixture(t);
  try {
    const first = service.createSet(createInput(), 'qc-lead');
    const second = service.createSet(
      createInput({
        scenarioId: 'scenario-s2',
        cases: pairedCases().map((item) => ({ ...item, scenarioId: 'scenario-s2' })),
        masterDigest: OTHER_MASTER_DIGEST,
      }),
      'qc-lead',
    );
    assert.equal(first.masterDigest, MASTER_DIGEST);
    assert.equal(second.masterDigest, OTHER_MASTER_DIGEST);
    // 两套集合的用例与母本引用完全相同，摘要却不同——摘要不再由引用串算出。
    const firstEntries = roleEvaluationSetGetById(db, first.setId)?.entries;
    const secondEntries = roleEvaluationSetGetById(db, second.setId)?.entries;
    assert.deepEqual(
      firstEntries?.cases.map((item) => [item.caseId, item.scoringKeyRef]),
      secondEntries?.cases.map((item) => [item.caseId, item.scoringKeyRef]),
    );
    assert.notEqual(first.masterDigest, second.masterDigest);

    // 引用不变、只换声明摘要：editSet 允许更新摘要。
    const edited = service.editSet(first.setId, {
      cases: pairedCases(),
      holdoutCaseIds: ['case-h1'],
      masterDigest: OTHER_MASTER_DIGEST,
      expectedRevision: 1,
    }, 'qc-lead');
    assert.equal(edited.masterDigest, OTHER_MASTER_DIGEST);
    assert.equal(roleEvaluationSetGetById(db, first.setId)?.masterDigest, OTHER_MASTER_DIGEST);

    for (const bad of [undefined, '', 'not-a-digest', 'a'.repeat(63), 'z'.repeat(64)]) {
      assert.throws(
        () => service.createSet(createInput({ scenarioId: 'scenario-s3', masterDigest: bad }), 'qc-lead'),
        isPlatformError('ROLE_EVALUATION_INPUT_INVALID'),
        `masterDigest=${String(bad)} 应被拒`,
      );
    }
    assert.throws(
      () => service.editSet(first.setId, {
        cases: pairedCases(),
        holdoutCaseIds: ['case-h1'],
        masterDigest: 'nope',
        expectedRevision: 2,
      }, 'qc-lead'),
      isPlatformError('ROLE_EVALUATION_INPUT_INVALID'),
    );
  } finally {
    closeFixtureDb(db);
  }
});

test('同一毫秒内连续评测两次：最近一次结论取第二次', (t) => {
  const fixedNow = '2026-01-01T00:00:00.000Z';
  const { db, service } = fixture(t, { now: () => fixedNow });
  try {
    const created = service.createSet(createInput({ minPassRate: 0.75 }), 'qc-lead');
    const locked = service.lockSet(created.setId, 1, 'qc-lead');
    const first = service.evaluate(locked.setId, [
      runOf(created.setId, 'case-h1', 'treatment'),
      runOf(created.setId, 'case-h1', 'control', false),
    ], 'qc-lead');
    assert.deepEqual(first, { ok: false, code: 'EVALUATION_BELOW_THRESHOLD' });
    const second = service.evaluate(locked.setId, [
      runOf(created.setId, 'case-h1', 'treatment'),
      runOf(created.setId, 'case-h1', 'control'),
      runOf(created.setId, 'case-t1', 'treatment'),
    ], 'qc-lead');
    assert.deepEqual(second, { ok: true, passRate: 1, samples: 3 });

    const runs = roleEvaluationRunListFor(db, created.setId);
    assert.equal(runs.length, 2);
    assert.equal(runs[0].createdAt, runs[1].createdAt);
    assert.deepEqual(service.latestVerdict('role-reviewer', 'scenario-s1'), second);
    assert.deepEqual(service.promotionGate('role-reviewer', 'scenario-s1'), { allowed: true, verdict: second });
  } finally {
    closeFixtureDb(db);
  }
});

test('绕过存在性预检查时撞唯一约束：转抛 ROLE_EVALUATION_SET_EXISTS', (t) => {
  // 预检查恒返回 undefined，模拟跨进程并发时另一个进程刚插入、本进程的预检查还没看到。
  const { db, service } = fixture(t, { getByRoleScenario: () => undefined });
  try {
    roleEvaluationSetInsert(db, {
      setId: 'set-existing',
      roleId: 'role-reviewer',
      scenarioId: 'scenario-s1',
      revision: 1,
      state: 'DRAFT',
      lockedAt: null,
      entries: { cases: pairedCases(), holdoutCaseIds: ['case-h1'] },
      masterDigest: MASTER_DIGEST,
      minPassRate: 0.5,
      minSamples: 2,
      createdBy: 'qc-lead',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    // 用 savepoint 隔离期望失败：唯一约束冲突回滚到保存点，外层事务不残留中止状态，后续查询照常。
    assert.throws(
      () => db.transaction(() => service.createSet(createInput(), 'qc-lead')),
      isPlatformError('ROLE_EVALUATION_SET_EXISTS'),
    );
    assert.equal(roleEvaluationSetList(db).length, 1);
  } finally {
    closeFixtureDb(db);
  }
});

test('用例缺 scoringKeyRef 字段时抛 EVALUATION_SET_KEY_MISSING，不是 TypeError', (t) => {
  const { db, service } = fixture(t);
  try {
    const missing = [
      { caseId: 'case-h1', roleId: 'role-reviewer', scenarioId: 'scenario-s1', blindPairWith: 'case-t1' },
      { caseId: 'case-t1', roleId: 'role-reviewer', scenarioId: 'scenario-s1', blindPairWith: 'case-h1' },
    ] as unknown as EvaluationCase[];
    assert.throws(
      () => service.createSet(createInput({ cases: missing }), 'qc-lead'),
      isPlatformError('EVALUATION_SET_KEY_MISSING'),
    );
    assert.equal(roleEvaluationSetList(db).length, 0);
  } finally {
    closeFixtureDb(db);
  }
});

test('evaluate 先校验 runs 是数组：传 null 抛 ROLE_EVALUATION_INPUT_INVALID，空数组照常判样本不足', (t) => {
  const { db, service } = fixture(t);
  try {
    const created = service.createSet(createInput(), 'qc-lead');
    const locked = service.lockSet(created.setId, 1, 'qc-lead');
    for (const bad of [null, undefined, 'runs', 42]) {
      assert.throws(
        () => service.evaluate(locked.setId, bad as unknown as readonly EvaluationRun[], 'qc-lead'),
        isPlatformError('ROLE_EVALUATION_INPUT_INVALID'),
        `runs=${String(bad)} 应被拒`,
      );
    }
    assert.deepEqual(roleEvaluationRunListFor(db, created.setId), []);
    // 空数组是合法入参，交给内核判样本不足并照常落记录。
    assert.deepEqual(service.evaluate(locked.setId, [], 'qc-lead'), { ok: false, code: 'EVALUATION_LOW_SAMPLE' });
    assert.equal(roleEvaluationRunListFor(db, created.setId).length, 1);
  } finally {
    closeFixtureDb(db);
  }
});
