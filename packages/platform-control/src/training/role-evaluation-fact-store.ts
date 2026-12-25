/** EL-16 真实执行事实只追加账本（W5A2）：role_evaluation_execution_facts 的写入与读取。
 *
 *  - 只 INSERT 不更新不删除；唯一约束冲突由调用层显式拒绝（ROLE_EVALUATION_FACT_CONFLICT）。
 *  - 调用方掌握事务边界：本模块不开事务、不自带重试。
 *  - 作用域严格：tenantId/projectId/preregistrationId/evaluationSetId 四项非空，读写逐项绑定。
 *  - fact_key 口径：FREEZE/SAFETY 均为批次单键 '@' 且 runId 必为 null；BIND 为
 *    JSON.stringify([sampleId, armId, attempt])（sampleId/armId 非空字符串、attempt 安全正整数；
 *    复合键由 TS 读写双核：append 与 list 解码都复算比对）；TERMINAL/SCORE 为 runId。
 *    BIND/TERMINAL/SCORE 逐 run 必填真实非空 runId。
 *  - createdAt 必须是规范 ISO-8601 UTC 毫秒时刻（new Date(v).toISOString() === v）；payload 只承载
 *    结构化标识与摘要，不写临床正文。
 *  - 读坏行拒不漏：任何一行形状/口径/作用域不符立即抛出 ROLE_EVALUATION_FACT_ROW_INVALID，
 *    绝不跳过或静默丢弃。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';

export type EvaluationFactKind = 'FREEZE' | 'BIND' | 'TERMINAL' | 'SCORE' | 'SAFETY';

export interface EvaluationFactScope {
  tenantId: string;
  projectId: string;
  preregistrationId: string;
  evaluationSetId: string;
}

export interface EvaluationFact {
  kind: EvaluationFactKind;
  key: string;
  runId: string | null;
  actorId: string;
  createdAt: string;
  payload: Record<string, unknown>;
}

export interface EvaluationFactStore {
  append(scope: EvaluationFactScope, fact: EvaluationFact): void;
  list(scope: EvaluationFactScope): EvaluationFact[];
}

const KINDS: readonly EvaluationFactKind[] = ['FREEZE', 'BIND', 'TERMINAL', 'SCORE', 'SAFETY'];
const SINGLE_KEY = '@';
const SCOPE_FIELDS = ['tenantId', 'projectId', 'preregistrationId', 'evaluationSetId'] as const;
const COLUMNS =
  'tenant_id, project_id, preregistration_id, evaluation_set_id, kind, fact_key, run_id, actor_id, created_at, payload';
const INSERT_SQL = `INSERT INTO role_evaluation_execution_facts(${COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?)`;
const SELECT_SQL = `SELECT ${COLUMNS} FROM role_evaluation_execution_facts`
  + ' WHERE tenant_id=? AND project_id=? AND preregistration_id=? AND evaluation_set_id=?'
  + ' ORDER BY created_at ASC, kind ASC, fact_key ASC';

const invalid = (detail: string): PlatformError => new PlatformError('ROLE_EVALUATION_FACT_INVALID', detail);
const rowInvalid = (detail: string): PlatformError => new PlatformError('ROLE_EVALUATION_FACT_ROW_INVALID', detail);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const nonEmptyText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** 规范 ISO-8601 UTC 毫秒时刻（如 new Date().toISOString() 的输出）；拒绝日期截断/无毫秒/非法时刻。 */
const isCanonicalIso = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.trim() !== value) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
};

/** 作用域四项必须非空；返回独立副本，避免调用方后续改动影响本次读写。 */
const checkedScope = (scope: EvaluationFactScope): EvaluationFactScope => {
  if (!isPlainRecord(scope)) throw invalid('scope 必须是对象');
  for (const field of SCOPE_FIELDS) {
    if (!nonEmptyText(scope[field])) throw invalid(`scope.${field} 必须是非空字符串`);
  }
  return {
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    preregistrationId: scope.preregistrationId,
    evaluationSetId: scope.evaluationSetId,
  };
};

/** 事实形状与口径校验：kind、key 规则、runId 规则、payload 必须为可序列化对象。 */
const checkedFact = (fact: EvaluationFact): EvaluationFact => {
  if (!isPlainRecord(fact)) throw invalid('fact 必须是对象');
  if (!KINDS.includes(fact.kind)) throw invalid(`kind 非法：${String(fact.kind)}`);
  if (!nonEmptyText(fact.key)) throw invalid('key 必须是非空字符串');
  if (!nonEmptyText(fact.actorId)) throw invalid('actorId 必须是非空字符串');
  if (!isCanonicalIso(fact.createdAt)) throw invalid('createdAt 必须是规范 ISO-8601 UTC 毫秒时刻');
  if (!isPlainRecord(fact.payload)) throw invalid('payload 必须是对象');
  const { kind, key, runId } = fact;
  let runText: string | null = null;
  if (kind === 'FREEZE' || kind === 'SAFETY') {
    if (runId !== null) throw invalid(`${kind} 为批次键，runId 必须为 null`);
  } else {
    if (!nonEmptyText(runId)) throw invalid(`${kind} 必须携带真实非空 runId`);
    runText = runId;
  }
  if (kind === 'FREEZE' || kind === 'SAFETY') {
    if (key !== SINGLE_KEY) throw invalid(`${kind} 的 key 必须是单键 '@'`);
  } else if (kind === 'TERMINAL' || kind === 'SCORE') {
    if (key !== runText) throw invalid(`${kind} 的 key 必须等于 runId`);
  } else {
    const { sampleId, armId, attempt } = fact.payload;
    if (!nonEmptyText(sampleId) || !nonEmptyText(armId)) {
      throw invalid('BIND payload.sampleId/armId 必须是非空字符串');
    }
    if (typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 1) {
      throw invalid('BIND payload.attempt 必须是安全正整数');
    }
    if (key !== JSON.stringify([sampleId, armId, attempt])) {
      throw invalid('BIND key 必须是 JSON.stringify([sampleId, armId, attempt])');
    }
  }
  try {
    if (JSON.stringify(fact.payload) === undefined) throw invalid('payload 必须可序列化为 JSON 对象');
  } catch (error) {
    if (error instanceof PlatformError) throw error;
    throw invalid('payload 必须可序列化为 JSON 对象');
  }
  return {
    kind,
    key,
    runId: runText,
    actorId: fact.actorId,
    createdAt: fact.createdAt,
    payload: fact.payload,
  };
};

/** 行解码：逐项核对作用域与列形状，任何坏行都抛错而不漏过。 */
const decodeRow = (scope: EvaluationFactScope, row: Record<string, unknown>): EvaluationFact => {
  if (!isPlainRecord(row)) throw rowInvalid('执行事实行不是对象');
  if (row.tenant_id !== scope.tenantId || row.project_id !== scope.projectId
      || row.preregistration_id !== scope.preregistrationId
      || row.evaluation_set_id !== scope.evaluationSetId) {
    throw rowInvalid('执行事实行作用域与查询不一致');
  }
  if (!KINDS.includes(row.kind as EvaluationFactKind)) {
    throw rowInvalid(`执行事实行 kind 非法：${String(row.kind)}`);
  }
  const rawRun = row.run_id;
  if (rawRun !== null && typeof rawRun !== 'string') throw rowInvalid('执行事实行 run_id 类型非法');
  if (typeof row.payload !== 'string') throw rowInvalid('执行事实行 payload 类型非法');
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    throw rowInvalid('执行事实行 payload 不是合法 JSON');
  }
  if (!isPlainRecord(payload)) throw rowInvalid('执行事实行 payload 必须是对象');
  try {
    return checkedFact({
      kind: row.kind as EvaluationFactKind,
      key: row.fact_key as string,
      runId: rawRun,
      actorId: row.actor_id as string,
      createdAt: row.created_at as string,
      payload,
    });
  } catch (error) {
    throw rowInvalid(`执行事实行口径不符：${error instanceof Error ? error.message : String(error)}`);
  }
};

/** 唯一冲突（PostgreSQL 23505）显式拒绝，其余错误原样上抛。 */
const isUniqueViolation = (error: unknown): boolean =>
  error !== null && typeof error === 'object' && (error as { code?: unknown }).code === '23505';

export function createEvaluationFactStore(db: PgConnection): EvaluationFactStore {
  return {
    append(scope, fact) {
      const checked = checkedScope(scope);
      const valid = checkedFact(fact);
      try {
        db.prepare(INSERT_SQL).run(
          checked.tenantId, checked.projectId, checked.preregistrationId, checked.evaluationSetId,
          valid.kind, valid.key, valid.runId, valid.actorId, valid.createdAt, JSON.stringify(valid.payload),
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new PlatformError(
            'ROLE_EVALUATION_FACT_CONFLICT',
            `执行事实冲突：${valid.kind} ${valid.key}`,
          );
        }
        throw error;
      }
    },
    list(scope) {
      const checked = checkedScope(scope);
      const rows = db.prepare(SELECT_SQL).all(
        checked.tenantId, checked.projectId, checked.preregistrationId, checked.evaluationSetId,
      ) as unknown;
      if (!Array.isArray(rows)) throw rowInvalid('执行事实查询未返回行数组');
      return rows.map((row) => decodeRow(checked, row));
    },
  };
}
