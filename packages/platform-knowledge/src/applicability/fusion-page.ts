/** EL12LIVE2B1：纯全局 RRF 融合分页器（无 IO、无状态，独立可对照测试）。
 *
 *  背景：现行 hybridAugmentFtsPage 的 RRF 用收窄窗口内 refs 序位计分，同一条目在不同页
 *  得到不同窗口相对 rank，融合全局序随 offset 漂移，向量独有条目逐页重复、total 与分页
 *  不一致。本排序器把融合收敛为单一可证全局序，只做排序与切片：
 *  - 输入有效词面总数 N、全局有序窗 [start,end)（start=max(0,offset-K)、end=min(N,offset+limit)，
 *    K=向量候选数），以及 K 个已过滤唯一向量（带对全词面精确 id+revision 命中的绝对 rank，
 *    缺省即向量独有）。
 *  - RRF 用绝对 rank，权重同现行：词法 1/(rrfK+rank+1)，向量 1/(rrfK+向量序+1)，双通道相加；
 *    同分先词法绝对 rank 升序（向量独有视为缺席=Number.MAX_SAFE_INTEGER），再 id 升序，
 *    与 service.ts 现行 tie-break 一致。
 *  - 禁止跨版借分：向量加分只并入 id 与 revision 都精确相等的词面条目；命中 rank 与窗口条目
 *    id/revision 不一致、向量重复 id、重复命中 rank、向量独有 id 出现在窗口等一律抛错（fail-closed）。
 *  - 分页可证性：窗前省略纯词面（rank<start 且无向量命中，数=min(start,N)-窗前交集数）的
 *    全局位次 ≤ rank+K < offset（向量总数 ≤ K），必已排进前 offset；窗前已列入向量的词面条目
 *    全局位次同理 < offset，留在局部序前缀中随切片跳过、不重复输出。全局序限制在局部可观察集上
 *    保序且全局位次沿局部序单调，故「局部排序后扣除省略数再按 offset 切片」恒等于全局序
 *    [offset, offset+limit)：offset = 省略纯词面数 + 局部序中全局位次<offset 的条目数为计数恒等式。
 *  - total=N+向量独有数；越尾安全返回空页；nextOffset 口径同现行（offset+limit<total 才有值）。
 */
export interface FusionLexicalRef {
  id: string;
  revision: number;
  digest: string;
  state: string;
}

/** 向量候选：已过租户/可见性过滤，按向量分降序唯一排列（数组下标即向量通道绝对 rank）。
 *  lexicalRank=对全词面池精确 id+revision 命中的绝对 rank；缺省=向量独有。digest/state 供
 *  向量独有或窗外命中条目作 refs 载荷（窗内命中以窗口词面 ref 为准）。 */
export interface FusionVectorEntry {
  id: string;
  revision: number;
  digest: string;
  state: string;
  lexicalRank?: number;
}

export interface FusionPageRequest {
  /** 有效词面总数 N（实时失效闸之后）。 */
  lexicalTotal: number;
  /** 全局有序窗=词面池 [start,end) 的 refs，start=max(0,offset-K)，end=min(N,offset+limit)。 */
  lexicalWindow: readonly FusionLexicalRef[];
  vectors: readonly FusionVectorEntry[];
  offset: number;
  limit: number;
  rrfK: number;
}

export interface FusionPageRef {
  id: string;
  revision: number;
  digest: string;
  state: string;
}

export interface FusionPageResult {
  refs: FusionPageRef[];
  total: number;
  offset: number;
  nextOffset: number | null;
}

interface FusionCandidate {
  id: string;
  revision: number;
  digest: string;
  state: string;
  /** 词法绝对 rank；向量独有=Number.MAX_SAFE_INTEGER（同现行 tie-break 缺席语义）。 */
  lexicalRank: number;
  score: number;
}

const VECTOR_ONLY_RANK = Number.MAX_SAFE_INTEGER;

const isSafeInt = (value: unknown): value is number => Number.isSafeInteger(value);

/** 纯全局 RRF 分页：契约见文件头。任何输入不一致显式抛错，不做静默修复。 */
export function fuseGlobalPage(request: FusionPageRequest): FusionPageResult {
  const { lexicalTotal, lexicalWindow, vectors, offset, limit, rrfK } = request;
  if (!isSafeInt(lexicalTotal) || lexicalTotal < 0) throw new Error('FUSION_PAGE_INVALID');
  if (!isSafeInt(offset) || offset < 0) throw new Error('FUSION_PAGE_INVALID');
  if (!isSafeInt(limit) || limit < 1) throw new Error('FUSION_PAGE_INVALID');
  if (!isSafeInt(rrfK) || rrfK < 0) throw new Error('FUSION_PAGE_INVALID');
  // K=向量候选数：窗口起点随之确定，保证「窗前省略纯词面全局位次<offset」这一前缀恒等式成立。
  const start = Math.max(0, offset - vectors.length);
  const end = Math.min(lexicalTotal, offset + limit);
  if (lexicalWindow.length !== Math.max(0, end - start)) throw new Error('FUSION_WINDOW_MISMATCH');
  const windowIds = new Set<string>();
  for (const ref of lexicalWindow) {
    if (!isSafeInt(ref.revision)) throw new Error('FUSION_PAGE_INVALID');
    if (windowIds.has(ref.id)) throw new Error('FUSION_WINDOW_DUP_ID');
    windowIds.add(ref.id);
  }
  // 向量侧唯一性：唯一 id、唯一命中 rank、命中 rank 在 [0,N) 内；与窗口的 id/revision 必须精确一致。
  const seenVectorIds = new Set<string>();
  const seenHitRanks = new Set<number>();
  for (const vector of vectors) {
    if (!isSafeInt(vector.revision)) throw new Error('FUSION_PAGE_INVALID');
    if (seenVectorIds.has(vector.id)) throw new Error('FUSION_VECTOR_DUP_ID');
    seenVectorIds.add(vector.id);
    if (vector.lexicalRank === undefined) {
      if (windowIds.has(vector.id)) throw new Error('FUSION_RANK_CONFLICT');
      continue;
    }
    const rank = vector.lexicalRank;
    if (!isSafeInt(rank) || rank < 0 || rank >= lexicalTotal) throw new Error('FUSION_VECTOR_RANK_OUT_OF_RANGE');
    if (seenHitRanks.has(rank)) throw new Error('FUSION_VECTOR_DUP_RANK');
    seenHitRanks.add(rank);
    if (rank >= start && rank < end) {
      const ref = lexicalWindow[rank - start];
      if (ref.id !== vector.id || ref.revision !== vector.revision) throw new Error('FUSION_RANK_CONFLICT');
    } else if (windowIds.has(vector.id)) {
      // 声称命中窗外 rank 却与窗口内条目同 id：rank 或 revision 必有一处不一致，拒绝。
      throw new Error('FUSION_RANK_CONFLICT');
    }
  }
  // 组装局部可观察集：窗口词面（窗内命中并入向量加分）+ 窗外命中 + 向量独有。
  const bonusByRank = new Map<number, number>();
  const candidates: FusionCandidate[] = [];
  vectors.forEach((vector, vectorRank) => {
    const vectorScore = 1 / (rrfK + vectorRank + 1);
    if (vector.lexicalRank === undefined) {
      candidates.push({
        id: vector.id,
        revision: vector.revision,
        digest: vector.digest,
        state: vector.state,
        lexicalRank: VECTOR_ONLY_RANK,
        score: vectorScore,
      });
      return;
    }
    const rank = vector.lexicalRank;
    if (rank >= start && rank < end) bonusByRank.set(rank, vectorScore);
    else
      candidates.push({
        id: vector.id,
        revision: vector.revision,
        digest: vector.digest,
        state: vector.state,
        lexicalRank: rank,
        score: 1 / (rrfK + rank + 1) + vectorScore,
      });
  });
  lexicalWindow.forEach((ref, index) => {
    const rank = start + index;
    const bonus = bonusByRank.get(rank);
    candidates.push({
      id: ref.id,
      revision: ref.revision,
      digest: ref.digest,
      state: ref.state,
      lexicalRank: rank,
      score: 1 / (rrfK + rank + 1) + (bonus ?? 0),
    });
  });
  // 现行权重与 tie-break：分数降序 → 词法绝对 rank 升序（缺席=MAX）→ id 升序。
  candidates.sort(
    (a, b) => b.score - a.score || a.lexicalRank - b.lexicalRank || a.id.localeCompare(b.id),
  );
  // 窗前省略纯词面数（无向量命中且 rank<start）必已排进前 offset；窗前已列入向量的词面条目
  // 同样必在前 offset 且不得重复输出（留在前缀随切片跳过）。扣除后切片即全局序 [offset,offset+limit)。
  let frontHits = 0;
  for (const vector of vectors) if (vector.lexicalRank !== undefined && vector.lexicalRank < start) frontHits += 1;
  const omittedPureBeforeWindow = Math.min(start, lexicalTotal) - frontHits;
  const localSkip = offset - omittedPureBeforeWindow;
  if (localSkip < 0) throw new Error('FUSION_PAGE_INVALID');
  const page = candidates.slice(localSkip, localSkip + limit);
  const total = lexicalTotal + candidates.filter((c) => c.lexicalRank === VECTOR_ONLY_RANK).length;
  return {
    refs: page.map((candidate) => ({ id: candidate.id, revision: candidate.revision, digest: candidate.digest, state: candidate.state })),
    total,
    offset,
    nextOffset: offset + limit < total ? offset + limit : null,
  };
}
