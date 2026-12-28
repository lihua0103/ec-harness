/** REL-05 R3-B r1：服务层紧急封禁接线契约测试（纯内存替身走真实服务原型方法，不连 PG）。
 *  覆盖：五门受控裁定（合法权威空读放行/命中/权威读故障分开码）、封禁写先持久后内存
 *  （不内存先行、production 无内存回落）、safety 取消失败不回滚封禁、结案绑定真实 run
 *  （不信调用输入）+ 重放保留原操作者 + 冲突拒绝（store 同事务判重/审计，服务不重复审计、
 *  无内存缓存）、input/answer 门真实路径（命中写审计受控拒、空读零审计、故障固定异码）。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PgStatement } from '../src/pg/pg-connection.js';
import { PlatformError } from '../src/registry.js';
import { PlatformControlService } from '../src/service.js';
import { EmergencyBanRegistry, type EmergencyBanRecord } from '../src/release/emergency-ban.js';
import {
  bannedStepSettleFactOfInTransaction,
  bannedStepSettleRegisterInTransaction,
  createEmergencyBanAuthorityReader,
  emergencyBanFactOfInTransaction,
  emergencyBanRegisterInTransaction,
  type BannedStepSettleRegisterInput,
  type EmergencyBanAuditAppend,
} from '../src/release/emergency-ban-authority.js';
import {
  EMERGENCY_BAN_AUTHORITY_UNAVAILABLE,
  EMERGENCY_BAN_INPUT_INVALID,
  emergencyBanGateVerdict,
  isEmergencyBanControlledDispatchCode,
} from '../src/release/emergency-ban-service.js';

/** 受控假连接：权威层只读契约（prepare().get()）+ 内存 audit_events 台账；run() 一律抛错
 *  （权威模块禁止直写 SQL，审计行只经生产回调/store.audit 替身写入）。 */
class LedgerConn {
  readonly rows: Array<{ sequence: number; actor: string; action: string; target: string; details: string; createdAt: string }> = [];
  private nextSequence = 1;

  prepare(sql: string): PgStatement {
    const self = this;
    return {
      run(): { changes: number } { throw new Error('FAKE_CONN_DIRECT_WRITE_FORBIDDEN'); },
      get(...params: unknown[]): Record<string, unknown> | undefined { return self.get(sql, params); },
      all(...params: unknown[]): Array<Record<string, unknown>> { return self.all(sql, params); },
    };
  }

  appendAudit(actor: string, action: string, target: string, details: string): void {
    this.rows.push({ sequence: this.nextSequence++, actor, action, target, details, createdAt: new Date().toISOString() });
  }

  private all(sql: string, params: unknown[]): Array<Record<string, unknown>> {
    if (sql.includes('DISTINCT ON (target)')) {
      const action = params[0] as string;
      const byTarget = new Map<string, { sequence: number; actor: string; action: string; target: string; details: string; createdAt: string }>();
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
    if (sql.includes('pg_advisory_xact_lock')) return { locked: 1 };
    if (sql.includes('audit_integrity_checkpoint')) return undefined; // 合法新库无 checkpoint 直接放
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
          // 非 JSON 行不参与去重匹配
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

const readerOf = (conn: LedgerConn): ReturnType<typeof createEmergencyBanAuthorityReader> =>
  createEmergencyBanAuthorityReader({ transaction: <T>(action: () => T): T => action(), connection: conn });

const persistAuditFor = (conn: LedgerConn, actor: string): ((append: EmergencyBanAuditAppend) => void) =>
  (append) => conn.appendAudit(actor, append.action, append.target, JSON.stringify(append.details));

const banRecord = (overrides: Partial<EmergencyBanRecord> = {}): EmergencyBanRecord => ({
  appId: 'triage-app', appVersion: '1.0.0', level: 'safety', reason: '临床安全事件',
  actor: 'user:op-1', at: '2026-12-25T00:00:00.000Z',
  blocked: ['read', 'dispatch', 'release', 'download', 'input', 'answer'],
  safetyCancellation: true, ...overrides,
});

const settleInput = (overrides: Partial<BannedStepSettleRegisterInput> = {}): BannedStepSettleRegisterInput => ({
  runId: 'run-1', appId: 'triage-app', appVersion: '1.0.0', verdict: 'UNKNOWN',
  evidence: { oldTreeStopped: false, sideEffectsProven: false, dependenciesChecked: false },
  settledBy: 'user:op-1', settledAt: '2026-12-25T01:00:00.000Z', ...overrides,
});

test('门裁定：合法权威空读放行；命中 BLOCKED；权威读故障固定异码（与命中分开），下游抛码不伪装政策阻断', () => {
  assert.equal(emergencyBanGateVerdict(new EmergencyBanRegistry(undefined, readerOf(new LedgerConn())), 'triage-app', '1.0.0', 'dispatch'), 'ALLOWED');
  const conn = new LedgerConn();
  emergencyBanRegisterInTransaction(conn, banRecord(), persistAuditFor(conn, 'user:op-1'));
  assert.equal(emergencyBanGateVerdict(new EmergencyBanRegistry(undefined, readerOf(conn)), 'triage-app', '1.0.0', 'dispatch'), 'BLOCKED_FROZEN_FOR_AUDIT');
  const faulty = new EmergencyBanRegistry(undefined, {
    banFactOf: () => { throw new Error('LEDGER_DOWN'); },
    banFacts: () => { throw new Error('LEDGER_DOWN'); },
  });
  assert.throws(
    () => emergencyBanGateVerdict(faulty, 'triage-app', '1.0.0', 'dispatch'),
    (error) => error instanceof PlatformError && error.code === EMERGENCY_BAN_AUTHORITY_UNAVAILABLE,
  );
  assert.equal(isEmergencyBanControlledDispatchCode('APP_RELEASE_BANNED'), true);
  assert.equal(isEmergencyBanControlledDispatchCode(EMERGENCY_BAN_AUTHORITY_UNAVAILABLE), true);
  assert.equal(isEmergencyBanControlledDispatchCode('DISPATCH_FAILED'), false);
  assert.equal(isEmergencyBanControlledDispatchCode('WORKER_TEMPORARY'), false);
  assert.equal(emergencyBanFactOfInTransaction(new LedgerConn(), 'triage-app', '1.0.0'), undefined);
});

test('emergencyBanRelease：先持久成功（store 同事务锁+审计+回读）才登记；恰一次 RELEASE_EMERGENCY_BANNED；持久失败内存不登记', async () => {
  const conn = new LedgerConn();
  const registry = new EmergencyBanRegistry(undefined, readerOf(conn));
  const service = {
    policy: { authorize: () => undefined },
    emergencyBans: registry,
    store: { emergencyBanRegister: (record: EmergencyBanRecord) => emergencyBanRegisterInTransaction(conn, record, persistAuditFor(conn, record.actor)) },
  } as unknown as PlatformControlService;
  const record = await PlatformControlService.prototype.emergencyBanRelease.call(
    service, 'triage-app', '1.0.0', '临床安全事件', 'normal', { actorId: 'user:op-1', kind: 'operator' },
  );
  assert.equal(record.safetyCancellation, false);
  assert.equal(registry.blocked('triage-app', '1.0.0', 'dispatch'), true);
  assert.equal(registry.blocked('other-app', '1.0.0', 'dispatch'), false);
  assert.equal(conn.rows.filter((row) => row.action === 'RELEASE_EMERGENCY_BANNED').length, 1);

  const downConn = new LedgerConn();
  const downRegistry = new EmergencyBanRegistry(undefined, readerOf(downConn));
  const downService = {
    policy: { authorize: () => undefined },
    emergencyBans: downRegistry,
    store: {
      emergencyBanRegister: (pending: EmergencyBanRecord) =>
        emergencyBanRegisterInTransaction(downConn, pending, () => { throw new Error('AUDIT_WRITE_DOWN'); }),
    },
  } as unknown as PlatformControlService;
  await assert.rejects(
    () => PlatformControlService.prototype.emergencyBanRelease.call(
      downService, 'triage-app', '1.0.0', 'r', 'normal', { actorId: 'user:op-1', kind: 'operator' },
    ),
    /AUDIT_WRITE_DOWN/,
  );
  assert.equal(downRegistry.list().length, 0); // 不内存先行：持久失败内存不登记
});

test('emergencyBanRelease safety：取消失败不回滚封禁——封禁已持久生效，取消失败仅留审计', async () => {
  const conn = new LedgerConn();
  const registry = new EmergencyBanRegistry(undefined, readerOf(conn));
  const service = {
    policy: { authorize: () => undefined },
    emergencyBans: registry,
    inFlightRunsOf: () => [{ runId: 'run-live', appId: 'triage-app', appVersion: '1.0.0', snapshot: { state: 'RUNNING' } }],
    cancelRun: async () => { throw new Error('CANCEL_DOWN'); },
    store: {
      emergencyBanRegister: (record: EmergencyBanRecord) => emergencyBanRegisterInTransaction(conn, record, persistAuditFor(conn, record.actor)),
      audit: (actor: string, action: string, target: string, details: Record<string, unknown>) => conn.appendAudit(actor, action, target, JSON.stringify(details)),
    },
  } as unknown as PlatformControlService;
  await PlatformControlService.prototype.emergencyBanRelease.call(
    service, 'triage-app', '1.0.0', '临床安全事件', 'safety', { actorId: 'user:op-1', kind: 'operator' },
  );
  assert.equal(registry.blocked('triage-app', '1.0.0', 'dispatch'), true); // 封禁不因取消失败回滚
  const actions = conn.rows.map((row) => row.action);
  assert.equal(actions.filter((action) => action === 'RELEASE_EMERGENCY_BANNED').length, 1);
  assert.equal(actions.includes('RELEASE_EMERGENCY_BAN_CANCEL_FAILED'), true);
});

test('settleBannedRunStep：绑定真实 run；store 判重幂等不重复审计；重放保留原操作者；冲突拒绝；读无内存缓存', () => {
  const conn = new LedgerConn();
  const service = {
    policy: { authorize: () => undefined },
    runs: { get: (runId: string) => ({ runId, appId: 'real-app', appVersion: '2.0.0' }) },
    store: {
      bannedStepSettleRegister: (input: BannedStepSettleRegisterInput) =>
        bannedStepSettleRegisterInTransaction(conn, input, persistAuditFor(conn, input.settledBy)),
      bannedStepSettleFactOf: (runId: string) => bannedStepSettleFactOfInTransaction(conn, runId),
    },
  } as unknown as PlatformControlService;
  const first = PlatformControlService.prototype.settleBannedRunStep.call(
    service, 'run-9',
    { oldTreeStopped: false, sideEffectsProven: false, dependenciesChecked: false },
    { actorId: 'user:op-1', kind: 'operator' },
  );
  assert.equal(first.appId, 'real-app'); // 绑定真实 run 记录（不信调用输入）
  assert.equal(first.appVersion, '2.0.0');
  assert.equal(first.settledBy, 'user:op-1');
  assert.equal(conn.rows.filter((row) => row.action === 'RELEASE_BANNED_STEP_SETTLED').length, 1);
  const replay = PlatformControlService.prototype.settleBannedRunStep.call(
    service, 'run-9',
    { oldTreeStopped: false, sideEffectsProven: false, dependenciesChecked: false },
    { actorId: 'user:op-9', kind: 'operator' },
  );
  assert.equal(replay.settledBy, 'user:op-1'); // 重放不篡改原操作者
  assert.equal(conn.rows.filter((row) => row.action === 'RELEASE_BANNED_STEP_SETTLED').length, 1); // 幂等零重复审计
  assert.throws(
    () => PlatformControlService.prototype.settleBannedRunStep.call(
      service, 'run-9',
      { oldTreeStopped: true, sideEffectsProven: false, dependenciesChecked: false },
      { actorId: 'user:op-9', kind: 'operator' },
    ),
    /EMERGENCY_BAN_AUTHORITY_SETTLE_CONFLICT/,
  );
  assert.equal(conn.rows.filter((row) => row.action === 'RELEASE_BANNED_STEP_SETTLED').length, 1);
  const readBack = PlatformControlService.prototype.bannedStepSettleOf.call(service, 'run-9');
  assert.equal(readBack?.settledBy, 'user:op-1');
  assert.equal(readBack?.verdict, first.verdict); // 读回与首次收口同一持久判定
  assert.equal(PlatformControlService.prototype.bannedStepSettleOf.call(service, 'run-none'), undefined);
});

test('input/answer 门：命中写 RELEASE_EMERGENCY_BAN_BLOCKED 后受控拒；空读放行零审计；权威故障固定异码不写命中审计', () => {
  const door = PlatformControlService.prototype as unknown as {
    assertRunAcceptsUserWrite: (run: unknown, principal: unknown, kind: 'input' | 'answer') => void;
  };
  const conn = new LedgerConn();
  emergencyBanRegisterInTransaction(conn, banRecord(), persistAuditFor(conn, 'user:op-1'));
  const auditRows: Array<{ actor: string; action: string; target: string; details: Record<string, unknown> }> = [];
  const bannedService = {
    emergencyBans: new EmergencyBanRegistry(undefined, readerOf(conn)),
    store: { audit: (actor: string, action: string, target: string, details: Record<string, unknown>) => { auditRows.push({ actor, action, target, details }); } },
  } as unknown as PlatformControlService;
  const run = { appId: 'triage-app', appVersion: '1.0.0', snapshot: { state: 'RUNNING' } };
  assert.throws(
    () => door.assertRunAcceptsUserWrite.call(bannedService, run, { actorId: 'user:op-2', kind: 'operator' }, 'input'),
    (error) => error instanceof PlatformError && error.code === 'APP_RELEASE_BANNED',
  );
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0]?.action, 'RELEASE_EMERGENCY_BAN_BLOCKED');

  const noAudit = (): void => { throw new Error('NO_AUDIT_EXPECTED'); };
  const emptyService = { emergencyBans: new EmergencyBanRegistry(undefined, readerOf(new LedgerConn())), store: { audit: noAudit } } as unknown as PlatformControlService;
  door.assertRunAcceptsUserWrite.call(emptyService, run, { actorId: 'user:op-2', kind: 'operator' }, 'input');

  const faultyService = {
    emergencyBans: new EmergencyBanRegistry(undefined, {
      banFactOf: () => { throw new Error('LEDGER_DOWN'); },
      banFacts: () => { throw new Error('LEDGER_DOWN'); },
    }),
    store: { audit: noAudit },
  } as unknown as PlatformControlService;
  assert.throws(
    () => door.assertRunAcceptsUserWrite.call(faultyService, run, { actorId: 'user:op-2', kind: 'operator' }, 'answer'),
    (error) => error instanceof PlatformError && error.code === EMERGENCY_BAN_AUTHORITY_UNAVAILABLE,
  );
  assert.equal(auditRows.length, 1); // 权威故障不是命中：不写命中审计
});

test('CR-04 门裁定：空 appId/appVersion 独立输入码；失租 PlatformError 原码透传；输入校验错误统一 INPUT_INVALID；新码不入受控集合', () => {
  const registry = new EmergencyBanRegistry(undefined, readerOf(new LedgerConn()));
  for (const [appId, appVersion] of [['', '1.0.0'], ['   ', '1.0.0'], ['triage-app', ''], ['triage-app', '  ']] as const) {
    assert.throws(
      () => emergencyBanGateVerdict(registry, appId, appVersion, 'dispatch'),
      (error) => error instanceof PlatformError && error.code === EMERGENCY_BAN_INPUT_INVALID,
    );
  }
  const leaseLost = new EmergencyBanRegistry(undefined, {
    banFactOf: () => { throw new PlatformError('WRITER_LEASE_LOST', 'lease lost'); },
    banFacts: () => { throw new PlatformError('WRITER_LEASE_LOST', 'lease lost'); },
  });
  assert.throws(
    () => emergencyBanGateVerdict(leaseLost, 'triage-app', '1.0.0', 'dispatch'),
    (error) => error instanceof PlatformError && error.code === 'WRITER_LEASE_LOST',
  );
  const inputInvalid = new EmergencyBanRegistry(undefined, {
    banFactOf: () => { throw new Error('EMERGENCY_BAN_AUTHORITY_INPUT_INVALID'); },
    banFacts: () => [],
  });
  assert.throws(
    () => emergencyBanGateVerdict(inputInvalid, 'triage-app', '1.0.0', 'dispatch'),
    (error) => error instanceof PlatformError && error.code === EMERGENCY_BAN_INPUT_INVALID,
  );
  assert.equal(isEmergencyBanControlledDispatchCode(EMERGENCY_BAN_INPUT_INVALID), false);
  assert.throws(() => registry.verdict('', '1.0.0', 'dispatch'), /EMERGENCY_BAN_AUTHORITY_INPUT_INVALID/);
});

test('CR-03 直派首拍审计：非 outbox 封禁/权威不可读各写一次（同 reason 原子去重由 store 保证），fromOutbox 不写，失租/输入非法不写', async () => {
  const run = {
    runId: 'run-1', appId: 'triage-app', appVersion: '1.0.0', executionDomain: 'managed',
    snapshot: { state: 'QUEUED', revision: 1, cancelRequested: false },
  };
  const principal = { actorId: 'user:op-2', kind: 'operator' as const };
  const auditCalls: Array<{ runId: string; actor: string; details: Record<string, unknown> }> = [];
  const serviceOf = (emergencyBans: EmergencyBanRegistry) => ({
    policy: { authorize: () => undefined },
    runs: { get: () => run },
    emergencyBans,
    store: {
      emergencyBanBlockedAudit: (runId: string, actor: string, details: Record<string, unknown>) => {
        auditCalls.push({ runId, actor, details });
        return true;
      },
    },
  } as unknown as PlatformControlService);
  const conn = new LedgerConn();
  emergencyBanRegisterInTransaction(conn, banRecord(), persistAuditFor(conn, 'user:op-1'));
  const banned = serviceOf(new EmergencyBanRegistry(undefined, readerOf(conn)));
  await assert.rejects(
    () => PlatformControlService.prototype.dispatchRun.call(banned, 'run-1', 1, principal),
    (error) => error instanceof PlatformError && error.code === 'APP_RELEASE_BANNED',
  );
  assert.deepEqual(auditCalls, [{
    runId: 'run-1', actor: 'user:op-2',
    details: { appId: 'triage-app', appVersion: '1.0.0', state: 'QUEUED', requestKind: 'dispatch', reason: 'APP_RELEASE_BANNED' },
  }]);
  // fromOutbox=true：由 outbox 围栏写，不双写
  auditCalls.length = 0;
  await assert.rejects(
    () => PlatformControlService.prototype.dispatchRun.call(banned, 'run-1', 1, principal, 'managed', { fromOutbox: true }),
    (error) => error instanceof PlatformError && error.code === 'APP_RELEASE_BANNED',
  );
  assert.equal(auditCalls.length, 0);
  // 权威不可读：写 reason=UNAVAILABLE 首拍审计
  const down = serviceOf(new EmergencyBanRegistry(undefined, {
    banFactOf: () => { throw new Error('LEDGER_DOWN'); },
    banFacts: () => [],
  }));
  await assert.rejects(
    () => PlatformControlService.prototype.dispatchRun.call(down, 'run-1', 1, principal),
    (error) => error instanceof PlatformError && error.code === EMERGENCY_BAN_AUTHORITY_UNAVAILABLE,
  );
  assert.equal(auditCalls.length, 1);
  assert.equal(auditCalls[0]?.details.reason, EMERGENCY_BAN_AUTHORITY_UNAVAILABLE);
  // 失租透传原码且不写封禁审计
  auditCalls.length = 0;
  const leaseLost = serviceOf(new EmergencyBanRegistry(undefined, {
    banFactOf: () => { throw new PlatformError('WRITER_LEASE_LOST', 'lease lost'); },
    banFacts: () => [],
  }));
  await assert.rejects(
    () => PlatformControlService.prototype.dispatchRun.call(leaseLost, 'run-1', 1, principal),
    (error) => error instanceof PlatformError && error.code === 'WRITER_LEASE_LOST',
  );
  assert.equal(auditCalls.length, 0);
});

test('CR-03 dispatchQueued：受控封禁码抑制 RUN_DISPATCH_DEFERRED，非受控错误照旧写审计', async () => {
  const run = { runId: 'run-1', snapshot: { revision: 1, cancelRequested: false } };
  const principal = { actorId: 'user:op-2', kind: 'operator' as const };
  const audits: Array<{ action: string; target: string }> = [];
  const serviceOf = (error: PlatformError) => ({
    policy: { authorize: () => undefined },
    executor: {},
    executorsByDigest: new Map(),
    runs: { get: () => run },
    store: {
      queuedRuns: () => [run],
      audit: (_actor: string, action: string, target: string) => { audits.push({ action, target }); },
    },
    dispatchRun: async () => { throw error; },
  } as unknown as PlatformControlService);
  const controlled = serviceOf(new PlatformError('APP_RELEASE_BANNED', 'x'));
  assert.deepEqual(await PlatformControlService.prototype.dispatchQueued.call(controlled, 10, principal), []);
  assert.equal(audits.length, 0);
  const unavailable = serviceOf(new PlatformError(EMERGENCY_BAN_AUTHORITY_UNAVAILABLE, 'x'));
  assert.deepEqual(await PlatformControlService.prototype.dispatchQueued.call(unavailable, 10, principal), []);
  assert.equal(audits.length, 0);
  const other = serviceOf(new PlatformError('WORKER_TEMPORARY', 'x'));
  assert.deepEqual(await PlatformControlService.prototype.dispatchQueued.call(other, 10, principal), []);
  assert.deepEqual(audits, [{ action: 'RUN_DISPATCH_DEFERRED', target: 'run-1' }]);
  // QA-03：APP_RELEASE_BAN_INPUT_INVALID 非受控 → 不 park，走原 DEFERRED/重试合同
  audits.length = 0;
  const inputInvalid = serviceOf(new PlatformError(EMERGENCY_BAN_INPUT_INVALID, 'x'));
  assert.deepEqual(await PlatformControlService.prototype.dispatchQueued.call(inputInvalid, 10, principal), []);
  assert.deepEqual(audits, [{ action: 'RUN_DISPATCH_DEFERRED', target: 'run-1' }]);
  assert.equal(isEmergencyBanControlledDispatchCode(EMERGENCY_BAN_INPUT_INVALID), false);
});

test('CR-03 直派审计写失败（checkpoint 损坏）不掩盖原拒绝原因', async () => {
  const run = {
    runId: 'run-1', appId: 'triage-app', appVersion: '1.0.0', executionDomain: 'managed',
    snapshot: { state: 'QUEUED', revision: 1, cancelRequested: false },
  };
  const principal = { actorId: 'user:op-2', kind: 'operator' as const };
  const serviceOf = (emergencyBans: EmergencyBanRegistry) => ({
    policy: { authorize: () => undefined },
    runs: { get: () => run },
    emergencyBans,
    store: {
      emergencyBanBlockedAudit: () => { throw new Error('EMERGENCY_BAN_AUTHORITY_CHECKPOINT_CORRUPT'); },
    },
  } as unknown as PlatformControlService);
  const conn = new LedgerConn();
  emergencyBanRegisterInTransaction(conn, banRecord(), persistAuditFor(conn, 'user:op-1'));
  await assert.rejects(
    () => PlatformControlService.prototype.dispatchRun.call(
      serviceOf(new EmergencyBanRegistry(undefined, readerOf(conn))), 'run-1', 1, principal,
    ),
    (error) => error instanceof PlatformError && error.code === 'APP_RELEASE_BANNED',
  );
  await assert.rejects(
    () => PlatformControlService.prototype.dispatchRun.call(
      serviceOf(new EmergencyBanRegistry(undefined, {
        banFactOf: () => { throw new Error('LEDGER_DOWN'); },
        banFacts: () => [],
      })), 'run-1', 1, principal,
    ),
    (error) => error instanceof PlatformError && error.code === EMERGENCY_BAN_AUTHORITY_UNAVAILABLE,
  );
});
