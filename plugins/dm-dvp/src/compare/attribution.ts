/** dm_dvp_attribute_round 工具：按三分账逐条归因对照差异，并拆出只含可迁移经验（T2）的子差异集。
 *  归因结果写 round-<id>-attribution.json；有 T2 时再写 round-<id>-diff.t2.json 与
 *  round-<id>-rules.t2.ndjson，并由调用方注入的 validateDiffEvidence 自检子差异集不变量。 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DvpError } from '../parse.js';
import { resolveWithinDirectory } from '../write.js';
import { isWithin } from './tool.js';
import { sha256 } from './workbook.js';
import { STANDARD_PAGES, type DifferenceItem, type StandardPage } from './types.js';
import type { AttributionSide } from './manifest.js';

export const ATTRIBUTE_ROUND_TOOL_NAME = 'dm_dvp_attribute_round';

export const ATTRIBUTION_CLASSES = ['t1', 't2', 't3', 'templateDrift', 'pluginDefect', 'unclassified'] as const;
export type AttributionClass = (typeof ATTRIBUTION_CLASSES)[number];

export interface AttributionTotals {
  t1: number;
  t2: number;
  t3: number;
  templateDrift: number;
  pluginDefect: number;
  unclassified: number;
}

export interface AttributionRecordItem {
  id: string;
  pairId: string;
  page: string;
  row: number;
  keyHash: string;
  dimension: string;
  side: AttributionSide;
  class: AttributionClass;
  reason: string;
  text: string | null;
}

export interface AttributionRoundFiles {
  attributionPath: string;
  t2ManifestPath?: string;
  t2RulesPath?: string;
}

export interface AttributionGroupSelector {
  page?: string;
  dimension?: string;
  side?: AttributionSide;
  textIncludes?: string[];
  textExcludes?: string[];
}

export interface AttributionGroupSample {
  pairId: string;
  text: string;
}

export interface AttributionGroupSummary {
  index: number;
  class: AttributionClass;
  reason: string;
  selector: AttributionGroupSelector;
  matched: number;
  samples: AttributionGroupSample[];
}

export interface AttributionRoundEnvelope {
  ok: boolean;
  code: string;
  totals: AttributionTotals;
  unclassified: number;
  groups: AttributionGroupSummary[];
  t2DifferingTotal: number;
  files: AttributionRoundFiles;
  notice: string;
}

export interface AttributeRoundToolArgs {
  roundId?: unknown;
  runId?: unknown;
  directory?: unknown;
  attribution?: unknown;
  groups?: unknown;
}

export type ChildManifestVerifier = (
  base: string,
  manifestPath: string,
  expectedBaselineSha256: string,
) => Promise<void> | void;

interface TemplateItem {
  id: string;
  page: string;
  row: number;
  keyHash: string;
  dimension: string;
  side?: AttributionSide;
  pairId?: string;
  text?: string | null;
}

interface ResolvedTemplateItem extends TemplateItem {
  side: AttributionSide;
  pairId: string;
  text: string | null;
}

interface ParentManifestPage {
  page: string;
  baselineRows: number;
  generatedRows: number;
  matched: number;
  differing: number;
}

interface ParentRulesLine {
  page: string;
  matched: number;
  coverage: unknown;
  baselineMissing: DifferenceItem[];
  extra: DifferenceItem[];
  dimensions: Record<string, number>;
}

const DIFF_PAGE_NAMES = new Set<string>(STANDARD_PAGES);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value.trim()) {
    throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', `${field} 必填且必须是非空字符串`);
  }
  return value;
};

const requireId = (value: unknown, field: string): string => {
  const text = requireText(value, field).trim();
  if (/[\\/]/.test(text) || text === '.' || text === '..') {
    throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', `${field} 不能包含路径分隔符`);
  }
  return text;
};

function readJson(path: string, code: string, label: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    throw new DvpError(code, `${label}不存在或不可读：${path}`);
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new DvpError(code, `${label}不是合法 JSON：${path}`);
  }
}

function parseTemplate(raw: unknown): TemplateItem[] {
  if (!isRecord(raw) || !Array.isArray(raw.items)) {
    throw new DvpError('DIFF_ATTRIBUTION_TEMPLATE_INVALID', '归因模板必须是含 items 数组的对象');
  }
  const items: TemplateItem[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.items.entries()) {
    if (!isRecord(entry)) throw new DvpError('DIFF_ATTRIBUTION_TEMPLATE_INVALID', `items[${index}] 必须是对象`);
    const id = entry.id;
    const page = entry.page;
    const row = entry.row;
    const keyHash = entry.keyHash;
    const dimension = entry.dimension;
    if (typeof id !== 'string' || !id || typeof page !== 'string' || !page
      || typeof row !== 'number' || !Number.isInteger(row) || row < 0
      || typeof keyHash !== 'string' || typeof dimension !== 'string') {
      throw new DvpError('DIFF_ATTRIBUTION_TEMPLATE_INVALID', `items[${index}] 缺少合法 id/page/row/keyHash/dimension`);
    }
    if (seen.has(id)) throw new DvpError('DIFF_ATTRIBUTION_TEMPLATE_INVALID', `模板条目 id 重复：${id}`);
    seen.add(id);
    const side = entry.side === 'baseline' || entry.side === 'generated' ? entry.side : undefined;
    const pairId = typeof entry.pairId === 'string' && entry.pairId.trim() ? entry.pairId : undefined;
    const text = typeof entry.text === 'string' ? entry.text : null;
    items.push({ id, page, row, keyHash, dimension, ...(side ? { side } : {}), ...(pairId ? { pairId } : {}), text });
  }
  return items;
}

function parseParentPages(raw: unknown): Map<string, ParentManifestPage> {
  if (!isRecord(raw) || !Array.isArray(raw.pages)) {
    throw new DvpError('DIFF_MANIFEST_INVALID', '差异集 manifest 必须含 pages 数组');
  }
  const pages = new Map<string, ParentManifestPage>();
  for (const [index, entry] of raw.pages.entries()) {
    if (!isRecord(entry) || typeof entry.page !== 'string' || !DIFF_PAGE_NAMES.has(entry.page)) {
      throw new DvpError('DIFF_MANIFEST_INVALID', `manifest pages[${index}] 页名非法`);
    }
    const nums = ['baselineRows', 'generatedRows', 'matched', 'differing'] as const;
    for (const field of nums) {
      if (typeof entry[field] !== 'number' || !Number.isInteger(entry[field]) || (entry[field] as number) < 0) {
        throw new DvpError('DIFF_MANIFEST_INVALID', `manifest pages[${index}].${field} 必须是非负整数`);
      }
    }
    pages.set(entry.page, {
      page: entry.page,
      baselineRows: entry.baselineRows as number,
      generatedRows: entry.generatedRows as number,
      matched: entry.matched as number,
      differing: entry.differing as number,
    });
  }
  return pages;
}

function parseRuleItems(value: unknown, label: string): DifferenceItem[] {
  if (!Array.isArray(value)) throw new DvpError('DIFF_MANIFEST_INVALID', `${label} 必须是数组`);
  return value.map((entry, index) => {
    if (!isRecord(entry) || typeof entry.row !== 'number' || !Number.isInteger(entry.row) || entry.row < 0
      || typeof entry.keyHash !== 'string' || typeof entry.dimension !== 'string') {
      throw new DvpError('DIFF_MANIFEST_INVALID', `${label}[${index}] 形状不符`);
    }
    return { row: entry.row, keyHash: entry.keyHash, dimension: entry.dimension };
  });
}

function parseParentRules(path: string): Map<string, ParentRulesLine> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new DvpError('DIFF_MANIFEST_INVALID', `逐条差异规则文件不存在：${path}`);
  }
  const lines = new Map<string, ParentRulesLine>();
  for (const [index, rawLine] of text.trim().split(/\r?\n/).entries()) {
    if (!rawLine.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine) as unknown;
    } catch {
      throw new DvpError('DIFF_MANIFEST_INVALID', `规则文件第 ${index + 1} 行不是合法 JSON`);
    }
    if (!isRecord(parsed) || typeof parsed.page !== 'string' || !DIFF_PAGE_NAMES.has(parsed.page)) {
      throw new DvpError('DIFF_MANIFEST_INVALID', `规则文件第 ${index + 1} 行页名非法`);
    }
    if (lines.has(parsed.page)) throw new DvpError('DIFF_MANIFEST_INVALID', `规则文件页重复：${parsed.page}`);
    const matched = typeof parsed.matched === 'number' && Number.isInteger(parsed.matched) && parsed.matched >= 0
      ? parsed.matched : -1;
    if (matched < 0) throw new DvpError('DIFF_MANIFEST_INVALID', `规则文件 ${parsed.page}.matched 非法`);
    const dimensions: Record<string, number> = {};
    if (isRecord(parsed.dimensions)) {
      for (const [key, value] of Object.entries(parsed.dimensions)) {
        if (typeof value === 'number' && Number.isInteger(value) && value >= 0) dimensions[key] = value;
      }
    }
    lines.set(parsed.page, {
      page: parsed.page,
      matched,
      coverage: parsed.coverage,
      baselineMissing: parseRuleItems(parsed.baselineMissing, `${parsed.page}.baselineMissing`),
      extra: parseRuleItems(parsed.extra, `${parsed.page}.extra`),
      dimensions,
    });
  }
  return lines;
}

function resolveTemplateItems(
  items: TemplateItem[],
  rules: Map<string, ParentRulesLine>,
): ResolvedTemplateItem[] {
  const sameTuple = (item: TemplateItem, candidate: DifferenceItem): boolean =>
    candidate.row === item.row && candidate.keyHash === item.keyHash && candidate.dimension === item.dimension;
  return items.map((item) => {
    let side = item.side;
    if (!side) {
      const line = rules.get(item.page);
      const inBaseline = line?.baselineMissing.some((candidate) => sameTuple(item, candidate)) ?? false;
      const inExtra = line?.extra.some((candidate) => sameTuple(item, candidate)) ?? false;
      if (inBaseline) side = 'baseline';
      else if (inExtra) side = 'generated';
    }
    if (!side) throw new DvpError('DIFF_ATTRIBUTION_TEMPLATE_INVALID', `模板条目 side 无法确定：${item.id}`);
    return {
      ...item,
      side,
      pairId: item.pairId ?? `${item.page}:${item.keyHash}:${item.row}`,
      text: item.text ?? null,
    };
  });
}

interface Assignment {
  class: AttributionClass;
  reason: string;
}

interface ParsedGroup {
  index: number;
  selector: AttributionGroupSelector;
  class: AttributionClass;
  reason: string;
}

const GROUP_SAMPLE_LIMIT = 5;
const GROUP_SAMPLE_TEXT_LIMIT = 80;

function validateClass(value: unknown, field: string): AttributionClass {
  if (typeof value !== 'string' || !(ATTRIBUTION_CLASSES as readonly string[]).includes(value)) {
    throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', `${field} 不在枚举`);
  }
  return value as AttributionClass;
}

function parseLegacyAssignments(
  raw: unknown,
  templateItems: ResolvedTemplateItem[],
): Map<string, Assignment> {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', 'attribution 必须是非空数组');
  }
  const knownIds = new Set(templateItems.map((item) => item.id));
  const assignments = new Map<string, Assignment>();
  for (const [index, group] of raw.entries()) {
    if (!isRecord(group) || !Array.isArray(group.ids)
      || group.ids.some((id) => typeof id !== 'string' || !id)) {
      throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', `attribution[${index}].ids 必须是非空字符串数组`);
    }
    const cls = validateClass(group.class, `attribution[${index}].class`);
    const reason = group.reason === undefined ? '' : group.reason;
    if (typeof reason !== 'string') {
      throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', `attribution[${index}].reason 必须是字符串`);
    }
    for (const id of group.ids as string[]) {
      if (!knownIds.has(id)) throw new DvpError('DIFF_ATTRIBUTION_ITEM_UNKNOWN', `未知归因条目 id：${id}`);
      if (assignments.has(id)) throw new DvpError('DIFF_ATTRIBUTION_ITEM_DUP', `归因条目重复：${id}`);
      assignments.set(id, { class: cls, reason });
    }
  }
  for (const item of templateItems) {
    const assignment = assignments.get(item.id);
    if (assignment && assignment.class !== 'unclassified' && assignment.reason.trim().length < 10) {
      throw new DvpError(
        'DIFF_ATTRIBUTION_REASON_REQUIRED',
        `条目 ${item.id} 归为 ${assignment.class} 时 reason 去空白后不少于 10 个字符`,
      );
    }
  }
  return assignments;
}

function parseSelector(raw: unknown, index: number): AttributionGroupSelector {
  if (!isRecord(raw)) {
    throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', `groups[${index}].selector 必须是对象`);
  }
  const selector: AttributionGroupSelector = {};
  if (raw.page !== undefined) {
    if (typeof raw.page !== 'string' || !raw.page.trim()) {
      throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', `groups[${index}].selector.page 必须是非空字符串`);
    }
    selector.page = raw.page;
  }
  if (raw.dimension !== undefined) {
    if (typeof raw.dimension !== 'string' || !raw.dimension.trim()) {
      throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', `groups[${index}].selector.dimension 必须是非空字符串`);
    }
    selector.dimension = raw.dimension;
  }
  if (raw.side !== undefined) {
    if (raw.side !== 'baseline' && raw.side !== 'generated') {
      throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', `groups[${index}].selector.side 必须是 baseline 或 generated`);
    }
    selector.side = raw.side;
  }
  for (const field of ['textIncludes', 'textExcludes'] as const) {
    const value = raw[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !entry)) {
      throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', `groups[${index}].selector.${field} 必须是非空字符串数组`);
    }
    selector[field] = value as string[];
  }
  return selector;
}

function parseGroups(raw: unknown): ParsedGroup[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', 'groups 必须是数组');
  return raw.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', `groups[${index}] 必须是对象`);
    }
    const selector = parseSelector(entry.selector, index);
    const cls = validateClass(entry.class, `groups[${index}].class`);
    const reason = entry.reason === undefined ? '' : entry.reason;
    if (typeof reason !== 'string') {
      throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', `groups[${index}].reason 必须是字符串`);
    }
    return { index, selector, class: cls, reason };
  });
}

function selectorMatches(selector: AttributionGroupSelector, item: ResolvedTemplateItem): boolean {
  if (selector.page !== undefined && item.page !== selector.page) return false;
  if (selector.dimension !== undefined && item.dimension !== selector.dimension) return false;
  if (selector.side !== undefined && item.side !== selector.side) return false;
  const text = item.text ?? '';
  if (selector.textIncludes && !selector.textIncludes.every((needle) => text.includes(needle))) return false;
  if (selector.textExcludes && selector.textExcludes.some((needle) => text.includes(needle))) return false;
  return true;
}

function applyGroups(
  groups: ParsedGroup[],
  templateItems: ResolvedTemplateItem[],
  assignments: Map<string, Assignment>,
): AttributionGroupSummary[] {
  const matchedByGroup = groups.map(() => [] as ResolvedTemplateItem[]);
  for (const item of templateItems) {
    if (assignments.has(item.id)) continue;
    const hitIndex = groups.findIndex((group) => selectorMatches(group.selector, item));
    if (hitIndex < 0) {
      assignments.set(item.id, { class: 'unclassified', reason: '未归因' });
      continue;
    }
    const group = groups[hitIndex] as ParsedGroup;
    (matchedByGroup[hitIndex] as ResolvedTemplateItem[]).push(item);
    assignments.set(item.id, { class: group.class, reason: group.reason });
  }
  return groups.map((group, position) => {
    const matched = matchedByGroup[position] as ResolvedTemplateItem[];
    if (matched.length === 0) {
      throw new DvpError(
        'ATTRIBUTION_GROUP_EMPTY',
        `groups[${group.index}] 未命中任何差异条目，请调整选择器或删除该组`,
      );
    }
    if (group.class === 't2' && group.reason.trim().length < 20) {
      throw new DvpError(
        'ATTRIBUTION_REASON_SHORT',
        `groups[${group.index}] 归为 t2 时 reason 去空白后不少于 20 个字符（说明跨项目通用模式及适用条件）`,
      );
    }
    return {
      index: group.index,
      class: group.class,
      reason: group.reason,
      selector: group.selector,
      matched: matched.length,
      samples: matched.slice(0, GROUP_SAMPLE_LIMIT).map((item) => ({
        pairId: item.pairId,
        text: (item.text ?? '').slice(0, GROUP_SAMPLE_TEXT_LIMIT),
      })),
    };
  });
}

function validatePairClasses(
  templateItems: ResolvedTemplateItem[],
  assignments: Map<string, Assignment>,
): void {
  const pairClasses = new Map<string, Set<AttributionClass>>();
  for (const item of templateItems) {
    const assignment = assignments.get(item.id) as Assignment;
    const classes = pairClasses.get(item.pairId) ?? new Set<AttributionClass>();
    classes.add(assignment.class);
    pairClasses.set(item.pairId, classes);
  }
  for (const [pairId, classes] of pairClasses) {
    if (classes.size > 1) {
      throw new DvpError(
        'DIFF_ATTRIBUTION_PAIR_SPLIT',
        `同一 pairId 的两侧条目必须同属一个 class：${pairId}（${[...classes].join(' / ')}）`,
      );
    }
  }
}

function parseAssignments(
  rawAttribution: unknown,
  rawGroups: unknown,
  templateItems: ResolvedTemplateItem[],
): { assignments: Map<string, Assignment>; groups: AttributionGroupSummary[] } {
  const groupsRaw = Array.isArray(rawGroups) && rawGroups.length === 0 ? undefined : rawGroups;
  if (rawAttribution === undefined && groupsRaw === undefined) {
    throw new DvpError('DIFF_ATTRIBUTION_INPUT_INVALID', 'attribution 与 groups 至少提供一个');
  }
  const assignments = rawAttribution === undefined ? new Map<string, Assignment>() : parseLegacyAssignments(rawAttribution, templateItems);
  if (groupsRaw === undefined) {
    const missing = templateItems.filter((item) => !assignments.has(item.id)).map((item) => item.id);
    if (missing.length > 0) {
      throw new DvpError(
        'DIFF_ATTRIBUTION_ITEM_MISSING',
        `归因未覆盖全部模板条目（缺 ${missing.length} 条）：${missing.slice(0, 5).join(', ')}`,
      );
    }
    validatePairClasses(templateItems, assignments);
    return { assignments, groups: [] };
  }
  const groups = applyGroups(parseGroups(groupsRaw), templateItems, assignments);
  validatePairClasses(templateItems, assignments);
  return { assignments, groups };
}

const tupleKey = (item: Pick<DifferenceItem, 'row' | 'keyHash' | 'dimension'>): string =>
  `${item.row}|${item.keyHash}|${item.dimension}`;

function recomputedCoverage(baselineCount: number, extraCount: number): {
  baseline: number;
  generated: number;
  covered: number;
  missing: number;
  extra: number;
} {
  return {
    baseline: baselineCount,
    generated: extraCount,
    covered: 0,
    missing: baselineCount,
    extra: extraCount,
  };
}

function recomputedDimensions(
  previous: Record<string, number>,
  items: DifferenceItem[],
): Record<string, number> {
  const dimensions: Record<string, number> = {};
  for (const key of Object.keys(previous)) dimensions[key] = 0;
  for (const item of items) dimensions[item.dimension] = (dimensions[item.dimension] ?? 0) + 1;
  return dimensions;
}

interface T2Artifacts {
  manifestPath: string;
  rulesPath: string;
  differingTotal: number;
}

async function writeT2Artifacts(input: {
  base: string;
  roundId: string;
  runId: string;
  parentManifest: Record<string, unknown>;
  parentPages: Map<string, ParentManifestPage>;
  parentRules: Map<string, ParentRulesLine>;
  items: AttributionRecordItem[];
  verifyChildManifest: ChildManifestVerifier;
}): Promise<T2Artifacts> {
  const t2Items = input.items.filter((item) => item.class === 't2');
  const setsByPage = new Map<string, { baseline: Set<string>; generated: Set<string> }>();
  for (const item of t2Items) {
    const sets = setsByPage.get(item.page) ?? { baseline: new Set<string>(), generated: new Set<string>() };
    sets[item.side].add(tupleKey(item));
    setsByPage.set(item.page, sets);
  }
  const childPages: Array<Record<string, unknown>> = [];
  const childLines: Array<Record<string, unknown>> = [];
  let differingTotal = 0;
  for (const page of STANDARD_PAGES as readonly StandardPage[]) {
    const pageLabel = page as string;
    const parentPage = input.parentPages.get(pageLabel)
      ?? { page: pageLabel, baselineRows: 0, generatedRows: 0, matched: 0, differing: 0 };
    const sets = setsByPage.get(pageLabel) ?? { baseline: new Set<string>(), generated: new Set<string>() };
    const parentLine = input.parentRules.get(pageLabel)
      ?? { page: pageLabel, matched: parentPage.matched, coverage: undefined, baselineMissing: [], extra: [], dimensions: {} };
    const baselineMissing = parentLine.baselineMissing.filter((item) => sets.baseline.has(tupleKey(item)));
    const extra = parentLine.extra.filter((item) => sets.generated.has(tupleKey(item)));
    const differing = baselineMissing.length + extra.length;
    differingTotal += differing;
    const dimensions = recomputedDimensions(parentLine.dimensions, [...baselineMissing, ...extra]);
    const coverage = recomputedCoverage(baselineMissing.length, extra.length);
    childLines.push({
      page: pageLabel,
      matched: parentPage.matched,
      coverage,
      baselineMissing,
      extra,
      dimensions,
    });
    childPages.push({
      page: pageLabel,
      baselineRows: parentPage.baselineRows,
      generatedRows: parentPage.generatedRows,
      matched: parentPage.matched,
      baselineMissing,
      extra,
      differing,
      coverage,
      structuralCoverageRate: coverage.baseline > 0 ? 0 : null,
      observedDifferences: dimensions,
    });
  }
  if (differingTotal !== t2Items.length) {
    throw new DvpError(
      'DIFF_ATTRIBUTION_T2_MISMATCH',
      `T2 归因条目 ${t2Items.length} 条与规则明细可对应 ${differingTotal} 条不一致`,
    );
  }
  const rulesText = `${childLines.map((line) => JSON.stringify(line)).join('\n')}\n`;
  const rulesPath = join(input.base, `round-${input.roundId}-rules.t2.ndjson`);
  writeFileSync(rulesPath, rulesText);
  const rulesRef = rulesPath.replaceAll('\\', '/');
  const manifest = {
    schemaVersion: 1,
    kind: 'dvp-round-diff',
    roundId: input.roundId,
    runId: input.runId,
    baseline: input.parentManifest.baseline,
    generated: input.parentManifest.generated,
    pages: childPages,
    attribution: {
      t1: 0, t2: differingTotal, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0,
    },
    rulesRef,
    rulesSha256: sha256(rulesText),
  };
  const manifestPath = join(input.base, `round-${input.roundId}-diff.t2.json`);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  const baselineRecord = isRecord(input.parentManifest.baseline) ? input.parentManifest.baseline : {};
  const baselineSha = typeof baselineRecord.sha256 === 'string' ? baselineRecord.sha256 : '';
  await input.verifyChildManifest(input.base, manifestPath, baselineSha);
  return { manifestPath, rulesPath, differingTotal };
}

export async function executeAttributeRoundTool(
  args: AttributeRoundToolArgs,
  verifyChildManifest: ChildManifestVerifier,
): Promise<AttributionRoundEnvelope> {
  const roundId = requireId(args.roundId, 'roundId');
  const runId = requireId(args.runId, 'runId');
  const directoryRaw = requireText(args.directory, 'directory');
  let base: string;
  try {
    base = resolveWithinDirectory(directoryRaw, '.', 'DIRECTORY_NOT_FOUND');
  } catch {
    throw new DvpError('DIRECTORY_NOT_FOUND', `工作目录不存在：${directoryRaw}`);
  }
  if (!isWithin(process.cwd(), base)) {
    throw new DvpError('DIRECTORY_OUTSIDE_WORKSPACE', `工作目录解析为绝对路径后必须位于进程工作目录或其子目录内：${directoryRaw}`);
  }
  const template = parseTemplate(readJson(
    join(base, `round-${roundId}-attribution.template.json`),
    'DIFF_ATTRIBUTION_TEMPLATE_NOT_FOUND',
    '归因模板',
  ));
  const parentManifestRaw = readJson(
    join(base, `round-${roundId}-diff.json`),
    'DIFF_MANIFEST_NOT_FOUND',
    '差异集 manifest',
  );
  if (!isRecord(parentManifestRaw)) throw new DvpError('DIFF_MANIFEST_INVALID', 'manifest 必须是对象');
  const parentPages = parseParentPages(parentManifestRaw);
  const parentRules = parseParentRules(join(base, `round-${roundId}-rules.ndjson`));
  const templateItems = resolveTemplateItems(template, parentRules);
  const { assignments, groups } = parseAssignments(args.attribution, args.groups, templateItems);

  const items: AttributionRecordItem[] = templateItems.map((item) => {
    const assignment = assignments.get(item.id) as Assignment;
    return {
      id: item.id,
      pairId: item.pairId,
      page: item.page,
      row: item.row,
      keyHash: item.keyHash,
      dimension: item.dimension,
      side: item.side,
      class: assignment.class,
      reason: assignment.reason,
      text: item.text,
    };
  });
  const totals: AttributionTotals = {
    t1: 0, t2: 0, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0,
  };
  for (const item of items) totals[item.class] += 1;
  const attributionPath = join(base, `round-${roundId}-attribution.json`);
  writeFileSync(attributionPath, JSON.stringify({ roundId, runId, items, totals }, null, 2));
  if (totals.t2 === 0) {
    return {
      ok: true,
      code: 'OK',
      totals,
      unclassified: totals.unclassified,
      groups,
      t2DifferingTotal: 0,
      files: { attributionPath },
      notice: '归因完成：attribution.json 已写出；t2 为 0，未生成 T2 子差异集（只留档，不进入沉淀候选）。',
    };
  }
  const t2 = await writeT2Artifacts({
    base,
    roundId,
    runId,
    parentManifest: parentManifestRaw,
    parentPages,
    parentRules,
    items,
    verifyChildManifest,
  });
  return {
    ok: true,
    code: 'OK',
    totals,
    unclassified: totals.unclassified,
    groups,
    t2DifferingTotal: t2.differingTotal,
    files: {
      attributionPath,
      t2ManifestPath: t2.manifestPath,
      t2RulesPath: t2.rulesPath,
    },
    notice: '归因完成：attribution.json 与 T2 子差异集已写出，子差异集通过差异集不变量自检。',
  };
}
