/** 逐条归因输入校验：覆盖全部模板条目、不重复、不出现未知 id，非 unclassified 理由不少于 10 字符。 */
import { EdcBuildError } from '../../errors.js';
import { ATTRIBUTION_CLASSES, type Assignment, type AttributionClass, type TemplateItem } from './types.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

interface ParsedEntry {
  id: string;
  class: AttributionClass;
  reason: string;
}

function parseEntry(entry: unknown, index: number): ParsedEntry {
  if (!isRecord(entry)) {
    throw new EdcBuildError('DIFF_ATTRIBUTION_INPUT_INVALID', `attribution[${index}] 必须是对象`);
  }
  const { id, class: cls, reason } = entry;
  if (typeof id !== 'string' || !id.trim()) {
    throw new EdcBuildError('DIFF_ATTRIBUTION_INPUT_INVALID', `attribution[${index}].id 必须是非空字符串`);
  }
  if (typeof cls !== 'string' || !(ATTRIBUTION_CLASSES as readonly string[]).includes(cls)) {
    throw new EdcBuildError('DIFF_ATTRIBUTION_INPUT_INVALID', `attribution[${index}].class 不在枚举`);
  }
  if (typeof reason !== 'string') {
    throw new EdcBuildError('DIFF_ATTRIBUTION_INPUT_INVALID', `attribution[${index}].reason 必须是字符串`);
  }
  return { id, class: cls as AttributionClass, reason };
}

/** 校验逐条归因并返回按条目 id 索引的归因表；任一条不合法按稳定 code 拒绝。 */
export function parseAssignments(raw: unknown, templateItems: readonly TemplateItem[]): Map<string, Assignment> {
  if (!Array.isArray(raw)) {
    throw new EdcBuildError('DIFF_ATTRIBUTION_INPUT_INVALID', 'attribution 必须是数组');
  }
  const knownIds = new Set(templateItems.map((item) => item.id));
  const assignments = new Map<string, Assignment>();
  for (const [index, rawEntry] of raw.entries()) {
    const entry = parseEntry(rawEntry, index);
    if (!knownIds.has(entry.id)) {
      throw new EdcBuildError('DIFF_ATTRIBUTION_ITEM_UNKNOWN', `未知归因条目 id：${entry.id}`);
    }
    if (assignments.has(entry.id)) {
      throw new EdcBuildError('DIFF_ATTRIBUTION_ITEM_DUP', `归因条目重复：${entry.id}`);
    }
    assignments.set(entry.id, { class: entry.class, reason: entry.reason });
  }
  const missing = templateItems.filter((item) => !assignments.has(item.id)).map((item) => item.id);
  if (missing.length > 0) {
    throw new EdcBuildError(
      'DIFF_ATTRIBUTION_ITEM_MISSING',
      `归因未覆盖全部模板条目（缺 ${missing.length} 条）：${missing.slice(0, 5).join(', ')}`,
    );
  }
  for (const item of templateItems) {
    const assignment = assignments.get(item.id) as Assignment;
    if (assignment.class !== 'unclassified' && assignment.reason.trim().length < 10) {
      throw new EdcBuildError(
        'DIFF_ATTRIBUTION_REASON_REQUIRED',
        `条目 ${item.id} 归为 ${assignment.class} 时 reason 去空白后不少于 10 个字符`,
      );
    }
  }
  return assignments;
}
