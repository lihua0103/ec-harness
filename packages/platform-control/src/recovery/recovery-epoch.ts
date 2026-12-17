/** Recovery epoch authority (R10): a monotonic epoch source kept OUTSIDE the control store as an
 *  append-only sidecar log (`<storePath>.recovery-epoch`). Restores replace the store file but
 *  never this sidecar, so a rolled-back store is detected by comparing its facts against the
 *  epoch the log says is current. Each line is one JSON record
 *  `{ epoch, at, reason, actor, prevDigest, digest }` where
 *  `digest = sha256(prevDigest + canonicalJson(record without digest))`; the first record has
 *  epoch 1 and a 64-zero prevDigest. Advancing appends one record in a single write, so a crash
 *  can only leave a torn trailing half-line, which reads as "that advance never finished".
 *  Fencing wiring is out of scope here — this module only owns the epoch source. */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformError } from '../registry.js';

export interface RecoveryEpochRecord {
  epoch: number;
  at: string;
  reason: string;
  actor: string;
  prevDigest: string;
  digest: string;
}

export interface RecoveryEpochAdvanceInput {
  reason: string;
  actor: string;
  at: string;
}

export type RecoveryEpochLogVerdict =
  | { ok: true; epoch: number }
  | { ok: false; code: string; detail: string };

const ZERO_DIGEST = '0'.repeat(64);
/** Bounded ISO-8601 UTC shape; `Date.parse` alone would accept far too much. */
const ISO_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const RECORD_FIELDS = ['epoch', 'at', 'reason', 'actor', 'prevDigest', 'digest'] as const;

/** Sidecar path next to the control store — deliberately not inside it or its backup set. A
 *  connection-string storePath (PG control store: the string is not a filesystem path) maps to a
 *  fixed file under os.tmpdir() named by a sha256 of the whole string, so reads and writes land on
 *  the same file without ever treating the connection string as a path. */
export const recoveryEpochPath = (storePath: string): string => {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(storePath)) {
    const digest = createHash('sha256').update(storePath, 'utf8').digest('hex').slice(0, 32);
    return join(tmpdir(), `recovery-epoch-${digest}`);
  }
  return `${storePath}.recovery-epoch`;
};

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

const isIsoAt = (value: unknown): value is string =>
  typeof value === 'string' && ISO_AT_PATTERN.test(value) && Number.isFinite(Date.parse(value));

/** Canonical body hashed into the digest: fixed key order, digest itself excluded, so the same
 *  logical record always yields the same digest regardless of the line's physical key order. */
const canonicalBody = (record: RecoveryEpochRecord): string =>
  JSON.stringify({ epoch: record.epoch, at: record.at, reason: record.reason, actor: record.actor, prevDigest: record.prevDigest });

/** Split raw log text into complete lines plus a torn trailing segment. Returns null for the
 *  torn segment when it is not parseable JSON (that advance never finished — caller ignores it);
 *  a parseable trailing segment is kept, because only a genuinely unfinished write is forgiving. */
const splitLogLines = (text: string): { lines: string[]; torn: string | null } => {
  if (text === '') return { lines: [], torn: null };
  const segments = text.split('\n');
  const trailing = segments.pop() as string;
  if (trailing === '') return { lines: segments, torn: null };
  try {
    JSON.parse(trailing);
  } catch {
    return { lines: segments, torn: null };
  }
  return { lines: segments, torn: trailing };
};

/** Validate one parsed record's shape; returns the failure detail, or null when it is well-formed. */
const recordShapeFault = (value: unknown): string | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'record is not a JSON object';
  const record = value as Record<string, unknown>;
  for (const field of RECORD_FIELDS) {
    if (!(field in record)) return `field ${field} missing`;
  }
  if (Object.keys(record).length !== RECORD_FIELDS.length) return 'unexpected extra fields';
  if (typeof record.epoch !== 'number' || !Number.isInteger(record.epoch) || record.epoch < 1) return 'field epoch';
  if (!isIsoAt(record.at)) return 'field at';
  if (typeof record.reason !== 'string' || !record.reason.trim()) return 'field reason';
  if (typeof record.actor !== 'string' || !record.actor.trim()) return 'field actor';
  for (const field of ['prevDigest', 'digest'] as const) {
    if (typeof record[field] !== 'string' || !/^[0-9a-f]{64}$/.test(record[field])) return `field ${field}`;
  }
  return null;
};

/** Sequentially verify every record: shape, epoch strictly +1, prevDigest chaining, non-decreasing
 *  at, digest recomputation. The first fault wins and names the 1-based record and the field. */
const verifyRecords = (lines: string[]): { records: RecoveryEpochRecord[] } | { failure: { code: string; detail: string } } => {
  const records: RecoveryEpochRecord[] = [];
  for (const [index, line] of lines.entries()) {
    const position = index + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { failure: { code: 'RECOVERY_EPOCH_CHAIN_INVALID', detail: `record ${position} is not valid JSON` } };
    }
    const shapeFault = recordShapeFault(parsed);
    if (shapeFault) {
      return { failure: { code: 'RECOVERY_EPOCH_CHAIN_INVALID', detail: `record ${position} ${shapeFault}` } };
    }
    const record = parsed as RecoveryEpochRecord;
    const expectedEpoch = records.length + 1;
    if (record.epoch !== expectedEpoch) {
      return { failure: { code: 'RECOVERY_EPOCH_CHAIN_INVALID', detail: `record ${position} epoch ${record.epoch} expected ${expectedEpoch}` } };
    }
    const expectedPrev = records.length > 0 ? records[records.length - 1].digest : ZERO_DIGEST;
    if (record.prevDigest !== expectedPrev) {
      return { failure: { code: 'RECOVERY_EPOCH_CHAIN_INVALID', detail: `record ${position} prevDigest does not chain` } };
    }
    if (records.length > 0 && Date.parse(record.at) < Date.parse(records[records.length - 1].at)) {
      return { failure: { code: 'RECOVERY_EPOCH_CHAIN_INVALID', detail: `record ${position} at goes backwards` } };
    }
    if (record.digest !== sha256(record.prevDigest + canonicalBody(record))) {
      return { failure: { code: 'RECOVERY_EPOCH_CHAIN_INVALID', detail: `record ${position} digest mismatch` } };
    }
    records.push(record);
  }
  return { records };
};

/** Full record list from raw log text, applying the torn-tail rule; throws on a broken chain. */
const recordsOfText = (text: string): RecoveryEpochRecord[] => {
  const { lines, torn } = splitLogLines(text);
  const effective = torn !== null ? [...lines, torn] : lines;
  const outcome = verifyRecords(effective);
  if ('failure' in outcome) throw new PlatformError(outcome.failure.code, outcome.failure.detail);
  return outcome.records;
};

/** Pure verdict over raw log text: no file access, no side effects. A torn trailing half-line that
 *  cannot be parsed is ignored as an unfinished advance; any other fault is a chain failure. */
export const verifyRecoveryEpochLogText = (text: string): RecoveryEpochLogVerdict => {
  try {
    const records = recordsOfText(text);
    const last = records[records.length - 1];
    return { ok: true, epoch: last ? last.epoch : 0 };
  } catch (error) {
    if (error instanceof PlatformError) return { ok: false, code: error.code, detail: error.message };
    throw error;
  }
};

/** Read the sidecar from disk and verify it. Missing file → epoch 0 (never advanced), the file is
 *  not created. A broken chain throws RECOVERY_EPOCH_CHAIN_INVALID — never silently read as 0. */
export const verifyRecoveryEpochLog = (storePath: string): RecoveryEpochLogVerdict => {
  const path = recoveryEpochPath(storePath);
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  return verifyRecoveryEpochLogText(text);
};

/** Current epoch plus the last full record (absent when never advanced). */
export const readRecoveryEpoch = (storePath: string): { epoch: number; record?: RecoveryEpochRecord } => {
  const path = recoveryEpochPath(storePath);
  const records = existsSync(path) ? recordsOfText(readFileSync(path, 'utf8')) : [];
  const record = records[records.length - 1];
  return record ? { epoch: record.epoch, record } : { epoch: 0 };
};

const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) {
    throw new PlatformError('RECOVERY_EPOCH_INPUT_INVALID', field);
  }
  return value.trim();
};

/** Append one record line as a single write. A torn trailing half-line left by a previous crash is
 *  truncated away first (it was never a finished record); a trailing complete record that only
 *  lacks its terminating newline is sealed with one — either way the append can never merge into
 *  the previous line and corrupt the log. */
const appendRecordLine = (path: string, raw: string, line: string): void => {
  if (raw === '' || raw.endsWith('\n')) {
    appendFileSync(path, `${line}\n`, 'utf8');
    return;
  }
  const tailStart = raw.lastIndexOf('\n') + 1;
  let tailSealed = false;
  try {
    JSON.parse(raw.slice(tailStart));
    tailSealed = true;
  } catch {
    tailSealed = false;
  }
  if (tailSealed) {
    appendFileSync(path, `\n${line}\n`, 'utf8');
  } else {
    truncateSync(path, tailStart);
    appendFileSync(path, `${line}\n`, 'utf8');
  }
};

/** Advance the epoch by appending exactly one record in a single write: crash-torn tails read as
 *  "not advanced". reason/actor must be non-blank; at must be valid ISO and not earlier than the
 *  previous record's at. Propagates RECOVERY_EPOCH_CHAIN_INVALID when the existing log is broken. */
export const advanceRecoveryEpoch = (storePath: string, input: RecoveryEpochAdvanceInput): RecoveryEpochRecord => {
  const reason = requireText(input?.reason, 'reason');
  const actor = requireText(input?.actor, 'actor');
  if (!isIsoAt(input?.at)) throw new PlatformError('RECOVERY_EPOCH_TIME_INVALID', 'at');
  const at = input.at;
  const path = recoveryEpochPath(storePath);
  const raw = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const records = recordsOfText(raw);
  const prev = records[records.length - 1];
  if (prev && Date.parse(at) < Date.parse(prev.at)) {
    throw new PlatformError('RECOVERY_EPOCH_TIME_INVALID', `at ${at} earlier than ${prev.at}`);
  }
  const record: RecoveryEpochRecord = {
    epoch: records.length + 1,
    at,
    reason,
    actor,
    prevDigest: prev ? prev.digest : ZERO_DIGEST,
    digest: '',
  };
  record.digest = sha256(record.prevDigest + canonicalBody(record));
  appendRecordLine(path, raw, JSON.stringify(record));
  return record;
};
