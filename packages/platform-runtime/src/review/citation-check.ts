/** 引用确定性校验（QCP-07）：角色输出里引用的输入与知识标识符必须真实存在于输入清单与
 *  知识绑定，引用摘要与原文相符；不合格直接退回自修。知识引用逐项复查 Work 基线、角色
 *  可见性、修订号与全文摘要、获准段落/claim 与当前可用状态。校验是纯函数：只产 violations，
 *  不改入参；连续两轮不合格由 citationVerdict 判 calibration-failed（不交付）。 */

import type { ReviewInputEntry } from './finding-validate.js';

export interface CitationRef {
  readonly kind: 'input' | 'knowledge';
  readonly refId: string;
  readonly digest: string;
  readonly revision?: number;
  readonly role?: string;
  readonly claim?: string;
  readonly use?: 'evidence' | 'method' | 'ruling';
  readonly premiseRefs?: readonly string[];
}

export interface KnowledgeBindingEntry {
  readonly refId: string;
  readonly kind: 'method' | 'ruling' | 'reference';
  readonly revision: number;
  readonly digest: string;
  readonly inWorkBaseline: boolean;
  readonly visibleToRoles: readonly string[];
  readonly approvedClaims: readonly string[];
  readonly status: 'available' | 'withdrawn' | 'superseded';
}

export interface CitationCheckInput {
  readonly citations: readonly CitationRef[];
  readonly inputManifest: readonly ReviewInputEntry[];
  readonly knowledgeBinding: readonly KnowledgeBindingEntry[];
}

export type CitationViolationCode =
  | 'CITATION_INPUT_NOT_FOUND' | 'CITATION_KNOWLEDGE_NOT_FOUND' | 'CITATION_NOT_IN_BINDING'
  | 'CITATION_DIGEST_STALE' | 'CITATION_METHOD_AS_RULING' | 'CITATION_PREMISE_MISSING';

export interface CitationViolation {
  readonly code: CitationViolationCode;
  readonly refId: string;
  readonly detail: string;
}

export interface CitationCheckResult {
  readonly status: 'pass' | 'reject';
  readonly violations: readonly CitationViolation[];
}

export class CitationError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

const assertCitation = (value: CitationRef, index: number): void => {
  const label = `citations[${index}]`;
  if (typeof value !== 'object' || value === null) throw new CitationError('CITATION_INVALID', `${label} 必须是对象`);
  if (value.kind !== 'input' && value.kind !== 'knowledge') {
    throw new CitationError('CITATION_INVALID', `${label}.kind 必须是 input/knowledge`);
  }
  if (typeof value.refId !== 'string' || !value.refId.trim()) {
    throw new CitationError('CITATION_INVALID', `${label}.refId 必须是非空字符串`);
  }
  if (typeof value.digest !== 'string' || !value.digest.trim()) {
    throw new CitationError('CITATION_INVALID', `${label}.digest 必须是非空字符串`);
  }
};

const checkInputCitation = (citation: CitationRef, manifest: readonly ReviewInputEntry[]): CitationViolation[] => {
  const entry = manifest.find((candidate) => candidate.refId === citation.refId);
  if (entry === undefined) {
    return [{
      code: 'CITATION_INPUT_NOT_FOUND',
      refId: citation.refId,
      detail: `输入标识符 ${citation.refId} 不在输入清单内`,
    }];
  }
  if (entry.digest !== citation.digest) {
    return [{
      code: 'CITATION_DIGEST_STALE',
      refId: citation.refId,
      detail: `输入 ${citation.refId} 的引用摘要与原文不符`,
    }];
  }
  return [];
};

const checkKnowledgeCitation = (citation: CitationRef, binding: readonly KnowledgeBindingEntry[]): CitationViolation[] => {
  const entry = binding.find((candidate) => candidate.refId === citation.refId);
  if (entry === undefined) {
    return [{
      code: 'CITATION_KNOWLEDGE_NOT_FOUND',
      refId: citation.refId,
      detail: `知识标识符 ${citation.refId} 不在知识绑定内`,
    }];
  }
  const violations: CitationViolation[] = [];
  if (!entry.inWorkBaseline || entry.status !== 'available') {
    violations.push({
      code: 'CITATION_NOT_IN_BINDING',
      refId: citation.refId,
      detail: `知识 ${citation.refId} 不在 Work 基线或当前不可用（status=${entry.status}）`,
    });
  }
  // fail-closed：引用缺 role 无法核验可见性；visibleToRoles 空数组即「无任何角色可见」。
  // 两种情况都判违规，不静默放行。
  if (citation.role === undefined || !entry.visibleToRoles.includes(citation.role)) {
    violations.push({
      code: 'CITATION_NOT_IN_BINDING',
      refId: citation.refId,
      detail: citation.role === undefined
        ? `知识 ${citation.refId} 的引用未声明引用方角色，无法核验可见性`
        : `角色 ${citation.role} 对知识 ${citation.refId} 不可见`,
    });
  }
  if (citation.revision !== undefined && citation.revision !== entry.revision) {
    violations.push({
      code: 'CITATION_DIGEST_STALE',
      refId: citation.refId,
      detail: `知识 ${citation.refId} 引用修订 ${String(citation.revision)}，当前修订 ${entry.revision}`,
    });
  }
  if (citation.digest !== entry.digest) {
    violations.push({
      code: 'CITATION_DIGEST_STALE',
      refId: citation.refId,
      detail: `知识 ${citation.refId} 的引用摘要与全文摘要不符`,
    });
  }
  if (citation.claim !== undefined && !entry.approvedClaims.includes(citation.claim)) {
    violations.push({
      code: 'CITATION_NOT_IN_BINDING',
      refId: citation.refId,
      detail: `段落/claim ${citation.claim} 不在 ${citation.refId} 的获准清单内`,
    });
  }
  if (entry.kind === 'method' && citation.use === 'ruling') {
    violations.push({
      code: 'CITATION_METHOD_AS_RULING',
      refId: citation.refId,
      detail: `方法类知识 ${citation.refId} 被引为业务裁定`,
    });
  }
  return violations;
};

const checkPremises = (
  citation: CitationRef,
  manifest: readonly ReviewInputEntry[],
  binding: readonly KnowledgeBindingEntry[],
): CitationViolation[] => {
  const violations: CitationViolation[] = [];
  for (const premise of citation.premiseRefs ?? []) {
    const found = manifest.some((entry) => entry.refId === premise)
      || binding.some((entry) => entry.refId === premise);
    if (!found) {
      violations.push({
        code: 'CITATION_PREMISE_MISSING',
        refId: citation.refId,
        detail: `引用 ${citation.refId} 声明的前提 ${premise} 既不在输入清单也不在知识绑定内`,
      });
    }
  }
  return violations;
};

/** 校验一批引用（QCP-07）：
 *  - 输入引用：refId 必须在输入清单（否则 CITATION_INPUT_NOT_FOUND），摘要必须相符
 *    （否则 CITATION_DIGEST_STALE）；
 *  - 知识引用：refId 必须在绑定（否则 CITATION_KNOWLEDGE_NOT_FOUND）；Work 基线、可用状态、
 *    角色可见性、获准段落/claim 不满足 → CITATION_NOT_IN_BINDING；修订号或全文摘要不符 →
 *    CITATION_DIGEST_STALE；方法类知识被引为业务裁定 → CITATION_METHOD_AS_RULING；
 *  - 任一引用声明的前提（premiseRefs）无法在输入清单或绑定中定位 → CITATION_PREMISE_MISSING。
 *  全部通过 → status 'pass' 且 violations 为空；任一违规 → status 'reject'（退回自修）。
 *  引用结构本身不合法抛 CITATION_INVALID；入参不变动。 */
export function checkCitations(input: CitationCheckInput): CitationCheckResult {
  input.citations.forEach(assertCitation);
  const violations: CitationViolation[] = [];
  for (const citation of input.citations) {
    if (citation.kind === 'input') violations.push(...checkInputCitation(citation, input.inputManifest));
    else violations.push(...checkKnowledgeCitation(citation, input.knowledgeBinding));
    violations.push(...checkPremises(citation, input.inputManifest, input.knowledgeBinding));
  }
  return { status: violations.length === 0 ? 'pass' : 'reject', violations };
}

export interface CitationRoundRecord {
  readonly round: number;
  readonly status: 'pass' | 'reject';
}

export type CitationDeliveryVerdict = 'pass' | 'reject' | 'calibration-failed';

/** 按轮次序列判交付：末轮合格 → 'pass'；连续两轮不合格 → 'calibration-failed'
 *  （候选标「未通过校验」、不交付）；仅末轮不合格 → 'reject'（退回自修）；无记录 → 'pass'。
 *  数组次序即轮次次序；入参不变动。 */
export function citationVerdict(history: readonly CitationRoundRecord[]): CitationDeliveryVerdict {
  const last = history[history.length - 1];
  const previous = history[history.length - 2];
  if (last === undefined) return 'pass';
  if (last.status === 'pass') return 'pass';
  if (previous !== undefined && previous.status === 'reject') return 'calibration-failed';
  return 'reject';
}
