/** 候选工件来源登记的接线层（DLV-04）：把 Run / Work / 队形 / 复核 / 输入消费的读口拼成来源事实，
 *  装成来源登记服务的依赖，再把路由请求转给 candidate-provenance-routes.ts 的入口。
 *  只做装配与投影，不写库、不做八段判定；取不到的字段一律 null，绝不编造。
 *  装配证据（assembled）、运行期模型选用（modelSelections/modelSelectionVerdict）、终态原因
 *  （finishReason/reasonCode）、尝试序号（attempt）与当前清单摘要（currentManifestDigest）在库中没有数据源，
 *  按 null 给出，让八段如实记为缺项。http.ts 的挂接由后续任务完成。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { PlatformAction, Principal } from '../policy.js';
import type { InputCommit, ReviewRecord, RunRecord, WorkRecord } from '../store.js';
import { workRevisionOf } from '../store.js';
import type { FormationSnapshot } from '../formation-store.js';
import type { ProvenanceSource } from '../delivery/candidate-provenance-model.js';
import {
  createCandidateProvenanceService,
  type CandidateProvenanceView,
} from '../delivery/candidate-provenance-service.js';
import {
  handleCandidateProvenanceRequest,
  type CandidateProvenanceRouteResult,
} from '../delivery/candidate-provenance-routes.js';

/** 消费游标扫描上限：只取 CONSUMED 输入里最大的序号，分页上限按单次运行的常见输入量给足。 */
const INPUT_SCAN_LIMIT = 1000;

/** 终态集合：与 store 的终态口径一致（含 UNKNOWN），用于判定 settled。 */
const TERMINAL_RUN_STATES: readonly string[] = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'];

/** 工厂依赖：库、各来源读口、鉴权与时钟；读口与 PlatformStore 的同名方法同形，可直接传入。 */
export interface CandidateProvenanceWiringDeps {
  db: PgConnection;
  runGet(runId: string): RunRecord | undefined;
  workGet(workId: string): WorkRecord | undefined;
  formationLatestByWork(workId: string): FormationSnapshot | undefined;
  reviewsForRun(runId: string): readonly ReviewRecord[];
  inputs(runId: string, offset: number, limit: number): { items: readonly InputCommit[]; total: number };
  authorize(principal: Principal, action: PlatformAction): void;
  /** C-06：按 Run 归属做带项目/租户范围的 run.read 鉴权；宿主注入（http 层走 service.getRun）。 */
  runScopeAuthorize(principal: Principal, runId: string): void;
  now(): string;
  /** 登记成功后的出口：宿主据此发 knowledge 信号；不传即不发（默认 no-op）。 */
  onRegistered?(input: { runId: string; artifactName: string; actor: string }): void;
}

/** 接线结果：handle 与路由入口同形（未命中返回 null）；register 是宿主登记候选工件的入口；
 *  sourceOf 公开给需要登记的一方取同一份事实。 */
export interface CandidateProvenanceWiring {
  handle(
    method: string,
    segments: readonly string[],
    query: URLSearchParams,
    readJsonBody: () => Promise<unknown>,
    principal: Principal,
  ): CandidateProvenanceRouteResult | null;
  register(runId: string, artifactName: string, actor: string): CandidateProvenanceView;
  sourceOf(runId: string): ProvenanceSource | undefined;
}

/** 修订号文本转数字：缺失、空串与非法数字都按未给处理，不猜默认值。 */
const numberOf = (value: string | undefined): number | null => {
  if (value === undefined || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** 创建接线：服务只构造一次，handle 复用同一个服务实例。
 *  sourceOf 在 Run 不存在时返回 undefined（来源不可用），由服务的 register 抛 RUN_NOT_FOUND。 */
export function createCandidateProvenanceWiring(
  deps: CandidateProvenanceWiringDeps,
): CandidateProvenanceWiring {
  /** 消费游标：已消费输入的最大序号；一条都没有时 null。 */
  const consumedThroughOf = (runId: string): number | null => {
    const page = deps.inputs(runId, 0, INPUT_SCAN_LIMIT);
    let latest: number | null = null;
    for (const item of page.items) {
      if (item.state !== 'CONSUMED') continue;
      if (latest === null || item.sequence > latest) latest = item.sequence;
    }
    return latest;
  };

  /** 来源事实：只填库里有真实数据源的字段，其余按 null。 */
  const sourceOf = (runId: string): ProvenanceSource | undefined => {
    const run = deps.runGet(runId);
    if (run === undefined) return undefined;
    const work = run.workId === null ? undefined : deps.workGet(run.workId);
    const snapshot = run.workId === null ? undefined : deps.formationLatestByWork(run.workId);
    const steps = snapshot === undefined ? null : snapshot.steps;
    const formation =
      snapshot === undefined
        ? null
        : {
            formationId: snapshot.formation.formationId,
            planId: snapshot.formation.planId,
            // 该 Run 实际领取的步骤：按 activeRunId 对上，对不上如实留 null。
            stepId: snapshot.steps.find((step) => step.activeRunId === runId)?.stepId ?? null,
          };
    // 角色贡献修订取队形步骤的输出修订：只有能解析成数字的才算观察到。
    const roleJudgments =
      steps === null
        ? null
        : steps
            .map((step) => ({ roleId: step.roleId, revision: numberOf(step.outputRevision) }))
            .filter((judgment) => judgment.revision !== null);
    const knowledge =
      run.knowledge === undefined
        ? null
        : {
            snapshotDigest: run.knowledge.snapshotDigest,
            records: (run.knowledge.records ?? []).map((record) => ({
              knowledgeId: record.knowledgeId,
              revision: record.revision,
              contentDigest: record.contentDigest,
            })),
          };
    return {
      runId: run.runId,
      workId: run.workId,
      work: work === undefined ? null : { revision: workRevisionOf(work), state: work.state },
      appId: run.appId,
      appVersion: run.appVersion,
      releaseDigest: run.releaseDigest,
      inputDigest: run.inputDigest,
      planDigest: run.planDigest,
      consumedThrough: consumedThroughOf(runId),
      knowledge,
      dispatched: run.dispatchedThrough !== null,
      assembled: null,
      model:
        run.model === null
          ? null
          : {
              provider: run.model.provider,
              model: run.model.model,
              adapter: run.model.adapter,
              catalogDigest: run.model.catalogDigest,
              runtimeBundleDigest: run.model.runtimeBundleDigest,
            },
      modelSelections: null,
      modelSelectionVerdict: null,
      formation,
      formationSteps:
        steps === null
          ? null
          : steps.map((step) => ({
              stepId: step.stepId,
              roleId: step.roleId,
              state: step.state,
              inputRevision: numberOf(step.inputRevision),
              outputRevision: numberOf(step.outputRevision),
              degradedTo: step.degradedTo ?? null,
            })),
      roleJudgments: roleJudgments === null || roleJudgments.length === 0 ? null : roleJudgments,
      settled: TERMINAL_RUN_STATES.includes(run.snapshot.state),
      currentManifestDigest: null,
      reviews: deps.reviewsForRun(runId).map((review) => ({
        state: review.state,
        manifestDigest: review.deliverable?.manifestDigest ?? null,
        reviewer: review.reviewer ?? null,
        // 决定时刻只对已决定（非 REQUESTED）的复核成立。
        decidedAt: review.state === 'REQUESTED' ? null : review.updatedAt,
      })),
      finishReason: null,
      reasonCode: null,
      attempt: null,
      retryOf: null,
    };
  };

  const service = createCandidateProvenanceService({
    db: deps.db,
    sourceOf: (runId) => sourceOf(runId),
    authorize: deps.authorize,
    runScopeAuthorize: deps.runScopeAuthorize,
    now: deps.now,
    ...(deps.onRegistered === undefined ? {} : { onRegistered: deps.onRegistered }),
  });

  return {
    handle: (method, segments, query, readJsonBody, principal) =>
      handleCandidateProvenanceRequest(service, { method, segments, query, readJsonBody, principal }),
    register: (runId, artifactName, actor) => service.register(runId, artifactName, actor),
    sourceOf: (runId) => sourceOf(runId),
  };
}
