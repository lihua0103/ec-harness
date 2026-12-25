/** EL03A3：PG 终稿回执状态迁移与独立审计同事务（CR03 补齐）。
 *
 *  纯内存：不实例化 PgConnection/不连 PG，调用 PgPlatformStore.prototype 的真实
 *  transaction/audit 与 src/pg/store/delivery-final-receipt.ts 的真实迁移 SQL 口径，
 *  连接替身按事务快照提供 begin/commit/rollback 语义。
 *  覆盖：REVOKED/SUPERSEDED 动作区分、actor/target/受信 scope/revision/时间/前后状态、
 *  审计不含自由理由原文与幂等/签发键、原行保留理由、二次迁移拒绝且不重复写审计、
 *  审计写失败整事务回滚、回执不存在不写审计。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import { deriveReceiptIdempotencyKey, digestCanonical } from '../src/delivery/final-receipt.js';
import { issueDigestOf } from '../src/delivery/final-receipt-store.js';
import { PlatformError } from '../src/registry.js';

const NOW = '2026-12-22T00:00:00.000Z';
const CHANGE_AT = '2026-12-22T01:00:00.000Z';
const HEX = (prefix: string): string => (prefix + '0'.repeat(64)).slice(0, 64);

interface FakeRow {
  payload: string;
  state: string;
  previous_state: string | null;
  state_changed_at: string | null;
  revoked_by: string | null;
  revoked_reason: string | null;
  receipt_digest: string;
}

function activeReceipt() {
  const tenantId = 'tenant-1';
  const projectId = 'proj-1';
  const artifactId = 'artifact-1';
  const revision = 1;
  const sha = HEX('aa');
  const scope = { orgId: 'org-1', regionId: 'region-1', projectId, sceneId: 'scene-1', formationVersion: 'v1' };
  const idempotencyKey = deriveReceiptIdempotencyKey({
    scope,
    receiptType: 'final' as const,
    revision,
    artifactSha256: sha,
    producerRunId: 'run-lead-1',
  });
  const receiptId = `rcpt-${revision}-1`;
  const receipt = {
    schemaVersion: 'final-receipt/v1' as const,
    receiptId,
    idempotencyKey,
    scope,
    identity: { tenantId, projectId, artifactId, revision },
    producerRunId: 'run-lead-1',
    formationId: 'formation-1',
    reviewAttemptId: 'review-attempt-1',
    consumer: { consumerRunId: null, purpose: 'scoring' as const, authorized: false },
    receiptType: 'final' as const,
    revision,
    artifactId,
    allocation: { tenantId, projectId, artifactId, revision, monotonic: true as const },
    issuance: { key: 'issuance-1', issuedOnce: true as const },
    eligibility: { state: 'ELIGIBLE' as const, frozenAt: NOW, recheckedAt: NOW, snapshotDigest: HEX('cc') },
    fenceToken: 'fence-1',
    parentReceiptId: null,
    producer: { roleId: 'clinical.dm', producerRunId: 'run-lead-1', trustedSource: 'server' as const, modelId: 'model-1' },
    artifact: { path: 'works/draft-r1.md', sha256: sha, sizeBytes: 10, mediaType: 'text/markdown' },
    digests: { guidance: digestCanonical({ g: 1 }), knowledgeManifest: digestCanonical({ k: 1 }), input: digestCanonical({ i: 1 }) },
    terminalState: 'COMPLETE' as const,
    state: 'ACTIVE' as const,
    previousState: null,
    createdAt: NOW,
    stateChangedAt: null,
    revokedBy: null,
    revokedReason: null,
    supersedes: null,
    outboxEventId: `evt-${revision}-1`,
  };
  const { payload, receiptDigest } = issueDigestOf(receipt);
  const row: FakeRow = {
    payload,
    state: 'ACTIVE',
    previous_state: null,
    state_changed_at: null,
    revoked_by: null,
    revoked_reason: null,
    receipt_digest: receiptDigest,
  };
  return { receipt, idempotencyKey, row };
}

/** 合成连接：只接受迁移与审计 SQL，事务失败回滚内存快照；不代替真实 PG 并发/触发器验收。 */
function fakePg(seedRow?: FakeRow, onAuditInsert?: () => void) {
  const trace: string[] = [];
  const audits: unknown[][] = [];
  let current = seedRow === undefined ? undefined : { ...seedRow };
  let inTransaction = false;
  let locked = false;
  const connection = {
    transaction<T>(action: () => T): T {
      assert.equal(inTransaction, false, '迁移事务内不应再开嵌套事务');
      inTransaction = true;
      trace.push('begin');
      const snapshot = current === undefined ? undefined : { ...current };
      const auditCount = audits.length;
      try {
        const result = action();
        trace.push('commit');
        return result;
      } catch (error) {
        current = snapshot;
        audits.length = auditCount;
        trace.push('rollback');
        throw error;
      } finally {
        locked = false;
        inTransaction = false;
      }
    },
    prepare(sql: string) {
      assert.equal(inTransaction, true, `查询必须在事务内执行: ${sql.slice(0, 48)}`);
      if (/pg_advisory_xact_lock\(hashtextextended\(current_schema\(\) \|\| ':control-audit-chain'/.test(sql)) {
        return {
          get() { locked = true; trace.push('lock'); return {}; },
          run() { throw new Error('unexpected run'); },
          all() { throw new Error('unexpected all'); },
        };
      }
      if (/^INSERT INTO audit_events\(actor,action,target,details,created_at,correlation_id\)/.test(sql)) {
        return {
          run(...params: unknown[]) {
            assert.equal(locked, true, '审计追加必须先持有事务咨询锁');
            onAuditInsert?.();
            audits.push(params);
            trace.push('audit');
            return { changes: 1 };
          },
          get() { throw new Error('unexpected get'); },
          all() { throw new Error('unexpected all'); },
        };
      }
      if (/^SELECT .+ FROM delivery_final_receipts WHERE receipt_id=\?$/.test(sql)) {
        return {
          get() {
            trace.push('select');
            return current === undefined ? undefined : { ...current };
          },
          run() { throw new Error('unexpected run'); },
          all() { throw new Error('unexpected all'); },
        };
      }
      if (/^UPDATE delivery_final_receipts SET state=\?, previous_state=\?, state_changed_at=\?, revoked_by=\?, revoked_reason=\?, updated_at=\?\s+WHERE receipt_id=\? AND state='ACTIVE'$/.test(sql)) {
        return {
          run(to: string, previousState: string, at: string, actor: string, reason: string, _updatedAt: string, _id: string) {
            trace.push('update');
            if (current === undefined || current.state !== 'ACTIVE') return { changes: 0 };
            current = { ...current, state: to, previous_state: previousState, state_changed_at: at, revoked_by: actor, revoked_reason: reason };
            return { changes: 1 };
          },
          get() { throw new Error('unexpected get'); },
          all() { throw new Error('unexpected all'); },
        };
      }
      throw new Error(`unexpected sql: ${sql.slice(0, 80)}`);
    },
  };
  const store = Object.assign(Object.create(PgPlatformStore.prototype), { transactionDepth: 0, connection }) as PgPlatformStore;
  return { store, trace, audits, row: () => current };
}

function platformErrorOf(fn: () => unknown): PlatformError {
  try {
    fn();
  } catch (error) {
    if (!(error instanceof PlatformError)) throw error;
    return error;
  }
  throw new Error('expected PlatformError, but nothing thrown');
}

test('REVOKED：迁移与审计同事务，动作/actor/target/受信scope/revision/时间/前后状态完整', () => {
  const fixture = activeReceipt();
  const fx = fakePg(fixture.row);
  const reason = 'qa-revoke-secret-reason';
  const result = fx.store.deliveryFinalReceiptTransition(fixture.receipt.receiptId, {
    to: 'REVOKED', actor: 'qa-actor', reason, at: CHANGE_AT,
  });
  assert.equal(result.receipt.state, 'REVOKED');
  assert.equal(result.receipt.previousState, 'ACTIVE');
  assert.equal(result.receipt.stateChangedAt, CHANGE_AT);
  assert.equal(result.receipt.revokedBy, 'qa-actor');
  assert.equal(result.receipt.revokedReason, reason);
  assert.equal(fx.audits.length, 1);
  const [actor, action, target, detailsJson, createdAt, correlationId] = fx.audits[0] as [string, string, string, string, string, string | null];
  assert.equal(actor, 'qa-actor');
  assert.equal(action, 'FINAL_RECEIPT_REVOKED');
  assert.equal(target, fixture.receipt.receiptId);
  assert.equal(correlationId, null);
  assert.ok(!Number.isNaN(Date.parse(createdAt)));
  const details = JSON.parse(detailsJson) as Record<string, unknown>;
  assert.deepEqual(details, {
    scope: fixture.receipt.scope,
    revision: 1,
    previousState: 'ACTIVE',
    state: 'REVOKED',
    stateChangedAt: CHANGE_AT,
  });
  assert.equal(detailsJson.includes(reason), false, '审计详情不得含自由理由原文');
  assert.equal(detailsJson.includes(fixture.idempotencyKey), false, '审计详情不得含幂等键');
  assert.equal(detailsJson.includes(fixture.receipt.issuance.key), false, '审计详情不得含签发键');
  assert.deepEqual(fx.trace, ['begin', 'select', 'update', 'select', 'lock', 'audit', 'commit']);
  assert.equal(fx.row()?.state, 'REVOKED');
  assert.equal(fx.row()?.revoked_reason, reason, '理由原文只留原行 revoked_reason');
});

test('SUPERSEDED：动作与 REVOKED 区分', () => {
  const fixture = activeReceipt();
  const fx = fakePg(fixture.row);
  const result = fx.store.deliveryFinalReceiptTransition(fixture.receipt.receiptId, {
    to: 'SUPERSEDED', actor: 'qa-actor', reason: 'newer-revision', at: CHANGE_AT,
  });
  assert.equal(result.receipt.state, 'SUPERSEDED');
  assert.equal(fx.audits.length, 1);
  const [actor, action, target, detailsJson] = fx.audits[0] as [string, string, string, string];
  assert.equal(actor, 'qa-actor');
  assert.equal(action, 'FINAL_RECEIPT_SUPERSEDED');
  assert.equal(target, fixture.receipt.receiptId);
  const details = JSON.parse(detailsJson) as Record<string, unknown>;
  assert.equal(details.state, 'SUPERSEDED');
  assert.equal(details.previousState, 'ACTIVE');
  assert.deepEqual(fx.trace, ['begin', 'select', 'update', 'select', 'lock', 'audit', 'commit']);
});

test('终态再迁移拒绝且不重复写审计', () => {
  const fixture = activeReceipt();
  const fx = fakePg(fixture.row);
  fx.store.deliveryFinalReceiptTransition(fixture.receipt.receiptId, {
    to: 'REVOKED', actor: 'qa-actor', reason: 'first', at: CHANGE_AT,
  });
  assert.equal(fx.audits.length, 1);
  const traceBefore = fx.trace.length;
  const error = platformErrorOf(() => fx.store.deliveryFinalReceiptTransition(fixture.receipt.receiptId, {
    to: 'SUPERSEDED', actor: 'qa-actor', reason: 'second', at: CHANGE_AT,
  }));
  assert.equal(error.code, 'FINAL_RECEIPT_CONFLICT');
  assert.equal(fx.audits.length, 1, '迁移失败不得追加审计');
  assert.equal(fx.row()?.state, 'REVOKED');
  assert.deepEqual(fx.trace.slice(traceBefore), ['begin', 'select', 'rollback']);
});

test('审计写失败整事务回滚：回执保持 ACTIVE 且无审计残留', () => {
  const fixture = activeReceipt();
  const fx = fakePg(fixture.row, () => { throw new Error('audit insert failed'); });
  assert.throws(() => fx.store.deliveryFinalReceiptTransition(fixture.receipt.receiptId, {
    to: 'REVOKED', actor: 'qa-actor', reason: 'audit-fails', at: CHANGE_AT,
  }), /audit insert failed/);
  assert.equal(fx.audits.length, 0);
  assert.equal(fx.row()?.state, 'ACTIVE');
  assert.equal(fx.row()?.revoked_by, null);
  assert.deepEqual(fx.trace, ['begin', 'select', 'update', 'select', 'lock', 'rollback']);
});

test('回执不存在：抛 FINAL_RECEIPT_INVALID，不开审计', () => {
  const fixture = activeReceipt();
  const fx = fakePg(undefined);
  const error = platformErrorOf(() => fx.store.deliveryFinalReceiptTransition(fixture.receipt.receiptId, {
    to: 'REVOKED', actor: 'qa-actor', reason: 'missing', at: CHANGE_AT,
  }));
  assert.equal(error.code, 'FINAL_RECEIPT_INVALID');
  assert.equal(fx.audits.length, 0);
  assert.deepEqual(fx.trace, ['begin', 'select', 'rollback']);
});
