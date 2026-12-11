/** Fact watermarks (NFR-04/R10): the max(sequence) of each of the five AUTOINCREMENT fact tables.
 *  Backups record them in the manifest and the guarded restore uses them to refuse overwriting
 *  newer facts with an older backup. Pure computation and file opening stay in separate helpers. */
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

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

const FACT_TABLE_BY_FIELD: Record<(typeof FACT_WATERMARK_FIELDS)[number], string> = {
  auditEvents: 'audit_events',
  decisionAudit: 'decision_audit',
  autonomyAuditEvents: 'autonomy_audit_events',
  runEvents: 'run_events',
  writerHandoffs: 'writer_handoffs',
};

/** One table's watermark: a missing table (SQL error) or an empty one counts as 0, and so does a
 *  non-finite sequence. Failures degrade to 0, never to "unknown" — the guard treats 0 as a fact. */
const readTableWatermark = (db: DatabaseSync, table: string): number => {
  try {
    const row = db.prepare(`SELECT MAX(sequence) AS high FROM "${table}"`).get() as { high: unknown } | undefined;
    const high = Number(row?.high ?? 0);
    return Number.isFinite(high) && high > 0 ? high : 0;
  } catch {
    return 0;
  }
};

/** Pure computation: read every watermark from an already-opened database. */
export function readFactWatermarks(db: DatabaseSync): FactWatermarks {
  const marks = {} as Record<(typeof FACT_WATERMARK_FIELDS)[number], number>;
  for (const field of FACT_WATERMARK_FIELDS) {
    marks[field] = readTableWatermark(db, FACT_TABLE_BY_FIELD[field]);
  }
  return marks;
}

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

/** Read-only open of `storePath` for its watermarks; a missing or unreadable file returns
 *  undefined and callers treat the target as "unknown". */
export function factWatermarksOf(storePath: string): FactWatermarks | undefined {
  const info = statSync(storePath, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size === 0) return undefined;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(storePath, { readOnly: true, allowExtension: false });
  } catch {
    return undefined;
  }
  try {
    db.exec('PRAGMA busy_timeout=5000');
    return readFactWatermarks(db);
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}
