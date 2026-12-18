import type { LearningCaseRecord } from '../../src/learning.js';
import { digest } from '../../src/schema.js';

/** Only for the in-memory pattern aggregation fixtures. Simulates the scoped review audit row. */
export function approvedReview(source: LearningCaseRecord, contentDigest: string) {
  const { orgId, region, projectId, pluginId, caseId, sourceEvent, proposal } = source;
  const { proposedBy, knowledgeId, revision } = proposal!;
  return [{
    revision, operation: 'KNOWLEDGE_REVIEW_ACCEPTED', details: {
      acceptedBy: 'independentQC', acceptedByKind: 'operator', receiptDigests: [digest('test-receipt')],
      clinicalReview: {
        roleId: sourceEvent.semantics!.clinical!.roleId, sourceDigest: digest(sourceEvent), contentDigest,
        sourceBinding: digest([orgId, region, projectId, pluginId, caseId, sourceEvent, proposedBy,
          knowledgeId, revision, contentDigest]),
      },
    },
  }];
}
