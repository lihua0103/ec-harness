/** 装入片段的固定来源（ORC-11 / KNW-23）：每个装入上下文的片段必须携带冻结的文档身份
 *  （文档标识 + 修订号 + 摘要），来源取不到时该片段不可装入、也不回落到实时检索或最新版本。
 *  来源只来自调用方给出的冻结事实，本模块不读文件、不查库、不猜版本。 */

/** 一段上下文来源的冻结身份：documentId 是该文档在控制面的稳定标识，revision/digest 是冻结时的
 *  版本与内容摘要；三者缺一即视为来源不可固定。 */
export interface SegmentSourceRef {
  documentId: string;
  revision: number;
  digest: string;
}

/** 来源固定结果：ok 时带冻结来源；不 ok 时带稳定原因码，调用方不得装入该片段全文。 */
export type SegmentSourcePin =
  | { ok: true; source: SegmentSourceRef }
  | { ok: false; code: 'CONTEXT_SEGMENT_SOURCE_MISSING' };

/** 摘要形状：sha256 小写十六进制。 */
const DIGEST = /^[a-f0-9]{64}$/;

/** 固定片段来源：文档标识去空白后非空、修订号为正整数、摘要为 64 位十六进制才算可固定；
 *  任一不满足即 ok:false（不补默认值、不按当前版本顶替）。 */
export function pinSegmentSource(source: SegmentSourceRef | undefined): SegmentSourcePin {
  if (source === undefined) return { ok: false, code: 'CONTEXT_SEGMENT_SOURCE_MISSING' };
  if (typeof source.documentId !== 'string' || !source.documentId.trim()) {
    return { ok: false, code: 'CONTEXT_SEGMENT_SOURCE_MISSING' };
  }
  if (!Number.isSafeInteger(source.revision) || source.revision < 1) {
    return { ok: false, code: 'CONTEXT_SEGMENT_SOURCE_MISSING' };
  }
  if (typeof source.digest !== 'string' || !DIGEST.test(source.digest)) {
    return { ok: false, code: 'CONTEXT_SEGMENT_SOURCE_MISSING' };
  }
  return {
    ok: true,
    source: {
      documentId: source.documentId.trim(),
      revision: source.revision,
      digest: source.digest,
    },
  };
}
