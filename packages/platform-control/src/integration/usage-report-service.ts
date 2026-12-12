/** WB-07 / ENT-07 用量报告的归集服务：校验上报、幂等写入、按 Work / 项目汇总。
 *
 *  零报告时用量如实 UNKNOWN、totals 为 null，不填 0；有任何 PARTIAL 也保留 PARTIAL 与 null，
 *  只有全部报告 COMPLETE 才给出各项合计。payload 按规范 JSON 存原文并取 sha256 摘要判同。
 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';
import { USAGE_REPORT_PAGE_SIZE, type UsageReportRecord } from './usage-report-store.js';

/** 报告齐全度：COMPLETE 观测齐全，PARTIAL 有缺项。 */
export type UsageCompleteness = 'COMPLETE' | 'PARTIAL';

/** 上报正文：token 计量必填，其余观测可缺省（缺省即该来源未给出）。 */
export interface UsagePayload {
  metrics: {
    tokens: { input: number; output: number };
    toolCalls?: number;
    queueMs?: number;
    serviceMs?: number;
    validationCost?: number;
    failures?: number;
    recalls?: number;
  };
}

/** 一次上报的入参；模型与角色落在记录列上，payload 只放计量。 */
export interface UsageReportInput {
  reportId: string;
  tenantId: string;
  projectId: string;
  workId: string;
  runId?: string | null;
  source: string;
  roleId?: string | null;
  model?: { id: string; version?: string | null } | null;
  completeness: UsageCompleteness;
  payload: UsagePayload;
  reportedAt: string;
}

/** 汇总用量：全部 COMPLETE 时给出，缺省观测按 0 计。 */
export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  queueMs: number;
  serviceMs: number;
  validationCost: number;
  failures: number;
  recalls: number;
}

/** 按角色的用量：tokens 或成本任一来源未声明时为 null（未知），不以 0 冒充。 */
export interface RoleUsage {
  roleId: string;
  reportCount: number;
  tokens: { input: number; output: number } | null;
  cost: number | null;
}

/** 按 Work 或项目的用量汇总；UNKNOWN / PARTIAL 时 totals 为 null。 */
export interface UsageSummary {
  status: 'REPORTED' | 'PARTIAL' | 'UNKNOWN';
  reportCount: number;
  totals: UsageTotals | null;
  byRole: Array<{ roleId: string; reportCount: number }>;
  byModel: Array<{ modelId: string; modelVersion: string | null; reportCount: number }>;
}

/** 服务依赖：存储层三件事与时钟，均注入，便于用内存库测试。 */
export interface UsageReportServiceDeps {
  insert(record: UsageReportRecord): 'INSERTED' | 'SAME' | 'CONFLICT';
  forWork(workId: string): UsageReportRecord[];
  /** 项目读口的一页：offset 必须被尊重（按 offset 翻页），否则 projectUsage 的翻页不会读完。 */
  forProject(projectId: string, limit?: number, offset?: number): UsageReportRecord[];
  now(): string;
}

/** 规范 JSON（键排序），与 store.ts 的 canonical 同规则。 */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, item[key]]),
      );
    }
    return item;
  });

/** 非负安全整数判定。 */
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** 非空字符串判定。 */
const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** 普通对象判定（非 null、非数组）：payload 与 metrics 的容器检查。 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 可缺省的计量键（tokens 之外）：出现即必须是非负安全整数。 */
const OPTIONAL_METRIC_KEYS = ['toolCalls', 'queueMs', 'serviceMs', 'validationCost', 'failures', 'recalls'] as const;

/** 取 payload.metrics 里的可缺省计数；缺省或不是非负整数按 0。 */
const metricOf = (metrics: Record<string, unknown>, key: string): number =>
  isCount(metrics[key]) ? metrics[key] : 0;

/** 时间戳判定：能被 Date.parse 解析为有限值才算合法时间。 */
const isTimestamp = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));

/** 上报入参校验；不合法抛 PlatformError('USAGE_REPORT_INVALID')。
 *
 *  COMPLETE 与 PARTIAL 都要求 payload、payload.metrics 是对象；PARTIAL 只校验出现的计量，
 *  COMPLETE 还要求 tokens.input / tokens.output 与 model.id 齐全。 */
function assertReportInput(input: UsageReportInput): void {
  for (const field of ['tenantId', 'projectId', 'workId', 'source', 'reportId'] as const) {
    if (!isText(input[field])) throw new PlatformError('USAGE_REPORT_INVALID', field);
  }
  if (input.completeness !== 'COMPLETE' && input.completeness !== 'PARTIAL') {
    throw new PlatformError('USAGE_REPORT_INVALID', 'completeness');
  }
  if (!isTimestamp(input.reportedAt)) {
    throw new PlatformError('USAGE_REPORT_INVALID', 'reportedAt');
  }
  if (!isRecord(input.payload)) throw new PlatformError('USAGE_REPORT_INVALID', 'payload');
  const metrics = input.payload.metrics;
  if (!isRecord(metrics)) throw new PlatformError('USAGE_REPORT_INVALID', 'payload.metrics');
  for (const key of OPTIONAL_METRIC_KEYS) {
    if (metrics[key] !== undefined && !isCount(metrics[key])) {
      throw new PlatformError('USAGE_REPORT_INVALID', `payload.metrics.${key}`);
    }
  }
  const tokens = metrics.tokens;
  if (tokens !== undefined || input.completeness === 'COMPLETE') {
    if (!isRecord(tokens)) throw new PlatformError('USAGE_REPORT_INVALID', 'payload.metrics.tokens');
    for (const key of ['input', 'output'] as const) {
      if (tokens[key] !== undefined && !isCount(tokens[key])) {
        throw new PlatformError('USAGE_REPORT_INVALID', `payload.metrics.tokens.${key}`);
      }
    }
    if (input.completeness === 'COMPLETE' && (!isCount(tokens.input) || !isCount(tokens.output))) {
      throw new PlatformError('USAGE_REPORT_INVALID', 'payload.metrics.tokens');
    }
  }
  if (input.completeness === 'COMPLETE' && !isText(input.model?.id)) {
    throw new PlatformError('USAGE_REPORT_INVALID', 'model.id');
  }
}

/** 一组报告按角色与模型计数，并按 key 升序。 */
function aggregate(
  records: readonly UsageReportRecord[],
): Pick<UsageSummary, 'status' | 'reportCount' | 'totals' | 'byRole' | 'byModel'> {
  const roleCounts = new Map<string, number>();
  const modelCounts = new Map<string, { modelId: string; modelVersion: string | null; reportCount: number }>();
  for (const record of records) {
    if (record.roleId !== null) roleCounts.set(record.roleId, (roleCounts.get(record.roleId) ?? 0) + 1);
    if (record.modelId !== null) {
      // 桶键含版本：同一模型的不同版本各自成行，不合并、不借用首条的版本号。
      const key = `${record.modelId}\u0000${record.modelVersion ?? ''}`;
      const entry = modelCounts.get(key) ?? { modelId: record.modelId, modelVersion: record.modelVersion, reportCount: 0 };
      entry.reportCount += 1;
      modelCounts.set(key, entry);
    }
  }
  const byRole = [...roleCounts.entries()]
    .map(([roleId, reportCount]) => ({ roleId, reportCount }))
    .sort((left, right) => left.roleId.localeCompare(right.roleId));
  const byModel = [...modelCounts.values()]
    .map((entry) => ({ modelId: entry.modelId, modelVersion: entry.modelVersion, reportCount: entry.reportCount }))
    .sort((left, right) => left.modelId.localeCompare(right.modelId)
      || (left.modelVersion ?? '').localeCompare(right.modelVersion ?? ''));

  if (records.length === 0) {
    return { status: 'UNKNOWN', reportCount: 0, totals: null, byRole, byModel };
  }
  if (records.some((record) => record.completeness === 'PARTIAL')) {
    return { status: 'PARTIAL', reportCount: records.length, totals: null, byRole, byModel };
  }
  const totals: UsageTotals = {
    inputTokens: 0, outputTokens: 0, toolCalls: 0, queueMs: 0,
    serviceMs: 0, validationCost: 0, failures: 0, recalls: 0,
  };
  for (const record of records) {
    const metrics = (JSON.parse(record.payload) as { metrics?: Record<string, unknown> }).metrics ?? {};
    const tokens = (metrics.tokens ?? {}) as Record<string, unknown>;
    totals.inputTokens += metricOf(tokens, 'input');
    totals.outputTokens += metricOf(tokens, 'output');
    totals.toolCalls += metricOf(metrics, 'toolCalls');
    totals.queueMs += metricOf(metrics, 'queueMs');
    totals.serviceMs += metricOf(metrics, 'serviceMs');
    totals.validationCost += metricOf(metrics, 'validationCost');
    totals.failures += metricOf(metrics, 'failures');
    totals.recalls += metricOf(metrics, 'recalls');
  }
  return { status: 'REPORTED', reportCount: records.length, totals, byRole, byModel };
}

/** 按角色聚合 token 与成本：某角色任一报告缺 tokens 或 validationCost 时该口径为 null（未知），
 *  不以 0 冒充；成本口径取上游声明的 validationCost。 */
function costByRole(records: readonly UsageReportRecord[]): RoleUsage[] {
  const buckets = new Map<string, {
    reportCount: number; input: number; output: number; cost: number; tokensKnown: boolean; costKnown: boolean;
  }>();
  for (const record of records) {
    if (record.roleId === null) continue;
    const bucket = buckets.get(record.roleId)
      ?? { reportCount: 0, input: 0, output: 0, cost: 0, tokensKnown: true, costKnown: true };
    const metrics = (JSON.parse(record.payload) as { metrics?: Record<string, unknown> }).metrics ?? {};
    const tokens = (metrics.tokens ?? {}) as Record<string, unknown>;
    bucket.reportCount += 1;
    if (record.completeness === 'COMPLETE' && isCount(tokens.input) && isCount(tokens.output)) {
      bucket.input += tokens.input;
      bucket.output += tokens.output;
    } else bucket.tokensKnown = false;
    if (isCount(metrics.validationCost)) bucket.cost += metrics.validationCost;
    else bucket.costKnown = false;
    buckets.set(record.roleId, bucket);
  }
  return [...buckets.entries()]
    .map(([roleId, bucket]) => ({
      roleId,
      reportCount: bucket.reportCount,
      tokens: bucket.tokensKnown ? { input: bucket.input, output: bucket.output } : null,
      cost: bucket.costKnown ? bucket.cost : null,
    }))
    .sort((left, right) => left.roleId.localeCompare(right.roleId));
}

/** 摘要口径：齐全度、Run、角色、模型与 payload 一起规范化后取 sha256。
 *  任何一个字段变了都判为不同报告（幂等冲突），不只是 payload 变了。 */
const digestOf = (input: UsageReportInput): string => createHash('sha256').update(canonical({
  completeness: input.completeness,
  runId: input.runId ?? null,
  roleId: input.roleId ?? null,
  modelId: input.model?.id ?? null,
  modelVersion: input.model?.version ?? null,
  payload: input.payload,
})).digest('hex');

/** 用量报告服务：report 校验并幂等写入；workUsage / projectUsage 汇总。 */
export function createUsageReportService(deps: UsageReportServiceDeps) {
  /** 项目用量记录按页读全，不被单页上限截断；某一页没带来任何新报告
   *  （读口未按 offset 翻页）时也停止，避免死循环。 */
  const projectRecords = (projectId: string): UsageReportRecord[] => {
    const records: UsageReportRecord[] = [];
    const seen = new Set<string>();
    for (let offset = 0; ; offset += USAGE_REPORT_PAGE_SIZE) {
      const page = deps.forProject(projectId, USAGE_REPORT_PAGE_SIZE, offset);
      let added = 0;
      for (const record of page) {
        const key = `${record.workId}\u0000${record.source}\u0000${record.reportId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        records.push(record);
        added += 1;
      }
      if (page.length < USAGE_REPORT_PAGE_SIZE || added === 0) break;
    }
    return records;
  };

  return {
    /** 校验一次上报并写入；幂等冲突抛 PlatformError('USAGE_REPORT_IDEMPOTENCY_CONFLICT')。 */
    report(input: UsageReportInput): 'INSERTED' | 'SAME' {
      assertReportInput(input);
      const payload = canonical(input.payload);
      const record: UsageReportRecord = {
        reportId: input.reportId,
        tenantId: input.tenantId,
        projectId: input.projectId,
        workId: input.workId,
        runId: input.runId ?? null,
        source: input.source,
        roleId: input.roleId ?? null,
        modelId: input.model?.id ?? null,
        modelVersion: input.model?.version ?? null,
        completeness: input.completeness,
        payload,
        payloadDigest: digestOf(input),
        reportedAt: input.reportedAt,
        receivedAt: deps.now(),
      };
      const result = deps.insert(record);
      if (result === 'CONFLICT') throw new PlatformError('USAGE_REPORT_IDEMPOTENCY_CONFLICT', record.reportId);
      return result;
    },

    /** 某 Work 的用量汇总；零报告 UNKNOWN，有 PARTIAL 则 PARTIAL，两者 totals 都为 null。 */
    workUsage(workId: string): UsageSummary {
      return aggregate(deps.forWork(workId));
    },

    /** 某项目的用量汇总，规则同 workUsage；按页读全，不被单页上限截断。 */
    projectUsage(projectId: string): UsageSummary {
      return aggregate(projectRecords(projectId));
    },

    /** 某 Work 的按角色 token 与成本；某角色未声明口径时给 null（未知），不给 0。 */
    workCostByRole(workId: string): RoleUsage[] {
      return costByRole(deps.forWork(workId));
    },

    /** 某项目的按角色 token 与成本，翻页规则同 projectUsage。 */
    projectCostByRole(projectId: string): RoleUsage[] {
      return costByRole(projectRecords(projectId));
    },
  };
}
