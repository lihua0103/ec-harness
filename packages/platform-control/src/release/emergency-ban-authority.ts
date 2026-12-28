/** REL-05 R3/r1（E301-306）：独立控制面持久封禁与结案的权威存证层。
 *
 *  持久事实源是控制面 audit_events：封禁 action='RELEASE_EMERGENCY_BANNED'，
 *  target=`appId@appVersion`（`*` 全版本）；结案 action='RELEASE_BANNED_STEP_SETTLED'，
 *  target=runId。本模块只做存证与权威读，不新增解封/重派能力；封禁效力判定语义仍由
 *  platform-runtime 内核（releaseActionEffect/decideRequest）承担，结案 verdict 由调用方
 *  经内核 settleBannedStep 计算后传入（本模块校验枚举并存证，不重判）。
 *
 *  职责边界（返工 E-DEV07）：
 *  - 权威模块只以真实同连接执行 锁+checkpoint 门+判重+写后回读（db.prepare，等值
 *    action+target 各取最近；生效判定 safety>normal、同级精确优先通配；常规读不拆 @、不 LIKE、
 *    不用有限截断读口过滤；历史行缺 details.appId/appVersion 时（list 与 factOf 身份校验）
 *    按 target 最后一个 @ 回退拆分校验——appId 合法标识符不含 @，拆出两段仍须合法校验，
 *    否则 fail-closed）；
 *  - 审计写入经由生产回调 persistAudit 恰好一次完成，推荐实现为同事务内的
 *    `store.audit(actor, append.action, append.target, append.details)`——store.audit 自动
 *    取 currentCorrelation（src/observability.ts:37）并在事务内直追加
 *    （src/pg/pg-platform-store.ts:462-470），correlationId 不再由本模块伪造；
 *  - persistAudit 抛错即整体失败、错误外抛（外层受信事务回滚，写不出半行）；
 *  - 全部入口必须运行在受信 store 的同步事务内（与 PlatformStore.transaction 同语义，
 *    见 src/pg/pg-platform-store.ts:445-457），并与 control-audit 同一排他事务咨询锁
 *    （锁 SQL 原文同串）先锁再查；
 *  - audit_integrity_checkpoint 门：已知明确损坏（chain_consistent=false 或首断点非空）、
 *    查询故障、字段格式不明一律拒绝（fail-closed）；合法新库无 checkpoint 不要求自证；
 *    校验未覆盖最新（complete=false）属正常滞后，不误拒；
 *  - BANNED/SETTLED 现存 details 兼容校验：字段类型不明确一律拒绝，不猜格式；
 *  - 禁止吞错；禁止无条件 DML/删除/DDL。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { canonical } from '../canonical.js';
import {
  type BanLevel,
  type BannedStepEvidence,
  type BannedStepVerdict,
  type RequestKind,
} from '@ec-clinical/platform-runtime';
import type { EmergencyBanRecord } from './emergency-ban.js';

export const EMERGENCY_BAN_AUDIT_ACTION = 'RELEASE_EMERGENCY_BANNED' as const;
export const BANNED_STEP_SETTLE_AUDIT_ACTION = 'RELEASE_BANNED_STEP_SETTLED' as const;
export const EMERGENCY_BAN_BLOCKED_AUDIT_ACTION = 'RELEASE_EMERGENCY_BAN_BLOCKED' as const;

/** 与 pg/control-audit.ts 同一排他事务咨询锁（SQL 原文同串，保证同一链同一锁）。 */
const AUDIT_CHAIN_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':control-audit-chain', 0)) AS locked";

const CHECKPOINT_SQL = 'SELECT chain_consistent, first_broken_sequence, complete, mode, verified_at FROM audit_integrity_checkpoint WHERE singleton = 1';

const AUDIT_LATEST_SQL = 'SELECT sequence, actor, details, created_at FROM audit_events WHERE action = ? AND target = ? ORDER BY sequence DESC LIMIT 1';

/** 持久封禁清单：按 target 各取最近一条（sequence 降序），按 target 稳定排序；不拆 @、不截断过滤。 */
const AUDIT_BAN_FACTS_SQL = 'SELECT DISTINCT ON (target) sequence, actor, target, details, created_at FROM audit_events WHERE action = ? ORDER BY target ASC, sequence DESC';

/** 派发首拍封禁拒绝审计去重：只认同 run 同 requestKind='dispatch' 且同 reason 的既有记录；
 *  其他 action 或同 action 的非 dispatch 行（input/read/release 拒绝）不参与去重。 */
const AUDIT_BLOCKED_DISPATCH_DEDUP_SQL = "SELECT sequence FROM audit_events WHERE action = ? AND target = ? AND details::jsonb->>'requestKind' = 'dispatch' AND details::jsonb->>'reason' = ? ORDER BY sequence DESC LIMIT 1";

/** appId 合法标识符（与 config.ts/works.ts 同口径；不含 @，历史回退拆分依赖此约束）。 */
const APP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

const SETTLE_VERDICTS: readonly BannedStepVerdict[] = ['CONTROLLED_RETRY_ALLOWED', 'UNKNOWN', 'HELD'];

type AuditRow = {
  sequence: number | string;
  actor: unknown;
  details: unknown;
  created_at: unknown;
};

/** 生产审计回调入参：action/target/details 由本模块按兼容形状构造，actor/at/correlation
 *  由回调实现（store.audit）补齐，本模块不重复造时间戳与 correlation。 */
export interface EmergencyBanAuditAppend {
  action: string;
  target: string;
  details: Record<string, unknown>;
}

/** 权威封禁事实（audit_events 最近一条 BANNED 记录的兼容投影）。 */
export interface EmergencyBanAuthorityFact {
  appId: string;
  appVersion: string;
  level: BanLevel;
  reason: string;
  actor: string;
  at: string;
  blocked: readonly RequestKind[];
  safetyCancellation: boolean;
  sequence: number;
}

/** 持久结案存证结果。replayed=true 表示同 run 同判同证的幂等重放（persistAudit 未被调用，
 *  不重复写审计）。 */
export interface BannedStepSettleRegisterResult {
  runId: string;
  appId: string;
  appVersion: string;
  verdict: BannedStepVerdict;
  evidence: BannedStepEvidence;
  settledBy: string;
  settledAt: string;
  sequence: number;
  replayed: boolean;
}

export interface BannedStepSettleRegisterInput {
  runId: string;
  appId: string;
  appVersion: string;
  verdict: BannedStepVerdict;
  evidence: BannedStepEvidence;
  settledBy: string;
  settledAt: string;
}

/** 受信事务访问面：由 PG store 提供（transaction 与 PlatformStore.transaction 同语义，
 *  connection 为同一受信事务连接；生产装配需在 PgPlatformStore 暴露只读连接端口，
 *  参照 EL-11 clinicalCorrectionPgPort 的端口视图模式接线）。 */
export interface EmergencyBanAuthorityAccess {
  transaction<T>(action: () => T): T;
  connection: Pick<PgConnection, 'prepare'>;
}

/** registry 注入的权威读：注入后判定一律走 audit_events 持久事实源（registry 不回退内存表）。 */
export interface EmergencyBanAuthorityReader {
  banFactOf(appId: string, appVersion: string): EmergencyBanAuthorityFact | undefined;
  /** 持久封禁清单（每 target 最近一条，按 target 稳定排序）；无封禁返回 []。 */
  banFacts(): EmergencyBanAuthorityFact[];
}

/** 派发首拍封禁拒绝审计入参：details 只记稳定字段，不记任意异常字段。 */
export interface EmergencyBanBlockedAuditInput {
  runId: string;
  actor: string;
  details: {
    appId: string;
    appVersion: string;
    state?: string;
    requestKind: 'dispatch';
    reason: string;
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function requireInput(condition: boolean): void {
  if (!condition) throw new Error('EMERGENCY_BAN_AUTHORITY_INPUT_INVALID');
}

function requirePersistAudit(persistAudit: unknown): asserts persistAudit is (append: EmergencyBanAuditAppend) => void {
  requireInput(typeof persistAudit === 'function');
}

function isSettleVerdict(value: unknown): value is BannedStepVerdict {
  return SETTLE_VERDICTS.includes(value as BannedStepVerdict);
}

function assertBanRecordValid(record: EmergencyBanRecord): void {
  requireInput(typeof record === 'object' && record !== null);
  requireInput(isNonEmptyString(record.appId) && isNonEmptyString(record.appVersion));
  requireInput(isNonEmptyString(record.reason));
  requireInput(record.level === 'normal' || record.level === 'safety');
  requireInput(isNonEmptyString(record.actor) && isNonEmptyString(record.at));
  requireInput(Array.isArray(record.blocked) && record.blocked.every((kind) => typeof kind === 'string'));
  requireInput(typeof record.safetyCancellation === 'boolean');
}

function assertSettleInputValid(input: BannedStepSettleRegisterInput): void {
  requireInput(typeof input === 'object' && input !== null);
  requireInput(isNonEmptyString(input.runId) && isNonEmptyString(input.appId) && isNonEmptyString(input.appVersion));
  requireInput(isNonEmptyString(input.settledBy) && isNonEmptyString(input.settledAt));
  requireInput(isSettleVerdict(input.verdict));
  requireInput(typeof input.evidence === 'object' && input.evidence !== null && !Array.isArray(input.evidence));
}

/** 与 control-audit 同链同锁：先取得排他事务咨询锁，锁持有到最外层事务结束。 */
function lockAuditChainInTransaction(db: Pick<PgConnection, 'prepare'>): void {
  db.prepare(AUDIT_CHAIN_LOCK_SQL).get();
}

/** checkpoint 门：合法新库无 checkpoint 直接放（不要求自证）；已知明确损坏、查询故障、
 *  字段格式不明一律拒绝；complete=false（校验未覆盖最新）属正常滞后，不误拒。 */
function assertAuditChainUsableInTransaction(db: Pick<PgConnection, 'prepare'>): void {
  let row: Record<string, unknown> | undefined;
  try {
    row = db.prepare(CHECKPOINT_SQL).get() as Record<string, unknown> | undefined;
  } catch (error) {
    throw new Error(`EMERGENCY_BAN_AUTHORITY_CHECKPOINT_QUERY_FAILED: ${(error as Error).message}`);
  }
  if (row === undefined) return;
  const chainConsistent = row.chain_consistent;
  const firstBroken = row.first_broken_sequence;
  const complete = row.complete;
  const mode = row.mode;
  const verifiedAt = row.verified_at;
  if (typeof chainConsistent !== 'boolean' || typeof complete !== 'boolean'
    || !isNonEmptyString(mode) || !isNonEmptyString(verifiedAt)
    || !(firstBroken === null || typeof firstBroken === 'number')) {
    throw new Error('EMERGENCY_BAN_AUTHORITY_CHECKPOINT_FORMAT_UNKNOWN');
  }
  if (chainConsistent === false || firstBroken !== null) {
    throw new Error('EMERGENCY_BAN_AUTHORITY_CHECKPOINT_CORRUPT');
  }
}

/** 生效封禁选择（AC-01）：最近精确记录与最近通配记录中等级更高者（safety>normal）；
 *  同级精确优先通配（sequence 仅用于同 target 取最近，已在读行时完成）。 */
export function selectEffectiveBanFact<T extends { level: BanLevel }>(
  exact: T | undefined,
  wildcard: T | undefined,
): T | undefined {
  if (exact === undefined) return wildcard;
  if (wildcard === undefined) return exact;
  if (exact.level === wildcard.level) return exact;
  return exact.level === 'safety' ? exact : wildcard;
}

/** BANNED 现存 details 兼容校验（生产写入 { appId, appVersion, level, reason, blocked,
 *  safetyCancellation }）：字段类型不明确一律拒绝。 */
function parseBanBody(row: AuditRow): Record<string, unknown> {
  if (!isNonEmptyString(row.actor) || !isNonEmptyString(row.created_at) || !Number.isFinite(Number(row.sequence))) {
    throw new Error('EMERGENCY_BAN_AUTHORITY_BAN_DETAILS_FORMAT_UNKNOWN');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.details as string);
  } catch {
    throw new Error('EMERGENCY_BAN_AUTHORITY_BAN_DETAILS_FORMAT_UNKNOWN');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('EMERGENCY_BAN_AUTHORITY_BAN_DETAILS_FORMAT_UNKNOWN');
  }
  const body = parsed as Record<string, unknown>;
  const level = body.level;
  const blocked = body.blocked;
  if ((level !== 'normal' && level !== 'safety')
    || !isNonEmptyString(body.reason)
    || !Array.isArray(blocked) || blocked.some((kind) => typeof kind !== 'string')
    || typeof body.safetyCancellation !== 'boolean') {
    throw new Error('EMERGENCY_BAN_AUTHORITY_BAN_DETAILS_FORMAT_UNKNOWN');
  }
  return body;
}

function parseBanFact(appId: string, appVersion: string, target: string, row: AuditRow): EmergencyBanAuthorityFact {
  const body = parseBanBody(row);
  // CR-04 身份一致性：details 身份必须等于 target（通配 target 即 appId@*）；历史行按 target 回退校验。
  resolveBanIdentity(target, body);
  return {
    appId,
    appVersion,
    level: body.level as BanLevel,
    reason: body.reason as string,
    actor: row.actor as string,
    at: row.created_at as string,
    blocked: [...(body.blocked as string[])] as RequestKind[],
    safetyCancellation: body.safetyCancellation as boolean,
    sequence: Number(row.sequence),
  };
}

/** 行身份解析：优先 details.appId/appVersion（必须与 target 相等，通配即 appId@*）；历史行缺失时
 *  按 target 最后一个 @ 回退拆分（appId 合法标识符不含 @），两段非空且合法，否则 fail-closed。 */
function resolveBanIdentity(target: string, body: Record<string, unknown>): { appId: string; appVersion: string } {
  const hasAppId = body.appId !== undefined;
  const hasAppVersion = body.appVersion !== undefined;
  if (hasAppId || hasAppVersion) {
    if (!isNonEmptyString(body.appId) || !isNonEmptyString(body.appVersion) || !APP_ID_PATTERN.test(body.appId)
      || `${body.appId}@${body.appVersion}` !== target) {
      throw new Error('EMERGENCY_BAN_AUTHORITY_BAN_DETAILS_FORMAT_UNKNOWN');
    }
    return { appId: body.appId, appVersion: body.appVersion };
  }
  const at = target.lastIndexOf('@');
  if (at <= 0 || at === target.length - 1) {
    throw new Error('EMERGENCY_BAN_AUTHORITY_BAN_DETAILS_FORMAT_UNKNOWN');
  }
  const appId = target.slice(0, at);
  const appVersion = target.slice(at + 1);
  if (!APP_ID_PATTERN.test(appId) || appVersion.trim() === '') {
    throw new Error('EMERGENCY_BAN_AUTHORITY_BAN_DETAILS_FORMAT_UNKNOWN');
  }
  return { appId, appVersion };
}

function parseBanFactRow(row: AuditRow & { target?: unknown }): EmergencyBanAuthorityFact {
  if (!isNonEmptyString(row.target)) {
    throw new Error('EMERGENCY_BAN_AUTHORITY_BAN_DETAILS_FORMAT_UNKNOWN');
  }
  const body = parseBanBody(row);
  const { appId, appVersion } = resolveBanIdentity(row.target, body);
  return {
    appId,
    appVersion,
    level: body.level as BanLevel,
    reason: body.reason as string,
    actor: row.actor as string,
    at: row.created_at as string,
    blocked: [...(body.blocked as string[])] as RequestKind[],
    safetyCancellation: body.safetyCancellation as boolean,
    sequence: Number(row.sequence),
  };
}

/** SETTLED 现存 details 兼容校验（生产写入 { appId, appVersion, verdict, redispatchAllowed,
 *  evidence }，与 service 既有 RELEASE_BANNED_STEP_SETTLED 形状一致）。 */
function parseSettleDetails(row: AuditRow, runId: string): BannedStepSettleRegisterResult {
  if (!isNonEmptyString(row.actor) || !isNonEmptyString(row.created_at) || !Number.isFinite(Number(row.sequence))) {
    throw new Error('EMERGENCY_BAN_AUTHORITY_SETTLE_DETAILS_FORMAT_UNKNOWN');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.details as string);
  } catch {
    throw new Error('EMERGENCY_BAN_AUTHORITY_SETTLE_DETAILS_FORMAT_UNKNOWN');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('EMERGENCY_BAN_AUTHORITY_SETTLE_DETAILS_FORMAT_UNKNOWN');
  }
  const body = parsed as Record<string, unknown>;
  if (!isNonEmptyString(body.appId) || !isNonEmptyString(body.appVersion) || !isSettleVerdict(body.verdict)
    || typeof body.evidence !== 'object' || body.evidence === null || Array.isArray(body.evidence)) {
    throw new Error('EMERGENCY_BAN_AUTHORITY_SETTLE_DETAILS_FORMAT_UNKNOWN');
  }
  return {
    runId,
    appId: body.appId,
    appVersion: body.appVersion,
    verdict: body.verdict,
    evidence: body.evidence as BannedStepEvidence,
    settledBy: row.actor,
    settledAt: row.created_at,
    sequence: Number(row.sequence),
    replayed: false,
  };
}

function readLatestAuditRow(db: Pick<PgConnection, 'prepare'>, action: string, target: string): AuditRow | undefined {
  return db.prepare(AUDIT_LATEST_SQL).get(action, target) as AuditRow | undefined;
}

/** 权威读当前生效封禁：action+target 等值过滤后各取最近一条，按 AC-01 选生效者
 *  （safety>normal，同级精确优先通配）；无封禁返回 undefined。必须运行在受信事务内（先锁再查）。 */
export function emergencyBanFactOfInTransaction(
  db: Pick<PgConnection, 'prepare'>,
  appId: string,
  appVersion: string,
): EmergencyBanAuthorityFact | undefined {
  requireInput(isNonEmptyString(appId) && isNonEmptyString(appVersion));
  lockAuditChainInTransaction(db);
  assertAuditChainUsableInTransaction(db);
  const exactTarget = `${appId}@${appVersion}`;
  const wildcardTarget = `${appId}@*`;
  const exactRow = readLatestAuditRow(db, EMERGENCY_BAN_AUDIT_ACTION, exactTarget);
  const wildcardRow = readLatestAuditRow(db, EMERGENCY_BAN_AUDIT_ACTION, wildcardTarget);
  const exact = exactRow === undefined ? undefined : parseBanFact(appId, appVersion, exactTarget, exactRow);
  const wildcard = wildcardRow === undefined ? undefined : parseBanFact(appId, appVersion, wildcardTarget, wildcardRow);
  return selectEffectiveBanFact(exact, wildcard);
}

/** 权威读持久封禁清单：同锁+checkpoint 门，每 target 取最近一条、按 target 稳定排序；
 *  不缓存、不回退内存、无结果返回 []。必须运行在受信事务内（先锁再查）。 */
export function emergencyBanFactsInTransaction(db: Pick<PgConnection, 'prepare'>): EmergencyBanAuthorityFact[] {
  lockAuditChainInTransaction(db);
  assertAuditChainUsableInTransaction(db);
  const rows = db.prepare(AUDIT_BAN_FACTS_SQL).all(EMERGENCY_BAN_AUDIT_ACTION) as Array<AuditRow & { target?: unknown }>;
  return rows.map((row) => parseBanFactRow(row));
}

/** 持久封禁登记：先锁再查、过 checkpoint 门，然后经生产回调 persistAudit 恰好一次写审计
 *  （推荐同事务 store.audit，自动 correlation、同连接直追加），并回读校验写成功。
 *  persistAudit 抛错即整体失败外抛（外层事务回滚）；重发登记按"最近一条生效"语义仍追加。
 *  事务提交由外层受信事务负责；本模块不吞错、不内存先行。 */
export function emergencyBanRegisterInTransaction(
  db: Pick<PgConnection, 'prepare'>,
  record: EmergencyBanRecord,
  persistAudit: (append: EmergencyBanAuditAppend) => void,
): EmergencyBanAuthorityFact {
  assertBanRecordValid(record);
  requirePersistAudit(persistAudit);
  lockAuditChainInTransaction(db);
  assertAuditChainUsableInTransaction(db);
  const target = `${record.appId}@${record.appVersion}`;
  persistAudit({
    action: EMERGENCY_BAN_AUDIT_ACTION,
    target,
    details: {
      appId: record.appId,
      appVersion: record.appVersion,
      level: record.level,
      reason: record.reason,
      blocked: [...record.blocked],
      safetyCancellation: record.safetyCancellation,
    },
  });
  const written = readLatestAuditRow(db, EMERGENCY_BAN_AUDIT_ACTION, target);
  if (written === undefined) throw new Error('EMERGENCY_BAN_AUTHORITY_WRITE_NOT_READABLE');
  return parseBanFact(record.appId, record.appVersion, target, written);
}

/** 持久结案存证（只存证，不重派）：同 run 同判同证幂等（返回既有记录且 persistAudit 不被
 *  调用、不重复审计），判定或证据不同一律拒绝。verdict 由调用方经内核 settleBannedStep
 *  计算后传入。 */
export function bannedStepSettleRegisterInTransaction(
  db: Pick<PgConnection, 'prepare'>,
  input: BannedStepSettleRegisterInput,
  persistAudit: (append: EmergencyBanAuditAppend) => void,
): BannedStepSettleRegisterResult {
  assertSettleInputValid(input);
  requirePersistAudit(persistAudit);
  lockAuditChainInTransaction(db);
  assertAuditChainUsableInTransaction(db);
  const existing = readLatestAuditRow(db, BANNED_STEP_SETTLE_AUDIT_ACTION, input.runId);
  if (existing !== undefined) {
    const prior = parseSettleDetails(existing, input.runId);
    if (prior.verdict === input.verdict && prior.appId === input.appId && prior.appVersion === input.appVersion
      && canonical(prior.evidence) === canonical(input.evidence)) {
      return { ...prior, runId: input.runId, replayed: true };
    }
    throw new Error('EMERGENCY_BAN_AUTHORITY_SETTLE_CONFLICT');
  }
  persistAudit({
    action: BANNED_STEP_SETTLE_AUDIT_ACTION,
    target: input.runId,
    details: {
      appId: input.appId,
      appVersion: input.appVersion,
      verdict: input.verdict,
      redispatchAllowed: input.verdict === 'CONTROLLED_RETRY_ALLOWED',
      evidence: input.evidence,
    },
  });
  const written = readLatestAuditRow(db, BANNED_STEP_SETTLE_AUDIT_ACTION, input.runId);
  if (written === undefined) throw new Error('EMERGENCY_BAN_AUTHORITY_WRITE_NOT_READABLE');
  return { ...parseSettleDetails(written, input.runId), replayed: false };
}

/** 权威读某 Run 的持久结案结论（未结案 undefined）；无内存回退。受信事务内先锁再查。 */
export function bannedStepSettleFactOfInTransaction(
  db: Pick<PgConnection, 'prepare'>,
  runId: string,
): BannedStepSettleRegisterResult | undefined {
  requireInput(isNonEmptyString(runId));
  lockAuditChainInTransaction(db);
  assertAuditChainUsableInTransaction(db);
  const row = readLatestAuditRow(db, BANNED_STEP_SETTLE_AUDIT_ACTION, runId);
  return row === undefined ? undefined : parseSettleDetails(row, runId);
}

/** 派发首拍封禁拒绝审计：同审计链锁+checkpoint 门+判重+写后回读；限同 run、action=BLOCKED、
 *  requestKind='dispatch' 且 reason 相同才视为已记；返回是否写入。其他 action 或非 dispatch
 *  拒绝行不干扰去重。persistAudit 抛错或回读不符即整体失败外抛。 */
export function emergencyBanBlockedAuditInTransaction(
  db: Pick<PgConnection, 'prepare'>,
  input: EmergencyBanBlockedAuditInput,
  persistAudit: (append: EmergencyBanAuditAppend) => void,
): boolean {
  requireInput(isNonEmptyString(input.runId) && isNonEmptyString(input.actor) && isNonEmptyString(input.details.reason));
  requireInput(input.details.requestKind === 'dispatch');
  requirePersistAudit(persistAudit);
  lockAuditChainInTransaction(db);
  assertAuditChainUsableInTransaction(db);
  const existing = db.prepare(AUDIT_BLOCKED_DISPATCH_DEDUP_SQL)
    .get(EMERGENCY_BAN_BLOCKED_AUDIT_ACTION, input.runId, input.details.reason);
  if (existing !== undefined) return false;
  persistAudit({
    action: EMERGENCY_BAN_BLOCKED_AUDIT_ACTION,
    target: input.runId,
    details: { ...input.details },
  });
  const written = readLatestAuditRow(db, EMERGENCY_BAN_BLOCKED_AUDIT_ACTION, input.runId);
  if (written === undefined) throw new Error('EMERGENCY_BAN_AUTHORITY_WRITE_NOT_READABLE');
  let body: unknown;
  try {
    body = JSON.parse(written.details as string);
  } catch {
    throw new Error('EMERGENCY_BAN_AUTHORITY_WRITE_NOT_READABLE');
  }
  if (typeof body !== 'object' || body === null
    || (body as Record<string, unknown>).requestKind !== 'dispatch'
    || (body as Record<string, unknown>).reason !== input.details.reason
    || (body as Record<string, unknown>).appId !== input.details.appId
    || (body as Record<string, unknown>).appVersion !== input.details.appVersion
    || (input.details.state !== undefined && (body as Record<string, unknown>).state !== input.details.state)) {
    throw new Error('EMERGENCY_BAN_AUTHORITY_WRITE_NOT_READABLE');
  }
  return true;
}

/** 构造 registry 注入的权威读；访问面缺失或伪对象直接拒绝（fail-closed），
 *  判定读在受信同步事务内先锁再查。 */
export function createEmergencyBanAuthorityReader(access: EmergencyBanAuthorityAccess): EmergencyBanAuthorityReader {
  if (access === null || typeof access !== 'object'
    || typeof access.transaction !== 'function'
    || access.connection === null || typeof access.connection !== 'object'
    || typeof access.connection.prepare !== 'function') {
    throw new Error('EMERGENCY_BAN_AUTHORITY_ACCESS_INVALID');
  }
  return Object.freeze({
    banFactOf(appId: string, appVersion: string): EmergencyBanAuthorityFact | undefined {
      requireInput(isNonEmptyString(appId) && isNonEmptyString(appVersion));
      return access.transaction(() => emergencyBanFactOfInTransaction(access.connection, appId, appVersion));
    },
    banFacts(): EmergencyBanAuthorityFact[] {
      return access.transaction(() => emergencyBanFactsInTransaction(access.connection));
    },
  });
}
