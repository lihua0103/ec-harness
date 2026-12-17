/** W3 租户意图持久化的隔离 PG 合同测试（生产委托路径）：经 requireIsolatedPg 准入后连隔离器
 *  本轮实例的应用库，每例独立提交型 schema（openFixtureDbCommitted 显式选用——断连重开类用例
 *  需要跨连接贯穿），全部断言落库值。被测对象与生产同路：src/pg/store/command-queue.ts 的
 *  commandQueueEnqueue / Due / Claim / Settle / ReclaimExpired，效果写回用 pg/store 的
 *  withCommandEffect（调用方事务经 conn.transaction，不手工 BEGIN/COMMIT）。覆盖：
 *  ① 租户隔离键：意图键按租户拆分并随行落库（org/entity/action/intent 七列），租户只来自入参；
 *  ② 重复异摘要拒绝：同意图同 hash 重发 DUPLICATE、异摘要 CONFLICT（零写入）、原行效果
 *     UNKNOWN 的同摘要重发如实回 UNKNOWN 不入队；
 *  ③ 同实体串行：先前未决阻塞后续出队，认领返回 undefined（不可认领而非靠异常），跨实体可认领，
 *     前一条结算 DONE 后解除；
 *  ④ 已成功未 ACK 的过期认领：回收按已落效果结算为 DONE，不再可认领（due 不再返回、claim undefined）；
 *  ⑤ 断连重开：效果随事务提交跨连接保存，回收同样结算 DONE 且不重投。
 *  本文件绝不 DROP/删库：提交型 schema 由 closeFixtureDb 记入回收候选，随隔离实例自建数据目录统一回收。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { RunCommandMessage, RunCommandRecord } from '../src/command-outbox-store.js';
import {
  commandQueueClaim, commandQueueDue, commandQueueEnqueue, commandQueueReclaimExpired, commandQueueSettle,
} from '../src/pg/store/command-queue.js';
import { withCommandEffect } from '../src/pg/store/command-effect.js';
import { buildCommandIntent } from '../src/run-command/command-intent.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { closeFixtureDb, openFixtureDbCommitted, reopenFixtureDb } from './pg-fixture.js';

/** 基础表结构沿用 pg/control-schema.sql（与 pg-run-command.test.ts 同一口径）；租户意图列由
 *  command-queue 前置的懒建 DDL 按需补齐，本文件不自带 DDL。惰性读取：模块加载不碰盘。 */
let baseSchemaSql: string | undefined;
const baseSchema = (): string =>
  (baseSchemaSql ??= readFileSync(new URL('../pg/control-schema.sql', import.meta.url), 'utf8'));

const NOW = '2026-01-01T00:01:00.000Z';
/** 租约回收判定的远未来时刻（TEXT 字典序比较，与 command-queue 同口径）。 */
const FAR_FUTURE = '2030-01-01T00:00:00.000Z';

/** 围栏判定用实时钟比对 claim_expires_at，认领时刻取当下、租约给足一小时，保证未过期。 */
const claimNow = (): string => new Date().toISOString();

/** 缺省命令记录（租户经 commandQueueEnqueue 的入参给，不落 record 字段），字段按用例覆盖。 */
const commandRecord = (messageId: string, overrides: Partial<RunCommandRecord> = {}): RunCommandRecord => ({
  messageId,
  kind: 'run.cancel',
  runId: 'run-intent',
  idempotencyKey: `idem-${messageId}`,
  payloadVersion: 1,
  payloadDigest: `digest-${messageId}`,
  payload: '{"kind":"run.cancel"}',
  expectedRevision: 3,
  createdAt: NOW,
  ...overrides,
});

const rowOf = (conn: PgConnection, messageId: string): Record<string, unknown> =>
  conn.prepare('SELECT * FROM run_command_outbox WHERE message_id=?').get(messageId) as Record<string, unknown>;

const countOf = (conn: PgConnection, sql: string, ...params: unknown[]): number => {
  const row = conn.prepare(sql).get(...params) as { n: unknown };
  return Number(row.n);
};

/** withCommandEffect 契约要求调用方先开事务（围栏锁、apply 与效果 CAS 同事务）；事务按
 *  PgConnection.transaction 开，不手工 BEGIN/COMMIT。 */
const applyInTransaction = (
  conn: PgConnection, message: RunCommandMessage, tenantId: string, apply: () => string,
): string | 'FENCED' => conn.transaction(() => withCommandEffect(conn, message, tenantId, apply));

test('① 租户隔离键：commandQueueEnqueue 按租户拆意图键并随行落库，租户只来自入参、不从正文推断', (t) => {
  const conn = openFixtureDbCommitted(t, 'w3intent');
  try {
    conn.exec(baseSchema());
    // 正文里出现别家租户字样也不参与判定：键只由入参租户与五元组决定。
    const forA = commandRecord('w3-key-a', { payload: '{"kind":"run.cancel","tenantId":"org-b"}' });
    const forB = commandRecord('w3-key-b');
    const intentA = buildCommandIntent('org-a', forA);
    const intentB = buildCommandIntent('org-b', forB);
    assert.notEqual(intentA.intentKey, intentB.intentKey, '同五元组异租户键必不同');
    assert.notEqual(intentA.intentHash, intentB.intentHash);
    assert.equal(intentA.entityId, intentB.entityId, '实体与动作不受租户拆分影响');

    assert.deepEqual(commandQueueEnqueue(conn, 'org-a', forA), { status: 'ENQUEUED' });
    assert.deepEqual(commandQueueEnqueue(conn, 'org-b', forB), { status: 'ENQUEUED' }, '跨租户同五元组不撞意图键');
    for (const [tenant, record, intent] of [['org-a', forA, intentA], ['org-b', forB, intentB]] as const) {
      const row = rowOf(conn, record.messageId);
      assert.equal(row.org_id, tenant);
      assert.equal(row.entity_type, intent.entityType);
      assert.equal(row.entity_id, intent.entityId);
      assert.equal(row.action, intent.action);
      assert.equal(Number(row.action_version), intent.actionVersion);
      assert.equal(row.intent_key, intent.intentKey, '落库意图键与重算一致');
      assert.equal(row.intent_hash, intent.intentHash, '落库意图摘要与重算一致');
    }
  } finally {
    closeFixtureDb(conn);
  }
});

test('② 重复异摘要拒绝：同意图同 hash DUPLICATE、异 hash CONFLICT 零写入、原行效果 UNKNOWN 重发如实回 UNKNOWN', (t) => {
  const conn = openFixtureDbCommitted(t, 'w3intent');
  try {
    conn.exec(baseSchema());
    const first = commandRecord('w3-dup-1', { idempotencyKey: 'idem-w3-dup' });
    assert.deepEqual(commandQueueEnqueue(conn, 'org-w3', first), { status: 'ENQUEUED' });
    // 同意图同正文的重发：异 message_id/幂等键、同 payloadDigest 按 hash 判 DUPLICATE。
    assert.deepEqual(
      commandQueueEnqueue(conn, 'org-w3', commandRecord('w3-dup-2', { idempotencyKey: 'idem-w3-dup-2', payloadDigest: first.payloadDigest })),
      { status: 'DUPLICATE' },
    );
    // 同意图键异摘要：明确抛 RUN_COMMAND_INTENT_CONFLICT，零写入。
    assert.throws(
      () => commandQueueEnqueue(conn, 'org-w3', commandRecord('w3-dup-3', { payloadDigest: 'digest-other' })),
      (error: unknown) => error instanceof Error && (error as { code?: unknown }).code === 'RUN_COMMAND_INTENT_CONFLICT',
      '异摘要重发抛 RUN_COMMAND_INTENT_CONFLICT',
    );
    assert.equal(
      countOf(conn, 'SELECT COUNT(*) AS n FROM run_command_outbox WHERE entity_id=?', 'run-intent'),
      1, '异摘要 CONFLICT 零入队',
    );
    assert.equal(rowOf(conn, 'w3-dup-1').payload_digest, first.payloadDigest, '原行摘要不被覆盖');

    // 原行 effect_result='UNKNOWN'（apply 落了 UNKNOWN，副作用结果不明）：同键同摘要重发
    // 如实回 UNKNOWN（EFFECT_UNKNOWN，不被折为 DUPLICATE），不入队不覆盖原行；异 runId
    // 绕开 intent 路径，走幂等键查重。
    const effFirst = commandRecord('w3-eff-1', { runId: 'run-eff', idempotencyKey: 'idem-eff', payloadDigest: 'digest-eff' });
    assert.deepEqual(commandQueueEnqueue(conn, 'org-w3', effFirst), { status: 'ENQUEUED' });
    const effClaim = commandQueueClaim(conn, 'w3-eff-1', 'worker-a', claimNow(), 60_000)!;
    assert.equal(applyInTransaction(conn, effClaim, 'org-w3', () => 'UNKNOWN'), 'UNKNOWN', 'apply UNKNOWN 落 effect_result');
    assert.equal(rowOf(conn, 'w3-eff-1').effect_result, 'UNKNOWN');
    assert.deepEqual(
      commandQueueEnqueue(conn, 'org-w3', commandRecord('w3-eff-2', {
        runId: 'run-eff-2', idempotencyKey: 'idem-eff', payloadDigest: 'digest-eff',
      })),
      { status: 'UNKNOWN', reason: 'EFFECT_UNKNOWN' },
    );
    assert.equal(rowOf(conn, 'w3-eff-2'), undefined, 'UNKNOWN 重发不入队');
    assert.equal(rowOf(conn, 'w3-eff-1').payload_digest, 'digest-eff', '原行不被覆盖');
    assert.equal(rowOf(conn, 'w3-eff-1').effect_result, 'UNKNOWN', '原行效果保留');
    assert.equal(countOf(conn, 'SELECT COUNT(*) AS n FROM run_command_outbox WHERE entity_id=?', 'run-eff-2'), 0);
  } finally {
    closeFixtureDb(conn);
  }
});

test('③ 同实体串行：先前未决阻塞后续出队与认领（返回 undefined 非异常），跨实体可认领，结算 DONE 后解除', (t) => {
  const conn = openFixtureDbCommitted(t, 'w3intent');
  try {
    conn.exec(baseSchema());
    assert.deepEqual(commandQueueEnqueue(conn, 'org-w3', commandRecord('w3-block-a', { runId: 'run-e1' })), { status: 'ENQUEUED' });
    assert.deepEqual(commandQueueEnqueue(conn, 'org-w3', commandRecord('w3-block-b', { runId: 'run-e1', kind: 'run.pause' })), { status: 'ENQUEUED' });
    assert.deepEqual(commandQueueEnqueue(conn, 'org-w3', commandRecord('w3-block-c', { runId: 'run-e2' })), { status: 'ENQUEUED' });

    assert.deepEqual(
      commandQueueDue(conn, NOW, 10).map((message) => message.messageId),
      ['w3-block-a', 'w3-block-c'], '同实体先前未决的 b 不出队，跨实体 c 正常出队',
    );
    const claimed = commandQueueClaim(conn, 'w3-block-a', 'worker-a', claimNow(), 60_000)!;
    assert.equal(claimed.claimEpoch, 1);
    assert.equal(commandQueueClaim(conn, 'w3-block-b', 'worker-a', claimNow(), 60_000), undefined, '同实体后续不可认领');
    const blocked = rowOf(conn, 'w3-block-b');
    assert.equal(blocked.state, 'PENDING', '不可认领零写入');
    assert.equal(blocked.claimed_by, null);
    assert.equal(Number(blocked.claim_epoch), 0);
    assert.equal(Number(blocked.attempts), 0);
    assert.equal(commandQueueClaim(conn, 'w3-block-c', 'worker-a', claimNow(), 60_000)!.claimEpoch, 1, '跨实体可认领');
    assert.deepEqual(commandQueueDue(conn, NOW, 10), [], '认领后无可派');

    assert.equal(commandQueueSettle(conn, 'w3-block-a', claimed.claimEpoch, 'APPLIED'), true, 'APPLIED 结算 DONE');
    assert.deepEqual(
      commandQueueDue(conn, NOW, 10).map((message) => message.messageId),
      ['w3-block-b'], '前一条 DONE 后同实体解除阻塞',
    );
    assert.equal(commandQueueClaim(conn, 'w3-block-b', 'worker-a', claimNow(), 60_000)!.claimEpoch, 1);
  } finally {
    closeFixtureDb(conn);
  }
});

test('④ 已成功未 ACK 的过期认领：withCommandEffect 落效果未结算，回收按结果结算 DONE 且不再可认领', (t) => {
  const conn = openFixtureDbCommitted(t, 'w3intent');
  try {
    conn.exec(baseSchema());
    assert.deepEqual(commandQueueEnqueue(conn, 'org-w3', commandRecord('w3-done-1')), { status: 'ENQUEUED' });
    const claimed = commandQueueClaim(conn, 'w3-done-1', 'worker-a', claimNow(), 3_600_000)!;
    assert.equal(claimed.claimEpoch, 1);

    let applyRuns = 0;
    const apply = (): string => {
      applyRuns += 1;
      return 'APPLIED';
    };
    assert.equal(applyInTransaction(conn, claimed, 'org-w3', apply), 'APPLIED');
    assert.equal(applyRuns, 1);
    const applied = rowOf(conn, 'w3-done-1');
    assert.equal(applied.state, 'CLAIMED', '效果已落但未结算：仍处认领态');
    assert.equal(applied.effect_result, 'APPLIED');
    assert.equal(Number(applied.effect_epoch), 1);

    assert.deepEqual(
      commandQueueReclaimExpired(conn, FAR_FUTURE),
      { settledDone: 1, settledDead: 0, reclaimed: 0 }, '已落效果的过期认领按结果结算，不回 PENDING',
    );
    const settled = rowOf(conn, 'w3-done-1');
    assert.equal(settled.state, 'DONE');
    assert.equal(settled.claimed_by, null);
    assert.equal(settled.claim_expires_at, null);
    assert.equal(settled.effect_result, 'APPLIED', '效果保留');
    assert.equal(Number(settled.effect_epoch), 1);

    assert.deepEqual(commandQueueDue(conn, NOW, 10), [], 'DONE 不再出队');
    assert.equal(commandQueueClaim(conn, 'w3-done-1', 'worker-a', claimNow(), 60_000), undefined, '不再可认领');
    assert.equal(applyRuns, 1, '不重放');
  } finally {
    closeFixtureDb(conn);
  }
});

test('⑤ 断连重开：效果随事务提交跨连接保存，重开后回收同样结算 DONE 且不重投', (t) => {
  const conn = openFixtureDbCommitted(t, 'w3replay');
  let active = conn;
  try {
    conn.exec(baseSchema());
    assert.deepEqual(commandQueueEnqueue(conn, 'org-w3', commandRecord('w3-replay-1')), { status: 'ENQUEUED' });
    const claimed = commandQueueClaim(conn, 'w3-replay-1', 'worker-a', claimNow(), 3_600_000)!;

    let applyRuns = 0;
    const apply = (): string => {
      applyRuns += 1;
      return 'APPLIED';
    };
    assert.equal(applyInTransaction(conn, claimed, 'org-w3', apply), 'APPLIED');
    const committed = rowOf(conn, 'w3-replay-1');
    assert.equal(committed.effect_result, 'APPLIED');
    assert.equal(committed.state, 'CLAIMED', '未 ACK：仍处认领态');

    active = reopenFixtureDb(conn);
    const afterReopen = rowOf(active, 'w3-replay-1');
    assert.equal(afterReopen.effect_result, 'APPLIED', '断连重开后效果仍在');
    assert.equal(Number(afterReopen.effect_epoch), 1);
    assert.equal(afterReopen.state, 'CLAIMED');

    assert.deepEqual(
      commandQueueReclaimExpired(active, FAR_FUTURE),
      { settledDone: 1, settledDead: 0, reclaimed: 0 }, '重开后过期回收同样按效果结算',
    );
    const settled = rowOf(active, 'w3-replay-1');
    assert.equal(settled.state, 'DONE');
    assert.equal(settled.effect_result, 'APPLIED', '效果列保持落库值');
    assert.deepEqual(commandQueueDue(active, NOW, 10), []);
    assert.equal(commandQueueClaim(active, 'w3-replay-1', 'worker-a', claimNow(), 60_000), undefined);
    assert.equal(applyRuns, 1);
  } finally {
    closeFixtureDb(active);
  }
});
