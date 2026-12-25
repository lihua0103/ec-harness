/** DEC1C3D2B2B1 签发前受信制品定位器（只读；不签发、不写库、不新增权限）：
 *  - 输入只有定位参数 runId / artifactId / revision，不采信请求自报四域、不取签发结果自证；
 *  - 四域只由服务端权威链解析（真实 createExplicitDecisionScopeSources：runs → works →
 *    knowledge → formation_step_attempts 唯一 → formations）；预解析只用于确定制品级序列化锁
 *    身份，不作为最终结论；
 *  - 同一受信连接同步事务内按正式签发锁序：先持注入的正式制品级序列化锁（与生产签发
 *    withArtifactSerialization 同锁），再对 runs 行加真实行锁（FOR UPDATE），锁后重解四域，
 *    与预解析不一致即拒（锁后变化）；
 *  - 当前唯一同域同 run 评审尝试：review_attempts 未替代唯一行、同租户/项目/指定 artifactId、
 *    formation_id 等于 run 唯一绑定队形，并与真实 resolveCurrentReviewAttempt 回核；
 *  - 按指定 revision 精确读唯一 collaboration_revisions 行（integrated/revision）取真实 sha，
 *    再用真实 resolveAuditedArtifactRevision 回核 revision/sha/receiptId 全等（同 sha 更高版
 *    不冒充指定版）；
 *  - formationVersion 只取正式源 createServerFinalReceiptSources.provenanceOf 的队形冻结计划
 *    版本，并与四域/尝试/制品/队形全等核对；
 *  - 任一缺失、错域、错配、歧义返回 null（fail-closed）；连接/存储/锁真实异常原样上抛，不静默
 *    降级；写路径一律不触。生产 record 组合（接入显式决策记录签发链路）另批处理。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { ExplicitDecisionScope } from './explicit-decision-codec.js';
import {
  resolveAuditedArtifactRevision,
  resolveCurrentReviewAttempt,
} from './consumer-grant-store.js';
import { createExplicitDecisionScopeSources } from './explicit-decision-sources.js';
import { createServerFinalReceiptSources } from './final-receipt-sources.js';

const HEX64 = /^[a-f0-9]{64}$/;
const POSITIVE_DIGITS = /^[1-9][0-9]*$/;

const nonEmptyText = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

const isThenable = (value: unknown): boolean => {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    return typeof (value as { then?: unknown }).then === 'function';
  } catch {
    return false;
  }
};

/** 定位查询：只有定位参数，不含四域、不含签发结果、不含请求自证字段。 */
export interface TrustedIssuanceArtifactQuery {
  runId: string;
  artifactId: string;
  revision: number;
}

/** 定位结果：真实审定 revision、sha、权威材料回执号与正式源 formationVersion（全为服务端权威值）。 */
export interface TrustedIssuanceArtifact {
  tenantId: string;
  projectId: string;
  orgId: string;
  regionId: string;
  reviewAttemptId: string;
  artifactId: string;
  revision: number;
  sha256: string;
  materializedReceiptId: string;
  formationVersion: string;
}

/** 正式签发锁端口：生产组合传入与签发同源的制品级序列化锁（withArtifactSerialization），
 *  必须同步执行 action；返回 thenable 视为未按契约执行（fail-closed）。 */
export interface TrustedIssuanceArtifactLock {
  withArtifactSerialization: <T>(
    identity: { tenantId: string; projectId: string; artifactId: string },
    action: () => T,
  ) => T;
}

/** 签发前受信制品定位：同一受信连接同步事务内按正式签发锁序持锁，锁后重解四域与同 run 尝试，
 *  精确 revision 取 sha 并回核审定版本与正式源 formationVersion；任一不符/缺失/歧义返回 null，
 *  真实异常原样上抛。 */
export function locateTrustedIssuanceArtifact(
  db: PgConnection,
  query: TrustedIssuanceArtifactQuery,
  lock: TrustedIssuanceArtifactLock,
): TrustedIssuanceArtifact | null {
  if (db === null || typeof db !== 'object') return null;
  const connection = db as unknown as { prepare?: unknown; transaction?: unknown };
  if (typeof connection.prepare !== 'function' || typeof connection.transaction !== 'function') return null;
  if (lock === null || typeof lock !== 'object' || typeof lock.withArtifactSerialization !== 'function') return null;
  if (query === null || typeof query !== 'object') return null;
  if (typeof query.runId !== 'string' || query.runId.trim() === '' || query.runId === 'scoring') return null;
  if (typeof query.artifactId !== 'string' || query.artifactId.trim() === '') return null;
  if (typeof query.revision !== 'number' || !Number.isSafeInteger(query.revision) || query.revision < 1) return null;

  const sources = createExplicitDecisionScopeSources(db);
  // 预解析：只用于确定制品级序列化锁身份，不作为最终结论；锁后必须重解一致。
  const pre = sources.resolveTrustedScope({ runId: query.runId });
  if (pre === undefined) return null;

  const located = db.transaction((): TrustedIssuanceArtifact | null => {
    const serialized = lock.withArtifactSerialization(
      { tenantId: pre.tenantId, projectId: pre.projectId, artifactId: query.artifactId },
      (): TrustedIssuanceArtifact | null => locateUnderLock(db, sources, query, pre),
    );
    return isThenable(serialized) ? null : serialized;
  });
  return isThenable(located) ? null : located;
}

/** 锁内定位：先真实 run 行锁，再重解四域，再同 run 唯一尝试、精确 revision 行、审定回核与正式源版本。 */
function locateUnderLock(
  db: PgConnection,
  sources: ReturnType<typeof createExplicitDecisionScopeSources>,
  query: TrustedIssuanceArtifactQuery,
  pre: ExplicitDecisionScope,
): TrustedIssuanceArtifact | null {
  // 1. 真实 run 行锁（FOR UPDATE）：与预解析同一受信连接、同一同步事务；行缺失即拒。
  const runLockRow = db.prepare('SELECT run_id FROM runs WHERE run_id=? FOR UPDATE').get(query.runId) as Record<string, unknown> | undefined;
  if (runLockRow === undefined || runLockRow.run_id !== query.runId) return null;

  // 2. 锁后重解四域：与预解析不一致即拒（锁后变化）。
  const scope = sources.resolveTrustedScope({ runId: query.runId });
  if (scope === undefined) return null;
  if (scope.tenantId !== pre.tenantId || scope.projectId !== pre.projectId
    || scope.orgId !== pre.orgId || scope.regionId !== pre.regionId) return null;

  // 3. run → 队形唯一绑定（缺失/多条歧义即拒），供同 run 尝试核对。
  const bindings = db.prepare(
    'SELECT formation_id, step_id FROM formation_step_attempts WHERE run_id=?',
  ).all(query.runId) as Array<Record<string, unknown>>;
  if (bindings.length !== 1) return null;
  const formationId = nonEmptyText((bindings[0] as Record<string, unknown> | undefined)?.formation_id);
  if (formationId === null) return null;

  // 4. 当前唯一同域同 run 尝试 + 指定 artifactId（未替代；零条/多条歧义即拒）。
  const attemptRows = db.prepare(
    'SELECT attempt_id, formation_id, tenant_id, project_id, artifact_id, superseded_by_attempt_id FROM review_attempts WHERE tenant_id=? AND project_id=? AND artifact_id=? AND superseded_by_attempt_id IS NULL LIMIT 2',
  ).all(scope.tenantId, scope.projectId, query.artifactId) as Array<Record<string, unknown>>;
  if (attemptRows.length !== 1) return null;
  const attemptRow = attemptRows[0] as Record<string, unknown>;
  const reviewAttemptId = nonEmptyText(attemptRow.attempt_id);
  if (reviewAttemptId === null) return null;
  if (attemptRow.tenant_id !== scope.tenantId || attemptRow.project_id !== scope.projectId
    || attemptRow.artifact_id !== query.artifactId) return null;
  if (attemptRow.superseded_by_attempt_id !== null && attemptRow.superseded_by_attempt_id !== undefined) return null;
  if (nonEmptyText(attemptRow.formation_id) !== formationId) return null;
  const currentAttempt = resolveCurrentReviewAttempt(db, {
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    artifactId: query.artifactId,
  });
  if (currentAttempt === null || currentAttempt.attemptId !== reviewAttemptId) return null;

  // 5. 指定 revision 精确读唯一真实物化行（不取最大同 sha 版冒充）。
  const revisionRows = db.prepare(
    'SELECT revision, artifact_sha256, receipt_id, receipt_type FROM collaboration_revisions WHERE tenant_id=? AND project_id=? AND artifact_id=? AND attempt_id=? AND revision=? LIMIT 2',
  ).all(scope.tenantId, scope.projectId, query.artifactId, reviewAttemptId, query.revision) as Array<Record<string, unknown>>;
  if (revisionRows.length !== 1) return null;
  const revisionRow = revisionRows[0] as Record<string, unknown>;
  const rowRevision = Number(revisionRow.revision);
  if (!Number.isSafeInteger(rowRevision) || rowRevision !== query.revision) return null;
  const receiptType = nonEmptyText(revisionRow.receipt_type);
  if (receiptType !== 'integrated' && receiptType !== 'revision') return null;
  const sha256 = String(revisionRow.artifact_sha256 ?? '').toLowerCase();
  if (!HEX64.test(sha256)) return null;
  const materializedReceiptId = nonEmptyText(revisionRow.receipt_id);
  if (materializedReceiptId === null) return null;

  // 6. 真实 resolveAuditedArtifactRevision 回核：审定 revision/sha/权威回执号必须与指定 revision 行全等。
  const audited = resolveAuditedArtifactRevision(db, {
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    artifactId: query.artifactId,
    reviewAttemptId,
    sha256,
  });
  if (audited === null) return null;
  if (audited.revision !== query.revision || audited.sha256 !== sha256
    || audited.receiptId !== materializedReceiptId) return null;

  // 7. 正式源 formationVersion：只取受信来源队形冻结计划版本，并与四域/尝试/制品/队形全等核对。
  const receiptSources = createServerFinalReceiptSources(db);
  if (typeof receiptSources.provenanceOf !== 'function') return null;
  const provenance = receiptSources.provenanceOf({ runId: query.runId, reviewAttemptId });
  if (provenance === null) return null;
  if (provenance.producerRunId !== query.runId || provenance.reviewAttemptId !== reviewAttemptId) return null;
  if (provenance.formationId !== formationId || provenance.artifactId !== query.artifactId) return null;
  if (provenance.tenantId !== scope.tenantId || provenance.scope.projectId !== scope.projectId) return null;
  if (provenance.scope.orgId !== scope.orgId || provenance.scope.regionId !== scope.regionId) return null;
  const formationVersion = nonEmptyText(provenance.scope.formationVersion);
  if (formationVersion === null || !POSITIVE_DIGITS.test(formationVersion)) return null;

  return {
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    orgId: scope.orgId,
    regionId: scope.regionId,
    reviewAttemptId,
    artifactId: query.artifactId,
    revision: audited.revision,
    sha256: audited.sha256,
    materializedReceiptId: audited.receiptId,
    formationVersion,
  };
}
