/** EL-16 真实评测闸：预登记对账 → 服务端 Run/attempt 事实核对 → 臂快照 → 污染整簇阻断
 *  → 主/副表（首败计 0、重试不回填，批内最小 attempt）→ 按已注册层逐层配对 bootstrap
 *  （种子/B≥2000 由预登记固定、各层单报不以总平均替代）→ 工程/临床分层判定与安全闸。
 *  判据不符一律抛 PlatformError（PREREGISTRATION_*、INSUFFICIENT_EVIDENCE 等），不放行不静默；
 *  通过与否都返回结构化结论，由调用方（role-evaluation-service）经 runInsert 落库留审计。
 *  统计实现以端口注入（scripts/lib/statistics/cluster-bootstrap.mjs 的 pairedClusterBootstrap），
 *  src 不直接依赖 scripts 侧模块，与 pg/isolated-test-target.ts 的依赖方向口径一致。 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';
import {
  canonicalJson,
  extractSamplePairings,
  readContaminationDeclaration,
  resolveStrataMapping,
  verifyPreregistration,
  type Preregistration,
  type PreregistrationActual,
} from './preregistration.js';
import {
  ENGINEERING_REVIEW_LABEL,
  MIN_PAIRED_SAMPLES_PER_ARM,
  checkClusterContamination,
  clinicalSignificanceVerdict,
  createPairedAnalysis,
  engineeringImprovementVerdict,
  sensitivityAnalysis,
  validateArmSnapshots,
  type ClinicalSafetyGate,
  type ClinicalSignificanceVerdict,
  type ContaminationCheckResult,
  type ContaminationCluster,
  type EngineeringImprovementVerdict,
  type PairedArmSnapshot,
  type PairedAttemptInput,
  type PairedSummary,
  type SensitivityResult,
} from './paired-analysis.js';
import type {
  RoleEvaluationPreregistrations as RoleEvaluationPreregistrationsPort,
  RoleEvaluationPreregistrationRecord,
} from './role-evaluation-preregistration.js';
import { parseStrictInstant } from './role-evaluation-preregistration.js';

/** 受信执行终态的共用纯投影：仅 SUCCEEDED 映射为 COMPLETE，其余原样；不改原始事实。 */
const trustedOutcomeOf = <T>(outcome: T): T | 'COMPLETE' => (outcome === 'SUCCEEDED' ? 'COMPLETE' : outcome);

/** 项目簇配对 bootstrap 端口：与 scripts/lib/statistics/cluster-bootstrap.mjs 的
 *  pairedClusterBootstrap 同形（按簇整簇重抽保持配对、簇内等权簇间等权、mulberry32 可复现）。 */
export interface PairedClusterBootstrapInput {
  readonly pairs: readonly {
    readonly clusterId: string;
    readonly difference?: number;
    readonly treatment?: number;
    readonly control?: number;
  }[];
  readonly seed: number;
  readonly B?: number;
  readonly alpha?: number;
}

export interface PairedClusterBootstrapResult {
  readonly status: 'OK' | 'BLOCKED';
  readonly code?: string | null;
  readonly blocked: boolean;
  readonly lowerBound: number | null;
  readonly ci: readonly (number | null)[];
  readonly clusterCount: number;
  readonly pairCount: number;
  readonly icc: number | null;
  readonly iccReason?: string | null;
  readonly meanDifference: number | null;
  readonly params: Readonly<{
    seed: number;
    B: number;
    alpha: number;
    prng: string;
    implementationVersion: string;
  }>;
}

export type PairedClusterBootstrapPort = (
  input: PairedClusterBootstrapInput,
) => PairedClusterBootstrapResult;

/** 服务端实际运行事实（REV-DSH r4）：平台台账（runs×works）按 runId 精查的权威创建时刻与
 *  项目身份。评测结果行（role_evaluation_runs 的评测留档）不是原始执行行，不得充当这里的
 *  证据；客户端自报的任何时刻一律不采信。 */
export interface ActualRunFact {
  readonly runId: string;
  /** 平台台账的权威创建时刻（ISO-8601 含时区文本，严格解析为真实时刻后比较）。 */
  readonly createdAt: string;
  /** 租户身份（runs/works 的 org_id）；无租户证据按缺失处理，评测闸按缺证拒绝。 */
  readonly tenantId: string | null;
  /** 项目身份；无工作绑定的运行按缺失处理，评测闸按缺证拒绝。 */
  readonly projectId: string | null;
}

/** 实际运行事实读口：由组合根注入（接线层从库连接装配）；查不到返回 undefined。 */
export type ActualRunFactsPort = (runId: string) => ActualRunFact | undefined;

/** 服务端实际 attempt 执行记录（副表口径）：须来自服务端权威执行台账而非请求体申报；
 *  与申报 attempt 逐项对账（篡改/遗漏/多报一律拒绝）。字段口径与 PairedAttemptInput 一致。 */
export interface ActualAttemptFact {
  /** 预登记样本五字段配对锁：服务端权威执行记录必须逐项携带齐全，缺一即按缺证拒绝。 */
  readonly sourceFamilyId: string;
  readonly caseId: string;
  readonly inputDigest: string;
  readonly template: string;
  readonly scenario: string;
  readonly armId: string;
  readonly clusterId: string;
  readonly attempt: number;
  readonly outcome: string;
  readonly passed?: boolean;
  readonly technicalFailure?: boolean;
  readonly clinicalDegradation?: boolean;
  readonly clinicalCriticalError?: boolean;
  /** S6/r2：可信 attempt 必须携带有效 runId（缺失/非法/未登记或不在受信事实域一律拒绝）。 */
  readonly runId: string;
}

/** 实际 attempt 读口查询条件：服务层从受信留档绑定与求值评测集注入，不采信请求自报。 */
export interface ActualAttemptsQuery {
  readonly preregistrationId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly evaluationSetId?: string;
}

/** 实际 attempt 服务端执行记录读口：由组合根注入；缺证返回 undefined，非空数组才可参与评测。 */
export type ActualAttemptsPort = (query: ActualAttemptsQuery) => readonly ActualAttemptFact[] | undefined;

/** S5/r2 受信安全闸证据读口查询条件：与 attempt 读口同源绑定（预登记 id、租户/项目、评测集）。 */
export interface ActualSafetyGateQuery {
  readonly preregistrationId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly evaluationSetId?: string;
}

/** S5/r2 受信安全闸证据读口：必须来自服务端权威安全/退化记录；缺来源或 undefined 一律按未过处理
 *  （fail-closed），客户端在请求体自报的 safetyGate 不采信。 */
export type ActualSafetyGatePort = (query: ActualSafetyGateQuery) => ClinicalSafetyGate | undefined;

/** S11R2 受信簇级污染属性读口查询条件：与 attempt 读口同源绑定（预登记 id、租户/项目、评测集）。 */
export interface ActualContaminationClustersQuery {
  readonly preregistrationId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly evaluationSetId?: string;
}

/** S11R2 受信簇级污染属性记录：簇级历史信号仅来自服务端权威记录，不可由请求或落库自报；
 *  三个来源字段均须显式给出（可为空数组），缺字段或非法按不可用处理。 */
export interface ActualContaminationClusterFact {
  readonly clusterId: string;
  readonly seenIds: readonly string[];
  readonly masterDigests: readonly string[];
  readonly authors: readonly string[];
  readonly independentMasterDigest?: string;
}

/** S11R2 受信簇级污染属性读口：缺证返回 undefined；返回须完整覆盖受信簇映射（不完整按缺证拒绝）。 */
export type ActualContaminationClustersPort = (
  query: ActualContaminationClustersQuery,
) => readonly ActualContaminationClusterFact[] | undefined;

/** S11R3 受信评分回执（独立真源，与 attempt 读口同域身份）：请求申报仅作对账声明，不得自证。 */
export interface ActualScoringReceiptFact {
  readonly receiptId: string;
  readonly sampleId: string;
  readonly armId: string;
  readonly runId: string;
  readonly score?: number;
}

/** S11R3 受信评分回执读口：缺证返回 undefined；须以 ActualAttemptsQuery 同域身份查询。 */
export type ActualScoringReceiptsPort = (
  query: ActualAttemptsQuery,
) => readonly ActualScoringReceiptFact[] | undefined;

/** S11R3 受信三臂快照（独立真源）：摘要不强制 hex64，只要求非空字符串。 */
export interface ActualArmSnapshotFact {
  readonly armId: string;
  readonly kind: string;
  readonly snapshotDigest: string;
}

/** S11R3 受信臂快照读口：缺证返回 undefined；须以 ActualAttemptsQuery 同域身份查询。 */
export type ActualArmSnapshotsPort = (
  query: ActualAttemptsQuery,
) => readonly ActualArmSnapshotFact[] | undefined;

/** 评测闸输入：预登记（已 seal）、实际对账材料、臂快照、全部 attempt、污染核对材料与安全闸。 */
export interface RoleEvaluationGateInput {
  readonly preregistration: Preregistration | Record<string, unknown>;
  /** 服务端预登记留档 id；HTTP 入口必带，服务端据此取留档判定。 */
  readonly preregistrationId?: string;
  /** 评测集 id（服务层从集合记录注入，供服务端 attempt 读口精确查询）。 */
  readonly evaluationSetId?: string;
  /** 预登记留档绑定的受信租户/项目（服务层从留档行与评测上下文注入，不采信请求体自报）。 */
  readonly preregistrationBinding?: { readonly tenantId: string; readonly projectId: string };
  readonly actual: PreregistrationActual;
  readonly armSnapshots: readonly PairedArmSnapshot[];
  /** 副表材料：全部 attempt（含重试）；主表首败计 0，重试不回填。 */
  readonly attempts: readonly PairedAttemptInput[];
  readonly contamination?: {
    readonly clusters: readonly ContaminationCluster[];
    readonly seenIds?: readonly string[];
    readonly knownMasterDigests?: readonly string[];
    readonly knownAuthors?: readonly string[];
  };
  /** S5/r2：客户端自报安全闸不再采信（仅保留字段兼容旧调用）；受信证据由 deps.actualSafetyGate 注入。
   *  无受信来源时按未过处理：临床不放行、闸不放行（fail-closed）。 */
  readonly safetyGate?: ClinicalSafetyGate | null;
}

/** 单个已注册层的独立报告：各层单报，不以总平均替代；缺层或功效不足即阻断整体。 */
export interface StratumLayerVerdict {
  readonly layer: string;
  readonly cases: number;
  readonly pairs: number;
  readonly clusters: number;
  readonly minClusters: number;
  readonly bootstrap: Readonly<{
    status: string;
    lowerBound: number | null;
    ci: readonly (number | null)[];
    clusterCount: number;
    pairCount: number;
    icc: number | null;
    params: PairedClusterBootstrapResult['params'];
  }>;
  readonly engineering: EngineeringImprovementVerdict;
  readonly clinical: ClinicalSignificanceVerdict;
}

export interface RoleEvaluationGateVerdict {
  /** 闸门是否放行：预登记对账通过、无污染、达准入、簇数足、工程下界 > 0 且安全闸通过。 */
  readonly ok: boolean;
  /** 不放行时的首因码（与简要回执一致）；放行时省略。 */
  readonly code?: string;
  /** S8：服务端预登记留档 id（服务层注入）；公开复验据此回查 sealed 留档，旧记录缺失即按缺证拒绝。 */
  readonly preregistrationId?: string;
  readonly preregistrationDigest: string;
  /** 本次评测绑定的租户/项目（落库回执一并留存；历史缺绑定回执不得放行）。 */
  readonly binding: Readonly<{ tenantId: string; projectId: string }>;
  /** S11R3：受信评分回执最小绑定摘要（不暴露原始值）；复验须由受信端口重算比对。 */
  readonly scoringBindingsDigest?: string;
  /** S11R3：受信三臂快照封存摘要（臂/种类/摘要）；复验须由受信端口重算比对。 */
  readonly armSnapshotsDigest?: string;
  readonly reconciliation: Readonly<{
    runIdCount: number;
    sampleIdCount: number;
    receiptCount: number;
    armCount: number;
  }>;
  /** 主/副表汇总（含准入 20 对判定与技术失败/临床退化分列）。 */
  readonly paired: PairedSummary;
  /** 按预登记已注册层逐层报告：各层独立 bootstrap 与工程/临床判定，禁止用总平均替代。 */
  readonly strata: Readonly<{
    registered: readonly string[];
    layers: readonly StratumLayerVerdict[];
  }>;
  readonly contamination: Readonly<{ blocked: boolean; blockedClusters: readonly string[] }>;
  readonly bootstrap: Readonly<{
    status: string;
    lowerBound: number | null;
    ci: readonly (number | null)[];
    clusterCount: number;
    pairCount: number;
    icc: number | null;
    params: PairedClusterBootstrapResult['params'];
  }>;
  readonly sensitivity: SensitivityResult;
  /** 工程净改善判定：下界 > 0 仅代表工程改善，不得写成临床意义。 */
  readonly engineering: EngineeringImprovementVerdict;
  /** 临床意义判定：未预登记 δ、下界 ≤ δ 或安全闸未过一律 UNDECIDED。 */
  readonly clinical: ClinicalSignificanceVerdict;
  /** 主表口径的样本数与处理臂通过率：落库到 role_evaluation_runs 的 samples/pass_rate 列。 */
  readonly samples: number;
  readonly passRate: number;
}

/** 评测闸端口：role-evaluation-service 在 EVAL_PREREG_V1 开启时经它运行评测闸。 */
export interface RoleEvaluationGatePort {
  /** 判据不符抛 PlatformError（PREREGISTRATION_* 等）；通过与否都返回结论。 */
  run(input: RoleEvaluationGateInput): RoleEvaluationGateVerdict;
  /** S8：持久读取的权威只读复验（纯结构校验 + 回查 sealed 留档/受信 attempt/安全闸/复算结果）。 */
  recheckStored?(input: StoredGateRecheckInput): GatePublicVerdict;
}

const GATE_VERDICT_KIND = 'role-evaluation-gate/v1';
const HEX64 = /^[0-9a-f]{64}$/i;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 受信租户/项目绑定形状校验：缺失、空白或非 token 一律无效（fail-closed）。 */
function hasValidBinding(binding: unknown): boolean {
  if (binding === null || typeof binding !== 'object') return false;
  const scope = binding as { tenantId?: unknown; projectId?: unknown };
  return typeof scope.tenantId === 'string' && TOKEN.test(scope.tenantId)
    && typeof scope.projectId === 'string' && TOKEN.test(scope.projectId);
}

/** 取预登记绑定；缺失或不合法按证据不足拒绝，绝不以两臂互比替代与预登记的比对。 */
function bindingOf(value: unknown): { tenantId: string; projectId: string } {
  if (!hasValidBinding(value)) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', '预登记缺少合法的租户/项目绑定');
  }
  const scope = value as { tenantId: string; projectId: string };
  return { tenantId: scope.tenantId, projectId: scope.projectId };
}

/** 预登记最小簇数表收敛为单一数值：数取原值，数组/对象取最严（最大）要求；取不出按证据不足。 */
function minClustersOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value;
  if (Array.isArray(value)) {
    const numbers = value.filter(
      (item): item is number => typeof item === 'number' && Number.isSafeInteger(item) && item >= 1,
    );
    return numbers.length === value.length && numbers.length > 0 ? Math.max(...numbers) : undefined;
  }
  if (value !== null && typeof value === 'object') {
    const numbers = Object.values(value).filter(
      (item): item is number => typeof item === 'number' && Number.isSafeInteger(item) && item >= 1,
    );
    return numbers.length === Object.keys(value).length && numbers.length > 0
      ? Math.max(...numbers)
      : undefined;
  }
  return undefined;
}

interface PreregArm {
  armId: string;
  role?: unknown;
}

/** 已注册层的最小簇数：标量/数组取原最严值；对象按已注册层名逐层取值，缺层按证据不足拒绝。 */
function minClustersForLayer(value: unknown, layer: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value;
  if (Array.isArray(value)) {
    const numbers = value.filter(
      (item): item is number => typeof item === 'number' && Number.isSafeInteger(item) && item >= 1,
    );
    if (numbers.length === value.length && numbers.length > 0) return Math.max(...numbers);
  } else if (isPlainObject(value)) {
    const item = value[layer];
    if (typeof item === 'number' && Number.isSafeInteger(item) && item >= 1) return item;
  }
  throw new PlatformError('INSUFFICIENT_EVIDENCE', `预登记最小簇数表缺已注册层: ${layer}`);
}

const ATTEMPT_PAIRING_FIELDS = ['sourceFamilyId', 'inputDigest', 'template', 'scenario'] as const;

/** attempt 规范化键：用于与真实服务端执行记录逐项对账（篡改/遗漏/多报即不一致）；
 *  申报或服务端任一携带的配对字段、runId 均纳入逐项核对。 */
function canonicalAttemptKeyOf(attempt: unknown, label: string): string {
  if (!isPlainObject(attempt)) {
    throw new PlatformError('ROLE_EVALUATION_INPUT_INVALID', `${label} 条目必须是对象`);
  }
  const { caseId, armId, clusterId, attempt: sequence, outcome } = attempt;
  if (typeof caseId !== 'string' || typeof armId !== 'string' || typeof clusterId !== 'string'
      || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1
      || typeof outcome !== 'string' || outcome.trim() === '') {
    throw new PlatformError('ROLE_EVALUATION_INPUT_INVALID', `${label} 条目字段不合法`);
  }
  const extra: Record<string, unknown> = {};
  for (const field of ATTEMPT_PAIRING_FIELDS) {
    const value = attempt[field];
    if (value !== undefined) {
      if (typeof value !== 'string' || value.trim() === '') {
        throw new PlatformError('ROLE_EVALUATION_INPUT_INVALID', `${label} 条目配对字段不合法`);
      }
      extra[field] = value;
    }
  }
  // S6/r2：所有可信 attempt 必须携带非空有效 runId；缺失按缺证拒绝，非法 token 按输入非法拒绝。
  if (typeof attempt.runId !== 'string' || attempt.runId.trim() === '') {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', `${label} 条目缺 runId`);
  }
  if (!TOKEN.test(attempt.runId)) {
    throw new PlatformError('ROLE_EVALUATION_INPUT_INVALID', `${label} 条目 runId 不合法`);
  }
  extra.runId = attempt.runId;
  return canonicalJson({
    caseId,
    armId,
    clusterId,
    attempt: sequence,
    outcome,
    passed: attempt.passed === true,
    technicalFailure: attempt.technicalFailure === true,
    clinicalDegradation: attempt.clinicalDegradation === true,
    clinicalCriticalError: attempt.clinicalCriticalError === true,
    ...extra,
  });
}

function attemptKeysOf(attempts: unknown, label: string): string[] {
  if (!Array.isArray(attempts) || attempts.length === 0) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', `${label} 缺失`);
  }
  return attempts.map((attempt) => canonicalAttemptKeyOf(attempt, label)).sort();
}

/** attempt 身份键：同 caseId×armId×attempt 序号只允许一条记录，不同结果也不得静默丢弃。 */
function attemptIdentitiesOf(attempts: unknown, label: string): string[] {
  if (!Array.isArray(attempts) || attempts.length === 0) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', `${label} 缺失`);
  }
  return attempts.map((attempt) => {
    if (!isPlainObject(attempt)) {
      throw new PlatformError('ROLE_EVALUATION_INPUT_INVALID', `${label} 条目必须是对象`);
    }
    const { caseId, armId } = attempt;
    const sequence = attempt.attempt;
    if (typeof caseId !== 'string' || typeof armId !== 'string'
        || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) {
      throw new PlatformError('ROLE_EVALUATION_INPUT_INVALID', `${label} 身份字段不合法`);
    }
    return JSON.stringify([caseId, armId, sequence]);
  });
}

function bootstrapSnapshotOf(raw: PairedClusterBootstrapResult): StratumLayerVerdict['bootstrap'] {
  return Object.freeze({
    status: raw.status,
    lowerBound: raw.lowerBound,
    ci: Object.freeze([...raw.ci]),
    clusterCount: raw.clusterCount,
    pairCount: raw.pairCount,
    icc: raw.icc,
    params: raw.params,
  });
}

/** 处理臂/对照臂必须来自密封预登记的臂清单，防止事后换臂；未声明按证据不足拒绝。 */
function primaryArmsOf(prereg: Record<string, unknown>): { treatment: string; control: string } {
  const arms = Array.isArray(prereg.arms) ? (prereg.arms as PreregArm[]) : [];
  let treatment: string | undefined;
  let control: string | undefined;
  for (const arm of arms) {
    if (arm === null || typeof arm !== 'object' || typeof arm.armId !== 'string') {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '预登记臂清单不完整');
    }
    if (arm.role === 'treatment' && treatment === undefined) treatment = arm.armId;
    if (arm.role === 'control' && control === undefined) control = arm.armId;
  }
  if (treatment === undefined || control === undefined || treatment === control) {
    throw new PlatformError(
      'INSUFFICIENT_EVIDENCE',
      '预登记臂须以 role: treatment / control 各声明一支，才能构成主配对比较',
    );
  }
  return { treatment, control };
}

/** 预登记声明的全部臂（去重校验）：每个预登记样本×要求臂都必须有执行记录，
 *  不能只看处理/对照两臂交集而漏掉第三臂缺臂。 */
function declaredArmIdsOf(prereg: Record<string, unknown>): readonly string[] {
  const arms = Array.isArray(prereg.arms) ? (prereg.arms as PreregArm[]) : [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const arm of arms) {
    if (arm === null || typeof arm !== 'object' || typeof arm.armId !== 'string' || !TOKEN.test(arm.armId)) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '预登记臂清单不完整');
    }
    if (seen.has(arm.armId)) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '预登记臂清单重复');
    }
    seen.add(arm.armId);
    ids.push(arm.armId);
  }
  if (ids.length === 0) throw new PlatformError('INSUFFICIENT_EVIDENCE', '预登记臂清单为空');
  return ids;
}

/** 放行判定的唯一纯逻辑：run 与 recheckStored 共用同一阻断首因排序（污染→证据→工程→安全→临床）。 */
function gateDecisionOf(facts: {
  readonly blockedByContamination: boolean;
  readonly admissionFailed: boolean;
  readonly bootstrapFailed: boolean;
  readonly engineering: EngineeringImprovementVerdict;
  readonly strataInsufficient: boolean;
  readonly strataNotImproved: boolean;
  readonly strataSafetyFailed: boolean;
  readonly strataClinicalFailed: boolean;
  readonly clinical: ClinicalSignificanceVerdict;
  readonly delta: number | null;
}): { readonly ok: boolean; readonly code?: string } {
  const code = facts.blockedByContamination
    ? 'CLUSTER_CONTAMINATED_BLOCKED'
    : facts.admissionFailed || facts.bootstrapFailed
        || facts.engineering.status === 'INSUFFICIENT_EVIDENCE' || facts.strataInsufficient
      ? 'INSUFFICIENT_EVIDENCE'
      : !facts.engineering.engineeringImprovement || facts.strataNotImproved
        ? 'NO_ENGINEERING_IMPROVEMENT'
        : !facts.clinical.safetyGatePassed || facts.strataSafetyFailed
          ? 'CLINICAL_SAFETY_GATE_FAILED'
          : facts.strataClinicalFailed || (facts.delta !== null && facts.clinical.clinicalSignificance !== true)
            ? 'CLINICAL_SIGNIFICANCE_UNDECIDED'
            : undefined;
  return code === undefined
    ? Object.freeze({ ok: true })
    : Object.freeze({ ok: false, code });
}

/** 总体临床判定 + 已注册分层未达 δ 时的统一降级（run 与 recheckStored 共用同一纯逻辑）。 */
function clinicalWithStrataOverride(
  overallClinical: ClinicalSignificanceVerdict,
  strataClinicalFailed: boolean,
): ClinicalSignificanceVerdict {
  return overallClinical.clinicalSignificance === true && strataClinicalFailed
    ? Object.freeze({
      ...overallClinical,
      status: 'CLINICAL_SIGNIFICANCE_UNDECIDED' as const,
      code: 'CLINICAL_SIGNIFICANCE_UNDECIDED' as const,
      clinicalSignificance: false as const,
      reason: '存在未严格超过预登记 δ 的已注册临床层',
    })
    : overallClinical;
}

/** S11R2：首判与复验共用的簇成员：从密封配对集与受信 attempt 的 case→cluster 映射构造唯一簇清单。 */
interface DerivedContaminationCluster {
  readonly clusterId: string;
  readonly sampleIds: string[];
}

function derivedContaminationClustersOf(
  samplePairings: readonly { readonly caseId: string }[],
  clusterByCase: ReadonlyMap<string, string>,
): DerivedContaminationCluster[] | undefined {
  const derived: DerivedContaminationCluster[] = [];
  const indexByClusterId = new Map<string, number>();
  const seenCases = new Set<string>();
  for (const pairing of samplePairings) {
    if (seenCases.has(pairing.caseId)) return undefined;
    seenCases.add(pairing.caseId);
    const clusterId = clusterByCase.get(pairing.caseId);
    if (clusterId === undefined || !TOKEN.test(clusterId)) return undefined;
    const index = indexByClusterId.get(clusterId);
    if (index === undefined) {
      indexByClusterId.set(clusterId, derived.length);
      derived.push({ clusterId, sampleIds: [pairing.caseId] });
    } else {
      derived[index]!.sampleIds.push(pairing.caseId);
    }
  }
  return derived.length === 0 ? undefined : derived;
}

const CLUSTER_ATTRIBUTE_FIELDS = ['seenIds', 'masterDigests', 'independentMasterDigest', 'authors'] as const;

/** S11R2：请求申报簇清单须与受信映射完全相等（顺序无关），拒绝额外/空/重复簇与额外/漏/重复/跨簇样本；
 *  簇级污染属性不得由请求申报，只能来自受信读口。 */
function assertRequestClustersMatchDerived(
  rawClusters: unknown,
  derivedClusters: readonly DerivedContaminationCluster[],
): void {
  if (!Array.isArray(rawClusters) || rawClusters.length === 0) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', '缺少污染核对簇清单');
  }
  const derivedByCluster = new Map(derivedClusters.map((cluster) => [cluster.clusterId, new Set(cluster.sampleIds)]));
  const allDerivedSamples = new Set(derivedClusters.flatMap((cluster) => cluster.sampleIds));
  const seenClusters = new Set<string>();
  for (const rawCluster of rawClusters) {
    if (!isPlainObject(rawCluster) || typeof rawCluster.clusterId !== 'string' || !TOKEN.test(rawCluster.clusterId)) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '污染核对簇缺少合法 clusterId');
    }
    const clusterId = rawCluster.clusterId;
    if (seenClusters.has(clusterId)) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', `污染核对簇重复: ${clusterId}`);
    }
    const derivedSamples = derivedByCluster.get(clusterId);
    if (derivedSamples === undefined) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', `污染核对簇不在受信样本簇映射中: ${clusterId}`);
    }
    for (const field of CLUSTER_ATTRIBUTE_FIELDS) {
      if (rawCluster[field] !== undefined) {
        throw new PlatformError('PREREGISTRATION_MISMATCH', `簇级污染属性不可由请求申报: ${field}`);
      }
    }
    const sampleIds = rawCluster.sampleIds;
    if (!Array.isArray(sampleIds) || sampleIds.length === 0) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '污染核对簇缺少样本清单，无法确认覆盖全部样本');
    }
    const seenSamples = new Set<string>();
    for (const rawSampleId of sampleIds) {
      if (typeof rawSampleId !== 'string' || rawSampleId === '') {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', '污染核对簇样本 ID 不合法');
      }
      if (seenSamples.has(rawSampleId)) {
        throw new PlatformError('PREREGISTRATION_MISMATCH', `污染核对簇样本重复: ${rawSampleId}`);
      }
      seenSamples.add(rawSampleId);
      if (!derivedSamples.has(rawSampleId)) {
        throw new PlatformError(
          'PREREGISTRATION_MISMATCH',
          allDerivedSamples.has(rawSampleId)
            ? `attempt clusterId 与污染簇清单冲突: ${rawSampleId}`
            : `污染簇含额外样本: ${rawSampleId}`,
        );
      }
    }
    for (const derivedSample of derivedSamples) {
      if (!seenSamples.has(derivedSample)) {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', `污染核对簇未覆盖样本: ${derivedSample}`);
      }
    }
    seenClusters.add(clusterId);
  }
  if (seenClusters.size !== derivedByCluster.size) {
    for (const clusterId of derivedByCluster.keys()) {
      if (!seenClusters.has(clusterId)) {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', `污染核对缺簇: ${clusterId}`);
      }
    }
    throw new PlatformError('PREREGISTRATION_MISMATCH', '污染核对簇清单与受信样本簇映射不一致');
  }
}

type TrustedClusterAttrsState =
  | { readonly state: 'complete'; readonly byCluster: ReadonlyMap<string, ActualContaminationClusterFact> }
  | { readonly state: 'unavailable' }
  | { readonly state: 'invalid'; readonly reason: string };

/** S11R2：校验受信簇级污染属性结构并确认完整覆盖受信簇映射；不合法即不可用（fail-closed）。 */
function trustedClusterAttrsOf(
  rawFacts: readonly ActualContaminationClusterFact[] | undefined,
  derivedClusters: readonly DerivedContaminationCluster[],
): TrustedClusterAttrsState {
  if (rawFacts === undefined) return { state: 'unavailable' };
  if (!Array.isArray(rawFacts)) return { state: 'invalid', reason: '簇级污染属性读口返回非数组' };
  const allowedKeys = new Set<string>(['clusterId', ...CLUSTER_ATTRIBUTE_FIELDS]);
  const byCluster = new Map<string, ActualContaminationClusterFact>();
  for (const rawFact of rawFacts) {
    if (!isPlainObject(rawFact) || typeof rawFact.clusterId !== 'string' || !TOKEN.test(rawFact.clusterId)) {
      return { state: 'invalid', reason: '簇级污染属性条目结构非法' };
    }
    if (byCluster.has(rawFact.clusterId)) {
      return { state: 'invalid', reason: `簇级污染属性重复: ${rawFact.clusterId}` };
    }
    if (Object.keys(rawFact).some((key) => !allowedKeys.has(key))) {
      return { state: 'invalid', reason: '簇级污染属性含未知字段' };
    }
    const attrs: { seenIds?: readonly string[]; masterDigests?: readonly string[]; authors?: readonly string[] } = {};
    for (const field of ['seenIds', 'masterDigests', 'authors'] as const) {
      const value = rawFact[field];
      // S11R3：首尾空白与密封声明同拒（密封解析要求 item === item.trim()）。
      if (!Array.isArray(value)
          || !value.every((item) => typeof item === 'string' && item.trim() !== '' && item === item.trim())) {
        return { state: 'invalid', reason: `簇级污染属性缺字段或非法: ${field}` };
      }
      attrs[field] = Object.freeze([...value]);
    }
    const digest = rawFact.independentMasterDigest;
    if (digest !== undefined && (typeof digest !== 'string' || digest.trim() === '' || digest !== digest.trim())) {
      return { state: 'invalid', reason: '簇级污染属性 independentMasterDigest 非法' };
    }
    byCluster.set(rawFact.clusterId, Object.freeze({
      clusterId: rawFact.clusterId,
      seenIds: attrs.seenIds!,
      masterDigests: attrs.masterDigests!,
      authors: attrs.authors!,
      ...(digest === undefined ? {} : { independentMasterDigest: digest }),
    }));
  }
  const derivedIds = new Set(derivedClusters.map((cluster) => cluster.clusterId));
  if (byCluster.size !== derivedIds.size || [...byCluster.keys()].some((clusterId) => !derivedIds.has(clusterId))) {
    return { state: 'invalid', reason: '簇级污染属性未完整覆盖受信簇映射' };
  }
  return { state: 'complete', byCluster };
}

interface ContaminationEvaluation {
  readonly blocked: boolean;
  readonly blockedClusters: readonly string[];
  /** 非空污染历史缺完整受信簇级属性且无明确污染：证据不足须拒绝，不得重算绿。 */
  readonly insufficientEvidence: boolean;
}

/** S11R2：首判与复验共用的污染判定：簇成员取受信映射，簇级信号只取受信读口，三源基线取密封声明；
 *  复用 checkClusterContamination，命中信号一律阻断，非空历史缺属性按缺证处理。 */
function evaluateContamination(
  derivedClusters: readonly DerivedContaminationCluster[],
  declaration: {
    readonly seenIds: readonly string[];
    readonly knownMasterDigests: readonly string[];
    readonly knownAuthors: readonly string[];
  },
  trusted: Extract<TrustedClusterAttrsState, { state: 'complete' }> | { readonly state: 'unavailable' },
): ContaminationEvaluation {
  const attributes = trusted.state === 'complete' ? trusted.byCluster : undefined;
  const clusters: ContaminationCluster[] = derivedClusters.map((cluster) => {
    const attrs = attributes?.get(cluster.clusterId);
    return attrs === undefined
      ? { clusterId: cluster.clusterId, sampleIds: Object.freeze([...cluster.sampleIds]) }
      : {
        clusterId: cluster.clusterId,
        sampleIds: Object.freeze([...cluster.sampleIds]),
        seenIds: attrs.seenIds,
        masterDigests: attrs.masterDigests,
        authors: attrs.authors,
        ...(attrs.independentMasterDigest === undefined
          ? {} : { independentMasterDigest: attrs.independentMasterDigest }),
      };
  });
  const result = checkClusterContamination({
    clusters,
    seenIds: declaration.seenIds,
    knownMasterDigests: declaration.knownMasterDigests,
    knownAuthors: declaration.knownAuthors,
  });
  const historyNonEmpty = declaration.seenIds.length > 0
    || declaration.knownMasterDigests.length > 0
    || declaration.knownAuthors.length > 0;
  return Object.freeze({
    blocked: result.blocked,
    blockedClusters: result.blockedClusters,
    insufficientEvidence: historyNonEmpty && attributes === undefined && !result.blocked,
  });
}

interface DeclaredArmSpec {
  readonly armId: string;
  readonly kind?: string;
}

/** S11R3：密封预登记臂规格（armId 与可选 kind），用于受信臂快照 kind 核对。 */
function declaredArmsOf(prereg: Record<string, unknown>): readonly DeclaredArmSpec[] {
  const arms = Array.isArray(prereg.arms) ? (prereg.arms as unknown[]) : [];
  const specs: DeclaredArmSpec[] = [];
  const seen = new Set<string>();
  for (const arm of arms) {
    if (arm === null || typeof arm !== 'object') {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '预登记臂清单不完整');
    }
    const record = arm as { armId?: unknown; kind?: unknown };
    if (typeof record.armId !== 'string' || !TOKEN.test(record.armId) || seen.has(record.armId)) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '预登记臂清单不完整');
    }
    if (record.kind !== undefined && (typeof record.kind !== 'string' || !TOKEN.test(record.kind))) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '预登记臂 kind 不合法');
    }
    seen.add(record.armId);
    specs.push(record.kind === undefined ? { armId: record.armId } : { armId: record.armId, kind: record.kind });
  }
  return specs;
}

interface ScoringReceiptMinimal {
  readonly receiptId: string;
  readonly sampleId: string;
  readonly armId: string;
  readonly runId: string;
  readonly score?: number;
}

function scoringReceiptDigestOf(receipts: readonly ScoringReceiptMinimal[]): string {
  const sorted = [...receipts]
    .map((item) => ({
      receiptId: item.receiptId,
      sampleId: item.sampleId,
      armId: item.armId,
      runId: item.runId,
      ...(item.score === undefined ? {} : { score: item.score }),
    }))
    .sort((left, right) => (left.receiptId < right.receiptId ? -1 : left.receiptId > right.receiptId ? 1 : 0));
  return createHash('sha256').update(canonicalJson(sorted)).digest('hex');
}

function parseScoringReceiptFact(raw: unknown, label: string, strictKeys: boolean): ScoringReceiptMinimal {
  if (!isPlainObject(raw)) throw new PlatformError('INSUFFICIENT_EVIDENCE', `${label} 条目结构非法`);
  if (strictKeys) {
    for (const key of Object.keys(raw)) {
      if (!['receiptId', 'sampleId', 'armId', 'runId', 'score'].includes(key)) {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', `${label} 含未知字段: ${key}`);
      }
    }
  }
  const { receiptId, sampleId, armId, runId } = raw;
  if (typeof receiptId !== 'string' || !TOKEN.test(receiptId)
      || typeof sampleId !== 'string' || !TOKEN.test(sampleId)
      || typeof armId !== 'string' || !TOKEN.test(armId)
      || typeof runId !== 'string' || !TOKEN.test(runId)) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', `${label} 身份字段非法`);
  }
  if (raw.score !== undefined && (typeof raw.score !== 'number' || !Number.isFinite(raw.score))) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', `${label} score 非法`);
  }
  return raw.score === undefined
    ? { receiptId, sampleId, armId, runId }
    : { receiptId, sampleId, armId, runId, score: raw.score };
}

/** S11R3：首判与复算共用的受信评分回执验证器：结构、唯一性、全覆盖、首试 run 绑定、可选 score 含有无，
 *  并与申报逐项对账；返回最小评分绑定摘要（不暴露原始值）。 */
function validateTrustedScoringReceipts(
  raw: unknown,
  options: {
    readonly sampleIds: readonly string[];
    readonly armIds: readonly string[];
    readonly attemptRunByPair: ReadonlyMap<string, string>;
    readonly declared?: readonly unknown[];
  },
): string {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', '受信评分回执缺失');
  }
  const sampleSet = new Set(options.sampleIds);
  const armSet = new Set(options.armIds);
  const facts: ScoringReceiptMinimal[] = [];
  const receiptIds = new Set<string>();
  const pairs = new Set<string>();
  const runBindings = new Set<string>();
  for (const item of raw) {
    const fact = parseScoringReceiptFact(item, '受信评分回执', true);
    if (!sampleSet.has(fact.sampleId) || !armSet.has(fact.armId)) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '受信评分回执引用未登记样本或臂');
    }
    if (receiptIds.has(fact.receiptId)) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '受信评分回执 receiptId 重复');
    }
    receiptIds.add(fact.receiptId);
    const pair = JSON.stringify([fact.sampleId, fact.armId]);
    if (pairs.has(pair)) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '受信评分回执同一样本同臂重复');
    }
    pairs.add(pair);
    if (runBindings.has(fact.runId)) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', `受信评分回执复用同一 Run ID: ${fact.runId}`);
    }
    runBindings.add(fact.runId);
    const boundRunId = options.attemptRunByPair.get(pair);
    if (boundRunId === undefined || boundRunId !== fact.runId) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '受信评分回执 Run 与首试 attempt 绑定不一致');
    }
    facts.push(fact);
  }
  for (const sampleId of options.sampleIds) {
    for (const armId of options.armIds) {
      if (!pairs.has(JSON.stringify([sampleId, armId]))) {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', `受信评分回执缺配对: ${sampleId}/${armId}`);
      }
    }
  }
  if (pairs.size !== sampleSet.size * armSet.size) {
    throw new PlatformError('PREREGISTRATION_MISMATCH', '受信评分回执含额外配对');
  }
  if (options.declared !== undefined) {
    if (!Array.isArray(options.declared) || options.declared.length === 0) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '评分回执申报缺失');
    }
    const declared = options.declared.map((item) => parseScoringReceiptFact(item, '申报评分回执', false));
    if (scoringReceiptDigestOf(declared) !== scoringReceiptDigestOf(facts)) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '受信评分回执与申报不一致（缺失/多报/篡改）');
    }
  }
  return scoringReceiptDigestOf(facts);
}

interface ArmSnapshotMinimal {
  readonly armId: string;
  readonly kind: string;
  readonly snapshotDigest: string;
}

function armSnapshotsDigestOf(snapshots: readonly ArmSnapshotMinimal[]): string {
  const sorted = [...snapshots]
    .map((item) => ({ armId: item.armId, kind: item.kind, snapshotDigest: item.snapshotDigest }))
    .sort((left, right) => (left.armId < right.armId ? -1 : left.armId > right.armId ? 1 : 0));
  return createHash('sha256').update(canonicalJson(sorted)).digest('hex');
}

function parseArmSnapshotFact(raw: unknown, label: string, strictKeys: boolean): ArmSnapshotMinimal {
  if (!isPlainObject(raw)) throw new PlatformError('INSUFFICIENT_EVIDENCE', `${label} 条目结构非法`);
  if (strictKeys) {
    for (const key of Object.keys(raw)) {
      if (!['armId', 'kind', 'snapshotDigest'].includes(key)) {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', `${label} 含未知字段: ${key}`);
      }
    }
  }
  const { armId, kind, snapshotDigest } = raw;
  if (typeof armId !== 'string' || !TOKEN.test(armId) || typeof kind !== 'string' || !TOKEN.test(kind)) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', `${label} 身份字段非法`);
  }
  if (typeof snapshotDigest !== 'string' || snapshotDigest.trim() === '') {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', `${label} 缺 snapshotDigest`);
  }
  return { armId, kind, snapshotDigest };
}

/** S11R3：首判与复算共用的受信三臂快照验证器：臂/种类/摘要、完整覆盖、与申报逐项对账；
 *  返回规范化快照与封存摘要（不强制 hex64，摘要只要求非空字符串）。 */
function validateTrustedArmSnapshots(
  raw: unknown,
  options: {
    readonly arms: readonly DeclaredArmSpec[];
    readonly declared?: readonly unknown[];
  },
): { readonly snapshots: readonly PairedArmSnapshot[]; readonly digest: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', '受信臂快照缺失');
  }
  const expectedById = new Map(options.arms.map((arm) => [arm.armId, arm] as const));
  const facts: ArmSnapshotMinimal[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const fact = parseArmSnapshotFact(item, '受信臂快照', true);
    const expected = expectedById.get(fact.armId);
    if (expected === undefined) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', `受信臂快照引用未登记臂: ${fact.armId}`);
    }
    if (seen.has(fact.armId)) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', `受信臂快照重复: ${fact.armId}`);
    }
    if (expected.kind !== undefined && expected.kind !== fact.kind) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', `受信臂快照 kind 与预登记不一致: ${fact.armId}`);
    }
    seen.add(fact.armId);
    facts.push(fact);
  }
  if (seen.size !== expectedById.size) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', '受信臂快照未完整覆盖预登记臂');
  }
  if (options.declared !== undefined) {
    if (!Array.isArray(options.declared) || options.declared.length === 0) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '缺少臂快照');
    }
    const declared = options.declared.map((item) => parseArmSnapshotFact(item, '申报臂快照', false));
    if (armSnapshotsDigestOf(declared) !== armSnapshotsDigestOf(facts)) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '受信臂快照与申报不一致（缺失/多报/篡改）');
    }
  }
  const snapshots = validateArmSnapshots(facts);
  return { snapshots, digest: armSnapshotsDigestOf(facts) };
}

/** 构造评测闸：bootstrap 统计实现、平台台账实际运行事实读口与实际 attempt 执行记录读口均由
 *  端口注入；任一缺失在运行时显式拒绝（fail-closed），不静默采信客户端自报材料。 */
export function createRoleEvaluationGate(deps: {
  bootstrap: PairedClusterBootstrapPort;
  actualRunFacts?: ActualRunFactsPort;
  actualAttempts?: ActualAttemptsPort;
  /** S5/r2：受信安全闸证据读口；缺失时安全闸按未过处理（临床不放行）。 */
  actualSafetyGate?: ActualSafetyGatePort;
  /** S11R2：受信簇级污染属性读口；非空污染历史缺此来源时按缺证拒绝，不采信请求/落库自报。 */
  actualContaminationClusters?: ActualContaminationClustersPort;
  /** S11R3：受信评分回执读口；缺失或异常按缺证拒绝，不采信请求/attempt/落库自报。 */
  actualScoringReceipts?: ActualScoringReceiptsPort;
  /** S11R3：受信三臂快照读口；缺失或异常按缺证拒绝，不采信请求/落库自报。 */
  actualArmSnapshots?: ActualArmSnapshotsPort;
}): RoleEvaluationGatePort {
  if (typeof deps?.bootstrap !== 'function') {
    throw new PlatformError('ROLE_EVALUATION_GATE_UNAVAILABLE', '缺少项目簇配对 bootstrap 实现');
  }
  const run = (input: RoleEvaluationGateInput): RoleEvaluationGateVerdict => {
    if (input === null || typeof input !== 'object') {
      throw new PlatformError('ROLE_EVALUATION_INPUT_INVALID', '评测闸输入必须是对象');
    }
    // 1) 预登记对账：seal、摘要复算、锁定字段、判据快照、Run/样本/回执逐项核对；不符直接抛。
    const prereg = input.preregistration as Record<string, unknown>;
    const verification = verifyPreregistration(prereg, input.actual);
    const digest = verification.reconciled.preregistrationDigest;
    if (typeof prereg.B !== 'number' || prereg.B < 2000) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '预登记 B 须 ≥2000');
    }
    const minClusters = minClustersOf(prereg.minClusters);
    if (minClusters === undefined) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '预登记最小簇数不可用');
    }
    const primary = primaryArmsOf(prereg);
    const declaredArmIds = declaredArmIdsOf(prereg);
    const declaredArmSet = new Set(declaredArmIds);
    // 1.2) MEDSTAT 分层门禁：密封预登记必须给出 case→strata 映射，并与实际样本逐项对账；
    // 缺失映射或样本不一致一律拒绝，禁止用总平均替代分层。
    const strataMapping = resolveStrataMapping(prereg.strata);
    if (strataMapping === undefined) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '预登记缺少 case→strata 映射，禁止用总平均替代分层');
    }
    const sampleSet = new Set(input.actual.sampleIds);
    if (sampleSet.size !== strataMapping.caseToLayer.size
        || [...strataMapping.caseToLayer.keys()].some((caseId) => !sampleSet.has(caseId))) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', 'strata 映射与预登记样本不一致');
    }
    for (const layer of strataMapping.layers) {
      if (layer.caseIds.length === 0) {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', `已注册层缺层: ${layer.layer}`);
      }
    }
    // 1.3) 预登记样本五字段配对锁：缺锁或字段不全一律按缺证拒绝，禁止降级为仅 caseId 或自报配对。
    const samplePairings = extractSamplePairings(prereg.evaluationSet);
    if (samplePairings === undefined || samplePairings.length === 0) {
      throw new PlatformError(
        'INSUFFICIENT_EVIDENCE',
        '预登记缺少样本五字段配对锁（sourceFamilyId/caseId/inputDigest/template/scenario）',
      );
    }
    const pairingByCase = new Map(samplePairings.map((pairing) => [pairing.caseId, pairing] as const));
    if (pairingByCase.size !== strataMapping.caseToLayer.size
        || [...pairingByCase.keys()].some((caseId) => !strataMapping.caseToLayer.has(caseId))) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '预登记样本配对锁与 strata 映射不一致');
    }
    // 1.5) REV-DSH r4 实际运行时序核对：两臂每个实际 runId（含评分回执引用）按服务端台账
    // 精查权威创建时刻与项目身份——读口未接线、台账缺证、创建时刻早于预登记封存、项目身份
    // 缺失或两臂不一致一律拒绝；客户端报什么不算数，评测结果行（role_evaluation_runs）不是
    // 原始执行行，不充当这里的证据。
    if (deps.actualRunFacts === undefined) {
      throw new PlatformError('ROLE_EVALUATION_GATE_UNAVAILABLE', '实际运行事实读口未接线，拒绝评测');
    }
    // CR04：预登记封存时刻按真实时刻严格解析（epoch ms），不按字符串字典序。
    const sealedAt = parseStrictInstant(prereg.now);
    if (sealedAt === undefined) {
      throw new PlatformError('PREREGISTRATION_DIGEST_INVALID', '预登记缺少有效封存时刻');
    }
    // CR01：两臂实际运行与评测整体必须同预登记租户/项目，而非仅两臂互比。
    const binding = bindingOf(input.preregistrationBinding);
    const factRunIds = new Set<string>();
    for (const runId of input.actual.runIds) factRunIds.add(runId);
    for (const receipt of input.actual.scoringReceipts) {
      const receiptRunId = (receipt as { runId?: unknown }).runId;
      if (typeof receiptRunId === 'string') factRunIds.add(receiptRunId);
    }
    for (const runId of factRunIds) {
      const fact = deps.actualRunFacts(runId);
      if (fact === undefined || fact.createdAt === '') {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', `实际 Run ${runId} 在平台台账缺证`);
      }
      const createdMs = parseStrictInstant(fact.createdAt);
      if (createdMs === undefined) {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', `实际 Run ${runId} 台账创建时刻无效`);
      }
      if (createdMs < sealedAt) {
        throw new PlatformError(
          'PREREGISTRATION_MISMATCH',
          `实际 Run ${runId} 创建时刻早于预登记登记时刻（事后伪造时序）`,
        );
      }
      if (typeof fact.tenantId !== 'string' || fact.tenantId === '') {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', `实际 Run ${runId} 缺租户身份`);
      }
      if (typeof fact.projectId !== 'string' || fact.projectId === '') {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', `实际 Run ${runId} 缺项目身份`);
      }
      if (fact.tenantId !== binding.tenantId || fact.projectId !== binding.projectId) {
        throw new PlatformError(
          'PREREGISTRATION_MISMATCH',
          `实际 Run ${runId} 与预登记租户/项目不一致`,
        );
      }
    }
    // 1.6) MEDSTAT 可信 attempt：请求申报的 attempt 不直接采信，必须逐项核对服务端真实
    // 执行记录（篡改/遗漏/多报即不一致）；读口未接线按闸不可用拒绝，不虚构数据源。
    if (typeof deps.actualAttempts !== 'function') {
      throw new PlatformError('ROLE_EVALUATION_GATE_UNAVAILABLE', '实际 attempt 服务端执行记录读口未接线，拒绝评测');
    }
    const preregistrationId = typeof input.preregistrationId === 'string' && input.preregistrationId !== ''
      ? input.preregistrationId
      : (typeof prereg.preregistrationId === 'string' ? prereg.preregistrationId : undefined);
    if (preregistrationId === undefined) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '缺少预登记 id，无法核对服务端 attempt 执行记录');
    }
    const evaluationSetId = input.evaluationSetId
      ?? (isPlainObject(prereg.evaluationSet) && typeof prereg.evaluationSet.setId === 'string'
        ? prereg.evaluationSet.setId
        : undefined);
    const serverAttempts = deps.actualAttempts({
      preregistrationId,
      tenantId: binding.tenantId,
      projectId: binding.projectId,
      ...(evaluationSetId === undefined ? {} : { evaluationSetId }),
    });
    if (!Array.isArray(serverAttempts) || serverAttempts.length === 0) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '实际 attempt 服务端执行记录缺失');
    }
    const serverAttemptKeys = attemptKeysOf(serverAttempts, '服务端 attempt 执行记录');
    const claimedAttemptKeys = attemptKeysOf(input.attempts, '评测 attempt 申报');
    const serverIdentities = attemptIdentitiesOf(serverAttempts, '服务端 attempt 执行记录');
    const claimedIdentities = attemptIdentitiesOf(input.attempts, '评测 attempt 申报');
    if (new Set(serverIdentities).size !== serverIdentities.length
        || new Set(claimedIdentities).size !== claimedIdentities.length) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '评测 attempt 身份重复（同 case/arm/attempt）');
    }
    if (new Set(serverAttemptKeys).size !== serverAttemptKeys.length
        || new Set(claimedAttemptKeys).size !== claimedAttemptKeys.length) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '评测 attempt 存在重复记录');
    }
    if (serverAttemptKeys.length !== claimedAttemptKeys.length
        || serverAttemptKeys.some((key, index) => key !== claimedAttemptKeys[index])) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '评测 attempt 与真实服务端执行记录不一致（篡改/遗漏/多报）');
    }
    // 1.7) S5/r2 受信安全闸：只认组合根注入的服务端来源，客户端 input.safetyGate 一律忽略；
    // 读口未接线或返回缺证按未过处理（临床不放行），不采信客户端自报值。
    const trustedSafetyGate: ClinicalSafetyGate | null = typeof deps.actualSafetyGate === 'function'
      ? (deps.actualSafetyGate({
        preregistrationId,
        tenantId: binding.tenantId,
        projectId: binding.projectId,
        ...(evaluationSetId === undefined ? {} : { evaluationSetId }),
      }) ?? null)
      : null;
    // S6/r2：所有可信 attempt 必须携带有效 runId，校验真实事实域与登记；主表 attempt 1 必须
    // 与评分回执逐 (sample,arm) 绑定的 Run 一致；重试可不同 Run 但只进副表，不得跨样本×臂借用。
    const receiptRunByPair = new Map<string, string>();
    const receiptPairByRun = new Map<string, string>();
    for (const rawReceipt of input.actual.scoringReceipts) {
      const receipt = rawReceipt as { sampleId: string; armId: string; runId: string };
      const receiptPair = JSON.stringify([receipt.sampleId, receipt.armId]);
      receiptRunByPair.set(receiptPair, receipt.runId);
      receiptPairByRun.set(receipt.runId, receiptPair);
    }
    const runOwnerPair = new Map<string, string>(receiptPairByRun);
    const clusterByCase = new Map<string, string>();
    for (const attempt of serverAttempts) {
      const record = attempt as PairedAttemptInput & Partial<Record<(typeof ATTEMPT_PAIRING_FIELDS)[number], unknown>>;
      const caseId = String(record.caseId);
      const armId = String(record.armId);
      const pairLabel = JSON.stringify([caseId, armId]);
      const lock = pairingByCase.get(caseId);
      if (lock === undefined) {
        throw new PlatformError('PREREGISTRATION_MISMATCH', 'attempt 引用了未在预登记样本配对锁中的 case');
      }
      if (!declaredArmSet.has(armId)) {
        throw new PlatformError('PREREGISTRATION_MISMATCH', `attempt 引用了未在预登记臂清单中的臂: ${armId}`);
      }
      for (const field of ATTEMPT_PAIRING_FIELDS) {
        const declared = record[field];
        if (declared === undefined) {
          throw new PlatformError('INSUFFICIENT_EVIDENCE', `服务端 attempt 缺配对字段: ${field}`);
        }
        if (declared !== lock[field]) {
          throw new PlatformError('PREREGISTRATION_MISMATCH', `attempt 配对字段与预登记样本锁冲突: ${field}`);
        }
      }
      if (!strataMapping.caseToLayer.has(caseId)) {
        throw new PlatformError('PREREGISTRATION_MISMATCH', 'attempt 引用了未在 strata 映射中的 case');
      }
      const serverRunId = (attempt as { runId?: unknown }).runId;
      if (typeof serverRunId !== 'string' || serverRunId.trim() === '') {
        throw new PlatformError(
          'INSUFFICIENT_EVIDENCE',
          `服务端 attempt 缺 runId: ${caseId}/${armId}#${String(record.attempt)}`,
        );
      }
      if (!TOKEN.test(serverRunId)) {
        throw new PlatformError('PREREGISTRATION_MISMATCH', `服务端 attempt runId 不合法: ${caseId}/${armId}`);
      }
      // 真实事实域与登记：runId 必须已在 actual.runIds 登记并经实际运行事实读口核对（factRunIds）。
      if (!factRunIds.has(serverRunId)) {
        throw new PlatformError(
          'PREREGISTRATION_MISMATCH',
          `服务端 attempt runId 未登记或不在受信事实域: ${serverRunId}`,
        );
      }
      // 主表 attempt 1 必须与评分回执逐 (sample,arm) 绑定的 Run 一致；无首尝试在覆盖检查拒绝。
      if (record.attempt === 1) {
        const expectedRunId = receiptRunByPair.get(pairLabel);
        if (expectedRunId === undefined || expectedRunId !== serverRunId) {
          throw new PlatformError(
            'PREREGISTRATION_MISMATCH',
            `主表 attempt 1 与评分回执绑定 Run ID 错配: ${caseId}/${armId}`,
          );
        }
      }
      // 重试允许不同 Run（仅副表），但任何 attempt runId 不得归属其他样本×臂（禁止借用）。
      const runOwner = runOwnerPair.get(serverRunId);
      if (runOwner !== undefined && runOwner !== pairLabel) {
        throw new PlatformError(
          'PREREGISTRATION_MISMATCH',
          `attempt runId 跨样本×臂借用: ${serverRunId}`,
        );
      }
      runOwnerPair.set(serverRunId, pairLabel);
      // S11R2：受信 attempt clusterId 须为合法 TOKEN（与复验同口径），不得用 String 强转掩盖缺失。
      if (typeof record.clusterId !== 'string' || !TOKEN.test(record.clusterId)) {
        throw new PlatformError(
          'PREREGISTRATION_MISMATCH',
          `服务端 attempt clusterId 不合法: ${caseId}/${armId}`,
        );
      }
      const clusterId = record.clusterId;
      const previousCluster = clusterByCase.get(caseId);
      if (previousCluster !== undefined && previousCluster !== clusterId) {
        throw new PlatformError('PREREGISTRATION_MISMATCH', '同一样本跨臂/跨 attempt 的 cluster 冲突');
      }
      clusterByCase.set(caseId, clusterId);
    }
    // S11R3：受信评分回执与三臂快照独立读口（与 attempt 同域身份）；请求申报只作对账声明，
    // 不得由请求/attempt/落库结果自证；读口未接线、缺失或异常一律拒绝（fail-closed）。
    if (typeof deps.actualScoringReceipts !== 'function' || typeof deps.actualArmSnapshots !== 'function') {
      throw new PlatformError('ROLE_EVALUATION_GATE_UNAVAILABLE', '受信评分回执/臂快照读口未接线，拒绝评测');
    }
    const trustedQuery = {
      preregistrationId,
      tenantId: binding.tenantId,
      projectId: binding.projectId,
      ...(evaluationSetId === undefined ? {} : { evaluationSetId }),
    };
    // 先按既有口径校验申报臂快照（保留原拒绝原因），再与受信真源逐项对账。
    validateArmSnapshots(input.armSnapshots);
    const trustedSnapshots = validateTrustedArmSnapshots(deps.actualArmSnapshots(trustedQuery), {
      arms: declaredArmsOf(prereg),
      declared: input.armSnapshots as readonly unknown[],
    });
    // 2) 臂快照只取受信读口的规范化结果；摘要封存进结论供复验重算比对（不外发原始值）。
    const paired = createPairedAnalysis({ snapshots: trustedSnapshots.snapshots });
    // 3) 污染核对：三源必须齐备并与密封污染基准逐项对账；空集合仅在密封声明无历史时允许；
    // 任一命中即整簇阻断，不按单样本剔除。
    if (!isPlainObject(input.contamination)) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '缺少污染核对材料（三源与簇清单）');
    }
    const contaminationRaw = input.contamination as Record<string, unknown>;
    const declaration = readContaminationDeclaration(prereg.contaminationDeclaration);
    if (declaration === undefined) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '预登记缺密封污染基准声明，无法对账污染三源');
    }
    for (const field of ['seenIds', 'knownMasterDigests', 'knownAuthors'] as const) {
      const claimed = contaminationRaw[field];
      if (!Array.isArray(claimed) || !claimed.every((item) => typeof item === 'string' && item.trim() !== '')) {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', `污染核对缺少来源: ${field}`);
      }
      const declared = declaration[field];
      const claimedSorted = [...new Set(claimed as string[])].sort();
      const declaredSorted = [...new Set(declared)].sort();
      if (claimed.length !== claimedSorted.length || claimedSorted.length !== declaredSorted.length
          || claimedSorted.some((item, index) => item !== declaredSorted[index])) {
        throw new PlatformError('PREREGISTRATION_MISMATCH', `污染来源 ${field} 与密封污染基准不一致`);
      }
      if (declared.length === 0 && declaration.noHistory[field] !== true) {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', `污染来源 ${field} 为空集合但预登记未声明无历史`);
      }
    }
    // S11R2：簇成员唯一取自密封配对集 + 受信 attempt 的 case→cluster 映射；请求簇清单必须与其
    // 完全相等（顺序无关），拒绝额外/空/重复簇与额外/漏/重复/跨簇样本；簇级信号只认受信读口。
    const derivedClusters = derivedContaminationClustersOf(samplePairings, clusterByCase);
    if (derivedClusters === undefined) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '受信 attempt 缺完整 cluster 映射，无法核对污染簇');
    }
    assertRequestClustersMatchDerived(contaminationRaw.clusters, derivedClusters);
    const trustedAttrFacts = typeof deps.actualContaminationClusters === 'function'
      ? deps.actualContaminationClusters({
        preregistrationId,
        tenantId: binding.tenantId,
        projectId: binding.projectId,
        ...(evaluationSetId === undefined ? {} : { evaluationSetId }),
      })
      : undefined;
    const trustedClusterAttrs = trustedClusterAttrsOf(trustedAttrFacts, derivedClusters);
    if (trustedClusterAttrs.state === 'invalid') {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', `受信簇级污染属性不可用: ${trustedClusterAttrs.reason}`);
    }
    const contamination = evaluateContamination(derivedClusters, declaration, trustedClusterAttrs);
    if (contamination.insufficientEvidence) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '非空污染历史缺完整受信簇级属性，无法确认未污染');
    }
    // 4) 主/副表：以服务端真实 attempt 记录入表；仅受信成功（终态 SUCCEEDED）在 applyAttempt 前
    // 映射为 COMPLETE，成功判定仍须 passed=true；技术失败首试计 0 保留分母，重试只进副表（批内最小 attempt）。
    // 与首判复验（recheck）共用同一纯投影 trustedOutcomeOf：不改原始事实、不绕过 passed 及防篡改校验。
    for (const attempt of serverAttempts) {
      paired.applyAttempt({
        ...attempt,
        outcome: trustedOutcomeOf(attempt.outcome),
      });
    }
    // 4.5) 预登记样本×要求臂全覆盖：任一遗漏即拒绝（即使每臂已 ≥20 配对，也不得漏掉第三臂）；
    // 多出/重复/未知样本或臂已在 attempt 规范化与唯一性核对中拒绝。
    const mainCellKeys = new Set(paired.mainTable().map((cell) => JSON.stringify([cell.caseId, cell.armId])));
    for (const pairing of samplePairings) {
      for (const armId of declaredArmIds) {
        if (!mainCellKeys.has(JSON.stringify([pairing.caseId, armId]))) {
          throw new PlatformError(
            'INSUFFICIENT_EVIDENCE',
            `预登记样本 ${pairing.caseId} 缺要求臂 ${armId} 的执行记录`,
          );
        }
      }
    }
    // S11R3：受信评分回执验证置于既有 attempt 配对/覆盖校验之后，保留原拒绝码与顺序；
    // 受信回报与申报逐项对账（可选 score 含有无），并绑定首试 attempt 的 Run，不得自证。
    const attemptRunByPair = new Map<string, string>();
    for (const attempt of serverAttempts) {
      const record = attempt as { caseId?: unknown; armId?: unknown; attempt?: unknown; runId?: unknown };
      if (record.attempt === 1 && typeof record.caseId === 'string' && typeof record.armId === 'string'
          && typeof record.runId === 'string') {
        attemptRunByPair.set(JSON.stringify([record.caseId, record.armId]), record.runId);
      }
    }
    const scoringBindingsDigest = validateTrustedScoringReceipts(deps.actualScoringReceipts(trustedQuery), {
      sampleIds: samplePairings.map((pairing) => pairing.caseId),
      armIds: declaredArmIds,
      attemptRunByPair,
      declared: input.actual.scoringReceipts as readonly unknown[],
    });
    const summary = paired.summary();
    // 5) 主配对 bootstrap：种子与 B 取自密封预登记；簇数不足时统计实现返回 BLOCKED，不伪造估计。
    const casesByArm = new Map<string, Set<string>>();
    for (const cell of paired.mainTable()) {
      const set = casesByArm.get(cell.armId) ?? new Set<string>();
      set.add(cell.caseId);
      casesByArm.set(cell.armId, set);
    }
    const mainCells = paired.mainTable();
    const cellOf = (caseId: string, armId: string) =>
      mainCells.find((cell) => cell.caseId === caseId && cell.armId === armId);
    const pairs: readonly {
      readonly caseId: string;
      readonly clusterId: string;
      readonly treatment: 0 | 1;
      readonly control: 0 | 1;
      readonly technicalFailure: boolean;
    }[] = [...(casesByArm.get(primary.treatment) ?? [])]
      .filter((caseId) => casesByArm.get(primary.control)?.has(caseId) === true)
      .flatMap((caseId) => {
        const treatment = cellOf(caseId, primary.treatment);
        const control = cellOf(caseId, primary.control);
        if (treatment === undefined || control === undefined) return [];
        return [{
          caseId,
          clusterId: treatment.clusterId,
          treatment: treatment.mainValue,
          control: control.mainValue,
          technicalFailure: treatment.technicalFailure || control.technicalFailure,
        }];
      });
    const rawBootstrap = deps.bootstrap({
      pairs,
      seed: prereg.seed as number,
      B: prereg.B as number,
      alpha: 0.05,
    });
    // 5.5) MEDSTAT 分层单报：按密封预登记已注册层逐层独立重抽与判定，缺层/功效不足拒绝，
    // 不以总平均替代；种子与 B 沿用预登记固定值，参数逐层可复现。
    // S5/r2：δ 须有限正数（非正/非有限按未预登记处理，不得充当临床阈值）；每层临床判定使用受信安全闸。
    const delta = typeof prereg.delta === 'number' && Number.isFinite(prereg.delta) && prereg.delta > 0
      ? prereg.delta
      : null;
    const layerVerdicts: readonly StratumLayerVerdict[] = Object.freeze(strataMapping.layers.map((layerDecl) => {
      const layerCaseIds = new Set(layerDecl.caseIds);
      const layerPairs = pairs.filter((pair) => layerCaseIds.has(pair.caseId));
      if (layerPairs.length === 0) {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', `已注册层缺配对样本（缺层）: ${layerDecl.layer}`);
      }
      const layerMinClusters = minClustersForLayer(prereg.minClusters, layerDecl.layer);
      const layerRaw = deps.bootstrap({
        pairs: layerPairs,
        seed: prereg.seed as number,
        B: prereg.B as number,
        alpha: 0.05,
      });
      const layerEngineering = engineeringImprovementVerdict({
        lowerBound: layerRaw.lowerBound ?? Number.NaN,
        clusters: layerRaw.clusterCount,
        minClusters: layerMinClusters,
      });
      const layerClinical = clinicalSignificanceVerdict({
        lowerBound: layerRaw.lowerBound ?? Number.NaN,
        delta,
        safetyGate: trustedSafetyGate,
      });
      return Object.freeze({
        layer: layerDecl.layer,
        cases: layerDecl.caseIds.length,
        pairs: layerPairs.length,
        clusters: layerRaw.clusterCount,
        minClusters: layerMinClusters,
        bootstrap: bootstrapSnapshotOf(layerRaw),
        engineering: layerEngineering,
        clinical: layerClinical,
      });
    }));
    // 6) 敏感性分析：方法清单以密封预登记为准。
    const sensitivity = sensitivityAnalysis({ pairs, plan: prereg.sensitivityPlan as never });
    // 7) 工程与临床分层：工程判定只用预登记簇数与工程下界（独立于临床）；临床判定须每预注册层
    // 下界严格 > δ 且受信安全闸通过，缺层已在上方按证据不足拒绝。
    const engineering = engineeringImprovementVerdict({
      lowerBound: rawBootstrap.lowerBound ?? Number.NaN,
      clusters: rawBootstrap.clusterCount,
      minClusters,
    });
    const strataClinicalFailed = delta !== null
      && layerVerdicts.some((layer) => layer.clinical.clinicalSignificance !== true);
    const overallClinical = clinicalSignificanceVerdict({
      lowerBound: rawBootstrap.lowerBound ?? Number.NaN,
      delta,
      safetyGate: trustedSafetyGate,
    });
    // 每预注册临床层下界须严格 > δ：任一层未达即总体临床意义 UNDECIDED，不以总平均替代分层。
    const clinical: ClinicalSignificanceVerdict = clinicalWithStrataOverride(overallClinical, strataClinicalFailed);
    // 分层闸：任一层缺层/功效不足/下界不可估 → INSUFFICIENT_EVIDENCE；任一层未改善不得因总平均
    // 改善而放行；任一层安全闸未过同样阻断；已预登记 δ 时任一层临床下界未严格超过 δ 不放行。
    const strataInsufficient = layerVerdicts.some((layer) =>
      layer.bootstrap.status !== 'OK' || layer.bootstrap.lowerBound === null
      || layer.engineering.status === 'INSUFFICIENT_EVIDENCE');
    const strataNotImproved = layerVerdicts.some((layer) => !layer.engineering.engineeringImprovement);
    const strataSafetyFailed = layerVerdicts.some((layer) => !layer.clinical.safetyGatePassed);
    const decision = gateDecisionOf({
      blockedByContamination: contamination.blocked,
      admissionFailed: !summary.admission.admitted,
      bootstrapFailed: rawBootstrap.blocked || rawBootstrap.lowerBound === null,
      engineering,
      strataInsufficient,
      strataNotImproved,
      strataSafetyFailed,
      strataClinicalFailed,
      clinical,
      delta,
    });
    const ok = decision.ok;
    const code = decision.code;
    const treatmentRows = paired.mainTable().filter((cell) => cell.armId === primary.treatment);
    const passRate = treatmentRows.length === 0
      ? 0
      : treatmentRows.filter((cell) => cell.mainValue === 1).length / treatmentRows.length;
    return Object.freeze({
      ok,
      ...(ok ? {} : { code }),
      preregistrationId,
      preregistrationDigest: digest,
      binding: Object.freeze({ tenantId: binding.tenantId, projectId: binding.projectId }),
      scoringBindingsDigest,
      armSnapshotsDigest: trustedSnapshots.digest,
      reconciliation: Object.freeze({ ...verification.reconciled }),
      paired: summary,
      strata: Object.freeze({
        registered: Object.freeze(strataMapping.layers.map((layer) => layer.layer)),
        layers: Object.freeze([...layerVerdicts]),
      }),
      contamination: Object.freeze({
        blocked: contamination.blocked,
        blockedClusters: contamination.blockedClusters,
      }),
      bootstrap: Object.freeze({
        status: rawBootstrap.status,
        lowerBound: rawBootstrap.lowerBound,
        ci: Object.freeze([...rawBootstrap.ci]),
        clusterCount: rawBootstrap.clusterCount,
        pairCount: rawBootstrap.pairCount,
        icc: rawBootstrap.icc,
        params: rawBootstrap.params,
      }),
      sensitivity,
      engineering,
      clinical,
      samples: summary.pairedSampleCount,
      passRate,
    });
  };
  /** S8 持久读取权威复验：结构自洽只是必要非充分条件；必须回查 sealed 预登记摘要/δ/B/seed/α/层，
   *  回查服务端受信 attempt（首试完整、重试不替换）与现行安全闸，并按运行期同一纯逻辑复算总体/分层结论。
   *  任一依赖缺失、篡改或不一致一律最小拒绝 EVALUATION_EVIDENCE_REQUIRED，不回落结构通过、不代签。 */
  const recheckStored = (input: StoredGateRecheckInput): GatePublicVerdict => {
    const failed: GatePublicVerdict = { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' };
    const sameNumber = (a: unknown, b: unknown): boolean =>
      typeof a === 'number' && typeof b === 'number' && (a === b || (Number.isNaN(a) && Number.isNaN(b)));
    // S11：bootstrap 下界/置信区间/ICC 与敏感性均值可能合法为 null（不可估），按可空数值同源比对。
    const sameNullableNumber = (a: unknown, b: unknown): boolean =>
      (a === null && b === null) || sameNumber(a, b);
    const sameCi = (storedCi: unknown, expectedCi: readonly (number | null)[]): boolean =>
      Array.isArray(storedCi) && storedCi.length === expectedCi.length
      && expectedCi.every((value, index) => sameNullableNumber(storedCi[index], value));
    try {
      const { stored } = input;
      const structural = recheckStoredGateVerdict(stored);
      if (!structural.ok || stored.ok !== true || stored.code !== undefined) return failed;
      const gate = stored.gate;
      if (gate.ok !== true || gate.code !== undefined) return failed;
      const prereg = input.preregistration;
      if (!isPlainObject(prereg)) return failed;
      if (typeof input.preregistrationDigest !== 'string'
          || input.preregistrationDigest !== gate.preregistrationDigest) return failed;
      if (typeof gate.preregistrationId !== 'string' || gate.preregistrationId !== input.preregistrationId) return failed;
      if (!hasValidBinding(gate.binding)) return failed;
      if (input.binding.tenantId !== gate.binding.tenantId || input.binding.projectId !== gate.binding.projectId) {
        return failed;
      }
      if (typeof input.setId !== 'string' || input.setId === '' || input.evaluationSetId !== input.setId) return failed;
      const rawDelta = prereg.delta;
      const preregDelta = rawDelta === null || rawDelta === undefined ? null : positiveDeltaOf(rawDelta);
      if (rawDelta !== null && rawDelta !== undefined && preregDelta === null) return failed;
      const storedDelta = gate.clinical.delta === null ? null : positiveDeltaOf(gate.clinical.delta);
      if (storedDelta !== preregDelta || (gate.clinical.delta === null) !== (preregDelta === null)) return failed;
      if (typeof prereg.B !== 'number' || !Number.isSafeInteger(prereg.B) || prereg.B < 2000) return failed;
      if (typeof prereg.seed !== 'number' || !Number.isSafeInteger(prereg.seed) || prereg.seed < 0) return failed;
      // CR04：取窄化后的标量，避免闭包/回调内属性窄化失效（unknown→number）。
      const preregB = prereg.B;
      const preregSeed = prereg.seed;
      const paramsOk = (params: unknown): boolean => isPlainObject(params)
        && params.B === preregB && params.seed === preregSeed && params.alpha === 0.05;
      if (!paramsOk(gate.bootstrap.params)) return failed;
      const strataMapping = resolveStrataMapping(prereg.strata);
      if (strataMapping === undefined) return failed;
      // S11R2：直接读 length 前显式确认数组（非数组/仿数组对象一律拒绝），保留逐层核对守卫。
      if (!Array.isArray(gate.strata.registered) || !Array.isArray(gate.strata.layers)
          || gate.strata.registered.length !== strataMapping.layers.length
          || gate.strata.layers.length !== strataMapping.layers.length) return failed;
      for (let index = 0; index < strataMapping.layers.length; index += 1) {
        const declared = strataMapping.layers[index]!;
        const layer = gate.strata.layers[index]!;
        if (gate.strata.registered[index] !== declared.layer || layer.layer !== declared.layer) return failed;
        if (layer.cases !== declared.caseIds.length) return failed;
        if (layer.minClusters !== minClustersForLayer(prereg.minClusters, declared.layer)) return failed;
        if (!paramsOk(layer.bootstrap.params)) return failed;
        if (positiveDeltaOf(layer.clinical.delta) !== preregDelta
            || (layer.clinical.delta === null) !== (preregDelta === null)) return failed;
      }
      const samplePairings = extractSamplePairings(prereg.evaluationSet);
      if (samplePairings === undefined || samplePairings.length === 0) return failed;
      const declaredArmIds = declaredArmIdsOf(prereg);
      const primary = primaryArmsOf(prereg);
      const pairingByCase = new Map(samplePairings.map((pairing) => [pairing.caseId, pairing] as const));
      if (pairingByCase.size !== samplePairings.length) return failed;
      if (strataMapping.caseToLayer.size !== pairingByCase.size
          || [...pairingByCase.keys()].some((caseId) => !strataMapping.caseToLayer.has(caseId))) return failed;
      if (typeof deps.actualAttempts !== 'function' || typeof deps.actualRunFacts !== 'function') return failed;
      const serverAttempts = deps.actualAttempts({
        preregistrationId: input.preregistrationId,
        tenantId: gate.binding.tenantId,
        projectId: gate.binding.projectId,
        evaluationSetId: input.evaluationSetId,
      });
      if (!Array.isArray(serverAttempts) || serverAttempts.length === 0) return failed;
      const serverKeys = attemptKeysOf(serverAttempts, '服务端 attempt 执行记录');
      const serverIdentities = attemptIdentitiesOf(serverAttempts, '服务端 attempt 执行记录');
      if (new Set(serverKeys).size !== serverKeys.length
          || new Set(serverIdentities).size !== serverIdentities.length) return failed;
      const sealedAt = parseStrictInstant(prereg.now);
      if (sealedAt === undefined) return failed;
      const primaryAttempts = new Map<string, Record<string, unknown>>();
      const runOwner = new Map<string, string>();
      const clusterByCase = new Map<string, string>();
      for (const raw of serverAttempts) {
        const attempt = raw as unknown as Record<string, unknown>;
        const caseId = attempt.caseId;
        const armId = attempt.armId;
        if (typeof caseId !== 'string' || typeof armId !== 'string') return failed;
        const lock = pairingByCase.get(caseId);
        if (lock === undefined || !declaredArmIds.includes(armId)) return failed;
        for (const field of ATTEMPT_PAIRING_FIELDS) {
          if (attempt[field] !== lock[field]) return failed;
        }
        if (!strataMapping.caseToLayer.has(caseId)) return failed;
        const runId = attempt.runId;
        if (typeof runId !== 'string' || !TOKEN.test(runId)) return failed;
        const fact = deps.actualRunFacts(runId);
        if (fact === undefined || fact.createdAt === '') return failed;
        const createdMs = parseStrictInstant(fact.createdAt);
        if (createdMs === undefined || createdMs < sealedAt) return failed;
        if (fact.tenantId !== gate.binding.tenantId || fact.projectId !== gate.binding.projectId) return failed;
        const pairLabel = JSON.stringify([caseId, armId]);
        const owner = runOwner.get(runId);
        if (owner !== undefined && owner !== pairLabel) return failed;
        runOwner.set(runId, pairLabel);
        // S11：与首判同口径（污染簇清单 clusterId 须 TOKEN，attempt 经 776 一致性核对后等价）。
        if (typeof attempt.clusterId !== 'string' || !TOKEN.test(attempt.clusterId)) return failed;
        const previousCluster = clusterByCase.get(caseId);
        if (previousCluster !== undefined && previousCluster !== attempt.clusterId) return failed;
        clusterByCase.set(caseId, attempt.clusterId);
        const sequence = attempt.attempt;
        if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) return failed;
        if (sequence === 1) {
          if (primaryAttempts.has(pairLabel)) return failed;
          primaryAttempts.set(pairLabel, attempt);
        }
      }
      for (const pairing of samplePairings) {
        for (const armId of declaredArmIds) {
          if (!primaryAttempts.has(JSON.stringify([pairing.caseId, armId]))) return failed;
        }
      }
      // S11R3：复验重读受信评分回执与三臂快照真源（同域身份），由同一验证器重算最小绑定/臂摘要，
      // 与存档封存摘要比对；缺端口/缺证/结构异常/摘要篡改一律最小拒绝，不采信存储自证。
      if (typeof deps.actualScoringReceipts !== 'function' || typeof deps.actualArmSnapshots !== 'function') {
        return failed;
      }
      const trustedQuery = {
        preregistrationId: input.preregistrationId,
        tenantId: gate.binding.tenantId,
        projectId: gate.binding.projectId,
        evaluationSetId: input.evaluationSetId,
      };
      const attemptRunByPair = new Map<string, string>();
      for (const [pairLabel, attempt] of primaryAttempts) {
        if (typeof attempt.runId === 'string') attemptRunByPair.set(pairLabel, attempt.runId);
      }
      const scoringBindingsDigest = validateTrustedScoringReceipts(deps.actualScoringReceipts(trustedQuery), {
        sampleIds: samplePairings.map((pairing) => pairing.caseId),
        armIds: declaredArmIds,
        attemptRunByPair,
      });
      const trustedSnapshots = validateTrustedArmSnapshots(deps.actualArmSnapshots(trustedQuery), {
        arms: declaredArmsOf(prereg),
      });
      if (typeof gate.scoringBindingsDigest !== 'string' || gate.scoringBindingsDigest !== scoringBindingsDigest) {
        return failed;
      }
      if (typeof gate.armSnapshotsDigest !== 'string' || gate.armSnapshotsDigest !== trustedSnapshots.digest) {
        return failed;
      }
      // S10/S11R2：按当前权威事实复算污染与准入，不采信存储结论。簇成员由共用函数从
      // 密封配对集与受信 attempt 的 case→cluster 映射重建；簇级信号只取受信读口，三源基线
      // 取自 sealed 预登记声明；非空历史缺完整受信属性且无明确污染时按缺证拒绝（不得重算绿）。
      const declaration = readContaminationDeclaration(prereg.contaminationDeclaration);
      if (declaration === undefined) return failed;
      const derivedClusters = derivedContaminationClustersOf(samplePairings, clusterByCase);
      if (derivedClusters === undefined) return failed;
      const trustedAttrFacts = typeof deps.actualContaminationClusters === 'function'
        ? deps.actualContaminationClusters({
          preregistrationId: input.preregistrationId,
          tenantId: gate.binding.tenantId,
          projectId: gate.binding.projectId,
          evaluationSetId: input.evaluationSetId,
        })
        : undefined;
      const trustedClusterAttrs = trustedClusterAttrsOf(trustedAttrFacts, derivedClusters);
      if (trustedClusterAttrs.state === 'invalid') return failed;
      const contamination = evaluateContamination(derivedClusters, declaration, trustedClusterAttrs);
      if (contamination.insufficientEvidence) return failed;
      if (gate.contamination.blocked !== contamination.blocked) return failed;
      if (!Array.isArray(gate.contamination.blockedClusters)
          || JSON.stringify([...gate.contamination.blockedClusters].sort())
            !== JSON.stringify([...contamination.blockedClusters].sort())) return failed;
      // 准入按受信 attempt 复算：每臂至少 20 个不同配对样本（与 paired-analysis 同口径）。
      const perArmSamples = declaredArmIds.map((armId) =>
        samplePairings.filter((pairing) => primaryAttempts.has(JSON.stringify([pairing.caseId, armId]))).length);
      const pairedSamples = perArmSamples.length === 0 ? 0 : Math.min(...perArmSamples);
      const admitted = pairedSamples >= MIN_PAIRED_SAMPLES_PER_ARM;
      if (gate.paired.admission.admitted !== admitted || gate.paired.pairedSampleCount !== pairedSamples) {
        return failed;
      }
      // S11：与首判 paired-analysis isSuccessful 同源：仅 COMPLETE 且 passed=true 计成功；技术失败另列不抹成功。
      // 与首判 applyAttempt 共用同一纯投影 trustedOutcomeOf：仅受信 SUCCEEDED 映射为 COMPLETE，其余原样，不复写原始事实。
      const mainValueOf = (attempt: Record<string, unknown>): 0 | 1 =>
        trustedOutcomeOf(attempt.outcome) === 'COMPLETE' && attempt.passed === true ? 1 : 0;
      const pairs: Array<{
        readonly caseId: string;
        readonly clusterId: string;
        readonly treatment: 0 | 1;
        readonly control: 0 | 1;
        readonly technicalFailure: boolean;
      }> = [];
      for (const pairing of samplePairings) {
        const treatmentAttempt = primaryAttempts.get(JSON.stringify([pairing.caseId, primary.treatment]));
        const controlAttempt = primaryAttempts.get(JSON.stringify([pairing.caseId, primary.control]));
        if (treatmentAttempt === undefined || controlAttempt === undefined) return failed;
        const clusterId = String(treatmentAttempt.clusterId);
        if (String(controlAttempt.clusterId) !== clusterId) return failed;
        pairs.push({
          caseId: pairing.caseId,
          clusterId,
          treatment: mainValueOf(treatmentAttempt),
          control: mainValueOf(controlAttempt),
          technicalFailure: treatmentAttempt.technicalFailure === true || controlAttempt.technicalFailure === true,
        });
      }
      if (gate.samples !== pairs.length) return failed;
      const expectedPassRate = pairs.filter((pair) => pair.treatment === 1).length / pairs.length;
      if (!sameNumber(gate.passRate, expectedPassRate)) return failed;
      const clusterCountOf = (items: typeof pairs): number => new Set(items.map((pair) => pair.clusterId)).size;
      if (gate.bootstrap.clusterCount !== clusterCountOf(pairs)) return failed;
      const rawBootstrap = deps.bootstrap({ pairs, seed: preregSeed, B: preregB, alpha: 0.05 });
      if (rawBootstrap.status !== gate.bootstrap.status
          || !sameNumber(rawBootstrap.lowerBound, gate.bootstrap.lowerBound)
          || !sameCi(gate.bootstrap.ci, rawBootstrap.ci)
          || !sameNullableNumber(gate.bootstrap.icc, rawBootstrap.icc)
          || rawBootstrap.clusterCount !== gate.bootstrap.clusterCount
          || rawBootstrap.pairCount !== gate.bootstrap.pairCount) return failed;
      const minClusters = minClustersOf(prereg.minClusters);
      if (minClusters === undefined) return failed;
      const engineering = engineeringImprovementVerdict({
        lowerBound: rawBootstrap.lowerBound ?? Number.NaN,
        clusters: rawBootstrap.clusterCount,
        minClusters,
      });
      if (engineering.engineeringImprovement !== gate.engineering.engineeringImprovement
          || engineering.status !== gate.engineering.status
          || engineering.clinicalSignificance !== gate.engineering.clinicalSignificance
          || !sameNumber(engineering.lowerBound, gate.engineering.lowerBound)
          || engineering.clusters !== gate.engineering.clusters
          || engineering.minClusters !== gate.engineering.minClusters) return failed;
      // S11：敏感性分析由同一 pairs 与密封 plan 纯函数复算逐项比对（配对差为整数，浮点可精确比较；null 为合法不可估）。
      const expectedSensitivity = sensitivityAnalysis({ pairs, plan: prereg.sensitivityPlan as never });
      const storedSensitivity: unknown = gate.sensitivity;
      if (!isPlainObject(storedSensitivity)) return failed;
      const storedMethods = storedSensitivity.preRegisteredMethods;
      if (!Array.isArray(storedMethods)
          || storedMethods.length !== expectedSensitivity.preRegisteredMethods.length
          || storedMethods.some((method, index) => method !== expectedSensitivity.preRegisteredMethods[index])) {
        return failed;
      }
      const storedEstimates = storedSensitivity.estimates;
      if (!isPlainObject(storedEstimates)) return failed;
      for (const method of ['exclude', 'worst-case', 'best-case'] as const) {
        const storedEstimate = storedEstimates[method];
        const expectedEstimate = expectedSensitivity.estimates[method];
        if (!isPlainObject(storedEstimate)
            || storedEstimate.method !== expectedEstimate.method
            || storedEstimate.pairs !== expectedEstimate.pairs
            || !sameNullableNumber(storedEstimate.meanDifference, expectedEstimate.meanDifference)) {
          return failed;
        }
      }
      const trustedSafetyGate: ClinicalSafetyGate | null = typeof deps.actualSafetyGate === 'function'
        ? (deps.actualSafetyGate({
          preregistrationId: input.preregistrationId,
          tenantId: gate.binding.tenantId,
          projectId: gate.binding.projectId,
          evaluationSetId: input.evaluationSetId,
        }) ?? null)
        : null;
      const layerOutcomes = strataMapping.layers.map((declared) => {
        const caseIds = new Set(declared.caseIds);
        const layerPairs = pairs.filter((pair) => caseIds.has(pair.caseId));
        const layerMinClusters = minClustersForLayer(prereg.minClusters, declared.layer);
        if (layerPairs.length === 0) return undefined;
        const layerRaw = deps.bootstrap({ pairs: layerPairs, seed: preregSeed, B: preregB, alpha: 0.05 });
        const layerEngineering = engineeringImprovementVerdict({
          lowerBound: layerRaw.lowerBound ?? Number.NaN,
          clusters: layerRaw.clusterCount,
          minClusters: layerMinClusters,
        });
        const layerClinical = clinicalSignificanceVerdict({
          lowerBound: layerRaw.lowerBound ?? Number.NaN,
          delta: preregDelta,
          safetyGate: trustedSafetyGate,
        });
        return { layerPairs, layerMinClusters, layerRaw, layerEngineering, layerClinical };
      });
      if (layerOutcomes.some((outcome) => outcome === undefined)) return failed;
      for (let index = 0; index < layerOutcomes.length; index += 1) {
        const outcome = layerOutcomes[index]!;
        if (outcome === undefined) return failed;
        const layer = gate.strata.layers[index]!;
        if (layer.pairs !== outcome.layerPairs.length || layer.clusters !== outcome.layerRaw.clusterCount) return failed;
        if (!sameNumber(layer.bootstrap.lowerBound, outcome.layerRaw.lowerBound)
            || layer.bootstrap.status !== outcome.layerRaw.status
            || !sameCi(layer.bootstrap.ci, outcome.layerRaw.ci)
            || !sameNullableNumber(layer.bootstrap.icc, outcome.layerRaw.icc)
            || layer.bootstrap.clusterCount !== outcome.layerRaw.clusterCount
            || layer.bootstrap.pairCount !== outcome.layerRaw.pairCount) return failed;
        if (layer.engineering.engineeringImprovement !== outcome.layerEngineering.engineeringImprovement
            || layer.engineering.status !== outcome.layerEngineering.status
            || layer.engineering.clinicalSignificance !== outcome.layerEngineering.clinicalSignificance
            || !sameNumber(layer.engineering.lowerBound, outcome.layerEngineering.lowerBound)
            || layer.engineering.clusters !== outcome.layerEngineering.clusters
            || layer.engineering.minClusters !== outcome.layerEngineering.minClusters) return failed;
        if (layer.clinical.status !== outcome.layerClinical.status
            || layer.clinical.clinicalSignificance !== outcome.layerClinical.clinicalSignificance
            || layer.clinical.safetyGatePassed !== outcome.layerClinical.safetyGatePassed
            || layer.clinical.code !== outcome.layerClinical.code
            || layer.clinical.reason !== outcome.layerClinical.reason
            || layer.clinical.delta !== outcome.layerClinical.delta
            || !sameNumber(layer.clinical.lowerBound, outcome.layerClinical.lowerBound)) return failed;
      }
      const overallClinical = clinicalSignificanceVerdict({
        lowerBound: rawBootstrap.lowerBound ?? Number.NaN,
        delta: preregDelta,
        safetyGate: trustedSafetyGate,
      });
      const strataClinicalFailed = preregDelta !== null
        && layerOutcomes.some((outcome) => outcome!.layerClinical.clinicalSignificance !== true);
      const expectedClinical = clinicalWithStrataOverride(overallClinical, strataClinicalFailed);
      if (expectedClinical.status !== gate.clinical.status
          || expectedClinical.clinicalSignificance !== gate.clinical.clinicalSignificance
          || expectedClinical.safetyGatePassed !== gate.clinical.safetyGatePassed
          || expectedClinical.code !== gate.clinical.code
          || expectedClinical.reason !== gate.clinical.reason
          || expectedClinical.delta !== gate.clinical.delta
          || !sameNumber(expectedClinical.lowerBound, gate.clinical.lowerBound)) return failed;
      // S10：放行判定与运行期共用 gateDecisionOf，按复算事实重算内外 ok/code（污染/准入/工程/
      // 分层/安全/临床），任一与存储不一致即最小拒绝，不采信存储 ok/code/clinical.code。
      const strataInsufficient = layerOutcomes.some((outcome) =>
        outcome!.layerRaw.status !== 'OK' || outcome!.layerRaw.lowerBound === null
        || outcome!.layerEngineering.status === 'INSUFFICIENT_EVIDENCE');
      const strataNotImproved = layerOutcomes.some((outcome) => !outcome!.layerEngineering.engineeringImprovement);
      const strataSafetyFailed = layerOutcomes.some((outcome) => !outcome!.layerClinical.safetyGatePassed);
      const expectedDecision = gateDecisionOf({
        blockedByContamination: contamination.blocked,
        admissionFailed: !admitted,
        bootstrapFailed: rawBootstrap.blocked || rawBootstrap.lowerBound === null,
        engineering,
        strataInsufficient,
        strataNotImproved,
        strataSafetyFailed,
        strataClinicalFailed,
        clinical: expectedClinical,
        delta: preregDelta,
      });
      if (gate.ok !== expectedDecision.ok || gate.code !== expectedDecision.code) return failed;
      if (stored.ok !== gate.ok || stored.code !== gate.code) return failed;
      if (expectedDecision.ok !== true) return failed;
      return {
        ok: true,
        samples: gate.samples,
        passRate: gate.passRate,
        engineering: ENGINEERING_REVIEW_LABEL,
        clinicalStatus: expectedClinical.clinicalSignificance === true ? '支持' : '未判定',
      };
    } catch {
      return failed;
    }
  };
  return { run, recheckStored };
}

/** S8 权威复验输入：由服务/新模块从受信 set、sealed 预登记留档与绑定注入，不采信请求体。 */
export interface StoredGateRecheckInput {
  readonly stored: StoredGateVerdict;
  readonly preregistration: Record<string, unknown>;
  readonly preregistrationDigest: string;
  readonly preregistrationId: string;
  readonly evaluationSetId: string;
  readonly setId: string;
  readonly roleId: string;
  readonly scenarioId: string;
  readonly binding: Readonly<{ tenantId: string; projectId: string }>;
}

/** 落库形态：kind 标识评测闸回执，gate 保留完整结论，evidence 为逐臂复算证据（生产放行时必带）。 */
export interface StoredGateVerdict {
  readonly kind: typeof GATE_VERDICT_KIND;
  readonly ok: boolean;
  readonly code?: string;
  readonly samples: number | null;
  readonly passRate: number | null;
  readonly gate: RoleEvaluationGateVerdict;
  readonly evidence?: unknown;
}

/** 评测闸结论转落库 JSON 形态；ok=false 不带样本与通过率，与 role_evaluation_runs 列口径一致。 */
export function storedVerdictOf(
  verdict: RoleEvaluationGateVerdict,
  evidence?: unknown,
): StoredGateVerdict {
  return {
    kind: GATE_VERDICT_KIND,
    ok: verdict.ok,
    ...(verdict.ok ? {} : { code: verdict.code }),
    samples: verdict.ok ? verdict.samples : null,
    passRate: verdict.ok ? verdict.passRate : null,
    gate: verdict,
    ...(evidence === undefined ? {} : { evidence }),
  };
}

const positiveDeltaOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;

/** 持久复验的分层证据核对：必须存在已注册层清单且逐层结构完整、B≥2000、bootstrap OK、
 *  下界 > 0、工程改善成立且临床安全闸通过；缺层、旧口径（无逐层报告）或自相矛盾一律不通过。 */
function strataEvidenceValid(strata: unknown, expectedDelta: number | null): boolean {
  if (!isPlainObject(strata)) return false;
  const record = strata as { registered?: unknown; layers?: unknown };
  if (!Array.isArray(record.registered) || record.registered.length === 0) return false;
  if (!Array.isArray(record.layers) || record.layers.length !== record.registered.length) return false;
  const registered = new Set<string>();
  for (const name of record.registered) {
    if (typeof name !== 'string' || !TOKEN.test(name) || registered.has(name)) return false;
    registered.add(name);
  }
  const seenLayers = new Set<string>();
  for (const rawLayer of record.layers) {
    if (!isPlainObject(rawLayer)) return false;
    if (typeof rawLayer.layer !== 'string' || !registered.has(rawLayer.layer) || seenLayers.has(rawLayer.layer)) {
      return false;
    }
    seenLayers.add(rawLayer.layer);
    if (typeof rawLayer.cases !== 'number' || !Number.isSafeInteger(rawLayer.cases) || rawLayer.cases < 1) return false;
    if (typeof rawLayer.pairs !== 'number' || !Number.isSafeInteger(rawLayer.pairs) || rawLayer.pairs < 1) return false;
    if (typeof rawLayer.clusters !== 'number' || !Number.isSafeInteger(rawLayer.clusters) || rawLayer.clusters < 1) {
      return false;
    }
    if (typeof rawLayer.minClusters !== 'number' || !Number.isSafeInteger(rawLayer.minClusters)
        || rawLayer.minClusters < 1 || rawLayer.clusters < rawLayer.minClusters) return false;
    if (rawLayer.pairs > rawLayer.cases) return false;
    const bootstrap = rawLayer.bootstrap;
    if (!isPlainObject(bootstrap) || bootstrap.status !== 'OK') return false;
    if (typeof bootstrap.lowerBound !== 'number' || !Number.isFinite(bootstrap.lowerBound)
        || bootstrap.lowerBound <= 0) return false;
    if (bootstrap.clusterCount !== rawLayer.clusters || bootstrap.pairCount !== rawLayer.pairs) return false;
    const params = bootstrap.params;
    if (!isPlainObject(params) || typeof params.B !== 'number' || params.B < 2000) return false;
    const engineering = rawLayer.engineering;
    if (!isPlainObject(engineering) || engineering.engineeringImprovement !== true
        || engineering.status !== 'ENGINEERING_IMPROVEMENT' || engineering.clinicalSignificance !== false) {
      return false;
    }
    if (engineering.clusters !== rawLayer.clusters || engineering.minClusters !== rawLayer.minClusters
        || engineering.lowerBound !== bootstrap.lowerBound) return false;
    const clinical = rawLayer.clinical;
    if (!isPlainObject(clinical) || clinical.safetyGatePassed !== true) return false;
    // S6/r2：各层 clinical.lowerBound 必须有限且严格等于本层 bootstrap.lowerBound，
    // 并与总体共用同一预登记 δ；正 δ 时须数值上严格 > δ 且标记一致，伪造/缺失一律拒绝。
    if (typeof clinical.lowerBound !== 'number' || !Number.isFinite(clinical.lowerBound)
        || clinical.lowerBound !== bootstrap.lowerBound) return false;
    if (clinical.delta !== null && positiveDeltaOf(clinical.delta) === null) return false;
    const layerDelta = positiveDeltaOf(clinical.delta);
    if (layerDelta !== expectedDelta) return false;
    if (expectedDelta !== null) {
      if (!(bootstrap.lowerBound > expectedDelta)) return false;
      if (clinical.clinicalSignificance !== true || clinical.status !== 'CLINICAL_SIGNIFICANCE_SUPPORTED') return false;
    } else if (clinical.clinicalSignificance !== false || clinical.status !== 'CLINICAL_SIGNIFICANCE_UNDECIDED') {
      return false;
    }
  }
  return seenLayers.size === registered.size;
}

function isGateVerdictShape(value: unknown): value is RoleEvaluationGateVerdict {
  if (value === null || typeof value !== 'object') return false;
  const gate = value as Partial<RoleEvaluationGateVerdict>;
  return typeof gate.ok === 'boolean'
    && typeof gate.preregistrationDigest === 'string'
    && typeof gate.samples === 'number'
    && typeof gate.passRate === 'number'
    && hasValidBinding(gate.binding)
    && gate.paired !== null && typeof gate.paired === 'object'
    && gate.strata !== null && typeof gate.strata === 'object' && Array.isArray(gate.strata.layers)
    && gate.bootstrap !== null && typeof gate.bootstrap === 'object'
    && gate.engineering !== null && typeof gate.engineering === 'object'
    && gate.clinical !== null && typeof gate.clinical === 'object';
}

/** S8：落库 JSON 分类——合法闸回执 / 需回退的合法旧记录 / 带闸标记但已损坏（一律拒绝，不回退旧口径）。 */
export type StoredVerdictJsonClass =
  | { readonly kind: 'gate'; readonly stored: StoredGateVerdict }
  | { readonly kind: 'legacy' }
  | { readonly kind: 'damaged' };

/** S11：显式收窄闸回执顶层结构（kind/ok/code/samples/passRate + 结构有效的 gate），
 *  不以双断言掩盖字段缺失或类型漂移；任一字段不符返回 undefined 按损坏处理。 */
function storedGateVerdictOfParsed(record: Record<string, unknown>): StoredGateVerdict | undefined {
  if (record.kind !== GATE_VERDICT_KIND) return undefined;
  const gate = record.gate;
  if (!isGateVerdictShape(gate)) return undefined;
  if (typeof record.ok !== 'boolean') return undefined;
  if (record.code !== undefined && typeof record.code !== 'string') return undefined;
  if (record.samples !== null && typeof record.samples !== 'number') return undefined;
  if (record.passRate !== null && typeof record.passRate !== 'number') return undefined;
  return {
    kind: GATE_VERDICT_KIND,
    ok: record.ok,
    ...(record.code === undefined ? {} : { code: record.code }),
    samples: record.samples,
    passRate: record.passRate,
    gate,
    ...(record.evidence === undefined ? {} : { evidence: record.evidence }),
  };
}

export function classifyStoredVerdictJson(text: string): StoredVerdictJsonClass {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'damaged' };
  }
  if (!isPlainObject(parsed)) return { kind: 'damaged' };
  const record = parsed as Record<string, unknown>;
  const marked = record.kind !== undefined || record.gate !== undefined;
  if (!marked) return { kind: 'legacy' };
  const stored = storedGateVerdictOfParsed(record);
  return stored === undefined ? { kind: 'damaged' } : { kind: 'gate', stored };
}

/** 从落库 verdict JSON 识别评测闸回执；非评测闸回执（旧口径记录）返回 undefined，不猜不兼容。 */
export function gateVerdictFromJson(text: string): StoredGateVerdict | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  return storedGateVerdictOfParsed(parsed as Record<string, unknown>);
}

/** 公开成功判词：保留 ok/samples/passRate，并明确工程口径与经结构复验的 clinicalStatus。
 *  工程净改善不等于临床有效、不构成签核；支持仍待医学统计复核与签核。 */
export interface GatePublicSuccessVerdict {
  readonly ok: true;
  readonly samples: number;
  readonly passRate: number;
  /** 工程口径（与配对内核同源常量）：只代表工程净改善待医学统计复核，不外发逐层/逐臂明细。 */
  readonly engineering: typeof ENGINEERING_REVIEW_LABEL;
  /** 经结构复验的临床意义状态：未预登记 δ「未判定」；正 δ 且总体下界严格大于 δ「支持」。 */
  readonly clinicalStatus: '未判定' | '支持';
}

/** 公开失败判词保持最小：只给证据不足口径，阻断明细留在落库结论的 gate.code。 */
export type GatePublicVerdict =
  | GatePublicSuccessVerdict
  | { readonly ok: false; readonly code: 'EVALUATION_EVIDENCE_REQUIRED' };

const PUBLIC_FAILED: GatePublicVerdict = Object.freeze({ ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' });

/** 简要回执：成功走经结构复验的公开口径（含工程口径与 clinicalStatus），失败统一按
 *  EVALUATION_EVIDENCE_REQUIRED；不暴露明细，也不代签。 */
export function gatePublicVerdict(stored: StoredGateVerdict): GatePublicVerdict {
  if (stored.gate.ok !== true) return PUBLIC_FAILED;
  return recheckStoredGateVerdict(stored);
}

/** 生产放行前的结构复验：预登记摘要、准入、污染、簇数、B、工程下界与安全闸逐项核对当前记录
 *  是否仍支持放行；结构不符或自相矛盾一律按证据不足处理（缺证不放行，不重算不补签）。 */
export function recheckStoredGateVerdict(stored: StoredGateVerdict): GatePublicVerdict {
  const gate = stored.gate;
  if (!HEX64.test(gate.preregistrationDigest)) return { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' };
  // CR01：历史缺租户/项目绑定的回执不得继续放行。
  if (!hasValidBinding(gate.binding)) return { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' };
  const bootstrapParams = gate.bootstrap.params;
  if (bootstrapParams === undefined || bootstrapParams.B === undefined || bootstrapParams.B < 2000) {
    return { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' };
  }
  if (gate.ok === true) {
    // S6/r2：δ 须为 null（未预登记）或有限正数；总体 clinical.lowerBound 必须有限且严格等于
    // bootstrap.lowerBound；正 δ 时数值严格 > δ 且 SUPPORTED 标记一致，缺失/伪造 SUPPORTED 拒。
    const bootstrapLowerBound = gate.bootstrap.lowerBound;
    const clinicalLowerBound = gate.clinical.lowerBound;
    const delta = positiveDeltaOf(gate.clinical.delta);
    const deltaValid = gate.clinical.delta === null || delta !== null;
    const lowerBoundMatches = typeof bootstrapLowerBound === 'number' && Number.isFinite(bootstrapLowerBound)
      && typeof clinicalLowerBound === 'number' && Number.isFinite(clinicalLowerBound)
      && clinicalLowerBound === bootstrapLowerBound;
    const clinicalConsistent = deltaValid && lowerBoundMatches && (
      delta === null
        ? (gate.clinical.clinicalSignificance === false && gate.clinical.status === 'CLINICAL_SIGNIFICANCE_UNDECIDED')
        : (gate.clinical.clinicalSignificance === true && gate.clinical.status === 'CLINICAL_SIGNIFICANCE_SUPPORTED'
          && typeof bootstrapLowerBound === 'number' && bootstrapLowerBound > delta)
    );
    const selfConsistent = gate.paired.admission?.admitted === true
      && gate.contamination?.blocked === false
      && gate.bootstrap.status === 'OK'
      && gate.bootstrap.lowerBound !== null
      && gate.bootstrap.lowerBound > 0
      && gate.engineering.engineeringImprovement === true
      && gate.clinical.safetyGatePassed === true
      && deltaValid
      && lowerBoundMatches
      && clinicalConsistent
      // MEDSTAT：持久复验与运行时同样严格——必须持有已注册层逐层有效证据，禁止仅凭总平均放行。
      && strataEvidenceValid(gate.strata, delta)
      && stored.samples === gate.samples
      && stored.passRate === gate.passRate;
    if (!selfConsistent) return PUBLIC_FAILED;
    return {
      ok: true,
      samples: gate.samples,
      passRate: gate.passRate,
      engineering: ENGINEERING_REVIEW_LABEL,
      clinicalStatus: delta === null ? '未判定' : '支持',
    };
  }
  // 阻断明细保留在落库结论里，回执面只给证据不足口径。
  return PUBLIC_FAILED;
}

export { MIN_PAIRED_SAMPLES_PER_ARM };

/* ---------- 组合根运行时注册：http.ts 挂接层构造服务时经注册表取评测闸与预登记留档端口，
   避免改出范围外的挂接文件；api-cli/bootstrap 启动时显式注册，进程内唯一，缺失即闸不可用。 ---------- */

/** W5D：受信执行作用域（四项坐标均非空，来自登记绑定与鉴权主体，不采信请求自报）。 */
export interface RoleEvaluationExecutionScope {
  readonly tenantId: string;
  readonly projectId: string;
  readonly preregistrationId: string;
  readonly evaluationSetId: string;
}

/** W5D：W5C 生产执行运行时注入的五口受信读口（与评测闸同口径，缺证由闸按缺证拒绝）。 */
export interface RoleEvaluationExecutionPorts {
  readonly actualAttempts: ActualAttemptsPort;
  readonly actualSafetyGate: ActualSafetyGatePort;
  readonly actualContaminationClusters: ActualContaminationClustersPort;
  readonly actualScoringReceipts: ActualScoringReceiptsPort;
  readonly actualArmSnapshots: ActualArmSnapshotsPort;
}

/** W5D：生产执行运行时（W5C 返回形态）。command 与返回值由 W5B 领域严格校验，路由不解释、
 *  不强断言；端口缺失按运行时未接线显式拒绝。 */
export interface RoleEvaluationExecutionRuntime {
  readonly ports?: RoleEvaluationExecutionPorts;
  execute(scope: RoleEvaluationExecutionScope, actorId: string, command: unknown): unknown;
}

/** 评测闸运行时：闸端口 + 服务端预登记留档读口 + 预登记登记端口（登记端口可省，省略时
 *  预登记路由按 ROLE_EVALUATION_PREREG_UNAVAILABLE 显式拒绝，不静默）。
 *  W5D：同一单例携带生产执行运行时（开关开启且组合根注入时）；执行路由只从该单例读取，不建第二套。 */
export interface RoleEvaluationGateRuntime {
  readonly gate: RoleEvaluationGatePort;
  preregistrationGet(preregistrationId: string): RoleEvaluationPreregistrationRecord | undefined;
  preregistrations?: RoleEvaluationPreregistrationsPort;
  readonly execution?: RoleEvaluationExecutionRuntime;
}

let gateRuntime: RoleEvaluationGateRuntime | undefined;

/** 启动层（bootstrap/api-cli）注册进程内唯一运行时；重复注册按最后一次为准并保留可测性。 */
export function registerRoleEvaluationGateRuntime(value: RoleEvaluationGateRuntime): void {
  gateRuntime = value;
}

/** 测试与关停用：清空注册，恢复「闸未接线」语义。 */
export function clearRoleEvaluationGateRuntime(): void {
  gateRuntime = undefined;
}

/** 当前注册的运行时；未注册返回 undefined，调用方按缺闸显式报错。 */
export function roleEvaluationGateRuntime(): RoleEvaluationGateRuntime | undefined {
  return gateRuntime;
}
