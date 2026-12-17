/** Fact watermarks (NFR-04/R10): the max(sequence) of each of the five fact tables.
 *  Backups record them in the manifest and the guarded restore uses them to refuse overwriting
 *  newer facts with an older backup. This module keeps the shared shape: the field list, the
 *  watermark record type and the manifest segment checks used by both engines. */
export interface FactWatermarks {
  auditEvents: number;
  decisionAudit: number;
  autonomyAuditEvents: number;
  runEvents: number;
  writerHandoffs: number;
}

/** Watermark field names, type-pinned to FactWatermarks; this is also the assessment order. */
export const FACT_WATERMARK_FIELDS = [
  'auditEvents',
  'decisionAudit',
  'autonomyAuditEvents',
  'runEvents',
  'writerHandoffs',
] as const satisfies ReadonlyArray<keyof FactWatermarks>;

/** Shape check: all five fields present, non-negative integers; extra fields count as malformed
 *  (the manifest was tampered with). */
export const isFactWatermarks = (value: unknown): value is FactWatermarks => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (Object.keys(value).length !== FACT_WATERMARK_FIELDS.length) return false;
  const record = value as Record<string, unknown>;
  return FACT_WATERMARK_FIELDS.every((field) => {
    const number = record[field];
    return typeof number === 'number' && Number.isInteger(number) && number >= 0;
  });
};

/** Shape check for the manifest `facts` segment, shared by verifyBackup and the guarded restore. */
export const isManifestFacts = (
  value: unknown,
): value is { control: FactWatermarks; recoveryEpoch: number } => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const facts = value as { control?: unknown; recoveryEpoch?: unknown };
  if (Object.keys(value).length !== 2) return false;
  return (
    isFactWatermarks(facts.control) &&
    typeof facts.recoveryEpoch === 'number' &&
    Number.isInteger(facts.recoveryEpoch) &&
    facts.recoveryEpoch >= 0
  );
};
