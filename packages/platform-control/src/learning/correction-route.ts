/** EL-11 临床纠错 v1 真实路由组装：http.ts 与 service.ts 共用的纠错 API 编排。
 *
 *  沿原纠错控制面入口新增 /api/clinical-corrections/*；鉴权复用既有纠错作用域检查
 *  （服务器绑定作用域：操作者身份/项目范围只从服务端 principal 与 Run 绑定构造，
 *  绝不接受请求体传入身份）；留痕复用既有 auditWithRedaction 落库审计；
 *  旧 ORC-08 /api/runs/:id/corrections 路径原样保留，不降权。
 *  开关 CLINICAL_CORRECTION_V1 默认关：关闭时新预览/确认/SLA 评估被拒，
 *  捕获守卫仍可用（只读评估，不写纠错台账）。
 *  预览时客户端目标版本/摘要须与服务器当前工件一致；确认时服务器重读当前真值，
 *  已变化按 CORRECTION_CONFLICT 拒绝（过期冲突）；同幂等键同预览重放返回同一回执不新增。
 *  普通评论/对话/模型输出经捕获守卫只返回不可捕获与审计，永不产生学习候选。 */
import {
  clinicalCorrectionV1Enabled,
  createCorrectionPreviewLedger,
  type ConfirmCorrectionInput,
  type ConfirmCorrectionResult,
  type CorrectionEffectRow,
  type CorrectionOperator,
  type CorrectionPreviewLedger,
  type CorrectionTargetKey,
  type CorrectionTargetVersion,
  type CreateCorrectionPreviewInput,
  type CreateCorrectionPreviewResult,
} from './correction-preview.js';
import {
  createCorrectionIntake,
  type CorrectionIntake,
  type SlaConfig,
  type UnclaimedEvaluation,
} from './correction-intake.js';
import {
  guardAutomaticCapture,
  type AutomaticCaptureResult,
  type CaptureActor,
  type CaptureSourceKind,
} from './capture-guard.js';
import { PlatformError } from '../registry.js';
import type { Principal } from '../policy.js';

/** 路由依赖面：鉴权与工件真值由 service 装配注入（复用既有实现），测试可注入替身。 */
export interface ClinicalCorrectionRouteDeps {
  /** 复用既有纠错授权（correctionTarget 结构化路径）；拒绝时抛 CORRECTION_SCOPE_ACCESS_DENIED 等。 */
  authorizeRunScope: (principal: Principal, runId: string) => { runId: string; projectId?: string };
  /** 服务器侧工件真值：runId 上不存在该工件时返回 undefined。 */
  resolveRunArtifact: (runId: string, artifactId: string) => { revision: number; sha256: string } | undefined;
  /** 既有脱敏审计落库（store.audit）。 */
  auditWithRedaction: (actor: string, action: string, target: string, details: unknown) => void;
  /** 项目级读授权（服务器真值，CR02）：效果视图按项目过滤前必经，拒绝时抛权限错误。 */
  authorizeProjectRead: (principal: Principal, projectId: string) => void;
  /** 持久账本（生产为 PG 持久实现 correction-pg.ts）；缺省回退内存账本（测试替身/离线用）。 */
  ledger?: CorrectionPreviewLedger;
  /** 持久认领/SLA/重开台账（生产为 PG 实现 createCorrectionPgIntake）；缺省内存实现。 */
  intake?: CorrectionIntake;
  /** 缺省读 CLINICAL_CORRECTION_V1；测试可显式注入。 */
  enabled?: () => boolean;
}

export interface ClinicalCorrectionRoute {
  preview(principal: Principal, input: unknown): CreateCorrectionPreviewResult;
  confirm(principal: Principal, input: unknown): ConfirmCorrectionResult;
  guardCapture(principal: Principal, input: unknown): AutomaticCaptureResult;
  effectView(principal: Principal, projectId?: string): readonly CorrectionEffectRow[];
  slaEvaluate(principal: Principal, input: unknown): UnclaimedEvaluation;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** now 参数封闭校验：只接受 Date/string/number，其余显式拒绝，不静默丢弃。 */
function requireNowParam(value: unknown): Date | string | number | undefined {
  if (value === undefined) return undefined;
  if (value instanceof Date || typeof value === 'string' || typeof value === 'number') return value;
  throw new PlatformError('CORRECTION_INPUT_INVALID', 'now');
}

function requireToken(value: unknown, field: string): string {
  if (typeof value !== 'string' || /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value) === false) {
    throw new PlatformError('CORRECTION_INPUT_INVALID', field);
  }
  return value;
}

/** 服务器绑定操作者：身份/范围只来自已认证 principal 与服务器解析的项目，不接受请求体身份。 */
function operatorOf(principal: Principal, projectId: string): CorrectionOperator {
  if (principal.kind !== 'operator' || typeof principal.actorId !== 'string' || principal.actorId.trim() === '') {
    throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'model or plugin identity forbidden');
  }
  return { kind: 'operator', actorId: principal.actorId, projectId, authorized: true };
}

/** 单工件预览的候选工件标识（多工件歧义交给账本 PENDING_VERIFICATION，不按顺序猜）。 */
function primaryArtifactId(target: Record<string, unknown>): string | undefined {
  if (typeof target.artifactId === 'string') return target.artifactId;
  if (typeof target.selectedArtifactId === 'string') return target.selectedArtifactId;
  if (Array.isArray(target.artifacts) && target.artifacts.length === 1
      && isPlainObject(target.artifacts[0]) && typeof (target.artifacts[0] as Record<string, unknown>).artifactId === 'string') {
    return (target.artifacts[0] as Record<string, unknown>).artifactId as string;
  }
  return undefined;
}

/** 创建临床纠错 v1 路由：账本/认领台账注入（生产为 PG 持久实现）；守卫为默认实现（对应迁移表）。 */
export function createClinicalCorrectionRoute(deps: ClinicalCorrectionRouteDeps): ClinicalCorrectionRoute {
  const enabled = deps.enabled ?? (() => clinicalCorrectionV1Enabled());
  const ledger: CorrectionPreviewLedger = deps.ledger ?? createCorrectionPreviewLedger({ enabled });
  const intake: CorrectionIntake = deps.intake ?? createCorrectionIntake({ enabled });

  const preview = (principal: Principal, rawInput: unknown): CreateCorrectionPreviewResult => {
    if (!isPlainObject(rawInput)) throw new PlatformError('CORRECTION_INPUT_INVALID');
    const runId = requireToken(rawInput.runId, 'runId');
    const { projectId } = deps.authorizeRunScope(principal, runId);
    if (projectId === undefined || projectId.trim() === '') {
      throw new PlatformError('CORRECTION_BINDING_REQUIRED', 'run project binding required');
    }
    const target = rawInput.target;
    if (!isPlainObject(target)) throw new PlatformError('CORRECTION_INPUT_INVALID', 'target');
    // 服务器绑定作用域：目标项目以服务器解析为准，请求体声明不一致一律拒绝（跨项目目标被拒）。
    if (target.projectId !== undefined && target.projectId !== projectId) {
      throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'project scope denied');
    }
    const artifactId = primaryArtifactId(target);
    if (artifactId !== undefined) {
      const server = deps.resolveRunArtifact(runId, artifactId);
      if (server === undefined) throw new PlatformError('CORRECTION_ARTIFACT_UNRESOLVED');
      if (target.sha256 !== undefined && target.sha256 !== server.sha256) {
        throw new PlatformError('CORRECTION_CONFLICT', '目标版本已变化，请按服务器当前工件重新预览');
      }
      if (target.revision !== undefined && target.revision !== server.revision) {
        throw new PlatformError('CORRECTION_CONFLICT', '目标版本已变化，请按服务器当前工件重新预览');
      }
    }
    const input: CreateCorrectionPreviewInput = {
      operator: operatorOf(principal, projectId),
      // 服务器绑定 run：预览与 run/项目/工件/版本锁定（账本持久化，重启后确认仍按绑定核对）。
      target: { ...(target as unknown as CreateCorrectionPreviewInput['target']), projectId },
      change: rawInput.change as CreateCorrectionPreviewInput['change'],
      reasonCode: rawInput.reasonCode as CreateCorrectionPreviewInput['reasonCode'],
      evidenceDigest: rawInput.evidenceDigest as CreateCorrectionPreviewInput['evidenceDigest'],
      runId,
    };
    const result = ledger.createCorrectionPreview(input);
    if (result.status === 'READY') {
      deps.auditWithRedaction(result.operator, 'clinical.correction.previewed', result.previewId, {
        projectId: result.projectId,
        edcVersion: result.edcVersion,
        visitId: result.visitId,
        formId: result.formId,
        fieldName: result.fieldName,
        reasonCode: result.reasonCode,
        artifactId: result.artifactId,
        artifactSha256: result.artifactSha256,
        targetRevision: result.targetRevision,
        evidenceDigest: result.evidenceDigest,
        before: `${result.before.type}:REDACTED`,
        after: `${result.after.type}:REDACTED`,
      });
    }
    return result;
  };

  const confirm = (principal: Principal, rawInput: unknown): ConfirmCorrectionResult => {
    if (!isPlainObject(rawInput)) throw new PlatformError('CORRECTION_INPUT_INVALID');
    const runId = requireToken(rawInput.runId, 'runId');
    const { projectId } = deps.authorizeRunScope(principal, runId);
    const previewId = requireToken(rawInput.previewId, 'previewId');
    // run 绑定以账本持久记录为准（重启后仍生效）：换 run 确认一律拒绝。
    const boundRunId = ledger.previewRunId?.(previewId);
    if (boundRunId !== undefined && boundRunId !== runId) {
      throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'run scope denied');
    }
    const input: ConfirmCorrectionInput = {
      previewId,
      operator: projectId !== undefined ? operatorOf(principal, projectId) : operatorOf(principal, requireToken(rawInput.projectId, 'projectId')),
      idempotencyKey: requireToken(rawInput.idempotencyKey, 'idempotencyKey'),
    };
    // 确认前服务器重读当前工件真值：工件消失或版本变化由账本按 CORRECTION_CONFLICT 拒绝。
    if (projectId !== undefined) {
      const locked = ledger.getPreview(previewId);
      if (locked !== undefined) {
        if (locked.projectId !== projectId) {
          throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'project scope denied');
        }
        const server = deps.resolveRunArtifact(runId, locked.artifactId);
        if (server === undefined) {
          throw new PlatformError('CORRECTION_CONFLICT', '目标工件已不存在，请重新预览');
        }
        const key: CorrectionTargetKey = {
          projectId: locked.projectId,
          planVersion: locked.planVersion,
          edcVersion: locked.edcVersion,
          visitId: locked.visitId,
          formId: locked.formId,
          fieldName: locked.fieldName,
          artifactId: locked.artifactId,
        };
        const version: CorrectionTargetVersion = { revision: server.revision, artifactSha256: server.sha256 };
        ledger.setTargetVersion(key, version);
      }
    }
    const result = ledger.confirmCorrection(input);
    if (!result.duplicate) {
      // 未认领 SLA 台账登记（对应 correction_claims）；幂等重放不新增任何记录。
      intake.registerCorrections([{
        correctionId: result.correctionId,
        projectId: ledger.getCorrection(result.correctionId)?.projectId ?? '',
        createdAt: result.createdAt,
      }]);
      deps.auditWithRedaction(result.operator, 'clinical.correction.confirmed', result.correctionId, {
        previewId: result.previewId,
        receiptId: result.receiptId,
        idempotencyKey: result.idempotencyKey,
        state: result.state,
        effect: result.effect,
        decisionEvidenceRef: result.decisionEvidenceRef,
        operator: result.operator,
      });
    }
    return result;
  };

  const guardCapture = (principal: Principal, rawInput: unknown): AutomaticCaptureResult => {
    if (!isPlainObject(rawInput)) throw new PlatformError('CORRECTION_INPUT_INVALID');
    // 服务器绑定来源身份：kind/actorId 取自 principal，请求体身份字段一律忽略。
    const actor: CaptureActor = {
      kind: typeof principal.kind === 'string' ? principal.kind : 'unknown',
      ...(typeof principal.actorId === 'string' ? { actorId: principal.actorId } : {}),
      authorized: principal.kind === 'operator',
    };
    if (typeof rawInput.text !== 'string') throw new PlatformError('CORRECTION_INPUT_INVALID', 'text');
    const result = guardAutomaticCapture({
      sourceKind: rawInput.sourceKind as CaptureSourceKind,
      text: rawInput.text,
      actor,
    });
    // 捕获拒绝与指令性语句按数据处理并写审计：只留摘要与类型，不留原文。
    deps.auditWithRedaction(result.audit.actorRef, result.audit.action, result.audit.sourceKind, {
      sourceKind: result.audit.sourceKind,
      actorKind: result.audit.actorKind,
      captured: false,
      autoCandidate: false,
      instructionLike: result.audit.instructionLike,
      textDigest: result.audit.textDigest,
      textLength: result.audit.textLength,
      date: result.audit.date,
      reason: result.audit.reason,
    });
    return result;
  };

  const effectView = (principal: Principal, projectId?: string): readonly CorrectionEffectRow[] => {
    // CR02：缺身份拒（非 operator 一律拒）；项目读走服务器真值授权后按项目过滤——
    // 不带项目范围的跨项目整表读 fail-closed 拒绝，不做静默全量。
    if (principal.kind !== 'operator' || typeof principal.actorId !== 'string' || principal.actorId.trim() === '') {
      throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'operator identity required');
    }
    if (projectId === undefined || projectId.trim() === '') {
      throw new PlatformError('CORRECTION_BINDING_REQUIRED', 'project scope required');
    }
    deps.authorizeProjectRead(principal, projectId);
    return ledger.effectView().filter((row) => row.projectId === projectId);
  };

  const slaEvaluate = (principal: Principal, rawInput: unknown): UnclaimedEvaluation => {
    if (!isPlainObject(rawInput)) throw new PlatformError('CORRECTION_INPUT_INVALID');
    // r4：SLA 评估按项目最小范围——缺身份拒；缺项目范围拒；项目读走服务器真值授权后
    // 只评估本项目（跨项目与客户端时间不影响他人项目；重复轮询由台账按 attempt/规则/周期去重）。
    if (principal.kind !== 'operator' || typeof principal.actorId !== 'string' || principal.actorId.trim() === '') {
      throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', 'operator identity required');
    }
    if (typeof rawInput.projectId !== 'string' || rawInput.projectId.trim() === '') {
      throw new PlatformError('CORRECTION_BINDING_REQUIRED', 'project scope required');
    }
    const projectId = requireToken(rawInput.projectId, 'projectId');
    deps.authorizeProjectRead(principal, projectId);
    const now = requireNowParam(rawInput.now);
    // CR04：认领/SLA 服务器真值优先（PG 台账 unclaimedView 持久视图）；内存台账回退账本列表。
    const corrections = (intake.unclaimedView?.()
      ?? ledger.listCorrections().map((record) => ({
        correctionId: record.correctionId,
        projectId: record.projectId,
        createdAt: record.confirmedAt,
        state: record.state,
      }))).filter((correction) => correction.projectId === projectId);
    if (!enabled()) {
      // 开关关闭：提醒/升级暂停，积压仍如实返回，不静默丢弃。
      return intake.evaluateUnclaimed({ corrections, now });
    }
    const evaluation = intake.evaluateUnclaimed({
      corrections,
      slaConfig: rawInput.slaConfig as SlaConfig | undefined,
      now,
    });
    for (const entry of evaluation.audit) {
      deps.auditWithRedaction(principal.kind === 'operator' && typeof principal.actorId === 'string' ? principal.actorId : 'service:platform-control',
        `clinical.${entry.action}`, entry.correctionId, {
          projectId: entry.projectId,
          kind: entry.action === 'correction.unclaimed.escalated' ? 'ESCALATION' : 'REMINDER',
          date: entry.date,
          autoAction: entry.autoAction,
        });
    }
    return evaluation;
  };

  return { preview, confirm, guardCapture, effectView, slaEvaluate };
}
