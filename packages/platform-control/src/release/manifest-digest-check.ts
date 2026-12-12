/** 发布清单摘要复算（REL-03）：清单结构与 source/effective 两段摘要的复算复用
 *  release-manifest 的 assertReleaseEnvelope（executor-bytes 摘要公式），本模块只把「摘要不符」
 *  翻译成放行侧的拒绝码 RELEASE_MANIFEST_DIGEST_MISMATCH，并可比对调用方给出的实测摘要。
 *  纯函数：不读文件、不读时钟、无副作用；结构不合法时原样抛出清单侧既有错误码。 */
import { PlatformError } from '../registry.js';
import { assertReleaseEnvelope, type ReleaseEnvelope } from '../release-manifest.js';

/** 摘要复算不符的拒绝码：清单自带摘要与复算值不一致，或与实测摘要不一致。 */
export const MANIFEST_DIGEST_MISMATCH = 'RELEASE_MANIFEST_DIGEST_MISMATCH';

/** 清单侧两段摘要不符的既有错误码到段名的映射；其余错误码不是摘要问题，原样抛出。 */
const MISMATCH_SEGMENT: Record<string, 'source' | 'effective'> = {
  WORKER_ENVELOPE_SOURCE_DIGEST_MISMATCH: 'source',
  WORKER_ENVELOPE_EFFECTIVE_DIGEST_MISMATCH: 'effective',
};

/** 复算入参：待验清单与可选的实测摘要（如部署目录 executor-bytes 复算值）；实测值缺省则只
 *  复算清单自带摘要。 */
export interface ManifestDigestCheckInput {
  manifest: unknown;
  measured?: { source?: string; effective?: string };
}

/** 复算结论：ok=true 时带通过校验的清单；不符时给拒绝码、段名与（实测比对时的）期望/实测值。 */
export interface ManifestDigestCheckOutcome {
  ok: boolean;
  refusal?: typeof MANIFEST_DIGEST_MISMATCH;
  segment?: 'source' | 'effective';
  expected?: string;
  actual?: string;
  envelope?: ReleaseEnvelope;
}

/** 复算清单两段摘要并与实测摘要逐段比对。摘要不符返回 ok=false（不抛错，由调用方决定拒绝形态）；
 *  结构不合法沿用清单侧错误码抛出。 */
export function checkManifestDigests(input: ManifestDigestCheckInput): ManifestDigestCheckOutcome {
  let envelope: ReleaseEnvelope;
  try {
    envelope = assertReleaseEnvelope(input.manifest);
  } catch (error) {
    const segment = error instanceof PlatformError ? MISMATCH_SEGMENT[error.code] : undefined;
    if (segment === undefined) throw error;
    return { ok: false, refusal: MANIFEST_DIGEST_MISMATCH, segment };
  }
  for (const segment of ['source', 'effective'] as const) {
    const measured = input.measured?.[segment];
    if (measured !== undefined && measured !== envelope[segment].digest) {
      return {
        ok: false,
        refusal: MANIFEST_DIGEST_MISMATCH,
        segment,
        expected: envelope[segment].digest,
        actual: measured,
      };
    }
  }
  return { ok: true, envelope };
}
