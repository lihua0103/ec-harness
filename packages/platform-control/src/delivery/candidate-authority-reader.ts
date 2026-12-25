/** AXPC1 候选级证据查证 PC 受信只读宿主工厂：为 platform-knowledge 的
 *  createTrustedPcExportPorts(config) 提供与 K 厂结构一致的 { pc, scope }。
 *  - 构造期固定真实 PgPlatformStore 的构造绑定连接与事务（pgRunAuthorizationInsertBinding，WeakMap
 *    无注册口；伪对象/未构造实例/重绑实例字段一律拒），以及独立可信授权的四域快照（封闭键、非空、
 *    冻结；请求参数不得覆盖或漂移）。
 *  - 每次读取都在该固定连接上的短同步只读事务内先按 tenant-transaction 真实口径核既有 app.org_id、
 *    参数化 set_config('app.org_id', tenantId, true) 并复核 current_setting 严格同租户（异租户/缺失/
 *    错值拒，零业务读）；再现场构造真执行账 createNextRoundExecutionStore（固定同连接、受信四域、
 *    独立 resolveTerminal/resolveComparison）、explicit-decision-store（R1）与
 *    next-round-authority-store（R2）。读取前拒嵌套事务，读取后校验事务深度回落，防跨事务滥用。
 *  - R1 走真实 getReceiptLinkByEvidence（动态复验真实回执、原件状态、撤回行与 outbox 时序），
 *    只向 K 厂返回契约要求的二键 { evidenceId, receiptId }；失效返回 undefined。
 *  - R2 走真实 lookupReceipt / getProjectionByEvidence（含动态撤回与 R1/R2 异号核），并另用执行表
 *    真实字段按强制四域+receipt_id 绑定参数查唯一 execution_key（缺/重复拒），经真 resolveExecution
 *    逐键核对权威记录同域字段相符才返回；投影保持六键。撤回、歧义、失效一律 undefined，绝不写表、
 *    不回填、不缓存、仅同步。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import { pgRunAuthorizationInsertBinding } from '../pg/pg-platform-store.js';
import { createExplicitDecisionStore } from './explicit-decision-store.js';
import {
  createNextRoundAuthorityStore,
  type NextRoundAuthorityOutcome,
  type NextRoundAuthorityProjection,
  type NextRoundAuthorityRecord,
  type NextRoundExecutionFacts,
} from './next-round-authority-store.js';
import {
  createNextRoundExecutionStore,
  type NextRoundExecutionComparison,
  type NextRoundExecutionTerminal,
} from './next-round-execution-store.js';

export const CANDIDATE_AUTHORITY_READER_INVALID = 'CANDIDATE_AUTHORITY_READER_INVALID';

const invalid = (detail: string): PlatformError =>
  new PlatformError(CANDIDATE_AUTHORITY_READER_INVALID, detail);

/** PC 受信四域快照（构造期固定，不取请求自报）。 */
export interface CandidateAuthorityScope {
  tenantId: string;
  projectId: string;
  orgId: string;
  regionId: string;
}

/** K 厂 createTrustedPcExportPorts(config) 所需的只读源结构。 */
export interface CandidateAuthoritySource {
  getReceiptLinkByEvidence(
    scope: CandidateAuthorityScope,
    evidenceId: string,
  ): { evidenceId: string; receiptId: string } | undefined;
  nextRoundAuthority: {
    getProjectionByEvidence(evidenceId: string): NextRoundAuthorityProjection | undefined;
    lookupReceipt(receiptId: string): NextRoundAuthorityRecord | undefined;
  };
}

export interface CandidateAuthorityHostConfig {
  /** 真实 PgPlatformStore 实例（构造器完成连接/事务绑定）。 */
  store: unknown;
  /** 独立可信授权的四域快照（非请求自报）。 */
  scope: CandidateAuthorityScope;
  /** 受信执行者（权威账 recorded_by 审计元数据）。 */
  actorId: string;
  /** 服务端可信时钟（规范 UTC ISO）。 */
  now: () => string;
  /** 独立终态事实读取器：按独立执行事件键取证，构造期注入真执行账。 */
  resolveTerminal: (executionEventKey: string) => NextRoundExecutionTerminal | undefined;
  /** 独立比较事实读取器：按独立执行事件键取证，构造期注入真执行账。 */
  resolveComparison: (executionEventKey: string) => NextRoundExecutionComparison | undefined;
}

/** 已取真实构造绑定的显式入口（供宿主/无库测试注入固定连接与事务，禁重绑）。 */
export interface CandidateAuthorityBindingConfig {
  binding: {
    connection: PgConnection;
    transaction: <T>(action: () => T) => T;
  };
  scope: CandidateAuthorityScope;
  actorId: string;
  now: () => string;
  resolveTerminal: (executionEventKey: string) => NextRoundExecutionTerminal | undefined;
  resolveComparison: (executionEventKey: string) => NextRoundExecutionComparison | undefined;
}

/** 返回 K 厂配置结构：createTrustedPcExportPorts({ pc, scope })。 */
export interface CandidateAuthorityReader {
  readonly pc: CandidateAuthoritySource;
  readonly scope: CandidateAuthorityScope;
}

const SCOPE_KEYS = ['tenantId', 'projectId', 'orgId', 'regionId'] as const;
const CONFIG_KEYS = ['store', 'scope', 'actorId', 'now', 'resolveTerminal', 'resolveComparison'] as const;
const BINDING_CONFIG_KEYS = ['binding', 'scope', 'actorId', 'now', 'resolveTerminal', 'resolveComparison'] as const;
const BINDING_KEYS = ['connection', 'transaction'] as const;
const PROJECTION_KEYS = ['receiptId', 'evidenceId', 'plannedRoundId', 'criterionId', 'outcome', 'observedAt'] as const;
const CURRENT_ORG_SQL = "SELECT current_setting('app.org_id', true) AS org_id";
const SET_ORG_SQL = "SELECT set_config('app.org_id', ?, true)";
const EXECUTION_KEY_BY_RECEIPT_SQL = 'SELECT execution_key FROM explicit_decision_next_round_execution WHERE tenant_id=? AND project_id=? AND org_id=? AND region_id=? AND receipt_id=? LIMIT 2';

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
};

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(value);
  } catch {
    return false;
  }
  if (ownKeys.length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
};

const nonEmptyText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 300 && value.trim() === value;

const requireText = (value: unknown, field: string): string => {
  if (!nonEmptyText(value)) throw invalid(field);
  return value;
};

/** 四域快照：封闭键、非空规范文本、冻结副本；缺域/错域/多键一律拒。 */
const snapshotScope = (value: unknown, label: string): CandidateAuthorityScope => {
  if (!isPlainRecord(value) || !hasExactKeys(value, SCOPE_KEYS)) throw invalid(`${label}.keys`);
  for (const key of SCOPE_KEYS) {
    if (!nonEmptyText(value[key])) throw invalid(`${label}.${key}`);
  }
  return Object.freeze({
    tenantId: value.tenantId as string,
    projectId: value.projectId as string,
    orgId: value.orgId as string,
    regionId: value.regionId as string,
  });
};

const sameScope = (a: CandidateAuthorityScope, b: CandidateAuthorityScope): boolean =>
  a.tenantId === b.tenantId && a.projectId === b.projectId
  && a.orgId === b.orgId && a.regionId === b.regionId;

const transactionDepthOf = (connection: PgConnection): unknown =>
  (connection as unknown as { transactionDepth?: unknown }).transactionDepth;

const buildReader = (
  config: unknown,
  source: 'store' | 'binding',
): CandidateAuthorityReader => {
  const keys = source === 'store' ? CONFIG_KEYS : BINDING_CONFIG_KEYS;
  if (!isPlainRecord(config) || !hasExactKeys(config, keys)) throw invalid('config');

  let connection: PgConnection;
  let runTransaction: <T>(action: () => T) => T;
  if (source === 'store') {
    // 真实 PgPlatformStore 固定绑定：仅真实构造器写入的 WeakMap 绑定可取，伪对象/未构造实例拒。
    const binding = pgRunAuthorizationInsertBinding(config.store);
    if (binding === undefined) throw invalid('store');
    connection = binding.connection;
    runTransaction = binding.transaction;
  } else {
    const binding = config.binding;
    if (!isPlainRecord(binding) || !hasExactKeys(binding, BINDING_KEYS)) throw invalid('binding');
    if (binding.connection === null || typeof binding.connection !== 'object' || Array.isArray(binding.connection)
      || typeof binding.transaction !== 'function') throw invalid('binding');
    connection = binding.connection as PgConnection;
    runTransaction = binding.transaction as <T>(action: () => T) => T;
  }
  if (connection === null || typeof connection !== 'object' || typeof runTransaction !== 'function') {
    throw invalid('binding');
  }
  const { scope, actorId, now, resolveTerminal, resolveComparison } = config;

  // 独立可信授权的四域快照：缺失、坏键、空域、多键一律拒，构造期冻结。
  const boundScope = snapshotScope(scope, 'scope');
  const boundActorId = requireText(actorId, 'actorId');
  if (typeof now !== 'function') throw invalid('now');
  const trustedNow = now as () => string;
  // 独立执行事实读取器必须是函数；真执行账由固定连接与受信作用域在事务内构造，拒任意结构执行账。
  if (typeof resolveTerminal !== 'function') throw invalid('resolveTerminal');
  if (typeof resolveComparison !== 'function') throw invalid('resolveComparison');
  const boundResolveTerminal = resolveTerminal as (key: string) => NextRoundExecutionTerminal | undefined;
  const boundResolveComparison = resolveComparison as (key: string) => NextRoundExecutionComparison | undefined;

  const assertBoundScope = (value: unknown): CandidateAuthorityScope => {
    const candidate = snapshotScope(value, 'scope');
    if (!sameScope(candidate, boundScope)) throw invalid('scope.mismatch');
    return boundScope;
  };

  /** 读事务内租户上下文：按 tenant-transaction 真实口径先核既有 app.org_id（异租户拒），
   *  参数化 set_config 写入本域 tenantId，并复核 current_setting 严格同租户；缺错拒零业务读。 */
  const readAppOrg = (db: PgConnection): string | undefined => {
    const row: unknown = db.prepare(CURRENT_ORG_SQL).get();
    if (row === undefined || row === null) return undefined;
    if (!isPlainRecord(row)) throw invalid('app.org_id');
    const value = row.org_id;
    if (value === null || value === undefined) return undefined;
    return typeof value === 'string' ? value : String(value);
  };

  const bindTenantContext = (db: PgConnection): void => {
    const existing = readAppOrg(db);
    if (existing !== undefined && existing.length > 0 && existing !== boundScope.tenantId) {
      throw invalid('app.org_id.mismatch');
    }
    db.prepare(SET_ORG_SQL).get(boundScope.tenantId);
    if (readAppOrg(db) !== boundScope.tenantId) throw invalid('app.org_id');
  };

  /** 短同步事务：调用前必须无活动事务，事务内必须真实激活并绑定本租户上下文；结束校验深度回落。 */
  const readInShortTransaction = <T>(action: (db: PgConnection) => T): T => {
    if (transactionDepthOf(connection) !== 0) throw invalid('transaction:nested');
    let completed = false;
    let value: T | undefined;
    runTransaction(() => {
      const depth = transactionDepthOf(connection);
      if (typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < 1) {
        throw invalid('transaction:required');
      }
      bindTenantContext(connection);
      value = action(connection);
      completed = true;
    });
    if (!completed) throw invalid('transaction:not-run');
    if (transactionDepthOf(connection) !== 0) throw invalid('transaction:leak');
    return value as T;
  };

  /** 事务内现场构造真执行账（固定同连接、受信四域与独立执行事实读取器），并装配两账。 */
  const readWithAccounts = <T>(action: (accounts: {
    decisions: ReturnType<typeof createExplicitDecisionStore>;
    authority: ReturnType<typeof createNextRoundAuthorityStore>;
    execution: ReturnType<typeof createNextRoundExecutionStore>;
  }) => T): T => readInShortTransaction((db) => {
    const decisions = createExplicitDecisionStore(db);
    const execution = createNextRoundExecutionStore({
      db,
      scope: boundScope,
      actorId: boundActorId,
      now: trustedNow,
      resolveTerminal: (key) => boundResolveTerminal(key),
      resolveComparison: (key) => boundResolveComparison(key),
    });
    const authority = createNextRoundAuthorityStore({
      db,
      scope: boundScope,
      actorId: boundActorId,
      now: trustedNow,
      resolveExecution: (key) => execution.resolveExecution(key),
    });
    return action({ decisions, authority, execution });
  });

  /** 用执行表真实字段按强制四域+receipt_id 绑定参数查唯一 execution_key（缺/重复拒），
   *  再经真 resolveExecution 逐键核对权威记录同域字段相符；绝不推键、不回填。 */
  const verifyAuthorityExecution = (
    execution: ReturnType<typeof createNextRoundExecutionStore>,
    record: NextRoundAuthorityRecord,
  ): void => {
    const rows: unknown = connection.prepare(EXECUTION_KEY_BY_RECEIPT_SQL).all(
      boundScope.tenantId, boundScope.projectId, boundScope.orgId, boundScope.regionId, record.receiptId,
    );
    if (!Array.isArray(rows)) throw invalid('execution.rows');
    if (rows.length !== 1) throw invalid(rows.length === 0 ? 'execution.missing' : 'execution.duplicate');
    const row: unknown = rows[0];
    if (!isPlainRecord(row) || !nonEmptyText(row.execution_key)) throw invalid('execution.key');
    const facts: NextRoundExecutionFacts | undefined = execution.resolveExecution(row.execution_key as string);
    if (facts === undefined) throw invalid('execution.unresolved');
    if (record.projectId !== boundScope.projectId || record.orgId !== boundScope.orgId
      || record.regionId !== boundScope.regionId) throw invalid('execution.scope');
    if (facts.receiptId !== record.receiptId || facts.evidenceId !== record.evidenceId
      || facts.runId !== record.runId || facts.plannedRoundId !== record.plannedRoundId
      || facts.criterionId !== record.criterionId || facts.outcome !== record.outcome
      || facts.observedAt !== record.observedAt || facts.source !== record.source) {
      throw invalid('execution.mismatch');
    }
  };

  const getReceiptLinkByEvidence = (
    scopeInput: unknown,
    evidenceIdInput: unknown,
  ): { evidenceId: string; receiptId: string } | undefined => {
    const scope = assertBoundScope(scopeInput);
    const evidenceId = requireText(evidenceIdInput, 'evidenceId');
    return readWithAccounts(({ decisions }) => {
      // 真实关联读取：内部动态复验真实 ACTIVE 回执、原件 ACTIVE+ADOPTED、撤回行与 outbox 时序。
      const link = decisions.getReceiptLinkByEvidence(scope, evidenceId);
      if (link === undefined) return undefined;
      if (link.evidenceId !== evidenceId || !nonEmptyText(link.receiptId)) throw invalid('link');
      // K 厂契约 exactKeys(link, ['evidenceId','receiptId'])，只返回二键投影。
      return Object.freeze({ evidenceId: link.evidenceId, receiptId: link.receiptId });
    });
  };

  const getProjectionByEvidence = (evidenceIdInput: unknown): NextRoundAuthorityProjection | undefined => {
    const evidenceId = requireText(evidenceIdInput, 'evidenceId');
    return readWithAccounts(({ authority, execution }) => {
      const projection = authority.getProjectionByEvidence(evidenceId);
      if (projection === undefined) return undefined;
      if (!isPlainRecord(projection) || !hasExactKeys(projection, PROJECTION_KEYS)) {
        throw invalid('projection');
      }
      const record = authority.lookupReceipt(projection.receiptId as string);
      if (record === undefined || !isPlainRecord(record)) throw invalid('authority');
      verifyAuthorityExecution(execution, record as unknown as NextRoundAuthorityRecord);
      return Object.freeze({
        receiptId: projection.receiptId as string,
        evidenceId: projection.evidenceId as string,
        plannedRoundId: projection.plannedRoundId as string,
        criterionId: projection.criterionId as string,
        outcome: projection.outcome as NextRoundAuthorityOutcome,
        observedAt: projection.observedAt as string,
      });
    });
  };

  const lookupReceipt = (receiptIdInput: unknown): NextRoundAuthorityRecord | undefined => {
    const receiptId = requireText(receiptIdInput, 'receiptId');
    return readWithAccounts(({ authority, execution }) => {
      const record = authority.lookupReceipt(receiptId);
      if (record === undefined) return undefined;
      if (!isPlainRecord(record)) throw invalid('authority');
      verifyAuthorityExecution(execution, record as unknown as NextRoundAuthorityRecord);
      return record;
    });
  };

  return Object.freeze({
    pc: Object.freeze({
      getReceiptLinkByEvidence,
      nextRoundAuthority: Object.freeze({ getProjectionByEvidence, lookupReceipt }),
    }),
    scope: boundScope,
  });
};

/** 真实 PC 受信宿主入口：从真实 PgPlatformStore 取固定构造绑定并构建只读源。 */
export function createCandidateAuthorityReader(config: unknown): CandidateAuthorityReader {
  return buildReader(config, 'store');
}

/** 已取真实构造绑定的显式入口：固定 connection/transaction，不读实例可变字段。 */
export function createCandidateAuthorityReaderFromBinding(config: unknown): CandidateAuthorityReader {
  return buildReader(config, 'binding');
}
