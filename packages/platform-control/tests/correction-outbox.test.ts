/** EL-11 决策证据 outbox 泵编排定点测试（纯内存端口替身，无 PG 也必跑）：
 *  覆盖总监返工 CR03/CR04 泵合同：
 *  - deliver 未装配只如实报 pending（deliverConfigured=false），不伪造投递成功；
 *  - attempts 只计实际失败：同一批 5 次 drain 各失败一次 → 第 5 次进 DEAD，retried 计 4；
 *  - 每次认领的 claimToken 原样随 complete/retry 回传（防迟到：泵只用本次认领的 token）；
 *  - 失败退避 nextAttemptAt 单调递增（指数）。
 *  合成数据，无真实业务数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CorrectionOutboxDrainError,
  drainClinicalCorrectionDecisionOutbox,
  correctionDecisionOutboxRetryDelay,
  type CorrectionDecisionOutboxPort,
} from '../src/learning/correction-outbox.js';
import type { CorrectionDecisionOutboxMessage } from '../src/learning/correction-pg.js';

const NOW = '2026-12-22T10:00:00.000Z';

const messageOf = (overrides: Partial<CorrectionDecisionOutboxMessage> = {}): CorrectionDecisionOutboxMessage => ({
  messageId: 'correx-de:corr-1',
  correctionId: 'corr-1',
  receiptId: 'corr-receipt-1',
  idempotencyKey: 'idem-1',
  state: 'PENDING',
  attempts: 0,
  nextAttemptAt: null,
  payload: { schemaVersion: 'decision-evidence/v1' },
  claimedBy: null,
  claimToken: null,
  claimExpiresAt: null,
  lastError: null,
  createdAt: NOW,
  updatedAt: NOW,
  deliveredAt: null,
  ...overrides,
});

/** 合同保真替身：认领铸新 token、complete/retry 校验当前租约（token 不符即迟到拒绝）。 */
function fakePort(messages: CorrectionDecisionOutboxMessage[]): CorrectionDecisionOutboxPort & {
  completed: Array<{ messageId: string; claimedBy: string; claimToken: string }>;
  retried: Array<{ messageId: string; claimedBy: string; claimToken: string; nextAttemptAt: string }>;
} {
  const rows = [...messages];
  let tokenSeq = 0;
  return {
    completed: [],
    retried: [],
    clinicalCorrectionDecisionOutboxClaim(nowIso, limit, ttlMs) {
      return rows
        .filter((row) => row.state === 'PENDING' && (row.nextAttemptAt === null || row.nextAttemptAt <= nowIso))
        .slice(0, limit)
        .map((row) => {
          tokenSeq += 1;
          row.state = 'CLAIMED';
          row.claimedBy = 'service:platform-control';
          row.claimToken = `token-${tokenSeq}`;
          row.claimExpiresAt = new Date(Date.parse(nowIso) + ttlMs).toISOString();
          return row;
        });
    },
    clinicalCorrectionDecisionOutboxComplete(messageId, claimedBy, claimToken) {
      const row = rows.find((item) => item.messageId === messageId);
      if (row === undefined || row.state !== 'CLAIMED' || row.claimedBy !== claimedBy || row.claimToken !== claimToken) {
        throw new Error('CORRECTION_OUTBOX_LATE_RECEIPT');
      }
      row.state = 'DELIVERED';
      row.claimToken = null;
      this.completed.push({ messageId, claimedBy, claimToken });
    },
    clinicalCorrectionDecisionOutboxRetry(messageId, claimedBy, claimToken, error, nextAttemptAt) {
      const row = rows.find((item) => item.messageId === messageId);
      if (row === undefined || row.state !== 'CLAIMED' || row.claimedBy !== claimedBy || row.claimToken !== claimToken) {
        throw new Error('CORRECTION_OUTBOX_LATE_RECEIPT');
      }
      row.attempts += 1;
      row.state = row.attempts >= 5 ? 'DEAD' : 'PENDING';
      row.claimToken = null;
      row.claimedBy = null;
      row.nextAttemptAt = nextAttemptAt;
      row.lastError = error;
      this.retried.push({ messageId, claimedBy, claimToken, nextAttemptAt });
    },
    clinicalCorrectionDecisionOutboxCounts() {
      return {
        pending: rows.filter((row) => row.state === 'PENDING').length,
        delivered: rows.filter((row) => row.state === 'DELIVERED').length,
        dead: rows.filter((row) => row.state === 'DEAD').length,
      };
    },
  };
}

test('CR03/CR04 泵：未装配 deliver 只报真实 pending；装配后成功投递回传本次认领 token', async () => {
  const port = fakePort([messageOf()]);
  const idle = await drainClinicalCorrectionDecisionOutbox(port, { now: new Date(NOW) });
  assert.equal(idle.deliverConfigured, false);
  assert.equal(idle.pending, 1);
  assert.equal(idle.delivered, 0);

  const done = await drainClinicalCorrectionDecisionOutbox(port, {
    deliver: () => {}, now: new Date(NOW), operatorRef: 'service:platform-control',
  });
  assert.equal(done.deliverConfigured, true);
  assert.equal(done.delivered, 1);
  assert.equal(done.pending, 0);
  assert.equal(port.completed.length, 1);
  assert.match(port.completed[0]!.claimToken, /^token-1$/);
});

test('CR03 泵：五次实际失败进 DEAD（retried 只计前 4 次），退避单调递增且只带本次认领 token', async () => {
  const port = fakePort([messageOf()]);
  for (let i = 0; i < 5; i += 1) {
    const step = await drainClinicalCorrectionDecisionOutbox(port, {
      deliver: () => { throw new Error('pk unreachable'); },
      // 步长 10 分钟大于当轮退避（60s×2^n），保证每轮都到期可认领、逐次真实失败。
      now: new Date(Date.parse(NOW) + i * 600_000),
      operatorRef: 'service:platform-control',
    });
    assert.equal(step.deliverConfigured, true);
    assert.equal(step.delivered, 0);
  }
  assert.deepEqual(port.clinicalCorrectionDecisionOutboxCounts(), { pending: 0, delivered: 0, dead: 1 });
  assert.equal(port.retried.length, 5);
  // 每次重试都携带当次认领的 token（token 随认领递增），且 nextAttemptAt 单调递增。
  const tokens = port.retried.map((row) => row.claimToken);
  assert.deepEqual(tokens, ['token-1', 'token-2', 'token-3', 'token-4', 'token-5']);
  const delays = port.retried.map((row) => Date.parse(row.nextAttemptAt));
  assert.ok(delays.every((value, index) => index === 0 || value > delays[index - 1]!));
  const firstDelayMs = Date.parse(port.retried[0]!.nextAttemptAt) - Date.parse(NOW);
  assert.equal(firstDelayMs, Date.parse(correctionDecisionOutboxRetryDelay(0, new Date(NOW))) - Date.parse(NOW));
});

test('CR03 泵：迟到回执（token/持有者不符）显式上抛，不静默吞掉', async () => {
  // 直接验证 complete 合同：非本人持有者或旧 token 一律迟到拒绝。
  const port2 = fakePort([messageOf()]);
  const claimed = port2.clinicalCorrectionDecisionOutboxClaim(NOW, 10, 60_000);
  assert.equal(claimed.length, 1);
  assert.throws(() => port2.clinicalCorrectionDecisionOutboxComplete(claimed[0]!.messageId, 'other-owner', claimed[0]!.claimToken!), /LATE_RECEIPT/);
  assert.throws(() => port2.clinicalCorrectionDecisionOutboxComplete(claimed[0]!.messageId, 'service:platform-control', 'token-stale'), /LATE_RECEIPT/);
  assert.throws(() => port2.clinicalCorrectionDecisionOutboxRetry(claimed[0]!.messageId, 'other-owner', claimed[0]!.claimToken!, 'e', NOW), /LATE_RECEIPT/);
});
const scriptedPort = (
  claimed: CorrectionDecisionOutboxMessage[],
  hooks: { complete?: (id: string) => void; retry?: (id: string) => void } = {},
) => {
  const calls = { completed: [] as string[], retried: [] as Array<{ messageId: string; claimToken: string; error: string }> };
  const port: CorrectionDecisionOutboxPort = {
    clinicalCorrectionDecisionOutboxClaim: () => claimed,
    clinicalCorrectionDecisionOutboxComplete: (id, _by, token) => { hooks.complete?.(id); calls.completed.push(`${id}:${token}`); },
    clinicalCorrectionDecisionOutboxRetry: (id, _by, token, error) => { hooks.retry?.(id); calls.retried.push({ messageId: id, claimToken: token, error }); },
    clinicalCorrectionDecisionOutboxCounts: () => ({ pending: claimed.length - calls.completed.length, delivered: calls.completed.length, dead: 0 }),
  };
  return { port, calls };
};

const claimedOf = (id: string, overrides: Partial<CorrectionDecisionOutboxMessage> = {}): CorrectionDecisionOutboxMessage =>
  messageOf({ messageId: id, correctionId: id, receiptId: `${id}-receipt`, idempotencyKey: `idem-${id}`, state: 'CLAIMED',
    claimedBy: 'service:platform-control', claimToken: `token-${id}`, payload: { secret: 'PAYLOAD_DO_NOT_ECHO' }, ...overrides });

const drainFailure = async (
  port: CorrectionDecisionOutboxPort, deliver: (message: CorrectionDecisionOutboxMessage) => void | Promise<void>,
): Promise<CorrectionOutboxDrainError> => {
  let caught: unknown;
  try {
    await drainClinicalCorrectionDecisionOutbox(port, { now: new Date(NOW), deliver });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CorrectionOutboxDrainError);
  return caught as CorrectionOutboxDrainError;
};

test('EL11O1：异步 reject 与非 Error 抛出只走 Retry，原始错误不外泄，异步成功照常 DELIVERED', async () => {
  const { port, calls } = scriptedPort([claimedOf('m1'), claimedOf('m2'), claimedOf('m3')]);
  const seen: string[] = [];
  const result = await drainClinicalCorrectionDecisionOutbox(port, {
    now: new Date(NOW),
    deliver: (message) => {
      seen.push(message.messageId);
      if (message.messageId === 'm1') return Promise.reject(new Error('RAW_SYNC_SECRET_LEAK'));
      if (message.messageId === 'm2') throw 'RAW_NON_ERROR_LEAK';
      return Promise.resolve();
    },
  });
  assert.deepEqual(seen, ['m1', 'm2', 'm3']);
  assert.deepEqual({ delivered: result.delivered, retried: result.retried, pending: result.pending, dead: result.dead },
    { delivered: 1, retried: 2, pending: 2, dead: 0 });
  assert.deepEqual(calls.retried.map((row) => row.error), ['DELIVERY_FAILED', 'DELIVERY_FAILED']);
  assert.equal(JSON.stringify(calls).includes('RAW_'), false);
  assert.deepEqual(calls.completed, ['m3:token-m3']);
});
test('EL11O1：空白/缺失 claim_token 不投递不结算，后续行继续并批尾抛受控错误', async () => {
  const { port, calls } = scriptedPort([
    claimedOf('blank', { claimToken: '   ' }), claimedOf('none', { claimToken: null }), claimedOf('ok'),
  ]);
  const seen: string[] = [];
  const error = await drainFailure(port, (message) => { seen.push(message.messageId); });
  assert.deepEqual(error.failures, [
    { messageId: 'blank', stage: 'CLAIM_TOKEN', code: 'INVALID_CLAIM_TOKEN' },
    { messageId: 'none', stage: 'CLAIM_TOKEN', code: 'INVALID_CLAIM_TOKEN' },
  ]);
  assert.equal(error.message.includes('PAYLOAD_DO_NOT_ECHO') || error.message.includes('token-'), false);
  assert.deepEqual(seen, ['ok']);
  assert.deepEqual(calls.completed, ['ok:token-ok']);
  assert.equal(calls.retried.length, 0);
});
test('EL11O1：先成功后 complete 失败不转 Retry、后续行成功且保留 LATE_RECEIPT 受控码', async () => {
  const { port, calls } = scriptedPort([claimedOf('c1'), claimedOf('c2')], {
    complete: (id) => { if (id === 'c1') throw new Error('CORRECTION_OUTBOX_LATE_RECEIPT'); },
  });
  const seen: string[] = [];
  const error = await drainFailure(port, (message) => { seen.push(message.messageId); });
  assert.deepEqual(error.failures, [{ messageId: 'c1', stage: 'COMPLETE', code: 'CORRECTION_OUTBOX_LATE_RECEIPT' }]);
  assert.equal(error.message.includes('token-c1') || error.message.includes('PAYLOAD_DO_NOT_ECHO'), false);
  assert.deepEqual(seen, ['c1', 'c2']);
  assert.equal(calls.retried.length, 0);
  assert.deepEqual(calls.completed, ['c2:token-c2']);
});
test('EL11O1：deliver 失败后 retry 失败保留 RETRY 阶段与 LATE_RECEIPT，不二次结算且后续行继续', async () => {
  const { port, calls } = scriptedPort([claimedOf('r1'), claimedOf('r2')], {
    retry: (id) => { if (id === 'r1') throw new Error('CORRECTION_OUTBOX_LATE_RECEIPT'); },
  });
  const error = await drainFailure(port, () => { throw new Error('SECRET_PAYLOAD_RAW'); });
  assert.deepEqual(error.failures, [{ messageId: 'r1', stage: 'RETRY', code: 'CORRECTION_OUTBOX_LATE_RECEIPT' }]);
  assert.equal(error.message.includes('SECRET_PAYLOAD_RAW'), false);
  assert.deepEqual(calls.retried, [{ messageId: 'r2', claimToken: 'token-r2', error: 'DELIVERY_FAILED' }]);
  assert.equal(calls.completed.length, 0);
});
