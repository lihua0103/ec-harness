/** 候选工件来源登记的内存模型（DLV-04）：输入事实的类型、八段来源的构造与放行判定。
 *
 *  buildProvenance 是纯函数：输入是挂接层从 Run / Work / 审计 / 队形 / 复核取到的事实，取不到的字段传 null；
 *  输出八段各自的状态（PRESENT | UNKNOWN | NOT_RUN）、原因码与该段用到的原始事实。口径：该跑而没跑的记
 *  NOT_RUN，跑了但没观察到证据的记 UNKNOWN。provenanceGate 只按调用方要求的段判定，不构成任何总体结论。 */
import { PlatformError } from '../registry.js';

/** 来源链的八段键名，顺序即检查与列缺项的顺序。 */
export const PROVENANCE_SEGMENTS = [
  'workBaseline',
  'inputCredentials',
  'release',
  'runtimeBundle',
  'modelRouting',
  'roleBindings',
  'formationRun',
  'reviewAndDegradation',
] as const;

/** 段名：封闭在八段里。 */
export type ProvenanceSegmentName = (typeof PROVENANCE_SEGMENTS)[number];

/** 段状态：证据齐备、观察到但缺项、该跑没跑。 */
export type ProvenanceStatus = 'PRESENT' | 'UNKNOWN' | 'NOT_RUN';

/** 一段的判定结果：状态、首个不过的原因码（PRESENT 时为 null）与该段用到的原始事实。 */
export interface ProvenanceSegment {
  status: ProvenanceStatus;
  reason: string | null;
  facts: Record<string, unknown>;
}

/** 缺项一条：哪一段、什么状态、为什么。 */
export interface ProvenanceMissing {
  segment: ProvenanceSegmentName;
  status: ProvenanceStatus;
  reason: string | null;
}

/** 逐段完备度：PRESENT 的段数、总段数与按 1–8 顺序列出的缺项。 */
export interface ProvenanceCompleteness {
  present: number;
  total: number;
  missing: ProvenanceMissing[];
}

/** 一份候选工件的来源记录：按 runId + 工件名登记，八段各自判定，附逐段完备度。 */
export interface ProvenanceRecord {
  runId: string;
  artifactName: string;
  segments: Record<ProvenanceSegmentName, ProvenanceSegment>;
  completeness: ProvenanceCompleteness;
}

/** Work 基线：修订号与状态，取不到传 null。 */
export interface ProvenanceWorkRef {
  revision: number | null;
  state: string | null;
}

/** 知识快照：快照摘要与逐条记录摘要，取不到传 null。 */
export interface ProvenanceKnowledge {
  snapshotDigest: string | null;
  records: Array<{ knowledgeId: string; revision: number | null; contentDigest: string | null }>;
}

/** 运行包装配证据：来自审计 RUN_WORKER_ASSEMBLED 的那一组摘要与插件清单。 */
export interface ProvenanceAssembly {
  planDigest: string | null;
  runtimeBundleDigest: string | null;
  closureDigest: string | null;
  executorDigest: string | null;
  plugins: Array<{
    pluginId: string;
    pluginVersion: string | null;
    artifactDigest: string | null;
    packageName: string | null;
  }>;
}

/** 模型路由快照：解析到的提供方、模型、适配器与目录摘要。 */
export interface ProvenanceModel {
  provider: string | null;
  model: string | null;
  adapter: string | null;
  catalogDigest: string | null;
  runtimeBundleDigest: string | null;
}

/** 队形绑定：队形、计划与步骤。 */
export interface ProvenanceFormation {
  formationId: string | null;
  planId: string | null;
  stepId: string | null;
}

/** 队形一步的实况：状态、输入/输出修订与降级去向。 */
export interface ProvenanceFormationStep {
  stepId: string | null;
  roleId: string | null;
  state: string | null;
  inputRevision: number | null;
  outputRevision: number | null;
  degradedTo: string | null;
}

/** 角色贡献修订：某角色落在哪个修订上。 */
export interface ProvenanceRoleJudgment {
  roleId: string | null;
  revision: number | null;
}

/** 复核一条：状态、被复核的清单摘要、复核人与决定时刻。 */
export interface ProvenanceReview {
  state: string | null;
  manifestDigest: string | null;
  reviewer: string | null;
  decidedAt: string | null;
}

/** 挂接层传入的原始事实；取不到的字段一律传 null，本模块不向任何存储取数。 */
export interface ProvenanceSource {
  runId: string;
  workId: string | null;
  work: ProvenanceWorkRef | null;
  appId: string | null;
  appVersion: string | null;
  releaseDigest: string | null;
  inputDigest: string | null;
  planDigest: string | null;
  consumedThrough: number | null;
  knowledge: ProvenanceKnowledge | null;
  dispatched: boolean;
  assembled: ProvenanceAssembly | null;
  model: ProvenanceModel | null;
  modelSelections: Array<{ provider: string | null; model: string | null }> | null;
  modelSelectionVerdict: 'MATCH' | 'MISMATCH' | 'UNOBSERVED' | null;
  formation: ProvenanceFormation | null;
  formationSteps: ProvenanceFormationStep[] | null;
  roleJudgments: ProvenanceRoleJudgment[] | null;
  settled: boolean;
  currentManifestDigest: string | null;
  reviews: ProvenanceReview[] | null;
  finishReason: string | null;
  reasonCode: string | null;
  attempt: number | null;
  retryOf: string | null;
}

/** 文本是否给到：null、undefined 与空串都按未给处理。 */
const given = (value: string | null | undefined): value is string =>
  typeof value === 'string' && value !== '';

/** 数字是否给到：null、undefined、NaN 与无穷都按未给处理。 */
const counted = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** 对象是否缺失：null 与 undefined 都算缺失，挂接层把字段留成 undefined 时不抛错。 */
const absent = <T extends object>(value: T | null | undefined): value is null | undefined =>
  value === null || value === undefined;

/** 运行包装配证据是否齐备：对象存在且四个摘要都是非空字符串。 */
const assembledComplete = (value: ProvenanceAssembly | null | undefined): boolean =>
  !absent(value)
  && given(value.planDigest)
  && given(value.runtimeBundleDigest)
  && given(value.closureDigest)
  && given(value.executorDigest);

/** 拼一段的判定结果。 */
const segment = (
  status: ProvenanceStatus,
  reason: string | null,
  facts: Record<string, unknown>,
): ProvenanceSegment => ({ status, reason, facts });

/** 第 1 段 Work 基线：绑定、记录、修订号、状态逐项检查。 */
function workBaselineSegment(source: ProvenanceSource): ProvenanceSegment {
  const facts = { workId: source.workId, work: source.work };
  if (!given(source.workId)) return segment('NOT_RUN', 'WORK_NOT_BOUND', facts);
  if (absent(source.work)) return segment('UNKNOWN', 'WORK_RECORD_MISSING', facts);
  if (!counted(source.work.revision)) return segment('UNKNOWN', 'WORK_REVISION_MISSING', facts);
  if (!given(source.work.state)) return segment('UNKNOWN', 'WORK_STATE_MISSING', facts);
  return segment('PRESENT', null, facts);
}

/** 第 2 段输入/消费凭证：输入与计划摘要、知识快照与逐条摘要、消费游标。 */
function inputCredentialsSegment(source: ProvenanceSource): ProvenanceSegment {
  const facts = {
    inputDigest: source.inputDigest,
    planDigest: source.planDigest,
    knowledge: source.knowledge,
    consumedThrough: source.consumedThrough,
  };
  if (!given(source.inputDigest)) return segment('UNKNOWN', 'INPUT_DIGEST_MISSING', facts);
  if (!given(source.planDigest)) return segment('UNKNOWN', 'PLAN_DIGEST_MISSING', facts);
  if (absent(source.knowledge)) return segment('NOT_RUN', 'KNOWLEDGE_NOT_BOUND', facts);
  if (!given(source.knowledge.snapshotDigest)) return segment('UNKNOWN', 'KNOWLEDGE_SNAPSHOT_MISSING', facts);
  const knowledgeRecords = source.knowledge.records ?? [];
  const undigested = knowledgeRecords.some((record) => !given(record.contentDigest));
  if (undigested) return segment('UNKNOWN', 'KNOWLEDGE_RECORD_DIGEST_MISSING', facts);
  if (!counted(source.consumedThrough)) return segment('UNKNOWN', 'CONSUMPTION_NOT_OBSERVED', facts);
  return segment('PRESENT', null, facts);
}

/** 第 3 段发布：应用标识、版本与发布摘要。 */
function releaseSegment(source: ProvenanceSource): ProvenanceSegment {
  const facts = { appId: source.appId, appVersion: source.appVersion, releaseDigest: source.releaseDigest };
  if (!given(source.appId)) return segment('NOT_RUN', 'RELEASE_NOT_BOUND', facts);
  if (!given(source.appVersion)) return segment('UNKNOWN', 'APP_VERSION_MISSING', facts);
  if (!given(source.releaseDigest)) return segment('UNKNOWN', 'RELEASE_DIGEST_MISSING', facts);
  return segment('PRESENT', null, facts);
}

/** 第 4 段有效运行包：装配证据优先；没进入派发是 NOT_RUN，进过派发却无证据是 UNKNOWN。 */
function runtimeBundleSegment(source: ProvenanceSource): ProvenanceSegment {
  const facts = { assembled: source.assembled, dispatched: source.dispatched };
  if (assembledComplete(source.assembled)) return segment('PRESENT', null, facts);
  if (!source.dispatched) return segment('NOT_RUN', 'DISPATCH_NOT_ATTEMPTED', facts);
  return segment('UNKNOWN', 'ASSEMBLY_EVIDENCE_MISSING', facts);
}

/** 第 5 段模型路由：快照、运行期实际选用与比对结论。 */
function modelRoutingSegment(source: ProvenanceSource): ProvenanceSegment {
  const facts = {
    model: source.model,
    modelSelections: source.modelSelections,
    modelSelectionVerdict: source.modelSelectionVerdict,
  };
  if (absent(source.model)) return segment('UNKNOWN', 'MODEL_SNAPSHOT_MISSING', facts);
  if (absent(source.modelSelections) || source.modelSelections.length === 0) {
    return segment('UNKNOWN', 'WORKER_MODEL_SELECTION_UNOBSERVED', facts);
  }
  if (source.modelSelectionVerdict === 'MISMATCH') {
    return segment('UNKNOWN', 'WORKER_MODEL_SELECTION_MISMATCH', facts);
  }
  return segment('PRESENT', null, facts);
}

/** 队形一步与角色贡献修订的对照：judgmentRevision 按 roleId 对上，对不上为 null。 */
function roleFact(
  step: ProvenanceFormationStep,
  judgments: readonly ProvenanceRoleJudgment[],
): Record<string, unknown> {
  const hit = judgments.find((judgment) => judgment.roleId === step.roleId);
  return {
    roleId: step.roleId,
    stepId: step.stepId,
    inputRevision: step.inputRevision,
    outputRevision: step.outputRevision,
    degradedTo: step.degradedTo,
    judgmentRevision: hit?.revision ?? null,
  };
}

/** 第 6 段角色绑定与贡献修订：队形、队形步骤、角色贡献修订。 */
function roleBindingsSegment(source: ProvenanceSource): ProvenanceSegment {
  const steps = source.formationSteps;
  const judgments = source.roleJudgments;
  const roles = absent(steps) || absent(judgments)
    ? null
    : steps.map((step) => roleFact(step, judgments));
  const facts = { formation: source.formation, roles };
  if (absent(source.formation)) return segment('NOT_RUN', 'FORMATION_NOT_BOUND', facts);
  if (absent(steps) || steps.length === 0) return segment('UNKNOWN', 'FORMATION_STEPS_MISSING', facts);
  if (absent(judgments) || judgments.length === 0) return segment('NOT_RUN', 'ROLE_JUDGMENT_NOT_RUN', facts);
  return segment('PRESENT', null, facts);
}

/** 第 7 段队形/Run：队形绑定与尝试序号。 */
function formationRunSegment(source: ProvenanceSource): ProvenanceSegment {
  const facts = {
    formationId: source.formation?.formationId ?? null,
    planId: source.formation?.planId ?? null,
    stepId: source.formation?.stepId ?? null,
    attempt: source.attempt,
    runId: source.runId,
    retryOf: source.retryOf,
  };
  if (absent(source.formation)) return segment('NOT_RUN', 'FORMATION_NOT_BOUND', facts);
  if (!counted(source.attempt)) return segment('UNKNOWN', 'ATTEMPT_NOT_RECORDED', facts);
  return segment('PRESENT', null, facts);
}

/** 降级异常记录：终态原因码与只列 degradedTo 非空的队形步骤。 */
function degradationFacts(source: ProvenanceSource): Record<string, unknown> {
  const steps = source.formationSteps ?? [];
  return {
    reasonCode: source.reasonCode,
    finishReason: source.finishReason,
    degradedSteps: steps
      .filter((step) => given(step.degradedTo))
      .map((step) => ({ stepId: step.stepId, roleId: step.roleId, degradedTo: step.degradedTo })),
  };
}

/** 第 8 段复核及降级异常记录：终态、复核请求、清单摘要一致。 */
function reviewAndDegradationSegment(source: ProvenanceSource): ProvenanceSegment {
  const reviews = source.reviews;
  const facts = {
    reviews,
    currentManifestDigest: source.currentManifestDigest,
    degradations: degradationFacts(source),
  };
  if (!source.settled) return segment('NOT_RUN', 'RUN_NOT_FINISHED', facts);
  if (absent(reviews) || reviews.length === 0) return segment('NOT_RUN', 'REVIEW_NOT_REQUESTED', facts);
  if (given(source.currentManifestDigest)
    && !reviews.some((review) => review.manifestDigest === source.currentManifestDigest)) {
    return segment('UNKNOWN', 'REVIEW_DIGEST_MISMATCH', facts);
  }
  return segment('PRESENT', null, facts);
}

/** 八段构造器按 1–8 顺序排列，buildProvenance 只按这张表逐段求值。 */
const SEGMENT_BUILDERS: ReadonlyArray<
  readonly [ProvenanceSegmentName, (source: ProvenanceSource) => ProvenanceSegment]
> = [
  ['workBaseline', workBaselineSegment],
  ['inputCredentials', inputCredentialsSegment],
  ['release', releaseSegment],
  ['runtimeBundle', runtimeBundleSegment],
  ['modelRouting', modelRoutingSegment],
  ['roleBindings', roleBindingsSegment],
  ['formationRun', formationRunSegment],
  ['reviewAndDegradation', reviewAndDegradationSegment],
];

/** 由八段判定汇总完备度：present 计数，missing 只列非 PRESENT 的段且保持 1–8 顺序。 */
function completenessOf(
  segments: Record<ProvenanceSegmentName, ProvenanceSegment>,
): ProvenanceCompleteness {
  const missing: ProvenanceMissing[] = [];
  let present = 0;
  for (const name of PROVENANCE_SEGMENTS) {
    const entry = segments[name];
    if (entry.status === 'PRESENT') present += 1;
    else missing.push({ segment: name, status: entry.status, reason: entry.reason });
  }
  return { present, total: PROVENANCE_SEGMENTS.length, missing };
}

/** 按注入的原始事实构造某候选工件的八段来源记录；纯函数，不读库、不补默认值。 */
export function buildProvenance(source: ProvenanceSource, artifactName: string): ProvenanceRecord {
  const entries = SEGMENT_BUILDERS.map(([name, build]) => [name, build(source)] as const);
  const segments = Object.fromEntries(entries) as Record<ProvenanceSegmentName, ProvenanceSegment>;
  return { runId: source.runId, artifactName, segments, completeness: completenessOf(segments) };
}

/** 放行判定的一条阻塞项：哪一段（或整份记录未登记）不满足。 */
export interface ProvenanceBlocker {
  segment: ProvenanceSegmentName | 'provenance';
  status: ProvenanceStatus;
  reason: string | null;
}

/** 放行判定结果：是否授予与全部阻塞项；不构成任何总体结论。 */
export interface ProvenanceGateResult {
  granted: boolean;
  blockedBy: ProvenanceBlocker[];
}

/** 按要求的段判定放行：记录不存在或任一段非 PRESENT 都不授予，未要求的段缺项不影响。
 *  要求的段必须是非空数组且名字都在八段之内，否则抛 CANDIDATE_PROVENANCE_INPUT_INVALID。 */
export function provenanceGate(
  record: ProvenanceRecord | null,
  required: readonly string[],
): ProvenanceGateResult {
  const names = requiredNames(required);
  if (record === null) {
    return {
      granted: false,
      blockedBy: [{ segment: 'provenance', status: 'UNKNOWN', reason: 'PROVENANCE_NOT_REGISTERED' }],
    };
  }
  const blockedBy: ProvenanceBlocker[] = [];
  for (const name of names) {
    const entry = record.segments[name];
    if (entry.status !== 'PRESENT') {
      blockedBy.push({ segment: name, status: entry.status, reason: entry.reason });
    }
  }
  return { granted: blockedBy.length === 0, blockedBy };
}

/** 要求的段名校验：必须是非空数组，且每个名字都在八段之内；不合规即入参非法。 */
function requiredNames(required: readonly string[]): ProvenanceSegmentName[] {
  if (!Array.isArray(required) || required.length === 0) {
    throw new PlatformError('CANDIDATE_PROVENANCE_INPUT_INVALID', 'required');
  }
  const names: ProvenanceSegmentName[] = [];
  for (const value of required) {
    const hit = PROVENANCE_SEGMENTS.find((item) => item === value);
    if (hit === undefined) {
      throw new PlatformError('CANDIDATE_PROVENANCE_INPUT_INVALID', `required=${value}`);
    }
    names.push(hit);
  }
  return names;
}
