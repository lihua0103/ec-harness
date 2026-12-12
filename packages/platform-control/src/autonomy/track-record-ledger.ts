/** 战绩账落库（ROL-06 / AUT-05）：按角色 × 场景累计四项指标。
 *
 *  载体选择：独立 JSON 台账文件（原子写：临时文件 + rename），**不升 PlatformStore schema 版本**，
 *  也不改 store.ts。只收可信来源的结局事实（控制面结局、验证域回执、人的纠正）；模型自述等
 *  不可信来源不改变指标。无数据的组合如实返回 null，不补零。
 *  读侧四项指标分别是：完成数、QC 命中率、被纠正率、知识采用率。 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  buildTrackRecord,
  trackMetric,
  type OutcomeFact,
  type OutcomeSource,
  type RoleScenarioRecord,
  type TrackMetric,
} from '@ec-clinical/platform-runtime';

/** 一条落库的结局事实：在战绩事实之上补记录时刻（只作审计，不参与指标计算）。 */
export interface TrackRecordEntry extends OutcomeFact {
  at: string;
}

/** 一项岗位×场景的战绩视图：计数、四项指标与参与累计的可信事实条数。 */
export interface RoleScenarioTrackView {
  roleId: string;
  scenarioId: string;
  record: RoleScenarioRecord;
  metrics: Record<TrackMetric, number | null>;
  sampleCount: number;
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
  record(fact: OutcomeFact): TrackRecordEntry {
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
    };
    this.data.entries.push(entry);
    this.save();
    return entry;
  }

  /** 全部落库事实（只读副本）。 */
  entries(): TrackRecordEntry[] {
    return this.data.entries.map((entry) => ({ ...entry }));
  }

  /** 取一项岗位×场景的战绩：没有任何可信事实时返回 null（如实为空，不补零）。 */
  viewOf(roleId: string, scenarioId: string): RoleScenarioTrackView | null {
    const trusted = this.data.entries.filter((entry) =>
      entry.roleId === roleId && entry.scenarioId === scenarioId && TRUSTED_SOURCES.has(entry.source));
    if (trusted.length === 0) return null;
    const record = buildTrackRecord(trusted, roleId, scenarioId);
    const metrics = {} as Record<TrackMetric, number | null>;
    for (const metric of TRACK_METRICS) metrics[metric] = trackMetric(record, metric);
    return { roleId, scenarioId, record, metrics, sampleCount: trusted.length };
  }

  /** 列出全部有可信事实的岗位×场景战绩（按 roleId、scenarioId 稳定排序）。 */
  list(): RoleScenarioTrackView[] {
    const pairs = new Map<string, { roleId: string; scenarioId: string }>();
    for (const entry of this.data.entries) {
      if (!TRUSTED_SOURCES.has(entry.source)) continue;
      pairs.set(`${entry.roleId}\u0000${entry.scenarioId}`, { roleId: entry.roleId, scenarioId: entry.scenarioId });
    }
    return [...pairs.values()]
      .sort((left, right) =>
        left.roleId.localeCompare(right.roleId) || left.scenarioId.localeCompare(right.scenarioId))
      .map((pair) => this.viewOf(pair.roleId, pair.scenarioId))
      .filter((view): view is RoleScenarioTrackView => view !== null);
  }
}
