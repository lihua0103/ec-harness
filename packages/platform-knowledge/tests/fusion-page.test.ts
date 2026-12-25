/** EL12LIVE2B1：纯全局 RRF 分页器独立对照测试。
 *  参照真值在测试内独立实现：全池（不做窗口、不减省略数）直接全局排序后按 offset 切片；
 *  被测 fuseGlobalPage 只拿到窗口与向量，二者逐页必须一致。覆盖：深分页、窗前/窗后命中、
 *  空池、尾页、超尾、平票、错版/不一致 rank、重复冲突、跨页拼接。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fuseGlobalPage,
  type FusionLexicalRef,
  type FusionPageRequest,
  type FusionVectorEntry,
} from '../src/applicability/fusion-page.js';

const VECTOR_ONLY_RANK = Number.MAX_SAFE_INTEGER;
interface RefCandidate {
  id: string;
  revision: number;
  digest: string;
  state: string;
  lexicalRank: number;
  score: number;
}

/** 参照真值：全池候选 + 向量独有，同一权重与 tie-break 全局排序（独立于被测实现）。 */
function referenceGlobalOrder(
  pool: readonly FusionLexicalRef[],
  vectors: readonly FusionVectorEntry[],
  rrfK: number,
): RefCandidate[] {
  const candidates: RefCandidate[] = [];
  vectors.forEach((vector, vectorRank) => {
    if (vector.lexicalRank !== undefined) return; // 词面命中：不单列，并入下方词面条目加分
    candidates.push({ ...vector, lexicalRank: VECTOR_ONLY_RANK, score: 1 / (rrfK + vectorRank + 1) });
  });
  pool.forEach((ref, rank) => {
    const hitIndex = vectors.findIndex((v) => v.lexicalRank === rank);
    const bonus = hitIndex >= 0 ? 1 / (rrfK + hitIndex + 1) : 0;
    candidates.push({ ...ref, lexicalRank: rank, score: 1 / (rrfK + rank + 1) + bonus });
  });
  return candidates.sort(
    (a, b) => b.score - a.score || a.lexicalRank - b.lexicalRank || a.id.localeCompare(b.id),
  );
}

const toKeys = (refs: ReadonlyArray<{ id: string; revision: number }>): string[] =>
  refs.map((ref) => `${ref.id}@${ref.revision}`);

/** 构造确定性小词面池：id 唯一、revision 有变化（覆盖错版判定）。 */
const poolOf = (n: number): FusionLexicalRef[] =>
  Array.from({ length: n }, (_, i) => ({ id: `k${i}`, revision: (i % 3) + 1, digest: `d${i}`, state: 'ACTIVE' }));

/** 对全池+向量配置穷举网格：每个 (offset,limit) 逐页对照参照真值，并校验拼接与 total/nextOffset。 */
test('EL12LIVE2B1 穷举网格：局部窗口分页恒等于全池真值（深页/窗前后命中/尾/超尾/拼接）', () => {
  const vectorOnlySets: FusionVectorEntry[][] = [
    [],
    [{ id: 'v0', revision: 7, digest: 'dv0', state: 'ACTIVE' }],
    [
      { id: 'v0', revision: 7, digest: 'dv0', state: 'ACTIVE' },
      { id: 'v1', revision: 8, digest: 'dv1', state: 'ACTIVE' },
    ],
  ];
  let checked = 0;
  for (let n = 0; n <= 6; n += 1) {
    const pool = poolOf(n);
    const hitMaskMax = 1 << n;
    for (let mask = 0; mask < hitMaskMax; mask += 1) {
      for (const vectorOnly of vectorOnlySets) {
        for (const front of [false, true]) {
          const hits: FusionVectorEntry[] = [];
          for (let rank = 0; rank < n; rank += 1) {
            if ((mask & (1 << rank)) !== 0) hits.push({ ...pool[rank], lexicalRank: rank });
          }
          const vectors = front ? [...hits, ...vectorOnly] : [...vectorOnly, ...hits];
          const truth = referenceGlobalOrder(pool, vectors, 60);
          const voCount = vectors.filter((v) => v.lexicalRank === undefined).length;
          const total = n + voCount;
          for (let offset = 0; offset <= total + 2; offset += 1) {
            for (const limit of [1, 2, 3]) {
              const start = Math.max(0, offset - vectors.length);
              const end = Math.min(n, offset + limit);
              const request: FusionPageRequest = {
                lexicalTotal: n,
                lexicalWindow: pool.slice(start, end),
                vectors,
                offset,
                limit,
                rrfK: 60,
              };
              const page = fuseGlobalPage(request);
              const expected = truth.slice(offset, offset + limit).map((c) => ({ id: c.id, revision: c.revision, digest: c.digest, state: c.state }));
              assert.deepEqual(
                toKeys(page.refs),
                toKeys(expected),
                `n=${n} mask=${mask} vo=${voCount} front=${front} offset=${offset} limit=${limit}`,
              );
              assert.deepEqual(page.refs, expected, `payload n=${n} mask=${mask} offset=${offset} limit=${limit}`);
              assert.equal(page.total, total);
              assert.equal(page.offset, offset);
              assert.equal(page.nextOffset, offset + limit < total ? offset + limit : null);
              checked += 1;
            }
          }
        }
      }
    }
  }
  assert.ok(checked > 1000, `checked=${checked}`);
});

test('EL12LIVE2B1 跨页拼接：按 nextOffset 走完整页序列等于真值全序', () => {
  const n = 6;
  const pool = poolOf(n);
  const vectors: FusionVectorEntry[] = [
    { id: 'v0', revision: 7, digest: 'dv0', state: 'ACTIVE' },
    { ...pool[1], lexicalRank: 1 },
    { ...pool[4], lexicalRank: 4 },
  ];
  const truth = referenceGlobalOrder(pool, vectors, 60);
  const stitched: Array<{ id: string; revision: number }> = [];
  let offset = 0;
  for (;;) {
    const start = Math.max(0, offset - vectors.length);
    const end = Math.min(n, offset + 2);
    const page = fuseGlobalPage({ lexicalTotal: n, lexicalWindow: pool.slice(start, end), vectors, offset, limit: 2, rrfK: 60 });
    stitched.push(...page.refs.map((r) => ({ id: r.id, revision: r.revision })));
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  }
  assert.deepEqual(toKeys(stitched), toKeys(truth.map((c) => ({ id: c.id, revision: c.revision }))));
});

test('EL12LIVE2B1 平票：向量分与词法绝对 rank 同分时词法在前，向量独有缺席排后', () => {
  const pool = poolOf(3);
  // v0 的向量分 1/(60+0+1)=1/61 与词法 rank0 词法分 1/61 相同 → 平票，词法 rank 升序在前。
  const vectors: FusionVectorEntry[] = [{ id: 'v0', revision: 7, digest: 'dv0', state: 'ACTIVE' }];
  const truth = referenceGlobalOrder(pool, vectors, 60);
  assert.deepEqual(toKeys(truth), ['k0@1', 'v0@7', 'k1@2', 'k2@3']);
  const page = fuseGlobalPage({ lexicalTotal: 3, lexicalWindow: pool.slice(0, 3), vectors, offset: 0, limit: 4, rrfK: 60 });
  assert.deepEqual(toKeys(page.refs), ['k0@1', 'v0@7', 'k1@2', 'k2@3']);
});

test('EL12LIVE2B1 空池与超尾：total=向量独有，越尾安全空页且 nextOffset=null', () => {
  const vectors: FusionVectorEntry[] = [
    { id: 'v0', revision: 7, digest: 'dv0', state: 'ACTIVE' },
    { id: 'v1', revision: 8, digest: 'dv1', state: 'ACTIVE' },
  ];
  const empty = fuseGlobalPage({ lexicalTotal: 0, lexicalWindow: [], vectors, offset: 0, limit: 2, rrfK: 60 });
  assert.deepEqual(toKeys(empty.refs), ['v0@7', 'v1@8']);
  assert.equal(empty.total, 2);
  assert.equal(empty.nextOffset, null);
  const beyond = fuseGlobalPage({ lexicalTotal: 2, lexicalWindow: [], vectors: [], offset: 5, limit: 3, rrfK: 60 });
  assert.deepEqual(beyond.refs, []);
  assert.equal(beyond.total, 2);
  assert.equal(beyond.nextOffset, null);
});

test('EL12LIVE2B1 fail-closed：错版/不一致 rank/重复冲突/非法入参一律显式抛错', () => {
  const pool = poolOf(4);
  const base = { lexicalTotal: 4, offset: 0, limit: 2, rrfK: 60 };
  assert.throws(
    () => fuseGlobalPage({ ...base, lexicalWindow: pool.slice(0, 2), vectors: [{ id: 'k0', revision: 9, digest: 'x', state: 'ACTIVE', lexicalRank: 0 }] }),
    /FUSION_RANK_CONFLICT/,
  );
  assert.throws(
    () => fuseGlobalPage({ ...base, offset: 3, lexicalWindow: pool.slice(2, 4), vectors: [{ id: 'k2', revision: 3, digest: 'd2', state: 'ACTIVE', lexicalRank: 0 }] }),
    /FUSION_RANK_CONFLICT/,
  );
  assert.throws(
    () => fuseGlobalPage({ ...base, lexicalWindow: pool.slice(0, 3), vectors: [] }),
    /FUSION_WINDOW_MISMATCH/,
  );
  assert.throws(
    () => fuseGlobalPage({ ...base, lexicalWindow: pool.slice(0, 2), vectors: [{ id: 'other', revision: 1, digest: 'x', state: 'ACTIVE', lexicalRank: 99 }] }),
    /FUSION_VECTOR_RANK_OUT_OF_RANGE/,
  );
  assert.throws(
    () => fuseGlobalPage({ ...base, lexicalWindow: pool.slice(0, 2), vectors: [{ id: 'k3', revision: 1, digest: 'x', state: 'ACTIVE', lexicalRank: 3 }, { id: 'x1', revision: 1, digest: 'x', state: 'ACTIVE', lexicalRank: 3 }] }),
    /FUSION_VECTOR_DUP_RANK/,
  );
  assert.throws(
    () => fuseGlobalPage({ ...base, lexicalWindow: pool.slice(0, 2), vectors: [{ id: 'v0', revision: 7, digest: 'x', state: 'ACTIVE' }, { id: 'v0', revision: 8, digest: 'x', state: 'ACTIVE' }] }),
    /FUSION_VECTOR_DUP_ID/,
  );
  assert.throws(
    () => fuseGlobalPage({ ...base, lexicalWindow: pool.slice(0, 2), vectors: [{ id: 'k0', revision: 1, digest: 'd0', state: 'ACTIVE' }] }),
    /FUSION_RANK_CONFLICT/,
  );
  assert.throws(
    () => fuseGlobalPage({ ...base, lexicalWindow: [pool[0], { ...pool[0] }], vectors: [] }),
    /FUSION_WINDOW_DUP_ID/,
  );
  assert.throws(
    () => fuseGlobalPage({ ...base, lexicalWindow: pool.slice(0, 1), vectors: [] }),
    /FUSION_WINDOW_MISMATCH/,
  );
  assert.throws(() => fuseGlobalPage({ ...base, offset: -1, lexicalWindow: pool.slice(0, 2), vectors: [] }), /FUSION_PAGE_INVALID/);
  assert.throws(() => fuseGlobalPage({ ...base, limit: 0, lexicalWindow: [], vectors: [] }), /FUSION_PAGE_INVALID/);
  assert.throws(() => fuseGlobalPage({ ...base, rrfK: -1, lexicalWindow: pool.slice(0, 2), vectors: [] }), /FUSION_PAGE_INVALID/);
  assert.throws(() => fuseGlobalPage({ ...base, lexicalTotal: -1, lexicalWindow: [], vectors: [] }), /FUSION_PAGE_INVALID/);
});
