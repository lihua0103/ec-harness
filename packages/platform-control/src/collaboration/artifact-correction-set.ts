/** EL13S3C4A 同制品纠错集合读取器（只读，后续异步聚合另批；本模块不返回激活结论）。
 *  - 只读：不写任何表、不开事务；要求调用方已开启活动事务（requireActiveTransaction）。
 *  - 先核同连接租户上下文 app.org_id 与四域（checkedScope）：缺上下文 UNAVAILABLE 'tenant.context'，
 *    异租户 INVALID 'scope' 且零业务读；scope 只作被核对方，不把自报值当信任来源。
 *  - 真 Run 与项目：按权威 Run 绑定核对 org/region/project/inputDigest，与 correction-activation-source 同口径。
 *  - 目标制品：同一权威 artifacts 快照中 target 的 runId/name/createdAt/digest 精确匹配且 digest 唯一；
 *    缺失 NOT_FOUND 'artifact.missing'、同 digest 多文件 UNAVAILABLE 'artifact.ambiguous'、四键不符 INVALID 'artifact.target'；
 *    不按 digest 集合直接合并，不猜文件（ref 含 clinical 语义，逐案不同，同一文件靠 digest+指纹定位）。
 *  - 枚举：run_corrections 中该 run 的全部 correction_id（非 outbox 前缀），按 correction_id 升序确定顺序、不截断；
 *    坏行/重复不跳过、不伪 VALID；空集不可 VALID（NOT_FOUND 'set.empty'）。
 *  - 每条复用真实 lookupCorrectionActivationSource，传入同一权威 Run 与同一组 artifacts 快照核双键：
 *    VALID 且 artifactDigest 等于目标摘要才归入本制品；VALID 但摘要不同可证明属他制品，才排除；
 *    其余 NOT_FOUND/INVALID/UNAVAILABLE 原样收口（不跳过坏行/无事件/重复），未知异常原样上抛。
 *  - 返回只有排序后的 correctionIds，不泄漏 note/路径/备注，不返回激活结论（事件入队不等于激活）。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import {
  checkedScope,
  rowInvalid,
} from '../delivery/explicit-decision-codec.js';
import { requireActiveTransaction } from '../delivery/explicit-decision-receipt-link.js';
import {
  lookupCorrectionActivationSource,
  type CorrectionActivationSourceReads,
  type CorrectionActivationSourceVerdict,
} from './correction-activation-source.js';

const SHA64 = /^[a-f0-9]{64}$/;
const SELECT_CORRECTION_IDS_SQL =
  'SELECT correction_id FROM run_corrections WHERE run_id=? ORDER BY correction_id ASC, created_at ASC';
const SESSION_TENANT_SQL = "SELECT current_setting('app.org_id', true) AS org_id";

export interface ArtifactCorrectionSetTarget {
  runId: string;
  name: string;
  createdAt: string;
  digest: string;
}

export interface ArtifactCorrectionSetInput {
  runId: string;
  target: ArtifactCorrectionSetTarget;
}

export type ArtifactCorrectionSetReads = CorrectionActivationSourceReads;

export type ArtifactCorrectionSetVerdict =
  | { readonly kind: 'VALID'; readonly correctionIds: readonly string[] }
  | { readonly kind: 'NOT_FOUND'; readonly reason: string }
  | { readonly kind: 'INVALID'; readonly reason: string }
  | { readonly kind: 'UNAVAILABLE'; readonly reason: string };

const nonEmptyBounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max;

const textNoNul = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max && !value.includes('\0');

/** 封闭解析集合请求：未知键/空文本/越界/带空白或路径分隔 → 调用方契约错原样上抛（不转 verdict）。 */
export function parseSetRequest(input: unknown): ArtifactCorrectionSetInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
  const record = input as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== 'runId' && key !== 'target')) {
    throw new Error('ACTIVATION_EVIDENCE_INPUT_INVALID');
  }
  if (!nonEmptyBounded(record.runId, 160)) throw new Error('LEARNING_RUN_ID_INVALID');
  const rawTarget = record.target;
  if (!rawTarget || typeof rawTarget !== 'object' || Array.isArray(rawTarget)) {
    throw new Error('CORRECTION_ARTIFACT_INVALID');
  }
  const targetRecord = rawTarget as Record<string, unknown>;
  const targetKeys = ['runId', 'name', 'createdAt', 'digest'];
  const givenKeys = Object.keys(targetRecord);
  if (givenKeys.length !== 4 ||
      !targetKeys.every((key) => givenKeys.includes(key) && textNoNul(targetRecord[key], 512))) {
    throw new Error('CORRECTION_ARTIFACT_INVALID');
  }
  if (targetRecord['runId'] !== record.runId) throw new Error('CORRECTION_ARTIFACT_INVALID');
  const digest = String(targetRecord['digest']);
  if (!SHA64.test(digest)) throw new Error('CORRECTION_ARTIFACT_INVALID');
  return {
    runId: record.runId,
    target: {
      runId: String(targetRecord['runId']),
      name: String(targetRecord['name']),
      createdAt: String(targetRecord['createdAt']),
      digest,
    },
  };
}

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

/** 枚举行最小解码：correction_id 须非空有界且无空白/路径分隔（与 parseSourceRequest 同界）；坏行不跳过。 */
const correctionIdOf = (row: Record<string, unknown>): string | undefined => {
  const value = row['correction_id'];
  if (typeof value !== 'string' || value.trim() === '' || value.length > 200 || /[\s\\/]/.test(value)) {
    return undefined;
  }
  return value;
};

/** 学习侧同制品纠错集合权威读口：要求调用方活动事务；受信 scope + runId + 目标制品四键，
 *  在同一连接枚举该 run 的全部纠错并逐条经真实 lookupCorrectionActivationSource 核双键。
 *  受控存储坏行/歧义转 UNAVAILABLE/对应 verdict；未知异常原样上抛，任何路径不伪 VALID、不降级、不跳过。 */
export function readArtifactCorrectionSet(
  db: PgConnection,
  scopeInput: unknown,
  input: unknown,
  reads: ArtifactCorrectionSetReads,
): ArtifactCorrectionSetVerdict {
  requireActiveTransaction(db, 'artifactCorrectionSet');
  // 受信上下文与输入解析在异常边界之外：调用方契约错（域/键/形状）原样上抛，不转 verdict。
  const scope = checkedScope(scopeInput);
  const requested = parseSetRequest(input);
  // 同连接先核租户上下文：缺失 → UNAVAILABLE；异租户 → INVALID 'scope'，且不读任何业务原件。
  const sessionTenant = readSessionTenant(db);
  if (sessionTenant === undefined) return { kind: 'UNAVAILABLE', reason: 'tenant.context' };
  if (sessionTenant !== scope.tenantId) return { kind: 'INVALID', reason: 'scope' };
  try {
    const run = reads.runOf(requested.runId);
    if (run === undefined) return { kind: 'NOT_FOUND', reason: 'run.missing' };
    if (run.runId !== requested.runId) return { kind: 'INVALID', reason: 'run' };
    // 真实 Run 绑定与域：域不全或与受信 scope 不符 → 固定码，不泄露跨域值。
    const bound = run.knowledge;
    if (!bound?.orgId?.trim() || !bound.region?.trim() || !bound.pluginId?.trim()) {
      return { kind: 'INVALID', reason: 'binding' };
    }
    if (scope.orgId !== bound.orgId || scope.regionId !== bound.region) return { kind: 'INVALID', reason: 'scope' };
    const projectId = bound.projectId ?? reads.projectOf?.(run);
    if (!projectId?.trim()) return { kind: 'INVALID', reason: 'project' };
    if (scope.projectId !== projectId) return { kind: 'INVALID', reason: 'scope' };
    if (!run.inputDigest?.trim()) return { kind: 'INVALID', reason: 'inputDigest' };
    // 同一权威 artifacts 快照：目标 runId/name/createdAt/digest 精确且 digest 唯一。
    const artifacts = reads.artifactsOf(requested.runId);
    const sameDigest = artifacts.filter((file) => file.digest === requested.target.digest);
    if (sameDigest.length === 0) return { kind: 'NOT_FOUND', reason: 'artifact.missing' };
    if (sameDigest.length > 1) return { kind: 'UNAVAILABLE', reason: 'artifact.ambiguous' };
    const only = sameDigest[0]!;
    if (only.name !== requested.target.name || only.createdAt !== requested.target.createdAt) {
      return { kind: 'INVALID', reason: 'artifact.target' };
    }
    // 快照固定：逐条 lookup 复用同一 Run 与同一组文件，不重新挑选。
    const snapshot: CorrectionActivationSourceReads = {
      runOf: () => run,
      artifactsOf: () => artifacts,
      ...(reads.projectOf !== undefined ? { projectOf: reads.projectOf } : {}),
    };
    const rows = rowsOf(db, SELECT_CORRECTION_IDS_SQL, [requested.runId]);
    const seen = new Set<string>();
    const correctionIds: string[] = [];
    for (const row of rows) {
      const correctionId = correctionIdOf(row);
      if (correctionId === undefined) return { kind: 'UNAVAILABLE', reason: 'correction.row' };
      if (seen.has(correctionId)) return { kind: 'UNAVAILABLE', reason: 'correction.duplicate' };
      seen.add(correctionId);
      const verdict: CorrectionActivationSourceVerdict = lookupCorrectionActivationSource(
        db, scope, { runId: requested.runId, correctionId }, snapshot,
      );
      if (verdict.kind !== 'VALID') return { kind: verdict.kind, reason: verdict.reason };
      // 目标 digest 在快照中唯一：摘要相同即同一文件；摘要不同可证明属他制品，才排除。
      if (verdict.source.artifactDigest !== requested.target.digest) continue;
      correctionIds.push(correctionId);
    }
    if (correctionIds.length === 0) return { kind: 'NOT_FOUND', reason: 'set.empty' };
    return { kind: 'VALID', correctionIds };
  } catch (error) {
    if (error instanceof PlatformError && error.code === 'EXPLICIT_DECISION_ROW_INVALID') {
      return { kind: 'UNAVAILABLE', reason: `read:${error.code}` };
    }
    throw error;
  }
}
