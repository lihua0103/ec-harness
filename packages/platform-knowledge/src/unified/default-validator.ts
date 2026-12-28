/** 统一知识库默认确定性验证器（装配层注入 sharedUnifiedRuntime）：
 *  录入后按固定三组用例（positive / negative / boundary）自检五要素结构、作用域一致性与卫生闸，
 *  通过才记 PASSED（由 runtime 标注 VERIFIED），任一项不满足记 FAILED；不伪造证据、不调用模型。
 *  LEGACY_MIGRATION 条目不做自动验证（迁移条目的确认态由迁移/后续独立验证决定）。 */
import { createSensitiveContentHygieneChecker, hasRealDataMarkers, type HygieneChecker } from '../hygiene.js';
import type { KnowledgeEntry } from './types.js';
import type { ValidationCaseResult, ValidationOutcome } from './runtime.js';

export const UNIFIED_DEFAULT_SUITE_ID = 'platform.unified-default-validation';
export const UNIFIED_DEFAULT_SUITE_VERSION = '1.0.0';

export interface UnifiedDefaultValidatorOptions {
  /** 卫生检查器：缺省用平台默认实现（与统一录入同一检查器）。 */
  hygieneChecker?: HygieneChecker;
}

const nonEmptyText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const nonEmptyTextList = (value: unknown): boolean =>
  Array.isArray(value) && value.length > 0 && value.every((item) => nonEmptyText(item));

function textOf(entry: KnowledgeEntry): string {
  const parts: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string') parts.push(value);
  };
  for (const key of ['conclusion', 'reason', 'method'] as const) push(entry.content?.[key]);
  for (const key of ['applicability', 'counterexample'] as const) {
    const list = entry.content?.[key];
    if (Array.isArray(list)) for (const item of list) push(item);
  }
  for (const topic of entry.topics ?? []) push(topic);
  for (const values of Object.values(entry.applicability ?? {})) {
    if (Array.isArray(values)) for (const item of values) push(item);
  }
  push(entry.knowledgeId);
  push(entry.originPluginId);
  push(entry.projectId);
  push(entry.source?.pointer);
  return parts.join('\n');
}

function hygieneAllows(checker: HygieneChecker, input: { knowledgeId: string; text: string; scope: 'plugin' | 'project' }): boolean {
  try {
    const verdict: unknown = checker(input);
    if (verdict instanceof Promise) {
      void verdict.catch(() => undefined);
      return false;
    }
    return Boolean(verdict && typeof verdict === 'object' && (verdict as { decision?: unknown }).decision === 'ALLOW');
  } catch {
    return false;
  }
}

export function evaluateUnifiedDefaultCases(entry: KnowledgeEntry, checker: HygieneChecker): ValidationCaseResult[] {
  const content = entry.content;
  const positive = nonEmptyText(content?.conclusion) && nonEmptyText(content?.reason) && nonEmptyText(content?.method)
    && nonEmptyTextList(content?.applicability) && nonEmptyTextList(content?.counterexample)
    && ['METHOD', 'BUSINESS_RULE', 'EDC_ADAPTATION'].includes(String(entry.knowledgeType))
    && Array.isArray(entry.topics) && entry.topics.length > 0 && entry.topics.every(nonEmptyText)
    && nonEmptyText(entry.originPluginId)
    && (entry.scope === 'project' ? nonEmptyText(entry.projectId) : entry.scope === 'shared' || entry.scope === undefined);
  let text = '';
  try { text = textOf(entry); } catch { text = ''; }
  const negative = text.length > 0 && !hasRealDataMarkers(text)
    && hygieneAllows(checker, { knowledgeId: entry.knowledgeId, text, scope: entry.scope === 'project' ? 'project' : 'plugin' });
  const boundary = Array.isArray(content?.counterexample) && content.counterexample.length > 0
    && content.counterexample.every((item) => nonEmptyText(item) && item.length <= 4096)
    && Array.isArray(content?.applicability) && content.applicability.length > 0
    && (Array.isArray(entry.conflictWith) ? true : entry.conflictWith === undefined);
  return [
    { id: 'default.five-elements-and-scope', group: 'positive', passed: positive },
    { id: 'default.hygiene', group: 'negative', passed: negative },
    { id: 'default.counterexample-and-applicability', group: 'boundary', passed: boundary },
  ];
}

export function createUnifiedDefaultValidator(
  options: UnifiedDefaultValidatorOptions = {},
): (entry: KnowledgeEntry) => ValidationOutcome | undefined {
  const checker = options.hygieneChecker ?? createSensitiveContentHygieneChecker();
  return (entry: KnowledgeEntry): ValidationOutcome | undefined => {
    if (!entry || entry.trigger === 'LEGACY_MIGRATION') return undefined;
    const cases = evaluateUnifiedDefaultCases(entry, checker);
    const passed = cases.every((item) => item.passed);
    return {
      suiteId: UNIFIED_DEFAULT_SUITE_ID,
      suiteVersion: UNIFIED_DEFAULT_SUITE_VERSION,
      cases,
      exitCode: passed ? 0 : 1,
      exitEvidence: `unified-default:${cases.filter((item) => item.passed).length}/${cases.length}`,
      actor: { actorId: 'service:unified-default-validator', kind: 'service' },
    };
  };
}
