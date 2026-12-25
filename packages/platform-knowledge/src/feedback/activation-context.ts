/** EL-12 D3 / G7 / G9 / EL-10 T6：受信激活上下文（撤回历史 revokedHistory 与有效模式 activePatterns）服务端查询。
 *
 *  契约（scripts/lib/learning-acceptance/authority-context.mjs:1-7）：学习入口激活前即时
 *  GET /knowledge/feedback/activation-context?knowledgeId=…&runId=…
 *  → 200 {ok:true,result:{knowledgeId,runId,revokedHistory,activePatterns}}。
 *  fail-closed：知识缺失、存储端口缺失、模式租户/项目不可证实、条目形状不可证实一律抛错
 *  （HTTP 非 200，客户端按 ACTIVATION_CONTEXT_UNAVAILABLE 拒绝激活），绝不伪造空数组；
 *  空数组只允许来自真实查询后确实无记录。同租户受权：租户只取鉴权主体（orgId/region 必填），
 *  查询串/请求体不得携带租户；跨租户模式条目跳过，无租户字段条目拒绝。
 *  T6：激活上下文按可信 Run 项目限定——projectId 只取服务端 Run 绑定解析（assertAuthorizedActivationRun），
 *  未知拒绝、不补齐、不采信自报；模式列表 SQL 必填项目，条目逐项核验完整域（org/region/project）且严格 ACTIVE。
 *  错误按包内既有风格 throw new Error('CODE')。
 *  G5（CR04/CR05）：查询 runId 经服务端 Run 绑定解析核实为请求主体真实授权的租户项目 Run
 *  （不回显当授权）。
 *  G7/G9（CR-G1）：撤回历史只取真实修订状态（core-crud.setState 写入的 knowledge_revisions.state）；
 *  证据溯源只认真实审计事实（core-crud.setState → audit-chain.event 写入的 knowledge_events）。
 *  真实旧撤回事实以审计序号 auditSequence + withdrawnAt 标识；绝不借验证回执（store.ts ReceiptRecord
 *  无 run/org/region），也不认审计事件 details 自报的 receiptDigest/receiptId（自证）——本模块
 *  绝不产生 receiptId；新修订的权威重验证回执由正式激活链经 formalInput 独立核对（withdrawal-audit.ts）。 */

import { withdrawalAuditFactsOf, type WithdrawalAuditFact } from './withdrawal-audit.js';
import { EXPERIENCE_PATTERN_SCHEMA_VERSION, PATTERN_CONDITION_KEYS, PATTERN_STATUSES } from '../experience/pattern-v1.js';

export const ACTIVATION_CONTEXT_INPUT_INVALID = 'ACTIVATION_CONTEXT_INPUT_INVALID';
export const ACTIVATION_CONTEXT_UNAVAILABLE = 'ACTIVATION_CONTEXT_UNAVAILABLE';
/** CR05：查询 runId 不是请求主体真实授权的租户项目 Run（服务端 Run 绑定解析未命中或租户/项目不符）。 */
export const ACTIVATION_CONTEXT_RUN_UNAUTHORIZED = 'ACTIVATION_CONTEXT_RUN_UNAUTHORIZED';

export type RevokedHistoryState = 'REVOKED' | 'SUPERSEDED' | 'CONFLICT';

export interface RevokedHistoryEntry {
  knowledgeId: string;
  revision: number;
  state: RevokedHistoryState;
  /** G9：真实旧撤回审计事实序号（knowledge_events.sequence，同修订/同终态操作的最高序号事件）。 */
  auditSequence?: number;
  /** G9：真实旧撤回事件记录时刻（knowledge_events.created_at），重评按先后核对。 */
  withdrawnAt?: string;
}

/** AP15/KENG03 + AP16/CR01：按官方 PatternScope 必要字段投影，并带准确 revision 与 condition/conflictsWith
 *  （供客户端按 pattern-v1.ts:353-357 双向显式冲突判定）；仅白名单字段，不扩散原始记录。 */
export interface ActivePatternScope {
  orgId: string;
  regionId: string;
  projectId: string;
  shared: boolean;
  sceneId: string;
  roleScope: readonly string[];
}

export interface ActivePatternEntry {
  patternId: string;
  revision: number;
  topic?: string;
  state: 'ACTIVE';
  scope: ActivePatternScope;
  condition: Readonly<Record<string, string>>;
  conflictsWith: readonly Readonly<{ patternId: string; revision: number }>[];
}

export interface ActivationContextResult {
  knowledgeId: string;
  runId: string;
  revokedHistory: readonly RevokedHistoryEntry[];
  activePatterns: readonly ActivePatternEntry[];
}

export interface ActivationContextInput {
  knowledgeId: string;
  runId: string;
  /** 鉴权主体租户（orgId/region 均必填）：模式列表按该受信域在 SQL 前置过滤，拒绝未授权字段。 */
  orgId: string;
  region: string;
  /** T6：可信 Run 项目（由服务端 Run 绑定解析得出，不得来自查询串/请求体自报）。 */
  projectId: string;
}

/** 查询端口：与 KnowledgeStoreLike 的 get 及 PgKnowledgeStore 的 experiencePatternList 结构相容；
 *  端口缺失由调用方 fail-closed。
 *  receiptsFor 只是验证回执（store.ts ReceiptRecord）合同，保留声明仅为与既有 service 装配兼容：
 *  验证回执不是撤回证据，本模块绝不读取、绝不据其推导 receiptId。
 *  auditEventsFor 读真实审计事实（knowledge_events 行：{sequence,id,revision,operation,details,createdAt}）；
 *  未装配 = 无同事件审计证据 → 不附 auditSequence/withdrawnAt（绝不以其他来源替代）。 */
export interface ActivationContextPort {
  get(id: string, revision?: number, tenant?: { orgId: string; region: string }): unknown;
  receiptsFor?(id: string, revision?: number, tenant?: { orgId: string; region: string }): readonly unknown[];
  auditEventsFor?(id: string, revision: number, tenant: { orgId: string; region: string }): readonly unknown[];
  experiencePatternList?(filter?: unknown): readonly unknown[];
}

/** G13：真实知识修订状态全集（schema.ts:8 State）；非法状态 fail-closed，绝不当未撤回。 */
const KNOWN_REVISION_STATES: readonly string[] = Object.freeze(['CANDIDATE', 'ACTIVE', 'CONFLICT', 'SUPERSEDED', 'REVOKED']);
const REVOKED_STATES: readonly string[] = Object.freeze(['REVOKED', 'SUPERSEDED', 'CONFLICT']);

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
/** 与官方 pattern-v1.ts TOKEN 同口径：作用域/编号字段必须是合法 token。 */
const SCOPE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const isScopeToken = (value: unknown): value is string => typeof value === 'string' && SCOPE_TOKEN.test(value);

/** G13：修订状态归一（trim+大写）后再判定撤回态/活跃态，避免大小写/空白漏判。 */
const normalizeRevisionState = (value: unknown): string | undefined =>
  (isNonEmptyString(value) ? value.trim().toUpperCase() : undefined);

/** AP17e：经验模式合法状态全集以官方 pattern-v1 PATTERN_STATUSES（ExperiencePatternV1.status）为唯一权威；
 *  未知状态（含大小写/空白不符）一律 fail-closed 拒绝，绝不静默跳过或当作非 ACTIVE。 */
const KNOWN_PATTERN_STATUSES: readonly string[] = PATTERN_STATUSES;
/** AP17e：解析模式条目自有状态——Record 可带 state 或权威字段 status，至少其一必填；
 *  两者并存必须均为合法枚举值且逐字相同（矛盾拒绝）；缺失/未知/非字符串一律拒绝。
 *  返回合法状态（ACTIVE 或合法非 ACTIVE），由调用方决定投影或跳过。 */
const resolvePatternStatus = (record: Record<string, unknown>): string => {
  const candidates: string[] = [];
  for (const key of ['state', 'status'] as const) {
    const raw = record[key];
    if (raw === undefined) continue;
    if (typeof raw !== 'string' || !KNOWN_PATTERN_STATUSES.includes(raw)) {
      throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    }
    candidates.push(raw);
  }
  if (candidates.length === 0) throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
  if (candidates.length === 2 && candidates[0] !== candidates[1]) {
    throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
  }
  return candidates[0];
};

/** EL10M1：仅严格匹配官方 toLegacyView 完整只读外壳（键全集/值/嵌套 record 形状）；
 *  不读取嵌套状态、不投影；其余 legacy/只读/不可激活标记与 ACTIVE 冲突或伪旧一律受控拒绝。 */
const LEGACY_VIEW_KEYS: readonly string[] = Object.freeze([
  'legacy', 'readOnly', 'status', 'schemaVersion', 'activatable', 'eligibleForValidation', 'record',
]);
const LEGACY_VIEW_KEY_SET: ReadonlySet<string> = new Set(LEGACY_VIEW_KEYS);
const LEGACY_CONFLICT_KEYS: readonly string[] = Object.freeze(['legacy', 'readOnly', 'activatable', 'eligibleForValidation']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function isExactLegacyPatternView(record: Record<string, unknown>): boolean {
  const keys = Reflect.ownKeys(record);
  if (keys.length !== LEGACY_VIEW_KEYS.length) return false;
  if (keys.some((key) => typeof key !== 'string' || !LEGACY_VIEW_KEY_SET.has(key))) return false;
  if (record.legacy !== true || record.readOnly !== true || record.status !== 'LEGACY'
    || record.schemaVersion !== null || record.activatable !== false
    || record.eligibleForValidation !== false) return false;
  return isPlainRecord(record.record);
}

function hasLegacyConflictMarker(record: Record<string, unknown>): boolean {
  return LEGACY_CONFLICT_KEYS.some((key) => Object.prototype.hasOwnProperty.call(record, key));
}

const pickText = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
};

/** 输入校验：knowledgeId/runId 非空且 runId 非占位（与客户端 loadActivationContext 同口径）；
 *  租户 orgId/region 必填（来自鉴权主体）；T6：projectId 必填且只由服务端可信 Run 绑定解析提供
 *  （HTTP 查询串/请求体不接收 projectId）；其余未知键一律拒绝。 */
export function validateActivationContextInput(input: ActivationContextInput): void {
  if (!input || typeof input !== 'object') throw new Error(ACTIVATION_CONTEXT_INPUT_INVALID);
  // T6：调用契约封闭——只收 knowledgeId/runId/orgId/region/projectId，其他未授权字段一律拒绝。
  for (const key of Object.keys(input)) {
    if (!['knowledgeId', 'runId', 'orgId', 'region', 'projectId'].includes(key)) throw new Error(ACTIVATION_CONTEXT_INPUT_INVALID);
  }
  if (!isNonEmptyString(input.knowledgeId)) throw new Error(ACTIVATION_CONTEXT_INPUT_INVALID);
  if (!isNonEmptyString(input.runId) || input.runId === 'scoring') throw new Error(ACTIVATION_CONTEXT_INPUT_INVALID);
  if (!isNonEmptyString(input.orgId) || !isNonEmptyString(input.region)) throw new Error(ACTIVATION_CONTEXT_INPUT_INVALID);
  if (!isNonEmptyString(input.projectId)) throw new Error(ACTIVATION_CONTEXT_INPUT_INVALID);
}

/** CR05/T6：查询 runId 必须是请求主体真实授权的租户项目 Run——经服务端 Run 绑定解析逐请求核实
 *  （KnowledgeService.setRunBindingResolver / 装配方 installed.resolveRunBinding 是唯一接线口），
 *  绝不把查询串回显当授权。绑定解析未配置（缺外部接线）抛 ACTIVATION_CONTEXT_UNAVAILABLE；
 *  解析未命中、绑定租户与主体租户不符（'default' 缺省归一，与绑定租户投影同口径）抛
 *  ACTIVATION_CONTEXT_RUN_UNAUTHORIZED；绑定项目缺失/空/非字符串（未知）一律拒绝，绝不用
 *  'default' 或调用方自报补齐；调用方携带 projectId 时必须与可信 Run 项目逐字一致（禁错配）。
 *  返回可信 Run 的 projectId 供下游按项目限定激活上下文。HTTP 400 非租户掩蔽，客户端一律 fail-closed 拒绝激活。 */
export function assertAuthorizedActivationRun(
  resolveRun: ((runId: string) => unknown) | undefined,
  input: Pick<ActivationContextInput, 'runId' | 'orgId' | 'region'> & { projectId?: unknown },
): string {
  if (typeof resolveRun !== 'function') throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
  const resolved = resolveRun(input.runId) as
    { context?: unknown; orgId?: unknown; region?: unknown; projectId?: unknown } | null | undefined;
  if (!resolved || typeof resolved !== 'object') throw new Error(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED);
  const context = resolved.context && typeof resolved.context === 'object'
    ? resolved.context as { orgId?: unknown; region?: unknown; projectId?: unknown }
    : undefined;
  const tenantView = context ?? { orgId: resolved.orgId, region: resolved.region, projectId: resolved.projectId };
  const tenantValue = (value: unknown): string => (typeof value === 'string' && value.trim() !== '' ? value : 'default');
  if (tenantValue(tenantView.orgId) !== tenantValue(input.orgId)
    || tenantValue(tenantView.region) !== tenantValue(input.region)) {
    throw new Error(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED);
  }
  // T6：项目只取可信 Run 绑定（未知/缺项目拒绝，不补齐）；自报 projectId 与可信项目不符即拒绝。
  const trustedProjectId = typeof tenantView.projectId === 'string' && tenantView.projectId.trim() !== ''
    ? tenantView.projectId : undefined;
  if (trustedProjectId === undefined) throw new Error(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED);
  if (input.projectId !== undefined && input.projectId !== trustedProjectId) {
    throw new Error(ACTIVATION_CONTEXT_RUN_UNAUTHORIZED);
  }
  return trustedProjectId;
}

/** 服务端真实查询：逐修订读取真实修订状态（REVOKED/SUPERSEDED/CONFLICT 进历史，供新检索/新消费
 *  拒用），真实旧撤回事实只取同一修订/终态操作的真实审计事件（auditSequence/withdrawnAt），
 *  绝不产生 receiptId（验证回执或审计 details 自报字段都不算撤回证明）。
 *  T6/AP15/AP16：经验模式经存储真实列表按受信域（orgId+regionId+projectId）过滤，返回条目逐项核验
 *  官方 PatternScope（org/region/project/shared/sceneId/roleScope）与严格 ACTIVE 后，按白名单投影
 *  patternId/revision/state/scope/condition/conflictsWith（冲突引用双向判定所需，跨域条目不出现在结果）。
 *  任何来源不可得/形状不可证实即抛 ACTIVATION_CONTEXT_UNAVAILABLE（fail-closed），调用方不得当空放行。 */
export function buildActivationContext(port: ActivationContextPort, input: ActivationContextInput): ActivationContextResult {
  validateActivationContextInput(input);
  const tenant = { orgId: input.orgId, region: input.region };
  const latest = port.get(input.knowledgeId, undefined, tenant) as { knowledgeId?: unknown; revision?: unknown } | null | undefined;
  if (!latest || typeof latest !== 'object') throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
  const latestRevision = latest.revision;
  if (typeof latestRevision !== 'number' || !Number.isSafeInteger(latestRevision) || latestRevision < 1) {
    throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
  }
  if (latest.knowledgeId !== undefined && latest.knowledgeId !== input.knowledgeId) {
    throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
  }
  const revokedHistory: RevokedHistoryEntry[] = [];
  for (let revision = 1; revision <= latestRevision; revision += 1) {
    const record = port.get(input.knowledgeId, revision, tenant) as
      { knowledgeId?: unknown; revision?: unknown; state?: unknown } | null | undefined;
    // G7：真实修订状态是撤回历史的唯一拒用依据；任一修订行不可得/形状不可证实即失败关闭
    // （绝不把缺修订数据当作「未撤回」放行）。
    if (!record || typeof record !== 'object') throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    if (record.knowledgeId !== undefined && record.knowledgeId !== input.knowledgeId) {
      throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    }
    if (record.revision !== undefined && record.revision !== revision) {
      throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    }
    const state = normalizeRevisionState(record.state);
    if (state === undefined || !KNOWN_REVISION_STATES.includes(state)) {
      throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    }
    if (!REVOKED_STATES.includes(state)) continue;
    // G9：真实旧撤回事实 = 同修订/同终态操作的真实审计事件（取最高审计序号）；缺事件则无事实字段，
    // 下游低修订重评按「缺源」拒绝。绝不产生 receiptId（不借验证回执、不认事件 details 自证）。
    let withdrawalFact: { auditSequence?: number; withdrawnAt?: string } = {};
    if (typeof port.auditEventsFor === 'function') {
      const events = port.auditEventsFor(input.knowledgeId, revision, tenant);
      if (!Array.isArray(events)) throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
      const facts = withdrawalAuditFactsOf(events, { knowledgeId: input.knowledgeId, revision });
      let latestFact: WithdrawalAuditFact | undefined;
      for (const fact of facts) {
        if (fact.state !== state) continue;
        if (latestFact === undefined || fact.auditSequence > latestFact.auditSequence) latestFact = fact;
      }
      if (latestFact !== undefined) {
        withdrawalFact = { auditSequence: latestFact.auditSequence, withdrawnAt: latestFact.recordedAt };
      }
    }
    revokedHistory.push({
      knowledgeId: input.knowledgeId,
      revision,
      state: state as RevokedHistoryState,
      ...withdrawalFact,
    });
  }
  if (typeof port.experiencePatternList !== 'function') throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
  // T6：列表按可信受信域（orgId+regionId+projectId）查询，SQL 前置域过滤；端口异常/非数组失败关闭。
  let listed: readonly unknown[];
  try {
    listed = port.experiencePatternList(Object.freeze({
      orgId: input.orgId, regionId: tenant.region, projectId: input.projectId,
    }));
  } catch {
    throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
  }
  if (!Array.isArray(listed)) throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
  const activePatterns: ActivePatternEntry[] = [];
  for (const row of listed) {
    const record = row as Record<string, unknown> | null | undefined;
    if (!record || typeof record !== 'object') throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    // EL10M1：混合列表中的官方旧只读视图（toLegacyView 产物）明确跳过（不读嵌套状态、不投影）；
    // 任何展平 legacy:true / readOnly/activatable 冲突标记 / 伪旧与损坏形状仍 fail-closed 拒绝。
    if (isExactLegacyPatternView(record)) continue;
    if (hasLegacyConflictMarker(record)
      || (Object.prototype.hasOwnProperty.call(record, 'schemaVersion')
        && record.schemaVersion !== EXPERIENCE_PATTERN_SCHEMA_VERSION)) {
      throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    }
    const scope = record.scope && typeof record.scope === 'object' && !Array.isArray(record.scope)
      ? record.scope as Record<string, unknown> : undefined;
    const orgId = pickText(record, 'orgId') ?? (scope !== undefined ? pickText(scope, 'orgId') : undefined);
    const regionId = (pickText(record, 'regionId') ?? pickText(record, 'region'))
      ?? (scope !== undefined ? pickText(scope, 'regionId') ?? pickText(scope, 'region') : undefined);
    const projectId = pickText(record, 'projectId') ?? (scope !== undefined ? pickText(scope, 'projectId') : undefined);
    // AP15/KENG03/§9：按官方 PatternScope 必要字段完整校验（org/region/project/shared/sceneId/roleScope）；
    // 缺任一或类型/格式非法即 fail-closed 拒绝，不得静默跳过、不得补默认值。
    if (scope === undefined) throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    const shared = scope.shared;
    const sceneId = scope.sceneId;
    const roleScope = scope.roleScope;
    if (!isScopeToken(orgId) || !isScopeToken(regionId) || !isScopeToken(projectId)
      || typeof shared !== 'boolean' || !isScopeToken(sceneId)
      || !Array.isArray(roleScope) || roleScope.length === 0
      || !roleScope.every((role) => isScopeToken(role))) {
      throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    }
    // 逐项全域严格比对（SQL 已前置过滤，此处后置双校）；跨租户/区域/项目条目不纳入、不外泄。
    if (orgId !== input.orgId || regionId !== input.region || projectId !== input.projectId) continue;
    const patternId = pickText(record, 'patternId');
    if (!isScopeToken(patternId)) throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    // AP17e：状态按官方枚举校验自有 state/status 至少其一，并存须有效且相同（矛盾拒绝）；
    // 仅合法非 ACTIVE 跳过，缺失/未知/矛盾一律拒绝，绝不静默跳过或洗成 ACTIVE。
    const state = resolvePatternStatus(record);
    if (state !== 'ACTIVE') continue;
    // AP15/KENG03：合法 ACTIVE 条目必须带准确 revision 与冲突判定所需允许字段（condition/conflictsWith），
    // 缺/非法一律拒绝，不静默按无冲突放行。
    const revision = record.revision;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
      throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    }
    const conditionInput = record.condition;
    if (!conditionInput || typeof conditionInput !== 'object' || Array.isArray(conditionInput)) {
      throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    }
    const condition: Record<string, string> = {};
    for (const key of PATTERN_CONDITION_KEYS) {
      const value = (conditionInput as Record<string, unknown>)[key];
      if (value === undefined) continue;
      if (typeof value !== 'string' || value.trim() === '') throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
      condition[key] = value;
    }
    if (Object.keys(condition).length === 0) throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    const conflictsInput = record.conflictsWith;
    if (!Array.isArray(conflictsInput)) throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
    const conflictsWith: { patternId: string; revision: number }[] = [];
    for (const item of conflictsInput as unknown[]) {
      const ref = item as Record<string, unknown> | null | undefined;
      if (!ref || typeof ref !== 'object' || Array.isArray(ref) || !isScopeToken(ref.patternId)
        || typeof ref.revision !== 'number' || !Number.isSafeInteger(ref.revision) || ref.revision < 1) {
        throw new Error(ACTIVATION_CONTEXT_UNAVAILABLE);
      }
      conflictsWith.push(Object.freeze({ patternId: ref.patternId, revision: ref.revision }));
    }
    const topic = pickText(record, 'topic');
    activePatterns.push(Object.freeze({
      patternId,
      revision,
      ...(topic !== undefined ? { topic } : {}),
      state: 'ACTIVE' as const,
      scope: Object.freeze({ orgId, regionId, projectId, shared, sceneId, roleScope: Object.freeze([...roleScope]) }),
      condition: Object.freeze(condition),
      conflictsWith: Object.freeze(conflictsWith),
    }));
  }
  return {
    knowledgeId: input.knowledgeId,
    runId: input.runId,
    revokedHistory: Object.freeze(revokedHistory),
    activePatterns: Object.freeze(activePatterns),
  };
}
