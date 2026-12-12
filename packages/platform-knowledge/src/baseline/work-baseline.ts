/** KNW-03：Work 基线的权威登记与投影校验。
 *
 *  职责边界：
 *  - 控制面/知识服务把「来源 Run、高置信 EDC 声明、各角色上下文登记」写成基线行（本模块写 work_baselines
 *    与 work_baseline_bindings）；摘要由行内容按规范化 JSON 现算，不接受调用方自报摘要；
 *  - 作业目录只携带由基线派生、带 projection_digest 的不可变投影；消费前用 verifyProjectionIntegrity
 *    与库内基线逐字段比对，不符返回 PROJECTION_MISMATCH，绝不回落角色自报；
 *  - 权威 EDC 只来自库内基线（resolveEdcAuthority）：角色自报的 EDC、改过的投影文件与默认指针都不改变它；
 *    库内无高置信声明或请求的 EDC 未被基线承认时，只走获准通配（wildcard=true）。
 *  本模块不判定档位、不读系统时钟；created_at 由调用方给出。 */
import { DatabaseSync } from 'node:sqlite';
import { canonical, digest, identifier } from '../schema.js';
import { applyWorkBaselineSchema } from './work-baseline-schema.js';

/** 基线操作的失败码：不合法输入、基线缺失、投影不符。 */
export class WorkBaselineError extends Error {
  readonly code: string;
  constructor(code: string, detail?: string) {
    super(detail === undefined ? code : `${code}:${detail}`);
    this.name = 'WorkBaselineError';
    this.code = code;
  }
}

/** 一个角色上下文的登记输入：context 是角色上下文原文，摘要由本模块计算。 */
export interface WorkBaselineBindingInput {
  roleId: string;
  /** 绑定引用（不可变绑定/快照的标识，只记引用不记正文）。 */
  bindingRef: string;
  context: Record<string, unknown>;
}

/** PLT-01：基线随行的应用发布引用（只记引用与摘要，不记发布正文）。 */
export interface WorkBaselineRelease {
  releaseId: string;
  version: number;
  manifestDigest: string;
}

/** 登记一条基线的输入。edcDeclaration 缺省表示「无高置信 EDC 声明」。
 *  release / runPackageDigest / knowledgeSnapshotDigest / profileRevision / routing 为 PLT-01 增补段，
 *  缺省表示未登记，不编造默认值。 */
export interface WorkBaselineInput {
  workId: string;
  sourceRunId: string;
  edcDeclaration?: string;
  bindings: readonly WorkBaselineBindingInput[];
  createdAt: string;
  release?: WorkBaselineRelease;
  runPackageDigest?: string;
  knowledgeSnapshotDigest?: string;
  profileRevision?: number;
  routing?: Record<string, unknown>;
}

/** 一个角色上下文登记的读回形态。 */
export interface WorkBaselineBinding {
  workId: string;
  baselineVersion: number;
  roleId: string;
  bindingRef: string;
  contextDigest: string;
  createdAt: string;
}

/** 一条基线的读回形态。 */
export interface WorkBaseline {
  workId: string;
  baselineVersion: number;
  sourceRunId: string;
  edcDeclaration: string | null;
  projectionDigest: string;
  createdAt: string;
  release?: WorkBaselineRelease | null;
  runPackageDigest?: string | null;
  knowledgeSnapshotDigest?: string | null;
  profileRevision?: number | null;
  routing?: Record<string, unknown> | null;
}

/** 作业目录携带的不可变投影：与库内基线逐字段同构，不含任何角色自报 EDC。 */
export interface WorkBaselineProjection {
  workId: string;
  baselineVersion: number;
  sourceRunId: string;
  edcDeclaration: string | null;
  bindings: ReadonlyArray<{ roleId: string; bindingRef: string; contextDigest: string }>;
  release?: WorkBaselineRelease | null;
  runPackageDigest?: string | null;
  knowledgeSnapshotDigest?: string | null;
  profileRevision?: number | null;
  routing?: Record<string, unknown> | null;
}

/** 投影校验结果：一致为 { ok: true }，否则给出失败码与原因。 */
export type ProjectionIntegrityResult =
  | { ok: true }
  | { ok: false; code: 'PROJECTION_MISMATCH'; detail: string };

/** 权威 EDC 结论：edc 只来自库内基线；wildcard 表示只能走获准通配。 */
export interface EdcAuthority {
  workId: string;
  baselineVersion: number;
  /** 库内基线声明的高置信 EDC；无声明为 null。 */
  edc: string | null;
  /** 调用方（角色）自报的 EDC，仅留痕，不参与权威判定。 */
  requestedEdc: string | null;
  /** true 表示请求的 EDC 未被基线承认（或无声明），只能走获准通配。 */
  wildcard: boolean;
  source: 'BASELINE';
}

/** 投影的摘要原文：字段固定、bindings 按 roleId 排序，保证同一投影同一摘要。 */
const projectionText = (projection: WorkBaselineProjection): string => canonical({
  workId: projection.workId,
  baselineVersion: projection.baselineVersion,
  sourceRunId: projection.sourceRunId,
  edcDeclaration: projection.edcDeclaration,
  bindings: [...projection.bindings]
    .map((binding) => ({ roleId: binding.roleId, bindingRef: binding.bindingRef, contextDigest: binding.contextDigest }))
    .sort((a, b) => a.roleId.localeCompare(b.roleId)),
  // PLT-01 增补段：缺省不写键，保证旧投影（无这些键）与新投影的摘要口径一致。
  ...(projection.release != null ? { release: projection.release } : {}),
  ...(projection.runPackageDigest != null ? { runPackageDigest: projection.runPackageDigest } : {}),
  ...(projection.knowledgeSnapshotDigest != null ? { knowledgeSnapshotDigest: projection.knowledgeSnapshotDigest } : {}),
  ...(projection.profileRevision != null ? { profileRevision: projection.profileRevision } : {}),
  ...(projection.routing != null ? { routing: projection.routing } : {}),
});

/** 从库内行与绑定行重建投影（与写入时的摘要口径一致）。 */
const projectionOf = (baseline: WorkBaseline, bindings: readonly WorkBaselineBinding[]): WorkBaselineProjection => ({
  workId: baseline.workId,
  baselineVersion: baseline.baselineVersion,
  sourceRunId: baseline.sourceRunId,
  edcDeclaration: baseline.edcDeclaration,
  bindings: [...bindings]
    .sort((a, b) => a.roleId.localeCompare(b.roleId))
    .map((binding) => ({ roleId: binding.roleId, bindingRef: binding.bindingRef, contextDigest: binding.contextDigest })),
  ...(baseline.release != null ? { release: baseline.release } : {}),
  ...(baseline.runPackageDigest != null ? { runPackageDigest: baseline.runPackageDigest } : {}),
  ...(baseline.knowledgeSnapshotDigest != null ? { knowledgeSnapshotDigest: baseline.knowledgeSnapshotDigest } : {}),
  ...(baseline.profileRevision != null ? { profileRevision: baseline.profileRevision } : {}),
  ...(baseline.routing != null ? { routing: baseline.routing } : {}),
});

const DIGEST_PATTERN = /^[a-f0-9]{64}$/;

/** 解析 baseline_extra：JSON 形状不对、字段类型不对都抛 WORK_BASELINE_INVALID，不静默丢弃。 */
function decodeExtra(raw: unknown): Pick<WorkBaseline, 'release' | 'runPackageDigest' | 'knowledgeSnapshotDigest' | 'profileRevision' | 'routing'> {
  if (raw === null || raw === undefined || raw === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw new WorkBaselineError('WORK_BASELINE_INVALID', 'baseline_extra: not JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WorkBaselineError('WORK_BASELINE_INVALID', 'baseline_extra: not an object');
  }
  const extra = parsed as Record<string, unknown>;
  const result: ReturnType<typeof decodeExtra> = {};
  if (extra.release !== undefined && extra.release !== null) {
    const release = extra.release as Record<string, unknown>;
    if (typeof release.releaseId !== 'string' || typeof release.version !== 'number'
      || typeof release.manifestDigest !== 'string' || !DIGEST_PATTERN.test(release.manifestDigest)) {
      throw new WorkBaselineError('WORK_BASELINE_INVALID', 'baseline_extra.release');
    }
    result.release = { releaseId: release.releaseId, version: release.version, manifestDigest: release.manifestDigest };
  } else if (extra.release === null) result.release = null;
  if (extra.runPackageDigest !== undefined) {
    if (extra.runPackageDigest !== null && (typeof extra.runPackageDigest !== 'string' || !DIGEST_PATTERN.test(extra.runPackageDigest))) {
      throw new WorkBaselineError('WORK_BASELINE_INVALID', 'baseline_extra.runPackageDigest');
    }
    result.runPackageDigest = extra.runPackageDigest as string | null;
  }
  if (extra.knowledgeSnapshotDigest !== undefined) {
    if (extra.knowledgeSnapshotDigest !== null
      && (typeof extra.knowledgeSnapshotDigest !== 'string' || !DIGEST_PATTERN.test(extra.knowledgeSnapshotDigest))) {
      throw new WorkBaselineError('WORK_BASELINE_INVALID', 'baseline_extra.knowledgeSnapshotDigest');
    }
    result.knowledgeSnapshotDigest = extra.knowledgeSnapshotDigest as string | null;
  }
  if (extra.profileRevision !== undefined) {
    if (extra.profileRevision !== null && (!Number.isSafeInteger(extra.profileRevision) || Number(extra.profileRevision) < 1)) {
      throw new WorkBaselineError('WORK_BASELINE_INVALID', 'baseline_extra.profileRevision');
    }
    result.profileRevision = extra.profileRevision as number | null;
  }
  if (extra.routing !== undefined) {
    if (extra.routing !== null && (typeof extra.routing !== 'object' || Array.isArray(extra.routing))) {
      throw new WorkBaselineError('WORK_BASELINE_INVALID', 'baseline_extra.routing');
    }
    result.routing = extra.routing as Record<string, unknown> | null;
  }
  return result;
}

const decodeBaseline = (row: Record<string, unknown>): WorkBaseline => ({
  workId: String(row.work_id),
  baselineVersion: Number(row.baseline_version),
  sourceRunId: String(row.source_run_id),
  edcDeclaration: row.edc_declaration === null || row.edc_declaration === undefined ? null : String(row.edc_declaration),
  projectionDigest: String(row.projection_digest),
  createdAt: String(row.created_at),
  ...decodeExtra(row.baseline_extra),
});

const decodeBinding = (row: Record<string, unknown>): WorkBaselineBinding => ({
  workId: String(row.work_id),
  baselineVersion: Number(row.baseline_version),
  roleId: String(row.role_id),
  bindingRef: String(row.binding_ref),
  contextDigest: String(row.context_digest),
  createdAt: String(row.created_at),
});

/** 写入前的封闭校验：标识形状、时间可解析、角色不重复；不合法抛 WORK_BASELINE_INVALID（零写入）。 */
function assertInput(record: WorkBaselineInput): void {
  const fail = (detail: string): never => {
    throw new WorkBaselineError('WORK_BASELINE_INVALID', detail);
  };
  try {
    identifier(record.workId);
    identifier(record.sourceRunId);
    if (record.edcDeclaration !== undefined) identifier(record.edcDeclaration);
    if (record.release !== undefined) {
      identifier(record.release.releaseId);
      if (!Number.isSafeInteger(record.release.version) || record.release.version < 1) fail('release.version');
      if (!DIGEST_PATTERN.test(record.release.manifestDigest)) fail('release.manifestDigest');
    }
    for (const [field, value] of [
      ['runPackageDigest', record.runPackageDigest],
      ['knowledgeSnapshotDigest', record.knowledgeSnapshotDigest],
    ] as const) {
      if (value !== undefined && !DIGEST_PATTERN.test(value)) fail(field);
    }
    if (record.profileRevision !== undefined && (!Number.isSafeInteger(record.profileRevision) || record.profileRevision < 1)) {
      fail('profileRevision');
    }
    if (record.routing !== undefined && (record.routing === null || typeof record.routing !== 'object' || Array.isArray(record.routing))) {
      fail('routing');
    }
    if (typeof record.createdAt !== 'string' || Number.isNaN(Date.parse(record.createdAt))) fail(`createdAt: ${String(record.createdAt)}`);
    const seen = new Set<string>();
    for (const binding of record.bindings) {
      identifier(binding.roleId);
      identifier(binding.bindingRef);
      if (seen.has(binding.roleId)) fail(`duplicate roleId: ${binding.roleId}`);
      seen.add(binding.roleId);
    }
  } catch (error) {
    if (error instanceof WorkBaselineError) throw error;
    throw new WorkBaselineError('WORK_BASELINE_INVALID', (error as Error).message);
  }
}

/** 登记一条 Work 基线：版本在同 Work 内自增（从 1 起），摘要按投影现算，绑定行随基线一起写入。
 *  同一 Work 的旧版本保留。不自带事务。副作用：插入 1 条基线行与 N 条绑定行。 */
export function recordWorkBaseline(db: DatabaseSync, record: WorkBaselineInput): WorkBaseline {
  assertInput(record);
  applyWorkBaselineSchema(db);
  const current = db.prepare('SELECT MAX(baseline_version) AS version FROM work_baselines WHERE work_id=?')
    .get(record.workId) as { version?: number | null } | undefined;
  const baselineVersion = Number(current?.version ?? 0) + 1;
  const edcDeclaration = record.edcDeclaration ?? null;
  const bindings: WorkBaselineBinding[] = record.bindings
    .map((binding) => ({
      workId: record.workId,
      baselineVersion,
      roleId: binding.roleId,
      bindingRef: binding.bindingRef,
      contextDigest: digest(binding.context),
      createdAt: record.createdAt,
    }))
    .sort((a, b) => a.roleId.localeCompare(b.roleId));
  const extra = {
    ...(record.release !== undefined ? { release: record.release } : {}),
    ...(record.runPackageDigest !== undefined ? { runPackageDigest: record.runPackageDigest } : {}),
    ...(record.knowledgeSnapshotDigest !== undefined ? { knowledgeSnapshotDigest: record.knowledgeSnapshotDigest } : {}),
    ...(record.profileRevision !== undefined ? { profileRevision: record.profileRevision } : {}),
    ...(record.routing !== undefined ? { routing: record.routing } : {}),
  };
  const extraJson = Object.keys(extra).length === 0 ? null : canonical(extra);
  const projection: WorkBaselineProjection = {
    workId: record.workId,
    baselineVersion,
    sourceRunId: record.sourceRunId,
    edcDeclaration,
    bindings: bindings.map((binding) => ({
      roleId: binding.roleId, bindingRef: binding.bindingRef, contextDigest: binding.contextDigest,
    })),
    ...extra,
  };
  const projectionDigest = digest(projectionText(projection));
  db.prepare(
    `INSERT INTO work_baselines(work_id,baseline_version,source_run_id,edc_declaration,projection_digest,created_at,baseline_extra)
     VALUES(?,?,?,?,?,?,?)`,
  ).run(record.workId, baselineVersion, record.sourceRunId, edcDeclaration, projectionDigest, record.createdAt, extraJson);
  const insertBinding = db.prepare(
    `INSERT INTO work_baseline_bindings(work_id,baseline_version,role_id,binding_ref,context_digest,created_at)
     VALUES(?,?,?,?,?,?)`,
  );
  for (const binding of bindings) {
    insertBinding.run(binding.workId, binding.baselineVersion, binding.roleId, binding.bindingRef,
      binding.contextDigest, binding.createdAt);
  }
  return {
    workId: record.workId,
    baselineVersion,
    sourceRunId: record.sourceRunId,
    edcDeclaration,
    projectionDigest,
    createdAt: record.createdAt,
    ...extra,
  };
}

/** 读一条基线；version 缺省取该 Work 的最新版本。不存在返回 undefined。只读。 */
export function getWorkBaseline(
  db: DatabaseSync,
  workId: string,
  version?: number,
): WorkBaseline | undefined {
  applyWorkBaselineSchema(db);
  const row = version === undefined
    ? db.prepare('SELECT * FROM work_baselines WHERE work_id=? ORDER BY baseline_version DESC LIMIT 1').get(workId)
    : db.prepare('SELECT * FROM work_baselines WHERE work_id=? AND baseline_version=?').get(workId, version);
  return row === undefined ? undefined : decodeBaseline(row as Record<string, unknown>);
}

/** 列一条基线的全部角色上下文登记，按 roleId 排序。只读。 */
export function listWorkBaselineBindings(
  db: DatabaseSync,
  workId: string,
  version?: number,
): WorkBaselineBinding[] {
  const baseline = getWorkBaseline(db, workId, version);
  if (baseline === undefined) return [];
  const rows = db.prepare(
    'SELECT * FROM work_baseline_bindings WHERE work_id=? AND baseline_version=? ORDER BY role_id',
  ).all(workId, baseline.baselineVersion);
  return rows.map((row) => decodeBinding(row as Record<string, unknown>));
}

/** 按角色查回一条上下文登记（多角色可分别查回）；不存在返回 undefined。只读。 */
export function resolveRoleBinding(
  db: DatabaseSync,
  workId: string,
  roleId: string,
  version?: number,
): WorkBaselineBinding | undefined {
  const baseline = getWorkBaseline(db, workId, version);
  if (baseline === undefined) return undefined;
  const row = db.prepare(
    'SELECT * FROM work_baseline_bindings WHERE work_id=? AND baseline_version=? AND role_id=?',
  ).get(workId, baseline.baselineVersion, roleId);
  return row === undefined ? undefined : decodeBinding(row as Record<string, unknown>);
}

/** 校验作业目录携带的投影是否与库内基线一致：基线缺失或摘要/来源/绑定不符都返回 PROJECTION_MISMATCH。
 *  只比对库内事实，投影里的任何自报字段都不能改写绑定。只读。 */
export function verifyProjectionIntegrity(
  db: DatabaseSync,
  projection: WorkBaselineProjection,
): ProjectionIntegrityResult {
  const baseline = getWorkBaseline(db, projection.workId, projection.baselineVersion);
  if (baseline === undefined) {
    return { ok: false, code: 'PROJECTION_MISMATCH', detail: `baseline missing: ${projection.workId}#${projection.baselineVersion}` };
  }
  if (digest(projectionText(projection)) !== baseline.projectionDigest) {
    return { ok: false, code: 'PROJECTION_MISMATCH', detail: 'projection digest differs' };
  }
  const stored = projectionOf(baseline, listWorkBaselineBindings(db, projection.workId, projection.baselineVersion));
  if (canonical(stored) !== canonical(projection)) {
    return { ok: false, code: 'PROJECTION_MISMATCH', detail: 'projection content differs' };
  }
  return { ok: true };
}

/** PLT-01：从库内行重建一条基线的不可变投影（派发前复核用）；基线不存在返回 undefined。
 *  投影内容只来自库内事实，不接受调用方自报字段。只读。 */
export function projectionOfWorkBaseline(
  db: DatabaseSync,
  workId: string,
  version?: number,
): WorkBaselineProjection | undefined {
  const baseline = getWorkBaseline(db, workId, version);
  if (baseline === undefined) return undefined;
  return projectionOf(baseline, listWorkBaselineBindings(db, workId, baseline.baselineVersion));
}

/** 投影的规范化摘要：与登记时同一口径，用于核对 Run 冻结的 projectionDigest 是否仍是这一版。 */
export const projectionDigestOf = (projection: WorkBaselineProjection): string => digest(projectionText(projection));

/** 解析权威 EDC：只认库内基线声明，角色自报的 EDC 仅留痕、不改变权威结论。
 *  库内无声明、或请求的 EDC 未被基线承认时，wildcard=true（只走获准通配）。
 *  基线缺失抛 WORK_BASELINE_NOT_FOUND。只读。 */
export function resolveEdcAuthority(
  db: DatabaseSync,
  workId: string,
  requestedEdc?: string,
  version?: number,
): EdcAuthority {
  const baseline = getWorkBaseline(db, workId, version);
  if (baseline === undefined) throw new WorkBaselineError('WORK_BASELINE_NOT_FOUND', workId);
  const requested = requestedEdc ?? null;
  const wildcard = baseline.edcDeclaration === null || (requested !== null && requested !== baseline.edcDeclaration);
  return {
    workId,
    baselineVersion: baseline.baselineVersion,
    edc: baseline.edcDeclaration,
    requestedEdc: requested,
    wildcard,
    source: 'BASELINE',
  };
}
