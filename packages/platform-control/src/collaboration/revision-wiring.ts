/** EL-04/13 运行时接线：真实队形步骤 Run 终态 → 协作修订链（计划/草稿/贡献/整合/物化/QC），
 *  以及从 PG 权威记录派生工作台六段协作视图输入（同版 revision + sha + attempts）。
 *  生产只用 createProductionRevisionService（PG 仓库/EL-03 回执端口）；不伪造记录/空数组冒充完成。
 *  角色来自冻结队形步骤（服务端受信），QC 岗位与主笔/贡献/整合互斥由 revision-service 强制。
 *  CR06：动作按岗位拆分——整合只整合、复核只 QC、物化只由主笔后续真实回调执行；每步 actor/岗位
 *  取自该 Run 的受信执行记录原值（不重标、不代签、不借发起人/scheduler），缺绑定/缺授权 fail-closed。
 */
import { PlatformError } from '../registry.js';
import type { PgConnection } from '../pg/pg-connection.js';
import { digestCanonical } from '../delivery/final-receipt.js';
import type { ArtifactRecord, RunRecord } from '../store.js';
import type { FormationSnapshot } from '../formation-store.js';
import type { FormationStepAttemptRecord } from '../formation-attempt-store.js';
import type {
  CollabLearningRecord,
  CollabOpinionRecord,
  CollabQcReport,
  CollabReceiptRecord,
  CollabRevisionRecord,
} from './collab-view.js';
import {
  collabRevisionFlowEnabled,
  type AddContributionInput,
  type DecideQcInput,
  type MaterializeInput,
  type OpenQcInput,
  type RevisionPlanInput,
  type RevisionPlanState,
  type RevisionPlanView,
  type SubmitDraftInput,
  type SubmitIntegrationInput,
  type TrustedRoleClaim,
} from './revision-service.js';
import {
  createProductionRevisionService,
  deserializeRevisionPlan,
  type RevisionProductionStore,
} from './revision-production.js';
import {
  createPgExecutionActorResolver,
  requireTrustedExecutionActor,
  type ExecutionActorResolver,
} from './revision-actor.js';

const HEX64 = /^[a-f0-9]{64}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface CollaborationRevisionServiceLike {
  createPlan(input: RevisionPlanInput): RevisionPlanView;
  getPlan(planId: string): RevisionPlanView;
  submitDraft(planId: string, input: SubmitDraftInput): { revision: number; relativePath: string; replayed: boolean };
  addContribution(planId: string, input: AddContributionInput): { contributionId: string };
  submitIntegration(planId: string, input: SubmitIntegrationInput): { revision: number; relativePath: string; replayed: boolean };
  materialize(planId: string, input: MaterializeInput): { revision: number; relativePath: string; replayed: boolean };
  openQc(planId: string, input: OpenQcInput): unknown;
  decideQc(planId: string, input: DecideQcInput): { state: string; replayed: boolean };
}

export interface CollaborationWiringDeps {
  store: RevisionProductionStore;
  revisionService?: CollaborationRevisionServiceLike;
  now?: () => string;
  uuid?: () => string;
  artifactsOf?: (runId: string) => readonly ArtifactRecord[];
  env?: NodeJS.ProcessEnv;
  /** 受信执行主体解析器；缺省从 store.db 的受信持久记录解析，无权威一律拒绝。 */
  executionActorOf?: ExecutionActorResolver;
  /** K11：复核 Run 的独立受保护执行判词解析器（独立于 plan 快照/回执/模型自报 findings，禁循环自证）；
   *  缺省/返回 null/actor 不符 → 绝不签发/批准并抛出（交服务层审计、可恢复扣留），fail-closed。 */
  qcVerdictOf?: QcVerdictResolver;
}

/** K11 QC 判词输入证据（非 plan 输出、非模型自报 findings：不得复用 payload.qcVerdict、decideQc 产物
 *  或 Run findings；必须来自独立受保护执行判词记录，且 actorId 强制等于受信执行绑定主体）。 */
export interface QcVerdictEvidence {
  decision: 'approve' | 'request_revision';
  targetRevision: number;
  targetSha256: string;
  targetReceiptId: string;
  /** 必填：唯一判词执行主体，必须等于受信执行绑定主体（= qcClaim.actorId）。 */
  actorId: string;
  /** 受保护判词记录绑定的运行/计划/复核轮次；给出时必须与本次查询逐项一致。 */
  runId?: string;
  planId?: string;
  reviewAttemptId?: string;
  reasonCode?: string;
  summary?: string;
}

export interface QcVerdictQuery {
  runId: string;
  formationId: string;
  stepId: string;
  attempt: number;
  roleId: string;
  actorId: string;
  planId: string;
  reviewAttemptId: string;
  targetRevision: number;
  targetSha256: string;
  targetReceiptId: string;
}

export type QcVerdictResolver = (query: QcVerdictQuery) => QcVerdictEvidence | null;

/** K11 独立受保护 QC 判词审计动作：必须由真实执行授权写端在绑定执行主体与 Run 执行的同一服务端事务内
 *  写入（本文件不自造写端；缺记录/多条/字段不符/主体不符一律 null → fail-closed）。 */
export const QC_VERDICT_AUDIT_ACTION = 'FORMATION_STEP_QC_VERDICT';

const textOf = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' && value.length <= 4096 ? value : null;

/** 生产解析器：只读该复核 Run 的专用受保护判词审计（绝不读 findings/plan/回执/模型输出）。 */
export function createPgQcVerdictResolver(db: PgConnection): QcVerdictResolver {
  return (query) => {
    const runId = textOf(query?.runId);
    const formationId = textOf(query?.formationId);
    const stepId = textOf(query?.stepId);
    const roleId = textOf(query?.roleId);
    const actorId = textOf(query?.actorId);
    const planId = textOf(query?.planId);
    const reviewAttemptId = textOf(query?.reviewAttemptId);
    const targetReceiptId = textOf(query?.targetReceiptId);
    if (runId === null || formationId === null || stepId === null || roleId === null || actorId === null
      || planId === null || reviewAttemptId === null || targetReceiptId === null
      || !Number.isSafeInteger(query.attempt) || query.attempt < 1
      || !Number.isSafeInteger(query.targetRevision) || query.targetRevision < 1
      || typeof query.targetSha256 !== 'string' || !HEX64.test(query.targetSha256.toLowerCase())) return null;
    const rows = db.prepare(
      `SELECT actor, details FROM audit_events WHERE target=? AND action='${QC_VERDICT_AUDIT_ACTION}' ORDER BY sequence ASC LIMIT 2`,
    ).all(runId) as Array<Record<string, unknown>>;
    if (rows.length !== 1) return null;
    const actor = textOf(rows[0].actor);
    if (actor === null || actor.startsWith('step:')) return null;
    let details: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(String(rows[0].details));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      details = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
    const decision = details.decision;
    if (decision !== 'approve' && decision !== 'request_revision') return null;
    const authorizedPrincipalId = textOf(details.authorizedPrincipalId);
    const authorizationRef = textOf(details.authorizationRef);
    const authorizedAt = textOf(details.authorizedAt);
    if (authorizedPrincipalId === null || authorizedPrincipalId !== actor || authorizationRef === null
      || authorizedAt === null || Number.isNaN(Date.parse(authorizedAt))) return null;
    if (
      details.runId !== runId
      || details.formationId !== formationId
      || details.stepId !== stepId
      || typeof details.attempt !== 'number'
      || !Number.isSafeInteger(details.attempt)
      || details.attempt !== query.attempt
      || details.roleId !== roleId
      || details.planId !== planId
      || details.reviewAttemptId !== reviewAttemptId
      || typeof details.targetRevision !== 'number'
      || !Number.isSafeInteger(details.targetRevision)
      || details.targetRevision !== query.targetRevision
      || typeof details.targetSha256 !== 'string'
      || details.targetSha256.toLowerCase() !== query.targetSha256.toLowerCase()
      || details.targetReceiptId !== targetReceiptId
      || actor !== actorId
    ) return null;
    const reasonCode = textOf(details.reasonCode);
    const summary = typeof details.summary === 'string' && details.summary.trim() !== '' ? details.summary : undefined;
    return {
      decision,
      targetRevision: query.targetRevision,
      targetSha256: query.targetSha256.toLowerCase(),
      targetReceiptId,
      actorId: actor,
      runId,
      planId,
      reviewAttemptId,
      ...(reasonCode === null ? {} : { reasonCode }),
      ...(summary === undefined ? {} : { summary }),
    };
  };
}

export interface WiringRunArtifact {
  name: string;
  sha256: string;
  sizeBytes: number;
  mediaType: string;
  relativePath: string;
}

const hexOrDigest = (value: unknown, fallbackKey: string): string => {
  if (typeof value === 'string' && HEX64.test(value.toLowerCase())) return value.toLowerCase();
  return digestCanonical({ [fallbackKey]: value ?? null });
};

const safeFileName = (name: string): string => {
  const base = name.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[^A-Za-z0-9]+/, '');
  return SAFE_SEGMENT.test(cleaned) ? cleaned : 'dvp.xlsx';
};

export const collaborationPlanIdOf = (formationId: string): string => `collab-plan-${formationId}`;
export const collaborationReviewAttemptIdOf = (formationId: string): string => `attempt-${formationId}`;
export const collaborationArtifactIdOf = (formation: Pick<FormationSnapshot['formation'], 'workId' | 'scenarioId'>): string =>
  `${formation.workId}:${formation.scenarioId}`;

const artifactOf = (
  artifacts: readonly ArtifactRecord[],
  preferredNames: readonly string[] = [],
): WiringRunArtifact | null => {
  const valid = artifacts.filter((item) => typeof item.digest === 'string' && HEX64.test(item.digest.toLowerCase()));
  if (valid.length === 0) return null;
  const preferred = valid.find((item) => preferredNames.some((name) => item.name === name || item.name.includes(name)));
  const chosen = preferred ?? valid[0];
  const fileName = safeFileName(chosen.name);
  return {
    name: chosen.name,
    sha256: chosen.digest.toLowerCase(),
    sizeBytes: Number.isSafeInteger(chosen.bytes) && chosen.bytes >= 0 ? chosen.bytes : 0,
    mediaType: chosen.mediaType ?? 'application/octet-stream',
    relativePath: `workspace/${safeFileName(chosen.name)}`,
  };
};

const rolesOfFormation = (formation: FormationSnapshot): {
  lead: FormationSnapshot['steps'][number];
  contributions: FormationSnapshot['steps'];
  integration: FormationSnapshot['steps'][number];
  review: FormationSnapshot['steps'][number];
} | null => {
  const lead = formation.steps.find((step) => step.kind === 'lead');
  const contributions = formation.steps.filter((step) => step.kind === 'contribution');
  const integration = formation.steps.find((step) => step.kind === 'integration');
  const review = formation.steps.find((step) => step.kind === 'review');
  if (!lead || !integration || !review || contributions.length === 0) return null;
  return { lead, contributions, integration, review };
};

/** K15/K16：协作形态判据（与建计划同源 rolesOfFormation，取服务端队形快照，不接受模型/调度输入）：
 *  只有具备 lead/contribution/integration/review 的协作队形才需要修订计划；普通无计划队形不受复核门影响。
 *  K16：协作形态下实际参与贡献/整合/复核的步骤缺计划同用该判据拒绝；非参与普通步骤保持兼容不误拦。 */
export function requiresCollaborationPlan(formation: FormationSnapshot): boolean {
  return rolesOfFormation(formation) !== null;
}

export interface EnsurePlanInput {
  formation: FormationSnapshot;
  leadRun: RunRecord;
  projectId: string;
  tenantId: string;
  regionId: string;
}

export interface StepTerminalWiringInput {
  formation: FormationSnapshot;
  run: RunRecord;
  attempt: FormationStepAttemptRecord;
  outcome: 'DONE' | 'FAILED' | 'UNKNOWN' | 'CANCELLED';
  projectId: string;
  tenantId: string;
  regionId: string;
  artifact?: WiringRunArtifact | null;
}

export interface StepTerminalWiringResult {
  action: 'IGNORED' | 'DRAFTED' | 'CONTRIBUTED' | 'INTEGRATED' | 'MATERIALIZED' | 'QC_DECIDED' | 'DISABLED';
  planId: string;
  revision?: number;
  /** K9：本次回调后协作态所需的下一步真实调度（LEAD=主笔续作物化，REVIEW=新物化轮次独立复核）；
   *  服务层据此在队形结算前受控重开对应步骤；重复/迟到/取消/终态或物化未完成时不给出。 */
  continuation?: 'LEAD' | 'REVIEW';
}

function planNotFoundOnly(error: unknown): boolean {
  return error instanceof PlatformError
    && error.code === 'FINAL_RECEIPT_INVALID'
    && /plan not found/.test(error.message ?? '');
}

export type ReviewReadyBlockReason = 'WIRING_MISSING' | 'PLAN_MISSING';

/** K14/K15：协作修订复核就绪判定（生产服务层与接线层共用，避免两份 plan-not-found 口径漂移）。
 *  未启用/非复核步骤返回 undefined（兼容放行）；开关开且为协作形态 review 时，缺 wiring 或缺计划
 *  返回 false 并回报阻塞原因（不视为普通成功、不静默放行）；普通无计划队形不受影响；已有计划
 *  仍须 MATERIALIZED 且存在当前物化目标；非 plan-not-found 的异常原样抛出，不吞错。 */
export function reviewReadyDecisionOf(input: {
  enabled: boolean;
  stepKindOf: () => string | undefined;
  /** 与建计划同源的协作形态判据（requiresCollaborationPlan）；false=普通无计划队形兼容。 */
  requiresPlan: boolean;
  /** wiring 是否可用（开关开但存储缺 db/transaction/EL-03 端口时为 false）；缺省 true。 */
  wiringAvailable?: boolean;
  getPlan: () => RevisionPlanView;
  /** 协作形态缺 wiring/计划被拦时回调（服务层据此留审计）；普通无计划队形不回调。 */
  onBlocked?: (reason: ReviewReadyBlockReason) => void;
}): boolean | undefined {
  if (!input.enabled) return undefined;
  if (input.stepKindOf() !== 'review') return undefined;
  if (input.wiringAvailable === false) {
    if (!input.requiresPlan) return undefined;
    input.onBlocked?.('WIRING_MISSING');
    return false;
  }
  let plan: RevisionPlanView;
  try {
    plan = input.getPlan();
  } catch (error) {
    if (!planNotFoundOnly(error)) throw error;
    if (!input.requiresPlan) return undefined;
    input.onBlocked?.('PLAN_MISSING');
    return false;
  }
  return plan.state === 'MATERIALIZED' && plan.materialized.at(-1) !== undefined;
}

/** 运行时接线：所有写都落到 revision-service（生产即 PG 仓库 + EL-03 回执端口）。 */
export function createCollaborationRevisionWiring(deps: CollaborationWiringDeps) {
  const service: CollaborationRevisionServiceLike = deps.revisionService ?? createProductionRevisionService({
    store: deps.store,
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(deps.uuid !== undefined ? { uuid: deps.uuid } : {}),
  });
  const artifactsOf = (runId: string): readonly ArtifactRecord[] =>
    deps.artifactsOf?.(runId)
    ?? ((deps.store as unknown as { artifacts?: (id: string) => ArtifactRecord[] }).artifacts?.(runId) ?? []);
  const storeDb = (deps.store as unknown as { db?: PgConnection }).db;
  const executionActorOf: ExecutionActorResolver | undefined = deps.executionActorOf
    ?? (storeDb !== undefined ? createPgExecutionActorResolver(storeDb) : undefined);
  const enabled = (): boolean => collabRevisionFlowEnabled(deps.env ?? process.env);

  const ensurePlanForLeadRun = (input: EnsurePlanInput): { planId: string; created: boolean } => {
    const planId = collaborationPlanIdOf(input.formation.formation.formationId);
    try {
      service.getPlan(planId);
      return { planId, created: false };
    } catch (error) {
      if (!planNotFoundOnly(error)) throw error;
    }
    const roles = rolesOfFormation(input.formation);
    if (roles === null) return { planId, created: false };
    const run = input.leadRun;
    const snapshotDigest = hexOrDigest(run.knowledge?.snapshotDigest, 'snapshotDigest');
    const modelId = (run.model as unknown as { model?: string; provider?: string } | null)?.model
      ?? (run.model as unknown as { provider?: string } | null)?.provider
      ?? 'server';
    const planInput: RevisionPlanInput = {
      planId,
      scope: {
        orgId: input.tenantId,
        regionId: input.regionId,
        projectId: input.projectId,
        sceneId: input.formation.formation.scenarioId,
        formationVersion: String(input.formation.formation.planRevision),
      },
      tenantId: input.tenantId,
      projectId: input.projectId,
      artifactId: collaborationArtifactIdOf(input.formation.formation),
      formationId: input.formation.formation.formationId,
      reviewAttemptId: collaborationReviewAttemptIdOf(input.formation.formation.formationId),
      producerRunId: run.runId,
      modelId,
      roles: {
        leadRoleId: roles.lead.roleId,
        integratorRoleId: roles.integration.roleId,
        qcRoleId: roles.review.roleId,
        contributorRoleIds: [...new Set(roles.contributions.map((step) => step.roleId))],
        projectOwnerRoleId: 'project-owner',
      },
      snapshotDigest,
      digests: {
        guidance: hexOrDigest(run.releaseDigest, 'guidance'),
        knowledgeManifest: snapshotDigest,
        input: hexOrDigest(run.inputDigest, 'input'),
      },
    };
    service.createPlan(planInput);
    return { planId, created: true };
  };

  const onStepRunTerminal = (input: StepTerminalWiringInput): StepTerminalWiringResult => {
    const planId = collaborationPlanIdOf(input.formation.formation.formationId);
    if (!enabled()) return { action: 'DISABLED', planId };
    const step = input.formation.steps.find((item) => item.stepId === input.attempt.stepId);
    if (step === undefined) return { action: 'IGNORED', planId };
    // CR06：actor 与岗位逐动作取自该步骤 Run 的受信执行记录（run→attempt→formation/step/role→work/project→
    // knowledge 租户→专用执行绑定审计）；岗位原样回传 execution.roleId，绝不按调用点重标为主笔/整合/QC，
    // 也不得用步骤名合成 `step:<id>`、请求入参、模型自报、发起人或 scheduler 顶替；缺记录/缺授权一律拒绝。
    const claimOf = (): TrustedRoleClaim => {
      const execution = requireTrustedExecutionActor(executionActorOf, {
        runId: input.run.runId,
        formationId: input.formation.formation.formationId,
        stepId: step.stepId,
        attempt: input.attempt.attempt,
        roleId: step.roleId,
        tenantId: input.tenantId,
        projectId: input.projectId,
        regionId: input.regionId,
      });
      const authorizationRef = typeof execution.authorizationRef === 'string' ? execution.authorizationRef.trim() : '';
      if (authorizationRef === '') {
        throw new PlatformError('COLLAB_EXECUTION_IDENTITY_MISSING', `run=${input.run.runId} authorization-missing`);
      }
      return { actorId: execution.actorId, roleId: execution.roleId, trustedSource: 'server' };
    };
    const artifact = input.artifact ?? artifactOf(artifactsOf(input.run.runId));
    const keyBase = `step:${input.formation.formation.formationId}:${step.stepId}:${input.attempt.attempt}`;
    if (step.kind === 'lead') {
      if (input.outcome !== 'DONE') return { action: 'IGNORED', planId };
      ensurePlanForLeadRun({
        formation: input.formation,
        leadRun: input.run,
        projectId: input.projectId,
        tenantId: input.tenantId,
        regionId: input.regionId,
      });
      let plan: RevisionPlanView;
      try {
        plan = service.getPlan(planId);
      } catch (error) {
        if (!planNotFoundOnly(error)) throw error;
        // K16：普通无计划队形（不满足协作形态判据）主笔终态缺计划保持 IGNORED 兼容，不误拦；
        // 协作形态主笔应由 ensurePlanForLeadRun 建出计划，仍缺计划则显式拒绝、不静默。
        if (!requiresCollaborationPlan(input.formation)) return { action: 'IGNORED', planId };
        throw new PlatformError('COLLAB_REVISION_PLAN_MISSING', `run=${input.run.runId} plan=${planId}`);
      }
      if (plan.state === 'FROZEN') {
        if (artifact === null) throw new PlatformError('COLLAB_REVISION_PREREQUISITE_MISSING', 'artifact:lead');
        const result = service.submitDraft(planId, {
          ...claimOf(),
          idempotencyKey: `${keyBase}:draft`,
          relativePath: `workspace/${input.run.runId}/artifacts/${safeFileName(artifact.name)}`,
          sha256: artifact.sha256,
          sizeBytes: artifact.sizeBytes,
          mediaType: artifact.mediaType,
        });
        return { action: 'DRAFTED', planId, revision: result.revision };
      }
      // CR06 物化退回真实主笔：只在整合完成或 QC 退回后，由主笔后续 attempt 的真实回调（Run 与创建计划的
      // producerRunId 不同）以自身受信执行记录物化；整合/复核步骤不得代主笔物化，旧草稿回调重放不触发。
      if ((plan.state === 'INTEGRATED' || plan.state === 'REVISE') && input.run.runId !== plan.producerRunId) {
        if (artifact === null) throw new PlatformError('COLLAB_REVISION_PREREQUISITE_MISSING', 'artifact:revision');
        const materialized = service.materialize(planId, {
          ...claimOf(),
          idempotencyKey: `${keyBase}:materialize`,
          artifact: {
            sha256: artifact.sha256,
            sizeBytes: artifact.sizeBytes,
            mediaType: artifact.mediaType,
            fileName: safeFileName(artifact.name),
          },
        });
        const current = service.getPlan(planId);
        // 新物化轮次完成且复核步骤上轮已结算（DONE=显式退回判词成功跑完 / FAILED=技术失败）时，
        // 才请求重开独立复核；首轮物化时复核仍是 PENDING，不重复重开。
        const reviewSettled = input.formation.steps.some((item) => item.kind === 'review'
          && (item.state === 'DONE' || item.state === 'FAILED'));
        return {
          action: 'MATERIALIZED',
          planId,
          revision: materialized.revision,
          ...(current.state === 'MATERIALIZED' && reviewSettled ? { continuation: 'REVIEW' as const } : {}),
        };
      }
      return { action: 'IGNORED', planId };
    }
    let plan: RevisionPlanView;
    try {
      plan = service.getPlan(planId);
    } catch (error) {
      if (!planNotFoundOnly(error)) throw error;
      // K16：协作形态（同建计划判据）下实际参与贡献/整合/复核的步骤缺计划不得静默 IGNORED（不得当作
      // 普通成功）；显式抛错交服务层审计/扣留。非参与普通步骤（不满足协作形态判据）保持 IGNORED 兼容。
      if (requiresCollaborationPlan(input.formation)
        && (step.kind === 'contribution' || step.kind === 'integration' || step.kind === 'review')) {
        throw new PlatformError('COLLAB_REVISION_PLAN_MISSING', `run=${input.run.runId} plan=${planId}`);
      }
      return { action: 'IGNORED', planId };
    }
    if (step.kind === 'contribution') {
      if (input.outcome !== 'DONE') return { action: 'IGNORED', planId };
      const draft = plan.draft;
      if (draft === null) throw new PlatformError('FINAL_RECEIPT_INVALID', 'contribution:draft-missing');
      service.addContribution(planId, {
        ...claimOf(),
        idempotencyKey: `${keyBase}:contribution`,
        artifactRevision: draft.revision,
        artifactSha256: draft.sha256,
        reasonCode: 'STEP_DONE',
        comment: artifact === null
          ? `step ${step.stepId} completed without artifact digest`
          : `step ${step.stepId} artifact ${artifact.sha256}`,
      });
      return { action: 'CONTRIBUTED', planId };
    }
    if (step.kind === 'integration') {
      if (input.outcome !== 'DONE') return { action: 'IGNORED', planId };
      if (artifact === null) throw new PlatformError('COLLAB_REVISION_PREREQUISITE_MISSING', 'artifact:integration');
      const pending = plan.contributions.filter((item) => item.decision === null);
      // 幂等重放：待处置为空时同键同内容重放由 service 先 replay 返回原结果；新键若仍回填已决策列表
      // 会被 service 以 decisions.already-decided 拒绝（不重复铸出整合修订）。
      const decisions = pending.length > 0
        ? pending.map((item) => ({
          contributionId: item.contributionId,
          decision: 'accept' as const,
          reasonCode: 'STEP_INTEGRATED',
        }))
        : (plan.integrations.at(-1)?.decisions ?? []).map((item) => ({ ...item }));
      const fileName = safeFileName(artifact.name);
      // 整合步骤只整合（CR06）：不得替主笔物化；物化由主笔后续真实回调完成。
      const integrated = service.submitIntegration(planId, {
        ...claimOf(),
        idempotencyKey: `${keyBase}:integration`,
        artifact: { sha256: artifact.sha256, sizeBytes: artifact.sizeBytes, mediaType: artifact.mediaType, fileName },
        decisions,
      });
      const current = service.getPlan(planId);
      // K9：整合已完成但尚未物化 → 需真实主笔续作；已物化/已批准的重放不请求重开。
      return {
        action: 'INTEGRATED',
        planId,
        revision: integrated.revision,
        ...(current.state === 'INTEGRATED' ? { continuation: 'LEAD' as const } : {}),
      };
    }
    if (step.kind === 'review') {
      // 复核步骤只做独立 QC（CR06）：不在退回态替主笔物化，只对当前 MATERIALIZED 件开启并判定 QC。
      // K10：技术成功（Run SUCCEEDED/DONE）不等于批准；技术失败（FAILED/UNKNOWN/CANCELLED）也不等于
      // 业务退回。只有显式受信判词（与当前 target/revision/sha/receipt 逐项一致、由独立受信执行主体
      // 提交）才驱动 approve/request_revision；缺判词或来源不可信一律拒绝，绝不猜测或循环自证。
      // K12：先判计划是否仍等本次复核（已批准/已退回/未物化等终态或迟到回调不误扣、不误抛）；
      // 只有当前 MATERIALIZED 待判的复核 Run 技术失败/未知/取消才不默许终结、不算业务退回，
      // 抛出交服务层审计并扣留为可恢复 UNKNOWN（可按证据受控恢复重试）。
      if (plan.state !== 'MATERIALIZED') return { action: 'IGNORED', planId };
      const target = plan.materialized.at(-1);
      if (target === undefined) return { action: 'IGNORED', planId };
      if (input.outcome !== 'DONE') {
        throw new PlatformError('COLLAB_REVIEW_TECHNICAL_FAILURE', `run=${input.run.runId} outcome=${input.outcome}`);
      }
      const qcClaim = claimOf();
      // K11/CR01：缺独立受保护判词端口即拒绝（可恢复：计划保持 MATERIALIZED，补齐端口后可重试）。
      if (deps.qcVerdictOf === undefined) {
        throw new PlatformError('COLLAB_QC_VERDICT_PORT_MISSING', `run=${input.run.runId}`);
      }
      const verdict = deps.qcVerdictOf({
        runId: input.run.runId,
        formationId: input.formation.formation.formationId,
        stepId: step.stepId,
        attempt: input.attempt.attempt,
        roleId: qcClaim.roleId,
        actorId: qcClaim.actorId,
        planId,
        reviewAttemptId: plan.reviewAttemptId,
        targetRevision: target.revision,
        targetSha256: target.sha256,
        targetReceiptId: target.receipt.receiptId,
      });
      if (verdict === null) {
        throw new PlatformError('COLLAB_QC_VERDICT_MISSING', `run=${input.run.runId}`);
      }
      if (
        (verdict.decision !== 'approve' && verdict.decision !== 'request_revision')
        || verdict.targetRevision !== target.revision
        || typeof verdict.targetSha256 !== 'string'
        || verdict.targetSha256.toLowerCase() !== target.sha256
        || verdict.targetReceiptId !== target.receipt.receiptId
        || typeof verdict.actorId !== 'string'
        || verdict.actorId.trim() === ''
        || verdict.actorId !== qcClaim.actorId
        || (verdict.runId !== undefined && verdict.runId !== input.run.runId)
        || (verdict.planId !== undefined && verdict.planId !== planId)
        || (verdict.reviewAttemptId !== undefined && verdict.reviewAttemptId !== plan.reviewAttemptId)
      ) {
        throw new PlatformError('COLLAB_QC_VERDICT_INVALID', `run=${input.run.runId}`);
      }
      service.openQc(planId, {
        ...qcClaim,
        targetRevision: target.revision,
        targetSha256: target.sha256,
        targetReceiptId: target.receipt.receiptId,
      });
      const verdictReason = typeof verdict.reasonCode === 'string' && verdict.reasonCode.trim() !== ''
        ? verdict.reasonCode.trim().slice(0, 120)
        : (verdict.decision === 'approve' ? 'QC_APPROVED' : 'QC_REVISION_REQUESTED');
      service.decideQc(planId, {
        ...qcClaim,
        idempotencyKey: `${keyBase}:qc`,
        decision: verdict.decision,
        reasonCode: verdictReason,
        summary: verdict.summary ?? `step ${step.stepId} verdict ${verdict.decision}`,
      });
      const current = service.getPlan(planId);
      return {
        action: 'QC_DECIDED',
        planId,
        revision: target.revision,
        ...(current.state === 'REVISE' ? { continuation: 'LEAD' as const } : {}),
      };
    }
    return { action: 'IGNORED', planId };
  };

  return {
    service,
    enabled,
    ensurePlanForLeadRun,
    onStepRunTerminal,
    artifactOfRun: (runId: string): WiringRunArtifact | null => artifactOf(artifactsOf(runId)),
  };
}

export type CollaborationRevisionWiring = ReturnType<typeof createCollaborationRevisionWiring>;

/** 由已持久化计划快照派生协作侧栏六段输入（只读、不本地填空伪造）。
 *  计划快照不含学习态事实；学习态来源未接线时一律为 undefined（不可用），不得以 [] 冒充「已查无记录」。 */
export function collabRecordsOfPlan(plan: RevisionPlanState): {
  revisions: CollabRevisionRecord[];
  opinions: CollabOpinionRecord[];
  qcReports: CollabQcReport[];
  learningStates: CollabLearningRecord[] | undefined;
} {
  const revisions: CollabRevisionRecord[] = [];
  const pushRevision = (revision: number, sha256: string, receiptId: string, createdAt: string, revokedReason: string | null | undefined, stateHint: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED'): void => {
    if (!Number.isSafeInteger(revision) || revision < 1 || !HEX64.test(sha256)) return;
    revisions.push({
      revision,
      artifactId: plan.artifactId,
      sha256,
      state: stateHint,
      createdAt,
      ...(revokedReason ? { revokedReason } : {}),
    });
  };
  // 草稿按真实有效状态展示：回执自身状态优先；attempt 已接管替代时草稿不再是有效件（SUPERSEDED），
  // 不再恒为 ACTIVE。
  if (plan.draft !== null) {
    const draftReceipt = plan.draft.receipt;
    const effectiveState: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED' = draftReceipt.state !== 'ACTIVE'
      ? draftReceipt.state
      : (plan.supersededByAttemptId !== null ? 'SUPERSEDED' : 'ACTIVE');
    const effectiveReason = draftReceipt.revokedReason
      ?? (plan.supersededByAttemptId !== null ? `attempt-superseded:${plan.supersededByAttemptId}` : null);
    pushRevision(plan.draft.revision, plan.draft.sha256, draftReceipt.receiptId, plan.draft.submittedAt, effectiveReason, effectiveState);
  }
  for (const record of plan.integrations) {
    pushRevision(record.revision, record.sha256, record.receipt.receiptId, record.submittedAt, record.receipt.revokedReason, record.receipt.state);
  }
  for (const record of plan.materialized) {
    pushRevision(record.revision, record.sha256, record.receipt.receiptId, record.materializedAt, record.receipt.revokedReason, record.receipt.state);
  }
  const byRevision = new Map<number, CollabRevisionRecord>();
  for (const item of revisions) byRevision.set(item.revision, item);
  const opinions: CollabOpinionRecord[] = plan.contributions.map((item) => ({
    opinionId: item.contributionId,
    roleId: item.roleId,
    trustedSource: 'server',
    citedRevision: item.artifactRevision,
    citedSha256: item.artifactSha256,
    at: item.submittedAt,
    disposition: item.decision ?? 'defer',
    dispositionReason: item.decisionReasonCode ?? 'PENDING_INTEGRATION',
  }));
  const qcReports: CollabQcReport[] = plan.qcDecisions.map((item) => ({
    qcId: item.receipt.receiptId,
    revision: item.targetRevision,
    sha256: item.targetSha256,
    outcome: item.decision === 'approve' ? 'APPROVED' : 'REVISE',
    at: item.decidedAt,
    reviewerRoleId: plan.roles.qcRoleId,
    trustedSource: 'server',
  }));
  return {
    revisions: [...byRevision.values()].sort((a, b) => a.revision - b.revision),
    opinions,
    qcReports,
    learningStates: undefined,
  };
}

/** 生产只读侧栏读取：按 run→formation_step_attempts→review_attempts 定位同版计划快照。
 *  生产尚无学习态权威查询源：learningStates 恒为 undefined（来源不可用），不伪造 [] 真空。 */
export function readRunCollaborationRecords(db: PgConnection, runId: string): {
  revisions: CollabRevisionRecord[];
  opinions: CollabOpinionRecord[];
  qcReports: CollabQcReport[];
  learningStates: CollabLearningRecord[] | undefined;
  receipts: CollabReceiptRecord[];
} {
  const empty: ReturnType<typeof readRunCollaborationRecords> = {
    revisions: [], opinions: [], qcReports: [], learningStates: undefined, receipts: [],
  };
  const row = db.prepare(
    `SELECT cr.payload AS payload, cr.attempt_id AS attempt_id
       FROM collaboration_revisions cr
       JOIN review_attempts ra ON ra.attempt_id=cr.attempt_id
      WHERE ra.formation_id IN (SELECT formation_id FROM formation_step_attempts WHERE run_id=?)
      ORDER BY cr.created_at DESC, cr.revision DESC LIMIT 1`,
  ).get(runId) as { payload?: string; attempt_id?: string } | undefined;
  if (row === undefined || typeof row.payload !== 'string') return empty;
  const plan = deserializeRevisionPlan(row.payload);
  if (plan === null) throw new PlatformError('COLLAB_VIEW_INVALID', 'collaboration snapshot corrupted');
  const derived = collabRecordsOfPlan(plan);
  const latestMaterialized = plan.materialized.at(-1);
  const receiptRows = db.prepare(
    `SELECT receipt_id, receipt_type, revision, artifact_id, state, terminal_state, created_at, artifact_sha256, payload, revoked_reason
       FROM delivery_final_receipts WHERE review_attempt_id=? ORDER BY revision ASC, created_at ASC`,
  ).all(row.attempt_id ?? plan.reviewAttemptId) as Array<Record<string, unknown>>;
  const receipts: CollabReceiptRecord[] = receiptRows.map((receipt) => {
    let producer: CollabReceiptRecord['producer'];
    let eligibility: CollabReceiptRecord['eligibility'];
    try {
      const body = JSON.parse(String(receipt.payload)) as { producer?: { roleId?: string; trustedSource?: string }; eligibility?: { state?: string } };
      producer = body.producer;
      eligibility = body.eligibility;
    } catch {
      throw new PlatformError('COLLAB_VIEW_INVALID', 'receipt payload corrupted');
    }
    const sha = String(receipt.artifact_sha256).toLowerCase();
    const type = String(receipt.receipt_type) as CollabReceiptRecord['receiptType'];
    // AP 为 final 分配的接收版本号（如 5）在视图中归一到被评审的文档修订（同 sha 的最新物化修订），
    // 保证「同版」比较按确切内容修订核对；回执 id/状态/摘要全部原样来自权威表。
    const projectedRevision = type === 'final' && latestMaterialized !== undefined && latestMaterialized.sha256 === sha
      ? latestMaterialized.revision
      : Number(receipt.revision);
    return {
      receiptId: String(receipt.receipt_id),
      receiptType: type,
      revision: projectedRevision,
      artifactId: String(receipt.artifact_id),
      state: String(receipt.state) as CollabReceiptRecord['state'],
      terminalState: String(receipt.terminal_state) as CollabReceiptRecord['terminalState'],
      createdAt: String(receipt.created_at),
      artifact: { sha256: sha },
      ...(producer !== undefined ? { producer } : {}),
      ...(eligibility !== undefined ? { eligibility } : {}),
      ...(receipt.revoked_reason !== null && receipt.revoked_reason !== undefined ? { revokedReason: String(receipt.revoked_reason) } : {}),
    };
  });
  return { ...derived, receipts };
}

/** HTTP 挂接用：按 runId 从权威表装配协作侧栏 sources；db 缺席或生产尚无学习态权威查询源时
 *  学习态回调返回 undefined（来源不可用）；只有显式提供已查询记录（含 []）时才表示来源可用。 */
export function runCollabSourcesOf(
  db: PgConnection | undefined,
  runId: string,
): {
  revisionsOf: () => readonly CollabRevisionRecord[];
  opinionsOf: () => readonly CollabOpinionRecord[];
  qcReportsOf: () => readonly CollabQcReport[];
  learningStatesOf: () => readonly CollabLearningRecord[] | undefined;
  receiptsOf: () => readonly CollabReceiptRecord[];
} {
  if (db === undefined) {
    return {
      revisionsOf: () => [], opinionsOf: () => [], qcReportsOf: () => [],
      learningStatesOf: () => undefined, receiptsOf: () => [],
    };
  }
  let cached: ReturnType<typeof readRunCollaborationRecords> | undefined;
  const load = () => {
    cached ??= readRunCollaborationRecords(db, runId);
    return cached;
  };
  return {
    revisionsOf: () => load().revisions,
    opinionsOf: () => load().opinions,
    qcReportsOf: () => load().qcReports,
    learningStatesOf: () => load().learningStates,
    receiptsOf: () => load().receipts,
  };
}
