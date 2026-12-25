/** 差异集 manifest、逐条差异 ndjson 与归因模板的构造（纯函数）。 */
import type {
  Attribution,
  AttributionTemplate,
  DiffArm,
  DiffItem,
  DiffManifest,
  SectionSummaries,
} from './types.js';

const SECTION_ORDER = ['folders', 'forms', 'fields', 'dictionaries', 'matrices'] as const;

export interface ManifestInput {
  roundId: string;
  runId: string;
  baseline: DiffArm;
  generated: DiffArm;
  sections: SectionSummaries;
}

/** 分节 differing 合计 = differingTotal；attribution 六键初值全零、unclassified = differingTotal。 */
export function buildManifest(input: ManifestInput): DiffManifest {
  let differingTotal = 0;
  for (const section of SECTION_ORDER) differingTotal += input.sections[section].differing;
  const attribution: Attribution = {
    t1: 0,
    t2: 0,
    t3: 0,
    templateDrift: 0,
    pluginDefect: 0,
    unclassified: differingTotal,
  };
  return {
    schemaVersion: 1,
    kind: 'edc-build-round-diff',
    roundId: input.roundId,
    runId: input.runId,
    baseline: input.baseline,
    generated: input.generated,
    sections: input.sections,
    differingTotal,
    attribution,
  };
}

/** 逐条差异 NDJSON：每行一条差异项；0 条时写空串。 */
export function serializeItemsNdjson(items: readonly DiffItem[]): string {
  if (items.length === 0) return '';
  return `${items.map((item) => JSON.stringify(item)).join('\n')}\n`;
}

export function buildAttributionTemplate(
  roundId: string,
  runId: string,
  items: readonly DiffItem[],
  differingTotal: number,
): AttributionTemplate {
  return {
    roundId,
    runId,
    differingTotal,
    items: items.map((item) => ({
      id: item.id,
      section: item.section,
      key: item.key,
      dimension: item.dimension,
      class: 'unclassified',
      reason: '',
    })),
  };
}
