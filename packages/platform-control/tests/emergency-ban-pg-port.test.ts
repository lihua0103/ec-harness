/** REL-05 R3-B r1（窄口先行）：PgPlatformStore 持久封禁/结案窄业务法契约测试。
 *  无 PG 部分：不构造实例、不连库、不伪造任何 PG 环境变量——只核对原型面封装契约
 *  （窄业务法与只读 reader 在场、arity 固定、连接/SQL 直写口不泄漏到原型）。
 *  隔离 PG 用例仅当官方隔离链（EC_TEST_PG_RUN + pg-fixture 自有 schema）就绪时执行：覆盖同连接
 *  登记/回读、精确优先通配、审计恰好一次、结案幂等重放与冲突拒绝、外层事务回滚零残留、跨实例一致；
 *  未隔离明确 skip，绝不消费 DSH_CONTROL_TEST_PG 等任意裸 DSN。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import {
  BANNED_STEP_SETTLE_AUDIT_ACTION,
  EMERGENCY_BAN_AUDIT_ACTION,
  type BannedStepSettleRegisterInput,
} from '../src/release/emergency-ban-authority.js';
import type { EmergencyBanRecord } from '../src/release/emergency-ban.js';
import { openFixtureSchemaUrl } from './pg-fixture.js';

test('窄口原型面：四个窄业务法与只读 reader 在场，arity 固定，连接/SQL 直写口不上原型', () => {
  const proto = PgPlatformStore.prototype as unknown as Record<string, unknown>;
  assert.equal(typeof proto.emergencyBanFactOf, 'function');
  assert.equal(typeof proto.emergencyBanList, 'function');
  assert.equal(typeof proto.emergencyBanBlockedAudit, 'function');
  assert.equal(typeof proto.emergencyBanRegister, 'function');
  assert.equal(typeof proto.bannedStepSettleFactOf, 'function');
  assert.equal(typeof proto.bannedStepSettleRegister, 'function');
  assert.equal(typeof proto.emergencyBanAuthorityReader, 'function');
  assert.equal((proto.emergencyBanFactOf as (...a: unknown[]) => unknown).length, 2);
  assert.equal((proto.emergencyBanList as (...a: unknown[]) => unknown).length, 0);
  assert.equal((proto.emergencyBanBlockedAudit as (...a: unknown[]) => unknown).length, 3);
  assert.equal((proto.emergencyBanRegister as (...a: unknown[]) => unknown).length, 1);
  assert.equal((proto.bannedStepSettleFactOf as (...a: unknown[]) => unknown).length, 1);
  assert.equal((proto.bannedStepSettleRegister as (...a: unknown[]) => unknown).length, 1);
  assert.equal((proto.emergencyBanAuthorityReader as (...a: unknown[]) => unknown).length, 0);
  const names = Object.getOwnPropertyNames(PgPlatformStore.prototype);
  assert.equal(names.includes('connection'), false);
  assert.equal(names.includes('prepare'), false);
  assert.equal(names.includes('run'), false);
  assert.equal(names.includes('exec'), false);
});

function uniqueId(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

function banRecord(overrides: Partial<EmergencyBanRecord> = {}): EmergencyBanRecord {
  return {
    appId: uniqueId('pg-port-app'), appVersion: '1.0.0', level: 'safety', reason: '临床安全演练',
    actor: 'user:pg-port-op', at: new Date().toISOString(),
    blocked: ['read', 'dispatch', 'release', 'download', 'input', 'answer'],
    safetyCancellation: true, ...overrides,
  };
}

function settleInput(overrides: Partial<BannedStepSettleRegisterInput> = {}): BannedStepSettleRegisterInput {
  return {
    runId: uniqueId('pg-port-run'), appId: uniqueId('pg-port-app'), appVersion: '1.0.0',
    verdict: 'UNKNOWN',
    evidence: { oldTreeStopped: false, sideEffectsProven: false, dependenciesChecked: false },
    settledBy: 'user:pg-port-op', settledAt: new Date().toISOString(), ...overrides,
  };
}

function auditCount(store: PgPlatformStore, action: string, target: string): number {
  const row = store.db
    .prepare('SELECT COUNT(*) AS n FROM audit_events WHERE action=? AND target=?')
    .get(action, target) as { n: string | number };
  return Number(row.n);
}

test('隔离PG：窄业务法同连接登记/回读、精确优先通配、审计恰好一次、结案幂等/冲突、外层回滚零残留、跨实例一致（官方隔离链 EC_TEST_PG_RUN+夹具自有 schema；未隔离明确 skip，绝不消费裸 DSN）', (t) => {
  if (process.env.EC_TEST_PG_RUN === undefined) {
    t.skip('未在隔离运行器内（缺 EC_TEST_PG_RUN）：本轮仅运行非 PG 部分，绝不连任何实例');
    return;
  }
  // 官方验证链：pg-fixture 统一入口建自有 schema+control-schema.sql，连接串已 schema 作用域化；
  // 实例不可用 t.skip，环境不一致直接抛错，绝不消费 DSH_CONTROL_TEST_PG 等任意裸 DSN。
  const dsn = openFixtureSchemaUrl(t, 'emgb');
  const store = new PgPlatformStore(dsn);
  try {
    // 同连接登记 + 回读：注册返回值与权威读逐字段一致（同一物理连接同一事务语义）
    const rec = banRecord();
    const fact = store.emergencyBanRegister(rec);
    assert.equal(fact.appId, rec.appId);
    assert.equal(fact.level, 'safety');
    assert.equal(fact.safetyCancellation, true);
    assert.deepEqual(store.emergencyBanFactOf(rec.appId, rec.appVersion), fact);
    // 审计恰好一次（同连接 store.audit 直追加，target=appId@appVersion）
    assert.equal(auditCount(store, EMERGENCY_BAN_AUDIT_ACTION, `${rec.appId}@1.0.0`), 1);
    // 精确优先通配；未封禁 undefined
    store.emergencyBanRegister(banRecord({
      appId: rec.appId, appVersion: '*', level: 'normal', safetyCancellation: false,
    }));
    assert.equal(store.emergencyBanFactOf(rec.appId, '1.0.0')?.level, 'safety');
    assert.equal(store.emergencyBanFactOf(rec.appId, '2.0.0')?.level, 'normal');
    assert.equal(store.emergencyBanFactOf(uniqueId('pg-port-none'), '1.0.0'), undefined);
    // 结案：登记→同 run 同判同证幂等重放（审计不重复）→冲突拒绝→持久读一致
    const input = settleInput({ appId: rec.appId, appVersion: rec.appVersion });
    const first = store.bannedStepSettleRegister(input);
    assert.equal(first.replayed, false);
    const replay = store.bannedStepSettleRegister({ ...input, settledAt: new Date().toISOString() });
    assert.equal(replay.replayed, true);
    assert.equal(replay.sequence, first.sequence);
    assert.equal(auditCount(store, BANNED_STEP_SETTLE_AUDIT_ACTION, input.runId), 1);
    assert.throws(
      () => store.bannedStepSettleRegister({ ...input, verdict: 'HELD' }),
      /EMERGENCY_BAN_AUTHORITY_SETTLE_CONFLICT/,
    );
    assert.equal(auditCount(store, BANNED_STEP_SETTLE_AUDIT_ACTION, input.runId), 1);
    assert.deepEqual(store.bannedStepSettleFactOf(input.runId), first);
    assert.equal(store.bannedStepSettleFactOf(uniqueId('pg-port-none')), undefined);
    // 外层事务回滚零残留：事务内登记后强制抛错，事实源与审计都无半行
    const rolled = banRecord();
    assert.throws(() => store.transaction(() => {
      store.emergencyBanRegister(rolled);
      throw new Error('PG_PORT_FORCE_ROLLBACK');
    }), /PG_PORT_FORCE_ROLLBACK/);
    assert.equal(store.emergencyBanFactOf(rolled.appId, rolled.appVersion), undefined);
    assert.equal(auditCount(store, EMERGENCY_BAN_AUDIT_ACTION, `${rolled.appId}@${rolled.appVersion}`), 0);
    // 只读 reader：仅 banFactOf/banFacts 面，走持久事实源（通配命中、未封禁 undefined）
    const reader = store.emergencyBanAuthorityReader();
    assert.equal(reader.banFactOf(rec.appId, '9.9.9')?.level, 'normal');
    assert.equal(reader.banFactOf(uniqueId('pg-port-none'), '1.0.0'), undefined);
    assert.equal(reader.banFacts().some((fact) => fact.appId === rec.appId && fact.appVersion === '1.0.0' && fact.level === 'safety'), true);
    assert.equal(store.emergencyBanList().some((fact) => fact.appId === rec.appId && fact.appVersion === '*' && fact.level === 'normal'), true);
    // 跨实例一致：第二个 store 实例（同隔离实例）读同一持久事实源，无内存回退
    const second = new PgPlatformStore(dsn);
    try {
      assert.deepEqual(second.emergencyBanFactOf(rec.appId, rec.appVersion), fact);
      assert.deepEqual(second.bannedStepSettleFactOf(input.runId), first);
    } finally {
      second.close();
    }
  } finally {
    store.close();
  }
});
