/** 归因工具的输入读取：归因模板、父差异集 manifest 与父逐条差异 NDJSON 的解析与形状校验。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EdcBuildError } from '../../errors.js';
import type { DiffSection } from '../als-diff/types.js';
import type { DiffArmLike, ParentDiff, ParentItemLine, ParentSectionCounts, TemplateItem } from './types.js';

export const SECTION_NAMES = ['folders', 'forms', 'fields', 'dictionaries', 'matrices'] as const;
const ARM_KEYS = new Set(['sha256', 'format']);
const SECTION_KEYS = ['baselineCount', 'generatedCount', 'matched', 'differing'] as const;
const SHA256 = /^[a-f0-9]{64}$/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

function manifestInvalid(detail: string): never {
  throw new EdcBuildError('DIFF_MANIFEST_INVALID', detail);
}

function templateInvalid(detail: string): never {
  throw new EdcBuildError('DIFF_ATTRIBUTION_TEMPLATE_INVALID', detail);
}

function readText(path: string, missingCode: string, label: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new EdcBuildError(missingCode, `${label}不存在或不可读：${path}`);
  }
}

function parseJsonFile(path: string, missingCode: string, invalidCode: string, label: string): unknown {
  const raw = readText(path, missingCode, label);
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new EdcBuildError(invalidCode, `${label}不是合法 JSON：${path}`);
  }
}

function isSection(value: unknown): value is DiffSection {
  return typeof value === 'string' && (SECTION_NAMES as readonly string[]).includes(value);
}

export function parseTemplate(raw: unknown, roundId: string, runId: string): TemplateItem[] {
  if (!isRecord(raw)) templateInvalid('归因模板必须是对象');
  if (raw.roundId !== roundId || raw.runId !== runId) {
    templateInvalid('归因模板的 roundId/runId 与参数不一致');
  }
  if (!Array.isArray(raw.items)) templateInvalid('归因模板必须含 items 数组');
  const items: TemplateItem[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.items.entries()) {
    if (!isRecord(entry)) templateInvalid(`items[${index}] 必须是对象`);
    const { id, section, key, dimension } = entry;
    if (typeof id !== 'string' || !id || typeof key !== 'string' || typeof dimension !== 'string' || !isSection(section)) {
      templateInvalid(`items[${index}] 缺少合法 id/section/key/dimension`);
    }
    if (seen.has(id as string)) templateInvalid(`模板条目 id 重复：${String(id)}`);
    seen.add(id as string);
    items.push({ id: id as string, section, key, dimension });
  }
  return items;
}

function validateArm(value: unknown, label: string): DiffArmLike {
  if (!isRecord(value)) manifestInvalid(`${label} 必须是对象`);
  for (const key of Object.keys(value)) {
    if (!ARM_KEYS.has(key)) manifestInvalid(`${label} 未识别键：${key}`);
  }
  if (typeof value.sha256 !== 'string' || !SHA256.test(value.sha256)) {
    manifestInvalid(`${label}.sha256 必须是 64 位十六进制`);
  }
  if (typeof value.format !== 'string' || !value.format.trim()) manifestInvalid(`${label}.format 必须是非空字符串`);
  return { sha256: value.sha256 as string, format: value.format as string };
}

function parseSection(value: unknown, name: string): ParentSectionCounts[keyof ParentSectionCounts] {
  if (!isRecord(value)) manifestInvalid(`sections.${name} 必须是对象`);
  const allowed = new Set<string>(SECTION_KEYS);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) manifestInvalid(`sections.${name} 未识别键：${key}`);
  }
  for (const field of SECTION_KEYS) {
    if (!isNonNegativeInt(value[field])) manifestInvalid(`sections.${name}.${field} 必须是非负整数`);
  }
  return {
    baselineCount: value.baselineCount as number,
    generatedCount: value.generatedCount as number,
    matched: value.matched as number,
    differing: value.differing as number,
  };
}

function validateSections(value: unknown): { sections: ParentSectionCounts; differingTotal: number } {
  if (!isRecord(value)) manifestInvalid('sections 必须是对象');
  const keys = Object.keys(value);
  if (keys.length !== SECTION_NAMES.length || SECTION_NAMES.some((name) => !(name in value))) {
    manifestInvalid('sections 必须恰含 folders、forms、fields、dictionaries、matrices');
  }
  const folders = parseSection(value.folders, 'folders');
  const forms = parseSection(value.forms, 'forms');
  const fields = parseSection(value.fields, 'fields');
  const dictionaries = parseSection(value.dictionaries, 'dictionaries');
  const matrices = parseSection(value.matrices, 'matrices');
  const differingTotal = folders.differing + forms.differing + fields.differing
    + dictionaries.differing + matrices.differing;
  return { sections: { folders, forms, fields, dictionaries, matrices }, differingTotal };
}

export function parseParentManifest(raw: unknown, roundId: string, runId: string): ParentDiff {
  if (!isRecord(raw)) manifestInvalid('manifest 必须是对象');
  if (raw.schemaVersion !== 1) manifestInvalid('schemaVersion 必须 1');
  if (raw.kind !== 'edc-build-round-diff') manifestInvalid('kind 必须 edc-build-round-diff');
  if (raw.roundId !== roundId || raw.runId !== runId) manifestInvalid('manifest 的 roundId/runId 与参数不一致');
  const baseline = validateArm(raw.baseline, 'baseline');
  const generated = validateArm(raw.generated, 'generated');
  const { sections, differingTotal: sectionDiffering } = validateSections(raw.sections);
  if (!isNonNegativeInt(raw.differingTotal)) manifestInvalid('differingTotal 必须是非负整数');
  if (raw.differingTotal !== sectionDiffering) {
    manifestInvalid(`differingTotal ${raw.differingTotal} ≠ sections.differing 合计 ${sectionDiffering}`);
  }
  return { roundId, runId, baseline, generated, sections, differingTotal: raw.differingTotal };
}

export function parseParentLines(text: string, template: readonly TemplateItem[], differingTotal: number): ParentItemLine[] {
  const trimmed = text.trim();
  const rawLines = trimmed === '' ? [] : trimmed.split(/\r?\n/);
  if (rawLines.length !== differingTotal) {
    manifestInvalid(`逐条差异行数 ${rawLines.length} ≠ differingTotal ${differingTotal}`);
  }
  const byId = new Map(template.map((item) => [item.id, item]));
  const lines: ParentItemLine[] = [];
  const seen = new Set<string>();
  for (const line of rawLines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      manifestInvalid('逐条差异不是合法 NDJSON');
    }
    if (!isRecord(parsed) || typeof parsed.id !== 'string' || !parsed.id || !isSection(parsed.section)) {
      manifestInvalid('逐条差异行必须是含 id/section 的对象');
    }
    const id = parsed.id as string;
    const templateItem = byId.get(id);
    if (!templateItem) manifestInvalid(`逐条差异出现模板外 id：${id}`);
    if (templateItem.section !== parsed.section) manifestInvalid(`逐条差异 section 与模板不一致：${id}`);
    if (seen.has(id)) manifestInvalid(`逐条差异 id 重复：${id}`);
    seen.add(id);
    lines.push({ id, section: templateItem.section, line });
  }
  if (seen.size !== template.length) manifestInvalid('逐条差异未覆盖归因模板全部条目');
  return lines;
}

export interface RoundFiles {
  template: TemplateItem[];
  parent: ParentDiff;
  lines: ParentItemLine[];
}

/** 读取目录内本轮三件输入：归因模板、差异集 manifest 与逐条差异 NDJSON。 */
export function readRoundFiles(base: string, roundId: string, runId: string): RoundFiles {
  const templateRaw = parseJsonFile(
    join(base, `round-${roundId}-attribution.template.json`),
    'DIFF_ATTRIBUTION_TEMPLATE_NOT_FOUND',
    'DIFF_ATTRIBUTION_TEMPLATE_INVALID',
    '归因模板',
  );
  const template = parseTemplate(templateRaw, roundId, runId);
  const parentRaw = parseJsonFile(
    join(base, `round-${roundId}-diff.json`),
    'DIFF_MANIFEST_NOT_FOUND',
    'DIFF_MANIFEST_INVALID',
    '差异集 manifest',
  );
  const parent = parseParentManifest(parentRaw, roundId, runId);
  const itemsText = readText(
    join(base, `round-${roundId}-items.ndjson`),
    'DIFF_MANIFEST_NOT_FOUND',
    '逐条差异文件',
  );
  const lines = parseParentLines(itemsText, template, parent.differingTotal);
  return { template, parent, lines };
}
