/** 幂等类合同（STG-02）：知识采集 outbox 入队幂等、学习个案与项目经验账本的同键异内容冲突。 */
import {
  captureError, countOf, kcapEvent, ledgerEntry, openControlStore, openReadOnly,
  rmSafe, runProbe, tempRoot, type ContractResult,
} from './support.ts';

/** CTL-IDEM-01：knowledgeOutboxEnqueue 同 (kind,eventId) 两次，第二次返回 existing、仍只一行。 */
const probeKnowledgeOutboxIdempotent = (): ContractResult => {
  const root = tempRoot('idem01');
  const store = openControlStore(root);
  try {
    const now = new Date().toISOString();
    const first = store.knowledgeOutboxEnqueue('run.failed', 'evt-idem01', kcapEvent('evt-idem01', 'run-idem01'), now);
    const second = store.knowledgeOutboxEnqueue('run.failed', 'evt-idem01', kcapEvent('evt-idem01', 'run-idem01'), now);
    const pending = store.knowledgeOutboxCounts().PENDING ?? 0;
    const pass = first === 'new' && second === 'existing' && pending === 1;
    return {
      id: 'CTL-IDEM-01',
      status: pass ? 'PASS' : 'GAP',
      observed: `同键两次入队返回 ${first}、${second}，knowledge_capture_outbox PENDING 行数=${pending}。`,
      evidence: 'knowledgeOutboxEnqueue 同 (kind,eventId) 两次；store.knowledgeOutboxCounts() 数 PENDING 行。',
    };
  } finally {
    store.close();
    rmSafe(root);
  }
};

/** CTL-IDEM-02：学习个案同键异内容——目标是报冲突；现状按实测（未报冲突即 GAP）。 */
const probeLearningEpisodeConflict = (): ContractResult => {
  const root = tempRoot('idem02');
  const store = openControlStore(root);
  let ro: ReturnType<typeof openReadOnly> | undefined;
  try {
    const now = new Date().toISOString();
    const base = {
      sourceEventId: 'evt-idem02',
      contributor: 'platform-control',
      projectionVersion: 'l01-case/1',
      pluginId: 'syn-kn',
      at: now,
    };
    const first = store.learningEpisodeOpenIdempotent({
      ...base, episodeId: 'ep-idem02-a', runId: 'run-idem02-a', budget: { max: 5, used: 0 },
    });
    const secondError = captureError(() =>
      store.learningEpisodeOpenIdempotent({
        ...base, episodeId: 'ep-idem02-b', runId: 'run-idem02-b', budget: { max: 9, used: 0 },
      }));
    ro = openReadOnly(root);
    const rows = countOf(ro, "SELECT COUNT(*) AS n FROM learning_episodes WHERE source_event_id='evt-idem02'");
    if (secondError !== null) {
      return {
        id: 'CTL-IDEM-02',
        status: 'PASS',
        observed: `同键异内容第二次调用报冲突（${secondError.slice(0, 80)}），learning_episodes 行数=${rows}。`,
        evidence: 'learningEpisodeOpenIdempotent 同键两次（runId 与预算不同）；只读连接数 learning_episodes 中该 source_event_id 行数。',
      };
    }
    // 未报冲突：核对第二次拿到的是不是被静默沿用的原案。
    const second = store.learningEpisodeOpenIdempotent({
      ...base, episodeId: 'ep-idem02-b', runId: 'run-idem02-b', budget: { max: 9, used: 0 },
    });
    const silent = second.created === false && second.record.runId === first.record.runId;
    return {
      id: 'CTL-IDEM-02',
      status: 'GAP',
      observed: silent
        ? `同键异内容（第二次 runId=run-idem02-b、预算 9）未报冲突，返回 created=false 且记录仍是首案 runId=${second.record.runId}；行数=${rows}。同键异内容被静默接受。`
        : `同键异内容第二次调用未报冲突（created=${String(second.created)}，返回 runId=${second.record.runId}）；行数=${rows}。`,
      evidence: 'learningEpisodeOpenIdempotent 同键两次、内容不同；只读连接数 learning_episodes 中该 source_event_id 行数并读 run_id 列。',
    };
  } finally {
    ro?.close();
    store.close();
    rmSafe(root);
  }
};

/** CTL-IDEM-03：项目经验账本同键（runId+inputRevision）异内容——目标报冲突；现状按实测。 */
const probeProjectLedgerConflict = (): ContractResult => {
  const root = tempRoot('idem03');
  const store = openControlStore(root);
  let ro: ReturnType<typeof openReadOnly> | undefined;
  try {
    const now = new Date().toISOString();
    const first = store.projectLedgerOpenIdempotent({
      ledgerId: 'led-idem03-a', projectId: 'SYN-A', runId: 'run-idem03', inputRevision: 'rev-1',
      entries: [ledgerEntry('en-a', 'f'.padEnd(64, '0').slice(0, 64))], createdBy: 'probe', at: now,
    });
    const secondDraft = {
      ledgerId: 'led-idem03-b', projectId: 'SYN-B', runId: 'run-idem03', inputRevision: 'rev-1',
      entries: [ledgerEntry('en-b', '0'.padEnd(64, '0').slice(0, 64))], createdBy: 'probe', at: now,
    };
    const secondError = captureError(() => store.projectLedgerOpenIdempotent(secondDraft));
    ro = openReadOnly(root);
    const rows = countOf(
      ro,
      "SELECT COUNT(*) AS n FROM project_experience_ledgers WHERE run_id='run-idem03' AND input_revision='rev-1'",
    );
    if (secondError !== null) {
      return {
        id: 'CTL-IDEM-03',
        status: 'PASS',
        observed: `同键异内容第二次调用报冲突（${secondError.slice(0, 80)}），project_experience_ledgers 行数=${rows}。`,
        evidence: 'projectLedgerOpenIdempotent 同键（runId+inputRevision）两次（projectId 与 entries 不同）；只读连接数该键行数。',
      };
    }
    const second = store.projectLedgerOpenIdempotent(secondDraft);
    const silent = second.created === false && second.record.projectId === first.record.projectId;
    return {
      id: 'CTL-IDEM-03',
      status: 'GAP',
      observed: silent
        ? `同键异内容（第二次 projectId=SYN-B、条目 en-b）未报冲突，返回 created=false 且记录仍是首案 projectId=${second.record.projectId}；行数=${rows}。同键异内容被静默接受。`
        : `同键异内容第二次调用未报冲突（created=${String(second.created)}，返回 projectId=${second.record.projectId}）；行数=${rows}。`,
      evidence: 'projectLedgerOpenIdempotent 同键两次、内容不同；只读连接数 project_experience_ledgers 该键行数并读 project_id 列。',
    };
  } finally {
    ro?.close();
    store.close();
    rmSafe(root);
  }
};

/** 跑本类别全部合同，结果顺序与合同清单一致。 */
export const runIdempotency = (): ContractResult[] => [
  runProbe('CTL-IDEM-01', probeKnowledgeOutboxIdempotent),
  runProbe('CTL-IDEM-02', probeLearningEpisodeConflict),
  runProbe('CTL-IDEM-03', probeProjectLedgerConflict),
];
