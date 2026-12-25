/** EL-16 预登记独立留档 B5 回归（非 PG）：严格时刻解析、租户/项目绑定、同内容重试幂等与
 *  合法新轮不合并、旧库历史缺绑定行解码与未迁移错误。内存假库，不连 PG、不联网。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  createPreregistration,
  DEFAULT_PAIRING_KEY_SPEC,
  computePreregistrationDigest,
  canonicalJson,
  type PreregistrationInput,
} from '../src/training/preregistration.js';
import {
  createRoleEvaluationPreregistrations,
  parseStrictInstant,
  requireSealedPreregistration,
  roleEvaluationPreregistrationGetById,
  type RoleEvaluationPreregistrationRecord,
} from '../src/training/role-evaluation-preregistration.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const CASE_IDS = ['case-01', 'case-02'];
const ARMS = [
  { armId: 'arm-collab', kind: 'collaboration', role: 'treatment' },
  { armId: 'arm-single', kind: 'single-run' },
  { armId: 'arm-script', kind: 'fixed-script', role: 'control' },
];
const BINDING = { tenantId: 'tenant-1', projectId: 'proj-1' };

const preregInput = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  evaluationSet: { setId: 'set-1', caseIds: CASE_IDS },
  pairingKeySpec: DEFAULT_PAIRING_KEY_SPEC,
  arms: ARMS,
  strata: ['cluster-a'],
  primaryMetric: 'first-attempt-pass',
  delta: 0.05,
  stoppingRule: 'single-shot-no-retry',
  power: { target: 0.8 },
  seed: 20261222,
  B: 2000,
  minClusters: 1,
  sensitivityPlan: ['exclude', 'worst-case', 'best-case'],
  lockedData: 'd',
  lockedApp: 'a',
  lockedBudget: 'b',
  lockedModelPolicy: 'm',
  lockedKnowledgeVersion: 'k',
  lockedRoleVersions: [{ roleId: 'dm', version: '2' }],
  setId: 'set-1',
  roleId: 'dm',
  scenarioId: 'scenario-s1',
  ...patch,
});

const isCode = (code: string) => (error: unknown) => error instanceof PlatformError && error.code === code;

const advancingClock = (): (() => string) => {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();
};

/** 预登记表内存假库：支持按 id 读、按绑定维度筛选与 INSERT（含唯一冲突/旧库缺列注入）。 */
const fakeDb = (options: { failInsert?: () => never } = {}) => {
  const rows = new Map<string, Record<string, unknown>>();
  const db = {
    prepare(sql: string) {
      return {
        get: (id: unknown) => rows.get(String(id)),
        all: (...args: unknown[]) => {
          if (sql.includes('AND tenant_id=? AND project_id=? AND created_by=?')) {
            return [...rows.values()].filter((row) =>
              row.set_id === args[0] && row.role_id === args[1] && row.scenario_id === args[2]
              && row.tenant_id === args[3] && row.project_id === args[4] && row.created_by === args[5]);
          }
          return [...rows.values()];
        },
        run: (...args: unknown[]) => {
          if (sql.includes('INSERT INTO role_evaluation_preregistrations')) {
            if (options.failInsert !== undefined) options.failInsert();
            const id = String(args[0]);
            if (rows.has(id)) {
              throw new Error('duplicate key value violates unique constraint "role_evaluation_preregistrations_pkey"');
            }
            rows.set(id, {
              preregistration_id: args[0],
              digest: args[1],
              set_id: args[2],
              role_id: args[3],
              scenario_id: args[4],
              content: args[5],
              registered_at: args[6],
              created_by: args[7],
              tenant_id: args[8],
              project_id: args[9],
            });
          }
          return { changes: 1 };
        },
      };
    },
    exec: () => undefined,
  };
  return { db: db as unknown as PgConnection, rows };
};

test('parseStrictInstant：异时区等价按真实时刻解析；缺时区/非法日历/越界/非字符串一律拒绝', () => {
  assert.equal(parseStrictInstant('2026-12-22T00:00:00.000Z'), parseStrictInstant('2026-12-22T08:00:00+08:00'));
  assert.equal(parseStrictInstant('2026-12-22T00:00:00Z'), parseStrictInstant('2026-12-21T19:00:00-05:00'));
  assert.equal(
    (parseStrictInstant('2026-12-22T00:00:00.5Z') ?? 0) - (parseStrictInstant('2026-12-22T00:00:00Z') ?? 0),
    500,
  );
  const badValues: unknown[] = [
    '2026-12-22T00:00:00', '2026-02-30T00:00:00Z', '2026-13-01T00:00:00Z', '2026-12-22T24:00:00Z',
    '2026-12-22T00:00:00+24:00', ' 2026-12-22T00:00:00Z', '2026-12-22T00:00:00.000Z ', 'not-a-time',
    1700000000000, null, undefined, new Date(),
  ];
  for (const bad of badValues) {
    assert.equal(parseStrictInstant(bad), undefined, String(bad));
  }
});

test('register：必须带受信租户/项目绑定；自报不一致拒绝；客户端 now/id/sealed 被剥除，时刻取服务端时钟', () => {
  const fake = fakeDb();
  const port = createRoleEvaluationPreregistrations({ db: fake.db, now: advancingClock() });
  assert.throws(() => port.register(preregInput(), 'qc-1', undefined as never), isCode('ROLE_EVALUATION_INPUT_INVALID'));
  assert.throws(() => port.register(preregInput(), 'qc-1', { tenantId: '', projectId: 'proj-1' }), isCode('ROLE_EVALUATION_INPUT_INVALID'));
  assert.throws(() => port.register(null as never, 'qc-1', BINDING), isCode('ROLE_EVALUATION_INPUT_INVALID'));
  assert.throws(() => port.register(preregInput({ tenantId: 'tenant-x' }), 'qc-1', BINDING), isCode('PREREGISTRATION_MISMATCH'));
  assert.throws(() => port.register(preregInput({ projectId: 'proj-x' }), 'qc-1', BINDING), isCode('PREREGISTRATION_MISMATCH'));
  const created = port.register(
    preregInput({ now: '1999-01-01T00:00:00.000Z', preregistrationId: 'prereg-fake', sealed: true }),
    'qc-1',
    BINDING,
  );
  assert.equal(created.tenantId, 'tenant-1');
  assert.equal(created.projectId, 'proj-1');
  assert.equal(created.registeredAt, '2026-01-01T00:00:00.000Z', '登记时刻只认服务端时钟');
  assert.notEqual(created.preregistrationId, 'prereg-fake');
  const stored = roleEvaluationPreregistrationGetById(fake.db, created.preregistrationId)!;
  assert.equal(stored.tenantId, 'tenant-1');
  assert.equal(stored.projectId, 'proj-1');
  assert.deepEqual(port.get(created.preregistrationId), created);
});

test('register：服务端时刻非法时拒绝 PREREGISTRATION_INVALID', () => {
  const fake = fakeDb();
  const port = createRoleEvaluationPreregistrations({ db: fake.db, now: () => '2026-01-01 00:00:00' });
  assert.throws(() => port.register(preregInput(), 'qc-1', BINDING), isCode('PREREGISTRATION_INVALID'));
});

test('register：strata 映射与污染基准声明随密封快照落库；篡改映射后摘要复算不符拒绝', () => {
  const fake = fakeDb();
  const port = createRoleEvaluationPreregistrations({ db: fake.db, now: advancingClock() });
  const input = preregInput({
    strata: { layers: [{ layer: 'sheet:dm', caseIds: ['case-01'] }, { layer: 'sheet:dbd', caseIds: ['case-02'] }] },
    minClusters: 1,
    contaminationDeclaration: {
      seenIds: [], knownMasterDigests: [], knownAuthors: [],
      noHistory: { seenIds: true, knownMasterDigests: true, knownAuthors: true },
    },
  });
  const created = port.register(input, 'qc-1', BINDING);
  const stored = roleEvaluationPreregistrationGetById(fake.db, created.preregistrationId)!;
  assert.deepEqual(stored.content.strata, {
    layers: [{ layer: 'sheet:dm', caseIds: ['case-01'] }, { layer: 'sheet:dbd', caseIds: ['case-02'] }],
  });
  assert.deepEqual(stored.content.contaminationDeclaration, {
    seenIds: [], knownMasterDigests: [], knownAuthors: [],
    noHistory: { seenIds: true, knownMasterDigests: true, knownAuthors: true },
  });
  assert.equal(
    requireSealedPreregistration(stored, created.preregistrationId).preregistrationDigest,
    created.digest,
  );
  // 篡改留档中的 strata 映射：摘要复算不符必须拒绝。
  const tamperedContent = JSON.parse(JSON.stringify(stored.content)) as Record<string, unknown>;
  tamperedContent.strata = { layers: [{ layer: 'sheet:all', caseIds: ['case-01', 'case-02'] }] };
  assert.throws(
    () => requireSealedPreregistration({ ...stored, content: tamperedContent }, created.preregistrationId),
    isCode('PREREGISTRATION_DIGEST_INVALID'),
  );
  // 旧版字符串数组 strata 与缺污染声明仍可登记（兼容），评测闸按缺映射/缺声明拒绝。
  const legacy = port.register(preregInput({ strata: ['sheet:dm'] }), 'qc-1', BINDING);
  const legacyRow = roleEvaluationPreregistrationGetById(fake.db, legacy.preregistrationId)!;
  assert.deepEqual(legacyRow.content.strata, ['sheet:dm']);
  assert.equal(Object.prototype.hasOwnProperty.call(legacyRow.content, 'contaminationDeclaration'), false);
});

test('旧库历史缺绑定行（缺列）解码为 null 绑定；封存校验拒绝篡改、无效封存时刻与登记时刻不一致', () => {
  const fake = fakeDb();
  const sealed = createPreregistration({ ...(preregInput() as unknown as PreregistrationInput), now: '2026-01-01T00:00:00.000Z' }).seal() as unknown as Record<string, unknown>;
  const digest = computePreregistrationDigest(sealed);
  const snapshot = JSON.parse(canonicalJson({ ...sealed })) as Record<string, unknown>;
  fake.rows.set(String(sealed.preregistrationId), {
    preregistration_id: sealed.preregistrationId,
    digest,
    set_id: 'set-1',
    role_id: 'dm',
    scenario_id: 'scenario-s1',
    content: JSON.stringify(snapshot),
    registered_at: '2026-01-01T00:00:00.000Z',
    created_by: 'qc-1',
  });
  const legacy = roleEvaluationPreregistrationGetById(fake.db, String(sealed.preregistrationId))!;
  assert.equal(legacy.tenantId, null);
  assert.equal(legacy.projectId, null);
  assert.equal(requireSealedPreregistration(legacy, legacy.preregistrationId).schemaVersion, 'preregistration/v1');
  assert.throws(
    () => requireSealedPreregistration({ ...legacy, registeredAt: '2026-01-01T00:00:01.000Z' }, legacy.preregistrationId),
    isCode('PREREGISTRATION_DIGEST_INVALID'),
  );
  assert.throws(
    () => requireSealedPreregistration({ ...legacy, registeredAt: 'not-a-time' }, legacy.preregistrationId),
    isCode('PREREGISTRATION_DIGEST_INVALID'),
  );
  const badNow: Record<string, unknown> = { ...snapshot, now: '2026-01-01 00:00:00' };
  const badDigest = computePreregistrationDigest(badNow);
  badNow.preregistrationDigest = badDigest;
  const badRecord: RoleEvaluationPreregistrationRecord = { ...legacy, content: badNow, digest: badDigest };
  assert.throws(
    () => requireSealedPreregistration(badRecord, legacy.preregistrationId),
    isCode('PREREGISTRATION_DIGEST_INVALID'),
  );
  const tampered = { ...snapshot, seed: 1 };
  assert.throws(
    () => requireSealedPreregistration({ ...legacy, content: tampered }, legacy.preregistrationId),
    isCode('PREREGISTRATION_DIGEST_INVALID'),
  );
});

test('同内容跨时刻重试幂等；被评测消耗后同内容为合法新轮；同毫秒新轮冲突不合并', () => {
  const runs: Array<{ setId: string; createdAt: string; verdict: string }> = [];
  const fake = fakeDb();
  const port = createRoleEvaluationPreregistrations({
    db: fake.db,
    now: advancingClock(),
    evaluationRunsFor: (setId) => runs.filter((run) => run.setId === setId),
  });
  const first = port.register(preregInput(), 'qc-1', BINDING);
  const retry = port.register(preregInput(), 'qc-1', BINDING);
  assert.equal(retry.preregistrationId, first.preregistrationId);
  assert.equal(retry.digest, first.digest);
  assert.equal(retry.registeredAt, first.registeredAt);
  // 绑定不同（项目/租户）或主体不同不是重放，各自生成新登记
  const otherProject = port.register(preregInput(), 'qc-1', { tenantId: 'tenant-1', projectId: 'proj-2' });
  assert.notEqual(otherProject.preregistrationId, first.preregistrationId);
  const otherActor = port.register(preregInput(), 'qc-2', BINDING);
  assert.notEqual(otherActor.preregistrationId, first.preregistrationId);
  // 评测轮消耗了原登记（评测记录引用该摘要 / 登记之后的评测尝试）：同内容再提交是新轮
  runs.push({
    setId: 'set-1',
    createdAt: '2026-01-01T00:00:01.000Z',
    verdict: JSON.stringify({ gate: { preregistrationDigest: first.digest } }),
  });
  const nextRound = port.register(preregInput(), 'qc-1', BINDING);
  assert.notEqual(nextRound.preregistrationId, first.preregistrationId);
  assert.notEqual(nextRound.registeredAt, first.registeredAt);
  // 新轮自身未被消耗前，重试仍幂等返回新轮登记
  const nextRetry = port.register(preregInput(), 'qc-1', BINDING);
  assert.equal(nextRetry.preregistrationId, nextRound.preregistrationId);
  // 固定同一毫秒：已消耗后同内容重评需要新登记，但 id 由内容+时刻派生而冲突 → 显式拒绝而非合并旧登记
  const frozenRuns: Array<{ setId: string; createdAt: string; verdict: string }> = [];
  const frozenFake = fakeDb();
  const frozenPort = createRoleEvaluationPreregistrations({
    db: frozenFake.db,
    now: () => '2026-02-01T00:00:00.000Z',
    evaluationRunsFor: (setId) => frozenRuns.filter((run) => run.setId === setId),
  });
  const frozen = frozenPort.register(preregInput(), 'qc-1', BINDING);
  frozenRuns.push({
    setId: 'set-1',
    createdAt: '2026-02-01T00:00:00.000Z',
    verdict: JSON.stringify({ gate: { preregistrationDigest: frozen.digest } }),
  });
  assert.throws(() => frozenPort.register(preregInput(), 'qc-1', BINDING), isCode('PREREGISTRATION_INVALID'));
  assert.equal(frozenPort.get(frozen.preregistrationId)?.preregistrationId, frozen.preregistrationId);
});

test('CR03：无关拒绝行/非 JSON 记录不算消耗，同内容重试仍幂等；关联评测才开启新轮', () => {
  const runs: Array<{ setId: string; createdAt: string; verdict: string }> = [];
  const fake = fakeDb();
  const port = createRoleEvaluationPreregistrations({
    db: fake.db,
    now: advancingClock(),
    evaluationRunsFor: (setId) => runs.filter((run) => run.setId === setId),
  });
  const first = port.register(preregInput(), 'qc-1', BINDING);
  // 登记之后落下的无关拒绝审计（verdict 未引用本登记摘要/ID）与非 JSON 行：都不算真实关联消耗
  runs.push(
    {
      setId: 'set-1', createdAt: '2026-01-01T00:00:05.000Z',
      verdict: JSON.stringify({ ok: false, code: 'PREREGISTRATION_MISMATCH' }),
    },
    { setId: 'set-1', createdAt: '2026-01-01T00:00:06.000Z', verdict: 'not-json' },
    {
      setId: 'set-1', createdAt: '2026-01-01T00:00:07.000Z',
      verdict: JSON.stringify({ gate: { preregistrationDigest: 'b'.repeat(64) } }),
    },
  );
  const retry = port.register(preregInput(), 'qc-1', BINDING);
  assert.equal(retry.preregistrationId, first.preregistrationId);
  assert.equal(retry.registeredAt, first.registeredAt);
  // 结构化字段引用本登记摘要的评测记录才算消耗 → 同内容再提交为合法新轮
  runs.push({
    setId: 'set-1', createdAt: '2026-01-01T00:00:08.000Z',
    verdict: JSON.stringify({ gate: { preregistrationDigest: first.digest } }),
  });
  const next = port.register(preregInput(), 'qc-1', BINDING);
  assert.notEqual(next.preregistrationId, first.preregistrationId);
});

test('旧库未补租户/项目列时登记写入显式拒绝 ROLE_EVALUATION_STORAGE_NOT_MIGRATED，不静默丢绑定', () => {
  const fake = fakeDb({
    failInsert: () => {
      throw new Error('column "tenant_id" of relation "role_evaluation_preregistrations" does not exist');
    },
  });
  const port = createRoleEvaluationPreregistrations({ db: fake.db, now: advancingClock() });
  assert.throws(() => port.register(preregInput(), 'qc-1', BINDING), isCode('ROLE_EVALUATION_STORAGE_NOT_MIGRATED'));
});
