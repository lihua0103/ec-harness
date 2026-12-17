/** 交付四轴事实服务（DLV-03）：知识 ACTIVE、受众发布、QC/UAT、临床批准四种状态按交付包分开
 *  存储、分轴录入、分别查询，互不推导。
 *
 *  只依赖注入的最小端口（库、交付包存在性、鉴权与时钟），不持 PlatformStore。每个方法先鉴权再动作；
 *  写入只触碰目标轴，不读取也不改动其他轴；视图只给四轴各自的值、逐轴完备性与逐条历史，
 *  不给任何总体结论字段（技术验证、模型分数或成功率都不能替代业务裁定）。
 *  动作名收在本模块（'delivery.facts.read' / 'delivery.facts.record'），接线时并入 PlatformAction。
 *  http.ts 与 service.ts 的挂接由后续任务完成。 */
import type { PgConnection } from '../pg/pg-connection.js';
import {
  DELIVERY_FACT_AXES,
  DELIVERY_TERMINAL_STATES,
  factsComplete,
  pickDeliveryFacts,
  type AudienceReleaseFact,
  type ClinicalApprovalFact,
  type DeliveryFactAxis,
  type DeliveryFacts,
  type DeliveryFactsCompleteness,
  type KnowledgeStateFact,
  type QcUatFact,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { Principal } from '../policy.js';
import type { DeliveryPackageState } from '../store.js';
import {
  deliveryFactHistory,
  deliveryFactPageByAxisState,
  deliveryFactRecord,
  deliveryFactsOf,
  type DeliveryFactDetail,
} from './delivery-facts-store.js';

/** 本模块使用的授权动作；接线时并入 PlatformAction，本文件不改 policy.ts。 */
export type DeliveryFactsAction = 'delivery.facts.read' | 'delivery.facts.record';

/** 三根枚举轴各自的允许取值，与内核交付事实的封闭枚举同口径。 */
const KNOWLEDGE_STATES: readonly KnowledgeStateFact[] = ['CANDIDATE', 'ACTIVE', 'CONFLICT', 'SUPERSEDED', 'REVOKED'];
const QC_UAT_STATES: readonly QcUatFact[] = ['NOT_RUN', 'PASSED', 'FAILED'];
const CLINICAL_APPROVALS: readonly ClinicalApprovalFact[] = ['NOT_SUBMITTED', 'APPROVED', 'REJECTED'];

/** 受众发布轴的状态文本：只有发布与未发布两种，不派生任何其他轴的结论。 */
const AUDIENCE_RELEASED = 'RELEASED';
const AUDIENCE_NOT_RELEASED = 'NOT_RELEASED';

/** 单页上限：人工翻页入口，超过上限直接拒绝而不截断。 */
const PAGE_LIMIT_MAX = 200;
/** 分页缺省值：不传窗口时取第一页。 */
const DEFAULT_LIMIT = 50;

/** 分轴录入入参：枚举轴给 state；受众发布轴给 released 与可选 revision；证据与备注都可空。 */
export interface DeliveryFactInput {
  state?: unknown;
  released?: unknown;
  revision?: unknown;
  evidenceRef?: unknown;
  note?: unknown;
}

/** 逐条历史视图：只给轴、状态、证据段与录入人与时刻，不含序号与结论。 */
export interface DeliveryFactHistoryView {
  axis: DeliveryFactAxis;
  state: string;
  detail: DeliveryFactDetail;
  recordedBy: string;
  recordedAt: string;
}

/** 一个交付包的交付事实视图：四轴各自可缺、逐轴完备性、逐条历史，无总体结论字段。 */
export interface DeliveryFactsView {
  packageId: string;
  facts: DeliveryFacts;
  completeness: DeliveryFactsCompleteness;
  records: DeliveryFactHistoryView[];
}

/** 按轴列出的一行：哪个包的这根轴处于这个状态，附证据段与录入人、时刻。 */
export interface DeliveryFactAxisRow extends DeliveryFactHistoryView {
  packageId: string;
}

/** 按轴分页结果：items 是命中该轴该状态的包，total 是忽略窗口后的命中总数。 */
export interface DeliveryFactsAxisPage {
  items: DeliveryFactAxisRow[];
  total: number;
}

/** 分页窗口；缺省取第一页。 */
export interface DeliveryFactsWindow {
  limit?: number;
  offset?: number;
}

/** 交付包终态：撤回与已替代之后仍可读，但不再接受新的四轴事实。 */
const isTerminalPackageState = (state: DeliveryPackageState): boolean =>
  DELIVERY_TERMINAL_STATES.includes(state);

/** 交付事实服务的依赖：库、交付包存在性、鉴权与时钟，由调用方注入。 */
export interface DeliveryFactsServiceDeps {
  db: PgConnection;
  /** 交付包存在性：不存在返回 undefined，带 state 供写入门禁判终态；生产可直接接 PlatformStore.packageGet。 */
  packageOf(packageId: string): { packageId: string; state: DeliveryPackageState } | undefined;
  authorize(principal: Principal, action: DeliveryFactsAction): void;
  now(): string;
}

/** 交付事实服务：四轴分别读、分别写、按轴列包。 */
export interface DeliveryFactsService {
  factsOf(packageId: string, principal: Principal): DeliveryFactsView;
  /** axis 收字符串：越界轴名由本方法按四轴封闭枚举拒成 DELIVERY_FACT_INVALID。 */
  record(packageId: string, axis: string, input: DeliveryFactInput, principal: Principal): DeliveryFactsView;
  byAxis(axis: string, state: string, principal: Principal, window?: DeliveryFactsWindow): DeliveryFactsAxisPage;
}

/** 入参非法：缺字段、类型不对或不在该轴的封闭枚举里，一律 DELIVERY_FACT_INVALID。 */
const invalid = (detail: string): PlatformError => new PlatformError('DELIVERY_FACT_INVALID', detail);

/** 轴名校验：不在四轴封闭枚举里即入参非法。 */
function axisOf(value: unknown): DeliveryFactAxis {
  const text = typeof value === 'string' ? value : '';
  const hit = DELIVERY_FACT_AXES.find((item) => item === text);
  if (hit === undefined) throw invalid(`axis=${text}`);
  return hit;
}

/** 枚举轴取值校验：必须命中该轴允许值。 */
function enumStateOf<T extends string>(axis: DeliveryFactAxis, value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string') throw invalid(`${axis}.state`);
  const hit = allowed.find((item) => item === value);
  if (hit === undefined) throw invalid(`${axis}.state=${value}`);
  return hit;
}

/** 证据与备注：未给即不带；给了就必须是字符串或 null，免得非文本进库。 */
function optionalText(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value === 'string') return value;
  throw invalid(field);
}

/** 受众发布轴校验：released 必须是布尔；revision 给了就必须是非负整数。 */
function audienceReleaseOf(input: DeliveryFactInput): AudienceReleaseFact {
  if (typeof input.released !== 'boolean') throw invalid('audienceRelease.released');
  const fact: AudienceReleaseFact = { released: input.released };
  if (input.revision !== undefined) {
    if (typeof input.revision !== 'number' || !Number.isInteger(input.revision) || input.revision < 0) {
      throw invalid('audienceRelease.revision');
    }
    fact.revision = input.revision;
  }
  return fact;
}

/** 三根枚举轴各自允许的取值；受众发布轴不吃 state，返回 undefined。 */
const enumStatesOf = (axis: DeliveryFactAxis): readonly string[] | undefined => {
  if (axis === 'knowledgeState') return KNOWLEDGE_STATES;
  if (axis === 'qcUat') return QC_UAT_STATES;
  if (axis === 'clinicalApproval') return CLINICAL_APPROVALS;
  return undefined;
};

/** 按轴校验状态文本：枚举轴要求命中该轴允许值，受众发布轴只认 RELEASED / NOT_RELEASED。
 *  非法一律 DELIVERY_FACT_INVALID；不改入参、无副作用。 */
function stateOf(axis: DeliveryFactAxis, value: unknown): string {
  if (axis === 'audienceRelease') {
    const text = typeof value === 'string' ? value : '';
    if (text !== AUDIENCE_RELEASED && text !== AUDIENCE_NOT_RELEASED) throw invalid(`${axis}.state`);
    return text;
  }
  const allowed = enumStatesOf(axis) ?? [];
  return enumStateOf(axis, value, allowed);
}

/** 按轴把入参折成一行待写的状态与证据段：只读入参里的本轴字段，不参考任何其他轴。 */
function pendingFact(
  axis: DeliveryFactAxis,
  input: DeliveryFactInput,
): { state: string; detail: DeliveryFactDetail } {
  const evidenceRef = optionalText(input.evidenceRef, 'evidenceRef');
  const note = optionalText(input.note, 'note');
  if (axis === 'audienceRelease') {
    const release = audienceReleaseOf(input);
    const detail: DeliveryFactDetail = { released: release.released };
    if (release.revision !== undefined) detail.revision = release.revision;
    if (evidenceRef !== undefined) detail.evidenceRef = evidenceRef;
    if (note !== undefined) detail.note = note;
    return { state: release.released ? AUDIENCE_RELEASED : AUDIENCE_NOT_RELEASED, detail };
  }
  const allowed = enumStatesOf(axis) ?? [];
  const state = enumStateOf(axis, input.state, allowed);
  const detail: DeliveryFactDetail = {};
  if (evidenceRef !== undefined) detail.evidenceRef = evidenceRef;
  if (note !== undefined) detail.note = note;
  return { state, detail };
}

/** 逐轴历史视图：去掉序号，只留轴、状态、证据段、录入人与时刻。 */
const historyView = (record: DeliveryFactHistoryView): DeliveryFactHistoryView => ({
  axis: record.axis,
  state: record.state,
  detail: record.detail,
  recordedBy: record.recordedBy,
  recordedAt: record.recordedAt,
});

/** 窗口校验：limit 必须 1..200、offset 必须 ≥ 0 的整数，越界以字段名报错。 */
function windowOf(window: DeliveryFactsWindow | undefined): { limit: number; offset: number } {
  const limit = window?.limit ?? DEFAULT_LIMIT;
  const offset = window?.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMIT_MAX) {
    throw new PlatformError('DELIVERY_FACT_QUERY_INVALID', 'limit');
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new PlatformError('DELIVERY_FACT_QUERY_INVALID', 'offset');
  }
  return { limit, offset };
}

/** 当前值行 → 四轴事实：受众发布轴取证据段的 released / revision，其余轴取 state；
 *  逐轴经内核投影，非法值丢弃而不是补默认值。 */
function factsOfRows(rows: ReturnType<typeof deliveryFactsOf>): DeliveryFacts {
  const raw: Record<string, unknown> = {};
  for (const row of rows) {
    if (row.axis === 'audienceRelease') {
      const release: AudienceReleaseFact = { released: row.detail.released === true };
      if (row.detail.revision !== undefined) release.revision = row.detail.revision;
      raw.audienceRelease = release;
    } else {
      raw[row.axis] = row.state;
    }
  }
  return pickDeliveryFacts(raw);
}

/** 取包并确认可用：不存在抛 DELIVERY_PACKAGE_NOT_FOUND；writable 为 true 时还要求包处于存活状态，
 *  终态（撤回、已替代）抛 DELIVERY_FACT_PACKAGE_NOT_ACTIVE。读路径传 false，终态包的四轴事实照常可读。 */
function assertPackageUsable(deps: DeliveryFactsServiceDeps, packageId: string, writable: boolean): void {
  const record = deps.packageOf(packageId);
  if (record === undefined) throw new PlatformError('DELIVERY_PACKAGE_NOT_FOUND', packageId);
  if (writable && isTerminalPackageState(record.state)) {
    throw new PlatformError('DELIVERY_FACT_PACKAGE_NOT_ACTIVE', `${packageId} state=${record.state}`);
  }
}

/** 创建交付事实服务：读走四轴当前值与逐轴历史，写走按轴覆盖加历史追加。 */
export function createDeliveryFactsService(deps: DeliveryFactsServiceDeps): DeliveryFactsService {
  /** 读某包的四轴视图：当前值、逐轴完备性、逐轴逐条历史。 */
  const viewOf = (packageId: string): DeliveryFactsView => {
    const rows = deliveryFactsOf(deps.db, packageId);
    const records: DeliveryFactHistoryView[] = [];
    for (const axis of DELIVERY_FACT_AXES) {
      for (const entry of deliveryFactHistory(deps.db, packageId, axis)) records.push(historyView(entry));
    }
    const facts = factsOfRows(rows);
    return { packageId, facts, completeness: factsComplete(facts), records };
  };

  return {
    factsOf(packageId, principal) {
      deps.authorize(principal, 'delivery.facts.read');
      assertPackageUsable(deps, packageId, false);
      return viewOf(packageId);
    },

    record(packageId, axis, input, principal) {
      deps.authorize(principal, 'delivery.facts.record');
      const target = axisOf(axis);
      // 先校验取值再看包，非法入参不会被包存在性掩盖，也不会写入任何一行。
      const pending = pendingFact(target, input);
      assertPackageUsable(deps, packageId, true);
      deliveryFactRecord(deps.db, {
        packageId,
        axis: target,
        state: pending.state,
        detail: pending.detail,
        recordedBy: principal.actorId,
        recordedAt: deps.now(),
      });
      return viewOf(packageId);
    },

    byAxis(axis, state, principal, window) {
      deps.authorize(principal, 'delivery.facts.read');
      const target = axisOf(axis);
      // 状态按该轴自己的封闭枚举校验，非法取值报 DELIVERY_FACT_INVALID 而不是返回空页。
      const wanted = stateOf(target, state);
      const { limit, offset } = windowOf(window);
      const page = deliveryFactPageByAxisState(deps.db, target, wanted, limit, offset);
      return {
        items: page.items.map((row) => ({ packageId: row.packageId, ...historyView(row) })),
        total: page.total,
      };
    },
  };
}
