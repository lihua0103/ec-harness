/** 复核可见面（QCP-02）：复核者只见输入、候选与基准件，不见生产者的推理过程；生产者
 *  不见基准件；发现回流生产者时只带缺陷描述与定位，不带基准件引用与内容。键名命中剔除
 *  片段即删（大小写不敏感、对象递归生效），拿不准的字段一律剔除并记入 removedKeys。
 *  全部函数为纯函数：入参不变动。 */

import type {
  ReviewFinding,
  ReviewFindingLocation,
  ReviewFindingSeverity,
  ReviewFindingStatus,
  ReviewKind,
} from './finding.js';

/** 键名包含这些片段（大小写不敏感）即视为生产者推理痕迹，在任何视图里剔除。 */
export const PRODUCER_TRACE_KEY_PATTERNS: readonly string[] = [
  'reasoning', 'trace', 'thought', 'rationale', 'scratchpad', 'monologue',
];

/** 键名包含该片段即视为基准件字段，只在生产者视图里剔除。 */
export const BASELINE_KEY_PATTERN = 'baseline';

export type VisibilityRecord = Record<string, unknown>;

export interface ReviewerView {
  readonly inputs: readonly VisibilityRecord[];
  readonly candidate: VisibilityRecord;
  readonly baseline: VisibilityRecord | undefined;
  readonly removedKeys: readonly string[];
}

export interface ProducerView {
  readonly inputs: readonly VisibilityRecord[];
  readonly candidate: VisibilityRecord;
  readonly removedKeys: readonly string[];
}

export interface BuildReviewerViewInput {
  readonly inputs: readonly VisibilityRecord[];
  readonly candidate: VisibilityRecord;
  readonly baseline?: VisibilityRecord;
}

export interface BuildProducerViewInput {
  readonly inputs: readonly VisibilityRecord[];
  readonly candidate: VisibilityRecord;
}

export interface ProducerReviewFinding {
  readonly id: string;
  readonly severity: ReviewFindingSeverity;
  readonly location: ReviewFindingLocation;
  readonly suggestion: string;
  readonly reviewKind: ReviewKind;
  readonly status: ReviewFindingStatus;
}

export interface RedactedFindings {
  readonly findings: readonly ProducerReviewFinding[];
  readonly removedKeys: readonly string[];
}

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const matchesPattern = (key: string, patterns: readonly string[]): boolean => {
  const lowered = key.toLowerCase();
  return patterns.some((pattern) => lowered.includes(pattern));
};

/** 数组元素逐项净化：对象走 stripKeys、嵌套数组继续递归，其余原样保留（路径约定沿用父路径）。 */
const stripArrayItems = (
  items: readonly unknown[],
  patterns: readonly string[],
  path: string,
  removed: string[],
): unknown[] =>
  items.map((item) => {
    if (isJsonObject(item)) return stripKeys(item, patterns, path, removed);
    if (Array.isArray(item)) return stripArrayItems(item, patterns, path, removed);
    return item;
  });

/** 递归剔除命中 patterns 的键，返回净化副本并把被删键路径记入 removed。 */
const stripKeys = (
  value: VisibilityRecord,
  patterns: readonly string[],
  prefix: string,
  removed: string[],
): VisibilityRecord => {
  const output: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (matchesPattern(key, patterns)) {
      removed.push(path);
      continue;
    }
    if (isJsonObject(raw)) output[key] = stripKeys(raw, patterns, path, removed);
    else if (Array.isArray(raw)) output[key] = stripArrayItems(raw, patterns, path, removed);
    else output[key] = raw;
  }
  return output;
};

const uniqueSorted = (values: readonly string[]): string[] => [...new Set(values)].sort();

/** 复核者视图：输入、候选与（可选）基准件；生产者推理痕迹键一律剔除。 */
export function buildReviewerView(input: BuildReviewerViewInput): ReviewerView {
  const removed: string[] = [];
  const inputs = input.inputs.map((record, index) =>
    stripKeys(record, PRODUCER_TRACE_KEY_PATTERNS, `inputs[${index}]`, removed));
  const candidate = stripKeys(input.candidate, PRODUCER_TRACE_KEY_PATTERNS, 'candidate', removed);
  const baseline = input.baseline === undefined
    ? undefined
    : stripKeys(input.baseline, PRODUCER_TRACE_KEY_PATTERNS, 'baseline', removed);
  return { inputs, candidate, baseline, removedKeys: uniqueSorted(removed) };
}

/** 生产者视图：只有输入与候选；生产者推理痕迹键与基准件键一律剔除，无基准件字段。 */
export function buildProducerView(input: BuildProducerViewInput): ProducerView {
  const removed: string[] = [];
  const patterns: readonly string[] = [...PRODUCER_TRACE_KEY_PATTERNS, BASELINE_KEY_PATTERN];
  const inputs = input.inputs.map((record, index) =>
    stripKeys(record, patterns, `inputs[${index}]`, removed));
  const candidate = stripKeys(input.candidate, patterns, 'candidate', removed);
  return { inputs, candidate, removedKeys: uniqueSorted(removed) };
}

/** 发现回流生产者：只保留缺陷描述（级别、建议、类别、状态）与定位，剔除证据引用
 *  （含基准件内容与摘要）与前提引用；被剔除字段按发现号记入 removedKeys。 */
export function redactFindingsForProducer(findings: readonly ReviewFinding[]): RedactedFindings {
  const redacted: ProducerReviewFinding[] = findings.map((finding) => ({
    id: finding.id,
    severity: finding.severity,
    location: finding.location,
    suggestion: finding.suggestion,
    reviewKind: finding.reviewKind,
    status: finding.status,
  }));
  const removed: string[] = [];
  for (const finding of findings) {
    removed.push(`${finding.id}.evidence`, `${finding.id}.premiseRefs`);
  }
  return { findings: redacted, removedKeys: uniqueSorted(removed) };
}
