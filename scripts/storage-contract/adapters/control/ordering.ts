/** 乱序类合同（STG-02）：重复完成、run_inputs 序号唯一、认领过期后的晚到回执。 */
import {
  captureError, countOf, openControlStore, openReadOnly, readOutboxRow, rmSafe, runProbe,
  SHA, tempRoot, type ContractResult,
} from './support.ts';
import type { InputCommit } from '../../../../packages/platform-control/src/store.ts';

/** CTL-OOO-01：同一条消息重复完成，第二次行数、状态、attempts 都不变。 */
const probeDuplicateComplete = (): ContractResult => {
  const root = tempRoot('ooo01');
  const store = openControlStore(root);
  let ro: ReturnType<typeof openReadOnly> | undefined;
  try {
    const now = new Date().toISOString();
    store.outboxEnqueue('run-ooo01', now);
    store.outboxClaim('owner-a', now, 1, 60_000);
    const messageId = 'dispatch-run-ooo01';
    store.outboxComplete(messageId, 'owner-a');
    ro = openReadOnly(root);
    const before = readOutboxRow(ro, messageId);
    const beforeUpdatedAt = String(before?.updated_at ?? '');
    store.outboxComplete(messageId, 'owner-a');
    const after = readOutboxRow(ro, messageId);
    const rows = countOf(ro, 'SELECT COUNT(*) AS n FROM outbox_messages WHERE message_id=?', messageId);
    const stable = before?.state === 'DONE' && after?.state === 'DONE' && after?.attempts === before?.attempts;
    const pass = rows === 1 && stable;
    return {
      id: 'CTL-OOO-01',
      status: pass ? 'PASS' : 'GAP',
      observed: `重复完成后行数=${rows}、状态 ${String(before?.state)}→${String(after?.state)}、attempts ${String(before?.attempts)}→${String(after?.attempts)}；updated_at 被第二次完成重写（${beforeUpdatedAt.slice(11, 24)}→${String(after?.updated_at).slice(11, 24)}），完成无持有者校验。`,
      evidence: 'outboxEnqueue + outboxClaim + outboxComplete 两次；只读连接读 outbox_messages 该行 state/attempts/updated_at 并数行数。',
    };
  } finally {
    ro?.close();
    store.close();
    rmSafe(root);
  }
};

/** CTL-OOO-02：同 (run_id, sequence) 第二次 inputInsert 必须被 UNIQUE(run_id,sequence) 拒绝。 */
const probeInputSequenceUnique = (): ContractResult => {
  const root = tempRoot('ooo02');
  const store = openControlStore(root);
  let ro: ReturnType<typeof openReadOnly> | undefined;
  try {
    const now = new Date().toISOString();
    const commit = (commitId: string): InputCommit => ({
      commitId,
      runId: 'run-ooo02',
      sequence: 1,
      contentDigest: SHA('c'),
      body: { part: commitId },
      state: 'PENDING',
      createdAt: now,
    });
    store.inputInsert(commit('commit-ooo02-a'));
    const secondError = captureError(() => store.inputInsert(commit('commit-ooo02-b')));
    ro = openReadOnly(root);
    const rows = countOf(ro, "SELECT COUNT(*) AS n FROM run_inputs WHERE run_id='run-ooo02' AND sequence=1");
    const pass = secondError !== null && rows === 1;
    return {
      id: 'CTL-OOO-02',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `同 Run 同序号第二次写入被拒（${secondError?.slice(0, 60)}），run_inputs (run_id,sequence=1) 行数=1。`
        : `同 Run 同序号第二次写入${secondError === null ? '未被拒绝' : `被拒（${secondError.slice(0, 60)}）`}，行数=${rows}。`,
      evidence: 'inputInsert 同 (run_id,sequence) 两次（不同 commitId）；只读连接数 run_inputs 中该 run_id 且 sequence=1 的行数。',
    };
  } finally {
    ro?.close();
    store.close();
    rmSafe(root);
  }
};

/** CTL-OOO-03：甲租约过期、乙重新认领后，甲晚到完成必须无副作用（现状按实测）。 */
const probeLateCompletionFencing = (): ContractResult => {
  const root = tempRoot('ooo03');
  const store = openControlStore(root);
  let ro: ReturnType<typeof openReadOnly> | undefined;
  try {
    const t0 = new Date().toISOString();
    store.outboxEnqueue('run-ooo03', t0);
    const claimedA = store.outboxClaim('owner-a', t0, 1, 1_000); // 甲短租约 1s
    // 乙在甲租约过期后认领：回收走 outboxClaim 内置的过期回收逻辑，只用租约参数推进时钟、不改表。
    const t1 = new Date(Date.parse(t0) + 2_000).toISOString();
    const claimedB = store.outboxClaim('owner-b', t1, 1, 60_000);
    const bGotIt = claimedB.length === 1 && claimedB[0].claimedBy === 'owner-b';
    const messageId = 'dispatch-run-ooo03';
    store.outboxComplete(messageId); // 甲晚到完成
    ro = openReadOnly(root);
    const row = readOutboxRow(ro, messageId);
    const stillBHolding = row?.state === 'CLAIMED' && row?.claimed_by === 'owner-b';
    const pass = bGotIt && stillBHolding;
    return {
      id: 'CTL-OOO-03',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? '甲租约过期后乙重新认领成功（claimed_by=owner-b）；甲晚到 outboxComplete 后消息仍为 CLAIMED/owner-b，无副作用。'
        : `甲认领${claimedA.length > 0 ? '成功' : '失败'}，乙重新认领${bGotIt ? '成功' : '失败'}；甲晚到完成后消息 state=${String(row?.state)} claimed_by=${String(row?.claimed_by ?? 'NULL')}——晚到回执产生了副作用（完成只按 message_id，无持有者校验）。`,
      evidence: 'outboxEnqueue + outboxClaim（甲 ttl=1s，乙在 t0+2s 认领）+ 甲 outboxComplete；只读连接读 outbox_messages 该行 state/claimed_by。',
    };
  } finally {
    ro?.close();
    store.close();
    rmSafe(root);
  }
};

/** 跑本类别全部合同，结果顺序与合同清单一致。 */
export const runOrdering = (): ContractResult[] => [
  runProbe('CTL-OOO-01', probeDuplicateComplete),
  runProbe('CTL-OOO-02', probeInputSequenceUnique),
  runProbe('CTL-OOO-03', probeLateCompletionFencing),
];
