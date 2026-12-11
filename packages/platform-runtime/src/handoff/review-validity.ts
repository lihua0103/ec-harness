/** Review-conclusion validity (FAL-06 / X-11): a review conclusion is bound to the candidate
 *  revision it reviewed. Once the candidate has moved on, the old conclusion must never be
 *  applied to the new draft — it is void and the review runs are re-executed. */
import type { HandoffArtifact } from './handoff-schema.js';
import { HandoffError } from './handoff-schema.js';

export interface ReviewValidityProbe {
  readonly candidateRevision: number;
}

export type ReviewValidity =
  | { readonly current: true }
  | {
      readonly current: false;
      readonly reason: 'REVIEW_CONCLUSION_STALE';
      readonly sourceRevision: number;
      readonly candidateRevision: number;
    };

/** A review handoff is current only while the candidate revision is unchanged; any drift voids it. */
export function isReviewCurrent(
  reviewHandoff: Pick<HandoffArtifact, 'kind' | 'sourceRevision'>,
  probe: ReviewValidityProbe,
): ReviewValidity {
  if (reviewHandoff.kind !== 'review') throw new HandoffError('HANDOFF_INVALID', '复核结论必须来自 kind=review 的交接件');
  if (!Number.isSafeInteger(reviewHandoff.sourceRevision) || reviewHandoff.sourceRevision < 1) {
    throw new HandoffError('HANDOFF_INVALID', '复核交接件的 sourceRevision 必须是正整数');
  }
  if (!Number.isSafeInteger(probe.candidateRevision) || probe.candidateRevision < 1) {
    throw new HandoffError('HANDOFF_INVALID', 'candidateRevision 必须是正整数');
  }
  if (reviewHandoff.sourceRevision !== probe.candidateRevision) {
    return {
      current: false,
      reason: 'REVIEW_CONCLUSION_STALE',
      sourceRevision: reviewHandoff.sourceRevision,
      candidateRevision: probe.candidateRevision,
    };
  }
  return { current: true };
}
