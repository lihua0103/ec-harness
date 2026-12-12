import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CONTROL_SCHEMA_VERSION, PlatformStore } from '../src/store.js';
import type { DecisionPolicyRecord } from '../src/decision-store.js';

const readonly = (path: string): DatabaseSync => new DatabaseSync(path, { readOnly: true, allowExtension: false });
const pragmaNumber = (db: DatabaseSync, pragma: string): number =>
  Number((db.prepare(`PRAGMA ${pragma}`).get() ?? { [pragma]: 0 })[pragma]);
const tableExists = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 AS one FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
const indexExists = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 AS one FROM sqlite_master WHERE type='index' AND name=?").get(name) !== undefined;
const policyStatus = (db: DatabaseSync, policyId: string): string | undefined => {
  const row = db.prepare('SELECT status FROM decision_policies WHERE policy_id=?').get(policyId);
  return row ? String(row.status) : undefined;
};

const policyRecord = (
  policyId: string,
  scope: DecisionPolicyRecord['scope'],
  scenarioId: string | undefined,
  version: number,
): DecisionPolicyRecord => ({
  policyId,
  scope,
  ...(scenarioId !== undefined ? { scenarioId } : {}),
  version,
  status: 'active',
  document: JSON.stringify({ goal: `policy ${policyId}` }),
  createdBy: 'tester',
  createdAt: '2026-01-01T00:00:00.000Z',
});

const modelCatalogRow = () => ({
  catalogId: 'catalog-decision-test',
  runtimeBundleDigest: 'digest-decision-test',
  entries: [],
  catalogDigest: 'digest-decision-test',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

/** v3/v4 两级阶梯新增的全部业务表。 */
const NEW_TABLES = [
  'decision_policies', 'decision_audit', 'formations', 'formation_steps', 'formation_step_claims', 'formation_handoffs',
];

test('a store stopped at v2 upgrades through the normal entry with the new tables and its data intact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const stopped = new PlatformStore(path, { schemaTargetVersion: 2 });
    stopped.modelCatalogPut(modelCatalogRow());
    stopped.close();
    const before = readonly(path);
    try {
      assert.equal(pragmaNumber(before, 'user_version'), 2);
      for (const name of NEW_TABLES) assert.equal(tableExists(before, name), false, `${name} 不应存在于 v2`);
    } finally {
      before.close();
    }

    const store = new PlatformStore(path);
    const ro = readonly(path);
    try {
      assert.equal(pragmaNumber(ro, 'user_version'), CONTROL_SCHEMA_VERSION);
      assert.equal(pragmaNumber(ro, 'application_id'), 1162038092);
      for (const name of NEW_TABLES) assert.equal(tableExists(ro, name), true, `${name} 缺失`);
      assert.equal(indexExists(ro, 'decision_policy_scenario_active'), true);
      assert.equal(indexExists(ro, 'decision_policy_global_active'), true);
      assert.equal(indexExists(ro, 'formation_steps_state'), true);
      assert.equal(store.modelCatalogGet()?.catalogId, modelCatalogRow().catalogId, '升级后原数据不变');
    } finally {
      ro.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a second active policy in the same scope retires the previous one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      store.decisionPolicyPut(policyRecord('p-scen-1', 'scenario', 'scenario.a', 1));
      const first = store.decisionPolicyGetActive('scenario', 'scenario.a');
      assert.equal(first?.policyId, 'p-scen-1');
      assert.equal(first?.scope, 'scenario');
      assert.equal(first?.scenarioId, 'scenario.a');
      store.decisionPolicyPut(policyRecord('p-scen-2', 'scenario', 'scenario.a', 2));
      assert.equal(store.decisionPolicyGetActive('scenario', 'scenario.a')?.policyId, 'p-scen-2');
      assert.equal(store.decisionPolicyGetActive('scenario', 'scenario.b'), undefined);
      // 全局与场景互不挤占；全局同样只留一条 active。
      store.decisionPolicyPut(policyRecord('p-global-1', 'global', undefined, 1));
      store.decisionPolicyPut(policyRecord('p-global-2', 'global', undefined, 2));
      assert.equal(store.decisionPolicyGetActive('scenario', 'scenario.a')?.policyId, 'p-scen-2');
      assert.equal(store.decisionPolicyGetActive('global')?.policyId, 'p-global-2');

      const ro = readonly(path);
      try {
        assert.equal(policyStatus(ro, 'p-scen-1'), 'retired');
        assert.equal(policyStatus(ro, 'p-global-1'), 'retired');
        assert.equal(policyStatus(ro, 'p-scen-2'), 'active');
        assert.equal(policyStatus(ro, 'p-global-2'), 'active');
      } finally {
        ro.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inserting an already retired policy leaves the current active policy untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const ro = readonly(path);
    try {
      store.decisionPolicyPut(policyRecord('p-live', 'scenario', 'scenario.a', 1));
      // 归档一条 retired 历史：不得误退现役的 p-live。
      store.decisionPolicyPut({ ...policyRecord('p-old', 'scenario', 'scenario.a', 0), status: 'retired' });
      assert.equal(store.decisionPolicyGetActive('scenario', 'scenario.a')?.policyId, 'p-live');
      assert.equal(policyStatus(ro, 'p-live'), 'active');
      assert.equal(policyStatus(ro, 'p-old'), 'retired');
    } finally {
      ro.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a second active policy for the same scenario is rejected by the partial unique index', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    const ro = readonly(path);
    try {
      store.decisionPolicyPut(policyRecord('p-scen-1', 'scenario', 'scenario.a', 1));
      // store 的正常路径会先退现役、不触碰索引；只有绕过 retire 步骤的写入者才会走到
      // 部分唯一索引的拒绝路径，这里用第二个连接模拟它。
      const bypass = new DatabaseSync(path, { allowExtension: false });
      try {
        assert.throws(
          () =>
            bypass
              .prepare(
                'INSERT INTO decision_policies(policy_id,scope,scenario_id,version,status,document,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)',
              )
              .run('p-scen-2', 'scenario', 'scenario.a', 2, 'active', '{}', 'tester', '2026-01-01T00:00:00.000Z'),
          /UNIQUE/,
        );
      } finally {
        bypass.close();
      }
      // 库内仍只有第一条 active。
      assert.equal(store.decisionPolicyGetActive('scenario', 'scenario.a')?.policyId, 'p-scen-1');
      assert.equal(policyStatus(ro, 'p-scen-2'), undefined);
    } finally {
      ro.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('decision audit rows append with increasing sequences and keep the recorded facts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-decision-store-'));
  const path = join(dir, 'control.sqlite');
  try {
    const store = new PlatformStore(path);
    try {
      const first = store.decisionAuditAppend({
        runId: 'run-1',
        workId: 'work-1',
        action: 'AUTONOMY_DECISION',
        scenarioId: 'scenario.a',
        roleId: 'clinical.dm',
        autonomyLevel: 'confirm-first',
        rejected: true,
        reason: '超出封闭清单',
        basis: 'policy p-scen-1 capabilityLimits',
        policyVersion: 1,
        correlationId: 'corr-1',
        createdAt: '2026-01-02T00:00:00.000Z',
      });
      const second = store.decisionAuditAppend({
        action: 'AUTONOMY_DECISION',
        autonomyLevel: 'autonomous',
        rejected: false,
        basis: 'global policy',
        createdAt: '2026-01-02T00:01:00.000Z',
      });
      assert.equal(first, 1);
      assert.equal(second, 2);
      const ro = readonly(path);
      try {
        const rows = ro.prepare('SELECT * FROM decision_audit ORDER BY sequence').all();
        assert.equal(rows.length, 2);
        assert.equal(rows[0].run_id, 'run-1');
        assert.equal(rows[0].rejected, 1);
        assert.equal(rows[0].policy_version, 1);
        assert.equal(rows[1].run_id, null);
        assert.equal(rows[1].rejected, 0);
        assert.equal(rows[1].policy_version, null);
      } finally {
        ro.close();
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
