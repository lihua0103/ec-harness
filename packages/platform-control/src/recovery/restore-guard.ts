/** Restore guard assessment (pure, no IO): NFR-04 — after the write switchover there is no path
 *  that overwrites newer facts with an older backup.
 *    - target unknown (absent or unreadable) → allowed;
 *    - backup carries no watermarks while the target has any fact → refused (WATERMARK_UNKNOWN);
 *    - any target sequence above the backup's → refused (STALE_OVER_NEW_FACTS);
 *    - otherwise allowed. There is no bypass switch. */
import { FACT_WATERMARK_FIELDS, type FactWatermarks } from './fact-watermarks.js';

export interface RestoreAssessment {
  allowed: boolean;
  code?: 'BACKUP_STALE_OVER_NEW_FACTS' | 'BACKUP_WATERMARK_UNKNOWN';
  detail: string;
}

export interface RestoreGuardInput {
  /** Backup-side fact watermarks (absent in legacy manifests). */
  backup: { facts?: FactWatermarks; recoveryEpoch?: number };
  /** Current target watermarks; undefined means the target is absent or unreadable. */
  current: FactWatermarks | undefined;
}

const anyPositiveFact = (marks: FactWatermarks): boolean =>
  FACT_WATERMARK_FIELDS.some((field) => marks[field] > 0);

/** First field where the target is ahead of the backup, or undefined when none is. */
const firstRegression = (current: FactWatermarks, backup: FactWatermarks): string | undefined => {
  for (const field of FACT_WATERMARK_FIELDS) {
    if (current[field] > backup[field]) return `${field}: target ${current[field]} > backup ${backup[field]}`;
  }
  return undefined;
};

export function assessRestore(input: RestoreGuardInput): RestoreAssessment {
  const { backup, current } = input;
  if (!current) return { allowed: true, detail: 'target store absent or unreadable; nothing to overwrite' };
  if (!backup.facts) {
    if (anyPositiveFact(current)) {
      return {
        allowed: false,
        code: 'BACKUP_WATERMARK_UNKNOWN',
        detail: 'backup manifest carries no fact watermarks while the target already has facts',
      };
    }
    return { allowed: true, detail: 'no watermarks in the backup but the target has no facts either' };
  }
  const regression = firstRegression(current, backup.facts);
  if (regression) return { allowed: false, code: 'BACKUP_STALE_OVER_NEW_FACTS', detail: regression };
  return { allowed: true, detail: 'every target fact sequence is covered by the backup' };
}
