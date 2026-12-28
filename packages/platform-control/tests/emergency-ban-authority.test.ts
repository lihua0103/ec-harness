/** REL-05 R3/r1（E301-306）契约测试：持久封禁/结案权威存证层（返工后 persistAudit 回调契约）。
 *  无 PG 部分：用受控假连接（同 prepare().get() 契约，PgStatement 结构类型）逐条覆盖正反例；
 *  假连接不实现 run() 写路径——权威模块禁止直写 SQL，审计行只经生产回调（store.audit 替身）写入；
 *  隔离 PG 用例仅当官方隔离链（EC_TEST_PG_RUN + pg-fixture 自有 schema）就绪时执行；未隔离明确 skip，绝不消费裸 DSN。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { PgStatement } from '../src/pg/pg-connection.js';
import { PlatformError } from '../src/registry.js';
import { EmergencyBanRegistry } from '../src/release/emergency-ban.js';
import {
  bannedStepSettleFactOfInTransaction,
  bannedStepSettleRegisterInTransaction,
  createEmergencyBanAuthorityReader,
  emergencyBanBlockedAuditInTransaction,
  emergencyBanFactOfInTransaction,
  emergencyBanFactsInTransaction,
  emergencyBanRegisterInTransaction,
  selectEffectiveBanFact,
  type BannedStepSettleRegisterInput,
  type EmergencyBanAuditAppend,
  type EmergencyBanAuthorityAccess,
} from '../src/release/emergency-ban-authority.js';
import type { EmergencyBanRecord } from '../src/release/emergency-ban.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

type LedgerRow = { sequence: number; actor: string; action: string; target: string; details: string; createdAt: string };

/** 受控假连接：只实现权威层用到的 prepare().get() 只读契约与内存台账（模拟 audit_events）。
 *  run() 一律抛错：权威模块若直写 SQL（绕过 persistAudit）任何用例都会响亮失败。 */
class FakeControlConn {
  readonly rows: LedgerRow[] = [];
  checkpointRow: Record<string, unknown> | undefined;
  /** 置 true 时仅 checkpoint 查询本身故障（锁与审计读正常），模拟 checkpoint 表读失败。 */
  failCheckpointGet = false;
  private nextSequence = 1;

  prepare(sql: string): PgStatement {
    const self = this;
    return {
      run(): { changes: number } { throw new Error('FAKE_CONN_DIRECT_WRITE_FORBIDDEN'); },
      get(...params: unknown[]): Record<string, unknown> | undefined { return self.get(sql, params); },
      all(...params: unknown[]): Array<Record<string, unknown>> { return self.all(sql, params); },
    };
  }

  /** 生产 store.audit 替身：规范化 details 并追加台账（带自增 sequence）。 */
  appendAudit(actor: string, action: string, target: string, details: string): void {
    this.rows.push({ sequence: this.nextSequence++, actor, action, target, details, createdAt: new Date().toISOString() });
  }

  private all(sql: string, params: unknown[]): Array<Record<string, unknown>> {
    if (sql.includes('DISTINCT ON (target)')) {
      const action = params[0] as string;
      const byTarget = new Map<string, LedgerRow>();
      for (const row of this.rows) {
        if (row.action !== action) continue;
        const prev = byTarget.get(row.target);
        if (prev === undefined || row.sequence > prev.sequence) byTarget.set(row.target, row);
      }
      return [...byTarget.values()]
        .sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0))
        .map((row) => ({ sequence: row.sequence, actor: row.actor, target: row.target, details: row.details, created_at: row.createdAt }));
    }
    throw new Error(`FAKE_CONN_UNSUPPORTED_SQL: ${sql.slice(0, 60)}`);
  }

  private get(sql: string, params: unknown[]): Record<string, unknown> | undefined {
    if (this.failCheckpointGet && sql.includes('audit_integrity_checkpoint')) throw new Error('CONN_DEAD');
    if (sql.includes('pg_advisory_xact_lock')) return { locked: 1 };
    if (sql.includes('audit_integrity_checkpoint')) return this.checkpointRow;
    if (sql.includes('FROM audit_events') && sql.includes('requestKind')) {
      const action = params[0] as string;
      const target = params[1] as string;
      const reason = params[2] as string;
      for (let i = this.rows.length - 1; i >= 0; i--) {
        const row = this.rows[i]!;
        if (row.action !== action || row.target !== target) continue;
        try {
          const body = JSON.parse(row.details) as Record<string, unknown>;
          if (body.requestKind === 'dispatch' && body.reason === reason) return { sequence: row.sequence };
        } catch {
          // 非 JSON 历史行不参与 dispatch 去重匹配
        }
      }
      return undefined;
    }
    if (sql.includes('FROM audit_events')) {
      const action = params[0] as string;
      const target = params[1] as string;
      const matches = this.rows.filter((row) => row.action === action && row.target === target);
      if (matches.length === 0) return undefined;
      const last = matches[matches.length - 1];
      return { sequence: last.sequence, actor: last.actor, details: last.details, created_at: last.createdAt };
    }
    throw new Error(`FAKE_CONN_UNSUPPORTED_SQL: ${sql.slice(0, 60)}`);
  }
}

function fakeAccess(conn: FakeControlConn): EmergencyBanAuthorityAccess {
  return { transaction: <T>(action: () => T): T => action(), connection: conn };
}

/** 生产接线替身：persistAudit → store.audit 同事务直追加（correlation 由真实 store 补齐）。 */
function fakeStoreAudit(conn: FakeControlConn, actor: string): (append: EmergencyBanAuditAppend) => void {
  return (append) => conn.appendAudit(actor, append.action, append.target, JSON.stringify(append.details));
}

function banRecord(overrides: Partial<EmergencyBanRecord> = {}): EmergencyBanRecord {
  return {
    appId: 'triage-app', appVersion: '1.0.0', level: 'safety', reason: '临床安全事件',
    actor: 'user:op-1', at: '2026-12-25T00:00:00.000Z',
    blocked: ['read', 'dispatch', 'release', 'download', 'input', 'answer'],
    safetyCancellation: true, ...overrides,
  };
}

function settleInput(overrides: Partial<BannedStepSettleRegisterInput> = {}): BannedStepSettleRegisterInput {
  return {
    runId: 'run-1', appId: 'triage-app', appVersion: '1.0.0', verdict: 'UNKNOWN',
    evidence: { oldTreeStopped: false, sideEffectsProven: false, dependenciesChecked: false },
    settledBy: 'user:op-1', settledAt: '2026-12-25T01:00:00.000Z', ...overrides,
  };
}

test('正例：封禁登记经 persistAudit 恰一次写审计，并经同连接等值回读校验', () => {
  const conn = new FakeControlConn();
  let auditCalls = 0;
  const fact = emergencyBanRegisterInTransaction(conn, banRecord(), (append) => {
    auditCalls++;
    fakeStoreAudit(conn, 'user:op-1')(append);
  });
  assert.equal(auditCalls, 1);
  assert.equal(fact.appId, 'triage-app');
  assert.equal(fact.level, 'safety');
  assert.equal(fact.safetyCancellation, true);
  assert.equal(fact.sequence, 1);
  assert.equal(conn.rows.length, 1);
  assert.equal(conn.rows[0].action, 'RELEASE_EMERGENCY_BANNED');
  assert.equal(conn.rows[0].target, 'triage-app@1.0.0');
  assert.deepEqual(emergencyBanFactOfInTransaction(conn, 'triage-app', '1.0.0'), fact);
});

test('正例：AC-01 有效封禁 safety>normal（精确 normal 不遮蔽通配 safety），同级精确优先通配，未封禁 undefined', () => {
  // R3-B CR-01 更正：旧断言「精确 normal 压过通配 safety」违背 AC-01（safety 恒胜），按主控裁定改。
  const conn = new FakeControlConn();
  emergencyBanRegisterInTransaction(conn, banRecord({ appVersion: '*' }), fakeStoreAudit(conn, 'user:op-1'));
  emergencyBanRegisterInTransaction(conn, banRecord({
    appVersion: '1.0.0', level: 'normal', safetyCancellation: false,
    blocked: ['read', 'dispatch', 'release', 'download'],
  }), fakeStoreAudit(conn, 'user:op-1'));
  const exact = emergencyBanFactOfInTransaction(conn, 'triage-app', '1.0.0');
  assert.equal(exact?.level, 'safety'); // 通配 safety（seq 1）胜精确 normal（seq 2）
  assert.equal(exact?.sequence, 1);
  const wildcard = emergencyBanFactOfInTransaction(conn, 'triage-app', '2.0.0');
  assert.equal(wildcard?.level, 'safety');
  assert.equal(emergencyBanFactOfInTransaction(conn, 'other-app', '1.0.0'), undefined);
  // 同级 exact > wildcard
  const conn2 = new FakeControlConn();
  emergencyBanRegisterInTransaction(conn2, banRecord({
    appVersion: '*', level: 'normal', safetyCancellation: false,
    blocked: ['read', 'dispatch', 'release', 'download'],
  }), fakeStoreAudit(conn2, 'user:op-1'));
  emergencyBanRegisterInTransaction(conn2, banRecord({
    appVersion: '1.0.0', level: 'normal', safetyCancellation: false,
    blocked: ['read', 'dispatch', 'release', 'download'],
  }), fakeStoreAudit(conn2, 'user:op-1'));
  assert.equal(emergencyBanFactOfInTransaction(conn2, 'triage-app', '1.0.0')?.sequence, 2);
  assert.equal(emergencyBanFactOfInTransaction(conn2, 'triage-app', '2.0.0')?.sequence, 1);
});

test('正例：AC-01 同级 exact 较旧（seq1）+ wildcard 较新（seq2）仍 exact 胜（与 sequence 无关）；selectEffectiveBanFact 直接单测', () => {
  const conn = new FakeControlConn();
  emergencyBanRegisterInTransaction(conn, banRecord({
    appVersion: '1.0.0', level: 'normal', safetyCancellation: false,
    blocked: ['read', 'dispatch', 'release', 'download'],
  }), fakeStoreAudit(conn, 'user:op-1')); // seq1 exact
  emergencyBanRegisterInTransaction(conn, banRecord({
    appVersion: '*', level: 'normal', safetyCancellation: false,
    blocked: ['read', 'dispatch', 'release', 'download'],
  }), fakeStoreAudit(conn, 'user:op-1')); // seq2 wildcard 更新
  const fact = emergencyBanFactOfInTransaction(conn, 'triage-app', '1.0.0');
  assert.equal(fact?.sequence, 1); // 同级 exact 胜较新 wildcard
  assert.equal(fact?.level, 'normal');
  // 直接单测选择器：同级 exact 胜；safety 胜 normal；缺一返回另一；都缺 undefined
  const exact = { level: 'normal' as const, tag: 'exact' };
  const wildcard = { level: 'normal' as const, tag: 'wildcard' };
  assert.equal(selectEffectiveBanFact(exact, wildcard)?.tag, 'exact');
  assert.equal(selectEffectiveBanFact({ level: 'normal' as const, tag: 'exact' }, { level: 'safety' as const, tag: 'wildcard' })?.tag, 'wildcard');
  assert.equal(selectEffectiveBanFact({ level: 'safety' as const, tag: 'exact' }, { level: 'normal' as const, tag: 'wildcard' })?.tag, 'exact');
  assert.equal(selectEffectiveBanFact(undefined, wildcard)?.tag, 'wildcard');
  assert.equal(selectEffectiveBanFact(exact, undefined)?.tag, 'exact');
  assert.equal(selectEffectiveBanFact(undefined, undefined), undefined);
});

test('正例：registry 内存路径同样 safety>normal（不因精确 normal 遮蔽通配 safety）', () => {
  const registry = new EmergencyBanRegistry((record) => { void record; });
  registry.ban(banRecord({ appVersion: '*' }));
  registry.ban(banRecord({
    appVersion: '1.0.0', level: 'normal', safetyCancellation: false,
    blocked: ['read', 'dispatch', 'release', 'download'],
  }));
  assert.equal(registry.blocked('triage-app', '1.0.0', 'input'), true); // safety 通配生效
  assert.equal(registry.blocked('triage-app', '1.0.0', 'dispatch'), true);
});

test('正例：registry 注入权威读后判定走持久事实源（blocked(kind) 语义不变）', () => {
  const conn = new FakeControlConn();
  const registry = new EmergencyBanRegistry(undefined, createEmergencyBanAuthorityReader(fakeAccess(conn)));
  registry.ban(banRecord({ appVersion: '*' }), { persist: (record) => emergencyBanRegisterInTransaction(conn, record, fakeStoreAudit(conn, record.actor)) });
  assert.equal(registry.blocked('triage-app', '9.9.9', 'dispatch'), true);
  assert.equal(registry.blocked('triage-app', '9.9.9', 'input'), true);
  assert.equal(registry.blocked('unrelated', '1.0.0', 'dispatch'), false);
});

test('反例：注入权威读后禁回退内存 Map（权威读故障必须显式抛错，不静默放行）', () => {
  const registry = new EmergencyBanRegistry(undefined, {
    banFactOf: () => { throw new Error('LEDGER_DOWN'); },
    banFacts: () => { throw new Error('LEDGER_DOWN'); },
  });
  const conn = new FakeControlConn(); // 写与禁回退读共用同一连接（同事务同连接契约）
  registry.ban(banRecord(), { persist: (record) => emergencyBanRegisterInTransaction(conn, record, fakeStoreAudit(conn, record.actor)) });
  assert.throws(() => registry.verdict('triage-app', '1.0.0', 'dispatch'), /LEDGER_DOWN/);
});

test('反例：注入权威读后 ban 缺 persist 拒绝（EMERGENCY_BAN_PERSIST_REQUIRED）', () => {
  const registry = new EmergencyBanRegistry(undefined, createEmergencyBanAuthorityReader(fakeAccess(new FakeControlConn())));
  assert.throws(() => registry.ban(banRecord()), /EMERGENCY_BAN_PERSIST_REQUIRED/);
  assert.equal(registry.list().length, 0);
});

test('反例：写失败回滚——persistAudit 抛错则台账无半行、事实源不变、内存不登记', () => {
  const conn = new FakeControlConn();
  const persistAudit = (): void => { throw new Error('AUDIT_WRITE_DOWN'); };
  assert.throws(() => emergencyBanRegisterInTransaction(conn, banRecord(), persistAudit), /AUDIT_WRITE_DOWN/);
  assert.throws(() => bannedStepSettleRegisterInTransaction(conn, settleInput(), persistAudit), /AUDIT_WRITE_DOWN/);
  assert.equal(conn.rows.length, 0);
  assert.equal(emergencyBanFactOfInTransaction(conn, 'triage-app', '1.0.0'), undefined);
  const registry = new EmergencyBanRegistry(undefined, createEmergencyBanAuthorityReader(fakeAccess(conn)));
  assert.throws(() => registry.ban(banRecord(), { persist: (record) => emergencyBanRegisterInTransaction(conn, record, persistAudit) }), /AUDIT_WRITE_DOWN/);
  assert.equal(registry.list().length, 0);
});

test('反例：持久写前置失败不内存先行（checkpoint 损坏时 persistAudit 未被调用）', () => {
  const conn = new FakeControlConn();
  const registry = new EmergencyBanRegistry(undefined, createEmergencyBanAuthorityReader(fakeAccess(conn)));
  conn.checkpointRow = { chain_consistent: false, first_broken_sequence: null, complete: true, mode: 'full', verified_at: '2026-12-25T00:00:00.000Z' };
  let auditCalls = 0;
  assert.throws(() => registry.ban(banRecord(), { persist: (record) => emergencyBanRegisterInTransaction(conn, record, () => { auditCalls++; }) }), /CHECKPOINT_CORRUPT/);
  assert.equal(auditCalls, 0);
  // R3-B CR-02：注入权威后 list 只读持久权威，checkpoint 损坏 fail-closed，不回退内存 []
  assert.throws(
    () => registry.list(),
    (error) => error instanceof PlatformError && error.code === 'APP_RELEASE_BAN_AUTHORITY_UNAVAILABLE',
  );
  conn.checkpointRow = undefined; // 恢复合法空库后确认：事实源确实未写入
  assert.equal(registry.list().length, 0);
  assert.equal(emergencyBanFactOfInTransaction(conn, 'triage-app', '1.0.0'), undefined);
});

test('正例：独立用法保持兼容——审计回调写成功才登记内存（不内存先行）', () => {
  const audited: string[] = [];
  const registry = new EmergencyBanRegistry((record) => {
    audited.push(`${record.appId}@${record.appVersion}`);
    if (record.reason === 'fail') throw new Error('AUDIT_DOWN');
  });
  const record = registry.ban(banRecord());
  assert.deepEqual(audited, ['triage-app@1.0.0']);
  assert.equal(registry.blocked('triage-app', '1.0.0', 'dispatch'), true);
  assert.equal(record.safetyCancellation, true);
  const failing = new EmergencyBanRegistry(() => { throw new Error('AUDIT_DOWN'); });
  assert.throws(() => failing.ban(banRecord({ reason: 'fail' })), /AUDIT_DOWN/);
  assert.equal(failing.list().length, 0);
});

test('checkpoint 门：合法新库无 checkpoint 不要求自证；complete=false 正常滞后不误拒', () => {
  const conn = new FakeControlConn();
  assert.equal(emergencyBanFactOfInTransaction(conn, 'triage-app', '1.0.0'), undefined);
  conn.checkpointRow = { chain_consistent: true, first_broken_sequence: null, complete: false, mode: 'full', verified_at: '2026-12-25T00:00:00.000Z' };
  assert.equal(emergencyBanRegisterInTransaction(conn, banRecord(), fakeStoreAudit(conn, 'user:op-1')).sequence, 1);
});

test('反例：checkpoint 已知明确损坏一律拒绝（读与写同拒，fail-closed）', () => {
  const conn = new FakeControlConn();
  conn.checkpointRow = { chain_consistent: false, first_broken_sequence: null, complete: true, mode: 'full', verified_at: '2026-12-25T00:00:00.000Z' };
  assert.throws(() => emergencyBanFactOfInTransaction(conn, 'triage-app', '1.0.0'), /CHECKPOINT_CORRUPT/);
  const conn2 = new FakeControlConn();
  conn2.checkpointRow = { chain_consistent: true, first_broken_sequence: 7, complete: true, mode: 'full', verified_at: '2026-12-25T00:00:00.000Z' };
  assert.throws(() => emergencyBanRegisterInTransaction(conn2, banRecord(), fakeStoreAudit(conn2, 'user:op-1')), /CHECKPOINT_CORRUPT/);
  assert.throws(() => bannedStepSettleRegisterInTransaction(conn2, settleInput(), fakeStoreAudit(conn2, 'user:op-1')), /CHECKPOINT_CORRUPT/);
});

test('反例：checkpoint 查询故障与字段格式不明拒绝（不吞错、不猜格式）', () => {
  const broken = new FakeControlConn();
  broken.failCheckpointGet = true; // 仅 checkpoint 查询故障：链锁仍先成功，错误包装后显式抛出
  assert.throws(() => emergencyBanFactOfInTransaction(broken, 'triage-app', '1.0.0'), /CHECKPOINT_QUERY_FAILED/);
  const conn = new FakeControlConn();
  conn.checkpointRow = { chain_consistent: 'yes', first_broken_sequence: null, complete: true, mode: 'full', verified_at: '2026-12-25T00:00:00.000Z' };
  assert.throws(() => emergencyBanFactOfInTransaction(conn, 'triage-app', '1.0.0'), /CHECKPOINT_FORMAT_UNKNOWN/);
});

test('反例：BANNED 现存 details 格式不明拒绝（兼容校验不猜格式）', () => {
  const conn = new FakeControlConn();
  conn.rows.push({ sequence: 1, actor: 'user:op-1', action: 'RELEASE_EMERGENCY_BANNED', target: 'triage-app@1.0.0', details: '{"level":"panic"}', createdAt: '2026-12-25T00:00:00.000Z' });
  assert.throws(() => emergencyBanFactOfInTransaction(conn, 'triage-app', '1.0.0'), /BAN_DETAILS_FORMAT_UNKNOWN/);
  const conn2 = new FakeControlConn();
  conn2.rows.push({ sequence: 1, actor: 'user:op-1', action: 'RELEASE_EMERGENCY_BANNED', target: 'triage-app@1.0.0', details: 'not-json', createdAt: '2026-12-25T00:00:00.000Z' });
  assert.throws(() => emergencyBanFactOfInTransaction(conn2, 'triage-app', '1.0.0'), /BAN_DETAILS_FORMAT_UNKNOWN/);
});

test('正例：结案同 run 同判同证幂等（重放返回既有记录，persistAudit 不再调用=不重复审计）', () => {
  const conn = new FakeControlConn();
  let auditCalls = 0;
  const persistAudit = (append: EmergencyBanAuditAppend): void => { auditCalls++; fakeStoreAudit(conn, 'user:op-1')(append); };
  const first = bannedStepSettleRegisterInTransaction(conn, settleInput(), persistAudit);
  assert.equal(first.replayed, false);
  assert.equal(first.verdict, 'UNKNOWN');
  assert.equal(first.sequence, 1);
  assert.equal(auditCalls, 1);
  const replay = bannedStepSettleRegisterInTransaction(conn, settleInput({ settledAt: '2026-12-25T02:00:00.000Z' }), persistAudit);
  assert.equal(replay.replayed, true);
  assert.equal(replay.settledAt, first.settledAt);
  assert.equal(replay.sequence, 1);
  assert.equal(auditCalls, 1); // 幂等重放零审计
  assert.equal(conn.rows.length, 1);
});

test('反例：结案冲突拒绝（同 run 不同证据或不同判定），台账不新增', () => {
  const conn = new FakeControlConn();
  bannedStepSettleRegisterInTransaction(conn, settleInput(), fakeStoreAudit(conn, 'user:op-1'));
  assert.throws(() => bannedStepSettleRegisterInTransaction(conn, settleInput({ evidence: { oldTreeStopped: true, sideEffectsProven: false, dependenciesChecked: false } }), fakeStoreAudit(conn, 'user:op-1')), /SETTLE_CONFLICT/);
  assert.throws(() => bannedStepSettleRegisterInTransaction(conn, settleInput({ verdict: 'HELD' }), fakeStoreAudit(conn, 'user:op-1')), /SETTLE_CONFLICT/);
  assert.equal(conn.rows.length, 1);
});

test('正例：bannedStepSettleFactOf 持久读（无内存回退）与 CONTROLLED_RETRY_ALLOWED 存证', () => {
  const conn = new FakeControlConn();
  assert.equal(bannedStepSettleFactOfInTransaction(conn, 'run-1'), undefined);
  bannedStepSettleRegisterInTransaction(conn, settleInput({ verdict: 'CONTROLLED_RETRY_ALLOWED', evidence: { oldTreeStopped: true, sideEffectsProven: true, dependenciesChecked: true } }), fakeStoreAudit(conn, 'user:op-1'));
  const settle = bannedStepSettleFactOfInTransaction(conn, 'run-1');
  assert.equal(settle?.verdict, 'CONTROLLED_RETRY_ALLOWED');
  assert.equal(settle?.runId, 'run-1');
  assert.equal(conn.rows[0].details.includes('"redispatchAllowed":true'), true);
});

test('反例：输入校验拒绝；SETTLED 现存 details 格式不明拒绝；访问面伪对象拒绝', () => {
  const conn = new FakeControlConn();
  assert.throws(() => bannedStepSettleRegisterInTransaction(conn, settleInput({ runId: '' }), fakeStoreAudit(conn, 'user:op-1')), /INPUT_INVALID/);
  assert.throws(() => bannedStepSettleRegisterInTransaction(conn, settleInput({ verdict: 'RETRY_NOW' as never }), fakeStoreAudit(conn, 'user:op-1')), /INPUT_INVALID/);
  assert.throws(() => bannedStepSettleRegisterInTransaction(conn, settleInput({ evidence: null as never }), fakeStoreAudit(conn, 'user:op-1')), /INPUT_INVALID/);
  assert.throws(() => emergencyBanRegisterInTransaction(conn, banRecord({ level: 'panic' as never }), fakeStoreAudit(conn, 'user:op-1')), /INPUT_INVALID/);
  conn.rows.push({ sequence: 1, actor: 'user:op-1', action: 'RELEASE_BANNED_STEP_SETTLED', target: 'run-1', details: '{"appId":"triage-app"}', createdAt: '2026-12-25T01:00:00.000Z' });
  assert.throws(() => bannedStepSettleFactOfInTransaction(conn, 'run-1'), /SETTLE_DETAILS_FORMAT_UNKNOWN/);
  assert.throws(() => createEmergencyBanAuthorityReader({} as unknown as EmergencyBanAuthorityAccess), /ACCESS_INVALID/);
  assert.throws(() => createEmergencyBanAuthorityReader({ transaction: <T>(a: () => T): T => a(), connection: {} as unknown as EmergencyBanAuthorityAccess['connection'] }), /ACCESS_INVALID/);
});

test('CR-02 list：持久封禁清单每 target 取最近、按 target 稳定排序，空库返回 []', () => {
  const conn = new FakeControlConn();
  assert.deepEqual(emergencyBanFactsInTransaction(conn), []);
  emergencyBanRegisterInTransaction(conn, banRecord({ appId: 'b-app', appVersion: '1.0.0' }), fakeStoreAudit(conn, 'user:op-1'));
  emergencyBanRegisterInTransaction(conn, banRecord({ appId: 'a-app', appVersion: '*' }), fakeStoreAudit(conn, 'user:op-1'));
  emergencyBanRegisterInTransaction(conn, banRecord({
    appId: 'a-app', appVersion: '1.0.0', level: 'normal', safetyCancellation: false,
    blocked: ['read', 'dispatch', 'release', 'download'],
  }), fakeStoreAudit(conn, 'user:op-1'));
  const facts = emergencyBanFactsInTransaction(conn);
  assert.deepEqual(facts.map((fact) => `${fact.appId}@${fact.appVersion}`), ['a-app@*', 'a-app@1.0.0', 'b-app@1.0.0']);
  assert.equal(facts.find((fact) => fact.appId === 'a-app' && fact.appVersion === '1.0.0')?.level, 'normal');
  // 同 target 再次登记取最近一条
  emergencyBanRegisterInTransaction(conn, banRecord({ appId: 'b-app', appVersion: '1.0.0', level: 'normal', safetyCancellation: false, blocked: ['read'] }), fakeStoreAudit(conn, 'user:op-1'));
  const latest = emergencyBanFactsInTransaction(conn).find((fact) => fact.appId === 'b-app');
  assert.equal(latest?.level, 'normal');
  assert.equal(latest?.sequence, 4);
});

test('CR-02 list：历史行缺 details.appId/appVersion 按 target 最后一个 @ 回退拆分；非法 target/details fail-closed', () => {
  const conn = new FakeControlConn();
  conn.appendAudit('user:op-1', 'RELEASE_EMERGENCY_BANNED', 'legacy-app@1.0.0', JSON.stringify({
    level: 'normal', reason: '历史', blocked: ['read'], safetyCancellation: false,
  }));
  const facts = emergencyBanFactsInTransaction(conn);
  assert.equal(facts.length, 1);
  assert.equal(facts[0]?.appId, 'legacy-app');
  assert.equal(facts[0]?.appVersion, '1.0.0');
  // 历史 target 无 @ / 空段 → fail-closed
  const badTarget = new FakeControlConn();
  badTarget.appendAudit('user:op-1', 'RELEASE_EMERGENCY_BANNED', 'no-at', JSON.stringify({
    level: 'normal', reason: 'r', blocked: ['read'], safetyCancellation: false,
  }));
  assert.throws(() => emergencyBanFactsInTransaction(badTarget), /BAN_DETAILS_FORMAT_UNKNOWN/);
  const badTarget2 = new FakeControlConn();
  badTarget2.appendAudit('user:op-1', 'RELEASE_EMERGENCY_BANNED', 'legacy-app@', JSON.stringify({
    level: 'normal', reason: 'r', blocked: ['read'], safetyCancellation: false,
  }));
  assert.throws(() => emergencyBanFactsInTransaction(badTarget2), /BAN_DETAILS_FORMAT_UNKNOWN/);
  // details 只给一半身份字段 → fail-closed（不回退拆 target）
  const half = new FakeControlConn();
  half.appendAudit('user:op-1', 'RELEASE_EMERGENCY_BANNED', 'legacy-app@1.0.0', JSON.stringify({
    appId: 'legacy-app', level: 'normal', reason: 'r', blocked: ['read'], safetyCancellation: false,
  }));
  assert.throws(() => emergencyBanFactsInTransaction(half), /BAN_DETAILS_FORMAT_UNKNOWN/);
});

test('CR-02 list：checkpoint 损坏/查询故障 fail-closed，不返回 []', () => {
  const corrupt = new FakeControlConn();
  corrupt.checkpointRow = { chain_consistent: false, first_broken_sequence: null, complete: true, mode: 'full', verified_at: '2026-12-25T00:00:00.000Z' };
  assert.throws(() => emergencyBanFactsInTransaction(corrupt), /CHECKPOINT_CORRUPT/);
  const broken = new FakeControlConn();
  broken.failCheckpointGet = true;
  assert.throws(() => emergencyBanFactsInTransaction(broken), /CHECKPOINT_QUERY_FAILED/);
});

test('registry.list：注入权威读后只读持久事实（不回退内存），权威故障映射 UNAVAILABLE，失租原码透传', () => {
  const conn = new FakeControlConn();
  emergencyBanRegisterInTransaction(conn, banRecord({ appId: 'triage-app', appVersion: '1.0.0' }), fakeStoreAudit(conn, 'user:op-1'));
  const registry = new EmergencyBanRegistry(undefined, createEmergencyBanAuthorityReader(fakeAccess(conn)));
  const listed = registry.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.appId, 'triage-app');
  assert.equal(listed[0]?.appVersion, '1.0.0');
  assert.equal(listed[0]?.level, 'safety');
  assert.equal(listed[0]?.safetyCancellation, true);
  const down = new EmergencyBanRegistry(undefined, {
    banFactOf: () => undefined,
    banFacts: () => { throw new Error('LEDGER_DOWN'); },
  });
  assert.throws(
    () => down.list(),
    (error) => error instanceof PlatformError && error.code === 'APP_RELEASE_BAN_AUTHORITY_UNAVAILABLE',
  );
  const leaseLost = new EmergencyBanRegistry(undefined, {
    banFactOf: () => undefined,
    banFacts: () => { throw new PlatformError('WRITER_LEASE_LOST', 'lease lost'); },
  });
  assert.throws(
    () => leaseLost.list(),
    (error) => error instanceof PlatformError && error.code === 'WRITER_LEASE_LOST',
  );
});

test('CR-03 首拍封禁审计：同 run 同 dispatch reason 原子去重，reason 变补一条，其他 action/requestKind 不干扰', () => {
  const conn = new FakeControlConn();
  const persist = fakeStoreAudit(conn, 'user:op-1');
  const details = (reason: string, state = 'QUEUED') => ({
    appId: 'triage-app', appVersion: '1.0.0', state, requestKind: 'dispatch' as const, reason,
  });
  assert.equal(emergencyBanBlockedAuditInTransaction(conn, { runId: 'run-1', actor: 'user:op-1', details: details('APP_RELEASE_BANNED') }, persist), true);
  assert.equal(emergencyBanBlockedAuditInTransaction(conn, { runId: 'run-1', actor: 'user:op-2', details: details('APP_RELEASE_BANNED', 'RUNNING') }, persist), false);
  // 其他 action 不干扰去重
  conn.appendAudit('user:op-1', 'RUN_DISPATCH_DEFERRED', 'run-1', JSON.stringify({ reason: 'APP_RELEASE_BANNED' }));
  // 同 action 非 dispatch 行不干扰去重
  conn.appendAudit('user:op-1', 'RELEASE_EMERGENCY_BAN_BLOCKED', 'run-1', JSON.stringify({
    appId: 'triage-app', appVersion: '1.0.0', requestKind: 'read',
  }));
  assert.equal(emergencyBanBlockedAuditInTransaction(conn, { runId: 'run-1', actor: 'user:op-1', details: details('APP_RELEASE_BANNED') }, persist), false);
  // 码变补一条
  assert.equal(emergencyBanBlockedAuditInTransaction(conn, { runId: 'run-1', actor: 'user:op-1', details: details('APP_RELEASE_BAN_AUTHORITY_UNAVAILABLE') }, persist), true);
  const blocked = conn.rows.filter((row) => row.action === 'RELEASE_EMERGENCY_BAN_BLOCKED' && row.target === 'run-1');
  assert.equal(blocked.length, 3); // 首条 dispatch + 非 dispatch read + 新 reason
  const dispatchRows = blocked.filter((row) => JSON.parse(row.details).requestKind === 'dispatch');
  assert.equal(dispatchRows.length, 2);
  // 写入失败不吞：persist 抛错整体外抛
  assert.throws(() => emergencyBanBlockedAuditInTransaction(conn, {
    runId: 'run-2', actor: 'user:op-1', details: details('APP_RELEASE_BANNED'),
  }, () => { throw new Error('AUDIT_WRITE_DOWN'); }), /AUDIT_WRITE_DOWN/);
  // 写后回读：persist 未真正落行 → WRITE_NOT_READABLE
  assert.throws(() => emergencyBanBlockedAuditInTransaction(conn, {
    runId: 'run-3', actor: 'user:op-1', details: details('APP_RELEASE_BANNED'),
  }, () => undefined), /WRITE_NOT_READABLE/);
  // outbox 已写同 run 同 dispatch reason 后，直派复用同函数判重 → 不再写（outbox→direct 恰一条）
  const outboxConn = new FakeControlConn();
  outboxConn.appendAudit('op-svc', 'RELEASE_EMERGENCY_BAN_BLOCKED', 'run-4', JSON.stringify(details('APP_RELEASE_BANNED')));
  assert.equal(emergencyBanBlockedAuditInTransaction(outboxConn, {
    runId: 'run-4', actor: 'user:op-1', details: details('APP_RELEASE_BANNED'),
  }, fakeStoreAudit(outboxConn, 'user:op-1')), false);
  assert.equal(outboxConn.rows.length, 1);
});

test('CR-03 首拍封禁审计：checkpoint 损坏/查询故障/格式不明 fail-closed，不落行', () => {
  const corrupt = new FakeControlConn();
  corrupt.checkpointRow = { chain_consistent: false, first_broken_sequence: null, complete: true, mode: 'full', verified_at: '2026-12-25T00:00:00.000Z' };
  const persist = fakeStoreAudit(corrupt, 'user:op-1');
  assert.throws(() => emergencyBanBlockedAuditInTransaction(corrupt, {
    runId: 'run-c', actor: 'user:op-1', details: { appId: 'a', appVersion: '1', requestKind: 'dispatch', reason: 'APP_RELEASE_BANNED' },
  }, persist), /CHECKPOINT_CORRUPT/);
  assert.equal(corrupt.rows.length, 0);
  const broken = new FakeControlConn();
  broken.failCheckpointGet = true;
  assert.throws(() => emergencyBanBlockedAuditInTransaction(broken, {
    runId: 'run-c', actor: 'user:op-1', details: { appId: 'a', appVersion: '1', requestKind: 'dispatch', reason: 'APP_RELEASE_BANNED' },
  }, fakeStoreAudit(broken, 'user:op-1')), /CHECKPOINT_QUERY_FAILED/);
  const formatUnknown = new FakeControlConn();
  formatUnknown.checkpointRow = { chain_consistent: 'yes', first_broken_sequence: null, complete: true, mode: 'full', verified_at: '2026-12-25T00:00:00.000Z' };
  assert.throws(() => emergencyBanBlockedAuditInTransaction(formatUnknown, {
    runId: 'run-c', actor: 'user:op-1', details: { appId: 'a', appVersion: '1', requestKind: 'dispatch', reason: 'APP_RELEASE_BANNED' },
  }, fakeStoreAudit(formatUnknown, 'user:op-1')), /CHECKPOINT_FORMAT_UNKNOWN/);
  assert.equal(formatUnknown.rows.length, 0);
});

test('CR-04 身份一致性：details.appId/appVersion 必须与 target 相等（通配 appId@*），不一致 fail-closed', () => {
  const badApp = new FakeControlConn();
  badApp.appendAudit('user:op-1', 'RELEASE_EMERGENCY_BANNED', 'triage-app@1.0.0', JSON.stringify({
    appId: 'other-app', appVersion: '1.0.0', level: 'normal', reason: 'r', blocked: ['read'], safetyCancellation: false,
  }));
  assert.throws(() => emergencyBanFactsInTransaction(badApp), /BAN_DETAILS_FORMAT_UNKNOWN/);
  assert.throws(() => emergencyBanFactOfInTransaction(badApp, 'triage-app', '1.0.0'), /BAN_DETAILS_FORMAT_UNKNOWN/);
  const badVersion = new FakeControlConn();
  badVersion.appendAudit('user:op-1', 'RELEASE_EMERGENCY_BANNED', 'triage-app@1.0.0', JSON.stringify({
    appId: 'triage-app', appVersion: '2.0.0', level: 'normal', reason: 'r', blocked: ['read'], safetyCancellation: false,
  }));
  assert.throws(() => emergencyBanFactsInTransaction(badVersion), /BAN_DETAILS_FORMAT_UNKNOWN/);
  // 通配 target appId@* 与 details appVersion='*' 相等，合法
  const wildcard = new FakeControlConn();
  emergencyBanRegisterInTransaction(wildcard, banRecord({ appVersion: '*' }), fakeStoreAudit(wildcard, 'user:op-1'));
  assert.equal(emergencyBanFactOfInTransaction(wildcard, 'triage-app', '1.0.0')?.level, 'safety');
  assert.equal(emergencyBanFactsInTransaction(wildcard)[0]?.appVersion, '*');
});

test('CR-06 结案重放：同 runId 同判同证但 appId/appVersion 不同 → SETTLE_CONFLICT 且零新审计', () => {
  const conn = new FakeControlConn();
  bannedStepSettleRegisterInTransaction(conn, settleInput(), fakeStoreAudit(conn, 'user:op-1'));
  assert.throws(
    () => bannedStepSettleRegisterInTransaction(conn, settleInput({ appId: 'other-app' }), fakeStoreAudit(conn, 'user:op-1')),
    /SETTLE_CONFLICT/,
  );
  assert.throws(
    () => bannedStepSettleRegisterInTransaction(conn, settleInput({ appVersion: '2.0.0' }), fakeStoreAudit(conn, 'user:op-1')),
    /SETTLE_CONFLICT/,
  );
  assert.equal(conn.rows.length, 1);
});

test('隔离PG（官方隔离链 EC_TEST_PG_RUN+夹具自有 schema；未隔离明确 skip，绝不消费裸 DSN）', (t) => {
  if (process.env.EC_TEST_PG_RUN === undefined) {
    t.skip('未在隔离运行器内（缺 EC_TEST_PG_RUN）：本轮仅运行无 PG 部分，不连任何实例');
    return;
  }
  const conn = openFixtureDb(t, 'emgauth'); // 事务型夹具：本例 schema 与 DDL 同事务，收尾回滚整体丢弃
  try {
    // 真实库形态＝完整 control-schema：紧急禁令权威要先核审计链可用（audit_integrity_checkpoint 在场），
    // 空库不是合法部署形态；夹具先铺基线，再验证「无禁令记录 → 无禁令事实」。
    conn.exec(readFileSync(new URL('../pg/control-schema.sql', import.meta.url), 'utf8'));
    const fact = conn.transaction(() => emergencyBanFactOfInTransaction(conn, 'pg-gate@app', '0.0.0'));
    assert.equal(fact, undefined);
  } finally {
    closeFixtureDb(conn);
  }
});
