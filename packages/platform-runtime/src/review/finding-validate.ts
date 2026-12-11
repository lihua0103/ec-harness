/** 复核发现的证据定位校验（QCP-03）：每条发现的证据引用必须按 refId + 摘要在输入清单或
 *  候选里定位（知识引用同样按清单条目定位）；定位不到的发现一律降为 unresolved 并列入
 *  降级清单；location 绑定候选修订，与候选修订不一致即拒绝（REVIEW_FINDING_REVISION_MISMATCH）。
 *  校验是纯函数：入参不变动，返回逐条结论供复核登记使用。 */

import type {
  ReviewEvidence,
  ReviewFinding,
  ReviewFindingStatus,
} from './finding.js';
import { ReviewFindingError } from './finding.js';

export interface ReviewInputEntry {
  readonly refId: string;
  readonly digest: string;
}

export interface ReviewCandidate {
  readonly artifactId: string;
  readonly refId: string;
  readonly revision: number;
  readonly digest: string;
}

export interface FindingsValidationContext {
  readonly inputManifest: readonly ReviewInputEntry[];
  readonly candidate: ReviewCandidate;
}

export interface FindingValidationItem {
  readonly findingId: string;
  readonly evidenceLocated: boolean;
  readonly status: ReviewFindingStatus;
}

export interface FindingsValidationResult {
  readonly candidateRevision: number;
  readonly items: readonly FindingValidationItem[];
  readonly downgradedToUnresolved: readonly string[];
}

/** 单条证据能否定位：candidate 证据与候选的 refId + 摘要比对，input / knowledge 证据与
 *  输入清单条目逐一比对。 */
export const isEvidenceLocated = (evidence: ReviewEvidence, context: FindingsValidationContext): boolean => {
  if (evidence.kind === 'candidate') {
    return context.candidate.refId === evidence.refId && context.candidate.digest === evidence.digest;
  }
  return context.inputManifest.some(
    (entry) => entry.refId === evidence.refId && entry.digest === evidence.digest,
  );
};

/** 校验一批复核发现并给出逐条结论：
 *  - 任一条的 location.artifactRevision 与候选修订不一致 → 抛 REVIEW_FINDING_REVISION_MISMATCH；
 *  - 全部证据均可定位 → 保留原 status；否则该条降为 unresolved 并计入 downgradedToUnresolved。
 *  入参不变动；不修改或重排传入的发现。 */
export function validateFindings(
  findings: readonly ReviewFinding[],
  context: FindingsValidationContext,
): FindingsValidationResult {
  const items: FindingValidationItem[] = [];
  const downgraded: string[] = [];
  for (const finding of findings) {
    if (finding.location.artifactRevision !== context.candidate.revision) {
      throw new ReviewFindingError(
        'REVIEW_FINDING_REVISION_MISMATCH',
        `发现 ${finding.id} 绑定修订 ${finding.location.artifactRevision}，候选修订为 ${context.candidate.revision}`,
      );
    }
    const evidenceLocated = finding.evidence.every((evidence) => isEvidenceLocated(evidence, context));
    const status: ReviewFindingStatus = evidenceLocated ? finding.status : 'unresolved';
    if (!evidenceLocated) downgraded.push(finding.id);
    items.push({ findingId: finding.id, evidenceLocated, status });
  }
  return {
    candidateRevision: context.candidate.revision,
    items,
    downgradedToUnresolved: downgraded,
  };
}
