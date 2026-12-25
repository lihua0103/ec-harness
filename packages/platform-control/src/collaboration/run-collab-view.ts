/** EL-13 run 协作视图响应装配（GET /api/runs/:id/collab-view）：只读、不写库、不联网、不生成示例数据。
 *
 *  职责边界：
 *  - 六段 summary（意见 → 确切版本 → 整合处置 → QC → 终稿回执 → 学习状态）全部由 collab-view.ts
 *    的 projectCollabView 投影调用方注入的权威记录；服务端尚未提供版本级读取方法（终稿回执/QC/
 *    学习状态/意见按 run 读取）时传空数组，投影如实显示缺项诊断，绝不本地拼接推断或伪造内容。
 *  - 两个开关相互独立：`collabEnabled` 只读 WORKBENCH_COLLAB_VIEW（关闭时 summary 恒为 null）；
 *    `canCorrect` 只看「run/work 同租户可读 + work.edit + CLINICAL_CORRECTION_V1 + 权威可纠错版本」，
 *    不依赖 collabEnabled。canCorrect 仅代表纠错入口可用，不代表任何「改善已证明」的结论。
 *  - 越权读取不在本模块吞掉：run/work 不可见或未授权按服务既有错误原样抛出（fail-closed）。
 */
import { PlatformError } from '../registry.js';
import { AuthorizationError, type Principal } from '../policy.js';
import { CLINICAL_CORRECTION_FLAG } from '../learning/correction-preview.js';
import {
  collabCollabViewEnabled,
  projectCollabView,
  type CollabLearningRecord,
  type CollabOpinionRecord,
  type CollabPermissions,
  type CollabQcReport,
  type CollabReceiptRecord,
  type CollabRevisionRecord,
  type CollabRunRecord,
  type CollabTrustedContext,
  type CollabView,
} from './collab-view.js';

/** EL-11 纠错开关判定：缺省读 CLINICAL_CORRECTION_V1，未设/空串/'0'/'false'/'off'/'no' 一律关闭；
 *  与 WORKBENCH_COLLAB_VIEW 的开关互不引用，保证两开关独立。 */
export function clinicalCorrectionV1Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[CLINICAL_CORRECTION_FLAG];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

/** 挂接层注入的权威记录包：全部为服务端已鉴权读取的结果，本模块不再自行查库。 */
export interface RunCollabViewRecords {
  /** 同租户读取授权后的 run 最小投影（state 为权威快照状态）。 */
  run: CollabRunRecord;
  /** run 绑定的 work；无绑定为 null（此时 canCorrect 恒 false）。 */
  workId: string | null;
  /** 服务端对该 work 的 work.edit 判定结果（不采信请求参数）。 */
  canEditWork: boolean;
  /** 权威可纠错版本号（run 快照冻结值）；无权威版本或不可信状态为 null。 */
  authoritativeRevision: number | null;
  /** 版本级权威记录：服务读取未装配前传空数组，投影按缺项诊断显示，不伪造。 */
  revisions?: readonly CollabRevisionRecord[];
  receipts?: readonly CollabReceiptRecord[];
  qcReports?: readonly CollabQcReport[];
  opinions?: readonly CollabOpinionRecord[];
  /** 学习态记录：undefined=来源不可用（缺源），[]=来源可用但无记录（真空）；两者投影语义不同。 */
  learningStates?: readonly CollabLearningRecord[] | undefined;
  /** EL13-S3B 可信投影上下文：仅由挂接层在 getRun/getWork 授权后按可信 principal/run/work 与终稿
   *  回执装配（contextOf 权威源），不从学习行或请求参数构建；缺省时有学习记录即按缺 ctx 拒生效。 */
  context?: CollabTrustedContext;
}

/** 响应形状：与工作台 api.ts 的 RunCollabView 合同一致。 */
export interface RunCollabViewResponse {
  runId: string;
  workId: string | null;
  canCorrect: boolean;
  collabEnabled: boolean;
  summary: CollabView | null;
}

/** 权威可纠错版本：版本号存在且为正整数，且 run 状态可信（UNKNOWN 状态的 run 无权威版本）。 */
const authoritativeVersionCorrectable = (records: RunCollabViewRecords): boolean =>
  records.authoritativeRevision !== null
  && Number.isSafeInteger(records.authoritativeRevision)
  && records.authoritativeRevision >= 1
  && records.run.state !== 'UNKNOWN';

/** 权限投影：读授权由挂接层先行完成，这里只透传 canCorrect 与缺项可见性。 */
const permissionsOf = (canCorrect: boolean): CollabPermissions => ({
  canView: true,
  canViewPartialDraft: true,
  ...(canCorrect ? { canCorrect: true } : {}),
});

/** 装配响应：canCorrect 按「work.edit + CLINICAL_CORRECTION_V1 + 权威可纠错版本」独立判定；
 *  summary 仅在 WORKBENCH_COLLAB_VIEW 开启时投影，关闭时恒为 null。 */
export function buildRunCollabViewResponse(
  records: RunCollabViewRecords,
  env: NodeJS.ProcessEnv = process.env,
): RunCollabViewResponse {
  if (!records || typeof records !== 'object') throw new PlatformError('COLLAB_VIEW_INVALID', 'records');
  const canCorrect = records.workId !== null
    && records.canEditWork === true
    && clinicalCorrectionV1Enabled(env)
    && authoritativeVersionCorrectable(records);
  const collabEnabled = collabCollabViewEnabled(env);
  const learningSourceUnavailable = records.learningStates === undefined;
  const summary = collabEnabled
    ? projectCollabView({
      run: records.run,
      revisions: records.revisions ?? [],
      receipts: records.receipts ?? [],
      qcReports: records.qcReports ?? [],
      learningStates: records.learningStates ?? [],
      ...(records.context !== undefined ? { context: records.context } : {}),
      opinions: records.opinions ?? [],
      permissions: permissionsOf(canCorrect),
      ...(learningSourceUnavailable ? { learningSourceUnavailable: true } : {}),
    })
    : null;
  return {
    runId: records.run.runId,
    workId: records.workId,
    canCorrect,
    collabEnabled,
    summary,
  };
}

/** 挂接层可用的最小服务读取面：同租户授权在 getRun/getWork 内完成，不可见/越权原样抛错。 */
export interface RunCollabViewServiceLike {
  getRun(runId: string, principal: Principal): {
    runId: string;
    workId: string | null;
    snapshot: { state: string; revision?: unknown };
  };
  getWork(workId: string, principal: Principal): unknown;
}

/** REV-DSH r4-AP 版本级权威记录读取源：挂接层从服务端权威存储（delivery_final_receipts）
 *  按 run/attempt 联动读取；未提供或缺行返回空数组，投影按缺项诊断，不伪造。 */
export interface RunCollabViewRecordSources {
  revisionsOf?: (runId: string) => readonly CollabRevisionRecord[];
  receiptsOf?: (runId: string) => readonly CollabReceiptRecord[];
  qcReportsOf?: (runId: string) => readonly CollabQcReport[];
  opinionsOf?: (runId: string) => readonly CollabOpinionRecord[];
  /** 学习态读取：返回 undefined 表示来源不可用；返回数组（含 []）表示来源可用。 */
  learningStatesOf?: (runId: string) => readonly CollabLearningRecord[] | undefined;
  /** EL13-S3B 可信投影上下文读取：服务端权威装配在授权后按可信 principal/run/work 与终稿回执
   *  构建；不可构建返回 undefined。不从学习行或请求参数构建。 */
  contextOf?: (runId: string) => CollabTrustedContext | undefined;
}

/** work.edit 授权探针：拒绝时抛错（AuthorizationError 或权限类 PlatformError），通过时静默返回。 */
export type WorkEditProbe = () => void;

const DENIAL_CODE = /(_NOT_AUTHORIZED|_NOT_GRANTED|_FORBIDDEN|_ACCESS_DENIED|_AUTHORIZATION_DENIED|_NOT_VISIBLE)$/;

const denialCodeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
};

/** 从既有服务读取面装配权威记录包：
 *  1) getRun：run 同租户读取授权（不存在/不可见按服务既有错误抛出，本模块不吞）；
 *  2) 有绑定时 getWork：work 同租户读取授权；
 *  3) work.edit：探针抛 AuthorizationError 或权限类 PlatformError 折算 canEditWork=false，
 *     其余错误（如策略面不可用）原样抛出，不做静默降级；
 *  4) 权威版本取 run 快照冻结 revision，非正整数一律按无权威版本（fail-closed）。
 *  5) REV-DSH r4-AP：版本级回执与独立 QC 封存由挂接层按 run/attempt 从权威存储读取
 *     （RunCollabViewRecordSources）；未提供或缺行传空数组，投影按缺项诊断，不伪造。
 *  6) EL13-S3B：可信投影上下文经 contextOf 权威源在授权后读取（形状不完整或畸形摘要/版本
 *     按不可构建，返回 undefined），不从学习行或请求参数构建；缺 ctx 时投影按缺项诊断 fail-closed。 */

/** 摘要形状与投影层 requireHex 同口径：64 位小写 hex；不符按不可构建处理，不进入投影。 */
const HEX64 = /^[0-9a-f]{64}$/;

/** EL13-S3B 可信上下文形状守卫：任一必需键缺失/类型不符/摘要非 64 位小写 hex 一律视为
 *  不可构建（undefined），投影按缺 ctx 诊断 fail-closed；绝不部分采信，也绝不从学习行或
 *  请求参数补建；contextOf 抛错原样上抛，不吞源错误。 */
const trustedContextOf = (value: unknown): CollabTrustedContext | undefined => {
  if (value === null || typeof value !== 'object') return undefined;
  const candidate = value as Record<string, unknown>;
  const text = (key: string): string | null => {
    const raw = candidate[key];
    return typeof raw === 'string' && raw.trim() !== '' ? raw : null;
  };
  const orgId = text('orgId');
  const regionId = text('regionId');
  const projectId = text('projectId');
  const runId = text('runId');
  const artifactId = text('artifactId');
  const sha256 = text('sha256');
  const revision = candidate.revision;
  const selectedReceiptId = candidate.selectedReceiptId;
  if (orgId === null || regionId === null || projectId === null || runId === null
    || artifactId === null || sha256 === null || !HEX64.test(sha256)
    || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1
    || (selectedReceiptId !== null
      && (typeof selectedReceiptId !== 'string' || selectedReceiptId.trim() === ''))) {
    return undefined;
  }
  return {
    orgId, regionId, projectId, runId, artifactId, revision, sha256,
    selectedReceiptId: typeof selectedReceiptId === 'string' ? selectedReceiptId : null,
  };
};

export function runCollabViewRecordsOf(
  service: RunCollabViewServiceLike,
  principal: Principal,
  runId: string,
  workEditProbe: WorkEditProbe,
  sources?: RunCollabViewRecordSources,
): RunCollabViewRecords {
  const run = service.getRun(runId, principal);
  const workId = run.workId ?? null;
  let canEditWork = false;
  if (workId !== null) {
    service.getWork(workId, principal);
    try {
      workEditProbe();
      canEditWork = true;
    } catch (error) {
      if (error instanceof AuthorizationError) {
        canEditWork = false;
      } else if (error instanceof PlatformError && DENIAL_CODE.test(denialCodeOf(error))) {
        canEditWork = false;
      } else {
        throw error;
      }
    }
  }
  const revision = run.snapshot.revision;
  return {
    run: { runId: run.runId, state: run.snapshot.state },
    workId,
    canEditWork,
    authoritativeRevision: typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 1
      ? revision
      : null,
    revisions: sources?.revisionsOf?.(runId) ?? [],
    receipts: sources?.receiptsOf?.(runId) ?? [],
    qcReports: sources?.qcReportsOf?.(runId) ?? [],
    opinions: sources?.opinionsOf?.(runId) ?? [],
    learningStates: sources?.learningStatesOf?.(runId),
    context: trustedContextOf(sources?.contextOf?.(runId)),
  };
}
