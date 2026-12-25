/** 候选工件来源登记服务（DLV-04）：按 runId + 工件名登记八段来源与逐段完备度，可按候选重建来源链，
 *  并判定「依赖该证据的放行遇缺项不授予」。
 *
 *  只依赖注入的最小端口（库、来源事实、鉴权与时钟），不持 PlatformStore：取数由挂接层在 sourceOf 里完成，
 *  本模块只做八段判定与存取。register 是内部调用、不做鉴权；两个读方法先过 authorize('run.read')，
 *  再经 runScopeAuthorize 按 Run 归属核对项目/租户范围（C-06）。
 *  视图只给八段各自的状态、原因与原始事实，不给任何总体结论字段。
 *  http.ts 与 service.ts 的挂接由后续任务完成。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import type { PlatformAction, Principal } from '../policy.js';
import {
  PROVENANCE_SEGMENTS,
  buildProvenance,
  provenanceGate,
  type ProvenanceCompleteness,
  type ProvenanceGateResult,
  type ProvenanceRecord,
  type ProvenanceSegment,
  type ProvenanceSegmentName,
  type ProvenanceSource,
} from './candidate-provenance-model.js';
import { openCandidateProvenanceStore, type CandidateProvenanceStore } from './candidate-provenance-store.js';

/** 候选工件来源登记的视图：八段、逐段完备度与登记信息，无总体放行结论。 */
export interface CandidateProvenanceView {
  runId: string;
  artifactName: string;
  segments: Record<ProvenanceSegmentName, ProvenanceSegment>;
  completeness: ProvenanceCompleteness;
  revision: number;
  registeredBy: string;
  registeredAt: string;
}

/** 服务的依赖：库、来源事实、鉴权与时钟，由调用方注入。 */
export interface CandidateProvenanceServiceDeps {
  db: PgConnection;
  /** 某次运行的原始来源事实：取不到（无此运行）返回 null 或 undefined。 */
  sourceOf(runId: string): ProvenanceSource | null | undefined;
  authorize(principal: Principal, action: PlatformAction): void;
  /** C-06：按 Run 归属做带项目/租户范围的 run.read 鉴权（解析 Run 并核对其可见性）；
   *  Run 不存在或主体越权即抛，绝不放行跨项目来源链读取。 */
  runScopeAuthorize(principal: Principal, runId: string): void;
  now(): string;
  /** 登记成功后的出口：宿主可据此发 knowledge 信号；不传即不发（默认 no-op）。 */
  onRegistered?(input: { runId: string; artifactName: string; actor: string }): void;
}

/** 候选工件来源登记服务：登记、按候选重建来源链、按要求的段判定放行。 */
export interface CandidateProvenanceService {
  /** 内部登记入口：取事实、构造八段、落库（同键覆盖并递增 revision），不做鉴权。 */
  register(runId: string, artifactName: string, actor: string): CandidateProvenanceView;
  /** 只做 run.read 鉴权、不读库也不碰路径参数；供路由在解码前先调用。 */
  authorizeRead(principal: Principal): void;
  /** 读某候选工件的来源链；没有登记抛 CANDIDATE_PROVENANCE_NOT_FOUND。 */
  provenanceOf(runId: string, artifactName: string, principal: Principal): CandidateProvenanceView;
  /** 按要求的段判定放行：记录不存在或任一段非 PRESENT 都不授予，不抛未登记错误。 */
  gateOf(
    runId: string,
    artifactName: string,
    principal: Principal,
    required: readonly string[],
  ): ProvenanceGateResult;
}

/** 要求的段名校验：不在八段封闭枚举里即入参非法。 */
function segmentsOf(required: readonly string[]): ProvenanceSegmentName[] {
  if (!Array.isArray(required) || required.length === 0) {
    throw new PlatformError('CANDIDATE_PROVENANCE_INPUT_INVALID', 'required');
  }
  const names: ProvenanceSegmentName[] = [];
  for (const value of required) {
    const hit = PROVENANCE_SEGMENTS.find((item) => item === value);
    if (hit === undefined) throw new PlatformError('CANDIDATE_PROVENANCE_INPUT_INVALID', `required=${value}`);
    names.push(hit);
  }
  return names;
}

/** 登记信息视图：来源记录本体加登记修订号与登记人、时刻。 */
function viewOf(
  record: ProvenanceRecord,
  revision: number,
  registeredBy: string,
  registeredAt: string,
): CandidateProvenanceView {
  return { ...record, revision, registeredBy, registeredAt };
}

/** 创建候选工件来源登记服务；store 在构造时建表。 */
export function createCandidateProvenanceService(
  deps: CandidateProvenanceServiceDeps,
): CandidateProvenanceService {
  const store: CandidateProvenanceStore = openCandidateProvenanceStore(deps.db);

  /** 读一行并折成视图；未登记抛 CANDIDATE_PROVENANCE_NOT_FOUND。 */
  const requireRow = (runId: string, artifactName: string): CandidateProvenanceView => {
    const row = store.get(runId, artifactName);
    if (row === null) {
      throw new PlatformError('CANDIDATE_PROVENANCE_NOT_FOUND', `${runId}/${artifactName}`);
    }
    return viewOf(row.record, row.revision, row.registeredBy, row.registeredAt);
  };

  return {
    register(runId, artifactName, actor) {
      const source = deps.sourceOf(runId);
      if (source === null || source === undefined) {
        throw new PlatformError('CANDIDATE_PROVENANCE_RUN_NOT_FOUND', runId);
      }
      const record = buildProvenance(source, artifactName);
      const row = store.register(runId, artifactName, record, actor, deps.now());
      const view = viewOf(row.record, row.revision, row.registeredBy, row.registeredAt);
      deps.onRegistered?.({ runId, artifactName, actor });
      return view;
    },

    authorizeRead(principal) {
      deps.authorize(principal, 'run.read');
    },

    provenanceOf(runId, artifactName, principal) {
      deps.authorize(principal, 'run.read');
      // C-06：再按 Run 归属核对项目/租户范围，杜绝只凭无范围 run.read 跨项目读取来源链。
      deps.runScopeAuthorize(principal, runId);
      return requireRow(runId, artifactName);
    },

    gateOf(runId, artifactName, principal, required) {
      deps.authorize(principal, 'run.read');
      // C-06：放行判定同样先核对 Run 归属；Run 不存在或越权即抛，绝不因记录缺失而默认授予。
      deps.runScopeAuthorize(principal, runId);
      const names = segmentsOf(required);
      const row = store.get(runId, artifactName);
      return provenanceGate(row?.record ?? null, names);
    },
  };
}
