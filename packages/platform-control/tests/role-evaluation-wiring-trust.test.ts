/** S7b/W5D3 接线信任：受信装配的运行事实读口与 attempt 读口 fail-closed；执行运行时缓存按 store+db+now 隔离。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { attachRoleEvaluationGateRuntime, configureControlService } from '../src/bootstrap.js';
import {
  clearRoleEvaluationGateRuntime,
  roleEvaluationGateRuntime,
  type PairedClusterBootstrapPort,
} from '../src/training/role-evaluation-gate.js';
import { actualRunFactsOf, wireRoleEvaluationGateService } from '../src/training/role-evaluation-wiring.js';

const dbOf = (get: () => unknown, throwError?: () => Error): PgConnection => ({
  prepare: () => ({
    get: () => {
      if (throwError !== undefined) throw throwError();
      return get();
    },
  }),
}) as unknown as PgConnection;

test('S7b 接线信任：actualRunFactsOf 双列租户不一致按缺证，缺 org_id 列显式迁移错误', () => {
  const mismatch = actualRunFactsOf(dbOf(() => ({
    run_id: 'run-1',
    created_at: '2026-12-22T01:00:00.000Z',
    project_id: 'proj-1',
    run_org_id: 'tenant-a',
    work_org_id: 'tenant-b',
  })))('run-1');
  assert.deepEqual(mismatch, {
    runId: 'run-1',
    createdAt: '2026-12-22T01:00:00.000Z',
    tenantId: null,
    projectId: 'proj-1',
  });
  assert.equal(actualRunFactsOf(dbOf(() => undefined))('run-missing'), undefined);
  assert.throws(
    () => actualRunFactsOf(dbOf(() => undefined, () => new Error('no such column: org_id')))('run-1'),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_STORAGE_NOT_MIGRATED',
  );
});

test('S7b 接线信任：缺 bootstrap 实现装配即拒，不静默降级', () => {
  assert.throws(
    () => wireRoleEvaluationGateService({
      db: {} as PgConnection,
      now: () => '2026-12-22T00:00:00.000Z',
      bootstrap: undefined as unknown as PairedClusterBootstrapPort,
    }),
    (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_GATE_UNAVAILABLE',
  );
});

test('W5D 接线信任：生产执行运行时的五口注入评测闸，运行时原样随接线结果返回', () => {
  const bootstrap = (() => ({ status: 'OK' })) as unknown as PairedClusterBootstrapPort;
  const execution = {
    ports: {
      actualAttempts: () => undefined,
      actualSafetyGate: () => undefined,
      actualContaminationClusters: () => undefined,
      actualScoringReceipts: () => undefined,
      actualArmSnapshots: () => undefined,
    },
    execute: () => ({ ok: true }),
  };
  const wiring = wireRoleEvaluationGateService({
    db: {} as PgConnection,
    now: () => '2026-12-22T00:00:00.000Z',
    bootstrap,
    execution,
  });
  assert.equal(wiring.execution, execution);
  assert.equal(typeof wiring.gate.run, 'function');
  const withoutExecution = wireRoleEvaluationGateService({
    db: {} as PgConnection,
    now: () => '2026-12-22T00:00:00.000Z',
    bootstrap,
  });
  assert.equal('execution' in withoutExecution, false);
});

const factoryDb = (): PgConnection => ({
  prepare: () => ({ run: () => ({}), get: () => undefined, all: () => [] }),
  transaction: (action: () => unknown) => action(),
} as unknown as PgConnection);

const factoryStoreOf = (db: PgConnection) => ({ db, runGet: () => undefined });

const serviceOf = (store: unknown) => new Proxy({}, {
  get(_target, property) {
    if (property === 'getStorePort') return () => store;
    if (property === 'getKnowledgeAccess') return () => undefined;
    return () => undefined;
  },
}) as unknown as Parameters<typeof configureControlService>[0];

test('W5D3 CR04 生产执行运行时缓存：公开入口下同组 store+db+now 复用，同库不同 store/now 隔离', () => {
  const db = factoryDb();
  const storeA = factoryStoreOf(db);
  const storeB = factoryStoreOf(db);
  const nowA = (): string => '2026-12-23T00:00:00.000Z';
  const nowB = (): string => '2026-12-23T00:00:00.000Z';
  const bootstrap = (() => ({ status: 'OK' })) as unknown as PairedClusterBootstrapPort;
  const config = {} as Parameters<typeof configureControlService>[1];
  configureControlService(serviceOf(storeA), config);
  attachRoleEvaluationGateRuntime({ db, now: nowA, bootstrap });
  const first = roleEvaluationGateRuntime()?.execution;
  assert.ok(first !== undefined && first.ports !== undefined, '公开入口应注册完整生产执行运行时');
  // 同组 store+db+now 复用同一实例
  attachRoleEvaluationGateRuntime({ db, now: nowA, bootstrap });
  assert.equal(roleEvaluationGateRuntime()?.execution, first, '同组 store+db+now 必须复用');
  // 同 db/store 不同 now 隔离
  attachRoleEvaluationGateRuntime({ db, now: nowB, bootstrap });
  const byNow = roleEvaluationGateRuntime()?.execution;
  assert.ok(byNow !== undefined && byNow.ports !== undefined);
  assert.notEqual(byNow, first, '不同 now 不得复用旧执行运行时');
  // 同 db/now 不同 store 隔离
  configureControlService(serviceOf(storeB), config);
  attachRoleEvaluationGateRuntime({ db, now: nowA, bootstrap });
  const byStore = roleEvaluationGateRuntime()?.execution;
  assert.ok(byStore !== undefined && byStore.ports !== undefined);
  assert.notEqual(byStore, first, '不同 store 不得复用旧执行运行时');
  assert.notEqual(byStore, byNow, '不同 store/now 不得复用旧执行运行时');
  // 新组再次同组复用
  attachRoleEvaluationGateRuntime({ db, now: nowA, bootstrap });
  assert.equal(roleEvaluationGateRuntime()?.execution, byStore, '新组同组必须复用');
  clearRoleEvaluationGateRuntime();
});
