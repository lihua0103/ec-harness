/** NFR-09：场景级人工介入质量的只读取数：把已裁决决定包与对应抽检裁决读成内核口径的事实，
 *  再交给 runtime 的纯函数聚合（一次裁决通过率 / 审阅中位时长 / 抽检误判率）。
 *  只做「读行 → 事实」映射：不判档位、不打分、不写库，也不把「人工介入越少越好」当目标。 */
import type { PgConnection } from '../pg/pg-connection.js';
import {
  interventionQuality,
  type DecisionPackageOutcome,
  type ScenarioInterventionQuality,
} from '@ec-clinical/platform-runtime';

/** 读取窗口上限：默认最近 1000 个已裁决包，避免一次查询把全部历史拉进内存。 */
export const DEFAULT_INTERVENTION_QUALITY_LIMIT = 1000;

const parseRecord = (text: string): Record<string, unknown> | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  return parsed as Record<string, unknown>;
};

/** 场景级人工介入质量：缺审阅事实的包不参与聚合（不补零），无样本的指标由内核给 null。只读。 */
export function scenarioInterventionQuality(
  db: PgConnection,
  options: { limit?: number } = {},
): ScenarioInterventionQuality[] {
  const limit = options.limit ?? DEFAULT_INTERVENTION_QUALITY_LIMIT;
  const rows = db.prepare(
    "SELECT package_id, scenario_id, document, created_at FROM decision_packages"
    + " WHERE status='DECIDED' ORDER BY created_at DESC, package_id DESC LIMIT ?",
  ).all(limit) as Array<Record<string, unknown>>;
  const sampleOf = db.prepare(
    "SELECT status FROM spot_checks WHERE source_kind='DECISION_PACKAGE' AND source_ref=?",
  );
  const outcomes: DecisionPackageOutcome[] = [];
  for (const row of rows) {
    const document = parseRecord(String(row.document));
    const decision = document?.['decision'];
    if (typeof decision !== 'object' || decision === null || Array.isArray(decision)) continue;
    const at = (decision as Record<string, unknown>)['at'];
    if (typeof at !== 'string') continue;
    const reviewMs = Date.parse(at) - Date.parse(String(row.created_at));
    if (!Number.isFinite(reviewMs)) continue;
    // 裁决层级 = 升级次数：第 0 级一次裁决即通过记 1；升到第 N 级才定案记 N+1。
    const level = Number((decision as Record<string, unknown>)['level'] ?? 0);
    const sample = sampleOf.get(String(row.package_id)) as { status?: unknown } | undefined;
    const status = sample === undefined ? undefined : String(sample.status);
    outcomes.push({
      packageId: String(row.package_id),
      scenarioId: String(row.scenario_id),
      decisionCount: 1 + (Number.isSafeInteger(level) && level > 0 ? level : 0),
      reviewMs: reviewMs < 0 ? 0 : reviewMs,
      spotChecked: status !== undefined && status !== 'PENDING',
      misjudged: status === 'MISJUDGED',
    });
  }
  return interventionQuality(outcomes);
}
