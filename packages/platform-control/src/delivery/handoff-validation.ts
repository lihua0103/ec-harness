/** 交接件版本竞争（FAL-06）的控制面校验：schema 版本不符或来源修订过期的交接件拒收；
 *  复核结论对应的修订过期则作废重跑。纯函数、无副作用，不读时钟、不落库。
 *  错误码沿用既有命名：schema 不符与来源修订过期取内核 accept.ts 的拒收理由
 *  （HANDOFF_SCHEMA_MISMATCH / HANDOFF_SOURCE_REVISION_STALE），复核作废理由取内核
 *  review-validity.ts 的 REVIEW_CONCLUSION_STALE；入参不合法统一用 HANDOFF_INPUT_INVALID。 */
import { PlatformError } from '../registry.js';

/** 交接件的信封视图：只看版本与来源修订，其余字段与校验无关。 */
export interface HandoffEnvelopeView {
  /** 交接件声明的 schema 版本；接收方期望值由调用方给。 */
  schemaVersion: unknown;
  /** 交接件签发时所针对的来源修订；过期判定以它和当前修订比较。 */
  sourceRevision: unknown;
}

/** 复核结论视图：结论绑定它复核时的那一版修订。 */
export interface ReviewConclusionView {
  sourceRevision: unknown;
}

/** 复核结论的有效性：valid 为 false 时结论作废、必须重跑复核；reason 说明作废理由。 */
export type ReviewConclusionValidity =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: 'REVIEW_CONCLUSION_STALE' };

/** 期望版本号不合法：调用方给错版本号不是交接件的问题，单独报入参错误。 */
const expectedVersionInvalid = (expectedVersion: unknown): PlatformError =>
  new PlatformError('HANDOFF_INPUT_INVALID', `expectedVersion: ${String(expectedVersion)}`);

/** 修订号不合法：必须是正整数，否则无法比较过期与否。 */
const revisionInvalid = (field: string, value: unknown): PlatformError =>
  new PlatformError('HANDOFF_INPUT_INVALID', `${field}: ${String(value)}`);

/** 校验交接件 schema 版本：与期望版本不符即拒收，抛 HANDOFF_SCHEMA_MISMATCH，消息带两侧版本，
 *  拒收本身可审计；期望版本不是正整数时抛 HANDOFF_INPUT_INVALID。纯函数，无副作用。 */
export function validateHandoffSchema(record: HandoffEnvelopeView, expectedVersion: number): void {
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw expectedVersionInvalid(expectedVersion);
  if (record?.schemaVersion !== expectedVersion) {
    throw new PlatformError(
      'HANDOFF_SCHEMA_MISMATCH',
      `期望 schemaVersion ${expectedVersion}，实际 ${String(record?.schemaVersion)}`,
    );
  }
}

/** 来源修订是否过期：交接件的 sourceRevision 小于当前修订即过期（等于当前修订不算过期）。
 *  任一侧不是正整数时抛 HANDOFF_INPUT_INVALID，不把不可比当成未过期。纯函数，无副作用。 */
export function isSourceRevisionStale(record: HandoffEnvelopeView, currentRevision: number): boolean {
  if (!Number.isSafeInteger(currentRevision) || currentRevision < 1) {
    throw revisionInvalid('currentRevision', currentRevision);
  }
  const sourceRevision = record?.sourceRevision;
  if (typeof sourceRevision !== 'number' || !Number.isSafeInteger(sourceRevision) || sourceRevision < 1) {
    throw revisionInvalid('sourceRevision', sourceRevision);
  }
  return sourceRevision < currentRevision;
}

/** 来源修订是否超前（DEV-01/FAL-06）：交接件的 sourceRevision 大于当前修订即错配，接收侧必须
 *  拒收（HANDOFF_SOURCE_REVISION_AHEAD，与 platform-runtime accept.ts 同口径）——只拦落后方向会
 *  放行「未来修订」。任一侧不是正整数时抛 HANDOFF_INPUT_INVALID。纯函数，无副作用。 */
export function isSourceRevisionAhead(record: HandoffEnvelopeView, currentRevision: number): boolean {
  if (!Number.isSafeInteger(currentRevision) || currentRevision < 1) {
    throw revisionInvalid('currentRevision', currentRevision);
  }
  const sourceRevision = record?.sourceRevision;
  if (typeof sourceRevision !== 'number' || !Number.isSafeInteger(sourceRevision) || sourceRevision < 1) {
    throw revisionInvalid('sourceRevision', sourceRevision);
  }
  return sourceRevision > currentRevision;
}

/** 复核结论是否仍然有效：结论对应的修订与当前修订不同即作废（含更旧与更新两种漂移），
 *  返回 { valid: false, reason: 'REVIEW_CONCLUSION_STALE' } 要求重跑复核；相同则 valid。
 *  任一侧不是正整数时抛 HANDOFF_INPUT_INVALID。纯函数，无副作用。 */
export function invalidateStaleReview(
  review: ReviewConclusionView,
  currentRevision: number,
): ReviewConclusionValidity {
  if (!Number.isSafeInteger(currentRevision) || currentRevision < 1) {
    throw revisionInvalid('currentRevision', currentRevision);
  }
  const sourceRevision = review?.sourceRevision;
  if (typeof sourceRevision !== 'number' || !Number.isSafeInteger(sourceRevision) || sourceRevision < 1) {
    throw revisionInvalid('sourceRevision', sourceRevision);
  }
  if (sourceRevision !== currentRevision) return { valid: false, reason: 'REVIEW_CONCLUSION_STALE' };
  return { valid: true };
}
