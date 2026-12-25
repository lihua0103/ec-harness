/** EL-11 L2：PC 纠错决策 outbox → PK 受信收件箱投递适配与调度拍接线（纯内存替身 + 本机受控 HTTP，
 *  不连 PG/外网、不建库；合成数据）。
 *  覆盖：信封原样透传（缺显式 decision 不推断）、回执完全核实（错回执/错回显/非法 effect/拒绝码）、
 *  重放只确认不重复投递、未装配/开关关闭不投递不假成功、异常退避与 DEAD、到期恢复、调度拍顺序与容错。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { RunScheduler } from '../src/scheduler.js';
import type { PlatformControlService } from '../src/service.js';
import type { Principal } from '../src/policy.js';
import {
  CORRECTION_OUTBOX_PAYLOAD_INVALID,
  CORRECTION_OUTBOX_RECEIPT_INVALID,
  correctionOutboxEnvelope,
  createCorrectionOutboxDelivery,
  delegateConfiguredFeedbackInboxDelivery,
  runClinicalCorrectionOutboxPump,
  verifyCorrectionOutboxReceipt,
  type CorrectionOutboxFeedbackInboxMessage,
} from '../src/learning/correction-outbox-deliver.js';
import {
  drainClinicalCorrectionDecisionOutbox,
  type CorrectionDecisionOutboxDelivery,
  type CorrectionDecisionOutboxPort,
} from '../src/learning/correction-outbox.js';
import type { CorrectionDecisionOutboxMessage } from '../src/learning/correction-pg.js';

const NOW = '2026-12-22T10:00:00.000Z';
const schedulerPrincipal: Principal = { actorId: 'service:scheduler', kind: 'service' };

/** 与 pg/store/clinical-corrections.ts:260-286 同形的原 PC outbox payload：注意没有 decision 字段。 */
function payloadOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'decision-evidence/v1',
    outboxMessageId: 'correx-de:corr-1',
    state: 'PENDING_DELIVERY',
    note: 'correctionId 只证明操作发生，不证明改善',
    idempotencyKey: 'idem-1',
    runId: 'run-1',
    projectId: 'p-1',
    target: { objectType: 'artifact', businessObjectId: 'art-1', version: 'plan-v7', revision: 2, sha256: 'a'.repeat(64) },
    scope: { edcVersion: 'edc-v1', visitId: 'V1', formId: 'AE', fieldName: 'AE_SEV', condition: '' },
    reasonCode: 'METADATA',
    evidenceDigest: 'b'.repeat(64),
    operatorRef: 'operator:qa1',
    confirmedAt: '2026-12-22T10:00:00Z',
    ...overrides,
  };
}

function messageOf(overrides: Partial<CorrectionDecisionOutboxMessage> = {}): CorrectionDecisionOutboxMessage {
  return {
    messageId: 'correx-de:corr-1',
    correctionId: 'corr-1',
    receiptId: 'corr-receipt-1',
    idempotencyKey: 'idem-1',
    state: 'PENDING',
    attempts: 0,
    nextAttemptAt: null,
    payload: payloadOf(),
    claimedBy: null,
    claimToken: null,
    claimExpiresAt: null,
    lastError: null,
    createdAt: NOW,
    updatedAt: NOW,
    deliveredAt: null,
    ...overrides,
  };
}

/** 合同保真内存端口：认领铸新 token、complete/retry 校验当前租约，attempts 只在实际失败递增。 */
function fakePort(initial: CorrectionDecisionOutboxMessage[]) {
  const rows = [...initial];
  let tokenSeq = 0;
  const completed: Array<{ messageId: string; claimToken: string }> = [];
  const retried: Array<{ messageId: string; claimToken: string; error: string; nextAttemptAt: string }> = [];
  const port: CorrectionDecisionOutboxPort = {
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
      row.claimedBy = null;
      completed.push({ messageId, claimToken });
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
      retried.push({ messageId, claimToken, error, nextAttemptAt });
    },
    clinicalCorrectionDecisionOutboxCounts() {
      return {
        pending: rows.filter((row) => row.state === 'PENDING').length,
        delivered: rows.filter((row) => row.state === 'DELIVERED').length,
        dead: rows.filter((row) => row.state === 'DEAD').length,
      };
    },
  };
  return { port, rows, completed, retried };
}

/** 调度拍服务替身：记录调用顺序；仅实现拍内用到的端口（含知识访问面与纠错泵）。 */
function schedulerService(options: {
  calls: string[];
  access?: unknown;
  pump: (drainOptions: { deliver?: CorrectionDecisionOutboxDelivery; limit?: number }) => Promise<{
    pending: number; delivered: number; retried: number; dead: number; deliverConfigured: boolean;
  }>;
}): PlatformControlService {
  return {
    renewOpenLaunchLeases: () => {},
    reconcileExpiredLaunches: () => ({ reconciled: 0 }),
    pumpFormations: async () => ({ formations: 0, launched: 0, deferred: 0, dispatched: 0, failed: 0 }),
    processRunCommands: async () => ({ reclaimed: 0, claimed: 0, done: 0, retried: 0, dead: 0 }),
    failClosedDeadBinds: async () => 0,
    advanceDecisionExpiry: () => ({ advanced: 0, expired: 0, unchanged: 0 }),
    dispatchOutbox: async () => ({ claimed: 0, dispatched: 0, retried: 0, dead: 0, skipped: 0, noExecutor: 0 }),
    replayKnowledgeUsage: async () => ({ claimed: 0, done: 0, retried: 0, dead: 0 }),
    drainKnowledgeCaptureOutbox: async () => ({ claimed: 0, done: 0, retried: 0, dead: 0 }),
    drainKnowledgeValidation: async () => {
      options.calls.push('drainKnowledgeValidation');
      return { claimed: 0, activated: 0, notActivated: 0, retried: 0, dead: 0 };
    },
    getKnowledgeAccess: () => options.access,
    clinicalCorrectionDecisionOutboxDrainV1: async (drainOptions: { deliver?: CorrectionDecisionOutboxDelivery; limit?: number } = {}) => {
      options.calls.push('clinicalCorrectionDecisionOutboxDrainV1');
      return options.pump(drainOptions);
    },
    reconcileReleaseWithdrawals: async () => {
      options.calls.push('reconcileReleaseWithdrawals');
      return { pending: 0, reconciled: 0, backfilled: 0 };
    },
    publishRecallRequests: async () => {
      options.calls.push('publishRecallRequests');
      return { claimed: 0 };
    },
  } as unknown as PlatformControlService;
}

test('信封：eventId=messageId、sourceService=platform-control、payload 原样透传，缺显式 decision 不推断', () => {
  const payload = payloadOf();
  const envelope = correctionOutboxEnvelope(messageOf({ payload }));
  assert.deepEqual(envelope, {
    eventId: 'correx-de:corr-1',
    idempotencyKey: 'idem-1',
    sourceService: 'platform-control',
    projectId: 'p-1',
    payload,
  });
  assert.equal(envelope.payload, payload, 'payload 原对象透传，不改写不补字段');
  assert.equal(Object.hasOwn(payload, 'decision'), false);
  assert.equal(Object.hasOwn(payload, 'knowledgeRef'), false);
  assert.equal(Object.hasOwn(envelope, 'orgId'), false);
  assert.equal(Object.hasOwn(envelope, 'region'), false);
  // projectId 只取原 payload 显式字段；缺失/非法即拒（不推断归属）。
  assert.throws(() => correctionOutboxEnvelope(messageOf({ payload: payloadOf({ projectId: undefined }) })),
    { message: CORRECTION_OUTBOX_PAYLOAD_INVALID });
  assert.throws(() => correctionOutboxEnvelope(messageOf({ payload: [] })), { message: CORRECTION_OUTBOX_PAYLOAD_INVALID });
  assert.throws(() => correctionOutboxEnvelope(messageOf({ idempotencyKey: 'bad key!' })),
    { message: CORRECTION_OUTBOX_PAYLOAD_INVALID });
});

test('回执：只接受 accepted:true+精确回显+NOT_PROVEN（重投 duplicate:true 可确认），其余一律拒绝', () => {
  const expected = { eventId: 'correx-de:corr-1', idempotencyKey: 'idem-1' };
  const good = { accepted: true, eventId: expected.eventId, idempotencyKey: expected.idempotencyKey, effect: 'NOT_PROVEN' };
  assert.deepEqual(verifyCorrectionOutboxReceipt(good, expected), { ...good });
  // 重放：同键同载荷重投 PK 只确认不重放（duplicate:true），核实通过且不把确认当采用。
  assert.deepEqual(verifyCorrectionOutboxReceipt({ ...good, duplicate: true }, expected), { ...good, duplicate: true });
  const bad: Array<[unknown, string]> = [
    [{ ...good, accepted: false, errorCode: 'INBOX_PAYLOAD_CONFLICT' }, `${CORRECTION_OUTBOX_RECEIPT_INVALID}:INBOX_PAYLOAD_CONFLICT`],
    [{ ...good, accepted: 'true' }, CORRECTION_OUTBOX_RECEIPT_INVALID],
    [{ ...good, effect: 'IMPROVED' }, CORRECTION_OUTBOX_RECEIPT_INVALID],
    [{ ...good, eventId: 'correx-de:other' }, CORRECTION_OUTBOX_RECEIPT_INVALID],
    [{ ...good, idempotencyKey: 'other' }, CORRECTION_OUTBOX_RECEIPT_INVALID],
    [{ ...good, duplicate: false }, CORRECTION_OUTBOX_RECEIPT_INVALID],
    [{ ...good, errorCode: 'X' }, CORRECTION_OUTBOX_RECEIPT_INVALID],
    [{ ...good, extra: 1 }, CORRECTION_OUTBOX_RECEIPT_INVALID],
    [{ accepted: true, eventId: expected.eventId, idempotencyKey: expected.idempotencyKey }, CORRECTION_OUTBOX_RECEIPT_INVALID],
    [null, CORRECTION_OUTBOX_RECEIPT_INVALID],
    [[], CORRECTION_OUTBOX_RECEIPT_INVALID],
    ['accepted', CORRECTION_OUTBOX_RECEIPT_INVALID],
  ];
  for (const [ack, message] of bad) assert.throws(() => verifyCorrectionOutboxReceipt(ack, expected), { message });
});

test('未配置：无访问面/无投递方法不产生 deliver；真实开关关或泵缺席不调用；无 deliver 调泵如实报 pending', async () => {
  assert.equal(createCorrectionOutboxDelivery(undefined), undefined);
  assert.equal(createCorrectionOutboxDelivery(null), undefined);
  assert.equal(createCorrectionOutboxDelivery({}), undefined);
  assert.equal(createCorrectionOutboxDelivery({ feedbackInboxDeliver: 'not-a-function' }), undefined);

  const calls: Array<Record<string, unknown>> = [];
  const service = {
    clinicalCorrectionDecisionOutboxDrainV1: async (options: { deliver?: CorrectionDecisionOutboxDelivery; limit?: number } = {}) => {
      calls.push({ ...options });
      return { pending: 2, delivered: 0, retried: 0, dead: 0, deliverConfigured: options.deliver !== undefined };
    },
    getKnowledgeAccess: () => undefined,
  };
  // 真实开关默认关（进程环境未设/关闭）：不调用泵、不投递。
  const previous = process.env.CLINICAL_CORRECTION_V1;
  delete process.env.CLINICAL_CORRECTION_V1;
  try {
    assert.equal(await runClinicalCorrectionOutboxPump(service), undefined);
    assert.equal(calls.length, 0);
  } finally {
    if (previous !== undefined) process.env.CLINICAL_CORRECTION_V1 = previous;
  }
  // 开关开启但访问面未装配：不传 deliver（空回调绝不标成功），泵如实报 deliverConfigured=false + 积压。
  const outcome = await runClinicalCorrectionOutboxPump(service, { enabled: () => true });
  assert.equal(outcome?.deliverConfigured, false);
  assert.equal(outcome?.pending, 2);
  assert.equal(outcome?.delivered, 0);
  assert.equal(calls.length, 1);
  assert.equal(Object.hasOwn(calls[0]!, 'deliver'), false, '未装配访问面不得传入 deliver 回调');
  // 服务面泵未装配（非 PG 存储/替身）：无操作不抛错。
  assert.equal(await runClinicalCorrectionOutboxPump({}, { enabled: () => true }), undefined);
});

test('受控传输：错回执/拒绝走重试且 lastError 可见，到期后正确回执恢复投递；重放只确认一次；五次失败进 DEAD', async () => {
  const { port, rows } = fakePort([messageOf()]);
  const seen: CorrectionOutboxFeedbackInboxMessage[] = [];
  let mode: 'reject' | 'wrong-effect' | 'ok' | 'ok-duplicate' = 'reject';
  const access = {
    async feedbackInboxDeliver(envelope: CorrectionOutboxFeedbackInboxMessage) {
      seen.push(envelope);
      if (mode === 'reject') {
        return {
          accepted: false, eventId: envelope.eventId, idempotencyKey: envelope.idempotencyKey,
          effect: 'NOT_PROVEN', errorCode: 'CORRECTION_DELIVERY_UNWIRED',
        };
      }
      if (mode === 'wrong-effect') {
        return { accepted: true, eventId: envelope.eventId, idempotencyKey: envelope.idempotencyKey, effect: 'IMPROVED' };
      }
      return {
        accepted: true, eventId: envelope.eventId, idempotencyKey: envelope.idempotencyKey, effect: 'NOT_PROVEN',
        ...(mode === 'ok-duplicate' ? { duplicate: true } : {}),
      };
    },
  };
  const deliver = createCorrectionOutboxDelivery(access);
  assert.ok(deliver !== undefined);

  // 1) 上游明确拒绝：不确认，走退避重试；lastError 保留拒绝码可见。
  const first = await drainClinicalCorrectionDecisionOutbox(port, { deliver, now: new Date(NOW) });
  assert.equal(first.delivered, 0);
  assert.equal(first.retried, 1);
  assert.equal(rows[0]!.state, 'PENDING');
  assert.equal(rows[0]!.attempts, 1);
  assert.equal(rows[0]!.lastError, `${CORRECTION_OUTBOX_RECEIPT_INVALID}:CORRECTION_DELIVERY_UNWIRED`);

  // 2) 错回执（把确认当采用：effect=IMPROVED）：同样拒绝重试，不落 DELIVERED。
  mode = 'wrong-effect';
  const second = await drainClinicalCorrectionDecisionOutbox(port, { deliver, now: new Date(Date.parse(NOW) + 600_000) });
  assert.equal(second.delivered, 0);
  assert.equal(second.retried, 1);
  assert.equal(rows[0]!.attempts, 2);
  assert.equal(rows[0]!.lastError, CORRECTION_OUTBOX_RECEIPT_INVALID);

  // 3) 恢复期到期 + 正确回执：确认投递，pending 清零。
  mode = 'ok';
  const third = await drainClinicalCorrectionDecisionOutbox(port, { deliver, now: new Date(Date.parse(NOW) + 1_800_000) });
  assert.equal(third.delivered, 1);
  assert.equal(third.pending, 0);
  assert.equal(rows[0]!.state, 'DELIVERED');
  assert.equal(seen.length, 3);

  // 4) 重放（at-least-once）：PK 返回 duplicate:true 的确认同样核实放行；已 DELIVERED 的行不再被认领。
  const replayAccess = {
    async feedbackInboxDeliver(envelope: CorrectionOutboxFeedbackInboxMessage) {
      return {
        accepted: true, eventId: envelope.eventId, idempotencyKey: envelope.idempotencyKey,
        effect: 'NOT_PROVEN', duplicate: true,
      };
    },
  };
  const replay = createCorrectionOutboxDelivery(replayAccess);
  assert.ok(replay !== undefined);
  await replay(messageOf());
  const afterReplay = await drainClinicalCorrectionDecisionOutbox(port, { deliver: replay, now: new Date(Date.parse(NOW) + 3_600_000) });
  assert.equal(afterReplay.pending, 0);
  assert.equal(afterReplay.delivered, 0);

  // 5) 持续错回执（eventId 回显不符）五次实际失败 → DEAD 留 lastError，不再无限重试。
  const dead = fakePort([messageOf({ messageId: 'correx-de:corr-2', idempotencyKey: 'idem-2' })]);
  const wrongEcho = createCorrectionOutboxDelivery({
    async feedbackInboxDeliver() {
      return { accepted: true, eventId: 'correx-de:other', idempotencyKey: 'idem-2', effect: 'NOT_PROVEN' };
    },
  });
  assert.ok(wrongEcho !== undefined);
  for (let i = 0; i < 5; i += 1) {
    await drainClinicalCorrectionDecisionOutbox(dead.port, { deliver: wrongEcho, now: new Date(Date.parse(NOW) + i * 600_000) });
  }
  assert.equal(dead.rows[0]!.state, 'DEAD');
  assert.equal(dead.rows[0]!.attempts, 5);
  assert.equal(dead.rows[0]!.lastError, CORRECTION_OUTBOX_RECEIPT_INVALID);
  const afterDead = await drainClinicalCorrectionDecisionOutbox(dead.port, {
    deliver: wrongEcho, now: new Date(Date.parse(NOW) + 6_000_000),
  });
  assert.equal(afterDead.delivered, 0);
  assert.equal(afterDead.dead, 1);
});

test('本机受控 HTTP 传输：/knowledge/feedback/inbox 服务凭据往返，错回执与上游错误不确认', async (t) => {
  const requests: Array<{ url: string; auth: string | undefined; body: Record<string, unknown> }> = [];
  let reply: (body: Record<string, unknown>) => { status: number; payload: unknown } = (body) => ({
    status: 200,
    payload: {
      ok: true,
      result: { accepted: true, eventId: body.eventId, idempotencyKey: body.idempotencyKey, effect: 'NOT_PROVEN' },
    },
  });
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      requests.push({ url: req.url ?? '', auth: req.headers.authorization, body });
      const { status, payload } = reply(body);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected TCP address');
  const origin = `http://127.0.0.1:${address.port}`;
  // 测试侧最小客户端：只走回环地址并镜像 HttpKnowledgeAccess 服务凭据通道（POST JSON + Bearer + 解 {ok,result}）。
  const client = {
    async feedbackInboxDeliver(envelope: CorrectionOutboxFeedbackInboxMessage) {
      const response = await fetch(`${origin}/knowledge/feedback/inbox`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer synthetic-service-token' },
        body: JSON.stringify(envelope),
      });
      const payload = (await response.json()) as { ok?: boolean; result?: unknown; error?: string };
      if (!response.ok || !payload.ok) {
        const code = payload.error ?? `KNOWLEDGE_HTTP_STATUS_${response.status}`;
        throw Object.assign(new Error(code), { code });
      }
      return payload.result;
    },
  };
  const deliver = createCorrectionOutboxDelivery(client);
  assert.ok(deliver !== undefined);
  await deliver(messageOf());
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.url, '/knowledge/feedback/inbox');
  assert.equal(requests[0]!.auth, 'Bearer synthetic-service-token');
  assert.deepEqual(requests[0]!.body, {
    eventId: 'correx-de:corr-1',
    idempotencyKey: 'idem-1',
    sourceService: 'platform-control',
    projectId: 'p-1',
    payload: payloadOf(),
  });
  assert.equal(Object.hasOwn(requests[0]!.body, 'orgId'), false);
  assert.equal(Object.hasOwn(requests[0]!.body, 'region'), false);

  // 重放：受信服务确认 duplicate:true → 核实通过（幂等不重放）。
  reply = (body) => ({
    status: 200,
    payload: { ok: true, result: { accepted: true, eventId: body.eventId, idempotencyKey: body.idempotencyKey, effect: 'NOT_PROVEN', duplicate: true } },
  });
  await deliver(messageOf());

  // 错回执（effect 非 NOT_PROVEN）：拒绝，不确认。
  reply = (body) => ({
    status: 200,
    payload: { ok: true, result: { accepted: true, eventId: body.eventId, idempotencyKey: body.idempotencyKey, effect: 'IMPROVED' } },
  });
  await assert.rejects(async () => { await deliver(messageOf()); }, { message: CORRECTION_OUTBOX_RECEIPT_INVALID });

  // 上游拒绝/不可达（HTTP 503 → 业务错误码透出）：拒绝并留待重试，不静默成功。
  reply = () => ({ status: 503, payload: { ok: false, error: 'CORRECTION_DELIVERY_UNWIRED' } });
  await assert.rejects(async () => { await deliver(messageOf()); }, { message: /CORRECTION_DELIVERY_UNWIRED/ });
  assert.equal(requests.length, 4);
});

test('调度拍：真实开关开启且访问面可投递时同拍投递；未装配不假成功；泵异常记账不阻断后续拍且下拍恢复', async () => {
  const previous = process.env.CLINICAL_CORRECTION_V1;
  process.env.CLINICAL_CORRECTION_V1 = '1';
  try {
    const calls: string[] = [];
    const delivered: string[] = [];
    const { port } = fakePort([messageOf()]);
    const access = {
      async feedbackInboxDeliver(envelope: CorrectionOutboxFeedbackInboxMessage) {
        delivered.push(envelope.eventId);
        return { accepted: true, eventId: envelope.eventId, idempotencyKey: envelope.idempotencyKey, effect: 'NOT_PROVEN' };
      },
    };
    const service = schedulerService({
      calls,
      access,
      pump: async (options) => {
        if (options.deliver === undefined) {
          return { pending: 1, delivered: 0, retried: 0, dead: 0, deliverConfigured: false };
        }
        return drainClinicalCorrectionDecisionOutbox(port, { deliver: options.deliver, now: new Date(NOW) });
      },
    });
    const runner = new RunScheduler(service, 1000, schedulerPrincipal);
    await runner.tick();
    assert.deepEqual(delivered, ['correx-de:corr-1']);
    assert.equal(calls.includes('clinicalCorrectionDecisionOutboxDrainV1'), true);
    assert.equal(calls.indexOf('drainKnowledgeValidation') < calls.indexOf('clinicalCorrectionDecisionOutboxDrainV1'), true);
    // 下一拍：行已 DELIVERED，不再重复认领/投递。
    await runner.tick();
    assert.deepEqual(delivered, ['correx-de:corr-1']);

    // 开关开启但访问面未装配（同进程访问面/旧构建）：不传 deliver，如实报 deliverConfigured=false，不假成功。
    const noAccessCalls: string[] = [];
    let sawDeliver = true;
    const noAccess = schedulerService({
      calls: noAccessCalls,
      access: { learningCaseOpen: async () => ({}) },
      pump: async (options) => {
        sawDeliver = options.deliver !== undefined;
        return { pending: 3, delivered: 0, retried: 0, dead: 0, deliverConfigured: options.deliver !== undefined };
      },
    });
    await new RunScheduler(noAccess, 1000, schedulerPrincipal).tick();
    assert.equal(sawDeliver, false);
    assert.equal(noAccessCalls.includes('clinicalCorrectionDecisionOutboxDrainV1'), true);

    // 泵异常：调度拍捕获记账不抛出，后续拍仍执行；下一拍恢复并完成投递。
    const recoverCalls: string[] = [];
    const { port: recoverPort } = fakePort([messageOf()]);
    let recoverDelivered = 0;
    let throwOnce = true;
    const recovering = new RunScheduler(schedulerService({
      calls: recoverCalls,
      access: {
        async feedbackInboxDeliver(envelope: CorrectionOutboxFeedbackInboxMessage) {
          recoverDelivered += 1;
          return { accepted: true, eventId: envelope.eventId, idempotencyKey: envelope.idempotencyKey, effect: 'NOT_PROVEN' };
        },
      },
      pump: async (options) => {
        if (throwOnce) {
          throwOnce = false;
          throw new Error('PUMP_BOOM');
        }
        return drainClinicalCorrectionDecisionOutbox(recoverPort, { deliver: options.deliver!, now: new Date(NOW) });
      },
    }), 1000, schedulerPrincipal);
    await recovering.tick();
    assert.equal(recoverDelivered, 0);
    assert.equal(recoverCalls.includes('publishRecallRequests'), true, '纠错泵异常不阻断后续拍');
    await recovering.tick();
    assert.equal(recoverDelivered, 1);
  } finally {
    if (previous === undefined) delete process.env.CLINICAL_CORRECTION_V1;
    else process.env.CLINICAL_CORRECTION_V1 = previous;
  }
});

test('L6 同进程委派：仅当已配置受信 HTTP 面可投递时按接口委派，无配置保留 pending、不造身份', async () => {
  // 1) 已配置受信 HTTP 访问面（HttpKnowledgeAccess 同形）被同进程面遮蔽：按接口委派投递。
  const seen: Array<{ receiver: string; envelope: CorrectionOutboxFeedbackInboxMessage }> = [];
  const configuredHttp = {
    tag: 'configured-http',
    async feedbackInboxDeliver(envelope: CorrectionOutboxFeedbackInboxMessage) {
      seen.push({ receiver: (this as { tag: string }).tag, envelope });
      return { accepted: true, eventId: envelope.eventId, idempotencyKey: envelope.idempotencyKey, effect: 'NOT_PROVEN' };
    },
  };
  const inProcess: { tag: string; feedbackInboxDeliver?: unknown } = { tag: 'in-process' };
  const delegated = delegateConfiguredFeedbackInboxDelivery(inProcess, configuredHttp);
  assert.equal(delegated, inProcess);
  assert.equal(typeof inProcess.feedbackInboxDeliver, 'function');
  const deliver = createCorrectionOutboxDelivery(inProcess);
  assert.ok(deliver !== undefined);
  await deliver(messageOf());
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.receiver, 'configured-http', '委派保留已配置 HTTP 客户端接收者（复用其凭据通道）');
  assert.deepEqual(seen[0]!.envelope, correctionOutboxEnvelope(messageOf()));
  assert.equal(Object.hasOwn(seen[0]!.envelope, 'orgId'), false);
  assert.equal(Object.hasOwn(seen[0]!.envelope, 'region'), false);

  // 2) 调度泵走委派投递：真实开关开 + 同进程面（含委派）成功投递，pending 清零。
  const { port, rows } = fakePort([messageOf()]);
  const pumpService = {
    getKnowledgeAccess: () => inProcess,
    clinicalCorrectionDecisionOutboxDrainV1: async (options: { deliver?: CorrectionDecisionOutboxDelivery; limit?: number } = {}) =>
      drainClinicalCorrectionDecisionOutbox(port, { deliver: options.deliver, now: new Date(NOW) }),
  };
  const pumped = await runClinicalCorrectionOutboxPump(pumpService, { enabled: () => true });
  assert.equal(pumped?.delivered, 1);
  assert.equal(rows[0]!.state, 'DELIVERED');

  // 3) 未配置 HTTP 面 / 配置面无投递方法：不附加任何方法，泵不传 deliver，pending 如实保留（不假成功）。
  const bare: { tag: string; feedbackInboxDeliver?: unknown } = { tag: 'in-process' };
  assert.equal(delegateConfiguredFeedbackInboxDelivery(bare, undefined), bare);
  assert.equal(delegateConfiguredFeedbackInboxDelivery(bare, { learningCaseOpen: async () => ({}) }), bare);
  assert.equal(Object.hasOwn(bare, 'feedbackInboxDeliver'), false);
  assert.equal(createCorrectionOutboxDelivery(bare), undefined);
  let sawDeliver = true;
  const pendingOutcome = await runClinicalCorrectionOutboxPump({
    getKnowledgeAccess: () => bare,
    clinicalCorrectionDecisionOutboxDrainV1: async (options: { deliver?: CorrectionDecisionOutboxDelivery; limit?: number } = {}) => {
      sawDeliver = options.deliver !== undefined;
      return { pending: 2, delivered: 0, retried: 0, dead: 0, deliverConfigured: options.deliver !== undefined };
    },
  }, { enabled: () => true });
  assert.equal(sawDeliver, false);
  assert.equal(pendingOutcome?.deliverConfigured, false);
  assert.equal(pendingOutcome?.pending, 2);

  // 4) 主面自带投递不覆盖；配置面与主面同一对象不自委派；委派异常原样传播（由泵重试/死信处置）。
  let ownCalls = 0;
  const own = {
    tag: 'in-process',
    async feedbackInboxDeliver(envelope: CorrectionOutboxFeedbackInboxMessage) {
      ownCalls += 1;
      return { accepted: true, eventId: envelope.eventId, idempotencyKey: envelope.idempotencyKey, effect: 'NOT_PROVEN' };
    },
  };
  delegateConfiguredFeedbackInboxDelivery(own, configuredHttp);
  const ownDeliver = createCorrectionOutboxDelivery(own);
  assert.ok(ownDeliver !== undefined);
  await ownDeliver(messageOf());
  assert.equal(ownCalls, 1, '主面已有投递不被配置面覆盖');
  const same: { tag: string; feedbackInboxDeliver?: unknown } = { tag: 'same' };
  assert.equal(delegateConfiguredFeedbackInboxDelivery(same, same), same);
  assert.equal(Object.hasOwn(same, 'feedbackInboxDeliver'), false);
  const broken = delegateConfiguredFeedbackInboxDelivery({ tag: 'in-process' }, {
    async feedbackInboxDeliver() {
      throw new Error('PK_UNREACHABLE');
    },
  });
  const brokenDeliver = createCorrectionOutboxDelivery(broken);
  assert.ok(brokenDeliver !== undefined);
  await assert.rejects(async () => { await brokenDeliver(messageOf()); }, { message: 'PK_UNREACHABLE' });
});

test('调度拍：CLINICAL_CORRECTION_V1 关闭时不调用纠错 outbox 泵，不投递', async () => {
  const previous = process.env.CLINICAL_CORRECTION_V1;
  delete process.env.CLINICAL_CORRECTION_V1;
  try {
    const calls: string[] = [];
    let pumpCalls = 0;
    const service = schedulerService({
      calls,
      access: { feedbackInboxDeliver: async () => { throw new Error('should not be called'); } },
      pump: async () => {
        pumpCalls += 1;
        return { pending: 1, delivered: 0, retried: 0, dead: 0, deliverConfigured: true };
      },
    });
    await new RunScheduler(service, 1000, schedulerPrincipal).tick();
    assert.equal(pumpCalls, 0);
    assert.equal(calls.includes('clinicalCorrectionDecisionOutboxDrainV1'), false);
  } finally {
    if (previous !== undefined) process.env.CLINICAL_CORRECTION_V1 = previous;
  }
});
