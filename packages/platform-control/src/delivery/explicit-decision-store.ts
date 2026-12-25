/** EL-09/DEC1A 普通决策显式账存储（PC 侧）：explicit_decisions / explicit_decision_outbox 读写，
 *  并委托 explicit-decision-receipt-link 处理签发绑定。契约/编解码见 explicit-decision-codec.ts。
 *
 *  - 所有查重、重放、锁读取与写入限定四域（tenant/project/org/region）；无跨域查询，不泄露他域存在性。
 *  - 写路径不靠 23505 后重读：唯一冲突用 INSERT ... ON CONFLICT DO NOTHING RETURNING 判定，未插入再在
 *    同域内按键查原行比对指纹（同内容回原件、异内容拒、无法归类一律泛化冲突）。
 *  - 写路径要求调用方持有事务（requireActiveTransaction，PgConnection.transactionDepth ≥ 1），本模块
 *    不自开事务；抛出错误由调用方事务回滚，保证决策与独立 PENDING outbox 原子成对。
 *  - 撤回锁原件（同域 FOR UPDATE）后另插 RETRACTED 行并以同域复合 FK 指向原件；原件决策值不改。
 *  - 出站按域读取、按事件号确认（事务内，ack 时刻不得早于事件创建时刻，重复确认幂等）。
 *  - 签发绑定必须与签发共用同连接同事务（见 explicit-decision-receipt-link.ts）。 */
import { createHash } from 'node:crypto';
import type { PgConnection } from '../pg/pg-connection.js';
import {
  checkedScope,
  conflict,
  decodeDecisionRow,
  decodeOutboxRow,
  decisionParams,
  exactKeys,
  explicitDecisionFingerprint,
  explicitDecisionOutboxIdOf,
  EXPLICIT_DECISION_EVENT_RECORDED,
  EXPLICIT_DECISION_EVENT_RETRACTED,
  invalid,
  isCanonicalIso,
  isPlainRecord,
  nonEmptyText,
  notFound,
  OUTBOX_COLUMN_LIST,
  parseDecisionInput,
  parseRetractInput,
  resolveDecisionTrusted,
  retractionRecordOf,
  rowInvalid,
  DECISION_COLUMN_LIST,
  type ExplicitDecisionInput,
  type ExplicitDecisionOutboxEvent,
  type ExplicitDecisionOutboxEventType,
  type ExplicitDecisionRecord,
  type ExplicitDecisionScope,
  type ExplicitDecisionTrusted,
  type ParsedRetract,
  type RetractExplicitDecisionInput,
} from './explicit-decision-codec.js';
import {
  bindExplicitDecisionReceipt,
  getExplicitDecisionReceiptLink,
  requireActiveTransaction,
  type BindExplicitDecisionReceiptInput,
  type ExplicitDecisionReceiptLink,
} from './explicit-decision-receipt-link.js';
import { assertExplicitDecisionDelivery } from './explicit-decision-transport.js';

// 兼容旧导出面：调用方从本模块导入类型/常量/指纹/事件号均保持不变。
export * from './explicit-decision-codec.js';
export {
  bindExplicitDecisionReceipt,
  getExplicitDecisionReceiptLink,
  requireActiveTransaction,
  type BindExplicitDecisionReceiptInput,
  type ExplicitDecisionReceiptLink,
} from './explicit-decision-receipt-link.js';

export interface ExplicitDecisionStore {
  appendDecision(
    scope: ExplicitDecisionScope,
    input: ExplicitDecisionInput,
    trusted: ExplicitDecisionTrusted,
  ): { record: ExplicitDecisionRecord; duplicate: boolean };
  retractDecision(
    scope: ExplicitDecisionScope,
    input: RetractExplicitDecisionInput,
    trusted: ExplicitDecisionTrusted,
  ): { record: ExplicitDecisionRecord; duplicate: boolean };
  appendServerDecision(
    scope: ExplicitDecisionScope,
    input: ServerExplicitDecisionAppendInput,
    trusted: ExplicitDecisionTrusted,
  ): { record: ExplicitDecisionRecord; duplicate: boolean };
  retractServerDecision(
    scope: ExplicitDecisionScope,
    input: ServerExplicitDecisionRetractInput,
    trusted: ExplicitDecisionTrusted,
  ): { record: ExplicitDecisionRecord; duplicate: boolean };
  getDecision(scope: ExplicitDecisionScope, evidenceId: string): ExplicitDecisionRecord | undefined;
  listDecisions(scope: ExplicitDecisionScope): ExplicitDecisionRecord[];
  isRetracted(scope: ExplicitDecisionScope, evidenceId: string): boolean;
  listPendingOutbox(scope: ExplicitDecisionScope): ExplicitDecisionOutboxEvent[];
  acknowledgeOutbox(
    scope: ExplicitDecisionScope,
    outboxEventId: string,
    acknowledgedAt: string,
  ): { event: ExplicitDecisionOutboxEvent; duplicate: boolean };
  /** DEC1C4B1A 持久事件读层：同事务锁内按四域+事件号重核真实出站事件与同域决策原件
   *  （只读取证，无回填，不改 ACK 语义，不收主体或快照）。撤回事件另核被撤回原件
   *  与父 recorded 已 DELIVERED——缺父/损坏/错绑显式冲突，父未确认不放行。 */
  getOutboxEvent(
    scope: ExplicitDecisionScope,
    outboxEventId: string,
  ): ExplicitDecisionOutboxSnapshot;
  bindReceipt(
    scope: ExplicitDecisionScope,
    input: BindExplicitDecisionReceiptInput,
    trusted: { actorId: string },
  ): { link: ExplicitDecisionReceiptLink; duplicate: boolean };
  getReceiptLinkByEvidence(
    scope: ExplicitDecisionScope,
    evidenceId: string,
  ): ExplicitDecisionReceiptLink | undefined;
}

/** DEC1C1 服务端普通写入输入：外部仅提交业务字段；evidenceId/observedAt/sourceEventId/state/
 *  correctionId 一律不得由外部提交，出现即拒（封闭键校验）。 */
export interface ServerExplicitDecisionAppendInput {
  schemaVersion: string;
  idempotencyKey: string;
  runId: string;
  projectId: string;
  scenarioId: string;
  target: unknown;
  knowledgeRef: unknown;
  decision: unknown;
  reasonCode: unknown;
  rationale: unknown;
  nextRoundCheck: unknown;
  usageEvents: unknown;
}

/** DEC1C1 服务端撤回输入：不收 evidenceId/observedAt/sourceEventId/correctionId。 */
export interface ServerExplicitDecisionRetractInput {
  idempotencyKey: string;
  retractsEvidenceId: string;
  rationale?: string;
}

/** DEC1C4B1A 持久事件读层快照：出站事件 + 同域真实决策原件（与出站幂等键/payload 逐字核对
 *  一致后才返回）。仅撤回事件另附 retracts：被撤回原件与其父 recorded 出站事件（必须已
 *  DELIVERED）。只读结构，不含任何回填或主体声明。 */
export interface ExplicitDecisionOutboxSnapshot {
  event: ExplicitDecisionOutboxEvent;
  record: ExplicitDecisionRecord;
  retracts?: { record: ExplicitDecisionRecord; parentEvent: ExplicitDecisionOutboxEvent };
}

const SERVER_APPEND_INPUT_REQUIRED = [
  'schemaVersion', 'idempotencyKey', 'runId', 'projectId', 'scenarioId',
  'target', 'knowledgeRef', 'decision', 'reasonCode', 'rationale', 'nextRoundCheck', 'usageEvents',
] as const;
const SERVER_RETRACT_INPUT_REQUIRED = ['idempotencyKey', 'retractsEvidenceId'] as const;
const SERVER_RETRACT_INPUT_OPTIONAL = ['rationale'] as const;

/** 独立命名空间的确定性服务端 ID：SHA-256(命名空间 ⊕ 四域 ⊕ idempotencyKey)。
 *  同域同键必派生同号（重放可核原服务端 ID），跨域、跨通道（普通写入与撤回）互不撞号。 */
const SERVER_ID_NAMESPACES = {
  appendEvidence: 'explicit-decision-server-append',
  retractEvidence: 'explicit-decision-server-retract',
  sourceEvent: 'explicit-decision-server-source',
} as const;

const serverScopedIdOf = (
  namespace: string,
  scope: ExplicitDecisionScope,
  idempotencyKey: string,
): string => `${namespace}:${createHash('sha256').update(
  [namespace, scope.tenantId, scope.projectId, scope.orgId, scope.regionId, idempotencyKey].join('\u0000'),
).digest('hex')}`;

const parseServerAppendInput = (input: unknown): ServerExplicitDecisionAppendInput => {
  if (!isPlainRecord(input)) throw invalid('serverInput');
  if (!exactKeys(input, SERVER_APPEND_INPUT_REQUIRED)) throw invalid('serverInput.keys');
  for (const field of ['schemaVersion', 'idempotencyKey', 'runId', 'projectId', 'scenarioId'] as const) {
    if (!nonEmptyText(input[field])) throw invalid(`serverInput.${field}`);
  }
  return input as unknown as ServerExplicitDecisionAppendInput;
};

const parseServerRetractInput = (input: unknown): ServerExplicitDecisionRetractInput => {
  if (!isPlainRecord(input)) throw invalid('serverInput');
  if (!exactKeys(input, SERVER_RETRACT_INPUT_REQUIRED, SERVER_RETRACT_INPUT_OPTIONAL)) throw invalid('serverInput.keys');
  if (!nonEmptyText(input.idempotencyKey) || !nonEmptyText(input.retractsEvidenceId)) throw invalid('serverInput.keys');
  if (input.rationale !== undefined && typeof input.rationale !== 'string') throw invalid('serverInput.rationale');
  return input as unknown as ServerExplicitDecisionRetractInput;
};

/** DEC1C1R 服务端专属出站事件号：SHA-256(前缀 ⊕ 四域 ⊕ idempotencyKey ⊕ 事件型别)。
 *  前缀与旧固定前缀 `explicit-decision-outbox:`（codec explicitDecisionOutboxIdOf）值域不交，
 *  旧通道（append/retract 经 explicitDecisionOutboxIdOf 写出站）不可能产出新式号——历史同形
 *  预占行不可能持新式 outbox，构成不依赖密钥的来源标志。 */
const SERVER_OUTBOX_ID_PREFIX = 'explicit-decision-server-outbox';

const serverOutboxIdOf = (
  scope: ExplicitDecisionScope,
  idempotencyKey: string,
  eventType: ExplicitDecisionOutboxEventType,
): string => `${SERVER_OUTBOX_ID_PREFIX}:${createHash('sha256').update(
  [SERVER_OUTBOX_ID_PREFIX, scope.tenantId, scope.projectId, scope.orgId, scope.regionId, idempotencyKey, eventType].join('\u0000'),
).digest('hex')}`;

/** DEC1C1R 保留命名空间守卫：旧通道（append/retract）一律拒收服务端专属前缀的
 *  evidenceId/sourceEventId，杜绝旧通道预占 server 命名空间伪装重放或顶替新通道行。 */
const RESERVED_SERVER_ID_PREFIXES = [
  SERVER_ID_NAMESPACES.appendEvidence, SERVER_ID_NAMESPACES.retractEvidence, SERVER_ID_NAMESPACES.sourceEvent,
] as const;

const rejectReservedServerId = (value: string, field: string): void => {
  for (const prefix of RESERVED_SERVER_ID_PREFIXES) {
    if (value.startsWith(prefix)) throw invalid(`${field}.reserved-namespace`);
  }
};

/** DEC1C4B2AR2 结构化等待标记：仅真实父 recorded 存在且未 DELIVERED 的冲突错误携带该字段
 *  （explicitDecisionWait + EXPLICIT_DECISION_CONFLICT 码）；信封只按字段识别 wait，不做文案匹配，
 *  notFound/其余冲突含标记文案一律原样上抛。 */
export const EXPLICIT_DECISION_PARENT_WAIT_MARKER = 'retract-parent-not-delivered';

const retractParentPending = (parentId: string): ReturnType<typeof conflict> => {
  const error = conflict(`撤回父事件未确认：${parentId}`) as ReturnType<typeof conflict> & {
    explicitDecisionWait?: string;
  };
  error.explicitDecisionWait = EXPLICIT_DECISION_PARENT_WAIT_MARKER;
  return error;
};

const placeholders = (columns: readonly string[]): string => columns.map(() => '?').join(',');
const DECISION_COLUMNS = DECISION_COLUMN_LIST.join(', ');
const OUTBOX_COLUMNS = OUTBOX_COLUMN_LIST.join(', ');

const INSERT_DECISION_SQL = `INSERT INTO explicit_decisions(${DECISION_COLUMNS}) VALUES(${placeholders(DECISION_COLUMN_LIST)}) ON CONFLICT DO NOTHING RETURNING evidence_id`;
const SELECT_BY_KEY_SQL = `SELECT ${DECISION_COLUMNS} FROM explicit_decisions WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND idempotency_key=?`;
const SELECT_BY_EVIDENCE_SQL = `SELECT ${DECISION_COLUMNS} FROM explicit_decisions WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND evidence_id=?`;
const SELECT_BY_EVIDENCE_LOCK_SQL = `${SELECT_BY_EVIDENCE_SQL} FOR UPDATE`;
const EXISTS_RETRACTION_SQL = `SELECT 1 AS present FROM explicit_decisions WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND retracts_evidence_id=? AND state='RETRACTED'`;
const LIST_DECISIONS_SQL = `SELECT ${DECISION_COLUMNS} FROM explicit_decisions WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? ORDER BY observed_at ASC, evidence_id ASC`;

const INSERT_OUTBOX_SQL = `INSERT INTO explicit_decision_outbox(${OUTBOX_COLUMNS}) VALUES(${placeholders(OUTBOX_COLUMN_LIST)}) ON CONFLICT DO NOTHING RETURNING outbox_event_id`;
const SELECT_OUTBOX_BY_EVIDENCE_SQL = `SELECT ${OUTBOX_COLUMNS} FROM explicit_decision_outbox WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND evidence_id=? AND event_type=?`;
const SELECT_OUTBOX_BY_EVIDENCE_LOCK_SQL = `${SELECT_OUTBOX_BY_EVIDENCE_SQL} FOR UPDATE`;
const LIST_PENDING_OUTBOX_SQL = `SELECT ${OUTBOX_COLUMNS} FROM explicit_decision_outbox WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND state='PENDING' ORDER BY created_at ASC, outbox_event_id ASC`;
const SELECT_OUTBOX_LOCK_SQL = `SELECT ${OUTBOX_COLUMNS} FROM explicit_decision_outbox WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND outbox_event_id=? FOR UPDATE`;
const SELECT_OUTBOX_SQL = `SELECT ${OUTBOX_COLUMNS} FROM explicit_decision_outbox WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND outbox_event_id=?`;
const ACK_OUTBOX_SQL = `UPDATE explicit_decision_outbox SET state='DELIVERED', delivered_at=? WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND outbox_event_id=? AND state='PENDING'`;

const requireStoreTransaction = (db: PgConnection, operation: string): void =>
  requireActiveTransaction(db, `explicit-decision:${operation}`);

/** 构造普通决策显式账存储（沿用既有 PgConnection；调用方须持有事务，本模块不自开事务）。 */
export function createExplicitDecisionStore(db: PgConnection): ExplicitDecisionStore {
  const firstRow = (sql: string, params: unknown[]): Record<string, unknown> | undefined => {
    const row = db.prepare(sql).get(...params);
    if (row === undefined || row === null) return undefined;
    if (typeof row !== 'object' || Array.isArray(row)) throw rowInvalid('row:shape');
    return row as Record<string, unknown>;
  };
  const allRows = (sql: string, params: unknown[]): Record<string, unknown>[] => {
    const rows = db.prepare(sql).all(...params) as unknown;
    if (!Array.isArray(rows)) throw rowInvalid('rows:shape');
    return rows as Record<string, unknown>[];
  };
  const scopeParams = (scope: ExplicitDecisionScope): [string, string, string, string] => [
    scope.tenantId, scope.projectId, scope.orgId, scope.regionId,
  ];

  const outboxParams = (
    scope: ExplicitDecisionScope,
    record: ExplicitDecisionRecord,
    eventType: ExplicitDecisionOutboxEventType,
    createdAt: string,
  ): unknown[] => [
    explicitDecisionOutboxIdOf(record.evidenceId), scope.tenantId, scope.projectId, scope.orgId, scope.regionId,
    record.evidenceId, eventType, record.idempotencyKey, JSON.stringify(record), 'PENDING', createdAt, null,
  ];

  /** 同事务写独立 PENDING outbox；唯一冲突时在同域内按 (evidence_id,event_type) 核对同内容重放。 */
  const appendOutbox = (
    scope: ExplicitDecisionScope,
    record: ExplicitDecisionRecord,
    eventType: ExplicitDecisionOutboxEventType,
    createdAt: string,
  ): void => {
    const inserted = firstRow(INSERT_OUTBOX_SQL, outboxParams(scope, record, eventType, createdAt));
    if (inserted !== undefined) return;
    const existingRow = firstRow(SELECT_OUTBOX_BY_EVIDENCE_SQL, [...scopeParams(scope), record.evidenceId, eventType]);
    if (existingRow === undefined) throw conflict(`出站事件唯一冲突：${record.evidenceId}`);
    const existing = decodeOutboxRow(scope, existingRow);
    if (existing.idempotencyKey !== record.idempotencyKey || existing.payload !== JSON.stringify(record)) {
      throw conflict(`出站事件内容冲突：${record.evidenceId}`);
    }
  };

  /** 同域读撤回行指向的原件证据（缺行/非撤回/缺引用一律冲突，不跨域混认）。 */
  const retractionParentOf = (scope: ExplicitDecisionScope, evidenceId: string): string => {
    const row = firstRow(SELECT_BY_EVIDENCE_SQL, [...scopeParams(scope), evidenceId]);
    if (row === undefined) throw conflict(`撤回决策不存在：${evidenceId}`);
    const record = decodeDecisionRow(scope, row);
    if (record.state !== 'RETRACTED' || record.retractsEvidenceId === undefined) {
      throw conflict(`撤回决策缺少原件引用：${evidenceId}`);
    }
    return record.retractsEvidenceId;
  };

  /** 同域读原件 recorded 出站事件；可加锁（真实父行存在并串行化），缺行/错型返回 undefined。 */
  const recordedOutboxOf = (
    scope: ExplicitDecisionScope,
    evidenceId: string,
    lock: boolean,
  ): ExplicitDecisionOutboxEvent | undefined => {
    const sql = lock ? SELECT_OUTBOX_BY_EVIDENCE_LOCK_SQL : SELECT_OUTBOX_BY_EVIDENCE_SQL;
    const row = firstRow(sql, [...scopeParams(scope), evidenceId, EXPLICIT_DECISION_EVENT_RECORDED]);
    if (row === undefined) return undefined;
    const event = decodeOutboxRow(scope, row);
    return event.eventType === EXPLICIT_DECISION_EVENT_RECORDED ? event : undefined;
  };

  /** DEC1C1R 服务端专属出站写入：事件号走 serverOutboxIdOf 独立派生；同事务唯一冲突时按
   *  专属号/键/payload/时点核对同内容重放，任何差异显式冲突。 */
  const appendServerOutbox = (
    scope: ExplicitDecisionScope,
    record: ExplicitDecisionRecord,
    eventType: ExplicitDecisionOutboxEventType,
    createdAt: string,
  ): void => {
    const outboxEventId = serverOutboxIdOf(scope, record.idempotencyKey, eventType);
    const inserted = firstRow(INSERT_OUTBOX_SQL, [
      outboxEventId, scope.tenantId, scope.projectId, scope.orgId, scope.regionId,
      record.evidenceId, eventType, record.idempotencyKey, JSON.stringify(record), 'PENDING', createdAt, null,
    ]);
    if (inserted !== undefined) return;
    const existingRow = firstRow(SELECT_OUTBOX_BY_EVIDENCE_SQL, [...scopeParams(scope), record.evidenceId, eventType]);
    if (existingRow === undefined) throw conflict(`出站事件唯一冲突：${record.evidenceId}`);
    const existing = decodeOutboxRow(scope, existingRow);
    if (existing.outboxEventId !== outboxEventId
      || existing.idempotencyKey !== record.idempotencyKey
      || existing.payload !== JSON.stringify(record)
      || existing.createdAt !== createdAt) {
      throw conflict(`出站事件内容冲突：${record.evidenceId}`);
    }
  };

  /** DEC1C1R 重放强核（锁内）：按 (域, evidenceId, 事件型别) 加锁读原出站行，核对服务端专属
   *  事件号、型别、幂等键、payload 与决策原件逐字一致、入账时点与原件 observedAt 一致。
   *  状态 PENDING/DELIVERED 均通过（ACK 仅改 state/delivered_at，时点不可变）——历史同形
   *  旧通道预占行不可能持新式号，缺行/错挂/篡改一律显式冲突。 */
  const verifyServerOutboxOf = (
    scope: ExplicitDecisionScope,
    held: ExplicitDecisionRecord,
    eventType: ExplicitDecisionOutboxEventType,
  ): void => {
    const row = firstRow(SELECT_OUTBOX_BY_EVIDENCE_LOCK_SQL, [...scopeParams(scope), held.evidenceId, eventType]);
    if (row === undefined) throw conflict(`服务端出站事件缺失：${held.evidenceId}`);
    const event = decodeOutboxRow(scope, row);
    if (event.eventType !== eventType
      || event.outboxEventId !== serverOutboxIdOf(scope, held.idempotencyKey, eventType)
      || event.idempotencyKey !== held.idempotencyKey
      || event.payload !== JSON.stringify(held)
      || event.createdAt !== held.observedAt) {
      throw conflict(`服务端出站事件核验失败：${held.evidenceId}`);
    }
  };

  return {
    appendDecision(scopeInput, input, trustedInput) {
      const scope = checkedScope(scopeInput);
      const trusted = resolveDecisionTrusted(trustedInput);
      const record = parseDecisionInput(scope, input, trusted);
      // DEC1C1R：旧通道拒收服务端保留命名空间，杜绝预占 server 命名空间伪装重放。
      rejectReservedServerId(record.evidenceId, 'evidenceId');
      rejectReservedServerId(record.sourceEventId, 'sourceEventId');
      requireStoreTransaction(db, 'appendDecision');
      const inserted = firstRow(INSERT_DECISION_SQL, decisionParams(record));
      if (inserted === undefined) {
        const existingRow = firstRow(SELECT_BY_KEY_SQL, [...scopeParams(scope), record.idempotencyKey]);
        if (existingRow === undefined) throw conflict(`决策冲突：${record.evidenceId}`);
        const held = decodeDecisionRow(scope, existingRow);
        if (explicitDecisionFingerprint(held) !== explicitDecisionFingerprint(record)) {
          throw conflict(`idempotencyKey=${record.idempotencyKey} 复用但内容不同`);
        }
        return { record: held, duplicate: true };
      }
      // DEC1C4B2AR：新插成功后、出站前守卫真实投递 TOKEN（重放早退不受影响）；抛错由调用方事务整体回滚。
      assertExplicitDecisionDelivery(record);
      appendOutbox(scope, record, EXPLICIT_DECISION_EVENT_RECORDED, trusted.now);
      return { record, duplicate: false };
    },

    retractDecision(scopeInput, input, trustedInput) {
      const scope = checkedScope(scopeInput);
      const trusted = resolveDecisionTrusted(trustedInput);
      const parsed = parseRetractInput(input, trusted.now);
      // DEC1C1R：旧通道撤回同样拒收服务端保留命名空间。
      rejectReservedServerId(parsed.evidenceId, 'evidenceId');
      rejectReservedServerId(parsed.sourceEventId, 'sourceEventId');
      requireStoreTransaction(db, 'retractDecision');
      const originalRow = firstRow(SELECT_BY_EVIDENCE_LOCK_SQL, [...scopeParams(scope), parsed.retractsEvidenceId]);
      if (originalRow === undefined) throw notFound(`原件不存在：${parsed.retractsEvidenceId}`);
      const original = decodeDecisionRow(scope, originalRow);
      if (trusted.roleId !== original.roleId) throw invalid('roleId.original');
      const existingRow = firstRow(SELECT_BY_KEY_SQL, [...scopeParams(scope), parsed.idempotencyKey]);
      if (existingRow !== undefined) {
        const held = decodeDecisionRow(scope, existingRow);
        if (explicitDecisionFingerprint(held) !== explicitDecisionFingerprint(retractionRecordOf(scope, original, parsed, trusted))) {
          throw conflict(`idempotencyKey=${parsed.idempotencyKey} 复用但内容不同`);
        }
        return { record: held, duplicate: true };
      }
      // DEC1C1R2：历史幂等重放已在上方早返；任何新撤回在锁内先拒服务端派生目标（保留命名空间，
      // 错误不携带内部 ID），旧合法通道不受影响，服务端反向隔离（retractServerDecision 强核）保持。
      rejectReservedServerId(parsed.retractsEvidenceId, 'retractsEvidenceId');
      if (original.state !== 'ACTIVE') throw conflict(`原件非 ACTIVE：${original.evidenceId}`);
      if (firstRow(EXISTS_RETRACTION_SQL, [...scopeParams(scope), original.evidenceId]) !== undefined) {
        throw conflict(`原件已撤回：${original.evidenceId}`);
      }
      if (Date.parse(parsed.observedAt) <= Date.parse(original.observedAt)) throw invalid('observedAt.before');
      // 同毫秒因果不靠时钟：撤回必须基于同域真实原件 recorded 出站行（加锁确认真实父已存在），
      // 且不只看事件型别：核旧式事件号（explicitDecisionOutboxIdOf 绑定同域同 evidenceId），
      // 服务端新式 outbox/错挂篡改一律显式冲突，错误不携带内部 ID。
      const recorded = recordedOutboxOf(scope, original.evidenceId, true);
      if (recorded === undefined) {
        throw conflict(`原件出站事件不存在：${original.evidenceId}`);
      }
      if (recorded.outboxEventId !== explicitDecisionOutboxIdOf(original.evidenceId)) {
        throw conflict('原件出站事件非旧通道旧式事件');
      }
      const record = retractionRecordOf(scope, original, parsed, trusted);
      const inserted = firstRow(INSERT_DECISION_SQL, decisionParams(record));
      if (inserted === undefined) {
        const racedRow = firstRow(SELECT_BY_KEY_SQL, [...scopeParams(scope), record.idempotencyKey]);
        if (racedRow === undefined) throw conflict(`决策冲突：${record.evidenceId}`);
        const held = decodeDecisionRow(scope, racedRow);
        if (explicitDecisionFingerprint(held) !== explicitDecisionFingerprint(record)) {
          throw conflict(`idempotencyKey=${record.idempotencyKey} 复用但内容不同`);
        }
        return { record: held, duplicate: true };
      }
      // DEC1C4B2AR：撤回新插成功后、出站前只核实际透传键（本地撤回号不透传、不核）。
      assertExplicitDecisionDelivery(record);
      appendOutbox(scope, record, EXPLICIT_DECISION_EVENT_RETRACTED, trusted.now);
      return { record, duplicate: false };
    },

    /** DEC1C1 服务端原子幂等写入：evidenceId/sourceEventId 由服务端确定性派生，observedAt 只取
     *  首次 trusted.now，state 固定 ACTIVE，不收 correctionId。重放在同事务 INSERT 冲突后按键读
     *  held：核原服务端 ID、复用原服务端时点，其余字段按当前受信事实与请求重算重建全指纹比较，
     *  任何差异显式冲突，不吞差异；旧通道与其指纹不动。 */
    appendServerDecision(scopeInput, input, trustedInput) {
      const scope = checkedScope(scopeInput);
      const trusted = resolveDecisionTrusted(trustedInput);
      const external = parseServerAppendInput(input);
      const evidenceId = serverScopedIdOf(SERVER_ID_NAMESPACES.appendEvidence, scope, external.idempotencyKey);
      const sourceEventId = serverScopedIdOf(SERVER_ID_NAMESPACES.sourceEvent, scope, external.idempotencyKey);
      const record = parseDecisionInput(scope, {
        schemaVersion: external.schemaVersion,
        evidenceId,
        idempotencyKey: external.idempotencyKey,
        runId: external.runId,
        projectId: external.projectId,
        scenarioId: external.scenarioId,
        target: external.target,
        knowledgeRef: external.knowledgeRef,
        decision: external.decision,
        reasonCode: external.reasonCode,
        rationale: external.rationale,
        nextRoundCheck: external.nextRoundCheck,
        usageEvents: external.usageEvents,
        observedAt: trusted.now,
        sourceEventId,
        state: 'ACTIVE',
      }, trusted);
      requireStoreTransaction(db, 'appendServerDecision');
      const inserted = firstRow(INSERT_DECISION_SQL, decisionParams(record));
      if (inserted === undefined) {
        const existingRow = firstRow(SELECT_BY_KEY_SQL, [...scopeParams(scope), record.idempotencyKey]);
        if (existingRow === undefined) throw conflict(`决策冲突：${record.evidenceId}`);
        const held = decodeDecisionRow(scope, existingRow);
        if (held.evidenceId !== evidenceId || held.sourceEventId !== sourceEventId) {
          throw conflict(`服务端ID不一致：${record.idempotencyKey}`);
        }
        // DEC1C1R：锁内强核原新式 outbox（历史同形预占行不可能持新式号）。
        verifyServerOutboxOf(scope, held, EXPLICIT_DECISION_EVENT_RECORDED);
        const rebuilt = { ...record, observedAt: held.observedAt };
        if (explicitDecisionFingerprint(held) !== explicitDecisionFingerprint(rebuilt)) {
          throw conflict(`idempotencyKey=${record.idempotencyKey} 复用但内容不同`);
        }
        return { record: held, duplicate: true };
      }
      // DEC1C4B2AR：服务端新插同样出站前守卫（派生 ID 恒过，防未来派生口径漂移）。
      assertExplicitDecisionDelivery(record);
      appendServerOutbox(scope, record, EXPLICIT_DECISION_EVENT_RECORDED, trusted.now);
      return { record, duplicate: false };
    },

    /** DEC1C1 服务端原子幂等撤回：同岗校验（与原件 roleId 一致）后另插 RETRACTED 行，原点不改；
     *  observedAt 只取当前 trusted.now 且必须严格晚于原件服务端时点。重放复用 held 原服务端时点
     *  重建全指纹比较并核原服务端 ID；二次撤回、异岗、异内容一律显式冲突。 */
    retractServerDecision(scopeInput, input, trustedInput) {
      const scope = checkedScope(scopeInput);
      const trusted = resolveDecisionTrusted(trustedInput);
      const external = parseServerRetractInput(input);
      const evidenceId = serverScopedIdOf(SERVER_ID_NAMESPACES.retractEvidence, scope, external.idempotencyKey);
      const sourceEventId = serverScopedIdOf(SERVER_ID_NAMESPACES.sourceEvent, scope, external.idempotencyKey);
      const parsed: ParsedRetract = parseRetractInput({
        evidenceId,
        idempotencyKey: external.idempotencyKey,
        retractsEvidenceId: external.retractsEvidenceId,
        ...(external.rationale !== undefined ? { rationale: external.rationale } : {}),
        observedAt: trusted.now,
        sourceEventId,
      }, trusted.now);
      requireStoreTransaction(db, 'retractServerDecision');
      const originalRow = firstRow(SELECT_BY_EVIDENCE_LOCK_SQL, [...scopeParams(scope), parsed.retractsEvidenceId]);
      if (originalRow === undefined) throw notFound(`原件不存在：${parsed.retractsEvidenceId}`);
      const original = decodeDecisionRow(scope, originalRow);
      if (trusted.roleId !== original.roleId) throw invalid('roleId.original');
      const replayDuplicateOf = (row: Record<string, unknown>): { record: ExplicitDecisionRecord; duplicate: true } => {
        const held = decodeDecisionRow(scope, row);
        if (held.evidenceId !== evidenceId || held.sourceEventId !== sourceEventId) {
          throw conflict(`服务端ID不一致：${parsed.idempotencyKey}`);
        }
        // DEC1C1R：锁内强核原新式 retracted outbox（历史同形预占行不可能持新式号）。
        verifyServerOutboxOf(scope, held, EXPLICIT_DECISION_EVENT_RETRACTED);
        const rebuilt = retractionRecordOf(scope, original, { ...parsed, observedAt: held.observedAt }, trusted);
        if (explicitDecisionFingerprint(held) !== explicitDecisionFingerprint(rebuilt)) {
          throw conflict(`idempotencyKey=${parsed.idempotencyKey} 复用但内容不同`);
        }
        return { record: held, duplicate: true };
      };
      const existingRow = firstRow(SELECT_BY_KEY_SQL, [...scopeParams(scope), parsed.idempotencyKey]);
      if (existingRow !== undefined) return replayDuplicateOf(existingRow);
      if (original.state !== 'ACTIVE') throw conflict(`原件非 ACTIVE：${original.evidenceId}`);
      if (firstRow(EXISTS_RETRACTION_SQL, [...scopeParams(scope), original.evidenceId]) !== undefined) {
        throw conflict(`原件已撤回：${original.evidenceId}`);
      }
      if (Date.parse(parsed.observedAt) <= Date.parse(original.observedAt)) throw invalid('observedAt.before');
      // DEC1C1R：同毫秒因果不靠时钟，且强核原件必持服务端新式 recorded 出站行——旧通道同形
      // 预占原件或错挂旧通道原件一律显式冲突（锁内核对）。
      verifyServerOutboxOf(scope, original, EXPLICIT_DECISION_EVENT_RECORDED);
      const record = retractionRecordOf(scope, original, parsed, trusted);
      const inserted = firstRow(INSERT_DECISION_SQL, decisionParams(record));
      if (inserted === undefined) {
        const racedRow = firstRow(SELECT_BY_KEY_SQL, [...scopeParams(scope), record.idempotencyKey]);
        if (racedRow === undefined) throw conflict(`决策冲突：${record.evidenceId}`);
        return replayDuplicateOf(racedRow);
      }
      // DEC1C4B2AR：服务端撤回出站前守卫（只核透传键，本地撤回号不核）。
      assertExplicitDecisionDelivery(record);
      appendServerOutbox(scope, record, EXPLICIT_DECISION_EVENT_RETRACTED, trusted.now);
      return { record, duplicate: false };
    },

    getDecision(scopeInput, evidenceId) {
      const scope = checkedScope(scopeInput);
      if (!nonEmptyText(evidenceId)) throw invalid('evidenceId');
      const row = firstRow(SELECT_BY_EVIDENCE_SQL, [...scopeParams(scope), evidenceId]);
      return row === undefined ? undefined : decodeDecisionRow(scope, row);
    },

    listDecisions(scopeInput) {
      const scope = checkedScope(scopeInput);
      return allRows(LIST_DECISIONS_SQL, [...scopeParams(scope)]).map((row) => decodeDecisionRow(scope, row));
    },

    isRetracted(scopeInput, evidenceId) {
      const scope = checkedScope(scopeInput);
      if (!nonEmptyText(evidenceId)) throw invalid('evidenceId');
      return firstRow(EXISTS_RETRACTION_SQL, [...scopeParams(scope), evidenceId]) !== undefined;
    },

    listPendingOutbox(scopeInput) {
      const scope = checkedScope(scopeInput);
      const rows = allRows(LIST_PENDING_OUTBOX_SQL, [...scopeParams(scope)]);
      const events: ExplicitDecisionOutboxEvent[] = [];
      for (const row of rows) {
        const event = decodeOutboxRow(scope, row);
        if (event.eventType === EXPLICIT_DECISION_EVENT_RETRACTED) {
          // 撤回事件必须等同域原件 recorded 事件已 ACK 才可取；不靠时间戳/ID 排序抢先。
          // DEC1C4B1A：缺父（缺行/错域/错绑）不是未投递——显式冲突不静默吞；仅父在且未确认才留待。
          const parentId = retractionParentOf(scope, event.evidenceId);
          const parent = recordedOutboxOf(scope, parentId, false);
          if (parent === undefined) throw conflict(`撤回父事件缺失：${parentId}`);
          if (parent.state !== 'DELIVERED' || parent.deliveredAt === undefined) continue;
        }
        events.push(event);
      }
      return events;
    },

    acknowledgeOutbox(scopeInput, outboxEventId, acknowledgedAt) {
      const scope = checkedScope(scopeInput);
      if (!nonEmptyText(outboxEventId)) throw invalid('outboxEventId');
      if (!isCanonicalIso(acknowledgedAt)) throw invalid('acknowledgedAt');
      requireStoreTransaction(db, 'acknowledgeOutbox');
      const row = firstRow(SELECT_OUTBOX_LOCK_SQL, [...scopeParams(scope), outboxEventId]);
      if (row === undefined) throw notFound(`出站事件不存在：${outboxEventId}`);
      const event = decodeOutboxRow(scope, row);
      if (Date.parse(acknowledgedAt) < Date.parse(event.createdAt)) throw invalid('acknowledgedAt.before');
      if (event.eventType === EXPLICIT_DECISION_EVENT_RETRACTED) {
        // ACK 入口重验：同域真实父 recorded 行加锁且必须已 DELIVERED，ACK 时刻不得早于父 ACK。
        const parentId = retractionParentOf(scope, event.evidenceId);
        const parent = recordedOutboxOf(scope, parentId, true);
        if (parent === undefined) throw conflict(`撤回父事件不存在：${parentId}`);
        if (parent.state !== 'DELIVERED' || parent.deliveredAt === undefined) {
          throw retractParentPending(parentId);
        }
        if (Date.parse(acknowledgedAt) < Date.parse(parent.deliveredAt)) {
          throw invalid('acknowledgedAt.parent-before');
        }
      }
      if (event.state === 'DELIVERED') return { event, duplicate: true };
      const result = db.prepare(ACK_OUTBOX_SQL).run(acknowledgedAt, ...scopeParams(scope), outboxEventId);
      const changed = (result as { changes?: number; rowCount?: number }).changes
        ?? (result as { rowCount?: number }).rowCount ?? 0;
      if (changed !== 1) throw conflict(`出站事件并发确认冲突：${outboxEventId}`);
      const updatedRow = firstRow(SELECT_OUTBOX_SQL, [...scopeParams(scope), outboxEventId]);
      if (updatedRow === undefined) throw conflict(`确认后出站事件丢失：${outboxEventId}`);
      const updated = decodeOutboxRow(scope, updatedRow);
      if (updated.state !== 'DELIVERED') throw conflict(`确认后出站事件仍非 DELIVERED：${outboxEventId}`);
      return { event: updated, duplicate: false };
    },

    /** DEC1C4B1A 持久事件读层：调用方持事务，本方法锁内按（四域+事件号）读出站行并同域锁读
     *  决策原件，核对 evidenceId/幂等键/payload 逐字一致（损坏/错绑显式冲突，口径同 appendOutbox
     *  重放核对）。RECORDED 直取原件；RETRACTED 另锁核被撤回原件与父 recorded 事件——缺父/缺
     *  目标/父未 DELIVERED 显式冲突不放行。只读、无回填、不改 ACK 语义、不收主体或快照。
     *  DEC1C4B2AR2 锁序：先非锁定位（四域+事件号），再按写侧/ACK 统一顺序加锁并锁后重验域、键、
     *  型别与关联，防竞态且不留锁环：RECORDED 原决策 D(T)→记录出站 OD(T)；RETRACTED 原决策
     *  D(T)→撤回决策 D(R)→撤回出站 OR(R)→父记录出站 OD(T)（OR→OD 与 acknowledgeOutbox 同向）。 */
    getOutboxEvent(scopeInput, outboxEventId) {
      const scope = checkedScope(scopeInput);
      if (!nonEmptyText(outboxEventId)) throw invalid('outboxEventId');
      requireStoreTransaction(db, 'getOutboxEvent');
      // 非锁定位：先按域+事件号读出站行（不取行锁），锁序由随后统一加锁阶段保证。
      const locatedRow = firstRow(SELECT_OUTBOX_SQL, [...scopeParams(scope), outboxEventId]);
      if (locatedRow === undefined) throw notFound(`出站事件不存在：${outboxEventId}`);
      const located = decodeOutboxRow(scope, locatedRow);
      if (located.eventType !== EXPLICIT_DECISION_EVENT_RECORDED
        && located.eventType !== EXPLICIT_DECISION_EVENT_RETRACTED) {
        throw conflict(`出站事件型别未知：${located.eventType}`);
      }
      // 锁后重验：锁内出站行须与定位行域/号/型/键/payload 一致（防定位到加锁间被改挂或篡改）。
      const lockedEventOf = (expected: ExplicitDecisionOutboxEvent): ExplicitDecisionOutboxEvent => {
        const lockedRow = firstRow(SELECT_OUTBOX_LOCK_SQL, [...scopeParams(scope), outboxEventId]);
        if (lockedRow === undefined) throw conflict(`出站事件与决策原件不一致：${expected.evidenceId}`);
        const locked = decodeOutboxRow(scope, lockedRow);
        if (locked.eventType !== expected.eventType
          || locked.outboxEventId !== outboxEventId
          || locked.evidenceId !== expected.evidenceId
          || locked.idempotencyKey !== expected.idempotencyKey
          || locked.payload !== expected.payload) {
          throw conflict(`出站事件与决策原件不一致：${expected.evidenceId}`);
        }
        return locked;
      };
      const assertRecordMatch = (record: ExplicitDecisionRecord, event: ExplicitDecisionOutboxEvent): void => {
        if (record.evidenceId !== event.evidenceId
          || event.idempotencyKey !== record.idempotencyKey
          || event.payload !== JSON.stringify(record)) {
          throw conflict(`出站事件与决策原件不一致：${event.evidenceId}`);
        }
      };

      if (located.eventType === EXPLICIT_DECISION_EVENT_RECORDED) {
        const recordRow = firstRow(SELECT_BY_EVIDENCE_LOCK_SQL, [...scopeParams(scope), located.evidenceId]);
        if (recordRow === undefined) throw conflict(`出站事件决策原件缺失：${located.evidenceId}`);
        const record = decodeDecisionRow(scope, recordRow);
        const event = lockedEventOf(located);
        assertRecordMatch(record, event);
        return { event, record };
      }

      // RETRACTED：非锁读撤回决策取目标号，再按 D(T)→D(R)→OR(R)→OD(T) 加锁并逐项重验。
      const locatedRecordRow = firstRow(SELECT_BY_EVIDENCE_SQL, [...scopeParams(scope), located.evidenceId]);
      if (locatedRecordRow === undefined) throw conflict(`出站事件决策原件缺失：${located.evidenceId}`);
      const locatedRecord = decodeDecisionRow(scope, locatedRecordRow);
      if (locatedRecord.state !== 'RETRACTED' || locatedRecord.retractsEvidenceId === undefined) {
        throw conflict(`撤回出站事件缺少原件引用：${located.evidenceId}`);
      }
      const targetId = locatedRecord.retractsEvidenceId;
      const originalRow = firstRow(SELECT_BY_EVIDENCE_LOCK_SQL, [...scopeParams(scope), targetId]);
      if (originalRow === undefined) throw conflict(`撤回目标原件缺失：${targetId}`);
      const original = decodeDecisionRow(scope, originalRow);
      const recordRow = firstRow(SELECT_BY_EVIDENCE_LOCK_SQL, [...scopeParams(scope), located.evidenceId]);
      if (recordRow === undefined) throw conflict(`出站事件决策原件缺失：${located.evidenceId}`);
      const record = decodeDecisionRow(scope, recordRow);
      if (record.state !== 'RETRACTED' || record.retractsEvidenceId !== targetId) {
        throw conflict(`撤回出站事件缺少原件引用：${located.evidenceId}`);
      }
      const event = lockedEventOf(located);
      assertRecordMatch(record, event);
      const parentEvent = recordedOutboxOf(scope, original.evidenceId, true);
      if (parentEvent === undefined) throw conflict(`撤回父事件不存在：${original.evidenceId}`);
      if (parentEvent.idempotencyKey !== original.idempotencyKey
        || parentEvent.payload !== JSON.stringify(original)) {
        throw conflict(`撤回父事件与原件不一致：${original.evidenceId}`);
      }
      if (parentEvent.state !== 'DELIVERED' || parentEvent.deliveredAt === undefined) {
        throw retractParentPending(original.evidenceId);
      }
      return { event, record, retracts: { record: original, parentEvent } };
    },

    bindReceipt(scopeInput, input, trustedInput) {
      return bindExplicitDecisionReceipt(db, scopeInput, input, trustedInput);
    },

    getReceiptLinkByEvidence(scopeInput, evidenceId) {
      return getExplicitDecisionReceiptLink(db, scopeInput, evidenceId);
    },
  };
}
