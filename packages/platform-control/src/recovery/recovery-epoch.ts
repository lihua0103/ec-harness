/** Recovery epoch authority (R10): a monotonic epoch source kept OUTSIDE the control store as an
 *  append-only sidecar log (`<storePath>.recovery-epoch`). Restores replace the store file but
 *  never this sidecar, so a rolled-back store is detected by comparing its facts against the
 *  epoch the log says is current. Each line is one JSON record
 *  `{ epoch, at, reason, actor, prevDigest, digest }` where
 *  `digest = HMAC-SHA256(key, prevDigest + canonicalJson(record without digest))`（C-23：密钥化
 *  摘要，键取 DSH_RECOVERY_EPOCH_HMAC_KEY_ENV，未注入用固定退化键保持跨重启可验证）; the first
 *  record has epoch 1 and a 64-zero prevDigest. Advancing takes a single-writer file lock（C-23）
 *  then appends one record in a single write, so a crash can only leave a torn trailing half-line,
 *  which reads as "that advance never finished".
 *  Fencing wiring is out of scope here — this module only owns the epoch source. */
import { createHash, createHmac } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, truncateSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PlatformError } from '../registry.js';

export interface RecoveryEpochRecord {
  epoch: number;
  at: string;
  reason: string;
  actor: string;
  prevDigest: string;
  digest: string;
  /** DEV-HMAC：本记录摘要算法。缺省（无该字段）为 C-23 密钥化之前以无密钥 sha256 落盘的存量
   *  记录，按 sha256 复核；新写入一律 'hmac-sha256'。未知取值按形状错误拒绝（fail-closed）。 */
  digestAlgo?: 'sha256' | 'hmac-sha256';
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
 *  fixed file under a private os.tmpdir() subdirectory (created 0o700, C-23: not the shared temp
 *  root) named by a sha256 of the whole string, so reads and writes land on the same file without
 *  ever treating the connection string as a path. */
export const recoveryEpochPath = (storePath: string): string => {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(storePath)) {
    const digest = createHash('sha256').update(storePath, 'utf8').digest('hex').slice(0, 32);
    return join(tmpdir(), 'dsh-recovery-epoch', `recovery-epoch-${digest}`);
  }
  return `${storePath}.recovery-epoch`;
};

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

/** 摘要 HMAC 密钥（C-23）：优先取部署注入环境变量；未注入用固定退化键（保留跨重启可验证性，
 *  代价是退化键不是机密——部署必须显式注入才能真正防篡改）。
 *  CR-04：生产未注入时首次取定即发一次进程告警（见 recoveryEpochHmacKeyWarning），缺钥不再静默。
 *  另注：sidecar 文件与父目录的 0o600/0o700 权限位在 Windows（NTFS/ACL）上不生效，不得当作
 *  唯一访问控制；机密性由部署侧文件系统 ACL 保障，防篡改由注入的 HMAC 密钥保障。 */
export const RECOVERY_EPOCH_HMAC_KEY_ENV = 'DSH_RECOVERY_EPOCH_HMAC_KEY';
const RECOVERY_EPOCH_HMAC_FALLBACK = 'dsh-recovery-epoch-hmac-fallback-v1';

/** CR-04：生产缺钥告警文本——生产（NODE_ENV=production）且未注入 RECOVERY_EPOCH_HMAC_KEY_ENV
 *  时 HMAC 退化为源码常量键，链摘要只防损坏不防篡改。非生产或已注入返回 null。纯函数，便于测试。 */
export function recoveryEpochHmacKeyWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.NODE_ENV !== 'production') return null;
  if (env[RECOVERY_EPOCH_HMAC_KEY_ENV]?.trim()) return null;
  return `DSH_RECOVERY_EPOCH: ${RECOVERY_EPOCH_HMAC_KEY_ENV} is not set in production; the digest chain falls back to a built-in constant key, which detects corruption but is not tamper-resistant. Inject ${RECOVERY_EPOCH_HMAC_KEY_ENV} in production.`;
}

let hmacKeyWarningEmitted = false;

export type RecoveryEpochDigestAlgo = 'sha256' | 'hmac-sha256';
const DIGEST_ALGOS: readonly RecoveryEpochDigestAlgo[] = ['sha256', 'hmac-sha256'];

/** 记录摘要（DEV-HMAC 迁移口径）：新记录一律 HMAC-SHA256（C-23 密钥化）；algo='sha256' 只用于
 *  复核 digestAlgo 缺省的存量记录（密钥化之前以无密钥 sha256 落盘），升级前日志仍可验证。
 *  输出均为 64 hex，链结构不变。密钥轮换迁移路径：带 keyId 的记录格式留待轮换落地时引入；
 *  当前轮换口径为「停推进→封存旧 sidecar→新密钥开新日志」，epoch 从 0 重新计数（见文件头）。 */
const digestOf = (algo: RecoveryEpochDigestAlgo, prevDigest: string, body: string): string => {
  if (algo === 'sha256') return sha256(prevDigest + body);
  const injected = process.env[RECOVERY_EPOCH_HMAC_KEY_ENV]?.trim();
  // CR-01b：空白串密钥视同未注入（`?.trim()` 得 ''），同样发生产缺钥告警，不静默退化。
  if (!injected && !hmacKeyWarningEmitted) {
    hmacKeyWarningEmitted = true;
    const warning = recoveryEpochHmacKeyWarning();
    if (warning !== null) process.emitWarning(warning);
  }
  const key = injected || RECOVERY_EPOCH_HMAC_FALLBACK;
  return createHmac('sha256', key).update(prevDigest + body, 'utf8').digest('hex');
};

/** 按记录自身声明的算法复核摘要；digestAlgo 缺省（存量记录）按无密钥 sha256。 */
const verifyDigestOf = (record: RecoveryEpochRecord): string =>
  digestOf(record.digestAlgo ?? 'sha256', record.prevDigest, canonicalBody(record));

const isIsoAt = (value: unknown): value is string =>
  typeof value === 'string' && ISO_AT_PATTERN.test(value) && Number.isFinite(Date.parse(value));

/** Canonical body hashed into the digest: fixed key order, digest itself excluded, so the same
 *  logical record always yields the same digest regardless of the line's physical key order.
 *  digestAlgo participates when present; legacy records hash exactly the pre-keying body. */
const canonicalBody = (record: RecoveryEpochRecord): string =>
  JSON.stringify({
    epoch: record.epoch,
    at: record.at,
    reason: record.reason,
    actor: record.actor,
    prevDigest: record.prevDigest,
    ...(record.digestAlgo === undefined ? {} : { digestAlgo: record.digestAlgo }),
  });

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
  if (Object.keys(record).some((key) => !(RECORD_FIELDS as readonly string[]).includes(key) && key !== 'digestAlgo')) {
    return 'unexpected extra fields';
  }
  if (record.digestAlgo !== undefined
    && (typeof record.digestAlgo !== 'string' || !DIGEST_ALGOS.includes(record.digestAlgo as RecoveryEpochDigestAlgo))) {
    return 'field digestAlgo';
  }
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
    if (record.digest !== verifyDigestOf(record)) {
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
    appendFileSync(path, `\n${line}\n`, { encoding: 'utf8', mode: 0o600 });
  } else {
    truncateSync(path, tailStart);
    appendFileSync(path, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
  }
};

/** 单写者文件锁（C-23）：O_EXCL 独占创建 `<log>.lock`，读-算-写的窗口内阻止并发推进撞链；
 *  锁被他人持有时有限次重试，崩溃残留（mtime 超过 30s 的孤儿锁）接管删除。拿不到锁显式抛
 *  RECOVERY_EPOCH_LOCK_UNAVAILABLE（fail-closed，绝不并发写坏链）。返回释放函数。 */
const LOCK_ATTEMPTS = 50;
const LOCK_RETRY_MS = 100;
const LOCK_STALE_MS = 30_000;
const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
const acquireLogLock = (path: string): (() => void) => {
  const lockPath = `${path}.lock`;
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      closeSync(fd);
      return () => {
        try { unlinkSync(lockPath); } catch { /* 并发接管方已删除 */ }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch { /* 锁刚好被持有方释放，下一轮直接创建 */ }
      if (attempt >= LOCK_ATTEMPTS) {
        throw new PlatformError('RECOVERY_EPOCH_LOCK_UNAVAILABLE', `另一进程正在推进恢复代次日志：${lockPath}`);
      }
      sleepSync(LOCK_RETRY_MS);
    }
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
  // C-23：私有父目录（0o700）先落位，锁文件与日志同目录创建。
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const releaseLock = acquireLogLock(path);
  try {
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
      digestAlgo: 'hmac-sha256',
      digest: '',
    };
    record.digest = digestOf('hmac-sha256', record.prevDigest, canonicalBody(record));
    // C-23：日志文件创建即 0o600（私有子目录在取锁前已落位）。
    appendRecordLine(path, raw, JSON.stringify(record));
    return record;
  } finally {
    releaseLock();
  }
};
