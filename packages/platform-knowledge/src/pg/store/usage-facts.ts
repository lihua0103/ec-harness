/** KNW-13/KNW-05：PG 侧知识使用事实账本与学习预算闸。
 *
 *  与 SQLite 侧 usage-fact-ledger.ts / learning-budget-schema.ts 同语义，SQL 按 PG 方言改写：
 *  - 表 knowledge_usage_facts 只存标识、枚举与可核验回执引用，不存正文；
 *  - 幂等：fact_id 主键 + (run, kind, role, 知识/工件修订) 自然键唯一索引，重复写不新增行；
 *  - 缺观测的事实以 observed=0 落库，读回仍是 `{ observed: false }`，不把未知伪装成已观测；
 *  - 学习预算闸：成功轮个案占预算上限 20%（只能调低），扣减/归还都用 `WHERE succeeded_cases=?` CAS。
 *  表由 pg/knowledge-schema.sql 与 pg/schema-ladder.sql 的 v18 段建出（只新增表）。
 */
import type { PgKnowledgeConn } from './connection.js';
import { buildUsageFact, type UsageFact } from '../../usage/usage-facts.js';
import {
  LEARNING_BUDGET_DEFAULT_CAP_PCT,
  LEARNING_BUDGET_MAX_CAP_PCT,
  type LearningBudgetGate,
  type LearningBudgetOptions,
  type LearningBudgetSnapshot,
} from '../../learning/learning-budget-schema.js';

const USAGE_FACT_KINDS: ReadonlySet<string> = new Set([
  'RECALLED',
  'CANDIDATE_SELECTED',
  'CONTEXT_LOADED',
  'CITED',
  'ARTIFACT_ADOPTED',
  'HUMAN_CORRECTED',
  'FINAL_OUTCOME',
]);

function isBlank(value: string): boolean {
  return value.trim() === '';
}

/** KNW-13：范围维度表的建表只需每连接一次（幂等 DDL）。 */
const scopeTableReady = new WeakSet<PgKnowledgeConn>();

function ensureScopeTable(conn: PgKnowledgeConn): void {
  if (scopeTableReady.has(conn)) return;
  conn.execute(
    'CREATE TABLE IF NOT EXISTS knowledge_usage_fact_scope(fact_id TEXT PRIMARY KEY,' +
      ' scenario_id TEXT NOT NULL DEFAULT \'\', edc_family TEXT NOT NULL DEFAULT \'\',' +
      ' purpose TEXT NOT NULL DEFAULT \'\')',
  );
  scopeTableReady.add(conn);
}

/** 一条知识使用事实入账（幂等：主键或自然键冲突都不追加，重复写返回 false）。 */
export function usageFactRecord(conn: PgKnowledgeConn, fact: UsageFact): boolean {
  if (!fact || !USAGE_FACT_KINDS.has(fact.kind)) throw new Error('USAGE_FACT_INVALID');
  if (isBlank(fact.factId) || isBlank(fact.runId) || isBlank(fact.roleId)) throw new Error('USAGE_FACT_INVALID');
  const changes = conn.execute(
    'INSERT INTO knowledge_usage_facts(fact_id,kind,run_id,role_id,knowledge_id,knowledge_revision,artifact_id,artifact_revision,observed,observed_at,evidence_ref,created_at) ' +
      'VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',
    [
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
      new Date().toISOString(),
    ],
  );
  // KNW-13：场景/EDC/用途维度与事实同一笔写入（缺观测落空串，读回不补值）。
  ensureScopeTable(conn);
  conn.execute(
    'INSERT INTO knowledge_usage_fact_scope(fact_id,scenario_id,edc_family,purpose) VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
    [fact.factId, fact.scope?.scenarioId ?? '', fact.scope?.edcFamily ?? '', fact.scope?.purpose ?? ''],
  );
  return changes === 1;
}

/** 按 Run 读回使用事实（只读，含缺观测的未知事实；按 created_at,fact_id 升序）。 */
export function usageFactsFor(conn: PgKnowledgeConn, runId: string): UsageFact[] {
  if (isBlank(runId)) throw new Error('USAGE_FACT_INVALID');
  ensureScopeTable(conn);
  const facts: UsageFact[] = [];
  for (const row of conn.query(
    'SELECT f.*, s.scenario_id AS scope_scenario_id, s.edc_family AS scope_edc_family,' +
      ' s.purpose AS scope_purpose FROM knowledge_usage_facts f' +
      ' LEFT JOIN knowledge_usage_fact_scope s ON s.fact_id = f.fact_id' +
      ' WHERE f.run_id=? ORDER BY f.created_at,f.fact_id',
    [runId],
  )) {
    const observed = Number(row.observed) === 1;
    const scope = {
      ...(String(row.scope_scenario_id ?? '') !== '' ? { scenarioId: String(row.scope_scenario_id) } : {}),
      ...(String(row.scope_edc_family ?? '') !== '' ? { edcFamily: String(row.scope_edc_family) } : {}),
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
}

/** 打开一个预算闸：缺行时按选项播种（幂等，已有行不被覆盖）。 */
export function learningBudgetGate(conn: PgKnowledgeConn, options: LearningBudgetOptions): LearningBudgetGate {
  const scopeId = options.scopeId;
  if (typeof scopeId !== 'string' || !scopeId) throw new Error('LEARNING_BUDGET_INVALID');
  if (!Number.isSafeInteger(options.totalCases) || options.totalCases < 0) throw new Error('LEARNING_BUDGET_INVALID');
  const capPct = options.capPct ?? LEARNING_BUDGET_DEFAULT_CAP_PCT;
  if (!Number.isSafeInteger(capPct) || capPct <= 0 || capPct > LEARNING_BUDGET_MAX_CAP_PCT)
    throw new Error('LEARNING_BUDGET_INVALID');
  const now = options.now ?? (() => new Date().toISOString());
  conn.execute(
    'INSERT INTO learning_budget(scope_id,total_cases,succeeded_cases,cap_pct,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(scope_id) DO NOTHING',
    [scopeId, options.totalCases, 0, capPct, now()],
  );
  const current = (): LearningBudgetSnapshot => {
    const row = conn.query('SELECT scope_id,total_cases,succeeded_cases,cap_pct,updated_at FROM learning_budget WHERE scope_id=?', [scopeId])[0];
    if (!row) throw new Error('LEARNING_BUDGET_NOT_FOUND');
    const totalCases = Number(row.total_cases);
    const succeededCases = Number(row.succeeded_cases);
    const storedCapPct = Number(row.cap_pct);
    return {
      scopeId: String(row.scope_id),
      totalCases,
      succeededCases,
      capPct: storedCapPct,
      maxSucceededCases: Math.floor((totalCases * storedCapPct) / 100),
      updatedAt: String(row.updated_at),
    };
  };
  return {
    tryReserveSucceeded(): boolean {
      const row = current();
      if (row.succeededCases + 1 > row.maxSucceededCases) return false;
      const changes = conn.execute('UPDATE learning_budget SET succeeded_cases=?, updated_at=? WHERE scope_id=? AND succeeded_cases=?', [
        row.succeededCases + 1,
        now(),
        scopeId,
        row.succeededCases,
      ]);
      return changes === 1;
    },
    releaseSucceeded(): void {
      const row = current();
      if (row.succeededCases <= 0) return;
      conn.execute('UPDATE learning_budget SET succeeded_cases=?, updated_at=? WHERE scope_id=? AND succeeded_cases=?', [
        row.succeededCases - 1,
        now(),
        scopeId,
        row.succeededCases,
      ]);
    },
    snapshot(): LearningBudgetSnapshot {
      return current();
    },
  };
}
