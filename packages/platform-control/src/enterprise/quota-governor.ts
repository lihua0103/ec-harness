/** ENT-03 多维配额：按租户/组织、工作负载类别、模型池与区域设置配额，扣减走公平调度与背压。
 *
 *  配额维度覆盖 Run、模型并发/token、工具与存储容量；每个 (scope, dimension) 一行策略，
 *  reservedValue 为关键调用（安全/撤回等）预留，非关键调用只能用到 limit-reserved。
 *  关键调用可继续使用预留段直至硬上限，不被非关键流量阻断；超限时返回背压拒绝码而不抛异常。
 *  公平调度只按实测占用率升序给出下一批可服务的 scope（max-min 公平），全部饱和时报背压。
 *  两张表都是全局登记（无 org_id、不启用 RLS），书面豁免见 QUOTA_GOVERNOR_RLS_EXEMPTION。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError, identifier } from '../registry.js';

/** 两张表的 DDL 原文；CREATE TABLE IF NOT EXISTS，可重放。 */
export const QUOTA_GOVERNOR_SCHEMA_DDL = `
    CREATE TABLE IF NOT EXISTS quota_policy(
      scope_kind TEXT NOT NULL CHECK(scope_kind IN ('TENANT','ORG','WORKLOAD','MODEL_POOL','REGION')),
      scope_id TEXT NOT NULL,
      dimension TEXT NOT NULL CHECK(dimension IN ('RUNS','MODEL_CONCURRENCY','TOKENS','TOOL_CALLS','STORAGE')),
      limit_value BIGINT NOT NULL CHECK(limit_value >= 0),
      reserved_value BIGINT NOT NULL CHECK(reserved_value >= 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY(scope_kind, scope_id, dimension),
      CHECK(reserved_value <= limit_value)
    );
    CREATE TABLE IF NOT EXISTS quota_usage(
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      dimension TEXT NOT NULL,
      used_value BIGINT NOT NULL CHECK(used_value >= 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY(scope_kind, scope_id, dimension)
    );
`;

/** 书面豁免理由：配额策略与用量是部署级全局配置，不按租户分行。 */
export const QUOTA_GOVERNOR_RLS_EXEMPTION =
  '配额策略与用量登记，无上级租户维度：全局登记表，不建 org_id、不启用行级安全；访问受发布受众与授权策略约束';

export type QuotaScopeKind = 'TENANT' | 'ORG' | 'WORKLOAD' | 'MODEL_POOL' | 'REGION';
export type QuotaDimension = 'RUNS' | 'MODEL_CONCURRENCY' | 'TOKENS' | 'TOOL_CALLS' | 'STORAGE';

/** 一条配额策略：limit 是硬上限，reserved 是关键调用预留段。 */
export interface QuotaPolicy {
  scopeKind: QuotaScopeKind;
  scopeId: string;
  dimension: QuotaDimension;
  limitValue: number;
  reservedValue: number;
  updatedAt: string;
}
/** 策略写入入参：updatedAt 由调用方给 now。 */
export type QuotaPolicyInput = Omit<QuotaPolicy, 'updatedAt'>;
/** 一次配额扣减请求：多维扣减传多条，任一维超限即整体拒绝。 */
export interface QuotaDemand {
  scopeKind: QuotaScopeKind;
  scopeId: string;
  dimension: QuotaDimension;
  amount: number;
}
/** 单维判定输入：策略上限、预留与当前用量。 */
export interface QuotaCheck extends QuotaDemand { limitValue: number; reservedValue: number; usedValue: number }
/** 判定结论：refusals 为拒绝码列表，空数组表示放行。 */
export interface QuotaDecision { admitted: boolean; refusals: string[] }
/** 扣减结论：charged 是实际记账的维度，拒绝时为空。 */
export interface QuotaAdmissionOutcome extends QuotaDecision { charged: QuotaDemand[] }
/** 公平调度候选：一个 scope 的当前占用与上限。 */
export interface FairShareCandidate { scopeId: string; usedValue: number; limitValue: number }
/** 公平调度结论：order 为可服务顺序，backpressure 表示所有候选都已饱和。 */
export interface FairShareDecision { order: string[]; backpressure: boolean }

const POLICY_COLUMNS = 'scope_kind,scope_id,dimension,limit_value,reserved_value,updated_at';
const USAGE_COLUMNS = 'scope_kind,scope_id,dimension,used_value,updated_at';

/** 行 → 配额策略；BIGINT 统一转数字。 */
function toPolicy(row: Record<string, unknown>): QuotaPolicy {
  return {
    scopeKind: String(row.scope_kind) as QuotaScopeKind, scopeId: String(row.scope_id),
    dimension: String(row.dimension) as QuotaDimension, limitValue: Number(row.limit_value),
    reservedValue: Number(row.reserved_value), updatedAt: String(row.updated_at),
  };
}

/** 建表；副作用：可能建两张表，重复执行无副作用。 */
export function applyQuotaGovernorSchema(conn: PgConnection): void {
  conn.exec(QUOTA_GOVERNOR_SCHEMA_DDL);
}

/** 写一条配额策略：同 (scope, dimension) 覆盖写；reserved 超过 limit 抛 QUOTA_POLICY_INVALID。 */
export function quotaPolicySet(conn: PgConnection, input: QuotaPolicyInput, now: string): QuotaPolicy {
  if (input.reservedValue > input.limitValue) {
    throw new PlatformError('QUOTA_POLICY_INVALID', `${input.scopeKind}/${input.scopeId}/${input.dimension}`);
  }
  conn.prepare(
    `INSERT INTO quota_policy(${POLICY_COLUMNS}) VALUES(?,?,?,?,?,?)
     ON CONFLICT(scope_kind, scope_id, dimension) DO UPDATE SET
       limit_value=excluded.limit_value, reserved_value=excluded.reserved_value, updated_at=excluded.updated_at`,
  ).run(input.scopeKind, input.scopeId, input.dimension, input.limitValue, input.reservedValue, now);
  return quotaPolicyGet(conn, input.scopeKind, input.scopeId, input.dimension) as QuotaPolicy;
}

/** 读一条配额策略；不存在返回 null。 */
export function quotaPolicyGet(
  conn: PgConnection,
  scopeKind: QuotaScopeKind,
  scopeId: string,
  dimension: QuotaDimension,
): QuotaPolicy | null {
  const row = conn.prepare(`SELECT ${POLICY_COLUMNS} FROM quota_policy WHERE scope_kind=? AND scope_id=? AND dimension=?`)
    .get(scopeKind, scopeId, dimension);
  return row === undefined ? null : toPolicy(row);
}

/** 读当前用量；没有记录按 0 计。 */
export function quotaUsageGet(
  conn: PgConnection,
  scopeKind: QuotaScopeKind,
  scopeId: string,
  dimension: QuotaDimension,
): number {
  const row = conn.prepare('SELECT used_value FROM quota_usage WHERE scope_kind=? AND scope_id=? AND dimension=?')
    .get(scopeKind, scopeId, dimension) as { used_value: unknown } | undefined;
  return row === undefined ? 0 : Number(row.used_value);
}

/** 单维判定：非关键调用只能用 limit-reserved；关键调用可用到硬上限。纯函数。 */
function checkOne(check: QuotaCheck, critical: boolean): string | null {
  const ceiling = critical ? check.limitValue : check.limitValue - check.reservedValue;
  if (check.usedValue + check.amount <= ceiling) return null;
  const label = `${check.scopeKind}/${check.scopeId}/${check.dimension}`;
  return critical ? `QUOTA_HARD_LIMIT:${label}` : `QUOTA_BACKPRESSURE:${label}`;
}

/** 多维判定：任一维拒绝则整体拒绝，不做部分记账。纯函数。 */
export function quotaDecisionOf(checks: readonly QuotaCheck[], critical: boolean): QuotaDecision {
  const refusals: string[] = [];
  for (const check of checks) {
    if (!Number.isInteger(check.amount) || check.amount <= 0) refusals.push(`QUOTA_AMOUNT_INVALID:${check.scopeId}/${check.dimension}`);
    else {
      const refusal = checkOne(check, critical);
      if (refusal !== null) refusals.push(refusal);
    }
  }
  return { admitted: refusals.length === 0, refusals };
}

/** 记账：同 (scope, dimension) 累加用量，无记录时插入。 */
function chargeOne(conn: PgConnection, demand: QuotaDemand, now: string): void {
  conn.prepare(
    `INSERT INTO quota_usage(${USAGE_COLUMNS}) VALUES(?,?,?,?,?)
     ON CONFLICT(scope_kind, scope_id, dimension) DO UPDATE SET
       used_value=quota_usage.used_value+excluded.used_value, updated_at=excluded.updated_at`,
  ).run(demand.scopeKind, demand.scopeId, demand.dimension, demand.amount, now);
}

/** CR-01：demands 锁序——按 (scopeKind, scopeId, dimension) 全序排序后再补零行 + FOR UPDATE，
 *  并发 admit 的加锁顺序与调用方传参顺序无关，消除交叉持锁死锁（PG 40P01）。纯函数。 */
export const sortedQuotaDemands = (demands: readonly QuotaDemand[]): QuotaDemand[] =>
  [...demands].sort((left, right) =>
    left.scopeKind.localeCompare(right.scopeKind)
    || left.scopeId.localeCompare(right.scopeId)
    || left.dimension.localeCompare(right.dimension));

/** CR-01：PG 死锁（40P01）→ 可重试平台码 QUOTA_LOCK_RETRYABLE；其余错误原样返回 null 由
 *  调用方重抛。纯函数，便于测试。 */
export const quotaLockErrorOf = (error: unknown): PlatformError | null => {
  const code = error instanceof Error ? (error as Error & { code?: string }).code : undefined;
  return code === '40P01'
    ? new PlatformError('QUOTA_LOCK_RETRYABLE', `quota lock deadlock: ${(error as Error).message.slice(0, 200)}`)
    : null;
};

/** 多维扣减：判定与记账同一事务内完成（C-15）。每个 demand 先补插零用量行（ON CONFLICT DO
 *  NOTHING）再按行锁读用量，并发 admit 串行化：不可能同时读到同一份「未超限」各自累加。
 *  CR-01：加锁与记账一律按 sortedQuotaDemands 的全序进行，40P01 映射为 QUOTA_LOCK_RETRYABLE。 */
export function quotaAdmit(
  conn: PgConnection,
  demands: readonly QuotaDemand[],
  critical: boolean,
  now: string,
): QuotaAdmissionOutcome {
  if (demands.length === 0) return { admitted: true, refusals: [], charged: [] };
  const ordered = sortedQuotaDemands(demands);
  try {
    return conn.transaction(() => {
      const checks: QuotaCheck[] = [];
      const missing: string[] = [];
      for (const demand of ordered) {
        identifier(demand.scopeId);
        const policy = quotaPolicyGet(conn, demand.scopeKind, demand.scopeId, demand.dimension);
        if (policy === null) {
          missing.push(`QUOTA_POLICY_MISSING:${demand.scopeKind}/${demand.scopeId}/${demand.dimension}`);
          continue;
        }
        // 零行先落一行再锁读：FOR UPDATE 对不存在的行锁不住，零行兜底保证并发首扣也互斥。
        conn.prepare(
          `INSERT INTO quota_usage(${USAGE_COLUMNS}) VALUES(?,?,?,0,?)
           ON CONFLICT(scope_kind, scope_id, dimension) DO NOTHING`,
        ).run(demand.scopeKind, demand.scopeId, demand.dimension, now);
        checks.push({
          ...demand, limitValue: policy.limitValue, reservedValue: policy.reservedValue,
          usedValue: quotaUsageForUpdate(conn, demand.scopeKind, demand.scopeId, demand.dimension),
        });
      }
      if (missing.length > 0) return { admitted: false, refusals: missing, charged: [] };
      const decision = quotaDecisionOf(checks, critical);
      if (!decision.admitted) return { ...decision, charged: [] };
      for (const demand of ordered) chargeOne(conn, demand, now);
      // charged 保留调用方原始顺序，锁序不影响对外输出。
      return { admitted: true, refusals: [], charged: [...demands] };
    });
  } catch (error) {
    const mapped = quotaLockErrorOf(error);
    if (mapped === null) throw error;
    throw mapped;
  }
}

/** 行锁读单个 (scope, dimension) 的当前用量：配额判定专用，事务内调用。 */
function quotaUsageForUpdate(conn: PgConnection, scopeKind: string, scopeId: string, dimension: string): number {
  const row = conn
    .prepare('SELECT used_value FROM quota_usage WHERE scope_kind=? AND scope_id=? AND dimension=? FOR UPDATE')
    .get(scopeKind, scopeId, dimension) as { used_value: number | string } | undefined;
  return row === undefined ? 0 : Number(row.used_value);
}

/** 释放用量：完成后归还，扣到 0 为止；无记录时不写。 */
export function quotaRelease(conn: PgConnection, demands: readonly QuotaDemand[], now: string): void {
  conn.transaction(() => {
    for (const demand of demands) {
      conn.prepare(
        `UPDATE quota_usage SET used_value=CASE WHEN used_value >= ? THEN used_value - ? ELSE 0 END,updated_at=?
         WHERE scope_kind=? AND scope_id=? AND dimension=?`,
      ).run(demand.amount, demand.amount, now, demand.scopeKind, demand.scopeId, demand.dimension);
    }
  });
}

/** 公平调度：按占用率升序给出可服务顺序；全部饱和时 backpressure=true。纯函数。 */
export function fairShareOrder(candidates: readonly FairShareCandidate[]): FairShareDecision {
  const ratio = (candidate: FairShareCandidate): number =>
    candidate.limitValue <= 0 ? Number.POSITIVE_INFINITY : candidate.usedValue / candidate.limitValue;
  const order = [...candidates]
    .sort((left, right) => ratio(left) - ratio(right) || left.scopeId.localeCompare(right.scopeId))
    .map((candidate) => candidate.scopeId);
  const backpressure = candidates.length > 0
    && candidates.every((candidate) => candidate.limitValue <= 0 || candidate.usedValue >= candidate.limitValue);
  return { order, backpressure };
}
