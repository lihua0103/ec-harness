/** STG-02 幂等类合同探针：KNW-IDEM-01 验证任务、KNW-IDEM-02 验证结局、KNW-IDEM-03 快照不可变、KNW-IDEM-04 撤回幂等。 */

import { join } from 'node:path';
import { KnowledgeStore, type ValidationOutcomeRow, type ValidationTaskRow } from '../../../../packages/platform-knowledge/src/store.ts';
import type { KnowledgeReleaseEntry, KnowledgeReleaseRecord } from '../../../../packages/platform-knowledge/src/learning.ts';
import { errText, isObject, iso, numeric, readOnlyDb, runProbe, type ProbeResult } from './support.ts';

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
    candidateDigest: 'd'.repeat(64),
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
async function probeTaskIdempotent(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  try {
    const first = store.validationTaskInsert(validationTask('task.first', 'idem.task-1'));
    const second = store.validationTaskInsert(validationTask('task.second', 'idem.task-1'));
    const tasks = store.validationTasks();
    const pass = first === true && second === false && tasks.length === 1 && tasks[0]?.taskId === 'task.first';
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `同一 idempotency_key 两次 validationTaskInsert：第一次=${first}，第二次（不同 taskId）=${second}，knowledge_validation_tasks 行数=${tasks.length}（保留 task.first）`,
      evidence: 'store.validationTaskInsert（INSERT OR IGNORE + idempotency_key UNIQUE）两次写入 + store.validationTasks 读回',
    };
  } finally {
    store.close();
  }
}

/** KNW-IDEM-02：同一结局幂等键两次 validationOutcomeAppend → 第二次 false，结局表一行。 */
async function probeOutcomeIdempotent(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  try {
    const base: ValidationOutcomeRow = {
      idempotencyKey: 'idem.outcome-1',
      pluginId: 'demo',
      knowledgeId: 'k.outcome',
      revision: 1,
      candidateDigest: 'd'.repeat(64),
      kind: 'ANALYSED',
      detail: { verdict: 'pass' },
      recordedAt: iso(),
    };
    const first = store.validationOutcomeAppend(base);
    const second = store.validationOutcomeAppend({ ...base, detail: { verdict: 'pass', replayed: true } });
    const outcomes = store.validationOutcomes('k.outcome');
    const pass = first === true && second === false && outcomes.length === 1;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `同一 idempotency_key 两次 validationOutcomeAppend（第二次 detail 不同也不覆盖）：第一次=${first}，第二次=${second}，knowledge_validation_outcomes 行数=${outcomes.length}`,
      evidence: 'store.validationOutcomeAppend（INSERT OR IGNORE 幂等键唯一）两次写入 + store.validationOutcomes 读回',
    };
  } finally {
    store.close();
  }
}

/** KNW-IDEM-03：快照同 id 同内容重复保存幂等，同 id 不同内容抛 KNOWLEDGE_SNAPSHOT_IMMUTABLE。 */
async function probeSnapshotImmutable(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  try {
    const original = { revision: 1, digest: 'a'.repeat(64) };
    store.saveSnapshot('snap.probe', original);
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
    const probe = readOnlyDb(dbPath);
    let rows: number;
    let body: string;
    try {
      rows = numeric(probe, "SELECT COUNT(*) FROM knowledge_snapshots WHERE id='snap.probe'");
      const row: unknown = probe.prepare("SELECT body FROM knowledge_snapshots WHERE id='snap.probe'").get();
      body = isObject(row) && typeof row.body === 'string' ? row.body : '';
    } finally {
      probe.close();
    }
    const pass = repeatOk && conflictCode === 'KNOWLEDGE_SNAPSHOT_IMMUTABLE' && rows === 1 && body.includes('"revision":1');
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `同 id 同内容两次 saveSnapshot 不报错（幂等）；同 id 不同内容被拒，错误码=${conflictCode || '未拒绝'}；knowledge_snapshots 中该 id 行数=${rows}，正文仍是第一次内容=${body.includes('"revision":1')}`,
      evidence: 'store.saveSnapshot 三次调用 + 只读连接读 knowledge_snapshots 行数与正文',
    };
  } finally {
    store.close();
  }
}

/** KNW-IDEM-04：同一发布撤回两次结果一致，撤回台账不重复。 */
async function probeWithdrawIdempotent(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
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
    const probe = readOnlyDb(dbPath);
    let ledgerRows: number;
    try {
      ledgerRows = numeric(probe, 'SELECT COUNT(*) FROM knowledge_release_withdrawals');
    } finally {
      probe.close();
    }
    const ledgerStable = JSON.stringify(firstLedger) === JSON.stringify(secondLedger);
    const pass = secondError === '' && ledgerRows === 1 && ledgerStable && releaseRow?.state === 'WITHDRAWN';
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `第一次撤回成功、第二次撤回${secondError === '' ? '不报错（幂等空操作）' : `报错 ${secondError}`}；knowledge_release_withdrawals 行数=${ledgerRows}（不重复），两次台账查询一致=${ledgerStable}，发布状态=${String(releaseRow?.state)}`,
      evidence: 'store.releaseInsert/releaseWithdraw 两次撤回 + store.releaseWithdrawal/releaseGet + 只读连接数台账行数',
    };
  } finally {
    store.close();
  }
}

export async function runIdempotencyContracts(root: string): Promise<ProbeResult[]> {
  return [
    await runProbe('KNW-IDEM-01', root, probeTaskIdempotent),
    await runProbe('KNW-IDEM-02', root, probeOutcomeIdempotent),
    await runProbe('KNW-IDEM-03', root, probeSnapshotImmutable),
    await runProbe('KNW-IDEM-04', root, probeWithdrawIdempotent),
  ];
}
