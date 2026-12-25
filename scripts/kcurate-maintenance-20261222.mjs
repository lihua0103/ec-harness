#!/usr/bin/env node
// kcurate 存量维护（2026-12-22，重启前清理）：知识沉淀（kcurate）重复 Works 与 PENDING 学习个案的
// 可审计、可 dry-run 的维护入口。只写审计账（WORK_ARCHIVED / 个案处置），不删除任何行——
// Works 只有归档（packages/platform-control/src/http.ts:2062-2065，幂等，works.ts:127-136），
// 学习个案只有显式处置（packages/platform-knowledge/src/http.ts:463-470）。
//
// 子命令：
//   export-backup [--out <dir>]                          只读导出 kcurate Works 全量 / PENDING 个案摘要 / outbox 计数
//   dispose-cases --disposition NO_REUSABLE|PENDING|CONFLICT --reason <text>
//                (--keep-cases <id,...> | --keep-newest <n> | --case-ids <file>) [--dry-run] [--limit <n>]
//                                                        按 CAS 逐个处置 PENDING 个案（默认 dry-run）
//   archive-duplicate-works [--keep-wave-cases-file <file>] [--include-settled-anchors]
//                [--archive-work-id <id>]... [--dry-run]  按标题分组归档重复 kcurate Works（默认 dry-run）
//   verify                                               只读输出验收计数（works/state、重复组、cases/status、outbox/dead）
//
// 安全口径：
//   1. 所有写接口必须显式 --apply（缺省 dry-run，只列计划不触写）；dry-run 与 --apply 复用同一计划函数。
//   2. 知识服务凭据只经环境变量（--token-env，默认 DSH_KNOWLEDGE_OPERATOR_TOKEN；运行 wrapper 将
//      .runtime/platform-live/knowledge-tokens.env 的 DSH_KNOWLEDGE_HTTP_TOKEN 注入该名）。缺 token 直接失败，
//      401/403 中止后续写操作；token 绝不打印、不落盘、不进错误信息。
//   3. 输出只含标识、计数、状态码与时间戳；个案导出只留标识与摘要（redactCaseForExport），不含事件正文。
//   4. 失败关闭：网络/5xx 有限重试；处置以服务端 CAS（expectedUpdatedAt）为准，陈旧版本重取一次后仍不符即记失败。
//
// 归档规则（依据，勿凭印象改）：
//   - kcurate Work 标题 = `kcurate:<caseId>`，复用锚定同标题 createdAt 最早的 Work 且不过滤 state
//     （packages/platform-control/src/learning/knowledge-curation-dispatch.ts:181-202，:231）；
//     Work 归档后不能再起新 Run（packages/platform-control/src/service.ts:7772 WORK_ARCHIVED），
//     因此在办（PENDING）个案的全部 Work 一律保护，防止归档锚点后派发永久失败。
//   - 非保护案件的重复 Works（非锚点）才进归档计划；已结算案件的锚点默认保留，--include-settled-anchors 显式才归档。
//   - 有活动 Run（QUEUED/STARTING/RUNNING/UNKNOWN 且未对账，pg/store/autonomy-attempts.ts:274-281）的 Work 跳过。
//
// 退出码：0 成功/dry-run；1 用法/参数/计划非法（ARGS_INVALID/PLAN_INVALID/EXPLICIT_INVALID）或配置错误；
// 2 部分条目失败（计数与首部清单已输出）；3 认证失败（401/403）。
//
// 用法示例（默认本机端口，重启前在停 kcurate runner 的状态下执行）：
//   node scripts/kcurate-maintenance-20261222.mjs export-backup
//   node scripts/kcurate-maintenance-20261222.mjs dispose-cases --disposition NO_REUSABLE --reason "重启前清池：重复波次个案" --keep-newest 1 --dry-run
//   node scripts/kcurate-maintenance-20261222.mjs dispose-cases --disposition NO_REUSABLE --reason "重启前清池" --keep-newest 1 --apply --limit 50
//   node scripts/kcurate-maintenance-20261222.mjs archive-duplicate-works --dry-run
//   node scripts/kcurate-maintenance-20261222.mjs archive-duplicate-works --apply --archive-work-id <旧Run遗留workId>
//   node scripts/kcurate-maintenance-20261222.mjs verify
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_CONTROL_URL = 'http://127.0.0.1:3096';
export const DEFAULT_KNOWLEDGE_URL = 'http://127.0.0.1:3098';
export const KCURATE_APP_ID = 'ec.platform.knowledge-curation';
export const KCURATE_TITLE_PREFIX = 'kcurate:';
export const DEFAULT_PLUGIN_ID = 'dm-dvp';
export const DEFAULT_TOKEN_ENV = 'DSH_KNOWLEDGE_OPERATOR_TOKEN';
export const DEFAULT_SUBJECT = 'operator:local-workbench';
export const DEFAULT_OUT_DIR = '.runtime/train-20261218/maintenance-20261222';
export const DEPLOYMENT_RELATIVE_PATH = '.runtime/platform-live/deployment.json';
export const ACTIVE_RUN_STATES = ['QUEUED', 'STARTING', 'RUNNING', 'UNKNOWN'];
export const LEARNING_STATUSES = ['PENDING', 'PROPOSED', 'NO_REUSABLE', 'CONFLICT'];
export const DISPOSITIONS = ['NO_REUSABLE', 'PENDING', 'CONFLICT'];
const CONTROL_PAGE_LIMIT = 100;
const LEARNING_PAGE_LIMIT = 200;
const PROJECTLESS_BUCKET = '__none__';

/** 默认学习个案作用域：读 .runtime/platform-live/deployment.json 的
 *  config.knowledgeCuration.scopes[0]（pluginId/orgId/region/projectId）。文件缺失/形状不符返回 {}，
 *  绝不读取或打印其他配置值。knowledge HTTP /learning/* 的项目授权闸
 *  （packages/platform-knowledge/src/http.ts:266-287,1601-1606）要求 body.context 携带
 *  pluginId+projectId，主体 org/region 走 x-dsh-org/x-dsh-region 转发头——缺一即 403
 *  LEARNING_PROJECT_FORBIDDEN（2026-12-22 实跑 verify 复现）。 */
export function resolveDefaultScope({ deploymentFile = resolve(fileURLToPath(import.meta.url), '..', '..', DEPLOYMENT_RELATIVE_PATH) } = {}) {
  try {
    const raw = JSON.parse(readFileSync(deploymentFile, 'utf8').replace(/^\uFEFF/, ''));
    const scope = raw?.config?.knowledgeCuration?.scopes?.[0];
    if (!scope || typeof scope !== 'object') return {};
    return {
      ...(typeof scope.pluginId === 'string' && scope.pluginId ? { pluginId: scope.pluginId } : {}),
      ...(typeof scope.projectId === 'string' && scope.projectId ? { projectId: scope.projectId } : {}),
      ...(typeof scope.orgId === 'string' && scope.orgId ? { orgId: scope.orgId } : {}),
      ...(typeof scope.region === 'string' && scope.region ? { regionId: scope.region } : {}),
    };
  } catch {
    return {};
  }
}

// ---------- 纯函数（测试面） ----------

/** 解析命令行：返回 {subcommand, options, errors}；只认白名单旗标，未知旗标进 errors（失败关闭）。 */
export function parseArgs(argv) {
  const options = { flags: new Set() };
  const errors = [];
  const valueFlags = new Set([
    '--control-url', '--knowledge-url', '--app-id', '--plugin-id', '--token-env', '--subject', '--org-id', '--region-id',
    '--project-id', '--out', '--disposition', '--reason', '--keep-cases', '--keep-newest', '--case-ids', '--limit',
    '--keep-wave-cases-file', '--archive-work-id', '--interval-ms', '--timeout-ms', '--max-retries',
  ]);
  const multi = new Set(['--archive-work-id']);
  // 数字旗标：非整数/越界直接进 errors（失败关闭，绝不静默回退全量或 sleep(NaN)）。
  const numericFlags = new Map([
    ['--keep-newest', 1], ['--limit', 0], ['--interval-ms', 1], ['--max-retries', 0], ['--timeout-ms', 1],
  ]);
  let subcommand;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) {
      if (subcommand !== undefined) errors.push(`多余的子命令参数：${arg}`);
      else subcommand = arg;
      continue;
    }
    if (arg === '--help' || arg === '--apply' || arg === '--dry-run' || arg === '--include-settled-anchors') {
      options.flags.add(arg);
      continue;
    }
    if (!valueFlags.has(arg)) {
      errors.push(`未知旗标：${arg}`);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      errors.push(`旗标缺少取值：${arg}`);
      continue;
    }
    index += 1;
    if (numericFlags.has(arg)) {
      const numeric = Number(value);
      const min = numericFlags.get(arg);
      if (!Number.isInteger(numeric) || numeric < min) {
        errors.push(`旗标取值必须是 >=${min} 的整数：${arg} ${value}`);
        continue;
      }
    }
    if (multi.has(arg)) {
      options[arg] = [...(options[arg] ?? []), value];
    } else {
      options[arg] = value;
    }
  }
  return { subcommand, options, errors };
}

/** 标题 → caseId；非 kcurate 标题返回 null（不猜）。 */
export function caseIdFromTitle(title) {
  if (typeof title !== 'string' || !title.startsWith(KCURATE_TITLE_PREFIX)) return null;
  const caseId = title.slice(KCURATE_TITLE_PREFIX.length).trim();
  return caseId ? caseId : null;
}

/** 按 title 分组、组内按 createdAt 升序（同秒按 workId 稳定排序），组间按锚点 createdAt 升序。 */
export function groupWorksByTitle(works) {
  const byTitle = new Map();
  for (const work of works ?? []) {
    if (!work || typeof work.workId !== 'string' || typeof work.title !== 'string') continue;
    const list = byTitle.get(work.title) ?? [];
    list.push(work);
    byTitle.set(work.title, list);
  }
  const compare = (a, b) => (a.createdAt === b.createdAt
    ? (a.workId < b.workId ? -1 : a.workId > b.workId ? 1 : 0)
    : (a.createdAt < b.createdAt ? -1 : 1));
  const groups = [];
  for (const [title, list] of byTitle) {
    const sorted = [...list].sort(compare);
    groups.push({ title, caseId: caseIdFromTitle(title), anchor: sorted[0], works: sorted });
  }
  return groups.sort((a, b) => compare(a.anchor, b.anchor));
}

/** 归档计划：保护 PENDING/保留波次案件全部 Work；非保护组只计划重复（非锚点）；
 *  非 kcurate 前缀标题的组（caseId=null）一律不进计划（skip NON_KCURATE_TITLE，含 --include-settled-anchors
 *  与显式点名——显式点名的 appId 合规性由 runArchiveDuplicates 执行前校验兜底）；
 *  已 ARCHIVED 记 skip（幂等）；--include-settled-anchors 才把非保护组锚点入计划；
 *  extraWorkIds 显式点名的 WorkId 优先于保护/锚点规则（操作者显式意图，审计仍留 WORK_ARCHIVED），
 *  但 ALREADY_ARCHIVED/NON_KCURATE_TITLE 跳过不改判；清单外未知 WorkId 计划为 EXPLICIT（caseId=null），
 *  存在性与应用归属在执行前经 GET /api/works/:id 核验。活动 Run 检查在执行期统一做。 */
export function planArchives(works, { protectedCaseIds = new Set(), includeSettledAnchors = false, extraWorkIds = [] } = {}) {
  const archive = [];
  const skip = [];
  const seenExtra = new Set();
  const caseIdByWork = new Map();
  const groups = groupWorksByTitle(works);
  for (const group of groups) {
    for (const entry of group.works) caseIdByWork.set(entry.workId, group.caseId);
    const isKcurate = group.caseId !== null;
    const protectedGroup = isKcurate && protectedCaseIds.has(group.caseId);
    group.works.forEach((work, index) => {
      const isAnchor = index === 0;
      if (work.state === 'ARCHIVED') {
        skip.push({ workId: work.workId, caseId: group.caseId, reason: 'ALREADY_ARCHIVED' });
        return;
      }
      if (!isKcurate) {
        skip.push({ workId: work.workId, caseId: null, reason: 'NON_KCURATE_TITLE' });
        return;
      }
      if (protectedGroup) {
        skip.push({ workId: work.workId, caseId: group.caseId, reason: isAnchor ? 'PROTECTED_ANCHOR_PENDING' : 'PROTECTED_DUPLICATE_PENDING' });
        return;
      }
      if (isAnchor && !includeSettledAnchors) {
        skip.push({ workId: work.workId, caseId: group.caseId, reason: 'ANCHOR_KEEP' });
        return;
      }
      archive.push({ workId: work.workId, caseId: group.caseId, reason: isAnchor ? 'SETTLED_ANCHOR' : 'DUPLICATE' });
    });
  }
  for (const workId of extraWorkIds) {
    if (typeof workId !== 'string' || !workId.trim() || seenExtra.has(workId)) continue;
    seenExtra.add(workId);
    const knownCaseId = caseIdByWork.get(workId);
    if (knownCaseId === null) continue; // 非 kcurate 标题：保持 skip，不因显式点名改判
    const planned = archive.find((entry) => entry.workId === workId);
    if (planned) {
      planned.reason = 'EXPLICIT';
      continue;
    }
    const skipIndex = skip.findIndex((entry) => entry.workId === workId);
    if (skipIndex >= 0) {
      if (skip[skipIndex].reason === 'ALREADY_ARCHIVED') continue;
      const entry = skip.splice(skipIndex, 1)[0];
      archive.push({ ...entry, reason: 'EXPLICIT' });
      continue;
    }
    archive.push({ workId, caseId: null, reason: 'EXPLICIT', unverified: true });
  }
  return { archive, skip };
}

/** 退出码契约：aborted（参数/计划/显式点名非法）→1；有条目失败 →2；否则 0。 */
export function exitCodeForSummary(summary) {
  if (!summary || summary.aborted !== undefined) return 1;
  return summary.failed > 0 ? 2 : 0;
}

/** 处置分诊：三选一（--keep-cases / --keep-newest / --case-ids）；返回 {dispose, keep, notFound, errors}。 */
export function decideDispositionPlan(pendingRecords, { keepCases = [], keepNewest, caseIds = [] } = {}) {
  const errors = [];
  const provided = [keepCases.length > 0, keepNewest !== undefined, caseIds.length > 0].filter(Boolean).length;
  if (provided !== 1) {
    errors.push('必须且只能给一个选择口径：--keep-cases | --keep-newest | --case-ids');
    return { dispose: [], keep: pendingRecords ?? [], notFound: [], errors };
  }
  const records = [...(pendingRecords ?? [])].sort((a, b) => (a.createdAt === b.createdAt
    ? (a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : 0)
    : (a.createdAt < b.createdAt ? -1 : 1)));
  if (keepNewest !== undefined) {
    const n = Number(keepNewest);
    if (!Number.isSafeInteger(n) || n < 1) {
      errors.push('--keep-newest 必须是 >=1 的整数');
      return { dispose: [], keep: records, notFound: [], errors };
    }
    const newest = new Set([...records].sort((a, b) => (a.createdAt === b.createdAt
      ? (a.caseId > b.caseId ? -1 : a.caseId < b.caseId ? 1 : 0)
      : (a.createdAt > b.createdAt ? -1 : 1))).slice(0, n).map((record) => record.caseId));
    return {
      dispose: records.filter((record) => !newest.has(record.caseId)),
      keep: records.filter((record) => newest.has(record.caseId)),
      notFound: [],
      errors,
    };
  }
  const wanted = new Set(keepCases.length > 0 ? keepCases : caseIds);
  const found = new Set(records.map((record) => record.caseId));
  const notFound = [...wanted].filter((caseId) => !found.has(caseId));
  if (keepCases.length > 0) {
    return {
      dispose: records.filter((record) => !wanted.has(record.caseId)),
      keep: records.filter((record) => wanted.has(record.caseId)),
      notFound: notFound.filter((caseId) => !records.some((record) => record.caseId === caseId)),
      errors,
    };
  }
  return {
    dispose: records.filter((record) => wanted.has(record.caseId)),
    keep: records.filter((record) => !wanted.has(record.caseId)),
    notFound,
    errors,
  };
}

/** 处置请求体（CAS）：expectedUpdatedAt 取自刚读回的记录；主体身份走转发头，不入请求体。 */
export function buildDisposeBody({ record, disposition, reason }) {
  if (!record || typeof record.caseId !== 'string' || !record.caseId) throw new Error('DISPOSE_BODY_CASE_INVALID');
  if (!DISPOSITIONS.includes(disposition)) throw new Error('DISPOSE_BODY_DISPOSITION_INVALID');
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('DISPOSE_BODY_REASON_REQUIRED');
  const context = { pluginId: record.pluginId };
  if (typeof record.projectId === 'string' && record.projectId) context.projectId = record.projectId;
  return {
    context,
    caseId: record.caseId,
    disposition,
    reason,
    expectedUpdatedAt: record.updatedAt,
  };
}

/** 逐案读回（/learning/cases/list 带 caseId）的请求体；scope 精确匹配。 */
export function buildCaseFetchBody(record) {
  const context = { pluginId: record.pluginId };
  if (typeof record.projectId === 'string' && record.projectId) context.projectId = record.projectId;
  return { context, caseId: record.caseId };
}

/** operator 转发头（header 通道，packages/platform-knowledge/src/http.ts:32-64 的合同）；token 只进 Authorization。 */
export function buildOperatorHeaders({ token, subject, org, region, kind = 'operator' }) {
  if (typeof token !== 'string' || !token.trim()) throw new Error('TOKEN_MISSING');
  if (typeof subject !== 'string' || !subject.trim()) throw new Error('SUBJECT_MISSING');
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
    'x-dsh-subject': subject,
    'x-dsh-kind': kind,
    'x-dsh-org': org,
    'x-dsh-region': region,
  };
}

export function workArchivePath(workId) {
  if (typeof workId !== 'string' || !workId.trim()) throw new Error('WORK_ID_INVALID');
  return `/api/works/${encodeURIComponent(workId)}/archive`;
}

/** 个案导出投影：只留标识、状态与时间戳；sourceEvent 只留 eventId 与语义键名，不含正文。 */
export function redactCaseForExport(record) {
  if (!record) return null;
  const semantics = record.sourceEvent?.semantics;
  return {
    caseId: record.caseId,
    pluginId: record.pluginId,
    projectId: record.projectId ?? null,
    hypothesisKey: record.hypothesisKey,
    category: record.category ?? null,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    sourceEventId: typeof record.sourceEvent?.eventId === 'string' ? record.sourceEvent.eventId : null,
    semanticsKeys: semantics && typeof semantics === 'object' ? Object.keys(semantics).sort() : [],
  };
}

export function workExportProjection(work) {
  return {
    workId: work.workId,
    title: work.title,
    caseId: caseIdFromTitle(work.title),
    projectId: work.projectId,
    appId: work.appId,
    appVersion: work.appVersion,
    state: work.state,
    createdBy: work.createdBy,
    createdAt: work.createdAt,
    updatedAt: work.updatedAt,
    revision: work.revision ?? null,
  };
}

const sleep = (ms) => new Promise((resolveSleep) => { setTimeout(resolveSleep, ms); });

// ---------- HTTP 客户端 ----------

export class HttpCallError extends Error {
  constructor(message, { status, code, endpoint } = {}) {
    super(message);
    this.name = 'HttpCallError';
    this.status = status;
    this.code = code;
    this.endpoint = endpoint;
  }
}

/** 最小请求面：control 走 /api（本地开发身份由服务端 developmentDouble 提供，api-cli.ts:229-241），
 *  knowledge 走根路由（{ok,result} 信封，http.ts:1719-1723）。fetchImpl 注入便于测试。 */
export function createClient({ controlUrl, knowledgeUrl, headers, fetchImpl = globalThis.fetch, timeoutMs = 15000 }) {
  const call = async (base, path, { method = 'GET', body, auth } = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(`${base.replace(/\/+$/, '')}${path}`, {
        method,
        headers: auth ? headers : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      throw new HttpCallError(`NETWORK_${method}:${path}:${error instanceof Error ? error.message : 'UNKNOWN'}`, { endpoint: path });
    } finally {
      clearTimeout(timer);
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (response.status === 401 || response.status === 403) {
      const code = payload?.error ?? payload?.code ?? 'AUTH';
      throw new HttpCallError(`AUTH_FAILED:${response.status}:${code}`, { status: response.status, code, endpoint: path });
    }
    return { status: response.status, payload };
  };
  return {
    controlGet: async (path) => {
      const { status, payload } = await call(controlUrl, path, { method: 'GET' });
      if (status !== 200 || payload === null || typeof payload !== 'object') {
        throw new HttpCallError(`CONTROL_HTTP_${status}:${path}`, { status, endpoint: path });
      }
      return payload;
    },
    controlPost: async (path, body) => {
      const { status, payload } = await call(controlUrl, path, { method: 'POST', body });
      if (status !== 200 || payload === null || typeof payload !== 'object') {
        throw new HttpCallError(`CONTROL_HTTP_${status}:${path}`, { status, endpoint: path });
      }
      return payload;
    },
    knowledgePost: async (path, body) => {
      const { status, payload } = await call(knowledgeUrl, path, { method: 'POST', body, auth: true });
      if (payload === null || typeof payload !== 'object') {
        throw new HttpCallError(`KNOWLEDGE_HTTP_${status}:${path}`, { status, endpoint: path });
      }
      if (payload.ok !== true) {
        throw new HttpCallError(`KNOWLEDGE_ERROR:${payload.error ?? 'UNKNOWN'}`, { status, code: payload.error, endpoint: path });
      }
      return payload.result;
    },
  };
}

/** 有限重试：网络错误与 5xx/429 可重试；4xx 业务码不重试（CAS 由调用方重取处理）。
 *  不可重试的错误原样上抛（保留 status/code，401/403 认证中止依赖它）。 */
async function withRetries(fn, { maxRetries = 3, intervalMs = 300, label } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const retryable = error instanceof HttpCallError
        ? (error.status === undefined || error.status >= 500 || error.status === 429)
        : true;
      if (!retryable) throw error;
      if (attempt === maxRetries) break;
      await sleep(intervalMs * (attempt + 1));
    }
  }
  throw new HttpCallError(`RETRY_EXHAUSTED:${label ?? 'call'}:${lastError instanceof Error ? lastError.message : 'UNKNOWN'}`, {
    endpoint: lastError instanceof HttpCallError ? lastError.endpoint : undefined,
  });
}

// ---------- 数据读取（只读） ----------

/** kcurate Works 全量（offset 翻页，listWorks limit 上限 100，service.ts:6966-6973）。 */
export async function listKcurateWorks(client, appId) {
  const items = [];
  let offset = 0;
  let total = null;
  for (;;) {
    const page = await withRetries(() => client.controlGet(
      `/api/works?appId=${encodeURIComponent(appId)}&limit=${CONTROL_PAGE_LIMIT}&offset=${offset}`,
    ), { label: `list-works@${offset}` });
    if (!Array.isArray(page.items)) throw new Error('WORK_LIST_SHAPE_INVALID');
    items.push(...page.items);
    total = typeof page.total === 'number' ? page.total : total;
    if (page.items.length < CONTROL_PAGE_LIMIT || (total !== null && items.length >= total)) break;
    offset += page.items.length;
  }
  return { items, total: total ?? items.length };
}

/** PENDING 个案清单：给定 projectId（来自 --project-id 或 deployment 作用域）时只列该项目
 *  （服务端项目授权闸要求 context.projectId，缺失即 403）；未给时退回 projects 聚合 +
 *  无项目桶枚举（要求授权回调允许缺 projectId 的聚合读取）。
 *  每桶单页上限 200（learningCasesList 钳制，learning.ts:165），触顶置 capped=true 提示分批。 */
export async function listPendingCases(client, { pluginId, status = 'PENDING', projectId } = {}) {
  let buckets;
  const projects = [];
  if (typeof projectId === 'string' && projectId) {
    buckets = [projectId];
  } else {
    const rows = await withRetries(() => client.knowledgePost('/learning/cases/projects', {
      context: { pluginId }, ...(status !== undefined ? { status } : {}),
    }), { label: 'case-projects' });
    if (!Array.isArray(rows)) throw new Error('CASE_PROJECTS_SHAPE_INVALID');
    projects.push(...rows);
    buckets = [...projects.map((row) => row.projectId), PROJECTLESS_BUCKET];
  }
  const items = [];
  const cappedBuckets = [];
  const overCap = [];
  for (const bucketProjectId of buckets) {
    const context = bucketProjectId === PROJECTLESS_BUCKET ? { pluginId } : { pluginId, projectId: bucketProjectId };
    const records = await withRetries(() => client.knowledgePost('/learning/cases/list', {
      context, status, limit: LEARNING_PAGE_LIMIT,
    }), { label: `case-list:${bucketProjectId}` });
    if (!Array.isArray(records)) throw new Error('CASE_LIST_SHAPE_INVALID');
    if (records.length >= LEARNING_PAGE_LIMIT) cappedBuckets.push(bucketProjectId);
    items.push(...records);
  }
  for (const row of projects) {
    if (row.total > LEARNING_PAGE_LIMIT) overCap.push({ projectId: row.projectId, total: row.total });
  }
  return { items, projects, cappedBuckets, overCap };
}

// ---------- 子命令 ----------

export async function runExportBackup(client, options) {
  const outDir = resolve(options.out ?? DEFAULT_OUT_DIR);
  const works = await listKcurateWorks(client, options.appId);
  const pending = await listPendingCases(client, {
    pluginId: options.pluginId, status: 'PENDING', projectId: options.projectId,
  });
  const outbox = await withRetries(() => client.controlGet('/api/learning/capture-outbox'), { label: 'capture-outbox' });
  const counts = outbox.counts ?? {};
  mkdirSync(outDir, { recursive: true });
  const exportedAt = new Date().toISOString();
  const files = {
    'works.json': { exportedAt, appId: options.appId, total: works.total, items: works.items.map(workExportProjection) },
    'pending-cases.json': {
      exportedAt,
      pluginId: options.pluginId,
      projectId: options.projectId ?? null,
      total: pending.items.length,
      cappedBuckets: pending.cappedBuckets,
      overCap: pending.overCap,
      items: pending.items.map(redactCaseForExport),
    },
    'outbox.json': { exportedAt, counts, deadCount: counts.DEAD ?? counts.dead ?? 0 },
  };
  for (const [name, payload] of Object.entries(files)) {
    writeFileSync(resolve(outDir, name), `${JSON.stringify(payload, null, 2)}\n`);
  }
  return {
    mode: options.apply === true ? 'apply' : 'dry-run',
    outDir,
    scope: projectScopeSummary(options),
    worksTotal: works.total,
    worksByState: countBy(works.items, (entry) => entry.state),
    duplicateTitles: countDuplicateTitles(works.items),
    pendingCases: pending.items.length,
    pendingCappedBuckets: pending.cappedBuckets,
    outboxCounts: counts,
    files: Object.keys(files).map((name) => resolve(outDir, name)),
  };
}

export async function runDisposeCases(client, options) {
  const keepCases = typeof options['--keep-cases'] === 'string' ? options['--keep-cases'].split(',').map((id) => id.trim()).filter(Boolean) : [];
  const caseIds = typeof options['--case-ids'] === 'string' ? readCaseIdFile(options['--case-ids']) : [];
  const keepNewest = options['--keep-newest'] !== undefined ? Number(options['--keep-newest']) : undefined;
  const argErrors = [];
  if (!DISPOSITIONS.includes(options.disposition)) argErrors.push(`--disposition 必须是 ${DISPOSITIONS.join('|')}`);
  if (typeof options.reason !== 'string' || !options.reason.trim()) argErrors.push('--reason 必填（处置留台账）');
  if (argErrors.length > 0) {
    return {
      mode: options.apply === true ? 'apply' : 'dry-run',
      disposition: options.disposition,
      aborted: 'ARGS_INVALID',
      errors: argErrors,
    };
  }
  const pending = await listPendingCases(client, {
    pluginId: options.pluginId, status: 'PENDING', projectId: options.projectId,
  });
  const plan = decideDispositionPlan(pending.items, { keepCases, keepNewest, caseIds });
  const limit = options['--limit'] !== undefined ? Number(options['--limit']) : Infinity;
  const targets = plan.dispose.slice(0, Number.isSafeInteger(limit) && limit >= 0 ? limit : plan.dispose.length);
  const summary = {
    mode: options.apply === true ? 'apply' : 'dry-run',
    disposition: options.disposition,
    scope: projectScopeSummary(options),
    pendingTotal: pending.items.length,
    planned: targets.length,
    keep: plan.keep.length,
    notFound: plan.notFound,
    cappedBuckets: pending.cappedBuckets,
    success: 0,
    alreadySettled: 0,
    failed: 0,
    failures: [],
    planSample: targets.slice(0, 10).map((record) => record.caseId),
    errors: plan.errors,
  };
  if (plan.errors.length > 0) return { ...summary, failed: summary.failed, aborted: 'PLAN_INVALID' };
  if (options.apply !== true) return summary;
  const intervalMs = Number(options['--interval-ms'] ?? 300);
  const maxRetries = Number(options['--max-retries'] ?? 3);
  for (const target of targets) {
    let record;
    try {
      record = await withRetries(() => client.knowledgePost('/learning/cases/list', buildCaseFetchBody(target)),
        { maxRetries, intervalMs, label: `case-get:${target.caseId}` });
      const rows = Array.isArray(record) ? record : [];
      if (rows.length === 0) {
        summary.failed += 1;
        summary.failures.push({ caseId: target.caseId, code: 'LEARNING_CASE_NOT_FOUND' });
        continue;
      }
      const current = rows[0];
      if (current.status !== 'PENDING') {
        summary.alreadySettled += 1;
        continue;
      }
      const body = buildDisposeBody({ record: current, disposition: options.disposition, reason: options.reason });
      try {
        await withRetries(() => client.knowledgePost('/learning/cases/dispose', body),
          { maxRetries, intervalMs, label: `dispose:${target.caseId}` });
        summary.success += 1;
      } catch (error) {
        if (await handleDisposeFailure(error, { client, target, summary, options, maxRetries, intervalMs })) continue;
      }
    } catch (error) {
      if (isAuthError(error)) throw error;
      summary.failed += 1;
      summary.failures.push({ caseId: target.caseId, code: error instanceof HttpCallError ? error.code ?? error.message : 'UNKNOWN' });
    }
    await sleep(intervalMs);
  }
  return summary;
}

/** 处置失败的 CAS 处理：LEARNING_CASE_STALE 重取一次重试；其余记失败；认证错误上抛。返回 true 表示已消化。 */
async function handleDisposeFailure(error, { client, target, summary, options, maxRetries, intervalMs }) {
  if (isAuthError(error)) throw error;
  const code = error instanceof HttpCallError ? error.code : undefined;
  if (code !== 'LEARNING_CASE_STALE') {
    summary.failed += 1;
    summary.failures.push({ caseId: target.caseId, code: code ?? 'UNKNOWN' });
    return true;
  }
  const fresh = await withRetries(() => client.knowledgePost('/learning/cases/list', buildCaseFetchBody(target)),
    { maxRetries, intervalMs, label: `case-refetch:${target.caseId}` });
  const rows = Array.isArray(fresh) ? fresh : [];
  const current = rows[0];
  if (!current) {
    summary.failed += 1;
    summary.failures.push({ caseId: target.caseId, code: 'LEARNING_CASE_NOT_FOUND_ON_STALE' });
    return true;
  }
  if (current.status === options.disposition) {
    summary.alreadySettled += 1;
    return true;
  }
  if (current.status !== 'PENDING') {
    summary.failed += 1;
    summary.failures.push({ caseId: target.caseId, code: `STATUS_${current.status}` });
    return true;
  }
  const body = buildDisposeBody({ record: current, disposition: options.disposition, reason: options.reason });
  try {
    await withRetries(() => client.knowledgePost('/learning/cases/dispose', body),
      { maxRetries: 0, intervalMs, label: `dispose-retry:${target.caseId}` });
    summary.success += 1;
    return true;
  } catch (retryError) {
    if (isAuthError(retryError)) throw retryError;
    summary.failed += 1;
    summary.failures.push({ caseId: target.caseId, code: retryError instanceof HttpCallError ? retryError.code ?? retryError.message : 'UNKNOWN' });
    return true;
  }
}

export async function runArchiveDuplicates(client, options) {
  const works = await listKcurateWorks(client, options.appId);
  const pending = await listPendingCases(client, {
    pluginId: options.pluginId, status: 'PENDING', projectId: options.projectId,
  });
  const keepWave = typeof options['--keep-wave-cases-file'] === 'string' ? readCaseIdFile(options['--keep-wave-cases-file']) : [];
  const protectedCaseIds = new Set([...pending.items.map((record) => record.caseId), ...keepWave]);
  const extraWorkIds = Array.isArray(options['--archive-work-id']) ? options['--archive-work-id'] : [];
  const plan = planArchives(works.items, {
    protectedCaseIds,
    includeSettledAnchors: options.flags.has('--include-settled-anchors'),
    extraWorkIds,
  });
  const intervalMs = Number(options['--interval-ms'] ?? 300);
  const maxRetries = Number(options['--max-retries'] ?? 3);
  // CR-04 显式点名核验：清单内 kcurate Work 直接标注；清单外/非 kcurate 逐个 GET 核验
  // 存在性与应用归属；apply 模式任一不合规即中止（写零条），dry-run 仅标注。
  const explicitChecks = [];
  const explicitFailures = [];
  for (const workId of extraWorkIds) {
    if (typeof workId !== 'string' || !workId.trim()) continue;
    const planned = plan.archive.find((entry) => entry.workId === workId);
    const skipped = plan.skip.find((entry) => entry.workId === workId);
    if (skipped && skipped.reason === 'NON_KCURATE_TITLE') {
      explicitFailures.push({ workId, code: 'EXPLICIT_NOT_KCURATE' });
      continue;
    }
    if (planned && planned.caseId !== null) {
      explicitChecks.push({ workId, caseId: planned.caseId, kcurate: true });
      continue;
    }
    try {
      const work = await withRetries(() => client.controlGet(`/api/works/${encodeURIComponent(workId)}`),
        { maxRetries, intervalMs, label: `work-get:${workId}` });
      const kcurate = work.appId === options.appId && caseIdFromTitle(work.title) !== null;
      explicitChecks.push({ workId, appId: work.appId, kcurate });
      if (!kcurate) explicitFailures.push({ workId, code: 'EXPLICIT_APP_MISMATCH' });
    } catch (error) {
      if (isAuthError(error)) throw error;
      explicitChecks.push({ workId, error: error instanceof HttpCallError ? error.message : 'UNKNOWN' });
      explicitFailures.push({ workId, code: 'EXPLICIT_NOT_FOUND' });
    }
    await sleep(intervalMs);
  }
  const summary = {
    mode: options.apply === true ? 'apply' : 'dry-run',
    worksTotal: works.total,
    scope: projectScopeSummary(options),
    duplicateTitles: countDuplicateTitles(works.items),
    protectedPendingCases: protectedCaseIds.size,
    plannedArchive: plan.archive.length,
    skipped: plan.skip.length,
    skipReasons: countBy(plan.skip, (entry) => entry.reason),
    explicitChecks,
    explicitFailures,
    planSample: plan.archive.slice(0, 10).map((entry) => entry.workId),
    archived: 0,
    alreadyArchived: 0,
    activeRunSkipped: 0,
    failed: 0,
    failures: [],
  };
  if (explicitFailures.length > 0 && options.apply === true) {
    return { ...summary, aborted: 'EXPLICIT_INVALID' };
  }
  if (options.apply !== true) return summary;
  for (const entry of plan.archive) {
    const path = workArchivePath(entry.workId);
    try {
      const runsPage = await withRetries(() => client.controlGet(
        `/api/works/${encodeURIComponent(entry.workId)}/runs?limit=${CONTROL_PAGE_LIMIT}`,
      ), { maxRetries, intervalMs, label: `runs:${entry.workId}` });
      const active = (Array.isArray(runsPage.items) ? runsPage.items : [])
        .find((run) => ACTIVE_RUN_STATES.includes(run.state) && !run.reconciledAt);
      if (active) {
        summary.activeRunSkipped += 1;
        await sleep(intervalMs);
        continue;
      }
      await withRetries(() => client.controlPost(path, {}), { maxRetries, intervalMs, label: `archive:${entry.workId}` });
      summary.archived += 1;
    } catch (error) {
      if (isAuthError(error)) throw error;
      const code = error instanceof HttpCallError ? error.message : 'UNKNOWN';
      summary.failed += 1;
      summary.failures.push({ workId: entry.workId, code });
    }
    await sleep(intervalMs);
  }
  return summary;
}

export async function runVerify(client, options) {
  const works = await listKcurateWorks(client, options.appId);
  const groups = groupWorksByTitle(works.items);
  const caseCounts = {};
  const capped = [];
  for (const status of LEARNING_STATUSES) {
    const bucket = await listPendingCases(client, {
      pluginId: options.pluginId, status, projectId: options.projectId,
    });
    caseCounts[status] = bucket.items.length;
    if (bucket.cappedBuckets.length > 0 || bucket.overCap.length > 0) capped.push({ status, cappedBuckets: bucket.cappedBuckets, overCap: bucket.overCap });
  }
  const outbox = await withRetries(() => client.controlGet('/api/learning/capture-outbox'), { label: 'capture-outbox' });
  const counts = outbox.counts ?? {};
  return {
    worksTotal: works.total,
    scope: projectScopeSummary(options),
    worksByState: countBy(works.items, (work) => work.state),
    titles: groups.length,
    titlesWithDuplicates: groups.filter((group) => group.works.length > 1).length,
    maxWorksPerTitle: groups.reduce((max, group) => Math.max(max, group.works.length), 0),
    learningCasesByStatus: caseCounts,
    listingCapWarnings: capped,
    outboxCounts: counts,
    outboxDead: counts.DEAD ?? counts.dead ?? 0,
  };
}

// ---------- 辅助 ----------

function countBy(items, keyOf) {
  const counts = {};
  for (const item of items ?? []) {
    const key = String(keyOf(item));
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** summary 中的作用域回显（可审计；只含标识，不含凭据）。 */
function projectScopeSummary(options) {
  return {
    pluginId: options.pluginId,
    projectId: options.projectId ?? null,
    org: options.org,
    region: options.region,
    projectIdSource: options.projectIdSource ?? 'explicit-or-default',
  };
}

function countDuplicateTitles(works) {
  return groupWorksByTitle(works).filter((group) => group.works.length > 1).length;
}

function readCaseIdFile(filePath) {
  const text = readFileSync(resolve(filePath), 'utf8').replace(/^\uFEFF/, '');
  return text.split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter((line) => line.length > 0);
}

function isAuthError(error) {
  return error instanceof HttpCallError && (error.status === 401 || error.status === 403);
}

// ---------- CLI 入口 ----------

export function printHelp() {
  return [
    'kcurate 存量维护脚本（默认 dry-run；所有写接口必须 --apply 才执行）',
    '',
    '子命令:',
    '  export-backup [--out <dir>]                          只读导出 Works/PENDING 个案摘要/outbox 计数',
    '  dispose-cases --disposition NO_REUSABLE|PENDING|CONFLICT --reason <text>',
    '                (--keep-cases <id,...> | --keep-newest <n> | --case-ids <file>)',
    '                [--dry-run] [--limit <n>] [--apply]     按 CAS 逐个处置 PENDING 个案',
    '  archive-duplicate-works [--keep-wave-cases-file <file>] [--include-settled-anchors]',
    '                [--archive-work-id <id>]... [--dry-run] [--apply]',
    '                                                        按标题分组归档重复 kcurate Works',
    '  verify                                               只读输出验收计数',
    '',
    '通用选项:',
    '  --control-url <url>     默认 http://127.0.0.1:3096',
    '  --knowledge-url <url>   默认 http://127.0.0.1:3098（路由在根路径，无 /api 前缀）',
    '  --app-id <id>           默认 ec.platform.knowledge-curation',
    '  --plugin-id <id>        学习个案插件范围，默认取 deployment.json knowledgeCuration.scopes[0].pluginId，否则 dm-dvp',
    '  --project-id <id>       学习个案项目作用域，默认取 scopes[0].projectId；/learning/* 的 body.context 必带，缺失会 403',
    '  --org-id / --region-id  转发头租户（x-dsh-org/x-dsh-region），默认取 scopes[0].orgId/region，否则 default/default',
    '  --token-env <name>      知识服务凭据环境变量名，默认 DSH_KNOWLEDGE_OPERATOR_TOKEN（只从 env 读，缺则失败，不打印）',
    '  --subject <subject>     转发头主体（x-dsh-subject），默认 env PLATFORM_DEV_ACCOUNT 或 operator:local-workbench',
    '  --interval-ms <n>       写请求间隔，默认 300',
    '  --max-retries <n>       网络/5xx 有限重试次数，默认 3',
    '  --timeout-ms <n>        单请求超时，默认 15000',
    '',
    '退出码: 0 成功/dry-run；1 用法/参数/计划/显式点名非法或配置错误；2 部分条目失败；3 认证失败（401/403）。',
  ].join('\n');
}

function baseOptions(options) {
  return {
    appId: options['--app-id'] ?? KCURATE_APP_ID,
    pluginId: options['--plugin-id'],
    projectId: options['--project-id'],
    org: options['--org-id'],
    region: options['--region-id'],
    out: options['--out'],
    reason: options['--reason'],
    disposition: options['--disposition'],
    apply: options.flags.has('--apply'),
    '--keep-cases': options['--keep-cases'],
    '--keep-newest': options['--keep-newest'],
    '--case-ids': options['--case-ids'],
    '--limit': options['--limit'],
    '--keep-wave-cases-file': options['--keep-wave-cases-file'],
    '--archive-work-id': options['--archive-work-id'],
    '--interval-ms': options['--interval-ms'],
    '--max-retries': options['--max-retries'],
    flags: options.flags,
  };
}

export async function main(argv) {  const { subcommand, options, errors } = parseArgs(argv);
  if (options.flags.has('--help')) {
    console.log(printHelp());
    return 0;
  }
  if (subcommand === undefined || errors.length > 0) {
    if (errors.length > 0) for (const message of errors) console.error(message);
    console.error(printHelp());
    return 1;
  }
  const controlUrl = options['--control-url'] ?? DEFAULT_CONTROL_URL;
  const knowledgeUrl = options['--knowledge-url'] ?? DEFAULT_KNOWLEDGE_URL;
  const tokenEnv = options['--token-env'] ?? DEFAULT_TOKEN_ENV;
  const token = process.env[tokenEnv];
  if (!token || !token.trim()) {
    console.error(`TOKEN_ENV_MISSING:${tokenEnv} 未设置；知识服务凭据只从环境变量读取，绝不接受命令行明文。`);
    return 1;
  }
  const subject = options['--subject'] ?? process.env.PLATFORM_DEV_ACCOUNT ?? DEFAULT_SUBJECT;
  // 作用域解析：CLI 显式 > deployment.json config.knowledgeCuration.scopes[0] > 兜底默认。
  // /learning/* 的 body.context 与 x-dsh-org/x-dsh-region 必须与授权作用域一致，否则 403。
  const scope = resolveDefaultScope();
  const pluginId = options['--plugin-id'] ?? scope.pluginId ?? DEFAULT_PLUGIN_ID;
  const projectId = options['--project-id'] ?? scope.projectId;
  const org = options['--org-id'] ?? scope.orgId ?? 'default';
  const region = options['--region-id'] ?? scope.regionId ?? 'default';
  const projectIdSource = options['--project-id'] !== undefined ? 'cli' : (scope.projectId !== undefined ? 'deployment' : 'none');
  options['--plugin-id'] = pluginId;
  options['--project-id'] = projectId;
  const base = baseOptions(options);
  base.projectId = projectId;
  base.org = org;
  base.region = region;
  base.projectIdSource = projectIdSource;
  if ((subcommand === 'dispose-cases' || subcommand === 'archive-duplicate-works') && base.apply && options.flags.has('--dry-run')) {
    console.error('APPLY_DRY_RUN_CONFLICT: --apply 与 --dry-run 互斥。');
    return 1;
  }
  const client = createClient({
    controlUrl,
    knowledgeUrl,
    headers: buildOperatorHeaders({
      token,
      subject,
      org,
      region,
    }),
    timeoutMs: Number(options['--timeout-ms'] ?? 15000),
  });
  let summary;
  try {
    if (subcommand === 'export-backup') summary = await runExportBackup(client, base);
    else if (subcommand === 'dispose-cases') summary = await runDisposeCases(client, base);
    else if (subcommand === 'archive-duplicate-works') summary = await runArchiveDuplicates(client, base);
    else if (subcommand === 'verify') summary = await runVerify(client, base);
    else {
      console.error(`未知子命令：${subcommand}`);
      console.error(printHelp());
      return 1;
    }
  } catch (error) {
    if (isAuthError(error)) {
      console.error(`AUTH_ABORT:${error.message}；请核对 ${tokenEnv} 是否为有效的知识服务操作者凭据（401/403，不继续后续操作）。`);
      return 3;
    }
    console.error(`FAILED:${error instanceof Error ? error.message : 'UNKNOWN'}`);
    return 1;
  }
  console.log(JSON.stringify(summary, null, 2));
  return exitCodeForSummary(summary);
}

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (error) => {
    console.error(`CRASHED:${error instanceof Error ? error.message : 'UNKNOWN'}`);
    process.exitCode = 1;
  });
}
