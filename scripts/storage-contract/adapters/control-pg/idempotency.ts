/** 幂等类合同（PG）：知识采集 outbox 入队幂等、学习个案与项目经验账本的同键异内容冲突。
 *
 *  PG 侧尚无 PgPlatformStore：探针用与 store 同语义的 SQL 协议（先按键查既有行，同体返回原行、
 *  异体抛 IDEMPOTENCY_KEY_CONFLICT），库侧 UNIQUE 约束兜底防第二行。 */
import {
  captureError, countOf, createTestDb, openDb, runProbe, type ContractResult,
} from './support.ts';
import type { PgConnection } from '../../../../packages/platform-control/src/pg/pg-connection.ts';

/** CTL-IDEM-01：knowledgeOutboxEnqueue 同 (kind,eventId) 两次，第二次返回 existing、仍只一行。 */
const probeKnowledgeOutboxIdempotent = (): ContractResult => {
  const db = createTestDb('idem01');
  const conn = openDb(db);
  try {
    const at = '2026-01-01T00:00:00.000Z';
    const enqueue = (): number => Number(
      conn
        .prepare(
          "INSERT INTO knowledge_capture_outbox(message_id,kind,event_id,state,attempts,next_attempt_at,payload,created_at,updated_at) VALUES(?,?,?,'PENDING',0,?,?,?,?) ON CONFLICT DO NOTHING",
        )
        .run('kcap:run.failed:evt-idem01', 'run.failed', 'evt-idem01', at, '{}', at, at).changes,
    );
    const first = enqueue() === 1 ? 'new' : 'existing';
    const second = enqueue() === 1 ? 'new' : 'existing';
    const pending = countOf(conn, "SELECT COUNT(*) AS n FROM knowledge_capture_outbox WHERE state='PENDING'");
    const pass = first === 'new' && second === 'existing' && pending === 1;
    return {
      id: 'CTL-IDEM-01',
      status: pass ? 'PASS' : 'GAP',
      observed: `同键两次入队返回 ${first}、${second}，knowledge_capture_outbox PENDING 行数=${pending}。`,
      evidence: '与 store.knowledgeOutboxEnqueue 同语义：message_id=kcap:kind:eventId 主键 + ON CONFLICT DO NOTHING。',
    };
  } finally {
    conn.close();
  }
};

interface EpisodeDraft {
  episodeId: string;
  runId: string;
  budgetMax: number;
}

/** 与 store.learningEpisodeOpenIdempotent 同语义：同键同体返回原案，同键异体报冲突。 */
const openEpisode = (conn: PgConnection, draft: EpisodeDraft): { episodeId: string; created: boolean } =>
  conn.transaction(() => {
    const existing = conn
      .prepare('SELECT episode_id, run_id, budget FROM learning_episodes WHERE source_event_id=? AND contributor=? AND projection_version=?')
      .get('evt-idem02', 'platform-control', 'l01-case/1');
    if (existing) {
      const same = existing.episode_id === draft.episodeId
        && existing.run_id === draft.runId
        && Number((JSON.parse(String(existing.budget)) as { max: number }).max) === draft.budgetMax;
      if (!same) throw new Error('IDEMPOTENCY_KEY_CONFLICT');
      return { episodeId: String(existing.episode_id), created: false };
    }
    const at = '2026-01-01T00:00:00.000Z';
    conn
      .prepare(
        `INSERT INTO learning_episodes(episode_id,source_event_id,contributor,projection_version,run_id,plugin_id,project_id,state,budget,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(draft.episodeId, 'evt-idem02', 'platform-control', 'l01-case/1', draft.runId, 'syn-kn', 'SYN-P', 'PENDING_ANALYSIS', JSON.stringify({ max: draft.budgetMax, used: 0 }), at, at);
    return { episodeId: draft.episodeId, created: true };
  });

/** CTL-IDEM-02：同键同体返回原案不新建；同键异内容必须报冲突。 */
const probeLearningEpisodeConflict = (): ContractResult => {
  const db = createTestDb('idem02');
  const conn = openDb(db);
  try {
    const first = openEpisode(conn, { episodeId: 'ep-idem02-a', runId: 'run-idem02-a', budgetMax: 5 });
    const same = openEpisode(conn, { episodeId: 'ep-idem02-a', runId: 'run-idem02-a', budgetMax: 5 });
    const secondError = captureError(() =>
      openEpisode(conn, { episodeId: 'ep-idem02-b', runId: 'run-idem02-b', budgetMax: 9 }));
    const rows = countOf(conn, "SELECT COUNT(*) AS n FROM learning_episodes WHERE source_event_id='evt-idem02'");
    const pass = first.created && same.created === false && secondError !== null && rows === 1;
    return {
      id: 'CTL-IDEM-02',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `同键同体第二次返回原案（created=false，${same.episodeId}）；同键异内容（runId 与预算不同）报冲突（${secondError?.slice(0, 60)}）；learning_episodes 行数=1。`
        : `created=${String(first.created)}/${String(same.created)}，异内容第二次${secondError === null ? '未报冲突' : `报错（${secondError.slice(0, 60)}）`}，行数=${rows}。`,
      evidence: '与 store 新版 learningEpisodeOpenIdempotent 同语义：事务内按键查既有行，比对 episodeId/runId/budget.max，同体返回、异体抛 IDEMPOTENCY_KEY_CONFLICT；UNIQUE(source_event_id,contributor,projection_version) 兜底。',
    };
  } finally {
    conn.close();
  }
};

interface LedgerDraft {
  ledgerId: string;
  projectId: string;
  entryId: string;
}

/** 与 store.projectLedgerOpenIdempotent 同语义：同键同体返回原账，同键异体报冲突。 */
const openLedger = (conn: PgConnection, draft: LedgerDraft): { ledgerId: string; created: boolean } =>
  conn.transaction(() => {
    const existing = conn
      .prepare('SELECT ledger_id, project_id, status, version, body FROM project_experience_ledgers WHERE run_id=? AND input_revision=?')
      .get('run-idem03', 'rev-1');
    if (existing) {
      const body = JSON.parse(String(existing.body)) as { entryId?: string };
      const same = existing.ledger_id === draft.ledgerId
        && existing.project_id === draft.projectId
        && (existing.status !== 'OPEN' || existing.version !== 1 || body.entryId === draft.entryId);
      if (!same) throw new Error('IDEMPOTENCY_KEY_CONFLICT');
      return { ledgerId: String(existing.ledger_id), created: false };
    }
    const at = '2026-01-01T00:00:00.000Z';
    conn
      .prepare(
        `INSERT INTO project_experience_ledgers(ledger_id,project_id,run_id,input_revision,status,version,body,created_by,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(draft.ledgerId, draft.projectId, 'run-idem03', 'rev-1', 'OPEN', 1, JSON.stringify({ entryId: draft.entryId }), 'probe', at, at);
    return { ledgerId: draft.ledgerId, created: true };
  });

/** CTL-IDEM-03：同键同体返回原账不新建；同键异内容必须报冲突。 */
const probeProjectLedgerConflict = (): ContractResult => {
  const db = createTestDb('idem03');
  const conn = openDb(db);
  try {
    const first = openLedger(conn, { ledgerId: 'led-idem03-a', projectId: 'SYN-A', entryId: 'en-a' });
    const same = openLedger(conn, { ledgerId: 'led-idem03-a', projectId: 'SYN-A', entryId: 'en-a' });
    const secondError = captureError(() =>
      openLedger(conn, { ledgerId: 'led-idem03-b', projectId: 'SYN-B', entryId: 'en-b' }));
    const rows = countOf(conn, "SELECT COUNT(*) AS n FROM project_experience_ledgers WHERE run_id='run-idem03' AND input_revision='rev-1'");
    const pass = first.created && same.created === false && secondError !== null && rows === 1;
    return {
      id: 'CTL-IDEM-03',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `同键同体第二次返回原账（created=false，${same.ledgerId}）；同键异内容（projectId 与条目不同）报冲突（${secondError?.slice(0, 60)}）；行数=1。`
        : `created=${String(first.created)}/${String(same.created)}，异内容第二次${secondError === null ? '未报冲突' : `报错（${secondError.slice(0, 60)}）`}，行数=${rows}。`,
      evidence: '与 store 新版 projectLedgerOpenIdempotent 同语义：事务内按键查既有行，比对 ledgerId/projectId/条目，同体返回、异体抛 IDEMPOTENCY_KEY_CONFLICT；UNIQUE(run_id,input_revision) 兜底。',
    };
  } finally {
    conn.close();
  }
};

/** 跑本类别全部合同，结果顺序与合同清单一致。 */
export const runIdempotency = (): ContractResult[] => [
  runProbe('CTL-IDEM-01', probeKnowledgeOutboxIdempotent),
  runProbe('CTL-IDEM-02', probeLearningEpisodeConflict),
  runProbe('CTL-IDEM-03', probeProjectLedgerConflict),
];
