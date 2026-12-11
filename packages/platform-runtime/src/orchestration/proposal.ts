/** 编排建议的结构化定义与解析：编排智能体只能「建议」——选工具、获准知识检索或追加会诊，
 *  每条建议带步骤引用、期望的计划修订、触发观察、理由、预期观察与证据引用；
 *  target 与 kind 必须一一对应（其余两项必须不存在）。解析是封闭的（未知键即错、逐字段校验），
 *  只提供对象与解析，不做场景上限、角色授权与预算校验——那属控制面，见 proposal-validate.ts。 */

export type ProposalKind = 'tool-selection' | 'knowledge-retrieval' | 'consult';

export interface ProposalTarget {
  toolId?: string;
  retrievalQuery?: string;
  consultRoleId?: string;
}

export interface OrchestratorProposal {
  kind: ProposalKind;
  stepRef: string;
  expectedPlanRevision: number;
  triggerObservationRef: string;
  rationale: string;
  expectedObservation: string;
  evidenceRefs: readonly string[];
  target: ProposalTarget;
}

export class OrchestratorProposalError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

export const PROPOSAL_KINDS: readonly ProposalKind[] = ['tool-selection', 'knowledge-retrieval', 'consult'];

const PROPOSAL_KEYS = new Set([
  'kind', 'stepRef', 'expectedPlanRevision', 'triggerObservationRef',
  'rationale', 'expectedObservation', 'evidenceRefs', 'target',
]);
const TARGET_KEYS = new Set(['toolId', 'retrievalQuery', 'consultRoleId']);
const TARGET_FIELD_KEYS: readonly (keyof ProposalTarget)[] = ['toolId', 'retrievalQuery', 'consultRoleId'];

const invalid = (detail: string): OrchestratorProposalError =>
  new OrchestratorProposalError('PROPOSAL_INVALID', detail);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const assertClosedKeys = (value: Record<string, unknown>, allowed: Set<string>, label: string): void => {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw invalid(`${label} 含未知键 ${key}`);
  }
};

const parseIdentifier = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value)) {
    throw invalid(`${label} 非法: ${String(value)}`);
  }
  return value;
};

const parseRevision = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalid(`${label} 必须是不小于 1 的整数: ${String(value)}`);
  }
  return value;
};

const parseText = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw invalid(`${label} 必须是非空文案`);
  return value;
};

const parseEvidenceRefs = (value: unknown, label: string): readonly string[] => {
  if (!Array.isArray(value)) throw invalid(`${label} 必须是数组`);
  return value.map((item, index) => parseIdentifier(item, `${label}[${index}]`));
};

/** kind 对应的 target 字段名：其余字段必须不存在，保证建议与目标不串位。 */
const requiredTargetKey = (kind: ProposalKind): 'toolId' | 'retrievalQuery' | 'consultRoleId' => {
  if (kind === 'tool-selection') return 'toolId';
  if (kind === 'knowledge-retrieval') return 'retrievalQuery';
  return 'consultRoleId';
};

const parseTarget = (value: unknown, kind: ProposalKind): ProposalTarget => {
  if (!isPlainObject(value)) throw invalid('target 不是对象');
  assertClosedKeys(value, TARGET_KEYS, 'target');
  const required = requiredTargetKey(kind);
  const target: ProposalTarget = {};
  if (value.toolId !== undefined) target.toolId = parseIdentifier(value.toolId, 'target.toolId');
  if (value.retrievalQuery !== undefined) target.retrievalQuery = parseText(value.retrievalQuery, 'target.retrievalQuery');
  if (value.consultRoleId !== undefined) target.consultRoleId = parseIdentifier(value.consultRoleId, 'target.consultRoleId');
  const others = TARGET_FIELD_KEYS.filter((key) => key !== required);
  for (const key of others) {
    if (target[key] !== undefined) throw invalid(`kind=${kind} 的 target 不得携带 ${key}`);
  }
  if (target[required] === undefined) throw invalid(`kind=${kind} 的 target 必须携带 ${required}`);
  return target;
};

const parseKind = (value: unknown): ProposalKind => {
  if (value === 'tool-selection' || value === 'knowledge-retrieval' || value === 'consult') return value;
  throw invalid(`kind 必须是 ${PROPOSAL_KINDS.join('|')} 之一: ${String(value)}`);
};

/** 解析并校验一条编排建议：封闭键、逐字段校验、kind 与 target 一一对应；不合法抛 PROPOSAL_INVALID。 */
export function parseProposal(value: unknown): OrchestratorProposal {
  if (!isPlainObject(value)) throw invalid('编排建议必须是对象');
  assertClosedKeys(value, PROPOSAL_KEYS, '编排建议');
  const kind = parseKind(value.kind);
  return {
    kind,
    stepRef: parseIdentifier(value.stepRef, 'stepRef'),
    expectedPlanRevision: parseRevision(value.expectedPlanRevision, 'expectedPlanRevision'),
    triggerObservationRef: parseIdentifier(value.triggerObservationRef, 'triggerObservationRef'),
    rationale: parseText(value.rationale, 'rationale'),
    expectedObservation: parseText(value.expectedObservation, 'expectedObservation'),
    evidenceRefs: parseEvidenceRefs(value.evidenceRefs, 'evidenceRefs'),
    target: parseTarget(value.target, kind),
  };
}
