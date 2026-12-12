/** STG-02 知识库 PG 幂等类合同探针：KNW-IDEM-01..04。
 *  全部走真实 PgKnowledgeStore 的方法（validationTaskInsert / validationOutcomeAppend /
 *  saveSnapshot / releaseInsert+releaseWithdraw），psql 只做只读核对。 */

import type { KnowledgeReleaseEntry, KnowledgeReleaseRecord } from '../../../../packages/platform-knowledge/src/learning.ts';
import type { ValidationOutcomeRow, ValidationTaskRow } from '../../../../packages/platform-knowledge/src/store.ts';
import { errText, iso, openStore, scalar, text, type ProbeResult } from './support.ts';

const DIGEST = 'd'.repeat(64);

function validationTask(taskId: string, idempotencyKey: string): ValidationTaskRow {
  const now = iso();
  return {
    taskId,
    idempotencyKey,
    pluginId: 'demo',
    orgId: 'acme',
    region: 'eu',
    knowledgeId: 'k.task',
    revision: 1,
    candidateDigest: DIGEST,
    validatorId: 'validator:probe',
    state: 'QUEUED',
    attempt: 0,
    executionEpoch: 1,
    nextAttemptAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

/** KNW-IDEM-01：同一幂等键两次 validationTaskInsert → 第二次 false，任务表一行。 */
async function probeTaskIdempotent(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const store = openStore(db);
  try {
    const first = store.validationTaskInsert(validationTask('task.first', 'idem.task-1'));
    const second = store.validationTaskInsert(validationTask('task.second', 'idem.task-1'));
    const tasks = store.validationTasks();
    const pass = first === true && second === false && tasks.length === 1 && tasks[0]?.taskId === 'task.first';
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `同一 idempotency_key 两次 store.validationTaskInsert：第一次=${first}，第二次（不同 taskId）=${second}，knowledge_validation_tasks 行数=${tasks.length}（保留 task.first）`,
      evidence: '真实 PgKnowledgeStore.validationTaskInsert（INSERT ... ON CONFLICT DO NOTHING + idempotency_key UNIQUE）两次写入 + store.validationTasks 读回',
    };
  } finally {
    store.close();
  }
}

/** KNW-IDEM-02：同一结局幂等键两次 validationOutcomeAppend → 第二次 false，结局表一行。 */
async function probeOutcomeIdempotent(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const store = openStore(db);
  try {
    const base: ValidationOutcomeRow = {
      idempotencyKey: 'idem.outcome-1',
      pluginId: 'demo',
      knowledgeId: 'k.outcome',
      revision: 1,
      candidateDigest: DIGEST,
      kind: 'ANALYSED',
      detail: { verdict: 'pass' },
      recordedAt: iso(),
    };
    const first = store.validationOutcomeAppend(base);
    const second = store.validationOutcomeAppend({ ...base, detail: { verdict: 'pass', replayed: true } });
    const outcomes = store.validationOutcomes('k.outcome');
    const kept = text(db, "SELECT detail FROM knowledge_validation_outcomes WHERE idempotency_key='idem.outcome-1'");
    const pass = first === true && second === false && outcomes.length === 1 && kept.includes('verdict') && !kept.includes('replayed');
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `同一 idempotency_key 两次 store.validationOutcomeAppend（第二次 detail 不同也不覆盖）：第一次=${first}，第二次=${second}，knowledge_validation_outcomes 行数=${outcomes.length}，正文仍是第一次=${kept.includes('verdict') && !kept.includes('replayed')}`,
      evidence: '真实 PgKnowledgeStore.validationOutcomeAppend（幂等键唯一，sequence 表单列分配）两次写入 + store.validationOutcomes 与 psql 只读正文核对',
    };
  } finally {
    store.close();
  }
}

/** KNW-IDEM-03：快照同 id 同内容重复保存幂等，同 id 不同内容抛 KNOWLEDGE_SNAPSHOT_IMMUTABLE（store 内守卫）。 */
async function probeSnapshotImmutable(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const store = openStore(db);
  try {
    store.saveSnapshot('snap.probe', { revision: 1, digest: 'a'.repeat(64) });
    let repeatOk = true;
    try {
      store.saveSnapshot('snap.probe', { revision: 1, digest: 'a'.repeat(64) });
    } catch {
      repeatOk = false;
    }
    let conflictCode = '';
    try {
      store.saveSnapshot('snap.probe', { revision: 2, digest: 'b'.repeat(64) });
    } catch (error) {
      conflictCode = errText(error);
    }
    const total = scalar(db, "SELECT count(*) FROM knowledge_snapshots WHERE id='snap.probe'");
    const body = text(db, "SELECT body FROM knowledge_snapshots WHERE id='snap.probe'");
    const pass = repeatOk && conflictCode === 'KNOWLEDGE_SNAPSHOT_IMMUTABLE' && total === 1 && body.includes('"revision":1');
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `同 id 同内容两次 store.saveSnapshot 不报错=${repeatOk}；同 id 异内容被拒=${conflictCode === 'KNOWLEDGE_SNAPSHOT_IMMUTABLE'}，错误码=${conflictCode || '未拒绝'}；行数=${total}，正文仍是第一次=${body.includes('"revision":1')}`,
      evidence: '真实 PgKnowledgeStore.saveSnapshot（store 内先读后写的不可变守卫）三次调用 + psql 只读行数与正文；不需要测试库额外触发器',
    };
  } finally {
    store.close();
  }
}

/** KNW-IDEM-04：同一发布撤回两次结果一致，撤回台账不重复。 */
async function probeWithdrawIdempotent(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const store = openStore(db);
  try {
    const entries: KnowledgeReleaseEntry[] = [{ knowledgeId: 'k.withdraw', revision: 1, contentDigest: 'c'.repeat(64) }];
    const release: KnowledgeReleaseRecord = {
      releaseId: 'rel.withdraw',
      pluginId: 'demo',
      orgId: 'acme',
      region: 'eu',
      audience: 'org:acme',
      entries,
      manifestDigest: 'm'.repeat(64),
      approver: 'user:probe',
      state: 'CURRENT',
      createdAt: iso(),
    };
    store.releaseInsert(release);
    store.releaseWithdraw('rel.withdraw', entries, 'probe drill', 'OTHER');
    const firstLedger = store.releaseWithdrawal('k.withdraw', 1);
    let secondError = '';
    try {
      store.releaseWithdraw('rel.withdraw', entries, 'probe drill', 'OTHER');
    } catch (error) {
      secondError = errText(error);
    }
    const secondLedger = store.releaseWithdrawal('k.withdraw', 1);
    const releaseRow = store.releaseGet('rel.withdraw');
    const ledgerRows = scalar(db, 'SELECT count(*) FROM knowledge_release_withdrawals');
    const ledgerStable = JSON.stringify(firstLedger) === JSON.stringify(secondLedger);
    const pass = secondError === '' && ledgerRows === 1 && ledgerStable && releaseRow?.state === 'WITHDRAWN';
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `第一次撤回成功、第二次撤回${secondError === '' ? '不报错（幂等空操作）' : `报错 ${secondError}`}；knowledge_release_withdrawals 行数=${ledgerRows}（不重复），两次台账查询一致=${ledgerStable}，发布状态=${String(releaseRow?.state)}`,
      evidence: '真实 store.releaseInsert/releaseWithdraw 两次撤回 + store.releaseWithdrawal/releaseGet + psql 只读数台账行数',
    };
  } finally {
    store.close();
  }
}

export const idempotencyProbes: Array<[string, (db: string) => Promise<Omit<ProbeResult, 'id'>>]> = [
  ['KNW-IDEM-01', probeTaskIdempotent],
  ['KNW-IDEM-02', probeOutcomeIdempotent],
  ['KNW-IDEM-03', probeSnapshotImmutable],
  ['KNW-IDEM-04', probeWithdrawIdempotent],
];
