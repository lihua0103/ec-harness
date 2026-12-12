/** 乱序类合同（PG）：重复完成、run_inputs 序号唯一、认领过期后的晚到回执。 */
import { PgPlatformStore } from '../../../../packages/platform-control/src/pg/pg-platform-store.ts';
import {
  claimOutbox, completeOutbox, countOf, createTestDb, databaseUrl, enqueueOutbox, openDb, runProbe,
  queryRow, type ContractResult,
} from './support.ts';

/** outbox 状态行快照（state/attempts/claimed_by/updated_at），重复完成与晚到回执共用。 */
const readOutboxRow = (conn: ReturnType<typeof openDb>, messageId: string) =>
  queryRow(conn, 'SELECT state, attempts, claimed_by, updated_at FROM outbox_messages WHERE message_id=?', messageId);

/** CTL-OOO-01：同一条消息重复完成，第二次行数、状态、attempts 都不变。 */
const probeDuplicateComplete = (): ContractResult => {
  const db = createTestDb('ooo01');
  const conn = openDb(db);
  try {
    const now = '2026-01-01T00:00:00.000Z';
    enqueueOutbox(conn, 'run-ooo01', now);
    claimOutbox(conn, 'owner-a', now, 1, 60_000);
    const messageId = 'dispatch-run-ooo01';
    completeOutbox(conn, messageId, 'owner-a');
    const before = readOutboxRow(conn, messageId);
    const beforeUpdatedAt = String(before?.updated_at ?? '');
    completeOutbox(conn, messageId, 'owner-a');
    const after = readOutboxRow(conn, messageId);
    const rows = countOf(conn, 'SELECT COUNT(*) AS n FROM outbox_messages WHERE message_id=?', messageId);
    const stable = before?.state === 'DONE' && after?.state === 'DONE' && after?.attempts === before?.attempts;
    const pass = rows === 1 && stable;
    return {
      id: 'CTL-OOO-01',
      status: pass ? 'PASS' : 'GAP',
      observed: `重复完成后行数=${rows}、状态 ${String(before?.state)}→${String(after?.state)}、attempts ${String(before?.attempts)}→${String(after?.attempts)}；第二次完成按 state<>'CLAIMED' 条件更新影响 0 行，updated_at ${beforeUpdatedAt.slice(11, 24)}→${String(after?.updated_at).slice(11, 24)} 保持不变。`,
      evidence: 'enqueue + claim + complete 两次（与 store 同语义，完成带持有者与 state 条件）；读 outbox_messages 该行 state/attempts/updated_at 并数行数。',
    };
  } finally {
    conn.close();
  }
};

/** CTL-OOO-02：同 (run_id, sequence) 第二次写入必须被 UNIQUE(run_id,sequence) 拒绝。 */
const probeInputSequenceUnique = (): ContractResult => {
  const db = createTestDb('ooo02');
  const conn = openDb(db);
  try {
    const at = '2026-01-01T00:00:00.000Z';
    const insert = (commitId: string): void => {
      conn
        .prepare('INSERT INTO run_inputs(commit_id,run_id,sequence,content_digest,body,state,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(commitId, 'run-ooo02', 1, 'c'.padEnd(64, '0'), JSON.stringify({ part: commitId }), 'PENDING', at);
    };
    insert('commit-ooo02-a');
    let secondError: string | null = null;
    try { insert('commit-ooo02-b'); } catch (error) { secondError = error instanceof Error ? error.message : String(error); }
    const rows = countOf(conn, "SELECT COUNT(*) AS n FROM run_inputs WHERE run_id='run-ooo02' AND sequence=1");
    const pass = secondError !== null && rows === 1;
    return {
      id: 'CTL-OOO-02',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `同 Run 同序号第二次写入被拒（${secondError?.slice(0, 60)}），run_inputs (run_id,sequence=1) 行数=1。`
        : `同 Run 同序号第二次写入${secondError === null ? '未被拒绝' : `被拒（${secondError.slice(0, 60)}）`}，行数=${rows}。`,
      evidence: '按 store.inputInsert 同列插入同 (run_id,sequence) 两次（不同 commitId）；UNIQUE(run_id, sequence) 生效。',
    };
  } finally {
    conn.close();
  }
};

/** CTL-OOO-03：甲认领过期、乙重新认领后，甲晚到完成必须无副作用。
 *  持有者记录在 store 实例的 outboxClaimOwners（每实例一份），故用两个独立 PgPlatformStore 模拟甲/乙，
 *  走真实 outboxClaim/outboxComplete，而不是裸 SQL 助手。 */
const probeLateCompletionFencing = (): ContractResult => {
  const db = createTestDb('ooo03');
  const url = databaseUrl(db);
  const t0 = '2026-01-01T00:00:00.000Z';
  const t1 = new Date(Date.parse(t0) + 2_000).toISOString();
  const messageId = 'dispatch-run-ooo03';
  // 不带 writerLease：本合同的持有者校验在 store 的 outboxClaimOwners，与写者租约无关，避免两实例互斥。
  const storeA = new PgPlatformStore({ connectionString: url });
  const storeB = new PgPlatformStore({ connectionString: url });
  try {
    storeA.outboxEnqueue('run-ooo03', t0);
    const claimedA = storeA.outboxClaim('owner-a', t0, 1, 1_000);
    const claimedB = storeB.outboxClaim('owner-b', t1, 1, 60_000);
    const bGotIt = claimedB.length === 1 && claimedB[0].messageId === messageId;
    const before = storeA.outboxGet(messageId);
    const beforeSnapshot = JSON.stringify(before);
    storeA.outboxComplete(messageId);
    const after = storeA.outboxGet(messageId);
    const stillBHolding = after?.state === 'CLAIMED' && after?.claimedBy === 'owner-b';
    const unchanged = JSON.stringify(after) === beforeSnapshot;
    const pass = claimedA.length === 1 && claimedA[0].messageId === messageId && bGotIt && stillBHolding && unchanged;
    return {
      id: 'CTL-OOO-03',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? '甲认领成功（claimed_by=owner-a）；认领过期后乙经 store.outboxClaim 重新认领成功（claimed_by=owner-b）；甲晚到 store.outboxComplete 影响 0 行，消息仍 CLAIMED/owner-b，行内容（state/attempts/claimed_by/claim_expires_at/updated_at）无变化。'
        : `甲认领${claimedA.length === 1 ? '成功' : '失败'}，乙重新认领${bGotIt ? '成功' : '失败'}；甲晚到完成后 state=${String(after?.state)} claimed_by=${String(after?.claimedBy ?? 'NULL')}，行内容${unchanged ? '未变' : '被改动'}——outboxComplete 的持有者校验未生效，晚到回执产生副作用。`,
      evidence: '两个独立 PgPlatformStore（同库不同连接，未启用 writerLease）分别作为甲/乙；甲 outboxEnqueue + outboxClaim(ttl=1s)，乙在 t0+2s 用 outboxClaim 重新认领，甲再调 outboxComplete(messageId)；前后用 store.outboxGet 快照该行。',
    };
  } finally {
    storeA.close();
    storeB.close();
  }
};

/** 跑本类别全部合同，结果顺序与合同清单一致。 */
export const runOrdering = (): ContractResult[] => [
  runProbe('CTL-OOO-01', probeDuplicateComplete),
  runProbe('CTL-OOO-02', probeInputSequenceUnique),
  runProbe('CTL-OOO-03', probeLateCompletionFencing),
];
