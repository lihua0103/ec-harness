/** 上下文摘要守卫（ORC-11）：预算压缩后的摘要必须保住判定所需的强制条件，缺任何一项即拒绝，
 *  只展示获准索引或标明缺证，不驱动判定。
 *
 *  五项强制内容与架构 §5.3 的「前提、反例、许可、缺证动作、可续读定位」一一对应：
 *  forbiddenConditions（禁用条件/前提）、counterexamples（反例）、license（许可）、
 *  missingEvidenceAction（缺证动作）、resumeFrom（可续读定位）。纯函数，不改入参。 */

/** 摘要必须保住的内容键（封闭清单，顺序即拒绝报告顺序）。 */
export const SUMMARY_REQUIRED_SECTIONS = [
  'forbiddenConditions',
  'counterexamples',
  'license',
  'missingEvidenceAction',
  'resumeFrom',
] as const;

/** 一项强制内容。 */
export type SummaryRequiredSection = (typeof SUMMARY_REQUIRED_SECTIONS)[number];

/** 压缩后的摘要内容：三项为非空字符串清单，两项为非空文本。 */
export interface ContextSummarySections {
  forbiddenConditions: readonly string[];
  counterexamples: readonly string[];
  license: string;
  missingEvidenceAction: string;
  resumeFrom: string;
}

/** 摘要判定：通过时 accepts=true；拒绝时给缺失键与展示口径（仅获准索引、不驱动判定）。 */
export type SummaryGuardResult =
  | { accepts: true; sections: ContextSummarySections }
  | {
    accepts: false;
    missing: readonly SummaryRequiredSection[];
    /** 拒绝时界面只能展示获准索引或标明缺证，不得把该摘要当依据。 */
    display: 'APPROVED_INDEX_ONLY';
    drivesJudgement: false;
  };

/** 清单类字段：非空字符串、去空白后仍非空、至少一条。 */
const nonEmptyList = (value: unknown): string[] | null => {
  if (!Array.isArray(value) || value.length === 0) return null;
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) return null;
    items.push(item.trim());
  }
  return items;
};

/** 文本类字段：非空字符串、去空白后仍非空。 */
const nonEmptyText = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

/** 逐项判定摘要是否保住五项强制内容：缺一项即拒绝，并如实列出全部缺失键（不只报第一项）。 */
export function guardContextSummary(input: Partial<ContextSummarySections>): SummaryGuardResult {
  const missing: SummaryRequiredSection[] = [];
  const forbiddenConditions = nonEmptyList(input.forbiddenConditions);
  if (forbiddenConditions === null) missing.push('forbiddenConditions');
  const counterexamples = nonEmptyList(input.counterexamples);
  if (counterexamples === null) missing.push('counterexamples');
  const license = nonEmptyText(input.license);
  if (license === null) missing.push('license');
  const missingEvidenceAction = nonEmptyText(input.missingEvidenceAction);
  if (missingEvidenceAction === null) missing.push('missingEvidenceAction');
  const resumeFrom = nonEmptyText(input.resumeFrom);
  if (resumeFrom === null) missing.push('resumeFrom');
  if (missing.length > 0) {
    return { accepts: false, missing, display: 'APPROVED_INDEX_ONLY', drivesJudgement: false };
  }
  return {
    accepts: true,
    sections: {
      forbiddenConditions: forbiddenConditions as string[],
      counterexamples: counterexamples as string[],
      license: license as string,
      missingEvidenceAction: missingEvidenceAction as string,
      resumeFrom: resumeFrom as string,
    },
  };
}
