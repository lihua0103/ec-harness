/** KNW-05/KNW-06：学习预算表与预算 CAS。
 *  ADR-0006 D2：结局为 succeeded 的个案占学习预算的上限为 20%（初始值，租户策略只能调低）；
 *  预算不足时先保证失败、未知、QC 与纠正的个案，成功轮个案不开立并记原因码。
 *  表放在独立 schema 文件里（只新增表，不改动任何既有表的结构与数据）；
 *  扣减用乐观锁 CAS（`WHERE succeeded_cases = ?`），并发预留只有一个胜出。 */
import type { DatabaseSync } from 'node:sqlite';

export const LEARNING_BUDGET_DEFAULT_CAP_PCT = 20;
export const LEARNING_BUDGET_MAX_CAP_PCT = 100;

export interface LearningBudgetSnapshot {
  scopeId: string;
  totalCases: number;
  succeededCases: number;
  capPct: number;
  /** 当前预算下允许的成功轮个案上限（向下取整）。 */
  maxSucceededCases: number;
  updatedAt: string;
}

export interface LearningBudgetGate {
  /** 尝试为一条成功轮个案预留预算；返回 false = 超预算（不开立）。 */
  tryReserveSucceeded(): boolean;
  /** 预留后开案失败时归还（CAS 扣减；归还失败不影响主流程结果）。 */
  releaseSucceeded(): void;
  snapshot(): LearningBudgetSnapshot;
}

/** 预算表：scope_id 为预算作用域（租户/插件维度由调用方拼装）；只新增表。 */
export function applyLearningBudgetSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS learning_budget(
    scope_id TEXT PRIMARY KEY,
    total_cases INTEGER NOT NULL CHECK(total_cases >= 0),
    succeeded_cases INTEGER NOT NULL CHECK(succeeded_cases >= 0),
    cap_pct INTEGER NOT NULL CHECK(cap_pct > 0 AND cap_pct <= ${LEARNING_BUDGET_MAX_CAP_PCT}),
    updated_at TEXT NOT NULL
  ) STRICT;`);
}

function readRow(db: DatabaseSync, scopeId: string): LearningBudgetSnapshot | undefined {
  const row = db
    .prepare('SELECT scope_id, total_cases, succeeded_cases, cap_pct, updated_at FROM learning_budget WHERE scope_id=?')
    .get(scopeId) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  const totalCases = Number(row.total_cases);
  const succeededCases = Number(row.succeeded_cases);
  const capPct = Number(row.cap_pct);
  return {
    scopeId: String(row.scope_id),
    totalCases,
    succeededCases,
    capPct,
    maxSucceededCases: Math.floor((totalCases * capPct) / 100),
    updatedAt: String(row.updated_at),
  };
}

export interface LearningBudgetOptions {
  scopeId: string;
  /** 学习预算总量（个案容量）；预算周期由调用方决定，这里只记数值。 */
  totalCases: number;
  /** 成功轮占比上限（默认 20，只能调低）。 */
  capPct?: number;
  /** 时钟注入（测试可固定）；缺省取当前时间。 */
  now?: () => string;
}

/** 打开一个预算闸：缺行时按选项播种（幂等，已有行不被覆盖）。 */
export function createLearningBudgetGate(db: DatabaseSync, options: LearningBudgetOptions): LearningBudgetGate {
  const scopeId = options.scopeId;
  if (typeof scopeId !== 'string' || !scopeId) throw new Error('LEARNING_BUDGET_INVALID');
  if (!Number.isSafeInteger(options.totalCases) || options.totalCases < 0) throw new Error('LEARNING_BUDGET_INVALID');
  const capPct = options.capPct ?? LEARNING_BUDGET_DEFAULT_CAP_PCT;
  if (!Number.isSafeInteger(capPct) || capPct <= 0 || capPct > LEARNING_BUDGET_MAX_CAP_PCT)
    throw new Error('LEARNING_BUDGET_INVALID');
  const now = options.now ?? (() => new Date().toISOString());
  db.prepare(
    'INSERT INTO learning_budget(scope_id, total_cases, succeeded_cases, cap_pct, updated_at) VALUES(?,?,?,?,?) ON CONFLICT(scope_id) DO NOTHING',
  ).run(scopeId, options.totalCases, 0, capPct, now());
  const current = () => {
    const row = readRow(db, scopeId);
    if (!row) throw new Error('LEARNING_BUDGET_NOT_FOUND');
    return row;
  };
  return {
    tryReserveSucceeded(): boolean {
      const row = current();
      if (row.succeededCases + 1 > row.maxSucceededCases) return false;
      const result = db
        .prepare('UPDATE learning_budget SET succeeded_cases=?, updated_at=? WHERE scope_id=? AND succeeded_cases=?')
        .run(row.succeededCases + 1, now(), scopeId, row.succeededCases);
      return Number(result.changes) === 1;
    },
    releaseSucceeded(): void {
      const row = current();
      if (row.succeededCases <= 0) return;
      db.prepare('UPDATE learning_budget SET succeeded_cases=?, updated_at=? WHERE scope_id=? AND succeeded_cases=?')
        .run(row.succeededCases - 1, now(), scopeId, row.succeededCases);
    },
    snapshot(): LearningBudgetSnapshot {
      return current();
    },
  };
}
