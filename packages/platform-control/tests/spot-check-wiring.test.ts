// 抽检接线：用临时目录里的自建库跑通工厂——未匹配返回 null、空列表、非法过滤条件、
// 受影响范围两数组与已裁决样本再裁决的拒绝；夹具全部现场合成，不读既有库文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyBaseSchema } from '../src/schema-tables.js';
import { applyDecisionSchema } from '../src/decision-schema.js';
import { applyAutonomySchema } from '../src/autonomy-schema.js';
import { applySpotCheckSchema } from '../src/autonomy/spot-check-schema.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { spotCheckInsert, type SpotCheckRecord } from '../src/autonomy/spot-check-store.js';
import { createSpotCheckWiring, type SpotCheckWiring } from '../src/wiring/spot-check-wiring.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const principal: Principal = { actorId: 'qc.lead', kind: 'operator' };

/** 临时目录 + 自建库：基础表、决策审计、自治审计与三张抽检表；调用方负责 close 与清理。 */
const tempDb = async (): Promise<{ dir: string; db: DatabaseSync }> => {
  const dir = await mkdtemp(join(tmpdir(), 'platform-spot-check-wiring-'));
  const db = new DatabaseSync(join(dir, 'spot-check.sqlite'));
  applyBaseSchema(db);
  applyDecisionSchema(db);
  applyAutonomySchema(db);
  applySpotCheckSchema(db);
  return { dir, db };
};

/** 一条待裁决样本；默认决策审计来源、A2 档位、带 run/work 与角色场景。 */
const sampleRecord = (patch: Partial<SpotCheckRecord> = {}): SpotCheckRecord => ({
  sampleId: 'spot:DECISION_AUDIT:1',
  sourceKind: 'DECISION_AUDIT',
  sourceRef: '1',
  runId: 'run-1',
  workId: 'work-1',
  action: 'run.create',
  level: 'A2',
  roleId: 'clinical.dm',
  scenarioId: 'scenario.a',
  subject: 'run.create',
  reason: 'RANDOM',
  sampledAt: at(0),
  status: 'PENDING',
  verdictBy: null,
  verdictAt: null,
  verdictNote: null,
  planJson: null,
  appliedAt: null,
  ...patch,
});

/** 接线：鉴权全放行，时钟固定，策略取全检（采样不在本文件断言范围）。 */
const wiringOf = (db: DatabaseSync): SpotCheckWiring => createSpotCheckWiring({
  db,
  policyOf: () => ({ rateByLevel: { A2: 1, A3: 1 }, seed: 'seed-1' }),
  authorize: () => { /* 全放行；拒绝路径由 routes 测试覆盖 */ },
  now: () => at(600),
});

/** 一条 Run 行：runs 表非空列全部给值。 */
const insertRun = (db: DatabaseSync, runId = 'run-1', workId = 'work-1'): void => {
  db.prepare(
    `INSERT INTO runs(run_id,work_id,app_id,app_version,release_digest,plan_digest,state,revision,
      input_digest,input_body,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(runId, workId, 'app-1', '1.0.0', 'digest-1', 'plan-1', 'RUNNING', 1, 'input-1', '{}', '{}', at(0), at(0));
};

/** 一条交付包行：归属 work-1。 */
const insertPackage = (db: DatabaseSync, packageId = 'pkg-work-1', workId = 'work-1'): void => {
  db.prepare(
    `INSERT INTO delivery_packages(package_id,work_id,run_id,app_id,state,package_digest,body,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?)`,
  ).run(packageId, workId, 'run-1', 'app-1', 'SEALED', 'digest-1', '{}', at(0), at(0));
};

const codeOf = (error: unknown): string => (error instanceof PlatformError ? error.code : '');

test('未匹配的路径返回 null', async () => {
  const { dir, db } = await tempDb();
  try {
    const wiring = wiringOf(db);
    const result = await wiring.handle('GET', ['api', 'works'], new URLSearchParams(), async () => undefined, principal);
    assert.equal(result, null);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('空库列表：200 且 items 为空', async () => {
  const { dir, db } = await tempDb();
  try {
    const wiring = wiringOf(db);
    const listed = await wiring.handle(
      'GET', ['api', 'spot-checks'], new URLSearchParams(), async () => undefined, principal,
    );
    assert.equal(listed?.status, 200);
    assert.deepEqual(listed?.body, { items: [], total: 0 });
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('非法 state 按入参非法拒绝', async () => {
  const { dir, db } = await tempDb();
  try {
    const wiring = wiringOf(db);
    await assert.rejects(
      () => wiring.handle(
        'GET', ['api', 'spot-checks'], new URLSearchParams({ state: 'UNKNOWN' }), async () => undefined, principal,
      ),
      (error: unknown) => codeOf(error) === 'SPOT_CHECK_INPUT_INVALID',
    );
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('受影响范围返回 runs 与 packages 两个数组', async () => {
  const { dir, db } = await tempDb();
  try {
    insertRun(db);
    insertPackage(db);
    spotCheckInsert(db, sampleRecord());
    const wiring = wiringOf(db);
    const judged = await wiring.handle(
      'POST',
      ['api', 'spot-checks', 'spot:DECISION_AUDIT:1', 'verdict'],
      new URLSearchParams(),
      async () => ({ verdict: 'MISJUDGED', rootCause: '证据不足', evidenceRefs: ['artifact:abc'] }),
      principal,
    );
    assert.equal(judged?.status, 200);

    const affected = await wiring.handle(
      'GET', ['api', 'spot-checks', 'spot:DECISION_AUDIT:1', 'affected'], new URLSearchParams(),
      async () => undefined, principal,
    );
    assert.equal(affected?.status, 200);
    const scope = affected?.body as { runs: Array<{ runId: string }>; packages: Array<{ packageId: string }> };
    assert.deepEqual(scope.runs.map((run) => run.runId), ['run-1']);
    assert.deepEqual(scope.packages.map((pkg) => pkg.packageId), ['pkg-work-1']);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('已裁决样本再裁决抛 SPOT_CHECK_ALREADY_VERDICTED', async () => {
  const { dir, db } = await tempDb();
  try {
    spotCheckInsert(db, sampleRecord());
    const wiring = wiringOf(db);
    const first = await wiring.handle(
      'POST', ['api', 'spot-checks', 'spot:DECISION_AUDIT:1', 'verdict'], new URLSearchParams(),
      async () => ({ verdict: 'CORRECT', note: '处置正确' }), principal,
    );
    assert.equal(first?.status, 200);
    await assert.rejects(
      () => wiring.handle(
        'POST', ['api', 'spot-checks', 'spot:DECISION_AUDIT:1', 'verdict'], new URLSearchParams(),
        async () => ({ verdict: 'CORRECT' }), principal,
      ),
      (error: unknown) => codeOf(error) === 'SPOT_CHECK_ALREADY_VERDICTED',
    );
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
