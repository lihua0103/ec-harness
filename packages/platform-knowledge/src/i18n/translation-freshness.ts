/** KNW-24：可读摘要/译文的来源版本判定（纯内核）。
 *
 *  可读文本（译文/可读摘要）与原文是两份东西：必须各带来源修订与摘要版本，才能判断它是否仍对应当前结论。
 *  本模块只做判定，不读存储、不改正文：
 *  - 没有可读版本 → NOT_TRANSLATED，结论不受影响；
 *  - 译文自报 stale（改过译文未复核）→ 停止结论、返回待确认；
 *  - 来源修订漂移（fromRevision ≠ 当前修订）→ 停止结论、返回获准原文定位（locale@revision + 摘要版本）；
 *  - 未记来源摘要版本 → 无法核对 → 停止结论、待确认（不猜它是对的）。
 *  停止只作用于「可读版本生成的结论」：原文定位仍可返回，但不得把译文当作当前结论的依据。
 */
import type { KnowledgeRecord } from '../schema.js';

/** 终止原因：决定调用方是回原文还是等人确认。 */
export type ReadableStopReason = 'TRANSLATION_MARKED_STALE' | 'SOURCE_REVISION_DRIFT' | 'SOURCE_DIGEST_MISSING';

/** 可读版本判定结果。 */
export type ReadableVerdict =
  | { state: 'NOT_TRANSLATED'; conclusion: { status: 'USABLE' } }
  | {
      state: 'FRESH';
      source: { locale: string; revision: number; digest: string };
      conclusion: { status: 'USABLE' };
    }
  | {
      state: 'STALE';
      reason: ReadableStopReason;
      conclusion: {
        status: 'STOPPED';
        action: 'ORIGINAL_LOCATOR' | 'PENDING_CONFIRMATION';
        /** 获准原文定位：来源语言与修订；摘要版本只在已记录时给出。 */
        original: { locale: string; revision: number; digest?: string };
      };
    };

/** 判定一条记录的可读版本（译文/可读摘要）是否仍可支撑结论。
 *  @param record 知识记录（含可选 i18n.translation）。
 *  @returns 判定结果；不抛异常，不读存储。 */
export function translationFreshness(record: Pick<KnowledgeRecord, 'revision' | 'i18n'>): ReadableVerdict {
  const translation = record.i18n?.translation;
  if (translation === undefined) return { state: 'NOT_TRANSLATED', conclusion: { status: 'USABLE' } };
  const original = {
    locale: translation.fromLocale,
    revision: translation.fromRevision,
    ...(translation.sourceDigest !== undefined ? { digest: translation.sourceDigest } : {}),
  };
  if (translation.state === 'stale') {
    return {
      state: 'STALE',
      reason: 'TRANSLATION_MARKED_STALE',
      conclusion: { status: 'STOPPED', action: 'PENDING_CONFIRMATION', original },
    };
  }
  if (translation.fromRevision !== record.revision) {
    return {
      state: 'STALE',
      reason: 'SOURCE_REVISION_DRIFT',
      conclusion: { status: 'STOPPED', action: 'ORIGINAL_LOCATOR', original },
    };
  }
  if (translation.sourceDigest === undefined) {
    return {
      state: 'STALE',
      reason: 'SOURCE_DIGEST_MISSING',
      conclusion: { status: 'STOPPED', action: 'PENDING_CONFIRMATION', original },
    };
  }
  return {
    state: 'FRESH',
    source: { locale: translation.fromLocale, revision: translation.fromRevision, digest: translation.sourceDigest },
    conclusion: { status: 'USABLE' },
  };
}
