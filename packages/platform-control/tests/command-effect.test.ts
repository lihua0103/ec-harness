/** command-effect 的纯测：不碰存储、不起 PG，连接用最小 mock（prepare.get 供锁行、prepare.run
 *  记账并回报 CAS changes）。覆盖过期租约、worker/epoch/正文/意图篡改、跨租户、成功写回、
 *  重投返原结果、UNKNOWN 不按成功重放、apply 抛错与 CAS 不命中回滚、事务外拒入。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { PgConnection } from '../src/pg/pg-connection.js';
import type { RunCommandMessage } from '../src/command-outbox-store.js';
import { buildCommandIntent } from '../src/run-command/command-intent.js';
import { PlatformError } from '../src/registry.js';
import { withCommandEffect } from '../src/pg/store/command-effect.js';

/** PlatformError 按错误码断言（message 不含 code，与其余测试同口径）。 */
const codeOf = (code: string) =>
  (error: unknown) => error instanceof PlatformError && error.code === code;

/** 认领时刻的基准消息：CLAIMED、epoch=3、worker-1、租约到 2999 年（永不过期）。 */
const messageOf = (overrides: Partial<RunCommandMessage> = {}): RunCommandMessage => ({
  messageId: 'msg-1',
  kind: 'run.bind-knowledge',
  runId: 'run-1',
  idempotencyKey: 'idem-1',
  payloadVersion: 1,
  payloadDigest: 'aa',
  payload: '{}',
  state: 'CLAIMED',
  attempts: 1,
  nextAttemptAt: '2999-01-01T00:00:00.000Z',
  claimedBy: 'worker-1',
  claimExpiresAt: '2999-01-01T00:00:00.000Z',
  claimEpoch: 3,
  lastError: null,
  expectedRevision: 7,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

/** 与消息和租户一致的合法锁行：intent_key/intent_hash 用 buildCommandIntent 真算。 */
const INTENT = buildCommandIntent('tenant-a', messageOf());

const rowOf = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  message_id: 'msg-1',
  kind: 'run.bind-knowledge',
  run_id: 'run-1',
  idempotency_key: 'idem-1',
  payload_version: 1,
  payload_digest: 'aa',
  payload: '{}',
  state: 'CLAIMED',
  attempts: 1,
  next_attempt_at: '2999-01-01T00:00:00.000Z',
  claimed_by: 'worker-1',
  claim_expires_at: '2999-01-01T00:00:00.000Z',
  claim_epoch: 3,
  last_error: null,
  expected_revision: 7,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  org_id: 'tenant-a',
  entity_type: 'run',
  entity_id: 'run-1',
  action: 'run.bind-knowledge',
  action_version: 1,
  intent_key: INTENT.intentKey,
  intent_hash: INTENT.intentHash,
  effect_result: null,
  effect_epoch: null,
  ...overrides,
});

/** mock 连接：isTransaction 可拨；get 供锁行并记账 SQL，run 记录 SQL 与参数并按 casChanges 回报命中数。 */
interface MockConn {
  row: Record<string, unknown> | undefined;
  gets: string[];
  runs: Array<{ sql: string; params: unknown[] }>;
  casChanges: number;
  isTransaction: boolean;
}

const mockConn = (overrides: Partial<MockConn> = {}): { conn: PgConnection; state: MockConn } => {
  const state: MockConn = { row: rowOf(), gets: [], runs: [], casChanges: 1, isTransaction: true, ...overrides };
  const conn = {
    isTransaction: state.isTransaction,
    prepare: (sql: string) => ({
      get: ((..._args: unknown[]) => {
        state.gets.push(sql);
        return state.row;
      }) as (...args: unknown[]) => unknown,
      run: (...params: unknown[]) => {
        state.runs.push({ sql, params });
        return { changes: state.casChanges };
      },
      all: () => [] as unknown[],
    }),
  } as unknown as PgConnection;
  return { conn, state };
};

test('成功：锁行复核通过后同步 apply 并以 CAS 记录 effect_result 与 effect_epoch=claim_epoch', () => {
  const { conn, state } = mockConn();
  const applied: string[] = [];
  const outcome = withCommandEffect(conn, messageOf(), 'tenant-a', () => {
    applied.push('called');
    return 'ok-1';
  });
  assert.equal(outcome, 'ok-1');
  assert.deepEqual(applied, ['called']);
  assert.equal(state.gets.length, 1);
  assert.match(state.gets[0], /SELECT \* FROM run_command_outbox WHERE message_id=\? FOR UPDATE/);
  assert.equal(state.runs.length, 1);
  const { sql, params } = state.runs[0];
  assert.match(sql, /SET effect_result=\?, effect_epoch=\?/);
  assert.match(sql, /AND state='CLAIMED' AND claim_epoch=\? AND effect_epoch IS NULL/);
  assert.deepEqual(params.slice(0, 2), ['ok-1', 3]);
  assert.deepEqual(params.slice(3), ['msg-1', 3]);
});

test('过期：租约时刻已过返回 FENCED，零写入且 apply 不执行', () => {
  const { conn, state } = mockConn({ row: rowOf({ claim_expires_at: '2000-01-01T00:00:00.000Z' }) });
  assert.equal(withCommandEffect(conn, messageOf(), 'tenant-a', () => 'never'), 'FENCED');
  assert.equal(state.runs.length, 0);
});

test('篡改：epoch/worker/租约缺失/state/预期修订/摘要任一不符都返回 FENCED 且零写入', () => {
  const cases: Array<Record<string, unknown>> = [
    { claim_epoch: 4 },
    { claimed_by: 'worker-2' },
    { claimed_by: null },
    { claim_expires_at: null },
    { state: 'DONE' },
    { expected_revision: 8 },
    { expected_revision: null },
    { payload_digest: 'bb' },
    { intent_key: '0'.repeat(64) },
    { intent_hash: '1'.repeat(64) },
    { entity_id: 'run-2' },
    { action_version: 2 },
    { entity_type: 'work' },
    { action: 'run.stop' },
  ];
  for (const overrides of cases) {
    const { conn, state } = mockConn({ row: rowOf(overrides) });
    assert.equal(withCommandEffect(conn, messageOf(), 'tenant-a', () => 'never'), 'FENCED', JSON.stringify(overrides));
    assert.equal(state.runs.length, 0, JSON.stringify(overrides));
  }
});

test('跨租户：org_id 与入参租户不符返回 FENCED，零写入且 apply 不执行', () => {
  const { conn, state } = mockConn({ row: rowOf({ org_id: 'tenant-b' }) });
  assert.equal(withCommandEffect(conn, messageOf(), 'tenant-a', () => 'never'), 'FENCED');
  assert.equal(state.runs.length, 0);
});

test('重投：同代次已记录非 UNKNOWN 效果时原样返回原结果，不重复 apply、零写入', () => {
  const { conn, state } = mockConn({ row: rowOf({ effect_result: 'done-x', effect_epoch: 3 }) });
  const outcome = withCommandEffect(conn, messageOf(), 'tenant-a', () => 'never');
  assert.equal(outcome, 'done-x');
  assert.equal(state.runs.length, 0);
});

test('UNKNOWN 不能按成功重放：已记录 UNKNOWN 返回 FENCED，零写入且 apply 不执行', () => {
  const { conn, state } = mockConn({ row: rowOf({ effect_result: 'UNKNOWN', effect_epoch: 3 }) });
  assert.equal(withCommandEffect(conn, messageOf(), 'tenant-a', () => 'never'), 'FENCED');
  assert.equal(state.runs.length, 0);
});

test('回滚：apply 抛错原样外抛且不做效果 CAS；CAS 不命中抛 RUN_COMMAND_EFFECT_CAS_MISS', () => {
  const applyError = new Error('APPLY_FAILED');
  const failing = mockConn();
  assert.throws(
    () => withCommandEffect(failing.conn, messageOf(), 'tenant-a', () => {
      throw applyError;
    }),
    (error: unknown) => error === applyError,
  );
  assert.equal(failing.state.runs.length, 0);

  const missing = mockConn({ casChanges: 0 });
  assert.throws(
    () => withCommandEffect(missing.conn, messageOf(), 'tenant-a', () => 'ok'),
    codeOf('RUN_COMMAND_EFFECT_CAS_MISS'),
  );
  assert.equal(missing.state.runs.length, 1);
});

test('事务外拒入与缺行：不在事务里抛 RUN_COMMAND_EFFECT_OUTSIDE_TRANSACTION；行缺失返回 FENCED', () => {
  const outside = mockConn({ isTransaction: false });
  assert.throws(
    () => withCommandEffect(outside.conn, messageOf(), 'tenant-a', () => 'never'),
    codeOf('RUN_COMMAND_EFFECT_OUTSIDE_TRANSACTION'),
  );
  assert.equal(outside.state.runs.length, 0);

  const missing = mockConn({ row: undefined });
  assert.equal(withCommandEffect(missing.conn, messageOf(), 'tenant-a', () => 'never'), 'FENCED');
  assert.equal(missing.state.runs.length, 0);
});
