/** edc_build_attribute_round 处理函数：读本轮对照三件产物，按三分账逐条归因并落盘 attribution.json；
 *  t2 条目数大于 0 时拆出只含 T2 的子差异集并交沉淀合同自检。 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EdcBuildError } from '../../errors.js';
import { resolveWorkspaceDirectory } from '../tools/input-source.js';
import { parseAssignments } from './assignments.js';
import { readRoundFiles } from './round-files.js';
import { writeT2Subset } from './t2-subset.js';
import type {
  AttributionRecordItem,
  AttributionRoundEnvelope,
  AttributionTotals,
  TemplateItem,
} from './types.js';

function requireText(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== 'string' || !value.trim()) {
    throw new EdcBuildError('DIFF_ATTRIBUTION_INPUT_INVALID', `${field} 必填且必须是非空字符串`);
  }
  return value.trim();
}

function requireId(record: Record<string, unknown>, field: string): string {
  const value = requireText(record, field);
  if (/[\\/]/.test(value) || value === '.' || value === '..') {
    throw new EdcBuildError('DIFF_ATTRIBUTION_INPUT_INVALID', `${field} 不能包含路径分隔符`);
  }
  return value;
}

function requireArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new EdcBuildError('DIFF_ATTRIBUTION_INPUT_INVALID', '参数必须是对象');
  }
  return args as Record<string, unknown>;
}

function resolveBase(directory: string): string {
  // 工作目录必须落在进程工作目录内：模型可控绝对路径不得越界读取/覆盖受控名文件
  return resolveWorkspaceDirectory(directory, 'DIRECTORY_NOT_FOUND', 'INPUT_PATH_OUTSIDE_WORKSPACE');
}

function recordItems(
  template: readonly TemplateItem[],
  assignments: ReturnType<typeof parseAssignments>,
): AttributionRecordItem[] {
  return template.map((item) => {
    const assignment = assignments.get(item.id)!;
    return {
      id: item.id,
      section: item.section,
      key: item.key,
      dimension: item.dimension,
      class: assignment.class,
      reason: assignment.reason,
    };
  });
}

function countTotals(items: readonly AttributionRecordItem[]): AttributionTotals {
  const totals: AttributionTotals = {
    t1: 0,
    t2: 0,
    t3: 0,
    templateDrift: 0,
    pluginDefect: 0,
    unclassified: 0,
  };
  for (const item of items) totals[item.class] += 1;
  return totals;
}

const NO_T2_NOTICE = '归因完成：attribution.json 已写出；t2 为 0，未生成 T2 子差异集（只留档，不进入沉淀候选）。';
const T2_NOTICE = '归因完成：attribution.json 与 T2 子差异集已写出，子差异集通过沉淀合同的差异集校验。';

function resolveRunId(record: Record<string, unknown>, defaultRunId?: string): string {
  const raw = record.runId;
  if (typeof raw === 'string' && raw.trim()) return requireId(record, 'runId');
  const absent = raw === undefined || (typeof raw === 'string' && !raw.trim());
  if (absent && typeof defaultRunId === 'string' && defaultRunId.trim()) return requireId({ runId: defaultRunId }, 'runId');
  return requireId(record, 'runId');
}

export async function executeAttributeRoundTool(args: unknown, defaultRunId?: string): Promise<AttributionRoundEnvelope> {
  const record = requireArgs(args);
  const roundId = requireId(record, 'roundId');
  const runId = resolveRunId(record, defaultRunId);
  const directory = requireText(record, 'directory');
  const base = resolveBase(directory);
  const files = readRoundFiles(base, roundId, runId);
  const assignments = parseAssignments(record.attribution, files.template);
  const items = recordItems(files.template, assignments);
  const totals = countTotals(items);
  const attributionPath = join(base, `round-${roundId}-attribution.json`);
  writeFileSync(attributionPath, `${JSON.stringify({ roundId, runId, items, totals }, null, 2)}\n`, 'utf8');
  if (totals.t2 === 0) {
    return {
      ok: true,
      code: 'OK',
      totals,
      t2DifferingTotal: 0,
      files: { attributionPath },
      notice: NO_T2_NOTICE,
    };
  }
  const t2 = await writeT2Subset({
    base,
    roundId,
    runId,
    parent: files.parent,
    items,
    lines: files.lines,
  });
  return {
    ok: true,
    code: 'OK',
    totals,
    t2DifferingTotal: t2.differingTotal,
    files: {
      attributionPath,
      t2ManifestPath: t2.manifestPath,
      t2ItemsPath: t2.itemsPath,
    },
    notice: T2_NOTICE,
  };
}
