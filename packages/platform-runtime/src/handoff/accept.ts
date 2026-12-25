/** Receiver-side acceptance for sealed handoffs (ORC-04 / FAL-06 / X-11): the control plane
 *  rejects a handoff whose schema does not match what the receiver expects, or whose source
 *  revision is not equal to the current revision (stale or ahead). Rejections carry a record (handoffId,
 *  sourceRevision, currentRevision) so the refusal itself is auditable. */
import type { HandoffArtifact } from './handoff-schema.js';
import { HandoffError } from './handoff-schema.js';

export type HandoffRejectionReason =
  | 'HANDOFF_SCHEMA_MISMATCH' | 'HANDOFF_SOURCE_REVISION_STALE' | 'HANDOFF_SOURCE_REVISION_AHEAD';

export interface HandoffAcceptanceProbe {
  readonly expectedSchema: string;
  readonly currentRevision: number;
}

/** Envelope view of a handoff with an open schema string, so a foreign-schema artifact can
 *  still be inspected and rejected with a record instead of failing elsewhere. */
export type HandoffEnvelope = Omit<HandoffArtifact, 'schema'> & { readonly schema: string };

export type HandoffInspection =
  | { readonly accepted: true }
  | {
      readonly accepted: false;
      readonly reason: HandoffRejectionReason;
      readonly handoffId: string;
      readonly sourceRevision: number;
      readonly currentRevision: number;
    };

const rejection = (
  reason: HandoffRejectionReason,
  artifact: HandoffEnvelope,
  currentRevision: number,
): HandoffInspection => ({
  accepted: false,
  reason,
  handoffId: artifact.handoffId,
  sourceRevision: artifact.sourceRevision,
  currentRevision,
});

/** Pure acceptance probe: schema must match and the source revision must equal the current revision. */
export function inspectHandoff(artifact: HandoffEnvelope, probe: HandoffAcceptanceProbe): HandoffInspection {
  if (typeof probe.expectedSchema !== 'string' || !probe.expectedSchema.trim()) {
    throw new HandoffError('HANDOFF_INVALID', 'expectedSchema 必须是非空字符串');
  }
  if (!Number.isSafeInteger(probe.currentRevision) || probe.currentRevision < 1) {
    throw new HandoffError('HANDOFF_INVALID', 'currentRevision 必须是正整数');
  }
  if (artifact.schema !== probe.expectedSchema) return rejection('HANDOFF_SCHEMA_MISMATCH', artifact, probe.currentRevision);
  // 来源修订须与当前修订相等：落后为 STALE，超前为 AHEAD（错配交接件一律留痕拒收）。
  if (artifact.sourceRevision < probe.currentRevision) {
    return rejection('HANDOFF_SOURCE_REVISION_STALE', artifact, probe.currentRevision);
  }
  if (artifact.sourceRevision > probe.currentRevision) {
    return rejection('HANDOFF_SOURCE_REVISION_AHEAD', artifact, probe.currentRevision);
  }
  return { accepted: true };
}

/** Hard-fail variant: throws the rejection reason as the error code when the caller cannot branch. */
export function assertHandoffAcceptable(artifact: HandoffEnvelope, probe: HandoffAcceptanceProbe): void {
  const inspection = inspectHandoff(artifact, probe);
  if (inspection.accepted) return;
  throw new HandoffError(
    inspection.reason,
    `交接件拒收 ${inspection.reason}: handoffId=${inspection.handoffId} sourceRevision=${inspection.sourceRevision} currentRevision=${inspection.currentRevision}`,
  );
}
