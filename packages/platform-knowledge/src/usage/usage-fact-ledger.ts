/** KNW-13：知识使用事实的持久账本（七类事实落库 + 幂等）。
 *
 *  usage-facts.ts 只做纯判定，这里只负责把事实写进 SQLite 台账并读回：
 *  - 表 `knowledge_usage_facts` 只存标识、枚举与可核验回执引用，不存正文；
 *  - 幂等：fact_id 主键 + (run, kind, role, 知识/工件修订) 自然键唯一索引，重复写不新增行；
 *  - 缺观测的事实以 observed=0 落库，读回仍是 `{ observed: false }`，不把未知伪装成已观测。
 *  表与 learning_budget 一样按需自建（只新增表，不改动任何既有表的结构与数据）。
 */
import type { DatabaseSync } from 'node:sqlite';
import { buildUsageFact, type UsageFact } from './usage-facts.js';

const USAGE_FACT_KINDS: ReadonlySet<string> = new Set([
  'RECALLED',
  'CANDIDATE_SELECTED',
  'CONTEXT_LOADED',
  'CITED',
  'ARTIFACT_ADOPTED',
  'HUMAN_CORRECTED',
  'FINAL_OUTCOME',
]);

/** 使用事实账本表：只新增表；自然键唯一索引兜底重复写。 */
export function applyUsageFactLedgerSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_usage_facts(
    fact_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('RECALLED','CANDIDATE_SELECTED','CONTEXT_LOADED','CITED','ARTIFACT_ADOPTED','HUMAN_CORRECTED','FINAL_OUTCOME')),
    run_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    knowledge_id TEXT NOT NULL DEFAULT '',
    knowledge_revision INTEGER NOT NULL DEFAULT 0,
    artifact_id TEXT NOT NULL DEFAULT '',
    artifact_revision INTEGER NOT NULL DEFAULT 0,
    observed INTEGER NOT NULL CHECK(observed IN (0,1)),
    observed_at TEXT,
    evidence_ref TEXT,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS kuf_natural
    ON knowledge_usage_facts(run_id,kind,role_id,knowledge_id,knowledge_revision,artifact_id,artifact_revision);
  CREATE INDEX IF NOT EXISTS kuf_run ON knowledge_usage_facts(run_id);
  -- KNW-13：运行范围维度独立成表（场景/EDC 族/用途）；缺观测落空串，读回不补值。
  CREATE TABLE IF NOT EXISTS knowledge_usage_fact_scope(
    fact_id TEXT PRIMARY KEY,
    scenario_id TEXT NOT NULL DEFAULT '',
    edc_family TEXT NOT NULL DEFAULT '',
    purpose TEXT NOT NULL DEFAULT ''
  );`);
}

/** 账本读写端口：record 返回是否新增（重复写返回 false），list 按 Run 读回事实。 */
export interface UsageFactLedger {
  record(fact: UsageFact): boolean;
  list(runId: string): UsageFact[];
}

function isBlank(value: string): boolean {
  return value.trim() === '';
}

/** 打开账本：构造时确保表存在；record 拒绝七类之外的类别与空白标识。 */
export function createUsageFactLedger(db: DatabaseSync, options: { now?: () => string } = {}): UsageFactLedger {
  applyUsageFactLedgerSchema(db);
  const now = options.now ?? (() => new Date().toISOString());
  return {
    record(fact: UsageFact): boolean {
      if (!fact || !USAGE_FACT_KINDS.has(fact.kind)) throw new Error('USAGE_FACT_INVALID');
      if (isBlank(fact.factId) || isBlank(fact.runId) || isBlank(fact.roleId)) throw new Error('USAGE_FACT_INVALID');
      const result = db
        .prepare(
          'INSERT OR IGNORE INTO knowledge_usage_facts(fact_id,kind,run_id,role_id,knowledge_id,knowledge_revision,artifact_id,artifact_revision,observed,observed_at,evidence_ref,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          fact.factId,
          fact.kind,
          fact.runId,
          fact.roleId,
          fact.knowledge?.knowledgeId ?? '',
          fact.knowledge?.revision ?? 0,
          fact.artifact?.artifactId ?? '',
          fact.artifact?.revision ?? 0,
          fact.observation.observed ? 1 : 0,
          fact.observation.observed ? fact.observation.at : null,
          fact.observation.observed ? fact.observation.evidenceRef : null,
          now(),
        );
      // KNW-13：维度行与事实同一笔写入；重复写同样幂等。
      db.prepare(
        'INSERT OR IGNORE INTO knowledge_usage_fact_scope(fact_id,scenario_id,edc_family,purpose) VALUES(?,?,?,?)',
      ).run(
        fact.factId,
        fact.scope?.scenarioId ?? '',
        fact.scope?.edcFamily ?? '',
        fact.scope?.purpose ?? '',
      );
      return Number(result.changes) === 1;
    },
    list(runId: string): UsageFact[] {
      if (isBlank(runId)) throw new Error('USAGE_FACT_INVALID');
      const rows = db
        .prepare(
          `SELECT f.*, s.scenario_id AS scope_scenario_id, s.edc_family AS scope_edc_family,
             s.purpose AS scope_purpose
           FROM knowledge_usage_facts f
           LEFT JOIN knowledge_usage_fact_scope s ON s.fact_id = f.fact_id
           WHERE f.run_id=? ORDER BY f.created_at, f.fact_id`,
        )
        .all(runId) as Array<Record<string, unknown>>;
      const facts: UsageFact[] = [];
      for (const row of rows) {
        const observed = Number(row.observed) === 1;
        const scope = {
          ...(String(row.scope_scenario_id ?? '') !== ''
            ? { scenarioId: String(row.scope_scenario_id) } : {}),
          ...(String(row.scope_edc_family ?? '') !== ''
            ? { edcFamily: String(row.scope_edc_family) } : {}),
          ...(String(row.scope_purpose ?? '') !== '' ? { purpose: String(row.scope_purpose) } : {}),
        };
        const fact = buildUsageFact({
          factId: String(row.fact_id),
          kind: String(row.kind) as UsageFact['kind'],
          runId: String(row.run_id),
          roleId: String(row.role_id),
          ...(String(row.knowledge_id) !== ''
            ? { knowledge: { knowledgeId: String(row.knowledge_id), revision: Number(row.knowledge_revision) } }
            : {}),
          ...(String(row.artifact_id) !== ''
            ? { artifact: { artifactId: String(row.artifact_id), revision: Number(row.artifact_revision) } }
            : {}),
          ...(Object.keys(scope).length === 0 ? {} : { scope }),
          observation: observed
            ? { observed: true, at: String(row.observed_at), evidenceRef: String(row.evidence_ref) }
            : { observed: false },
        });
        if (fact) facts.push(fact);
      }
      return facts;
    },
  };
}
