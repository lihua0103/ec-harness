/** EL-09/DEC2B2A 独立执行账生产读写工厂（PC 侧写入与只读解析）：explicit_decision_next_round_execution。
 *  - 账本独立性：与 explicit_decisions、explicit_decision_receipt_links、explicit_decision_next_round_authority
 *    分表；本工厂只写本表（写前仅同连接只读 explicit_decisions.run_id 核同 run），不写不查权威账当源，不接收请求自报字段，不造数值阈值、不在库内比较
 *    数值或推导改善；outcome 三态（IMPROVED/NOT_IMPROVED/INCONCLUSIVE）原样入账不筛选。
 *  - 写入入口 recordExecution(executionEventKey) 只持独立执行事件键：构造期固定四域/受信执行者/服务端
 *    时钟，以及两个构造期注入的独立读取器——真实运行终态读取器（resolveTerminal）与独立比较事实
 *    读取器（resolveComparison），按事件键分别取证。写入要求调用方持有同连接活动事务
 *    （requireActiveTransaction），且真实 app.org_id 必须等于构造域 tenantId（缺失/不符显式拒）。
 *  - 写前同连接同事务只读真实 explicit_decisions 原件：按完整四域+evidence_id 精确查 run_id
 *    （真实列），缺失/错域/畸形/与比较 run 相同一律拒写（NOT_ELIGIBLE/INVALID），零回填。
 *  - 交叉核验（缺错拒）：两份事实均为封闭键对象且逐键非空/合法；域各自等于构造四域；run/source/
 *    credential/evidenceId 两份一致；计划判据 plannedRoundId/criterionId 两份一致；时间满足
 *    完成 completedAt ≤ 观察 observedAt ≤ 记录(=可信 now) ≤ now（同刻合法、坏时间显式拒），
 *    basis_ref 非空且 basis_content_digest 为 64 位小写十六进制；observedAt 晚于可信 now 抛
 *    INVALID('observedAt.future')，其余交叉不符抛 NOT_ELIGIBLE。
 *  - 写入严格按迁移 SQL 全 17 列 INSERT ... ON CONFLICT DO NOTHING RETURNING execution_key；
 *    冲突时按同域 execution_key 精确回读：无行（execution_key 错域，或 receipt_id / source 被占用）
 *    显式 CONFLICT；有行则除 recorded_at 外全指纹（含 basis_ref/basis_content_digest 与 recorded_by）
 *    一致才幂等回原件（重试时钟前进不比重试当前记录时刻），同键异依据或异内容显式 CONFLICT；
 *    全程无 UPDATE/回填，撤回/删除由库内 append-only 守卫拒绝。
 *  - 只读 resolveExecution(executionEventKey) 仅查本表同域：缺行 undefined、库错与坏行/坏依据/坏
 *    时刻格式显式上抛不吞（ROW_INVALID）；时间窗（observed_at ≤ recorded_at 且 recorded_at ≤ 可信 now）
 *    失效返回 undefined；通过后交付精确 8 键事实（receiptId/evidenceId/runId/plannedRoundId/
 *    criterionId/outcome/observedAt/source），不回填、不查询不写入权威账。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import {
  checkedScope,
  exactKeys,
  isCanonicalIso,
  isPlainRecord,
  nonEmptyText,
  type ExplicitDecisionScope,
} from './explicit-decision-codec.js';
import { requireActiveTransaction } from './explicit-decision-receipt-link.js';
import type { NextRoundExecutionFacts } from './next-round-authority-store.js';

export const NEXT_ROUND_EXECUTION_STORE_INVALID = 'NEXT_ROUND_EXECUTION_STORE_INVALID';
export const NEXT_ROUND_EXECUTION_STORE_CONFLICT = 'NEXT_ROUND_EXECUTION_STORE_CONFLICT';
export const NEXT_ROUND_EXECUTION_STORE_NOT_ELIGIBLE = 'NEXT_ROUND_EXECUTION_STORE_NOT_ELIGIBLE';
export const NEXT_ROUND_EXECUTION_STORE_ROW_INVALID = 'NEXT_ROUND_EXECUTION_STORE_ROW_INVALID';

const invalid = (detail: string): PlatformError => new PlatformError(NEXT_ROUND_EXECUTION_STORE_INVALID, detail);
const conflict = (detail: string): PlatformError => new PlatformError(NEXT_ROUND_EXECUTION_STORE_CONFLICT, detail);
const notEligible = (detail: string): PlatformError => new PlatformError(NEXT_ROUND_EXECUTION_STORE_NOT_ELIGIBLE, detail);
const rowInvalid = (detail: string): PlatformError => new PlatformError(NEXT_ROUND_EXECUTION_STORE_ROW_INVALID, detail);

export type NextRoundExecutionOutcome = 'IMPROVED' | 'NOT_IMPROVED' | 'INCONCLUSIVE';
const OUTCOMES = ['IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE'] as const;
/** 与迁移 SQL basis_ck 同口径：64 位小写十六进制摘要。 */
const BASIS_DIGEST = /^[0-9a-f]{64}$/;

/** 独立终态事实（真实运行终态读取器按执行事件键返回）：构造期注入、只读、绝不经请求提交。 */
export interface NextRoundExecutionTerminal {
  tenantId: string;
  projectId: string;
  orgId: string;
  regionId: string;
  runId: string;
  source: string;
  credential: string;
  evidenceId: string;
  plannedRoundId: string;
  criterionId: string;
  completedAt: string;
}

const TERMINAL_KEYS = [
  'tenantId', 'projectId', 'orgId', 'regionId', 'runId', 'source', 'credential', 'evidenceId',
  'plannedRoundId', 'criterionId', 'completedAt',
] as const;

/** 独立比较事实（独立比较事实读取器按执行事件键返回）：含判定依据引用与摘要锚定。 */
export interface NextRoundExecutionComparison {
  tenantId: string;
  projectId: string;
  orgId: string;
  regionId: string;
  runId: string;
  source: string;
  credential: string;
  evidenceId: string;
  receiptId: string;
  plannedRoundId: string;
  criterionId: string;
  outcome: NextRoundExecutionOutcome;
  observedAt: string;
  basisRef: string;
  basisContentDigest: string;
}

const COMPARISON_KEYS = [
  'tenantId', 'projectId', 'orgId', 'regionId', 'runId', 'source', 'credential', 'evidenceId',
  'receiptId', 'plannedRoundId', 'criterionId', 'outcome', 'observedAt', 'basisRef', 'basisContentDigest',
] as const;

/** 执行账完整逻辑记录（不含审计元数据 recorded_at/recorded_by）。 */
export interface NextRoundExecutionRecord {
  executionKey: string;
  receiptId: string;
  evidenceId: string;
  projectId: string;
  orgId: string;
  regionId: string;
  runId: string;
  source: string;
  plannedRoundId: string;
  criterionId: string;
  outcome: NextRoundExecutionOutcome;
  observedAt: string;
  basisRef: string;
  basisContentDigest: string;
}

/** 审计元数据：入库时由服务端时钟与受信执行者生成，重放采信原行不比较重试时刻。 */
export interface NextRoundExecutionMetadata {
  recordedAt: string;
  recordedBy: string;
}

export interface NextRoundExecutionStoreDeps {
  db: PgConnection;
  /** 构造期固定四域（非空封闭）；全部读写限定该域，无跨域查询。 */
  scope: ExplicitDecisionScope;
  /** 受信执行者（recorded_by 审计元数据）。 */
  actorId: string;
  /** 服务端时钟（规范 UTC ISO）。 */
  now: () => string;
  /** 真实运行终态读取器：按独立执行事件键取证；未解析（未知键）返回 undefined 一律拒写。 */
  resolveTerminal: (executionEventKey: string) => NextRoundExecutionTerminal | undefined;
  /** 独立比较事实读取器：按独立执行事件键取证；未解析（未知键）返回 undefined 一律拒写。 */
  resolveComparison: (executionEventKey: string) => NextRoundExecutionComparison | undefined;
}

export interface NextRoundExecutionStore {
  /** 执行端记录入口：只收独立执行事件键，由两个构造期固定读取器交叉取证后入账。 */
  recordExecution(executionEventKey: string): { record: NextRoundExecutionRecord; duplicate: boolean };
  /** 独立只读解析：仅查本表同域，交付精确 8 键独立执行事实；缺行 undefined，异常不吞。 */
  resolveExecution(executionEventKey: string): NextRoundExecutionFacts | undefined;
}

const EXECUTION_COLUMN_LIST = [
  'execution_key', 'receipt_id', 'evidence_id', 'project_id', 'org_id', 'region_id', 'run_id', 'source',
  'planned_round_id', 'criterion_id', 'outcome', 'observed_at', 'basis_ref', 'basis_content_digest',
  'tenant_id', 'recorded_at', 'recorded_by',
];
const EXECUTION_COLUMNS = EXECUTION_COLUMN_LIST.join(', ');
const placeholders = (count: number): string => Array.from({ length: count }, () => '?').join(',');

const INSERT_EXECUTION_SQL = `INSERT INTO explicit_decision_next_round_execution(${EXECUTION_COLUMNS}) VALUES(${placeholders(EXECUTION_COLUMN_LIST.length)}) ON CONFLICT DO NOTHING RETURNING execution_key`;
const SELECT_EXECUTION_SQL = `SELECT ${EXECUTION_COLUMNS} FROM explicit_decision_next_round_execution WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND execution_key=?`;
const SELECT_APP_ORG_SQL = "SELECT current_setting('app.org_id', true) AS org_id";
const SELECT_DECISION_RUN_SQL = 'SELECT run_id FROM explicit_decisions WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND evidence_id=?';

const firstRow = (
  db: PgConnection,
  sql: string,
  params: unknown[],
): Record<string, unknown> | undefined => {
  const row = db.prepare(sql).get(...params);
  if (row === undefined || row === null) return undefined;
  if (typeof row !== 'object' || Array.isArray(row)) throw rowInvalid('查询返回行不是对象');
  return row as Record<string, unknown>;
};

const rowIdent = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !nonEmptyText(value)) throw rowInvalid(`列 ${field} 标识非法`);
  return value;
};

const rowText = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw rowInvalid(`列 ${field} 类型非法`);
  return value;
};

const parseTerminalFacts = (value: unknown): NextRoundExecutionTerminal => {
  if (!isPlainRecord(value)) throw invalid('terminal');
  if (!exactKeys(value, TERMINAL_KEYS)) throw invalid('terminal.keys');
  for (const field of [
    'tenantId', 'projectId', 'orgId', 'regionId', 'runId', 'source', 'credential', 'evidenceId',
    'plannedRoundId', 'criterionId',
  ] as const) {
    if (!nonEmptyText(value[field])) throw invalid(`terminal.${field}`);
  }
  if (!isCanonicalIso(value.completedAt)) throw invalid('terminal.completedAt');
  return value as unknown as NextRoundExecutionTerminal;
};

const parseComparisonFacts = (value: unknown): NextRoundExecutionComparison => {
  if (!isPlainRecord(value)) throw invalid('comparison');
  if (!exactKeys(value, COMPARISON_KEYS)) throw invalid('comparison.keys');
  for (const field of [
    'tenantId', 'projectId', 'orgId', 'regionId', 'runId', 'source', 'credential', 'evidenceId',
    'receiptId', 'plannedRoundId', 'criterionId',
  ] as const) {
    if (!nonEmptyText(value[field])) throw invalid(`comparison.${field}`);
  }
  if (!(OUTCOMES as readonly unknown[]).includes(value.outcome)) throw invalid('comparison.outcome');
  if (!isCanonicalIso(value.observedAt)) throw invalid('comparison.observedAt');
  if (!nonEmptyText(value.basisRef)) throw invalid('comparison.basisRef');
  if (typeof value.basisContentDigest !== 'string' || !BASIS_DIGEST.test(value.basisContentDigest)) {
    throw invalid('comparison.basisContentDigest');
  }
  return value as unknown as NextRoundExecutionComparison;
};

/** 交叉核验：域、run/source/credential/evidenceId、判据、完成/观察时间窗；返回失效原因，null 为通过。 */
const crossInvalidReason = (
  terminal: NextRoundExecutionTerminal,
  comparison: NextRoundExecutionComparison,
  scope: ExplicitDecisionScope,
  now: string,
): string | null => {
  if (terminal.tenantId !== scope.tenantId || terminal.projectId !== scope.projectId
    || terminal.orgId !== scope.orgId || terminal.regionId !== scope.regionId) return 'terminal.scope';
  if (comparison.tenantId !== scope.tenantId || comparison.projectId !== scope.projectId
    || comparison.orgId !== scope.orgId || comparison.regionId !== scope.regionId) return 'comparison.scope';
  if (terminal.runId !== comparison.runId) return 'execution.runId.mismatch';
  if (terminal.source !== comparison.source) return 'execution.source.mismatch';
  if (terminal.credential !== comparison.credential) return 'execution.credential.mismatch';
  if (terminal.evidenceId !== comparison.evidenceId) return 'execution.evidenceId.mismatch';
  if (terminal.plannedRoundId !== comparison.plannedRoundId
    || terminal.criterionId !== comparison.criterionId) return 'plan.criterion.mismatch';
  if (Date.parse(terminal.completedAt) > Date.parse(comparison.observedAt)) return 'completedAt.after.observedAt';
  if (Date.parse(comparison.observedAt) > Date.parse(now)) return 'observedAt.future';
  return null;
};

const decodeExecutionRow = (
  scope: ExplicitDecisionScope,
  row: Record<string, unknown>,
): { record: NextRoundExecutionRecord; metadata: NextRoundExecutionMetadata } => {
  try {
    if (!isPlainRecord(row)) throw rowInvalid('执行账行不是对象');
    if (row.tenant_id !== scope.tenantId || row.project_id !== scope.projectId
      || row.org_id !== scope.orgId || row.region_id !== scope.regionId) {
      throw rowInvalid('执行账行作用域与查询不一致');
    }
    const outcomeRaw = rowText(row.outcome, 'outcome');
    if (!(OUTCOMES as readonly unknown[]).includes(outcomeRaw)) throw rowInvalid('执行账行 outcome 非法');
    const observedAt = rowText(row.observed_at, 'observed_at');
    if (!isCanonicalIso(observedAt)) throw rowInvalid('执行账行 observed_at 非规范时刻');
    const recordedAt = rowText(row.recorded_at, 'recorded_at');
    if (!isCanonicalIso(recordedAt)) throw rowInvalid('执行账行 recorded_at 非规范时刻');
    const basisRef = rowIdent(row.basis_ref, 'basis_ref');
    const basisDigest = rowText(row.basis_content_digest, 'basis_content_digest');
    if (!BASIS_DIGEST.test(basisDigest)) throw rowInvalid('执行账行 basis_content_digest 非规范摘要');
    const record: NextRoundExecutionRecord = {
      executionKey: rowIdent(row.execution_key, 'execution_key'),
      receiptId: rowIdent(row.receipt_id, 'receipt_id'),
      evidenceId: rowIdent(row.evidence_id, 'evidence_id'),
      projectId: scope.projectId,
      orgId: scope.orgId,
      regionId: scope.regionId,
      runId: rowIdent(row.run_id, 'run_id'),
      source: rowIdent(row.source, 'source'),
      plannedRoundId: rowIdent(row.planned_round_id, 'planned_round_id'),
      criterionId: rowIdent(row.criterion_id, 'criterion_id'),
      outcome: outcomeRaw as NextRoundExecutionOutcome,
      observedAt,
      basisRef,
      basisContentDigest: basisDigest,
    };
    const metadata: NextRoundExecutionMetadata = {
      recordedAt,
      recordedBy: rowIdent(row.recorded_by, 'recorded_by'),
    };
    return { record, metadata };
  } catch (error) {
    if (error instanceof PlatformError && error.code === NEXT_ROUND_EXECUTION_STORE_ROW_INVALID) throw error;
    throw rowInvalid(`执行账行口径不符：${error instanceof Error ? error.message : String(error)}`);
  }
};

/** 同键全指纹核：除 recorded_at 外逐列一致（含 basis_ref/basis_content_digest 与 recorded_by）。 */
const sameFingerprint = (
  held: NextRoundExecutionRecord,
  rebuilt: NextRoundExecutionRecord,
  heldMetadata: NextRoundExecutionMetadata,
  rebuiltMetadata: NextRoundExecutionMetadata,
): boolean =>
  held.executionKey === rebuilt.executionKey
  && held.receiptId === rebuilt.receiptId
  && held.evidenceId === rebuilt.evidenceId
  && held.projectId === rebuilt.projectId
  && held.orgId === rebuilt.orgId
  && held.regionId === rebuilt.regionId
  && held.runId === rebuilt.runId
  && held.source === rebuilt.source
  && held.plannedRoundId === rebuilt.plannedRoundId
  && held.criterionId === rebuilt.criterionId
  && held.outcome === rebuilt.outcome
  && held.observedAt === rebuilt.observedAt
  && held.basisRef === rebuilt.basisRef
  && held.basisContentDigest === rebuilt.basisContentDigest
  && heldMetadata.recordedBy === rebuiltMetadata.recordedBy;

/** 内部受信独立执行工厂：不新增公开写口；调用方仅持有独立执行事件键。 */
export function createNextRoundExecutionStore(deps: NextRoundExecutionStoreDeps): NextRoundExecutionStore {
  const db = deps.db;
  const scope = checkedScope(deps.scope);
  if (!nonEmptyText(deps.actorId)) throw invalid('actorId');
  if (typeof deps.now !== 'function') throw invalid('now');
  if (typeof deps.resolveTerminal !== 'function') throw invalid('resolveTerminal');
  if (typeof deps.resolveComparison !== 'function') throw invalid('resolveComparison');
  const scopeParams = [scope.tenantId, scope.projectId, scope.orgId, scope.regionId];

  const executionParams = (record: NextRoundExecutionRecord, metadata: NextRoundExecutionMetadata): unknown[] => [
    record.executionKey, record.receiptId, record.evidenceId, record.projectId, record.orgId, record.regionId,
    record.runId, record.source, record.plannedRoundId, record.criterionId, record.outcome, record.observedAt,
    record.basisRef, record.basisContentDigest, scope.tenantId, metadata.recordedAt, metadata.recordedBy,
  ];

  /** 可信时钟：必须规范 UTC ISO，坏时间显式拒。 */
  const trustedNow = (): string => {
    const value = deps.now();
    if (!isCanonicalIso(value)) throw invalid('now');
    return value;
  };

  /** 真实租户上下文：本事务 app.org_id 必须等于构造域 tenantId（缺失/不符显式拒）。 */
  const assertAppOrgTenant = (): void => {
    const row = firstRow(db, SELECT_APP_ORG_SQL, []);
    const current = row === undefined ? null : nonEmptyText(row.org_id) ? String(row.org_id) : null;
    if (current !== scope.tenantId) throw invalid('app.org_id');
  };

  /** 写入：同连接事务 → 核 app.org_id → 两独立读取器按键取证 → 封闭/交叉/时间/依据核 →
   *  同连接四域+evidence_id 只读真实决策 run_id（缺失/错域/畸形/同run 拒）→
   *  17 列 ON CONFLICT DO NOTHING INSERT → 冲突按同域 execution_key 精确回读全指纹核；
   *  错域/回执/来源占用与同键异依据一律显式冲突，零回填。 */
  const recordExecution = (executionEventKeyInput: string): { record: NextRoundExecutionRecord; duplicate: boolean } => {
    if (!nonEmptyText(executionEventKeyInput)) throw invalid('executionEventKey');
    requireActiveTransaction(db, 'recordNextRoundExecution');
    assertAppOrgTenant();
    const terminalRaw: unknown = deps.resolveTerminal(executionEventKeyInput);
    if (terminalRaw === undefined) throw invalid('terminal.unresolved');
    const terminal = parseTerminalFacts(terminalRaw);
    const comparisonRaw: unknown = deps.resolveComparison(executionEventKeyInput);
    if (comparisonRaw === undefined) throw invalid('comparison.unresolved');
    const comparison = parseComparisonFacts(comparisonRaw);
    const now = trustedNow();
    const reason = crossInvalidReason(terminal, comparison, scope, now);
    if (reason !== null) {
      if (reason === 'observedAt.future') throw invalid(reason);
      throw notEligible(reason);
    }
    // 写前同连接四域+evidence_id 只读真实决策原件 run_id：缺失/错域/畸形/同run 一律拒写。
    const decisionRow = firstRow(db, SELECT_DECISION_RUN_SQL, [...scopeParams, comparison.evidenceId]);
    if (decisionRow === undefined) throw notEligible('decision.missing');
    const decisionRunId: unknown = decisionRow.run_id;
    if (!nonEmptyText(decisionRunId)) throw invalid('decision.runId');
    if (decisionRunId === comparison.runId) throw notEligible('execution.runId.same');
    const record: NextRoundExecutionRecord = {
      executionKey: executionEventKeyInput,
      receiptId: comparison.receiptId,
      evidenceId: comparison.evidenceId,
      projectId: scope.projectId,
      orgId: scope.orgId,
      regionId: scope.regionId,
      runId: comparison.runId,
      source: comparison.source,
      plannedRoundId: comparison.plannedRoundId,
      criterionId: comparison.criterionId,
      outcome: comparison.outcome,
      observedAt: comparison.observedAt,
      basisRef: comparison.basisRef,
      basisContentDigest: comparison.basisContentDigest,
    };
    const metadata: NextRoundExecutionMetadata = { recordedAt: now, recordedBy: deps.actorId };
    const inserted = firstRow(db, INSERT_EXECUTION_SQL, executionParams(record, metadata));
    if (inserted !== undefined) return { record, duplicate: false };
    const existingRow = firstRow(db, SELECT_EXECUTION_SQL, [...scopeParams, record.executionKey]);
    if (existingRow === undefined) {
      throw conflict(`执行账唯一冲突（执行键未在本域命中，含错域/回执/来源占用）：${record.executionKey}`);
    }
    const held = decodeExecutionRow(scope, existingRow);
    if (!sameFingerprint(held.record, record, held.metadata, metadata)) {
      throw conflict(`同键执行内容冲突：${record.executionKey}`);
    }
    return { record: held.record, duplicate: true };
  };

  /** 独立只读解析：仅查本表同域；缺行 undefined；坏行/坏依据/坏时刻格式显式抛不吞；
   *  时间窗（observed_at ≤ recorded_at ≤ 可信 now）失效返回 undefined；交付精确 8 键。 */
  const resolveExecution = (executionEventKeyInput: string): NextRoundExecutionFacts | undefined => {
    if (!nonEmptyText(executionEventKeyInput)) throw invalid('executionEventKey');
    const row = firstRow(db, SELECT_EXECUTION_SQL, [...scopeParams, executionEventKeyInput]);
    if (row === undefined) return undefined;
    const { record, metadata } = decodeExecutionRow(scope, row);
    if (record.executionKey !== executionEventKeyInput) throw rowInvalid('execution_key');
    const now = trustedNow();
    if (Date.parse(record.observedAt) > Date.parse(metadata.recordedAt)) return undefined;
    if (Date.parse(metadata.recordedAt) > Date.parse(now)) return undefined;
    if (Date.parse(record.observedAt) > Date.parse(now)) return undefined;
    return {
      receiptId: record.receiptId,
      evidenceId: record.evidenceId,
      runId: record.runId,
      plannedRoundId: record.plannedRoundId,
      criterionId: record.criterionId,
      outcome: record.outcome,
      observedAt: record.observedAt,
      source: record.source,
    };
  };

  return { recordExecution, resolveExecution };
}
