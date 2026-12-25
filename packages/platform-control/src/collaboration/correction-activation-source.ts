/** EL13S3C3A 控制面逐个案持久原件读者（只读，§9 独立小函数）。
 *  - 只读：不写任何表、不开事务；要求调用方已开启事务（复用 requireActiveTransaction）。
 *    Run/工件经注入的结构化读端（CorrectionActivationSourceReads）在同一受信连接上取真实
 *    Run 与域；本模块只按 run_corrections 与 knowledge_capture_outbox 的持久原件重算，
 *    不合成、不用 soleDigest 单制品回退（kc:283 的回退只属于入队时点，读者不认）。
 *  - 精确逐个案：outbox 按 (kind='revision.manual_edited', event_id='revision:<runId>:correction:<correctionId>')
 *    查询，与 kc:283-284 入队键同构；多次纠错逐条各查各键，禁前缀猜测。
 *  - 真实解析校验：payload 过 parseKnowledgeCaseEvent 封闭契约（note=reasonCode、项目、插件、
 *    纠错 ID、run、inputDigest 逐项与真实 Run 绑定全等，与投递泵 kc:359-379 同口径）；
 *    目标制品按 correctionEvidence 双键重验 —— artifactRef 为冻结指纹（绑定 run/域/插件/项目/
 *    工件名与时间/摘要/临床维度，ce:22-29），同 sha 异物指纹必不符，错物不冒挂。
 *  - 岗位一致性由投递泵 kc:375-377 在投递事务内把关；本读者按持久原件重算绑定与双键，
 *    不重推岗位派生（依赖面最小化）。
 *  - 同连接先核租户上下文（current_setting app.org_id，与 tenant-transaction.ts:19-29 同 SQL）：
 *    缺失 → UNAVAILABLE 'tenant.context'；异租户 → INVALID 'scope' 且零业务读；scope 只作被核对方，
 *    org/region/project 仍逐项对权威 Run 绑定（不把 scope 自报当可信）。
 *  - 两份 created_at 须严格规范 ISO（应用时钟：kc:276 先写纠错、kc:303 后入队）：缺损 → UNAVAILABLE，
 *    纠错晚于入队（倒序）→ INVALID 'correction.row'，同刻合法、不伪绿。
 *  - 缺失 → NOT_FOUND；确定性不符 → INVALID；多行歧义/坏行/损坏 → UNAVAILABLE；任何路径
 *    都不伪 VALID、不静默忽略；未知异常原样上抛。返回只有 id/摘要/码与时间戳，绝不返回
 *    备注正文、路径或工具输出；知识三元组不在本结构（PK 从提案取）。
 *  - 旧入站不改：v1 无语义段/无 clinical 的存量事件在本读者下如实 INVALID，不入站路径零改动。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import {
  checkedScope,
  isCanonicalIso,
  rowInvalid,
  type ExplicitDecisionScope,
} from '../delivery/explicit-decision-codec.js';
import { requireActiveTransaction } from '../delivery/explicit-decision-receipt-link.js';
import { parseKnowledgeCaseEvent, type KnowledgeCaseEvent } from '../knowledge-case-payload.js';
import { correctionEvidence } from '../learning/correction-evidence.js';
import type { ArtifactRecord, RunRecord } from '../store.js';

const SHA64 = /^[a-f0-9]{64}$/;
const CORRECTION_KIND = 'revision.manual_edited';

export interface CorrectionActivationSourceInput {
  runId: string;
  correctionId: string;
}

/** 结构化最小读端：调用方用既有 store 读口（runGet/artifacts 同语义）在同一受信事务上实现。 */
export interface CorrectionActivationSourceReads {
  runOf(runId: string): RunRecord | undefined;
  artifactsOf(runId: string): readonly ArtifactRecord[];
  /** 与 kc runProjectId 同语义：bound.projectId 缺席时从 Work 派生；缺席即 INVALID project，不猜。 */
  projectOf?(run: RunRecord): string | undefined;
}

/** 重算所得持久原件证据：全部字段取自持久行与真实 Run 绑定，无调用方自报口径。 */
export interface CorrectionActivationSourceEvidence {
  eventId: string;
  kind: typeof CORRECTION_KIND;
  runId: string;
  correctionId: string;
  pluginId: string;
  projectId: string;
  orgId: string;
  region: string;
  inputDigest: string;
  artifactRef: string;
  artifactDigest: string;
  roleId: string;
  scenario?: string;
  roleVersion?: string;
  reasonCode: string;
  recordedAt: string;
  messageId: string;
}

/** 无/缺失/失效/不可用四态：与 PK activation-evidence 同风格；固定原因码，不带跨域值。 */
export type CorrectionActivationSourceVerdict =
  | { readonly kind: 'VALID'; readonly source: CorrectionActivationSourceEvidence }
  | { readonly kind: 'NOT_FOUND'; readonly reason: string }
  | { readonly kind: 'INVALID'; readonly reason: string }
  | { readonly kind: 'UNAVAILABLE'; readonly reason: string };

/** 逐个案事件键：与 kc:283-284 入队键同构。 */
export const correctionActivationEventId = (runId: string, correctionId: string): string =>
  `revision:${runId}:correction:${correctionId}`;

const nonEmptyBounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max;

/** 封闭解析逐个案请求：未知键/空文本/越界/带空白或路径分隔 → 调用方契约错原样上抛
 *  （错误码与 PK activation-evidence requireContract 同码，域校验交给 checkedScope）。 */
export function parseSourceRequest(input: unknown): CorrectionActivationSourceInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
  const record = input as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== 'runId' && key !== 'correctionId')) {
    throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
  }
  if (!nonEmptyBounded(record.runId, 160)) throw new Error('LEARNING_RUN_ID_INVALID');
  if (!nonEmptyBounded(record.correctionId, 200) || /[\s\\/]/.test(record.correctionId)) {
    throw new Error('LEARNING_CORRECTION_ID_INVALID');
  }
  return { runId: record.runId, correctionId: record.correctionId };
}

const textCell = (row: Record<string, unknown>, key: string): string | undefined => {
  const value = row[key];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
};

/** 纠错登记行最小解码（kc:277-279 同列）：坏列/坏形 → undefined（调用方转 UNAVAILABLE）。
 *  note 只做有界校验（kc:267 同界），绝不外传。 */
const decodeCorrectionRow = (
  row: Record<string, unknown>,
): { correctionId: string; runId: string; createdAt: string } | undefined => {
  const correctionId = textCell(row, 'correction_id');
  const runId = textCell(row, 'run_id');
  const note = textCell(row, 'note');
  const createdAt = textCell(row, 'created_at');
  if (!correctionId || !runId || !note || note.length > 2000) return undefined;
  if (!createdAt || !isCanonicalIso(createdAt)) return undefined;
  return { correctionId, runId, createdAt };
};

/** 纯读重算内核：持久行与真实 Run/工件由调用方按受信连接取回后传入；不触库、不写存储。
 *  入参 requested 须先过 parseSourceRequest（调用方契约在 lookup 处把关）。
 *  payload 一律真实 parseKnowledgeCaseEvent（与 kc:302 入队断言同一封闭契约），本模块
 *  与测试都不设解析注入点；合法 profile 组合以部署侧真实清单（dm-dvp 等）为准，不合成。 */
export function evaluateCorrectionActivationSource(deps: {
  scope: ExplicitDecisionScope;
  requested: CorrectionActivationSourceInput;
  reads: CorrectionActivationSourceReads;
  correctionRows: readonly Record<string, unknown>[];
  outboxRows: readonly Record<string, unknown>[];
}): CorrectionActivationSourceVerdict {
  const { scope, requested, reads } = deps;
  const run = reads.runOf(requested.runId);
  if (run === undefined) return { kind: 'NOT_FOUND', reason: 'run.missing' };
  if (run.runId !== requested.runId) return { kind: 'INVALID', reason: 'run' };
  // 纠错登记行：精确 (run_id, correction_id)；0 行缺失，>1 行不可判定，坏行不判定。
  if (deps.correctionRows.length > 1) return { kind: 'UNAVAILABLE', reason: 'correction.ambiguous' };
  if (deps.correctionRows.length === 0) return { kind: 'NOT_FOUND', reason: 'correction.missing' };
  const correctionRow = decodeCorrectionRow(deps.correctionRows[0]!);
  if (correctionRow === undefined ||
      correctionRow.correctionId !== requested.correctionId || correctionRow.runId !== requested.runId) {
    return { kind: 'UNAVAILABLE', reason: 'correction.row' };
  }
  // 真实 Run 绑定与域：域不全或与受信 scope 不符 → 固定码，不泄露跨域值。
  const bound = run.knowledge;
  if (!bound?.orgId?.trim() || !bound.region?.trim() || !bound.pluginId?.trim()) {
    return { kind: 'INVALID', reason: 'binding' };
  }
  if (scope.orgId !== bound.orgId || scope.regionId !== bound.region) return { kind: 'INVALID', reason: 'scope' };
  const projectId = bound.projectId ?? reads.projectOf?.(run);
  if (!projectId?.trim()) return { kind: 'INVALID', reason: 'project' };
  // 租户域（org/region:145）与项目均与真实 Run 绑定交叉核对；受信 scope 带错项目即拒，不透传。
  if (scope.projectId !== projectId) return { kind: 'INVALID', reason: 'scope' };
  if (!run.inputDigest?.trim()) return { kind: 'INVALID', reason: 'inputDigest' };
  // outbox 持久原件：精确 (kind, event_id)；0 行缺失，>1 行不可判定。
  if (deps.outboxRows.length > 1) return { kind: 'UNAVAILABLE', reason: 'outbox.ambiguous' };
  if (deps.outboxRows.length === 0) return { kind: 'NOT_FOUND', reason: 'outbox.missing' };
  const row = deps.outboxRows[0]!;
  const messageId = textCell(row, 'message_id');
  const rowEventId = textCell(row, 'event_id');
  const rowKind = textCell(row, 'kind');
  const expectedEventId = correctionActivationEventId(requested.runId, requested.correctionId);
  if (!messageId || rowKind !== CORRECTION_KIND || rowEventId !== expectedEventId) {
    return { kind: 'UNAVAILABLE', reason: 'outbox.row' };
  }
  // 时间序（应用时钟 kc:276 写纠错先于 kc:303 入队）：两份 created_at 均须严格规范 ISO；
  // 缺失/坏值 → UNAVAILABLE；纠错晚于入队（倒序）→ INVALID（沿用既有原因 'correction.row'）；同刻合法。
  const outboxCreatedAt = textCell(row, 'created_at');
  if (!outboxCreatedAt || !isCanonicalIso(outboxCreatedAt)) {
    return { kind: 'UNAVAILABLE', reason: 'outbox.row' };
  }
  if (Date.parse(correctionRow.createdAt) > Date.parse(outboxCreatedAt)) {
    return { kind: 'INVALID', reason: 'correction.row' };
  }
  const payloadRaw = row.payload;
  if (typeof payloadRaw !== 'string') return { kind: 'UNAVAILABLE', reason: 'outbox.payload' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadRaw);
  } catch {
    return { kind: 'UNAVAILABLE', reason: 'outbox.payload' };
  }
  const payload: KnowledgeCaseEvent | undefined = parseKnowledgeCaseEvent(parsed);
  if (payload === undefined) return { kind: 'INVALID', reason: 'payload' };
  // 逐项与真实 Run/请求键全等（禁猜 run；与投递泵 kc:359-370 同口径）。
  if (payload.kind !== CORRECTION_KIND) return { kind: 'INVALID', reason: 'kind' };
  if (payload.eventId !== expectedEventId) return { kind: 'INVALID', reason: 'event' };
  if (payload.runId !== requested.runId) return { kind: 'INVALID', reason: 'run' };
  if (payload.pluginId !== bound.pluginId) return { kind: 'INVALID', reason: 'plugin' };
  if (payload.projectId !== projectId) return { kind: 'INVALID', reason: 'project' };
  if (payload.inputDigest !== run.inputDigest) return { kind: 'INVALID', reason: 'inputDigest' };
  // 临床语义段与纠错 ID：v1 旧形状/无 clinical 在此如实 INVALID（旧入站行为不变，只是不给证据）。
  const semantics = payload.semantics;
  const clinical = semantics?.clinical;
  const evidence = semantics?.evidence;
  if (!semantics || !clinical || !evidence) return { kind: 'INVALID', reason: 'clinical' };
  if (evidence.correctionId !== requested.correctionId) return { kind: 'INVALID', reason: 'correction' };
  if (evidence.runId !== requested.runId) return { kind: 'INVALID', reason: 'evidence.run' };
  // 目标制品双键：artifactRef/artifactDigest 均 64hex，并在真实工件集上按冻结指纹重验
  // （同 sha 异物指纹必不符；无工件可验时 INVALID，绝不以单制品 digest 回退冒挂）。
  if (typeof evidence.artifactRef !== 'string' || !SHA64.test(evidence.artifactRef) ||
      typeof evidence.artifactDigest !== 'string' || !SHA64.test(evidence.artifactDigest)) {
    return { kind: 'INVALID', reason: 'artifact' };
  }
  let selected: { artifactDigest: string; artifactRef: string };
  try {
    selected = correctionEvidence(run, reads.artifactsOf(run.runId), clinical, {
      artifactRef: evidence.artifactRef,
      artifactDigest: evidence.artifactDigest,
    });
  } catch (error) {
    if (error instanceof PlatformError &&
        (error.code === 'CORRECTION_ARTIFACT_UNRESOLVED' || error.code === 'CORRECTION_ARTIFACT_INVALID')) {
      return { kind: 'INVALID', reason: 'artifact' };
    }
    throw error;
  }
  return {
    kind: 'VALID',
    source: {
      eventId: payload.eventId,
      kind: CORRECTION_KIND,
      runId: requested.runId,
      correctionId: requested.correctionId,
      pluginId: payload.pluginId,
      projectId,
      orgId: bound.orgId,
      region: bound.region,
      inputDigest: run.inputDigest,
      artifactRef: selected.artifactRef,
      artifactDigest: selected.artifactDigest,
      roleId: clinical.roleId,
      ...(clinical.scenario !== undefined ? { scenario: clinical.scenario } : {}),
      ...(clinical.roleVersion !== undefined ? { roleVersion: clinical.roleVersion } : {}),
      reasonCode: clinical.reasonCode,
      recordedAt: correctionRow.createdAt,
      messageId,
    },
  };
}

/** 与 kc:277-279 / store:894-909 同列同条件（供同连接桩/PG 同计划执行）。 */
const SELECT_CORRECTION_SQL = 'SELECT correction_id, run_id, note, created_at FROM run_corrections WHERE run_id=? AND correction_id=?';
const SELECT_OUTBOX_SQL = 'SELECT message_id, kind, event_id, state, payload, created_at, updated_at FROM knowledge_capture_outbox WHERE kind=? AND event_id=?';
/** 同连接租户上下文：与 tenant-transaction.ts:19-29 同一 SQL/别名（current_setting ... AS org_id）。 */
const SESSION_TENANT_SQL = "SELECT current_setting('app.org_id', true) AS org_id";

/** 读同一受信连接上的 app.org_id；缺行/null/空串/非字符串均视为缺上下文（返回 undefined），不猜。 */
const readSessionTenant = (db: PgConnection): string | undefined => {
  const row = db.prepare(SESSION_TENANT_SQL).get();
  if (row === undefined || row === null || typeof row !== 'object' || Array.isArray(row)) return undefined;
  const value = (row as Record<string, unknown>).org_id;
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
};

const rowsOf = (db: PgConnection, sql: string, params: readonly string[]): Record<string, unknown>[] => {
  const rows: unknown = db.prepare(sql).all(...params);
  if (!Array.isArray(rows)) throw rowInvalid('查询结果不是数组');
  return rows.map((entry) => {
    if (entry === undefined || entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw rowInvalid('查询行不是对象');
    }
    return entry as Record<string, unknown>;
  });
};

/** 学习侧逐个案权威读口：要求调用方活动事务；受信 scope + runId+correctionId，
 *  在同一连接读两表持久原件并重算。坏行/受控存储异常转 UNAVAILABLE，其余异常原样上抛
 *  ——任何异常路径都不返回 VALID、不降级、不吞错。 */
export function lookupCorrectionActivationSource(
  db: PgConnection,
  scopeInput: unknown,
  input: unknown,
  reads: CorrectionActivationSourceReads,
): CorrectionActivationSourceVerdict {
  requireActiveTransaction(db, 'correctionActivationSource');
  // 受信上下文与输入解析在异常边界之外：调用方契约错（域/键/形状）原样上抛，不转 verdict。
  const scope = checkedScope(scopeInput);
  const requested = parseSourceRequest(input);
  // 同连接先核租户上下文：缺失 → UNAVAILABLE；异租户 → INVALID 'scope'，且不读任何业务原件。
  // scope 是调用方自报，只作被核对方；权威来源是事务连接上的 app.org_id 与真实 Run 绑定。
  const sessionTenant = readSessionTenant(db);
  if (sessionTenant === undefined) return { kind: 'UNAVAILABLE', reason: 'tenant.context' };
  if (sessionTenant !== scope.tenantId) return { kind: 'INVALID', reason: 'scope' };
  try {
    const correctionRows = rowsOf(db, SELECT_CORRECTION_SQL, [requested.runId, requested.correctionId]);
    const outboxRows = rowsOf(db, SELECT_OUTBOX_SQL, [
      CORRECTION_KIND,
      correctionActivationEventId(requested.runId, requested.correctionId),
    ]);
    return evaluateCorrectionActivationSource({ scope, requested, reads, correctionRows, outboxRows });
  } catch (error) {
    if (error instanceof PlatformError && error.code === 'EXPLICIT_DECISION_ROW_INVALID') {
      return { kind: 'UNAVAILABLE', reason: `read:${error.code}` };
    }
    throw error;
  }
}
