import test from 'node:test';
import assert from 'node:assert/strict';
import type { OutboxSettlementFence, OutboxSettlementPort, RunRecord } from '../src/store.js';
import type { Principal } from '../src/policy.js';
import { PlatformError } from '../src/registry.js';
import { PlatformControlService } from '../src/service.js';
import { EMERGENCY_BAN_AUTHORITY_UNAVAILABLE, EMERGENCY_BAN_INPUT_INVALID } from '../src/release/emergency-ban-service.js';
import {
  OUTBOX_DUPLICATE_SUPPRESSED,
  OutboxSettlementError,
  classifyDispatchRedelivery,
  outboxBackoffMs,
  settleOutboxComplete,
  settleOutboxDead,
  settleOutboxDuplicateSuppressed,
  settleOutboxPark,
  settleOutboxRelease,
  settleOutboxRetry,
  type DispatchOutboxTarget,
} from '../src/scheduling/dispatch-outbox-settlement.js';

interface Row {
  messageId: string;
  runId: string;
  state: 'PENDING' | 'CLAIMED' | 'DONE' | 'DEAD';
  attempts: number;
  nextAttemptAt: string;
  claimedBy?: string;
  claimExpiresAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

interface AuditEntry {
  actor: string;
  action: string;
  target: string;
  details: Record<string, unknown>;
}

/** 内存端口：按 PG 围栏语义模拟 FOR UPDATE 锁行、单次结算、事务回滚与迟到审计（不连 PG）。 */
class MemoryOutboxPort implements OutboxSettlementPort {
  readonly rows = new Map<string, Row>();
  readonly audits: AuditEntry[] = [];
  failAuditAction?: string;
  private tick = 0;

  enqueue(messageId: string, runId: string, at = '2026-12-23T00:00:00.000Z'): void {
    this.rows.set(messageId, {
      messageId, runId, state: 'PENDING', attempts: 0, nextAttemptAt: at, createdAt: at, updatedAt: at,
    });
  }

  /** 模拟一次认领（含同 actor 二次认领）：CLAIMED + claimed_by=token + attempts+1。 */
  claim(messageId: string, claimedBy: string, at = '2026-12-23T00:00:01.000Z'): void {
    const row = this.must(messageId);
    row.state = 'CLAIMED';
    row.claimedBy = claimedBy;
    row.claimExpiresAt = at;
    row.attempts += 1;
    row.updatedAt = at;
  }

  row(messageId: string): Row {
    return this.must(messageId);
  }

  must(messageId: string): Row {
    const row = this.rows.get(messageId);
    if (!row) throw new Error(`missing row ${messageId}`);
    return row;
  }

  outboxSettleFenced(
    messageId: string,
    claimedBy: string,
    actorId: string,
    settle: (fence: OutboxSettlementFence) => void,
  ): boolean {
    const row = this.rows.get(messageId);
    if (!row || row.state !== 'CLAIMED' || row.claimedBy !== claimedBy) {
      // 持有者失效：零写 outbox，只留迟到审计（与 PG 围栏端口同语义）。
      this.audits.push({ actor: actorId, action: 'OUTBOX_LATE_RECEIPT_REJECTED', target: messageId, details: { claimedBy } });
      return false;
    }
    const snapshot = structuredClone(row);
    const auditsBefore = this.audits.length;
    try {
      let writes = 0;
      const stamp = () => `2026-12-23T00:00:${String(10 + ++this.tick).padStart(2, '0')}.000Z`;
      const clearClaim = () => {
        delete row.claimedBy;
        delete row.claimExpiresAt;
      };
      const apply = (mutate: () => void): boolean => {
        if (writes > 0) throw new Error('OUTBOX_SETTLEMENT_DUPLICATE_WRITE');
        mutate();
        writes++;
        return true;
      };
      const fence: OutboxSettlementFence = {
        complete: () => apply(() => { row.state = 'DONE'; clearClaim(); row.updatedAt = stamp(); }),
        retry: (error, nextAttemptAt) => apply(() => {
          row.state = 'PENDING'; clearClaim(); row.lastError = error.slice(0, 2000);
          row.nextAttemptAt = nextAttemptAt; row.updatedAt = stamp();
        }),
        release: (reason) => apply(() => {
          row.state = 'PENDING'; clearClaim(); row.attempts = row.attempts > 0 ? row.attempts - 1 : 0;
          row.lastError = reason.slice(0, 2000); row.updatedAt = stamp();
        }),
        dead: (error) => apply(() => {
          row.state = 'DEAD'; clearClaim(); row.lastError = error.slice(0, 2000); row.updatedAt = stamp();
        }),
        park: (reason, nextAttemptAt) => apply(() => {
          row.state = 'PENDING'; clearClaim(); row.attempts = row.attempts > 0 ? row.attempts - 1 : 0;
          row.lastError = reason.slice(0, 2000); row.nextAttemptAt = nextAttemptAt; row.updatedAt = stamp();
        }),
        audit: (actor, action, target, details) => {
          if (this.failAuditAction === action) throw new Error('AUDIT_APPEND_FAILED');
          this.audits.push({ actor, action, target, details: structuredClone(details) });
        },
        emergencyBanBlockedAudit: (actor, runId, details) => {
          if (this.failAuditAction === 'RELEASE_EMERGENCY_BAN_BLOCKED') throw new Error('AUDIT_APPEND_FAILED');
          const duplicate = this.audits.some((entry) => entry.action === 'RELEASE_EMERGENCY_BAN_BLOCKED'
            && entry.target === runId
            && entry.details.requestKind === 'dispatch'
            && entry.details.reason === details.reason);
          if (duplicate) return false;
          this.audits.push({
            actor, action: 'RELEASE_EMERGENCY_BAN_BLOCKED', target: runId, details: structuredClone(details),
          });
          return true;
        },
      };
      settle(fence);
      if (writes !== 1) throw new Error('OUTBOX_SETTLEMENT_MISSING_WRITE');
      return true;
    } catch (error) {
      this.rows.set(messageId, snapshot);
      this.audits.length = auditsBefore;
      throw error;
    }
  }
}

const target = (messageId: string, runId: string, claimedBy: string, attempts = 1, actorId = 'op-1'): DispatchOutboxTarget => ({
  messageId, runId, claimedBy, actorId, attempts,
});

test('正常路径：complete/duplicate/retry/release/dead/park 均在围栏内一次命中', () => {
  const completePort = new MemoryOutboxPort();
  completePort.enqueue('dispatch-run-1', 'run-1');
  completePort.claim('dispatch-run-1', 'token-a');
  assert.equal(settleOutboxComplete(completePort, target('dispatch-run-1', 'run-1', 'token-a')), true);
  assert.equal(completePort.row('dispatch-run-1').state, 'DONE');
  assert.equal(completePort.row('dispatch-run-1').claimedBy, undefined);
  assert.equal(completePort.row('dispatch-run-1').attempts, 1);
  assert.equal(completePort.audits.length, 0);

  const dupPort = new MemoryOutboxPort();
  dupPort.enqueue('dispatch-run-2', 'run-2');
  dupPort.claim('dispatch-run-2', 'token-b');
  assert.equal(settleOutboxDuplicateSuppressed(dupPort, target('dispatch-run-2', 'run-2', 'token-b'), 'RUN_TERMINAL_SUCCEEDED'), true);
  assert.equal(dupPort.row('dispatch-run-2').state, 'DONE');
  assert.equal(dupPort.audits.length, 1);
  assert.equal(dupPort.audits[0]?.action, OUTBOX_DUPLICATE_SUPPRESSED);
  assert.equal(dupPort.audits[0]?.actor, 'op-1');
  assert.deepEqual(dupPort.audits[0]?.details, {
    messageId: 'dispatch-run-2', runId: 'run-2', reason: 'RUN_TERMINAL_SUCCEEDED', attempts: 1,
  });
  assert.deepEqual(Object.keys(dupPort.audits[0]?.details ?? {}).sort(), ['attempts', 'messageId', 'reason', 'runId']);
  assert.equal(JSON.stringify(dupPort.audits[0]).includes('token-b'), false);

  const retryPort = new MemoryOutboxPort();
  retryPort.enqueue('dispatch-run-3', 'run-3');
  retryPort.claim('dispatch-run-3', 'token-c');
  assert.equal(settleOutboxRetry(retryPort, target('dispatch-run-3', 'run-3', 'token-c'), 'ERR: x', '2026-12-23T00:05:00.000Z'), true);
  assert.deepEqual({
    state: retryPort.row('dispatch-run-3').state,
    attempts: retryPort.row('dispatch-run-3').attempts,
    lastError: retryPort.row('dispatch-run-3').lastError,
    nextAttemptAt: retryPort.row('dispatch-run-3').nextAttemptAt,
  }, { state: 'PENDING', attempts: 1, lastError: 'ERR: x', nextAttemptAt: '2026-12-23T00:05:00.000Z' });

  const releasePort = new MemoryOutboxPort();
  releasePort.enqueue('dispatch-run-4', 'run-4');
  releasePort.claim('dispatch-run-4', 'token-d');
  assert.equal(settleOutboxRelease(releasePort, target('dispatch-run-4', 'run-4', 'token-d'), 'EXECUTOR_UNAVAILABLE'), true);
  assert.equal(releasePort.row('dispatch-run-4').state, 'PENDING');
  assert.equal(releasePort.row('dispatch-run-4').attempts, 0);
  assert.equal(releasePort.row('dispatch-run-4').lastError, 'EXECUTOR_UNAVAILABLE');

  const deadPort = new MemoryOutboxPort();
  deadPort.enqueue('dispatch-run-5', 'run-5');
  deadPort.claim('dispatch-run-5', 'token-e');
  assert.equal(settleOutboxDead(deadPort, target('dispatch-run-5', 'run-5', 'token-e'), 'APP_RELEASE_NOT_ACTIVE'), true);
  assert.equal(deadPort.row('dispatch-run-5').state, 'DEAD');
  assert.equal(deadPort.row('dispatch-run-5').claimedBy, undefined);
  assert.equal(deadPort.row('dispatch-run-5').lastError, 'APP_RELEASE_NOT_ACTIVE');

  const parkPort = new MemoryOutboxPort();
  parkPort.enqueue('dispatch-run-6', 'run-6');
  parkPort.claim('dispatch-run-6', 'token-f');
  assert.equal(settleOutboxPark(parkPort, target('dispatch-run-6', 'run-6', 'token-f'), 'RUN_DECISION_PENDING', '2026-12-23T00:10:00.000Z'), true);
  assert.deepEqual({
    state: parkPort.row('dispatch-run-6').state,
    attempts: parkPort.row('dispatch-run-6').attempts,
    claimedBy: parkPort.row('dispatch-run-6').claimedBy,
    lastError: parkPort.row('dispatch-run-6').lastError,
    nextAttemptAt: parkPort.row('dispatch-run-6').nextAttemptAt,
  }, {
    state: 'PENDING', attempts: 0, claimedBy: undefined, lastError: 'RUN_DECISION_PENDING', nextAttemptAt: '2026-12-23T00:10:00.000Z',
  });
});

test('同 actor 重领晚到：complete/duplicate/retry/release/dead/park 全部零写、不记成功、留迟到审计', () => {
  const branches: Array<[string, (port: MemoryOutboxPort, t: DispatchOutboxTarget) => boolean]> = [
    ['complete', (port, t) => settleOutboxComplete(port, t)],
    ['duplicate', (port, t) => settleOutboxDuplicateSuppressed(port, t, 'RUN_TERMINAL_FAILED')],
    ['retry', (port, t) => settleOutboxRetry(port, t, 'ERR', '2026-12-23T01:00:00.000Z')],
    ['release', (port, t) => settleOutboxRelease(port, t, 'RELEASE')],
    ['dead', (port, t) => settleOutboxDead(port, t, 'DEAD')],
    ['park', (port, t) => settleOutboxPark(port, t, 'PARK', '2026-12-23T01:00:00.000Z')],
  ];
  for (const [name, run] of branches) {
    const port = new MemoryOutboxPort();
    port.enqueue('dispatch-run-1', 'run-1');
    port.claim('dispatch-run-1', 'token-old');
    port.claim('dispatch-run-1', 'token-new'); // 同一 actor 租约过期后重领
    const before = structuredClone(port.row('dispatch-run-1'));
    const accepted = run(port, target('dispatch-run-1', 'run-1', 'token-old', 1));
    assert.equal(accepted, false, name);
    assert.deepEqual(port.row('dispatch-run-1'), before, name);
    assert.equal(port.row('dispatch-run-1').state, 'CLAIMED', name);
    assert.equal(port.row('dispatch-run-1').claimedBy, 'token-new', name);
    assert.equal(port.audits.length, 1, name);
    assert.equal(port.audits[0]?.action, 'OUTBOX_LATE_RECEIPT_REJECTED', name);
    assert.equal(port.audits.some((entry) => entry.action === OUTBOX_DUPLICATE_SUPPRESSED), false, name);
  }
});

test('审计抛错回滚：状态写入与审计同事务回滚，回滚后同拍可正常结算一次', () => {
  const port = new MemoryOutboxPort();
  port.enqueue('dispatch-run-4', 'run-4');
  port.claim('dispatch-run-4', 'token-d');
  const before = structuredClone(port.row('dispatch-run-4'));
  port.failAuditAction = OUTBOX_DUPLICATE_SUPPRESSED;
  assert.throws(
    () => settleOutboxDuplicateSuppressed(port, target('dispatch-run-4', 'run-4', 'token-d'), 'RUN_TERMINAL_SUCCEEDED'),
    OutboxSettlementError,
  );
  assert.deepEqual(port.row('dispatch-run-4'), before);
  assert.equal(port.audits.length, 0);

  port.failAuditAction = 'RUN_DISPATCH_DEAD_LETTERED';
  assert.throws(
    () => settleOutboxDead(port, target('dispatch-run-4', 'run-4', 'token-d'), 'PERMANENT', (fence) => {
      fence.audit('op-1', 'RUN_DISPATCH_DEAD_LETTERED', 'run-4', { messageId: 'dispatch-run-4' });
    }),
    OutboxSettlementError,
  );
  assert.deepEqual(port.row('dispatch-run-4'), before);
  assert.equal(port.audits.length, 0);

  port.failAuditAction = undefined;
  assert.equal(settleOutboxDuplicateSuppressed(port, target('dispatch-run-4', 'run-4', 'token-d'), 'RUN_TERMINAL_SUCCEEDED'), true);
  assert.equal(port.row('dispatch-run-4').state, 'DONE');
  assert.equal(port.audits.filter((entry) => entry.action === OUTBOX_DUPLICATE_SUPPRESSED).length, 1);
});

test('在途 QUEUED/STARTING/RUNNING/IN_PROGRESS：退避挂起不 DONE、不耗尽 attempts；终态才算重复、取消不误报', () => {
  assert.deepEqual(classifyDispatchRedelivery({ state: 'QUEUED', cancelRequested: false }), { outcome: 'active', reason: 'RUN_ACTIVE_QUEUED' });
  assert.deepEqual(classifyDispatchRedelivery({ state: 'STARTING', cancelRequested: false }), { outcome: 'active', reason: 'RUN_ACTIVE_STARTING' });
  assert.deepEqual(classifyDispatchRedelivery({ state: 'RUNNING', cancelRequested: false }), { outcome: 'active', reason: 'RUN_ACTIVE_RUNNING' });
  assert.deepEqual(classifyDispatchRedelivery({ state: 'IN_PROGRESS', cancelRequested: false }), { outcome: 'active', reason: 'RUN_ACTIVE_IN_PROGRESS' });
  assert.deepEqual(classifyDispatchRedelivery({ state: 'CANCELLED', cancelRequested: false }), { outcome: 'cancelled', reason: 'RUN_CANCELLED' });
  assert.deepEqual(classifyDispatchRedelivery({ state: 'QUEUED', cancelRequested: true }), { outcome: 'active', reason: 'RUN_ACTIVE_QUEUED' });
  assert.deepEqual(classifyDispatchRedelivery({ state: 'CANCELLED', cancelRequested: true }), { outcome: 'cancelled', reason: 'RUN_CANCELLED' });
  assert.deepEqual(classifyDispatchRedelivery({ state: 'SUCCEEDED', cancelRequested: false }), { outcome: 'terminal', reason: 'RUN_TERMINAL_SUCCEEDED' });
  assert.deepEqual(classifyDispatchRedelivery({ state: 'FAILED', cancelRequested: false }), { outcome: 'terminal', reason: 'RUN_TERMINAL_FAILED' });
  assert.equal(outboxBackoffMs(1, 1000, 30000), 1000);
  assert.equal(outboxBackoffMs(3, 1000, 30000), 4000);
  assert.equal(outboxBackoffMs(99, 1000, 30000), 30000);

  const single = new MemoryOutboxPort();
  single.enqueue('dispatch-run-8', 'run-8');
  single.claim('dispatch-run-8', 'token-h');
  const delay = outboxBackoffMs(1, 1000, 30000);
  const nextAttemptAt = new Date(Date.parse('2026-12-23T00:00:01.000Z') + delay).toISOString();
  assert.equal(
    settleOutboxPark(single, target('dispatch-run-8', 'run-8', 'token-h', 1), 'RUN_REVISION_STALE:RUN_ACTIVE_QUEUED', nextAttemptAt),
    true,
  );
  assert.deepEqual({
    state: single.row('dispatch-run-8').state,
    attempts: single.row('dispatch-run-8').attempts,
    claimedBy: single.row('dispatch-run-8').claimedBy,
    lastError: single.row('dispatch-run-8').lastError,
    nextAttemptAt: single.row('dispatch-run-8').nextAttemptAt,
  }, {
    state: 'PENDING', attempts: 0, claimedBy: undefined,
    lastError: 'RUN_REVISION_STALE:RUN_ACTIVE_QUEUED', nextAttemptAt,
  });
  assert.notEqual(single.row('dispatch-run-8').state, 'DONE');
  assert.notEqual(single.row('dispatch-run-8').state, 'DEAD');

  // STARTING/RUNNING 是正式在途态：重投同结算分支 park 退避，净耗零，不 DONE、不写重复抑制
  const running = new MemoryOutboxPort();
  running.enqueue('dispatch-run-8r', 'run-8r');
  running.claim('dispatch-run-8r', 'token-h2');
  assert.equal(
    settleOutboxPark(running, target('dispatch-run-8r', 'run-8r', 'token-h2', 3), 'RUN_REVISION_STALE:RUN_ACTIVE_RUNNING', nextAttemptAt),
    true,
  );
  assert.deepEqual({
    state: running.row('dispatch-run-8r').state,
    attempts: running.row('dispatch-run-8r').attempts,
    claimedBy: running.row('dispatch-run-8r').claimedBy,
  }, { state: 'PENDING', attempts: 0, claimedBy: undefined });
  assert.notEqual(running.row('dispatch-run-8r').state, 'DONE');
  assert.notEqual(running.row('dispatch-run-8r').state, 'DEAD');
  assert.equal(running.audits.filter((entry) => entry.action === OUTBOX_DUPLICATE_SUPPRESSED).length, 0);

  // 取消只完成，不写重复抑制；终态才写重复抑制
  const cancelPort = new MemoryOutboxPort();
  cancelPort.enqueue('dispatch-run-9', 'run-9');
  cancelPort.claim('dispatch-run-9', 'token-i');
  assert.equal(settleOutboxComplete(cancelPort, target('dispatch-run-9', 'run-9', 'token-i')), true);
  assert.equal(cancelPort.audits.length, 0);

  const terminalPort = new MemoryOutboxPort();
  terminalPort.enqueue('dispatch-run-10', 'run-10');
  terminalPort.claim('dispatch-run-10', 'token-j');
  assert.equal(settleOutboxDuplicateSuppressed(terminalPort, target('dispatch-run-10', 'run-10', 'token-j'), 'RUN_TERMINAL_FAILED'), true);
  assert.equal(terminalPort.audits.length, 1);
  assert.equal(terminalPort.audits[0]?.details.reason, 'RUN_TERMINAL_FAILED');
});

test('重放一次：同一 token 仅首次结算生效，重放零写并追加一条迟到审计', () => {
  const port = new MemoryOutboxPort();
  port.enqueue('dispatch-run-11', 'run-11');
  port.claim('dispatch-run-11', 'token-k');
  assert.equal(settleOutboxDuplicateSuppressed(port, target('dispatch-run-11', 'run-11', 'token-k'), 'RUN_TERMINAL_SUCCEEDED'), true);
  const afterFirst = structuredClone(port.row('dispatch-run-11'));
  const auditsAfterFirst = port.audits.length;
  assert.equal(settleOutboxDuplicateSuppressed(port, target('dispatch-run-11', 'run-11', 'token-k'), 'RUN_TERMINAL_SUCCEEDED'), false);
  assert.deepEqual(port.row('dispatch-run-11'), afterFirst);
  assert.equal(port.audits.filter((entry) => entry.action === OUTBOX_DUPLICATE_SUPPRESSED).length, 1);
  assert.equal(port.audits.length, auditsAfterFirst + 1);
  assert.equal(port.audits.at(-1)?.action, 'OUTBOX_LATE_RECEIPT_REJECTED');
});

/** EL06K 服务级夹具：纯内存调用真实 PlatformControlService.prototype.dispatchOutbox（不连 PG、不建库）。 */
class MemoryDispatchStore extends MemoryOutboxPort {
  readonly auditRows: AuditEntry[] = [];
  readonly autonomyAudits: unknown[] = [];
  failAutonomyAudit = false;
  outboxClaim(token: string, at: string, limit: number): Array<{ messageId: string; runId: string; attempts: number; lastError?: string }> {
    const claimed: Array<{ messageId: string; runId: string; attempts: number; lastError?: string }> = [];
    for (const row of this.rows.values()) {
      if (claimed.length >= limit) break;
      if (row.state !== 'PENDING' || row.nextAttemptAt > at) continue;
      row.state = 'CLAIMED';
      row.claimedBy = token;
      row.claimExpiresAt = at;
      row.attempts += 1;
      row.updatedAt = at;
      claimed.push({ messageId: row.messageId, runId: row.runId, attempts: row.attempts, lastError: row.lastError });
    }
    return claimed;
  }
  outboxGet(messageId: string): Row | undefined {
    return this.rows.get(messageId);
  }
  autonomyAuditAppend(event: unknown): number {
    if (this.failAutonomyAudit) throw new Error('AUTONOMY_AUDIT_DOWN');
    this.autonomyAudits.push(event);
    return this.autonomyAudits.length;
  }
  audit(actor: string, action: string, target: string, details: Record<string, unknown>): void {
    if (this.failAuditAction === action) throw new Error('AUDIT_APPEND_FAILED');
    this.auditRows.push({ actor, action, target, details });
  }
}

const runRecord = (runId: string, state: string, cancelRequested = false): RunRecord =>
  ({ runId, appId: 'app-svc', appVersion: '1.0.0', snapshot: { state, cancelRequested, revision: 1 } }) as unknown as RunRecord;

interface ServiceRigOptions {
  initial: RunRecord;
  reread?: () => RunRecord;
  dispatchError?: Error | (() => Error);
  onDispatch?: (store: MemoryDispatchStore) => void;
  runFor?: (runId: string, reads: number) => RunRecord;
}

const realRecordAutoDispositionFor = (
  PlatformControlService.prototype as unknown as {
    recordAutoDispositionFor: (principal: Principal, input: unknown, strict?: boolean) => void;
  }
).recordAutoDispositionFor;

const serviceRig = (options: ServiceRigOptions) => {
  const store = new MemoryDispatchStore();
  const calls = { dispatched: [] as string[], reads: 0 };
  const owner: Principal = { actorId: 'op-svc', kind: 'operator' };
  const runs = {
    get: (runId?: string): RunRecord => {
      calls.reads += 1;
      if (options.runFor !== undefined) return options.runFor(runId ?? '', calls.reads);
      if (calls.reads === 1) return options.initial;
      if (options.reread === undefined) throw new PlatformError('RUN_NOT_FOUND');
      return options.reread();
    },
  };
  const service = {
    policy: { authorize: () => undefined },
    executor: { kind: 'fake', dispatch: async () => ({ launchId: 'l', fencingToken: 1 }), cancel: async () => true },
    executorsByDigest: new Map(),
    maxConcurrentRuns: 0,
    globalStopActive: () => false,
    store,
    runs,
    registry: { get: () => ({ plan: { runtimeBundleDigest: 'd'.repeat(64) } }) },
    resolveExecutor: () => ({ executor: {} }),
    dispatchRun: async (runId: string) => {
      calls.dispatched.push(runId);
      options.onDispatch?.(store);
      const error = typeof options.dispatchError === 'function' ? options.dispatchError() : options.dispatchError;
      if (error !== undefined) throw error;
    },
    // 注入真实生产方法（不再用直接抛错的替身掩盖 4092 吞错）。
    recordAutoDispositionFor: realRecordAutoDispositionFor,
    log: { warn: () => undefined },
  } as unknown as PlatformControlService;
  const tick = (now = new Date('2026-12-23T00:01:00.000Z')) =>
    PlatformControlService.prototype.dispatchOutbox.call(service, owner, { limit: 10, now });
  return { store, calls, tick };
};

test('服务级 dispatchOutbox：取消中仍 QUEUED/IN_PROGRESS 不 DONE、不重派，退避 park 不耗 attempts', async () => {
  const rig = serviceRig({ initial: runRecord('run-c1', 'QUEUED', true) });
  rig.store.enqueue('dispatch-c1', 'run-c1', '2026-12-23T00:00:00.000Z');
  const result = await rig.tick();
  assert.equal(result.claimed, 1);
  assert.equal(result.dispatched, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.retried, 0);
  assert.deepEqual(rig.calls.dispatched, []);
  const row = rig.store.row('dispatch-c1');
  assert.equal(row.state, 'PENDING');
  assert.equal(row.attempts, 0);
  assert.equal(row.claimedBy, undefined);
  assert.equal(row.lastError, 'RUN_CANCEL_PENDING:RUN_ACTIVE_QUEUED');
  assert.equal(row.nextAttemptAt, new Date(Date.parse('2026-12-23T00:01:00.000Z') + 15000).toISOString());
  assert.equal(rig.store.audits.some((entry) => entry.action === OUTBOX_DUPLICATE_SUPPRESSED), false);
  assert.equal(rig.store.autonomyAudits.length, 0);
  assert.equal(rig.store.auditRows.length, 0);
});

test('服务级 dispatchOutbox：活跃 STARTING/RUNNING 重投遇 STALE/STATE_INVALID 走真实 park 退避，净耗零、不 DONE/不重复/不死信', async () => {
  for (const state of ['STARTING', 'RUNNING'] as const) {
    for (const code of ['RUN_REVISION_STALE', 'RUN_DISPATCH_STATE_INVALID'] as const) {
      const rig = serviceRig({
        initial: runRecord('run-live', 'QUEUED'),
        reread: () => runRecord('run-live', state),
        dispatchError: new PlatformError(code),
      });
      rig.store.enqueue('dispatch-live', 'run-live', '2026-12-23T00:00:00.000Z');
      const result = await rig.tick();
      assert.equal(result.claimed, 1);
      assert.deepEqual(rig.calls.dispatched, ['run-live']);
      assert.equal(result.retried, 1);
      assert.equal(result.skipped, 0);
      const row = rig.store.row('dispatch-live');
      assert.equal(row.state, 'PENDING');
      assert.equal(row.attempts, 0);
      assert.equal(row.claimedBy, undefined);
      assert.equal(row.lastError, `${code}:RUN_ACTIVE_${state}`);
      assert.equal(row.nextAttemptAt, new Date(Date.parse('2026-12-23T00:01:00.000Z') + 15000).toISOString());
      assert.equal(rig.store.audits.some((entry) => entry.action === OUTBOX_DUPLICATE_SUPPRESSED), false);
      assert.equal(rig.store.autonomyAudits.length, 0);
      assert.equal(rig.store.auditRows.length, 0);
    }
  }
});

test('服务级 dispatchOutbox：重读终态同事务 duplicate audit、普通成功不误记、迟到零写', async () => {
  const terminal = serviceRig({
    initial: runRecord('run-t1', 'QUEUED'),
    reread: () => runRecord('run-t1', 'FAILED'),
    dispatchError: new PlatformError('WORKER_TEMPORARY'),
  });
  terminal.store.enqueue('dispatch-t1', 'run-t1');
  const t = await terminal.tick();
  assert.equal(t.skipped, 1);
  assert.equal(terminal.store.row('dispatch-t1').state, 'DONE');
  assert.equal(terminal.store.audits.length, 1);
  assert.equal(terminal.store.audits[0]?.action, OUTBOX_DUPLICATE_SUPPRESSED);
  assert.equal(terminal.store.audits[0]?.details.reason, 'RUN_TERMINAL_FAILED');

  const ok = serviceRig({ initial: runRecord('run-s1', 'QUEUED') });
  ok.store.enqueue('dispatch-s1', 'run-s1');
  const s = await ok.tick();
  assert.equal(s.dispatched, 1);
  assert.equal(ok.store.row('dispatch-s1').state, 'DONE');
  assert.equal(ok.store.audits.length, 0);
  assert.equal(ok.store.autonomyAudits.length, 0);
  assert.equal(ok.store.auditRows.length, 0);

  const late = serviceRig({
    initial: runRecord('run-l1', 'QUEUED'),
    onDispatch: (store) => { store.row('dispatch-l1').claimedBy = 'token-new'; },
  });
  late.store.enqueue('dispatch-l1', 'run-l1');
  const l = await late.tick();
  assert.equal(l.dispatched, 0);
  assert.equal(late.store.row('dispatch-l1').state, 'CLAIMED');
  assert.equal(late.store.row('dispatch-l1').claimedBy, 'token-new');
  assert.equal(late.store.audits.at(-1)?.action, 'OUTBOX_LATE_RECEIPT_REJECTED');
  assert.equal(late.store.audits.some((entry) => entry.action === OUTBOX_DUPLICATE_SUPPRESSED), false);
});

test('服务级 dispatchOutbox：审计抛错整体回滚不二次结算；重读缺失/异常与 stale 区分；处置失败可见', async () => {
  const rollback = serviceRig({
    initial: runRecord('run-r1', 'QUEUED'),
    reread: () => runRecord('run-r1', 'FAILED'),
    dispatchError: new PlatformError('WORKER_TEMPORARY'),
  });
  rollback.store.enqueue('dispatch-r1', 'run-r1');
  rollback.store.failAuditAction = OUTBOX_DUPLICATE_SUPPRESSED;
  await assert.rejects(() => rollback.tick(), OutboxSettlementError);
  assert.equal(rollback.store.row('dispatch-r1').state, 'CLAIMED');
  assert.equal(rollback.store.audits.length, 0);

  const missing = serviceRig({
    initial: runRecord('run-m1', 'QUEUED'),
    reread: () => { throw new PlatformError('RUN_NOT_FOUND'); },
    dispatchError: new PlatformError('WORKER_TEMPORARY'),
  });
  missing.store.enqueue('dispatch-m1', 'run-m1');
  const m = await missing.tick();
  assert.equal(m.dead, 1);
  assert.equal(missing.store.row('dispatch-m1').state, 'DEAD');
  assert.equal(missing.store.audits.some((entry) => entry.action === 'RUN_DISPATCH_DEAD_LETTERED'), true);

  const stale = serviceRig({
    initial: runRecord('run-st1', 'QUEUED'),
    reread: () => runRecord('run-st1', 'QUEUED'),
    dispatchError: new PlatformError('RUN_REVISION_STALE'),
  });
  stale.store.enqueue('dispatch-st1', 'run-st1');
  const st = await stale.tick();
  assert.equal(st.retried, 1);
  assert.equal(stale.store.row('dispatch-st1').state, 'PENDING');
  assert.equal(stale.store.row('dispatch-st1').attempts, 0);
  assert.equal(stale.store.row('dispatch-st1').lastError, 'RUN_REVISION_STALE:RUN_ACTIVE_QUEUED');

  const failDisposition = serviceRig({
    initial: runRecord('run-d1', 'QUEUED'),
    reread: () => runRecord('run-d1', 'QUEUED'),
    dispatchError: new PlatformError('APP_RELEASE_NOT_ACTIVE'),
  });
  failDisposition.store.failAutonomyAudit = true;
  failDisposition.store.enqueue('dispatch-d1', 'run-d1');
  await assert.rejects(() => failDisposition.tick(), (error: unknown) => {
    assert.ok(error instanceof PlatformError);
    assert.equal(error.code, 'OUTBOX_AUTO_DISPOSITION_FAILED');
    assert.equal(error.message.includes('AUTONOMY_AUDIT_DOWN'), false);
    assert.equal(error.message.includes('DISPOSITION_DOWN'), false);
    assert.equal(error.message.includes('dispatch-d1'), false);
    assert.equal(error.message.includes('run-d1'), false);
    return true;
  });
  assert.equal(failDisposition.store.row('dispatch-d1').state, 'DEAD');
  assert.equal(failDisposition.store.auditRows.filter((entry) => entry.action === 'OUTBOX_AUTO_DISPOSITION_FAILED').length, 1);
  assert.equal(failDisposition.store.auditRows.some((entry) => entry.action === 'AUTO_DISPOSITION_RECORD_FAILED'), false);
  assert.deepEqual(Object.keys(failDisposition.store.auditRows[0]?.details ?? {}).sort(), ['code', 'messageId']);
  assert.equal(JSON.stringify(failDisposition.store.auditRows).includes('AUTONOMY_AUDIT_DOWN'), false);
  assert.equal(failDisposition.store.audits.filter((entry) => entry.action === 'RUN_DISPATCH_DEAD_LETTERED').length, 1);
  assert.equal(failDisposition.store.audits.some((entry) => entry.action === 'OUTBOX_LATE_RECEIPT_REJECTED'), false);
});

test('服务级 dispatchOutbox：真实 recordAutoDispositionFor 在 park/dead 成功留痕、不误记失败', async () => {
  const park = serviceRig({
    initial: runRecord('run-p1', 'QUEUED'),
    reread: () => runRecord('run-p1', 'QUEUED'),
    dispatchError: new PlatformError('RUN_DECISION_PENDING'),
  });
  park.store.enqueue('dispatch-p1', 'run-p1');
  const parked = await park.tick();
  assert.equal(parked.skipped, 1);
  assert.equal(park.store.row('dispatch-p1').state, 'PENDING');
  assert.equal(park.store.row('dispatch-p1').attempts, 0);
  assert.equal(park.store.autonomyAudits.length, 1);
  const parkEvent = park.store.autonomyAudits[0] as { eventType?: string; action?: string; outcome?: string };
  assert.equal(parkEvent.eventType, 'AUTO_DISPOSITION');
  assert.equal(parkEvent.action, 'RUN_DECISION_PARKED');
  assert.equal(parkEvent.outcome, 'BLOCKED');
  assert.equal(park.store.auditRows.length, 0);

  const dead = serviceRig({
    initial: runRecord('run-p2', 'QUEUED'),
    reread: () => runRecord('run-p2', 'QUEUED'),
    dispatchError: new PlatformError('APP_RELEASE_NOT_ACTIVE'),
  });
  dead.store.enqueue('dispatch-p2', 'run-p2');
  const deadResult = await dead.tick();
  assert.equal(deadResult.dead, 1);
  assert.equal(dead.store.row('dispatch-p2').state, 'DEAD');
  assert.equal(dead.store.autonomyAudits.length, 1);
  const deadEvent = dead.store.autonomyAudits[0] as { eventType?: string; action?: string; outcome?: string };
  assert.equal(deadEvent.eventType, 'AUTO_DISPOSITION');
  assert.equal(deadEvent.action, 'RUN_DISPATCH_DEAD_LETTERED');
  assert.equal(deadEvent.outcome, 'FAILED');
  assert.equal(dead.store.auditRows.length, 0);
});

test('服务级 dispatchOutbox：处置失败仅脱敏计数，多行继续处理，批尾统一抛固定码', async () => {
  const multi = serviceRig({
    initial: runRecord('run-m0', 'QUEUED'),
    runFor: (runId) => runRecord(runId, 'QUEUED'),
    dispatchError: new PlatformError('APP_RELEASE_NOT_ACTIVE'),
  });
  multi.store.failAutonomyAudit = true;
  multi.store.enqueue('dispatch-m1', 'run-m1');
  multi.store.enqueue('dispatch-m2', 'run-m2');
  await assert.rejects(() => multi.tick(), (error: unknown) => {
    assert.ok(error instanceof PlatformError);
    assert.equal(error.code, 'OUTBOX_AUTO_DISPOSITION_FAILED');
    assert.equal(error.message.includes('count=2'), true);
    assert.equal(error.message.includes('auditFailed=0'), true);
    assert.equal(error.message.includes('AUTONOMY_AUDIT_DOWN'), false);
    return true;
  });
  assert.deepEqual(multi.calls.dispatched, ['run-m1', 'run-m2']);
  assert.equal(multi.store.row('dispatch-m1').state, 'DEAD');
  assert.equal(multi.store.row('dispatch-m2').state, 'DEAD');
  assert.equal(multi.store.audits.filter((entry) => entry.action === 'RUN_DISPATCH_DEAD_LETTERED').length, 2);
  assert.equal(multi.store.audits.some((entry) => entry.action === 'OUTBOX_LATE_RECEIPT_REJECTED'), false);
  assert.equal(multi.store.auditRows.filter((entry) => entry.action === 'OUTBOX_AUTO_DISPOSITION_FAILED').length, 2);
  assert.equal(multi.store.auditRows.some((entry) => entry.action === 'AUTO_DISPOSITION_RECORD_FAILED'), false);
});

test('服务级 dispatchOutbox：park/dead 处置失败与失败审计再失败（双故障）仍不重结、批尾脱敏抛', async () => {
  const parkFail = serviceRig({
    initial: runRecord('run-q1', 'QUEUED'),
    reread: () => runRecord('run-q1', 'QUEUED'),
    dispatchError: new PlatformError('RUN_DECISION_PENDING'),
  });
  parkFail.store.failAutonomyAudit = true;
  parkFail.store.enqueue('dispatch-q1', 'run-q1');
  await assert.rejects(() => parkFail.tick(), (error: unknown) => {
    assert.ok(error instanceof PlatformError);
    assert.equal(error.code, 'OUTBOX_AUTO_DISPOSITION_FAILED');
    assert.equal(error.message.includes('AUTONOMY_AUDIT_DOWN'), false);
    return true;
  });
  assert.equal(parkFail.store.row('dispatch-q1').state, 'PENDING');
  assert.equal(parkFail.store.row('dispatch-q1').attempts, 0);
  assert.equal(parkFail.store.auditRows.filter((entry) => entry.action === 'OUTBOX_AUTO_DISPOSITION_FAILED').length, 1);
  assert.equal(parkFail.store.audits.some((entry) => entry.action === 'OUTBOX_LATE_RECEIPT_REJECTED'), false);

  const doubleFault = serviceRig({
    initial: runRecord('run-q2', 'QUEUED'),
    reread: () => runRecord('run-q2', 'QUEUED'),
    dispatchError: new PlatformError('APP_RELEASE_NOT_ACTIVE'),
  });
  doubleFault.store.failAutonomyAudit = true;
  doubleFault.store.failAuditAction = 'OUTBOX_AUTO_DISPOSITION_FAILED';
  doubleFault.store.enqueue('dispatch-q2', 'run-q2');
  await assert.rejects(() => doubleFault.tick(), (error: unknown) => {
    assert.ok(error instanceof PlatformError);
    assert.equal(error.code, 'OUTBOX_AUTO_DISPOSITION_FAILED');
    assert.equal(error.message.includes('count=1'), true);
    assert.equal(error.message.includes('auditFailed=1'), true);
    assert.equal(error.message.includes('AUDIT_APPEND_FAILED'), false);
    assert.equal(error.message.includes('AUTONOMY_AUDIT_DOWN'), false);
    return true;
  });
  assert.equal(doubleFault.store.row('dispatch-q2').state, 'DEAD');
  assert.equal(doubleFault.store.auditRows.filter((entry) => entry.action === 'OUTBOX_AUTO_DISPOSITION_FAILED').length, 0);
  assert.equal(doubleFault.store.audits.filter((entry) => entry.action === 'RUN_DISPATCH_DEAD_LETTERED').length, 1);
  assert.equal(doubleFault.store.audits.some((entry) => entry.action === 'OUTBOX_LATE_RECEIPT_REJECTED'), false);
});

type PrivateAuditMethods = {
  writeBackDecision: (packageId: string, principal: Principal, write: (record: { runId: string }) => void) => void;
  releaseSpotCheckHoldsForDecision: (packageId: string, principal: Principal) => void;
  openPackageOnBusinessReview: (runId: string, findingKey: string, principal: Principal) => void;
  recordAutoDispositionFor: (
    principal: Principal,
    input: {
      code: 'RUN_DECISION_PARKED' | 'RUN_DISPATCH_DEAD_LETTERED';
      outcome: 'BLOCKED' | 'FAILED';
      objectId: string;
      basis: string[];
      evidenceRefs?: string[];
    },
    strict?: boolean,
  ) => void;
};

const privateAuditMethods = PlatformControlService.prototype as unknown as PrivateAuditMethods;
const auditPrincipal: Principal = { actorId: 'op-audit', kind: 'operator' };

test('审计固定码：writeBackDecision 普通 Error/伪造 code 不落原文，审计失败上抛', () => {
  const rows: AuditEntry[] = [];
  const ctx = {
    store: {
      decisionPackageGet: () => ({ packageId: 'pkg-w1', runId: 'run-w1' }),
      audit: (actor: string, action: string, target: string, details: Record<string, unknown>) => {
        rows.push({ actor, action, target, details });
      },
    },
  } as unknown as PlatformControlService;
  privateAuditMethods.writeBackDecision.call(ctx, 'pkg-w1', auditPrincipal, () => {
    throw new Error('WRITEBACK_DB_DOWN: /secret/path');
  });
  assert.deepEqual(rows, [{
    actor: 'op-audit',
    action: 'DECISION_WRITEBACK_FAILED',
    target: 'run-w1',
    details: { packageId: 'pkg-w1', code: 'DECISION_WRITEBACK_FAILED' },
  }]);
  privateAuditMethods.writeBackDecision.call(ctx, 'pkg-w1', auditPrincipal, () => {
    throw Object.assign(new Error('boom'), { code: 'SPOOFED_WRITEBACK' });
  });
  assert.deepEqual(rows[1]?.details, { packageId: 'pkg-w1', code: 'DECISION_WRITEBACK_FAILED' });
  assert.equal(JSON.stringify(rows).includes('WRITEBACK_DB_DOWN'), false);
  assert.equal(JSON.stringify(rows).includes('SPOOFED_WRITEBACK'), false);

  const failing = {
    store: {
      decisionPackageGet: () => ({ packageId: 'pkg-w1', runId: 'run-w1' }),
      audit: () => { throw new Error('AUDIT_APPEND_FAILED'); },
    },
  } as unknown as PlatformControlService;
  assert.throws(() => privateAuditMethods.writeBackDecision.call(failing, 'pkg-w1', auditPrincipal, () => {
    throw new Error('WRITEBACK_DB_DOWN');
  }), /AUDIT_APPEND_FAILED/);
});

test('审计固定码：releaseSpotCheckHoldsForDecision 解锁/审计边界（固定失败码、成功审计上抛、0 不记）', () => {
  const makeSpotDb = (options: { changes?: number; releaseError?: Error } = {}) => {
    let runs = 0;
    const row = { sample_id: 'sample-1', id: 'hold-1', status: 'ACTIVE', source_kind: 'DECISION_PACKAGE' };
    const run = () => {
      runs += 1;
      if (options.releaseError !== undefined) throw options.releaseError;
      return { changes: options.changes ?? 0 };
    };
    const stmt = () => ({ get: () => row, all: () => [row], iterate: () => [row], run });
    const db = {
      prepare: () => stmt(),
      exec: run,
      transaction: (fn: () => unknown) => () => fn(),
    };
    return {
      db: new Proxy(db, {
        get: (target, prop: string) => (prop in target ? (target as Record<string, unknown>)[prop] : run),
      }),
      runs: () => runs,
    };
  };
  const runCase = (options: {
    releaseError?: Error;
    changes?: number;
    auditThrows?: boolean;
  }): { rows: AuditEntry[]; runs: number } => {
    const rows: AuditEntry[] = [];
    const spot = makeSpotDb({ changes: options.changes, releaseError: options.releaseError });
    const ctx = {
      store: {
        db: spot.db,
        audit: (actor: string, action: string, target: string, details: Record<string, unknown>) => {
          if (options.auditThrows === true) throw new Error('AUDIT_APPEND_FAILED');
          rows.push({ actor, action, target, details });
        },
      },
    } as unknown as PlatformControlService;
    privateAuditMethods.releaseSpotCheckHoldsForDecision.call(ctx, 'pkg-s1', auditPrincipal);
    return { rows, runs: spot.runs() };
  };
  const normal = runCase({ releaseError: new Error('SPOT_DB_DOWN: /secret/path') });
  assert.deepEqual(normal.rows, [{
    actor: 'op-audit',
    action: 'SPOT_CHECK_HOLDS_RELEASE_FAILED',
    target: 'sample-1',
    details: { packageId: 'pkg-s1', code: 'SPOT_CHECK_HOLDS_RELEASE_FAILED' },
  }]);
  assert.equal(normal.runs, 1);
  const forged = runCase({ releaseError: Object.assign(new Error('boom'), { code: 'SPOOFED_SPOT' }) });
  assert.deepEqual(forged.rows[0]?.details, { packageId: 'pkg-s1', code: 'SPOT_CHECK_HOLDS_RELEASE_FAILED' });
  assert.equal(JSON.stringify(normal.rows).includes('SPOT_DB_DOWN'), false);
  assert.equal(JSON.stringify(forged.rows).includes('SPOOFED_SPOT'), false);
  assert.throws(() => runCase({ releaseError: new Error('SPOT_DB_DOWN'), auditThrows: true }), /AUDIT_APPEND_FAILED/);

  const positive = runCase({ changes: 1 });
  assert.equal(positive.rows.length, 1);
  assert.equal(positive.rows[0]?.actor, 'op-audit');
  assert.equal(positive.rows[0]?.action, 'SPOT_CHECK_HOLDS_RELEASED');
  assert.equal(positive.rows[0]?.target, 'sample-1');
  assert.equal(positive.rows[0]?.details.packageId, 'pkg-s1');
  assert.equal(positive.rows[0]?.details.released, 1);
  assert.equal(typeof positive.rows[0]?.details.releasedAt, 'string');
  assert.equal(positive.runs, 1);

  const zero = runCase({ changes: 0 });
  assert.deepEqual(zero.rows, []);
  assert.equal(zero.runs, 1);

  const attempts: string[] = [];
  const auditRows: AuditEntry[] = [];
  const original = new Error('SPOT_AUDIT_DOWN: /secret');
  const spot = makeSpotDb({ changes: 1 });
  const auditFailCtx = {
    store: {
      db: spot.db,
      audit: (actor: string, action: string, target: string, details: Record<string, unknown>) => {
        attempts.push(action);
        if (attempts.length === 1) throw original;
        auditRows.push({ actor, action, target, details });
      },
    },
  } as unknown as PlatformControlService;
  assert.throws(() => privateAuditMethods.releaseSpotCheckHoldsForDecision.call(
    auditFailCtx, 'pkg-s1', auditPrincipal,
  ), (error: unknown) => {
    assert.equal(error, original);
    return true;
  });
  assert.deepEqual(attempts, ['SPOT_CHECK_HOLDS_RELEASED']);
  assert.deepEqual(auditRows, []);
  assert.equal(spot.runs(), 1);
});

test('审计固定码：openPackageOnBusinessReview 确定性资格、真实调用与固定码，审计失败上抛', () => {
  const eligibleFinding = { key: 'f1', kind: 'business-review', severity: 'error', summary: '业务复核' };
  const run = {
    runId: 'run-b1', appId: 'app-b1', appVersion: '1.0.0', workId: 'w1',
    snapshot: { state: 'QUEUED', cancelRequested: false, revision: 1 },
  };
  const makeCtx = (options: {
    failError: Error;
    auditRows: AuditEntry[];
    openCalls: Array<{ input: Record<string, unknown>; principal: Principal }>;
    finding?: { key: string; kind: string; severity: string; summary: string };
    auditThrows?: boolean;
  }): PlatformControlService => ({
    store: {
      runGet: () => run,
      findings: () => [options.finding ?? eligibleFinding],
      appGet: () => ({ draft: { descriptor: { issueCategories: {} } } }),
      audit: (actor: string, action: string, target: string, details: Record<string, unknown>) => {
        if (options.auditThrows === true) throw new Error('AUDIT_APPEND_FAILED');
        options.auditRows.push({ actor, action, target, details });
      },
    },
    decisionPackages: {
      openForDecision: (input: Record<string, unknown>, principal: Principal) => {
        options.openCalls.push({ input, principal });
        throw options.failError;
      },
    },
  } as unknown as PlatformControlService);

  const rows: AuditEntry[] = [];
  const calls: Array<{ input: Record<string, unknown>; principal: Principal }> = [];
  const ctx = makeCtx({ failError: new Error('OPEN_DOWN: /secret/path'), auditRows: rows, openCalls: calls });
  privateAuditMethods.openPackageOnBusinessReview.call(ctx, 'run-b1', 'f1', auditPrincipal);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.principal, auditPrincipal);
  assert.equal(calls[0]?.input.runId, 'run-b1');
  assert.equal(calls[0]?.input.workId, 'w1');
  assert.equal(calls[0]?.input.action, 'run.findings.f1');
  assert.equal(calls[0]?.input.subject, '业务复核需人工决定：business-review');
  assert.equal(calls[0]?.input.reason, '业务复核');
  assert.equal(calls[0]?.input.basis, 'finding:run-b1:f1');
  assert.deepEqual(rows, [{
    actor: 'op-audit',
    action: 'DECISION_PACKAGE_OPEN_FAILED',
    target: 'run-b1',
    details: { findingKey: 'f1', code: 'DECISION_PACKAGE_OPEN_FAILED' },
  }]);
  assert.equal(JSON.stringify(rows).includes('OPEN_DOWN'), false);

  const forgedCtx = makeCtx({
    failError: Object.assign(new Error('boom'), { code: 'SPOOFED_OPEN' }),
    auditRows: rows,
    openCalls: calls,
  });
  privateAuditMethods.openPackageOnBusinessReview.call(forgedCtx, 'run-b1', 'f1', auditPrincipal);
  assert.equal(calls.length, 2);
  assert.deepEqual(rows[1]?.details, { findingKey: 'f1', code: 'DECISION_PACKAGE_OPEN_FAILED' });
  assert.equal(JSON.stringify(rows).includes('SPOOFED_OPEN'), false);

  const ineligibleClarification = makeCtx({
    failError: new Error('SHOULD_NOT_CALL'),
    auditRows: rows,
    openCalls: calls,
    finding: { key: 'f1', kind: 'clarification', severity: 'error', summary: 's' },
  });
  privateAuditMethods.openPackageOnBusinessReview.call(ineligibleClarification, 'run-b1', 'f1', auditPrincipal);
  const ineligibleWarning = makeCtx({
    failError: new Error('SHOULD_NOT_CALL'),
    auditRows: rows,
    openCalls: calls,
    finding: { key: 'f1', kind: 'business-review', severity: 'warning', summary: 's' },
  });
  privateAuditMethods.openPackageOnBusinessReview.call(ineligibleWarning, 'run-b1', 'f1', auditPrincipal);
  assert.equal(calls.length, 2);
  assert.equal(rows.length, 2);

  const auditFailRows: AuditEntry[] = [];
  const auditFailCalls: Array<{ input: Record<string, unknown>; principal: Principal }> = [];
  const auditFailCtx = makeCtx({
    failError: new Error('OPEN_DOWN: /secret/path'),
    auditRows: auditFailRows,
    openCalls: auditFailCalls,
    auditThrows: true,
  });
  assert.throws(() => privateAuditMethods.openPackageOnBusinessReview.call(
    auditFailCtx, 'run-b1', 'f1', auditPrincipal,
  ), /AUDIT_APPEND_FAILED/);
  assert.equal(auditFailCalls.length, 1);
  assert.deepEqual(auditFailRows, []);
});

test('审计固定码：recordAutoDispositionFor 非strict error 固定并保留业务 code，审计失败上抛；strict 固定码', () => {
  const input = {
    code: 'RUN_DECISION_PARKED' as const,
    outcome: 'BLOCKED' as const,
    objectId: 'run-a1',
    basis: ['b'],
    evidenceRefs: ['e'],
  };
  const store = new MemoryDispatchStore();
  store.failAutonomyAudit = true;
  privateAuditMethods.recordAutoDispositionFor.call({ store } as unknown as PlatformControlService, auditPrincipal, input, false);
  assert.deepEqual(store.auditRows, [{
    actor: 'op-audit',
    action: 'AUTO_DISPOSITION_RECORD_FAILED',
    target: 'run-a1',
    details: { code: 'RUN_DECISION_PARKED', error: 'AUTO_DISPOSITION_RECORD_FAILED' },
  }]);
  assert.equal(JSON.stringify(store.auditRows).includes('AUTONOMY_AUDIT_DOWN'), false);

  const forged = new MemoryDispatchStore();
  forged.autonomyAuditAppend = () => {
    throw Object.assign(new Error('boom: /secret'), { code: 'SPOOFED_AUTO' });
  };
  privateAuditMethods.recordAutoDispositionFor.call(
    { store: forged } as unknown as PlatformControlService, auditPrincipal, input, false,
  );
  assert.deepEqual(forged.auditRows[0]?.details, {
    code: 'RUN_DECISION_PARKED', error: 'AUTO_DISPOSITION_RECORD_FAILED',
  });
  assert.equal(JSON.stringify(forged.auditRows).includes('SPOOFED_AUTO'), false);

  const auditFails = new MemoryDispatchStore();
  auditFails.failAutonomyAudit = true;
  auditFails.failAuditAction = 'AUTO_DISPOSITION_RECORD_FAILED';
  assert.throws(() => privateAuditMethods.recordAutoDispositionFor.call(
    { store: auditFails } as unknown as PlatformControlService, auditPrincipal, input, false,
  ), /AUDIT_APPEND_FAILED/);
  assert.equal(auditFails.auditRows.length, 0);

  const strictStore = new MemoryDispatchStore();
  strictStore.failAutonomyAudit = true;
  assert.throws(() => privateAuditMethods.recordAutoDispositionFor.call(
    { store: strictStore } as unknown as PlatformControlService, auditPrincipal, input, true,
  ), (error: unknown) => {
    assert.ok(error instanceof PlatformError);
    assert.equal(error.code, 'AUTO_DISPOSITION_RECORD_FAILED');
    assert.equal(error.message, 'AUTO_DISPOSITION_RECORD_FAILED');
    return true;
  });
  assert.equal(strictStore.auditRows.length, 0);
});
test('服务级 dispatchOutbox：命中封禁活动 run park 净耗 0，首拍审计 runId+state+reason，同码不刷屏，超轮次不 DEAD', async () => {
  let currentError: PlatformError = new PlatformError('APP_RELEASE_BANNED', 'app-svc@1.0.0');
  const rig = serviceRig({
    initial: runRecord('run-ban1', 'QUEUED'),
    reread: () => runRecord('run-ban1', 'QUEUED'),
    dispatchError: () => currentError,
  });
  rig.store.enqueue('dispatch-ban1', 'run-ban1', '2026-12-23T00:00:00.000Z');
  const first = await rig.tick();
  assert.equal(first.claimed, 1);
  assert.deepEqual(rig.calls.dispatched, ['run-ban1']);
  assert.equal(first.dead, 0);
  assert.equal(first.retried, 0);
  assert.equal(first.skipped, 1);
  const row = rig.store.row('dispatch-ban1');
  assert.equal(row.state, 'PENDING');
  assert.equal(row.attempts, 0);
  assert.equal(row.claimedBy, undefined);
  assert.equal(row.lastError, 'APP_RELEASE_BANNED');
  const blocked = () => rig.store.audits.filter((entry) => entry.action === 'RELEASE_EMERGENCY_BAN_BLOCKED');
  assert.equal(blocked().length, 1);
  assert.equal(blocked()[0]?.target, 'run-ban1');
  assert.deepEqual(blocked()[0]?.details, { appId: 'app-svc', appVersion: '1.0.0', state: 'QUEUED', requestKind: 'dispatch', reason: 'APP_RELEASE_BANNED' });
  for (let round = 0; round < 4; round++) {
    row.nextAttemptAt = '2026-12-23T00:00:00.000Z';
    const again = await rig.tick();
    assert.equal(again.claimed, 1);
    assert.equal(again.dead, 0);
    assert.equal(again.retried, 0);
    assert.equal(rig.store.row('dispatch-ban1').state, 'PENDING');
    assert.equal(rig.store.row('dispatch-ban1').attempts, 0);
  }
  assert.equal(blocked().length, 1); // 同码重复挂起不刷审计（按 action+requestKind+reason 原子判重）
  // reason 变化补一条（实际拒绝码变化，而非仅 lastError 变化）
  currentError = new PlatformError(EMERGENCY_BAN_AUTHORITY_UNAVAILABLE, 'app-svc@1.0.0');
  row.nextAttemptAt = '2026-12-23T00:00:00.000Z';
  await rig.tick();
  assert.equal(blocked().length, 2);
  assert.equal(blocked().at(-1)?.details.reason, EMERGENCY_BAN_AUTHORITY_UNAVAILABLE);
  assert.equal(blocked().at(-1)?.details.requestKind, 'dispatch');
  assert.equal(rig.store.row('dispatch-ban1').state, 'PENDING');
  // 同 reason 再拍不再刷
  row.nextAttemptAt = '2026-12-23T00:00:00.000Z';
  await rig.tick();
  assert.equal(blocked().length, 2);
});

test('服务级 dispatchOutbox：直派已写首拍后 outbox 认领同 run 同 reason 不重复写（不再凭 lastError 判重）', async () => {
  const rig = serviceRig({
    initial: runRecord('run-ban3', 'QUEUED'),
    reread: () => runRecord('run-ban3', 'QUEUED'),
    dispatchError: new PlatformError('APP_RELEASE_BANNED', 'app-svc@1.0.0'),
  });
  // 直派先写首拍（details 形状与 dispatchRun 直派一致）；outbox 认领时 last_error 仍为空。
  rig.store.audits.push({
    actor: 'op-svc', action: 'RELEASE_EMERGENCY_BAN_BLOCKED', target: 'run-ban3',
    details: { appId: 'app-svc', appVersion: '1.0.0', state: 'QUEUED', requestKind: 'dispatch', reason: 'APP_RELEASE_BANNED' },
  });
  rig.store.enqueue('dispatch-ban3', 'run-ban3', '2026-12-23T00:00:00.000Z');
  const first = await rig.tick();
  assert.equal(first.skipped, 1);
  const blocked = () => rig.store.audits.filter((entry) => entry.action === 'RELEASE_EMERGENCY_BAN_BLOCKED');
  assert.equal(blocked().length, 1); // 直派→outbox 恰一条
  assert.equal(rig.store.row('dispatch-ban3').lastError, 'APP_RELEASE_BANNED');
  // outbox 已写首拍后再同 reason 认领（同 run）仍恰一条
  rig.store.row('dispatch-ban3').nextAttemptAt = '2026-12-23T00:00:00.000Z';
  await rig.tick();
  assert.equal(blocked().length, 1);
});

test('QA-03：APP_RELEASE_BAN_INPUT_INVALID 非受控码在 outbox 不 park，走原 retry/dead 合同且无封禁首拍审计', async () => {
  const rig = serviceRig({
    initial: runRecord('run-input', 'QUEUED'),
    reread: () => runRecord('run-input', 'QUEUED'),
    dispatchError: new PlatformError(EMERGENCY_BAN_INPUT_INVALID, 'bad'),
  });
  rig.store.enqueue('dispatch-input', 'run-input', '2026-12-23T00:00:00.000Z');
  const first = await rig.tick();
  assert.equal(first.retried, 1);
  assert.equal(first.skipped, 0);
  assert.equal(first.dead, 0);
  const row = rig.store.row('dispatch-input');
  assert.equal(row.state, 'PENDING');
  assert.equal(row.attempts, 1); // 未退款 park（非受控码走原 retry）
  assert.equal(row.lastError?.startsWith(EMERGENCY_BAN_INPUT_INVALID), true);
  assert.equal(rig.store.audits.some((entry) => entry.action === 'RELEASE_EMERGENCY_BAN_BLOCKED'), false);
  // 原 retry/dead 合同：达到 OUTBOX_MAX_ATTEMPTS(5) 后死信，仍不写封禁首拍审计
  for (let i = 0; i < 4; i++) {
    row.nextAttemptAt = '2026-12-23T00:00:00.000Z';
    await rig.tick();
  }
  assert.equal(rig.store.row('dispatch-input').state, 'DEAD');
  assert.equal(rig.store.audits.some((entry) => entry.action === 'RELEASE_EMERGENCY_BAN_BLOCKED'), false);
});

test('服务级 dispatchOutbox：权威不可读固定异码 park 净耗 0，与命中分开码，不派发不 DONE 不死信', async () => {
  const rig = serviceRig({
    initial: runRecord('run-ban2', 'RUNNING'),
    reread: () => runRecord('run-ban2', 'RUNNING'),
    dispatchError: new PlatformError(EMERGENCY_BAN_AUTHORITY_UNAVAILABLE, 'app-svc@1.0.0'),
  });
  rig.store.enqueue('dispatch-ban2', 'run-ban2', '2026-12-23T00:00:00.000Z');
  const result = await rig.tick();
  assert.deepEqual(rig.calls.dispatched, ['run-ban2']);
  assert.equal(result.dead, 0);
  assert.equal(result.retried, 0);
  const row = rig.store.row('dispatch-ban2');
  assert.equal(row.state, 'PENDING');
  assert.equal(row.attempts, 0);
  assert.equal(row.lastError, EMERGENCY_BAN_AUTHORITY_UNAVAILABLE);
  const audits = rig.store.audits.filter((entry) => entry.action === 'RELEASE_EMERGENCY_BAN_BLOCKED');
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0]?.details, { appId: 'app-svc', appVersion: '1.0.0', state: 'RUNNING', requestKind: 'dispatch', reason: EMERGENCY_BAN_AUTHORITY_UNAVAILABLE });
});

test('服务级 dispatchOutbox：封禁下取消/终态仍原合同——不派发、不 park、无首拍封禁审计', async () => {
  const cancel = serviceRig({
    initial: runRecord('run-ban4', 'QUEUED', true),
    dispatchError: new PlatformError('APP_RELEASE_BANNED', 'app-svc@1.0.0'),
  });
  cancel.store.enqueue('dispatch-ban4', 'run-ban4', '2026-12-23T00:00:00.000Z');
  const c = await cancel.tick();
  assert.deepEqual(cancel.calls.dispatched, []);
  assert.equal(c.skipped, 1);
  assert.equal(cancel.store.row('dispatch-ban4').state, 'PENDING'); // 取消中活跃 run：原合同退避挂起（同既有取消中 QUEUED 语义）
  assert.equal(cancel.store.row('dispatch-ban4').lastError, 'RUN_CANCEL_PENDING:RUN_ACTIVE_QUEUED');
  assert.equal(cancel.store.audits.some((entry) => entry.action === 'RELEASE_EMERGENCY_BAN_BLOCKED'), false);

  const terminal = serviceRig({
    initial: runRecord('run-ban5', 'QUEUED'),
    reread: () => runRecord('run-ban5', 'FAILED'),
    dispatchError: new PlatformError('APP_RELEASE_BANNED', 'app-svc@1.0.0'),
  });
  terminal.store.enqueue('dispatch-ban5', 'run-ban5', '2026-12-23T00:00:00.000Z');
  const t2 = await terminal.tick();
  assert.equal(t2.skipped, 1);
  assert.equal(terminal.store.row('dispatch-ban5').state, 'DONE');
  assert.equal(terminal.store.audits.some((entry) => entry.action === 'RELEASE_EMERGENCY_BAN_BLOCKED'), false);
});

test('服务级 dispatchOutbox：真实确败按原合同超次数上限死信（与封禁 park 分流）', async () => {
  const rig = serviceRig({
    initial: runRecord('run-cap1', 'QUEUED'),
    reread: () => runRecord('run-cap1', 'QUEUED'),
    dispatchError: new PlatformError('WORKER_TEMPORARY', 'worker down'),
  });
  rig.store.enqueue('dispatch-cap1', 'run-cap1', '2026-12-23T00:00:00.000Z');
  let rounds = 0;
  while (rig.store.row('dispatch-cap1').state !== 'DEAD' && rounds < 15) {
    rig.store.row('dispatch-cap1').nextAttemptAt = '2026-12-23T00:00:00.000Z';
    await rig.tick();
    rounds++;
  }
  const row = rig.store.row('dispatch-cap1');
  assert.equal(row.state, 'DEAD');
  assert.equal(row.lastError?.startsWith('WORKER_TEMPORARY'), true);
  assert.equal(rig.store.audits.some((entry) => entry.action === 'RELEASE_EMERGENCY_BAN_BLOCKED'), false);
});
