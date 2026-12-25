/** EL-09：knowledge_decision_evidence / knowledge_decision_receipt / feedback_inbox 的 PG 存储层。
 *
 *  与内存账本 src/feedback/decision-evidence-v1.ts 同语义（表由 pg/migrations/el-09-decision-evidence.sql
 *  建出，阶梯重放块见 pg/schema-ladder.sql 的 EL-09/EL-10 级外追加块）：
 *  - 幂等键唯一：同键同内容返回原记录与原编号（duplicate=true），同键异内容 IDEMPOTENCY_KEY_REUSED；
 *    校验/指纹统一复用 validateDecisionEvidence / contentFingerprint，PG 侧不另写指纹。
 *  - 追加账不可改不可删：撤回/纠错以新 RETRACTED 行表达并带 retracts_evidence_id，原行不动。
 *  - 效果视图只认「决策记录 + 下一轮验证回执」齐备的行；RETRIEVED/USED 不推导效果；撤回后重算为未证明。
 *  - 收件箱同事务收账+应用：outbox 重投只应用一次；同键异载荷拒（INBOX_PAYLOAD_CONFLICT）；
 *    apply 仅受控确定性业务拒绝（CorrectionDeterministicRejection：CORRECTION_FACT_CONFLICT/
 *    CORRECTION_FACT_INVALID/IDEMPOTENCY_KEY_REUSED）持久记 REJECTED，其余异常原样上抛回滚，
 *    outbox 重投可重试。
 *  - 租户面沿用一门面一库命名空间 + project_id 维度（与 usage-facts 同口径）；roleId 只取服务端受信入参。
 */
import { randomUUID } from 'node:crypto';
import {
  DECISION_EVIDENCE_INVALID,
  IDEMPOTENCY_KEY_REUSED,
  OVERWRITE_NOT_ALLOWED,
  assertNewDecisionInitialState,
  contentFingerprint,
  exactKeys,
  matchesDecisionDomain,
  parseReceipt,
  parseTrustedRegionContext,
  resolveDecisionDomain,
  validateDecisionEvidence,
  type DecisionDomain,
  type DecisionEvidence,
  type DecisionEvidenceFilter,
  type DecisionEvidenceOptions,
  type DecisionEvidenceTrustedContext,
  type DecisionEffectRow,
  type NextRoundReceipt,
  type RetractEvidenceInput,
} from '../../feedback/decision-evidence-v1.js';
import {
  INBOX_PAYLOAD_CONFLICT,
  decideInboxDelivery,
  parseFeedbackInboxDelivery,
} from '../../feedback/feedback-inbox.js';
import type { DecisionKnowledgeResolver } from '../../feedback/decision-evidence-v1.js';
import {
  hasValidNextRoundAuthority,
  verifyNextRoundAuthority,
  type NextRoundAuthorityExpectation,
  type NextRoundAuthorityLookup,
} from '../../feedback/next-round-authority.js';
import {
  CORRECTION_FACT_INVALID,
  CorrectionDeterministicRejection,
  isCorrectionDeterministicRejection,
} from '../../feedback/correction-delivery.js';
import { CORRECTION_FACT_CONFLICT } from './correction-facts.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

function invalid(): never {
  throw new Error(DECISION_EVIDENCE_INVALID);
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : String(value);
}

function asNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) invalid();
  return parsed;
}

function asList(value: unknown): unknown[] {
  if (typeof value === 'string') {
    try { return JSON.parse(value) as unknown[]; } catch { return invalid(); }
  }
  return Array.isArray(value) ? value : invalid();
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try { return JSON.parse(value) as Record<string, unknown>; } catch { return invalid(); }
  }
  return isPlain(value) ? value : invalid();
}

/** 行 → 记录：键序与 validateDecisionEvidence 的输出逐字段一致（指纹按 JSON 序列化比较）。 */
function rowToRecord(row: PgRow): DecisionEvidence {
  const target = {
    objectType: asString(row.target_object_type),
    businessObjectId: asString(row.target_business_object_id),
    version: asString(row.target_version),
    revision: asNumber(row.target_revision),
    sha256: asString(row.target_sha256),
    ...(row.target_visit_id !== null && row.target_visit_id !== undefined ? { visitId: asString(row.target_visit_id) } : {}),
    ...(row.target_form_id !== null && row.target_form_id !== undefined ? { formId: asString(row.target_form_id) } : {}),
    ...(row.target_field_name !== null && row.target_field_name !== undefined ? { fieldName: asString(row.target_field_name) } : {}),
  };
  const knowledgeRef = {
    entryId: asString(row.knowledge_entry_id),
    revision: asNumber(row.knowledge_revision),
    contentDigest: asString(row.knowledge_content_digest),
    scope: asString(row.knowledge_scope),
  } as DecisionEvidence['knowledgeRef'];
  const usageEvents = asList(row.usage_events).map((raw) => {
    const item = isPlain(raw) ? raw : invalid();
    return { kind: asString(item.kind), eventId: asString(item.eventId), runId: asString(item.runId) };
  }) as DecisionEvidence['usageEvents'];
  return {
    schemaVersion: asString(row.schema_version) as DecisionEvidence['schemaVersion'],
    evidenceId: asString(row.evidence_id),
    idempotencyKey: asString(row.idempotency_key),
    runId: asString(row.run_id),
    projectId: asString(row.project_id),
    scenarioId: asString(row.scenario_id),
    roleId: asString(row.role_id),
    target: target as DecisionEvidence['target'],
    knowledgeRef,
    decision: asString(row.decision) as DecisionEvidence['decision'],
    reasonCode: asString(row.reason_code) as DecisionEvidence['reasonCode'],
    rationale: asString(row.rationale),
    nextRoundCheck: {
      plannedRoundId: asString(row.next_round_planned_round_id),
      criterionId: asString(row.next_round_criterion_id),
      status: asString(row.next_round_status) as DecisionEvidence['nextRoundCheck']['status'],
    },
    usageEvents,
    ...(row.correction_id !== null && row.correction_id !== undefined ? { correctionId: asString(row.correction_id) } : {}),
    observedAt: asString(row.observed_at),
    sourceEventId: asString(row.source_event_id),
    state: asString(row.state) as DecisionEvidence['state'],
  };
}

/** DE04/CR01-03：行的原始可信域——org_id/region_id 两列必须显式绑定为字符串（含合法 ''）；
 *  旧行两列 NULL 表示未绑定历史，返回 undefined，不得背书、撤回、重放或跨域命中。 */
function rowDomain(row: PgRow): DecisionDomain | undefined {
  if (typeof row.org_id !== 'string' || typeof row.region_id !== 'string') return undefined;
  return resolveDecisionDomain(row.org_id, row.region_id);
}

function currentDomain(conn: PgKnowledgeConn, trustedRegion: string | undefined): DecisionDomain {
  return resolveDecisionDomain(conn.instanceOrgId, trustedRegion);
}

/** 校验行原始域已绑定且与本次服务端受信域逐字一致；未绑定/跨域一律拒绝。 */
function assertBoundDomain(row: PgRow, expected: DecisionDomain): DecisionDomain {
  const stored = rowDomain(row);
  if (!stored || !matchesDecisionDomain(row.org_id, row.region_id, expected)) invalid();
  return stored;
}

const FILTER_COLUMNS: Record<string, string> = {
  projectId: 'project_id', runId: 'run_id', roleId: 'role_id',
  objectType: 'target_object_type', businessObjectId: 'target_business_object_id',
  version: 'target_version', revision: 'target_revision', sha256: 'target_sha256',
  visitId: 'target_visit_id', formId: 'target_form_id', fieldName: 'target_field_name',
  decision: 'decision', state: 'state', knowledgeEntryId: 'knowledge_entry_id',
};

function filterWhere(filter: DecisionEvidenceFilter): { clause: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  for (const [key, column] of Object.entries(FILTER_COLUMNS)) {
    const value = (filter as Record<string, unknown>)[key];
    if (value === undefined) continue;
    clauses.push(`${column} = ?`);
    params.push(key === 'sha256' ? asString(value).toLowerCase() : value);
  }
  return { clause: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params };
}

const EVIDENCE_COLUMNS = `schema_version, evidence_id, idempotency_key, run_id, project_id, scenario_id, role_id,
  target_object_type, target_business_object_id, target_version, target_revision, target_sha256,
  target_visit_id, target_form_id, target_field_name, knowledge_entry_id, knowledge_revision,
  knowledge_content_digest, knowledge_scope, decision, reason_code, rationale,
  next_round_planned_round_id, next_round_criterion_id, next_round_status, usage_events,
  correction_id, retracts_evidence_id, observed_at, source_event_id, state, org_id, region_id`;

function evidenceParams(record: DecisionEvidence, domain: DecisionDomain, retractsEvidenceId?: string): unknown[] {
  return [
    record.schemaVersion, record.evidenceId, record.idempotencyKey, record.runId, record.projectId,
    record.scenarioId, record.roleId, record.target.objectType, record.target.businessObjectId,
    record.target.version, record.target.revision, record.target.sha256,
    record.target.visitId ?? null, record.target.formId ?? null, record.target.fieldName ?? null,
    record.knowledgeRef.entryId, record.knowledgeRef.revision, record.knowledgeRef.contentDigest,
    record.knowledgeRef.scope, record.decision, record.reasonCode, record.rationale,
    record.nextRoundCheck.plannedRoundId, record.nextRoundCheck.criterionId, record.nextRoundCheck.status,
    JSON.stringify(record.usageEvents), record.correctionId ?? null, retractsEvidenceId ?? null,
    record.observedAt, record.sourceEventId, record.state, domain.orgId, domain.regionId,
  ];
}

/** 幂等落账（同内存 store()）：同键先比对项目/岗位、再比对持久原ID绑定、后比指纹；
 *  evidence_id 撞主键一律拒绝。DEC1C4A2：撤回重放必须核对持久列 retracts_evidence_id（绝不取请求回显）——
 *  撤回路径要求与本次目标逐字一致（同键换目标/普通行缺绑定均 IDEMPOTENCY_KEY_REUSED，防同指纹误 ACK）；
 *  普通提交路径要求命中行无撤回绑定（NULL）。命中/新写返回在撤回路径附带 retractsEvidenceId（仅由实写绑定取得）。 */
function storeRecord(
  conn: PgKnowledgeConn,
  record: DecisionEvidence,
  domain: DecisionDomain,
  retractsEvidenceId?: string,
): { record: DecisionEvidence; duplicate: boolean; retractsEvidenceId?: string } {
  const existing = conn.query(
    'SELECT * FROM knowledge_decision_evidence WHERE idempotency_key = ? FOR UPDATE',
    [record.idempotencyKey],
  )[0];
  if (existing !== undefined && existing !== null) {
    assertBoundDomain(existing, domain);
    const held = rowToRecord(existing);
    if (held.projectId !== record.projectId || held.roleId !== record.roleId) invalid();
    const heldTarget = existing.retracts_evidence_id === null || existing.retracts_evidence_id === undefined
      ? undefined
      : asString(existing.retracts_evidence_id);
    // 确定性业务冲突：仅 SELECT 比对后、INSERT 之前抛出（无部分写入），受控类型供收件箱精确分类。
    if (heldTarget !== retractsEvidenceId)
      throw new CorrectionDeterministicRejection(IDEMPOTENCY_KEY_REUSED);
    if (contentFingerprint(held) !== contentFingerprint(record))
      throw new CorrectionDeterministicRejection(IDEMPOTENCY_KEY_REUSED);
    return {
      record: held,
      duplicate: true,
      ...(heldTarget !== undefined ? { retractsEvidenceId: heldTarget } : {}),
    };
  }
  if (conn.query('SELECT 1 AS present FROM knowledge_decision_evidence WHERE evidence_id = ?', [record.evidenceId]).length > 0)
    invalid();
  conn.execute(
    `INSERT INTO knowledge_decision_evidence(${EVIDENCE_COLUMNS}) VALUES(${EVIDENCE_COLUMNS.split(',').map(() => '?').join(',')})`,
    evidenceParams(record, domain, retractsEvidenceId),
  );
  return { record, duplicate: false, ...(retractsEvidenceId !== undefined ? { retractsEvidenceId } : {}) };
}

function verifyKnowledge(resolver: DecisionKnowledgeResolver | undefined, record: DecisionEvidence): void {
  // DE-01：新提交必须有权威知识解析器；缺解析器不再默认放行（无权威来源不得写入）。
  if (!resolver) invalid();
  const authoritative = resolver(record.knowledgeRef.entryId);
  if (!authoritative) invalid();
  if (authoritative.revision !== record.knowledgeRef.revision
    || authoritative.contentDigest.toLowerCase() !== record.knowledgeRef.contentDigest
    || authoritative.scope !== record.knowledgeRef.scope) invalid();
}

/** DE04/CR01-03：回执权威域只认决策行已绑定的原始域（org+region），绝不再按本次受信域或当前知识
 *  唯一性猜历史：在同 org/region 下精确核对知识修订存档行（revision+digest+scope），错区/缺档/重复行
 *  一律 undefined（不放行）；旧未绑定行在调用前已被 assertBoundDomain 拒绝。 */
function authorityExpectation(
  conn: PgKnowledgeConn,
  decision: DecisionEvidence,
  receipt: NextRoundReceipt,
  domain: DecisionDomain,
): NextRoundAuthorityExpectation | undefined {
  const ref = decision.knowledgeRef;
  const rows = conn.query(
    "SELECT 1 AS present FROM knowledge_revisions WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? AND lower(digest)=? AND scope=? AND (scope <> 'project' OR project_id = ?)",
    [ref.entryId, ref.revision, domain.orgId, domain.regionId, ref.contentDigest, ref.scope, decision.projectId],
  );
  if (rows.length !== 1) return undefined;
  return { decision, receipt, orgId: domain.orgId, regionId: domain.regionId };
}

/** CR01/CR05 + DE04/CR01-03：重放/撤回/回执的存档核验——按引用精确 revision 在原始域 (org,region)
 *  精确查真实修订行（digest 与 scope 逐字一致）；缺档(0)、重复行(>1)、错域行一律
 *  DECISION_EVIDENCE_INVALID。不再按当前知识唯一性猜历史，也不回落到 region='' 旧行。 */
function verifyArchivedKnowledge(
  conn: PgKnowledgeConn,
  ref: DecisionEvidence['knowledgeRef'],
  domain: DecisionDomain,
  projectId?: string,
): void {
  // EL-09-A5：提交路径额外核 project 条目归属同项目（knowledge_revisions.project_id 列见 core-crud insert）；
  // 撤回不传 projectId，保留原校验，不放宽也不因新归属拒旧件。
  const projectClause = projectId === undefined ? '' : " AND (scope <> 'project' OR project_id = ?)";
  const rows = conn.query(
    `SELECT digest, scope FROM knowledge_revisions WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=?${projectClause}`,
    projectId === undefined
      ? [ref.entryId, ref.revision, domain.orgId, domain.regionId]
      : [ref.entryId, ref.revision, domain.orgId, domain.regionId, projectId],
  );
  if (rows.length !== 1) invalid();
  if (String(rows[0].digest).toLowerCase() !== ref.contentDigest) invalid();
  if (String(rows[0].scope) !== ref.scope) invalid();
}

/** 提交决策证据（幂等）。CR04 分流：同请求重放先按原已验证存档精确核实（knowledgeRef 与首次受理时
 *  逐字段一致即放行原编号，不按当前最新修订拒）；新提交必须引用当前有效修订（最新），不得凭旧修订
 *  冒充当前有效；同键异内容 IDEMPOTENCY_KEY_REUSED。
 *  DE04/CR01-03：新写绑定服务端受信域（实例 org + 独立 trustedRegion，缺省为合法 '' 域）；
 *  重放只在原域逐字一致且存档精确核验通过时返回原编号，旧未绑定行不可重放，跨域重放拒绝。 */
export function submitEvidence(
  conn: PgKnowledgeConn,
  input: unknown,
  options: DecisionEvidenceOptions,
  resolver?: DecisionKnowledgeResolver,
): { record: DecisionEvidence; duplicate: boolean } {
  return conn.transaction(() => {
    if (!isPlain(input)) invalid();
    const withId = input.evidenceId === undefined
      ? { ...input, evidenceId: randomUUID() }
      : input;
    const record = validateDecisionEvidence(withId, options);
    if (record.state !== 'ACTIVE') invalid();
    const domain = currentDomain(conn, (options as { trustedRegion?: string }).trustedRegion);
    const existing = conn.query(
      'SELECT * FROM knowledge_decision_evidence WHERE idempotency_key = ? FOR UPDATE',
      [record.idempotencyKey],
    )[0];
    if (existing !== undefined && existing !== null) {
      const heldDomain = assertBoundDomain(existing, domain);
      const held = rowToRecord(existing);
      if (held.projectId !== record.projectId || held.roleId !== record.roleId) invalid();
      // DEC1C4A2R：普通提交早退显式核持久列 retracts_evidence_id——命中行带撤回绑定即拒绝（有绑定即
      // REUSED，含 ACTIVE 但带绑定的损坏行同指纹也不放行，不依赖 state 入指纹的隐式保证）；
      // 指纹与撤回路径语义不变。
      if (existing.retracts_evidence_id !== null && existing.retracts_evidence_id !== undefined)
        throw new CorrectionDeterministicRejection(IDEMPOTENCY_KEY_REUSED);
      if (contentFingerprint(held) !== contentFingerprint(record))
        throw new CorrectionDeterministicRejection(IDEMPOTENCY_KEY_REUSED);
      // 重放同样贯穿原域精确存档核验：知识升级后同域旧版重放仍返回原编号，
      // 但异域/未绑定/缺档重放拒绝，不因幂等命中跳过核验。
      verifyArchivedKnowledge(conn, held.knowledgeRef, heldDomain, held.projectId);
      return { record: held, duplicate: true };
    }
    // DE-01：仅新提交限制未验证初态 PENDING 并核当前有效知识；幂等重放走上方的存档核验，不重复限制。
    assertNewDecisionInitialState(record);
    verifyKnowledge(resolver, record);
    verifyArchivedKnowledge(conn, record.knowledgeRef, domain, record.projectId);
    return storeRecord(conn, record, domain);
  });
}

/** 撤回入参形状复用契约 RetractEvidenceInput（re-export，service/http 直接引用）。 */
export type { RetractEvidenceInput };

/** 撤回：追加 RETRACTED 新行并引用被撤行（retracts_evidence_id），原行不改不删；效果视图按撤回重算；
 *  CR04：撤回不取最新修订——按原已验证存档的精确 revision+digest+scope 核实，知识升级后旧版证据仍可撤回，
 *  且撤回不恢复使用资格。
 *  DE04/CR01-03：只允许在原绑定域逐字一致时撤回，并在原域精确核验存档；旧未绑定行与跨域撤回拒绝；
 *  撤回副本沿用原域写入，不按当前请求域改写。
 *  DEC1C4A2：返回附带 retractsEvidenceId（仅由实写绑定/持久列取得，普通提交响应不带该字段）；
 *  重放幂等由 storeRecord 核持久原ID绑定，同键换目标拒绝，不按内容指纹误 ACK。 */
export function retractEvidence(
  conn: PgKnowledgeConn,
  evidenceId: string,
  input: RetractEvidenceInput,
  options: DecisionEvidenceOptions,
): { record: DecisionEvidence; duplicate: boolean; retractsEvidenceId?: string } {
  return conn.transaction(() => {
    const originalRow = conn.query('SELECT * FROM knowledge_decision_evidence WHERE evidence_id = ? FOR UPDATE', [evidenceId])[0];
    if (originalRow === undefined || originalRow === null) invalid();
    const original = rowToRecord(originalRow);
    const rawTrustedRegion = (options as unknown as Record<string, unknown> | null | undefined)?.trustedRegion;
    const domain = currentDomain(conn, rawTrustedRegion as string | undefined);
    const originalDomain = assertBoundDomain(originalRow, domain);
    const trustedRole = (options as unknown as Record<string, unknown>).trustedRole;
    if (typeof trustedRole !== 'string' || trustedRole !== original.roleId) invalid();
    const trustedProjectId = (options as unknown as Record<string, unknown>).trustedProjectId;
    if (trustedProjectId !== undefined && trustedProjectId !== original.projectId) invalid();
    if (!isPlain(input)) invalid();
    // CR03：撤回入参与内存契约一致——未知键、缺必填、显式 undefined 一律 DECISION_EVIDENCE_INVALID。
    if (!exactKeys(input, ['idempotencyKey', 'sourceEventId', 'observedAt'], ['rationale', 'correctionId'])) invalid();
    const copy: Record<string, unknown> = {
      schemaVersion: original.schemaVersion,
      evidenceId: randomUUID(),
      idempotencyKey: input.idempotencyKey,
      runId: original.runId,
      projectId: original.projectId,
      scenarioId: original.scenarioId,
      target: original.target,
      knowledgeRef: original.knowledgeRef,
      decision: original.decision,
      reasonCode: original.reasonCode,
      rationale: input.rationale ?? original.rationale,
      nextRoundCheck: original.nextRoundCheck,
      usageEvents: original.usageEvents,
      ...(input.correctionId !== undefined
        ? { correctionId: input.correctionId }
        : original.correctionId !== undefined ? { correctionId: original.correctionId } : {}),
      observedAt: input.observedAt,
      sourceEventId: input.sourceEventId,
      state: 'RETRACTED',
    };
    const record = validateDecisionEvidence(copy, options);
    verifyArchivedKnowledge(conn, record.knowledgeRef, originalDomain);
    return storeRecord(conn, record, originalDomain, evidenceId);
  });
}

/** 下一轮验证回执：同键同内容幂等返回，异内容 IDEMPOTENCY_KEY_REUSED；回执只补效果，不改决策行。
 *  DE-01 回执独立可信来源契约（仅核对，不虚构来源、不新增公开写口）：回执是 effect=IMPROVED 的唯一依据，
 *  需由独立于决策提交方的受信下一轮验证执行方签发，至少绑定 (evidenceId, plannedRoundId, criterionId)、
 *  受信主体与 run/项目/租户归属可核、observedAt 来自受信执行记录、receiptId 可核验防重放；当前只做
 *  形状/绑定/幂等/追加校验，来源认证尚未装配。RETRIEVED/USED 与纠错事实不得当改善。
 *  DE04/CR01-03：回执只允许写给原绑定域与本次受信域逐字一致的决策，并在原域精确核验存档；
 *  回执行沿用原域写入，旧未绑定行/跨域回执一律拒绝，异域回执不可背书本域决定。 */
export function recordNextRoundReceipt(
  conn: PgKnowledgeConn,
  receiptValue: unknown,
  authority?: NextRoundAuthorityLookup,
  trustedContext?: DecisionEvidenceTrustedContext,
): NextRoundReceipt {
  return conn.transaction(() => {
    // DE-03：受信区域只取服务端独立传入的上下文，绝不取回执请求体/客户端自报；形状非法即拒绝。
    const trustedRegion = parseTrustedRegionContext(trustedContext);
    const domain = currentDomain(conn, trustedRegion);
    const receipt = parseReceipt(receiptValue);
    const row = conn.query('SELECT * FROM knowledge_decision_evidence WHERE evidence_id = ? FOR UPDATE', [receipt.evidenceId])[0];
    if (row === undefined || row === null) invalid();
    assertBoundDomain(row, domain);
    const record = rowToRecord(row);
    // DE-02：已撤回/非 ACTIVE 决策不得再补回执（撤回拒写）。
    if (record.state !== 'ACTIVE') invalid();
    if (conn.query(
      'SELECT 1 AS hit FROM knowledge_decision_evidence WHERE retracts_evidence_id = ? AND org_id = ? AND region_id = ? LIMIT 1',
      [receipt.evidenceId, domain.orgId, domain.regionId],
    ).length > 0) invalid();
    if (record.nextRoundCheck.plannedRoundId !== receipt.plannedRoundId
      || record.nextRoundCheck.criterionId !== receipt.criterionId) invalid();
    if (Date.parse(receipt.observedAt) < Date.parse(record.observedAt)) invalid();
    const expected = authorityExpectation(conn, record, receipt, domain);
    if (expected === undefined) invalid();
    const existing = conn.query(
      'SELECT outcome, receipt_id, observed_at, org_id, region_id FROM knowledge_decision_receipt WHERE evidence_id = ? AND planned_round_id = ? AND criterion_id = ? FOR UPDATE',
      [receipt.evidenceId, receipt.plannedRoundId, receipt.criterionId],
    )[0];
    if (existing !== undefined && existing !== null) {
      // 旧未绑定/异域回执不得当幂等命中或背书；即便字段相同也拒绝。
      if (!matchesDecisionDomain(existing.org_id, existing.region_id, domain)) invalid();
      if (asString(existing.outcome) !== receipt.outcome
        || asString(existing.receipt_id) !== receipt.receiptId
        || asString(existing.observed_at) !== receipt.observedAt)
        throw new CorrectionDeterministicRejection(IDEMPOTENCY_KEY_REUSED);
      // DE-02：重复重放同样核权威来源；失效/撤回/未接一律拒写。
      verifyNextRoundAuthority(authority, expected);
      return receipt;
    }
    // DE-02：写入必须由独立服务端查证端口按 receiptId 反查并逐项核对；未接/失效/撤回/冒报/同轮成功拒写。
    verifyNextRoundAuthority(authority, expected);
    conn.execute(
      'INSERT INTO knowledge_decision_receipt(evidence_id, planned_round_id, criterion_id, outcome, receipt_id, observed_at, org_id, region_id) VALUES(?,?,?,?,?,?,?,?)',
      [receipt.evidenceId, receipt.plannedRoundId, receipt.criterionId, receipt.outcome, receipt.receiptId, receipt.observedAt, domain.orgId, domain.regionId],
    );
    return receipt;
  });
}

function fetchRecords(conn: PgKnowledgeConn, filter: DecisionEvidenceFilter, domain: DecisionDomain): readonly DecisionEvidence[] {
  const { clause, params } = filterWhere(filter);
  const scope = 'org_id = ? AND region_id = ?';
  const where = clause ? `${clause} AND ${scope}` : ` WHERE ${scope}`;
  return conn.query(
    `SELECT ${EVIDENCE_COLUMNS} FROM knowledge_decision_evidence${where} ORDER BY created_at, evidence_id`,
    [...params, domain.orgId, domain.regionId],
  ).map(rowToRecord);
}

/** 效果视图：与内存账 effectRows 同口径——撤回/非 ADOPTED/缺回执一律 NOT_PROVEN，不把 RETRIEVED/USED 当效果。
 *  DE04/CR01-03：只返回本次受信域（实例 org + 服务端独立 trustedRegion）的已绑定决策；旧未绑定行与
 *  异域行不出现（不泄露）；回执与撤回只在原域内匹配，权威核验按原域精确存档，不跨域猜历史。 */
export function effectView(
  conn: PgKnowledgeConn,
  filter: DecisionEvidenceFilter = {},
  authority?: NextRoundAuthorityLookup,
  trustedContext?: DecisionEvidenceTrustedContext,
): readonly DecisionEffectRow[] {
  // DE-03：效果读取同样只接受服务端独立传入的受信区域；同 org/region/知识修订/撤回状态/权威回执逐项复核。
  const trustedRegion = parseTrustedRegionContext(trustedContext);
  const domain = currentDomain(conn, trustedRegion);
  const retractedIds = new Set(
    conn.query(
      'SELECT DISTINCT retracts_evidence_id AS id FROM knowledge_decision_evidence WHERE retracts_evidence_id IS NOT NULL AND org_id = ? AND region_id = ?',
      [domain.orgId, domain.regionId],
    ).map((row) => asString(row.id)),
  );
  return fetchRecords(conn, filter, domain).map((record) => {
    const receiptRow = conn.query(
      'SELECT outcome, receipt_id, observed_at FROM knowledge_decision_receipt WHERE evidence_id = ? AND planned_round_id = ? AND criterion_id = ? AND org_id = ? AND region_id = ?',
      [record.evidenceId, record.nextRoundCheck.plannedRoundId, record.nextRoundCheck.criterionId, domain.orgId, domain.regionId],
    )[0];
    const receipt = receiptRow === undefined || receiptRow === null ? null : {
      evidenceId: record.evidenceId,
      plannedRoundId: record.nextRoundCheck.plannedRoundId,
      criterionId: record.nextRoundCheck.criterionId,
      outcome: asString(receiptRow.outcome) as NextRoundReceipt['outcome'],
      receiptId: asString(receiptRow.receipt_id),
      observedAt: asString(receiptRow.observed_at),
    } satisfies NextRoundReceipt;
    const isRetracted = retractedIds.has(record.evidenceId) || record.state === 'RETRACTED';
    // DE-02：效果读取同样核权威来源；未接/失效/撤回/旧无证回执一律 NOT_PROVEN（存量无来源效果不虚报）。
    const expected = receipt === null ? undefined : authorityExpectation(conn, record, receipt, domain);
    const proofValid = receipt !== null && expected !== undefined && hasValidNextRoundAuthority(authority, expected);
    const improved = !isRetracted && record.decision === 'ADOPTED' && receipt !== null && proofValid && receipt.outcome === 'IMPROVED';
    const notImproved = !isRetracted && record.decision === 'ADOPTED' && receipt !== null && proofValid && receipt.outcome === 'NOT_IMPROVED';
    const effect: DecisionEffectRow['effect'] = improved ? 'IMPROVED' : notImproved ? 'NOT_IMPROVED' : 'NOT_PROVEN';
    return {
      evidenceId: record.evidenceId,
      projectId: record.projectId,
      runId: record.runId,
      roleId: record.roleId,
      decision: record.decision,
      reasonCode: record.reasonCode,
      knowledgeRef: record.knowledgeRef,
      target: record.target,
      usageEventKinds: Object.freeze(record.usageEvents.map((event) => event.kind)),
      nextRoundCheck: record.nextRoundCheck,
      receipt,
      retracted: isRetracted,
      effect,
      effectNotProven: !improved && !notImproved,
      ...(record.correctionId !== undefined ? { correctionId: record.correctionId } : {}),
    };
  });
}

export function getEvidence(
  conn: PgKnowledgeConn,
  evidenceId: string,
  trustedContext?: DecisionEvidenceTrustedContext,
): DecisionEvidence | undefined {
  const trustedRegion = parseTrustedRegionContext(trustedContext);
  const domain = currentDomain(conn, trustedRegion);
  const row = conn.query(
    `SELECT ${EVIDENCE_COLUMNS} FROM knowledge_decision_evidence WHERE evidence_id = ? AND org_id = ? AND region_id = ?`,
    [evidenceId, domain.orgId, domain.regionId],
  )[0];
  return row === undefined || row === null ? undefined : rowToRecord(row);
}

export function queryEvidence(
  conn: PgKnowledgeConn,
  filter: DecisionEvidenceFilter = {},
  trustedContext?: DecisionEvidenceTrustedContext,
): readonly DecisionEvidence[] {
  const trustedRegion = parseTrustedRegionContext(trustedContext);
  return fetchRecords(conn, filter, currentDomain(conn, trustedRegion));
}

/** DE06/CR01-02：撤回查询按可信域限定——撤回行（retracts_evidence_id 指向 evidenceId）与目标原行都必须
 *  显式绑定同一受信域（org=连接实例组织，region=服务端独立受信上下文，缺省 '' 无区），且与本次受信域
 *  逐字一致；跨域行与 org_id/region_id 为 NULL 的未绑定历史永不命中（SQL 用 = 比较，NULL 恒不成立）。
 *  缺省只命中同组织 '' 无区行，不按唯一性推断非空区（与 getEvidence/queryEvidence 同口径，不放宽）。 */
export function isEvidenceRetracted(
  conn: PgKnowledgeConn,
  evidenceId: string,
  trustedContext?: DecisionEvidenceTrustedContext,
): boolean {
  const trustedRegion = parseTrustedRegionContext(trustedContext);
  const domain = currentDomain(conn, trustedRegion);
  const rows = conn.query(
    'SELECT 1 AS hit FROM knowledge_decision_evidence AS r JOIN knowledge_decision_evidence AS o'
    + ' ON o.evidence_id = r.retracts_evidence_id AND o.org_id = r.org_id AND o.region_id = r.region_id'
    + ' WHERE r.retracts_evidence_id = ? AND r.org_id = ? AND r.region_id = ? LIMIT 1',
    [evidenceId, domain.orgId, domain.regionId],
  );
  return rows.length > 0;
}

/** AP17P1：受信域次轮回执只读投影的宿主绑定域（服务端独立传入；project/region 必填非空 token，
 *  org 只取连接实例组织，绝不由调用方自报）。 */
export interface TrustedNextRoundReceiptsScope {
  readonly projectId: string;
  readonly trustedRegion: string;
}

const TRUSTED_SCOPE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

/** AP17P1：单条一致 SQL 限定同域同项目 ACTIVE ADOPTED 未撤回，并关联唯一回执与对应知识修订；
 *  行级条件用 = 比较，NULL 未绑定历史与错域/错项目行永不命中（与 isEvidenceRetracted/effectView 同口径）。 */
const TRUSTED_RECEIPT_PROJECTION_SQL = `
SELECT e.*,
  r.receipt_id AS receipt_receipt_id,
  r.outcome AS receipt_outcome,
  r.observed_at AS receipt_observed_at,
  r.planned_round_id AS receipt_planned_round_id,
  r.criterion_id AS receipt_criterion_id,
  (SELECT COUNT(*) FROM knowledge_decision_receipt AS r2
    WHERE r2.evidence_id = e.evidence_id
      AND r2.planned_round_id = e.next_round_planned_round_id
      AND r2.criterion_id = e.next_round_criterion_id
      AND r2.org_id = e.org_id AND r2.region_id = e.region_id) AS receipt_count,
  (SELECT COUNT(*) FROM knowledge_revisions AS k
    WHERE k.id = e.knowledge_entry_id AND k.revision = e.knowledge_revision
      AND COALESCE(k.org_id, '') = e.org_id AND COALESCE(k.region, '') = e.region_id
      AND lower(k.digest) = lower(e.knowledge_content_digest) AND k.scope = e.knowledge_scope
      AND (k.scope <> 'project' OR k.project_id = e.project_id)) AS knowledge_count,
  (SELECT COUNT(*) FROM knowledge_decision_evidence AS x
    WHERE x.retracts_evidence_id = e.evidence_id
      AND x.org_id = e.org_id AND x.region_id = e.region_id) AS retract_count
FROM knowledge_decision_evidence AS e
LEFT JOIN knowledge_decision_receipt AS r
  ON r.evidence_id = e.evidence_id
  AND r.planned_round_id = e.next_round_planned_round_id
  AND r.criterion_id = e.next_round_criterion_id
  AND r.org_id = e.org_id AND r.region_id = e.region_id
WHERE e.evidence_id = ?
  AND e.org_id = ? AND e.region_id = ?
  AND e.project_id = ?
  AND e.state = 'ACTIVE'
  AND e.decision = 'ADOPTED'
  AND e.retracts_evidence_id IS NULL
`.trim();

/** AP17P1：受信域次轮回执只读投影——无证据/多义/撤回/失效一律不返回证明；每次现查现验当前 authority，
 *  不缓存、不吞异常（非受控异常原样上抛）；有证明时至多返回一个严格六键回执，不改写 outcome 口径。 */
function readTrustedNextRoundReceipts(
  conn: PgKnowledgeConn,
  evidenceId: string,
  projectId: string,
  domain: DecisionDomain,
  authority: NextRoundAuthorityLookup | undefined,
): readonly NextRoundReceipt[] {
  const rows = conn.query(TRUSTED_RECEIPT_PROJECTION_SQL, [evidenceId, domain.orgId, domain.regionId, projectId]);
  if (rows.length !== 1) return Object.freeze([]);
  const row = rows[0];
  if (asNumber(row.receipt_count) !== 1 || asNumber(row.knowledge_count) !== 1 || asNumber(row.retract_count) !== 0)
    return Object.freeze([]);
  const record = rowToRecord(row);
  if (record.evidenceId !== evidenceId || record.projectId !== projectId
    || record.state !== 'ACTIVE' || record.decision !== 'ADOPTED'
    || !matchesDecisionDomain(row.org_id, row.region_id, domain)) return Object.freeze([]);
  if (typeof row.receipt_receipt_id !== 'string' || typeof row.receipt_outcome !== 'string'
    || typeof row.receipt_observed_at !== 'string'
    || typeof row.receipt_planned_round_id !== 'string' || typeof row.receipt_criterion_id !== 'string')
    return Object.freeze([]);
  const receipt = parseReceipt({
    evidenceId: record.evidenceId,
    plannedRoundId: row.receipt_planned_round_id,
    criterionId: row.receipt_criterion_id,
    outcome: row.receipt_outcome,
    receiptId: row.receipt_receipt_id,
    observedAt: row.receipt_observed_at,
  });
  if (receipt.evidenceId !== evidenceId
    || receipt.plannedRoundId !== record.nextRoundCheck.plannedRoundId
    || receipt.criterionId !== record.nextRoundCheck.criterionId) return Object.freeze([]);
  if (Date.parse(receipt.observedAt) < Date.parse(record.observedAt)) return Object.freeze([]);
  const expected: NextRoundAuthorityExpectation = {
    decision: record, receipt, orgId: domain.orgId, regionId: domain.regionId,
  };
  // 效果读取共用受控失败映射（UNWIRED/INVALID→无证明），其他异常原样上抛不吞错。
  if (!hasValidNextRoundAuthority(authority, expected)) return Object.freeze([]);
  return Object.freeze([receipt]);
}

/** AP17P1：宿主绑定只读投影工厂——显式受信 project/region 必填非空，构造时校验并捕获域标量（org 只取
 *  连接实例组织），返回 (evidenceId) => 至多一个严格六键回执；不新建写口/表、不缓存、不吞异常。 */
export function bindTrustedNextRoundReceiptReader(
  conn: PgKnowledgeConn,
  scope: TrustedNextRoundReceiptsScope,
  authority?: NextRoundAuthorityLookup,
): (evidenceId: string) => readonly NextRoundReceipt[] {
  if (!isPlain(scope) || !exactKeys(scope, ['projectId', 'trustedRegion'])) invalid();
  const projectId = scope.projectId;
  const trustedRegion = scope.trustedRegion;
  if (typeof projectId !== 'string' || !TRUSTED_SCOPE_TOKEN.test(projectId)) invalid();
  if (typeof trustedRegion !== 'string' || !TRUSTED_SCOPE_TOKEN.test(trustedRegion)) invalid();
  const domain = resolveDecisionDomain(conn.instanceOrgId, trustedRegion);
  return (evidenceId: string): readonly NextRoundReceipt[] => {
    if (typeof evidenceId !== 'string' || !TRUSTED_SCOPE_TOKEN.test(evidenceId)) invalid();
    return readTrustedNextRoundReceipts(conn, evidenceId, projectId, domain, authority);
  };
}

/** EL-09-A5：project 条目须归属受信非空 projectId 且逐字一致；shared/plugin 沿用既有范围规则（不扩权）。 */
export function knowledgeOwnedByTrustedProject(
  record: { readonly scope: string; readonly projectId?: string },
  trustedProjectId: string | undefined,
): boolean {
  if (record.scope !== 'project') return true;
  return typeof trustedProjectId === 'string' && trustedProjectId !== '' && record.projectId === trustedProjectId;
}

/** EL-09-A5：已知知识范围（与 DECISION_KNOWLEDGE_SCOPES 同表；不扩权、不新增状态）。 */
const TRUSTED_KNOWLEDGE_SCOPES = ['shared', 'plugin', 'project'] as const;

/** EL-09-A5：受信项目知识当前修订只读闭包作用域（project/trustedRegion 必填非空 token，org 只取连接实例组织）。 */
export interface TrustedProjectKnowledgeScope {
  readonly projectId: string;
  readonly trustedRegion: string;
}

type TrustedKnowledgeScope = 'shared' | 'plugin' | 'project';

export interface TrustedProjectKnowledgeRevision {
  readonly revision: number;
  readonly contentDigest: string;
  readonly scope: TrustedKnowledgeScope;
}

/** EL-09-A5：受信域当前修订只读投影——单条 SQL 按实例 org/受信 region 与非空 project 过滤当前最新修订：
 *  project 条目须 project_id 与受信 project 逐字一致，shared/plugin 保持既有范围规则；不缓存、不吞异常、
 *  不新增写口或表、不信任调用方自报域。 */
export function bindTrustedProjectKnowledgeReader(
  conn: PgKnowledgeConn,
  scope: TrustedProjectKnowledgeScope,
): (entryId: string) => TrustedProjectKnowledgeRevision | undefined {
  if (!isPlain(scope) || !exactKeys(scope, ['projectId', 'trustedRegion'])) invalid();
  const projectId = scope.projectId;
  const trustedRegion = scope.trustedRegion;
  if (typeof projectId !== 'string' || !TRUSTED_SCOPE_TOKEN.test(projectId)) invalid();
  if (typeof trustedRegion !== 'string' || !TRUSTED_SCOPE_TOKEN.test(trustedRegion)) invalid();
  const domain = resolveDecisionDomain(conn.instanceOrgId, trustedRegion);
  return (entryId: string): TrustedProjectKnowledgeRevision | undefined => {
    if (typeof entryId !== 'string' || !TRUSTED_SCOPE_TOKEN.test(entryId)) invalid();
    const row = conn.query(
      "SELECT revision, digest, scope, project_id, org_id, region FROM knowledge_revisions"
      + " WHERE id = ? AND COALESCE(org_id, '') = ? AND COALESCE(region, '') = ?"
      + " AND (scope <> 'project' OR project_id = ?) ORDER BY revision DESC LIMIT 1",
      [entryId, domain.orgId, domain.regionId, projectId],
    )[0];
    if (row === undefined || row === null) return undefined;
    const recordScope = String(row.scope);
    if (!(TRUSTED_KNOWLEDGE_SCOPES as readonly string[]).includes(recordScope)) return undefined;
    if (recordScope === 'project' && String(row.project_id ?? '') !== projectId) return undefined;
    if (String(row.org_id ?? '') !== domain.orgId || String(row.region ?? '') !== domain.regionId) return undefined;
    const revision = Number(row.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) return undefined;
    return Object.freeze({
      revision,
      contentDigest: String(row.digest),
      scope: recordScope as TrustedKnowledgeScope,
    });
  };
}

export interface InboxApplyResult {
  eventId: string;
  idempotencyKey: string;
  payloadDigest: string;
  /** true：本次重复投递只确认，未重复应用（outbox 重投只应用一次）。 */
  duplicate: boolean;
  applied: boolean;
  state: 'APPLIED' | 'REJECTED';
  errorCode?: string;
}

/** apply 中仅“受控确定性业务拒绝 + 抛点前无部分写入”的受控码可持久记 REJECTED（重投按原拒绝码返回、
 *  不重复应用）。判定必须同时满足：error 为 CorrectionDeterministicRejection 受控类型（非任意异常
 *  message/name 同名）且 code 在白名单内；存储/未知/未能证实落库（如 CORRECTION_FACT_NOT_PERSISTED）
 *  或在校验点之后才抛出的异常一律原样上抛由事务回滚，outbox 重投可重试（第 5 次实际失败由 PC 转 DEAD）。 */
const INBOX_PERSISTENT_REJECT_CODES: ReadonlySet<string> = new Set([
  CORRECTION_FACT_CONFLICT,
  CORRECTION_FACT_INVALID,
  IDEMPOTENCY_KEY_REUSED,
]);

/** 收件箱：同一事务收账+应用；同键异载荷拒且不改既有行；apply 仅受控确定性业务拒绝持久记 REJECTED
 *  并返回拒绝码，其余异常原样上抛回滚（可重试，不吞错）。 */
export function applyFeedbackInboxDelivery(
  conn: PgKnowledgeConn,
  delivery: unknown,
  apply: (payload: unknown) => void,
): InboxApplyResult {
  return conn.transaction(() => {
    const parsed = parseFeedbackInboxDelivery(delivery);
    const keyRow = conn.query('SELECT event_id FROM feedback_inbox WHERE idempotency_key = ? FOR UPDATE', [parsed.idempotencyKey])[0];
    if (keyRow !== undefined && keyRow !== null && asString(keyRow.event_id) !== parsed.eventId) {
      // 同幂等键已被另一 event 占用：拒绝且不落新行（唯一索引兜底），不覆盖既有投递。
      return { eventId: parsed.eventId, idempotencyKey: parsed.idempotencyKey, payloadDigest: parsed.payloadDigest,
        duplicate: false, applied: false, state: 'REJECTED' as const, errorCode: INBOX_PAYLOAD_CONFLICT };
    }
    const existing = conn.query('SELECT payload_digest, state, error_code FROM feedback_inbox WHERE event_id = ? FOR UPDATE', [parsed.eventId])[0];
    const decision = decideInboxDelivery(parsed,
      existing === undefined || existing === null ? undefined : {
        eventId: parsed.eventId,
        payloadDigest: asString(existing.payload_digest),
        state: asString(existing.state) as 'RECEIVED' | 'APPLIED' | 'REJECTED',
        ...(existing.error_code !== null && existing.error_code !== undefined ? { errorCode: asString(existing.error_code) } : {}),
      });
    if (decision.action === 'REJECT') {
      return { eventId: parsed.eventId, idempotencyKey: parsed.idempotencyKey, payloadDigest: parsed.payloadDigest,
        duplicate: decision.duplicate, applied: false, state: 'REJECTED' as const,
        ...(decision.errorCode ? { errorCode: decision.errorCode } : {}) };
    }
    if (decision.action === 'CONFIRM') {
      return { eventId: parsed.eventId, idempotencyKey: parsed.idempotencyKey, payloadDigest: parsed.payloadDigest,
        duplicate: true, applied: true, state: 'APPLIED' as const };
    }
    if (existing === undefined || existing === null) {
      conn.execute(
        'INSERT INTO feedback_inbox(event_id, idempotency_key, source_service, project_id, payload_digest, state) VALUES(?,?,?,?,?,?)',
        [parsed.eventId, parsed.idempotencyKey, parsed.sourceService, parsed.projectId ?? null, parsed.payloadDigest, 'RECEIVED'],
      );
    }
    try {
      apply(parsed.payload);
      conn.execute("UPDATE feedback_inbox SET state = 'APPLIED', applied_at = now(), error_code = NULL WHERE event_id = ?", [parsed.eventId]);
      return { eventId: parsed.eventId, idempotencyKey: parsed.idempotencyKey, payloadDigest: parsed.payloadDigest,
        duplicate: decision.duplicate, applied: true, state: 'APPLIED' as const };
    } catch (error) {
      if (!isCorrectionDeterministicRejection(error) || !INBOX_PERSISTENT_REJECT_CODES.has(error.code)) throw error;
      const errorCode = error.code.slice(0, 120);
      conn.execute("UPDATE feedback_inbox SET state = 'REJECTED', error_code = ? WHERE event_id = ?", [errorCode, parsed.eventId]);
      return { eventId: parsed.eventId, idempotencyKey: parsed.idempotencyKey, payloadDigest: parsed.payloadDigest,
        duplicate: decision.duplicate, applied: false, state: 'REJECTED' as const, errorCode };
    }
  });
}

/** 追加账拒绝更新/删除（与内存账 update/remove 同语义，调用即抛）。 */
export function updateEvidence(): never {
  throw new Error(OVERWRITE_NOT_ALLOWED);
}

export function removeEvidence(): never {
  throw new Error(OVERWRITE_NOT_ALLOWED);
}
