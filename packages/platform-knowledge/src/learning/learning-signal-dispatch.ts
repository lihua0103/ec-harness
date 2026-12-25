/** KNW-05/KNW-06：学习个案按信号种类自动开立 + 成功轮预算闸。
 *
 *  ADR-0005 D2 / ADR-0006 D1：个案是运行台账的延伸，只有标识与摘要，永远不是知识。
 *  - 信号种类映射（KNW-06）：run.failed→FAILED、run.unknown→UNKNOWN、qc.completed→QC、
 *    business.clarified→CORRECTION；run.succeeded→SUCCEEDED（KNW-05 新增）。
 *  - 去重（KNW-06「各类信号不重复开立」）：同 (org, region, pluginId, eventId, hypothesisKey)
 *    已存在即返回 duplicate，不重复开立——与 learning_cases 唯一索引 lc_event 同一语义，
 *    这里先 SELECT 再写，唯一索引兜底并发。
 *  - 预算（KNW-05「成功轮个案占学习预算不超过 20%」）：只有成功轮个案过预算闸；
 *    失败/未知/QC/纠正个案不受预算影响（ADR-0006 D2：预算不足时先保证这些个案）。
 *    扣减走 CAS 乐观锁（见 learning-budget-schema.ts），超预算返回 BUDGET_EXCEEDED。
 */
import { randomUUID } from 'node:crypto';
import type { LearningCaseRecord, LearningCaseSourceEvent, LearningSignalClinicalSemantics } from '../learning.js';
import { digest, type KnowledgeContext } from '../schema.js';
import type { KnowledgeStore } from '../store.js';
import type { LearningBudgetGate } from './learning-budget-schema.js';

/** 信号种类 → 个案假设键（同时是去重键的一半；按种类分开，不同信号不会互相吞掉）。 */
export const LEARNING_SIGNAL_HYPOTHESIS: Readonly<Record<LearningSignalKind, string>> = Object.freeze({
  'run.failed': 'FAILED',
  'run.unknown': 'UNKNOWN',
  'qc.completed': 'QC',
  'business.clarified': 'CORRECTION',
  'run.succeeded': 'SUCCEEDED',
});

export type LearningSignalKind = 'run.failed' | 'run.unknown' | 'qc.completed' | 'business.clarified' | 'run.succeeded';

export type LearningSignalOutcome =
  | 'FAILED'
  | 'UNKNOWN'
  | 'QC'
  | 'CORRECTION'
  | 'SUCCEEDED';

export interface LearningSignalPayload {
  eventId: string;
  contributor: string;
  projectionVersion: string;
  runId: string;
  inputDigest?: string;
  /** 投影事件携带的产物引用/摘要；缺省回落 inputDigest 与投影版本号。 */
  artifactRef?: string;
  artifactDigest?: string;
  /** 成功轮个案结局种类（ADR-0006 D1）；缺省按信号种类映射。 */
  outcome?: LearningSignalOutcome;
}

/** 个案写入端口：只要求「按幂等键查」与「插入」两个能力，便于注入真实 store 或测试替身。 */
export interface LearningCasePort {
  findByKey(
    tenant: { orgId?: string; region?: string },
    pluginId: string,
    eventId: string,
    hypothesisKey: string,
  ): { caseId: string } | undefined;
  insertCase(record: LearningCaseRecord): void;
}

/** 把 KnowledgeStore 的既有个案方法适配成端口（不改 store.ts：两个方法都已存在）。 */
export function knowledgeStoreLearningCasePort(store: KnowledgeStore): LearningCasePort {
  return {
    findByKey: (tenant, pluginId, eventId, hypothesisKey) =>
      store.learningCaseByEventKey(tenant, pluginId, eventId, hypothesisKey),
    insertCase: (record) => store.learningCaseInsert(record),
  };
}

export interface DispatchLearningSignalInput {
  kind: LearningSignalKind;
  payload: LearningSignalPayload;
  context: KnowledgeContext;
  port: LearningCasePort;
  /** 预算闸：只有成功轮个案需要；缺省视为无预算（成功轮个案直接开立）。 */
  budget?: LearningBudgetGate;
  now?: () => string;
}

export type DispatchLearningSignalResult =
  | { opened: true; caseId: string; duplicate: false; outcome: LearningSignalOutcome }
  | { opened: false; duplicate: true; caseId: string; reason: 'DUPLICATE' }
  | { opened: false; duplicate: false; reason: 'BUDGET_EXCEEDED' };

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/;
const SHA256 = /^[a-f0-9]{64}$/;
const boundedReference = (value: string): boolean => value.length > 0 && value.length <= 200 && !/[\s\\/]/.test(value);

function checkIdentifier(value: unknown, code: string): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > 160 || !IDENTIFIER.test(value)) throw new Error(code);
}

/** 临床语义段的产物引用：优先投影产物引用/摘要，缺省取 inputDigest，再缺省取投影版本号摘要。 */
function signalArtifactRef(payload: LearningSignalPayload): string {
  const candidate = payload.artifactRef ?? payload.inputDigest;
  if (candidate !== undefined && SHA256.test(candidate)) return candidate;
  return digest(candidate ?? payload.projectionVersion);
}

/** 临床语义段的产物摘要：优先投影产物摘要，缺省取投影版本号；不符引用形态时取摘要。 */
function signalArtifactDigest(payload: LearningSignalPayload): string {
  const candidate = payload.artifactDigest ?? payload.projectionVersion;
  return boundedReference(candidate) ? candidate : digest(candidate);
}

/** 仅当上下文带临床角色（roleId 以 clinical. 开头）且项目、插件非空时生成临床语义段；
 *  角色维度不符合解析器形态直接拒绝。 */
function signalClinicalSemantics(
  payload: LearningSignalPayload,
  context: KnowledgeContext,
  kind: LearningCaseSourceEvent['kind'],
): { clinical: LearningSignalClinicalSemantics } | undefined {
  const { roleId, scenario, roleVersion, projectId, pluginId } = context;
  if (typeof roleId !== 'string' || !roleId.trim() || !roleId.startsWith('clinical.') ||
      typeof projectId !== 'string' || !projectId.trim() ||
      typeof pluginId !== 'string' || !pluginId.trim()) return undefined;
  if (!boundedReference(roleId) || (scenario !== undefined && !boundedReference(scenario)) ||
      (roleVersion !== undefined && !boundedReference(roleVersion))) throw new Error('LEARNING_SIGNAL_INVALID');
  const clinical = Object.freeze({
    roleId,
    ...(scenario !== undefined ? { scenario } : {}),
    ...(roleVersion !== undefined ? { roleVersion } : {}),
    artifactRef: signalArtifactRef(payload),
    artifactDigest: signalArtifactDigest(payload),
    clinical: Object.freeze({ kind, runId: payload.runId }),
  });
  return { clinical };
}

/** 按信号种类自动开立个案；去重先行，成功轮再过预算闸（超预算不开立并记原因码）。 */
export function dispatchLearningSignal(input: DispatchLearningSignalInput): DispatchLearningSignalResult {
  const { kind, payload, context, port } = input;
  const hypothesisKey = LEARNING_SIGNAL_HYPOTHESIS[kind];
  if (!hypothesisKey) throw new Error('LEARNING_SIGNAL_KIND_INVALID');
  checkIdentifier(context.pluginId, 'LEARNING_SIGNAL_INVALID');
  checkIdentifier(payload.eventId, 'LEARNING_SIGNAL_INVALID');
  checkIdentifier(payload.contributor, 'LEARNING_SIGNAL_INVALID');
  checkIdentifier(payload.projectionVersion, 'LEARNING_SIGNAL_INVALID');
  checkIdentifier(payload.runId, 'LEARNING_SIGNAL_INVALID');
  if (payload.inputDigest !== undefined && !/^[a-f0-9]{64}$/.test(payload.inputDigest))
    throw new Error('LEARNING_SIGNAL_INVALID');
  const tenant = { orgId: context.orgId, region: context.region };
  // 去重：同事件同假设键只开一次（SELECT 先行，唯一索引兜底并发）。
  const existing = port.findByKey(tenant, context.pluginId, payload.eventId, hypothesisKey);
  if (existing) return { opened: false, duplicate: true, caseId: existing.caseId, reason: 'DUPLICATE' };
  const isSucceeded = kind === 'run.succeeded';
  // 预算闸：只有成功轮个案占预算；超预算不开立，失败/未知/QC/纠正不受影响。
  if (isSucceeded && input.budget && !input.budget.tryReserveSucceeded())
    return { opened: false, duplicate: false, reason: 'BUDGET_EXCEEDED' };
  const now = input.now ?? (() => new Date().toISOString());
  const at = now();
  // 来源事件的 kind 沿用控制面既有映射（run.unknown 记为 run.failed，见 platform-control cordis.ts），
  // 信号种类仍由 hypothesisKey 区分，不额外扩大事件种类枚举。
  const sourceEventKind = kind === 'run.unknown' ? 'run.failed' : kind;
  const sourceEvent: LearningCaseSourceEvent = {
    eventId: payload.eventId,
    contributor: payload.contributor,
    projectionVersion: payload.projectionVersion,
    kind: sourceEventKind,
    runId: payload.runId,
    ...(payload.inputDigest !== undefined ? { inputDigest: payload.inputDigest } : {}),
  };
  const clinicalSemantics = signalClinicalSemantics(payload, context, sourceEventKind);
  if (clinicalSemantics !== undefined) {
    Object.assign(sourceEvent, { semantics: clinicalSemantics });
    // service.ts 的端口包装以调用方 sourceEvent 覆盖个案来源事件；同步写回同一载荷对象，
    // 保证临床语义随个案落库（直接调用方不受影响）。
    if (Object.isExtensible(payload)) Object.assign(payload, { semantics: clinicalSemantics });
  }
  const record: LearningCaseRecord = {
    caseId: randomUUID(),
    orgId: context.orgId ?? '',
    region: context.region ?? '',
    pluginId: context.pluginId,
    ...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
    sourceEvent,
    hypothesisKey,
    status: 'PENDING',
    createdAt: at,
    updatedAt: at,
  };
  try {
    port.insertCase(record);
  } catch (error) {
    // 并发开案：唯一索引兜底，回查已存在个案即视为重复；成功轮归还预算。
    const raced = port.findByKey(tenant, context.pluginId, payload.eventId, hypothesisKey);
    if (raced) {
      if (isSucceeded) input.budget?.releaseSucceeded();
      return { opened: false, duplicate: true, caseId: raced.caseId, reason: 'DUPLICATE' };
    }
    if (isSucceeded) input.budget?.releaseSucceeded();
    throw error;
  }
  return { opened: true, caseId: record.caseId, duplicate: false, outcome: hypothesisKey as LearningSignalOutcome };
}
