/** 战绩账落库（ROL-06 / AUT-05）：按角色 × 场景累计四项指标。
 *
 *  载体选择：独立 JSON 台账文件（原子写：临时文件 + rename），**不升 PlatformStore schema 版本**，
 *  也不改 store.ts。只收可信来源的结局事实（控制面结局、验证域回执、人的纠正）；模型自述等
 *  不可信来源不改变指标。无数据的组合如实返回 null，不补零。
 *  读侧四项指标分别是：完成数、QC 命中率、被纠正率、知识采用率。 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import {
  buildTrackRecord,
  trackMetric,
  type OutcomeFact,
  type OutcomeSource,
  type RoleScenarioRecord,
  type TrackMetric,
} from '@ec-clinical/platform-runtime';

/** 一条落库的结局事实：在战绩事实之上补记录时刻（只作审计，不参与指标计算）。 */
export type TrackScope = { orgId?: string; region?: string };
export interface TrackQuality {
  corrected: boolean;
  /** 仅独立审阅人确认本次封存成果后返回。 */
  receipt?: string;
}

/** 历史无租户记录只属于本地范围。没有机构时不能从区域猜测组织归属。 */
export function trackScopeOf(run: TrackScope, deployment?: { mode: 'local' | 'enterprise'; orgId?: string; region?: string }): TrackScope {
  const orgId = run.orgId ?? (deployment?.mode === 'enterprise' ? deployment.orgId : undefined);
  const region = run.region ?? (deployment?.mode === 'enterprise' ? deployment.region : undefined);
  if ((deployment?.mode === 'enterprise' && (!orgId || !region
    || (deployment.orgId && orgId !== deployment.orgId) || (deployment.region && region !== deployment.region)))
    || (!orgId && region !== undefined)
    || [orgId, region].some(v => v !== undefined && (typeof v !== 'string' || !v.trim() || v.trim() !== v))) {
    throw new Error('TRACK_RECORD_SCOPE_INVALID');
  }
  return { ...(orgId ? { orgId } : {}), ...(region ? { region } : {}) };
}

export const sameTrackScope = (a: TrackScope, b: TrackScope): boolean =>
  a.orgId === b.orgId && a.region === b.region;

export interface TrackRecordEntry extends OutcomeFact, TrackScope {
  at: string;
  eventId?: string;
}

/** 一项岗位×场景的战绩视图：计数、四项指标与参与累计的可信事实条数。 */
export interface RoleScenarioTrackView {
  roleId: string;
  scenarioId: string;
  record: RoleScenarioRecord;
  metrics: Record<TrackMetric, number | null>;
  sampleCount: number;
  verifiedCompletions: number;
  qualityDigest?: string;
}

const LEDGER_VERSION = 1;
const TRACK_METRICS: readonly TrackMetric[] = ['completed', 'qcHitRate', 'correctedRate', 'adoptionRate'];

/** 可信来源（与 runtime buildTrackRecord 同一口径）：控制面结局、验证域回执、人的纠正。 */
const TRUSTED_SOURCES: ReadonlySet<OutcomeSource> = new Set([
  'CONTROL_PLANE', 'VALIDATION_RECEIPT', 'HUMAN_CORRECTION',
]);

interface TrackRecordLedgerData {
  version: 1;
  entries: TrackRecordEntry[];
}

const emptyData = (): TrackRecordLedgerData => ({ version: LEDGER_VERSION, entries: [] });

const invalid = (detail: string): Error => new Error(`TRACK_RECORD_INVALID:${detail}`);

/** 战绩账：按文件原子落库；读侧不改文件，写侧每次整体重写（台账规模受受控角色×场景限制）。 */
export class TrackRecordLedger {
  private data: TrackRecordLedgerData;

  constructor(
    private readonly filePath: string,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly withWriter: (commit: () => TrackRecordEntry) => TrackRecordEntry = commit => commit(),
  ) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.data = this.load();
  }

  private load(): TrackRecordLedgerData {
    if (!existsSync(this.filePath)) return emptyData();
    const parsed: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw invalid('ledger');
    }
    const record = parsed as Record<string, unknown>;
    if (record.version !== LEDGER_VERSION || !Array.isArray(record.entries)) throw invalid('ledger');
    return { version: LEDGER_VERSION, entries: record.entries as TrackRecordEntry[] };
  }

  private save(): void {
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(tmp, this.filePath);
  }

  /** 追加一条结局事实并落库；岗位/场景/结局/来源必填且形状封闭，非法即拒绝（零写入）。 */
  record(fact: OutcomeFact, eventId?: string, scope: TrackScope = {}): TrackRecordEntry {
    const tenant = trackScopeOf(scope);
    if (eventId !== undefined && (!eventId.trim() || eventId.length > 512)) throw invalid('eventId');
    if (typeof fact.roleId !== 'string' || !fact.roleId.trim() || fact.roleId.length > 160) throw invalid('roleId');
    if (typeof fact.scenarioId !== 'string' || !fact.scenarioId.trim() || fact.scenarioId.length > 160) {
      throw invalid('scenarioId');
    }
    if (!['COMPLETED', 'QC_HIT', 'CORRECTED', 'ADOPTED', 'OPPORTUNITY'].includes(fact.kind)) throw invalid('kind');
    if (!['CONTROL_PLANE', 'VALIDATION_RECEIPT', 'HUMAN_CORRECTION', 'OTHER'].includes(fact.source)) {
      throw invalid('source');
    }
    const entry: TrackRecordEntry = {
      roleId: fact.roleId,
      scenarioId: fact.scenarioId,
      kind: fact.kind,
      source: fact.source,
      at: this.now(),
      ...tenant,
      ...(eventId === undefined ? {} : { eventId }),
    };
    return this.withWriter(() => {
      this.data = this.load();
      const previous = eventId === undefined ? undefined : this.data.entries.find(item => item.eventId === eventId && sameTrackScope(item, tenant));
      if (previous) {
        if (previous.roleId !== fact.roleId || previous.scenarioId !== fact.scenarioId
            || previous.kind !== fact.kind || previous.source !== fact.source) throw invalid('eventConflict');
        return { ...previous };
      }
      this.data.entries.push(entry);
      this.save();
      return { ...entry };
    });
  }

  /** 全部落库事实（只读副本）。 */
  entries(scope: TrackScope = {}): TrackRecordEntry[] {
    return this.load().entries.filter(entry => sameTrackScope(entry, scope)).map((entry) => ({ ...entry }));
  }

  /** 取一项岗位×场景的战绩：没有任何可信事实时返回 null（如实为空，不补零）。 */
  viewOf(roleId: string, scenarioId: string, scope: TrackScope = {},
    assess?: (runId: string) => TrackQuality,
    visible?: (runId: string) => boolean): RoleScenarioTrackView | null {
    const trusted = this.entries(scope).filter((entry) =>
      entry.roleId === roleId && entry.scenarioId === scenarioId && TRUSTED_SOURCES.has(entry.source)
      // 受项目约束时只计可溯源至控制面运行的完成记录。过滤须早于统计、纠正量与凭证摘要。
      && (!visible || (entry.kind === 'COMPLETED' && entry.source === 'CONTROL_PLANE'
        && entry.eventId?.startsWith('completed:') && entry.eventId.length > 'completed:'.length
        && visible(entry.eventId.slice('completed:'.length)))));
    if (trusted.length === 0) return null;
    const record = buildTrackRecord(trusted, roleId, scenarioId);
    const receipts = new Set<string>();
    const seen = new Set<string>();
    // 每次回查控制库，迟到纠正与复核撤销立即生效。历史记录不改写、无 Run 的记录不参与提级。
    if (assess) for (const entry of trusted) {
      if (entry.kind !== 'COMPLETED' || entry.source !== 'CONTROL_PLANE' || !entry.eventId?.startsWith('completed:')) continue;
      const runId = entry.eventId.slice('completed:'.length);
      if (!runId || seen.has(runId)) continue;
      seen.add(runId);
      const quality = assess(runId);
      if (quality.corrected) record.corrected += 1;
      if (quality.receipt) receipts.add(quality.receipt);
    }
    const metrics = {} as Record<TrackMetric, number | null>;
    for (const metric of TRACK_METRICS) metrics[metric] = trackMetric(record, metric);
    if (receipts.size < record.completed) {
      if (record.corrected === 0) metrics.correctedRate = null;
      if (record.qcHits === 0) metrics.qcHitRate = null;
    }
    return {
      roleId, scenarioId, record, metrics, sampleCount: trusted.length, verifiedCompletions: receipts.size,
      ...(receipts.size ? { qualityDigest: createHash('sha256').update(JSON.stringify([...receipts].sort())).digest('hex') } : {}),
    };
  }

  /** 列出全部有可信事实的岗位×场景战绩（按 roleId、scenarioId 稳定排序）。 */
  list(scope: TrackScope = {}): RoleScenarioTrackView[] {
    const pairs = new Map<string, { roleId: string; scenarioId: string }>();
    for (const entry of this.entries(scope)) {
      if (!TRUSTED_SOURCES.has(entry.source)) continue;
      pairs.set(`${entry.roleId}\u0000${entry.scenarioId}`, { roleId: entry.roleId, scenarioId: entry.scenarioId });
    }
    return [...pairs.values()]
      .sort((left, right) =>
        left.roleId.localeCompare(right.roleId) || left.scenarioId.localeCompare(right.scenarioId))
      .map((pair) => this.viewOf(pair.roleId, pair.scenarioId, scope))
      .filter((view): view is RoleScenarioTrackView => view !== null);
  }
}
