/** 引用确定性校验（QCP-07）：只承载纯判定，不接存储。
 *  角色输出里的 evidenceRefs 必须能在本次 Run 的输入清单或知识绑定集合中找到；
 *  两个集合都缺失或为空表示无从校验，此时不拒绝任何发现——宁可如实跳过，也不误杀。
 *  只判定并收集违规项，不接存储、不决定退回，是否自修由调用方决定。
 *
 *  纯函数：不读库、不写库、入参不被修改，不抛异常。
 */

/** 已知引用集合：输入标识符与知识标识符。集合缺失表示无从校验，此时不拒绝。 */
export interface KnownReferences {
  readonly inputIds?: readonly string[];
  readonly knowledgeIds?: readonly string[];
}

/** 一条未命中的引用：发现 key、被引用的标识符，以及未命中的原因。 */
export interface ReferenceViolation {
  readonly key: string;
  readonly ref: string;
  readonly reason: 'unknown-input' | 'unknown-knowledge' | 'unknown';
}

/** 校验结论：是否真的做了校验，以及未命中的引用。 */
export interface ReferenceCheckResult {
  /** 是否真的做了校验（两个集合都缺失或为空 → false）。 */
  readonly checked: boolean;
  readonly violations: readonly ReferenceViolation[];
}

/** 只做 trim，不做其它规范化；trim 后为空视为未声明引用。 */
const normalizeRef = (ref: string): string => ref.trim();

/** 引用集合；缺失或为空时为 null。 */
const idsOf = (ids: readonly string[] | undefined): ReadonlySet<string> | null => {
  if (ids === undefined) return null;
  if (ids.length === 0) return null;
  return new Set(ids.map(normalizeRef));
};

/** 逐条校验发现的 evidenceRef 是否存在于已知集合；空引用跳过，同一 (key, ref) 只记一条。 */
export function checkReferences(
  findings: readonly { key: string; evidenceRefs?: readonly string[] }[],
  known: KnownReferences | undefined,
): ReferenceCheckResult {
  const inputIds = idsOf(known?.inputIds);
  const knowledgeIds = idsOf(known?.knowledgeIds);
  if (inputIds === null && knowledgeIds === null) {
    return Object.freeze({ checked: false, violations: Object.freeze([]) });
  }
  // 两个集合都有时无从区分归属，统一记 unknown；只有一边时按那一边的语义记原因。
  const reason: ReferenceViolation['reason'] =
    inputIds !== null && knowledgeIds !== null
      ? 'unknown'
      : inputIds !== null
        ? 'unknown-input'
        : 'unknown-knowledge';
  const violations: ReferenceViolation[] = [];
  const seen = new Set<string>();
  for (const finding of findings) {
    const refs = finding.evidenceRefs;
    if (refs === undefined) continue;
    for (const declared of refs) {
      const ref = normalizeRef(declared);
      if (!ref) continue;
      if (inputIds?.has(ref) === true || knowledgeIds?.has(ref) === true) continue;
      const dedupeKey = `${finding.key}\u0000${ref}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      violations.push(Object.freeze({ key: finding.key, ref, reason }));
    }
  }
  return Object.freeze({ checked: true, violations: Object.freeze(violations) });
}
