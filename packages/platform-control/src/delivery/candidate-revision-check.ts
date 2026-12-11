/** 绑定候选修订存在性校验（QCP-03）：只承载纯判定，不接存储。
 *  发现若声明了 boundCandidateRevision，该修订必须能在本次 Run 已知的候选修订集合里找到；
 *  集合缺失或为空表示无从校验，此时不拒绝任何发现——宁可如实跳过，也不误杀。
 *
 *  纯函数：不读库、不写库、入参不被修改，不抛异常。
 */

/** 已知候选修订：工件名 → 该工件当前修订号（字符串化）。集合缺失表示无从校验，此时不拒绝。 */
export type KnownCandidateRevisions = Readonly<Record<string, string>> | undefined;

/** 一条未命中的发现：key 与它声明的修订。 */
export interface RevisionCheckViolation {
  readonly key: string;
  readonly boundCandidateRevision: string;
}

/** 校验结论：是否真的做了校验，以及未命中的发现。 */
export interface RevisionCheckResult {
  /** 是否真的做了校验（集合为 undefined 或空 → false）。 */
  readonly checked: boolean;
  readonly violations: readonly RevisionCheckViolation[];
}

/** 只做 trim，不做其它规范化；trim 后为空视为未声明修订。 */
const normalizeRevision = (revision: string): string => revision.trim();

/** 已知修订集合的取值集合；集合缺失或为空时为 null。 */
const knownRevisionsOf = (known: KnownCandidateRevisions): ReadonlySet<string> | null => {
  if (known === undefined) return null;
  const revisions = Object.values(known);
  if (revisions.length === 0) return null;
  return new Set(revisions.map(normalizeRevision));
};

/** 逐条校验发现的绑定修订是否存在于已知集合；未声明修订的发现跳过，同一 key 重复出现各算各的。 */
export function checkCandidateRevisions(
  findings: readonly { key: string; boundCandidateRevision?: string }[],
  known: KnownCandidateRevisions,
): RevisionCheckResult {
  const knownRevisions = knownRevisionsOf(known);
  if (knownRevisions === null) return Object.freeze({ checked: false, violations: Object.freeze([]) });
  const violations: RevisionCheckViolation[] = [];
  for (const finding of findings) {
    const declared = finding.boundCandidateRevision;
    if (declared === undefined) continue;
    const revision = normalizeRevision(declared);
    if (!revision) continue;
    if (knownRevisions.has(revision)) continue;
    violations.push(Object.freeze({ key: finding.key, boundCandidateRevision: revision }));
  }
  return Object.freeze({ checked: true, violations: Object.freeze(violations) });
}
