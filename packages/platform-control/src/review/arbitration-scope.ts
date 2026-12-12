/** 分歧死锁的仲裁范围（ORC-05）：仲裁每次只裁一条发现——被裁的必须是待裁清单里的一条，
 *  其余待裁发现的处置原样保留；借一次仲裁顺手裁掉别的发现一律拒绝。纯函数，不落库。 */
import { PlatformError } from '../registry.js';

/** 一次仲裁请求：待裁发现键 + 本次实际裁定的条目（调用方只能给一条）。 */
export interface DeadlockArbitrationInput {
  pending: readonly string[];
  arbitrated: ReadonlyArray<{
    findingKey: string;
    verdict: 'producer' | 'reviewer';
    evidenceRefs: readonly string[];
  }>;
}

/** 仲裁结论：被裁键、裁定方向、证据引用与仍未裁的发现键。 */
export interface DeadlockArbitrationResult {
  ruledKey: string;
  verdict: 'producer' | 'reviewer';
  evidenceRefs: string[];
  remaining: string[];
}

const nonBlank = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** 裁定一条死锁发现：待裁为空 → ARBITRATION_NO_PENDING；一次给出零条或多条 → ARBITRATION_SCOPE_VIOLATION
 *  （范围限一条）；被裁键不在待裁清单 → ARBITRATION_SCOPE_VIOLATION；无证据引用 →
 *  ARBITRATION_EVIDENCE_REQUIRED。返回新的剩余清单，不改入参。 */
export function arbitrateOneFinding(input: DeadlockArbitrationInput): DeadlockArbitrationResult {
  const pending = input?.pending ?? [];
  if (pending.length === 0) throw new PlatformError('ARBITRATION_NO_PENDING');
  const arbitrated = input?.arbitrated ?? [];
  if (arbitrated.length !== 1) {
    throw new PlatformError('ARBITRATION_SCOPE_VIOLATION', `count:${arbitrated.length}`);
  }
  const [ruled] = arbitrated;
  if (!nonBlank(ruled?.findingKey)) throw new PlatformError('ARBITRATION_SCOPE_VIOLATION', 'findingKey');
  const key = ruled.findingKey.trim();
  if (!pending.map((item) => item.trim()).includes(key)) {
    throw new PlatformError('ARBITRATION_SCOPE_VIOLATION', `not-pending:${key}`);
  }
  if (ruled.verdict !== 'producer' && ruled.verdict !== 'reviewer') {
    throw new PlatformError('ARBITRATION_SCOPE_VIOLATION', 'verdict');
  }
  const evidenceRefs = (ruled.evidenceRefs ?? []).map((ref) => (nonBlank(ref) ? ref.trim() : ''));
  if (evidenceRefs.length === 0 || evidenceRefs.some((ref) => ref === '')) {
    throw new PlatformError('ARBITRATION_EVIDENCE_REQUIRED', key);
  }
  return {
    ruledKey: key,
    verdict: ruled.verdict,
    evidenceRefs,
    remaining: pending.filter((item) => item.trim() !== key),
  };
}
