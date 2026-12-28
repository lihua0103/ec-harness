/** (i) Run 知识绑定随单投递——执行端与对话路径同源解析。
 *
 *  worker 宿主的控制存储是刻意分离的（worker-home）：其本地 getRun 查不到权威控制面里的 Run，
 *  快照解析器（setRunSnapshotResolver）本地未命中 → KNOWLEDGE_RUN_BINDING_UNAVAILABLE——
 *  对话路径（web 宿主同进程可见权威 Run）正常、执行端全挂，即缺陷 i。
 *
 *  修法走既有 per-run patches 通道（与 model-route.patch.yml 同机制）：
 *  dispatch 时把本 Run 的知识绑定（只含标识与摘要，无知识正文）写进 job 目录的
 *  knowledge-binding.json，并生成 cordis patch（ec-platform-knowledge.runBindingFile=<路径>，
 *  即 worker profile 中真实存在、承载快照解析器的 bundle）交给 worker 宿主——快照解析器
 *  本地未命中时同步读该文件还原绑定（中心引用优先，仅历史无身份文件使用内嵌快照）。
 *
 *  失败关闭：文件缺失/损坏/形状不符 → undefined → KNOWLEDGE_RUN_BINDING_UNAVAILABLE，
 *  绝不静默造快照。FR-004 OFF 臂的 run.knowledge.records 恒空——文件照写，快照如实为空。 */
import { readFileSync } from 'node:fs';
import { PlatformError } from './registry.js';
import type { KnowledgeExcerpt, RunRecord } from './store.js';
import { clinicalRoleContextOf, type KnowledgeBindingRunSource } from './clinical-role-context.js';
export type { KnowledgeBindingRunSource };
import { runBindingIdentity, type RunBindingIdentity, type RunBindingResolution, type KnowledgeBindingRecord } from '@ec-clinical/platform-knowledge/binding';
import { parseRunBindingFile, resolveRunBindingFile as resolveWorkerBinding } from '@ec-clinical/platform-knowledge/run-binding-file';
import { roleKnowledgeTopics } from '@ec-clinical/platform-knowledge/role-cards';

/** 本 Run 生效岗位的知识镜头主题并集：计划选角结果（plan.clinicalRoles.matches）+ 队形步骤岗位
 *  （context.formation.roleId）。岗位经验不只有角色卡的静态派生——已学习并激活的经验按本岗镜头主题
 *  优先进入派发摘要（2026-12-27）；只影响排序，不扩大来源集合（仍只在固定绑定内、仍经卫生过滤）。 */
export function runRoleKnowledgeTopics(record: { plan?: unknown; context?: unknown }): string[] {
  const plan = record.plan as { clinicalRoles?: { matches?: Array<{ id?: unknown }> } } | undefined;
  const context = record.context as { formation?: { roleId?: unknown } } | undefined;
  const roleIds = new Set<string>();
  for (const match of plan?.clinicalRoles?.matches ?? []) {
    if (match && typeof match.id === 'string' && match.id) roleIds.add(match.id);
  }
  const formationRole = context?.formation?.roleId;
  if (typeof formationRole === 'string' && formationRole) roleIds.add(formationRole);
  return [...new Set([...roleIds].flatMap((roleId) => [...roleKnowledgeTopics(roleId)]))];
}

/** worker profile 中实际存在、且承载 Run 快照解析器的知识 bundle id。
 *  per-run patch 必须指向真实存在的实体——历史上写死 `ec-platform-control`，但 worker profile
 *  刻意保持最小 bundle 集（不含 platform-control），patch 指向空目标被 loader 跳过，
 *  runBindingFile 从未生效。解析器实际住在 `ec-platform-knowledge`，patch 目标必须是它。 */
export const KNOWLEDGE_BUNDLE_ID = 'ec-platform-knowledge';

/** Run 的临床岗位：随单投递给 Worker，学习个案按真实岗位归属；非临床角色不带 */
export interface KnowledgeBindingRole { roleId: string; roleVersion?: string }

/** 绑定文件封闭形状：只含标识与摘要（KA 纪律：不把知识正文/运行产物内容复制进投递通道）。
 *  `expiresAt` 为知识绑定的 `validUntil`（REG-05）：执行端解析器据此拒绝过期/撤回后的旧快照。 */
export interface KnowledgeBindingFile extends Partial<RunBindingIdentity> {
  bindingMode?: 'service';
  runId: string;
  context: { pluginId: string; projectId?: string; orgId?: string; region?: string; scenario?: string; edc?: string; locale?: string };
  /** Run 的临床岗位：随单投递给 Worker，学习个案按真实岗位归属；非临床角色不带 */
  role?: KnowledgeBindingRole;
  snapshotDigest: string;
  records: Array<{ knowledgeId: string; revision: number; contentDigest: string }>;
  inputManifest?: RunRecord['inputManifest'];
  expiresAt?: string;
}

/** 本地对话与异地 Worker 逐键恢复同一份绑定；绝不混入另行推断的 Run 场景。 */
export function frozenKnowledgeContext(knowledge: NonNullable<RunRecord['knowledge']>): KnowledgeBindingFile['context'] {
  return {
    pluginId: knowledge.pluginId,
    ...(knowledge.projectId !== undefined ? { projectId: knowledge.projectId } : {}),
    ...(knowledge.orgId !== undefined ? { orgId: knowledge.orgId } : {}),
    ...(knowledge.region !== undefined ? { region: knowledge.region } : {}),
    ...(knowledge.scenario !== undefined ? { scenario: knowledge.scenario } : {}),
    ...(knowledge.edc !== undefined ? { edc: knowledge.edc } : {}),
    ...(knowledge.locale !== undefined ? { locale: knowledge.locale } : {}),
  };
}

function projectRunKnowledge(run: KnowledgeBindingRunSource): KnowledgeBindingFile | undefined {
  const knowledge = run.knowledge as (NonNullable<RunRecord['knowledge']> & { validUntil?: unknown }) | undefined;
  if (!knowledge || typeof knowledge.pluginId !== 'string' || !knowledge.pluginId) return undefined;
  let identity;
  try { identity = runBindingIdentity(knowledge); }
  catch { throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', '中心绑定身份不完整'); }
  const expiresAt = typeof knowledge.validUntil === 'string' && knowledge.validUntil ? knowledge.validUntil : undefined;
  const role = clinicalRoleContextOf(run);
  // EL-08/CR01：绑定传递岗位字段的兼容校验——roleId 必须非空字符串、roleVersion 缺省或非空
  // 字符串；形状不符按绑定无效失败关闭（RUN_KNOWLEDGE_BINDING_INVALID），绝不把畸形 role
  // 透传给 Worker/服务端收窄。
  if (!bindingRoleShapeValid(role))
    throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', '绑定岗位字段形状非法');
  const file: KnowledgeBindingFile = {
    runId: run.runId,
    ...(identity ? { bindingMode: 'service', ...identity } : {}),
    context: frozenKnowledgeContext(knowledge),
    ...(role.roleId !== undefined
      ? { role: { roleId: role.roleId, ...(role.roleVersion !== undefined ? { roleVersion: role.roleVersion } : {}) } }
      : {}),
    snapshotDigest: knowledge.snapshotDigest,
    records: (knowledge.records ?? []).map((entry) => ({
      knowledgeId: entry.knowledgeId,
      revision: entry.revision,
      contentDigest: entry.contentDigest,
    })),
    ...(run.inputManifest !== undefined ? { inputManifest: run.inputManifest } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
  if (identity && !parseRunBindingFile(file, run.runId, true))
    throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', '绑定已过期或缺少必要的投递字段');
  return file;
}

/** dispatch 时生成绑定工件：run 未绑定知识（run.knowledge 缺席）返回 undefined（不写文件、
 *  不出 patch——绑定不可用是如实语义）；已绑定则返回文件对象与 per-run patch yml。
 *  patch 的 target id 由 `bundleId` 决定（缺省 = worker profile 中真实存在的知识 bundle），
 *  调用方应传入与实际 profile 一致的 id；不一致即 patch 指向空目标、绑定不生效。 */
export function knowledgeBindingArtifact(
  run: KnowledgeBindingRunSource,
  bindingPath: string,
  bundleId: string = KNOWLEDGE_BUNDLE_ID,
): { file: KnowledgeBindingFile; patchYaml: string } | undefined {
  const file = projectRunKnowledge(run);
  if (!file) return undefined;
  // 显式配置了 target 却与 profile 实际 bundle 不一致 → 可诊断错误（不静默产出空目标 patch）。
  if (bundleId !== KNOWLEDGE_BUNDLE_ID) {
    throw new PlatformError(
      'KNOWLEDGE_BINDING_TARGET_MISMATCH',
      `patch target=${bundleId}, profile bundle=${KNOWLEDGE_BUNDLE_ID}`,
    );
  }
  // JSON.stringify 产出的是合法 YAML 流标量（双引号转义），路径含反斜杠/空格安全。
  const patchYaml = `- id: ${KNOWLEDGE_BUNDLE_ID}\n  config:\n    runBindingFile: ${JSON.stringify(bindingPath)}\n`;
  return { file, patchYaml };
}

/** 只读本地权威 Run，中心绑定须与同一 Run 当前有效的登记相符。
 *  KNW-12 口径（service.assertDispatchKnowledge 同源）：登记表以 org/region 为必填列，只对
 *  企业作用域绑定核对权威台账，无登记/不符/查询失败一律 undefined（失败关闭）。本地（无
 *  企业范围）绑定不经要求 org/region 齐备的 worker 投递文件口——bind 时已按 D14 校验的
 *  冻结记录即权威，按旧契约还原内嵌快照形状：EMPTY_PINNED 即 records 为空，不编造 records。 */
export function resolveRunKnowledge(
  run: Pick<RunRecord, 'runId' | 'knowledge' | 'inputManifest'>,
  lookup: (runId: string) => KnowledgeBindingRecord | undefined,
): RunBindingResolution | undefined {
  const knowledge = run.knowledge as (NonNullable<RunRecord['knowledge']> & { validUntil?: unknown }) | undefined;
  if (!knowledge || typeof knowledge.pluginId !== 'string' || !knowledge.pluginId) return undefined;
  let identity;
  try { identity = runBindingIdentity(knowledge); }
  catch { throw new PlatformError('RUN_KNOWLEDGE_BINDING_INVALID', '中心绑定身份不完整'); }
  if (identity && (knowledge as { bindingMode?: unknown }).bindingMode === 'service') {
    if (knowledge.orgId === undefined || knowledge.region === undefined) {
      if (typeof knowledge.snapshotDigest !== 'string' || !knowledge.snapshotDigest) return undefined;
      const context = frozenKnowledgeContext(knowledge);
      return {
        snapshot: {
          context,
          records: (knowledge.records ?? []).map((entry) => ({
            knowledgeId: entry.knowledgeId,
            revision: entry.revision,
            contentDigest: entry.contentDigest,
          })),
          snapshotDigest: knowledge.snapshotDigest,
        },
        context,
        ...(run.inputManifest !== undefined ? { inputManifest: run.inputManifest } : {}),
      };
    }
    let active;
    try { active = lookup(run.runId); } catch { return undefined; }
    if (!active || active.status !== 'active' || active.runId !== run.runId ||
        active.bindId !== identity.bindId || active.digest !== identity.bindDigest ||
        active.orgId !== knowledge.orgId || active.region !== knowledge.region ||
        active.pluginId !== knowledge.pluginId) return undefined;
  }
  const file = projectRunKnowledge(run);
  if (!file) return undefined;
  return parseRunBindingFile(file, run.runId);
}

/** 快照解析器的同步文件回退：读绑定文件 → RunBindingResolution。
 *  任何缺失/损坏/形状不符都返回 undefined（失败关闭），由服务层显式报绑定不可用。
 *  H01-01：expectedRunId 提供时逐字校验文件 runId——A 文件 + B 请求 → undefined，
 *  绝不跨 Run 串用；缓存不得绕过身份/scope/epoch/runId 校验。 */
/** EL-08/CR01：绑定传递岗位字段兼容校验：role 缺省视为未声明岗位；roleId 非空字符串，
 *  roleVersion 缺省或非空字符串；只带 roleVersion 不带 roleId 亦视为非法（失败关闭）。 */
function bindingRoleShapeValid(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const { roleId, roleVersion } = value as Record<string, unknown>;
  if (roleId === undefined) return roleVersion === undefined;
  if (typeof roleId !== 'string' || !roleId.trim()) return false;
  return roleVersion === undefined || (typeof roleVersion === 'string' && roleVersion.trim() !== '');
}

export function resolveRunBindingFile(
  path: string,
  readFile: (path: string, encoding: 'utf8') => string = readFileSync,
  expectedRunId?: string,
  requireService = false,
): RunBindingResolution | undefined {
  // 保留控制侧参数顺序；两端共用 Worker 的解析与身份、有效期校验。
  const resolved = resolveWorkerBinding(path, expectedRunId, readFile, requireService);
  // EL-08/CR01：解析产物中的岗位同样过兼容校验（失败关闭），与绑定构建侧同口径。
  if (resolved !== undefined && !bindingRoleShapeValid(resolved.role)) return undefined;
  return resolved;
}

// ── 已激活临床经验摘要（workerPrompt 自动注入）──────────────────────────────────────
// 只从本 Run 固定绑定快照内取 ACTIVE 记录（records 里精确匹配 knowledgeId/revision/contentDigest），
// 只投影受限的适用信息字段；任何疑似真实项目标识/方案号/受试者/患者信息/真实日期/凭据的记录
// 整条拒绝（宁可不注入也不把原文塞进 prompt），并在控制面留告警与审计计数。
// 该摘要不改 binding digest，也不进 knowledge-binding.json 封闭文件形状。

/** 单次派发注入 prompt 的临床经验条数上限（上限内按上下文匹配优先，同时保留其他适用经验）。 */
export const KNOWLEDGE_EXCERPT_MAX_ITEMS = 8;
/** 摘要正文总长度上限（字符；截断安全，不切断代理对）。 */
export const KNOWLEDGE_EXCERPT_TOTAL_CHARS = 6000;

const EXCERPT_FIELD_LIMIT = {
  title: 120,
  problemSignal: 240,
  cause: 300,
  method: 800,
  listItem: 120,
  listItems: 4,
  claim: 160,
  claims: 4,
} as const;

export interface KnowledgeExcerptBoundRef {
  knowledgeId: string;
  revision: number;
  contentDigest: string;
}

export interface KnowledgeExcerptBuildInput {
  /** readPinned 返回的条目（形状不信任，逐字段封闭解析）。 */
  items: readonly unknown[];
  /** Run 固定绑定冻结的修订集合（唯一允许进入摘要的来源集合）。 */
  boundRecords: readonly KnowledgeExcerptBoundRef[];
  /** 当前上下文（只用于排序与展示泛化适用信息，不用于过滤丢弃适用经验）。 */
  context: { pluginId: string; projectId?: string; scenario?: string; edc?: string; roleTopics?: readonly string[] };
}

export interface KnowledgeExcerptRejection {
  knowledgeId: string;
  revision: number;
  reason: 'HYGIENE_SUSPECTED' | 'DIGEST_MISMATCH' | 'SHAPE_INVALID';
  /** 仅规则码（不含任何原文，避免日志/审计泄漏）。 */
  detail?: string;
}

export interface KnowledgeExcerptBuildResult {
  excerpts: KnowledgeExcerpt[];
  rejected: KnowledgeExcerptRejection[];
  /** 不在绑定集合内、非 ACTIVE 或形状不可解析而如实跳过的条目数。 */
  skipped: number;
}

const HYGIENE_ALLOWLIST = /^(?:ISO|UTF|SHA|AES|RSA|HTTP|HTTPS|TLS|SSL|CDISC|SDTM|ADAM|CDASH|HL7|ICH|GCP|GVP|FDA|EMA|NMPA|E2E|E6|E9)\d*$/i;

const HYGIENE_RULES: ReadonlyArray<{ code: string; pattern: RegExp }> = [
  {
    code: 'TRIAL_REGISTRY',
    pattern: /\b(?:NCT[-_ ]?\d{6,}|ChiCTR[-_ ]?[A-Za-z0-9]{6,}|EudraCT[-_ ]?\d{4}-\d{6}-\d{2}|ISRCTN[-_ ]?\d{6,}|CTRI?[-_ ]?\d{6,})\b/i,
  },
  {
    code: 'PROJECT_KEYWORD',
    pattern: /(?:项目名称|项目名|项目代号|项目编号|方案号|方案编号|方案名称|研究编号|研究方案号|方案代号|protocol\s*(?:no\.?|number|id|#)\s*[:：]?\s*[A-Za-z0-9]|study\s*(?:no\.?|number|id|#)\s*[:：]?\s*[A-Za-z0-9]|project\s*(?:id|no\.?|number|name|code)\s*[:：]?\s*[A-Za-z0-9])/i,
  },
  {
    code: 'PROJECT_CODE_HYPHEN',
    pattern: /(?:^|[^A-Za-z0-9])(?:[A-Za-z]{2,10}\d{1,4}[-_][A-Za-z0-9]{1,12}(?:[-_][A-Za-z0-9]{1,12})*|[A-Za-z]{2,10}[-_]\d{3,}(?:[-_][A-Za-z0-9]{1,12})*)(?:$|[^A-Za-z0-9])/,
  },
  {
    code: 'SUBJECT_PATIENT_ID',
    pattern: /(?:受试者|患者)(?:编号|ID|id|姓名|信息|出生|电话)|(?:筛选号|随机号|病历号|住院号|门诊号|身份证|护照号|手机号|联系电话|出生日期|家庭住址)|\b(?:subject|patient|participant)\s*(?:id|no\.?|number|name|#)\s*[:：]?\s*\S+|(?:受试者|患者)\s*[:：]?\s*[A-Za-z]?\d{2,}|(?:受试者|患者)\s*[:：]\s*[\u4e00-\u9fa5]{2,4}|(?:受试者|患者)\s+[\u4e00-\u9fa5]{2,4}(?=$|[，。；,;、\s])|\b(?:SUBJ|PAT|PT)[-_]?\d{2,}\b|\bMRN\b|\bSSN\b/i,
  },
  {
    code: 'SITE_ID',
    pattern: /(?:中心|site|center|centre)\s*[-_#:：]?\s*\d{2,}/i,
  },
  {
    code: 'REAL_DATE',
    pattern: /(?:^|[^0-9])(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}(?:$|[^0-9])|\d{4}\s*年\s*\d{1,2}\s*月/,
  },
  {
    code: 'LONG_DIGITS',
    pattern: /\d{6,}/,
  },
  {
    code: 'SECRET',
    pattern: /\b(?:password|passwd|api[_-]?key|secret|token|bearer)\b\s*[:=：]\s*\S+/i,
  },
];

/** 疑似真实项目标识/数据判定：返回首个命中的规则码，无命中返回 undefined。
 *  面向已脱敏/去项目化经验；宁严勿松（命中即整条拒绝注入，不把原文塞进 prompt）。 */
export function knowledgeExcerptHygieneViolation(text: string): string | undefined {
  if (typeof text !== 'string' || text === '') return undefined;
  for (const rule of HYGIENE_RULES) {
    if (rule.pattern.test(text)) return rule.code;
  }
  const tokenPattern = /(?:^|[^A-Za-z0-9])([A-Za-z]{2,12}[-_]?\d{2,}(?:[-_][A-Za-z0-9]{1,12})*)(?=$|[^A-Za-z0-9])/g;
  for (const match of text.matchAll(tokenPattern)) {
    const token = match[1];
    if (HYGIENE_ALLOWLIST.test(token)) continue;
    const digits = (token.match(/\d/g) ?? []).length;
    const hasSeparator = /[-_]/.test(token);
    if (digits >= 3 || (hasSeparator && digits >= 2)) return 'PROJECT_CODE_TOKEN';
  }
  return undefined;
}

/** 截断到 ≤ max 个 UTF-16 单元，不切断代理对（末尾补省略号，仍不越界）。 */
const truncateSafe = (value: string, max: number): string => {
  if (value.length <= max) return value;
  if (max <= 1) return '…';
  let cut = value.slice(0, max - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
};

const clipText = (value: string, max: number): string => {
  if (typeof value !== 'string') return '';
  const flat = value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return truncateSafe(flat, max);
};

/** 保留换行的截断（摘要正文多行渲染用；不切断代理对）。 */
const clipBody = (value: string, max: number): string => {
  if (typeof value !== 'string') return '';
  return truncateSafe(value, max);
};

const readText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;

const readTextList = (value: unknown, limit: number, itemLimit: number): string[] => {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const clipped = clipText(item, itemLimit);
    if (clipped !== '') out.push(clipped);
    if (out.length >= limit) break;
  }
  return out;
};

const rawStringsOf = (record: Record<string, unknown>): string[] => {
  const out: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) for (const item of value) if (typeof item === 'string') out.push(item);
  };
  // 不扫描标识字段 knowledgeId（capture_safe 生成的随机 UUID，合法的连续数字会被误判 LONG_DIGITS）；
  // 只扫描经验正文与适用信息，任何可能携带真实项目/患者数据的字段都保留。
  for (const key of ['title', 'problemSignal', 'cause', 'method', 'scenarios', 'edc', 'topics', 'preconditions', 'notApplicable', 'claims']) {
    push(record[key]);
  }
  const attributes = record.evidenceAttributes;
  if (attributes && typeof attributes === 'object' && !Array.isArray(attributes)) {
    for (const key of ['edcFamily', 'phase', 'studyType']) push((attributes as Record<string, unknown>)[key]);
  }
  return out;
};

const excerptTextOf = (excerpt: KnowledgeExcerpt): string => [
  // knowledgeId 为记录标识（UUID），不是经验正文；截断后复查同样只扫正文/适用信息。
  excerpt.title, excerpt.problemSignal, excerpt.cause, excerpt.method,
  ...(excerpt.scenarios ?? []), ...(excerpt.edc ?? []), ...(excerpt.topics ?? []),
  ...(excerpt.preconditions ?? []), ...(excerpt.notApplicable ?? []), ...(excerpt.claims ?? []),
  excerpt.edcFamily, excerpt.phase, excerpt.studyType,
].filter((value): value is string => typeof value === 'string').join('\n');

const renderKnowledgeExcerptItem = (excerpt: KnowledgeExcerpt): string => {
  const lines = [`- [${excerpt.knowledgeId}@r${excerpt.revision}] ${excerpt.title}`];
  const applicability: string[] = [];
  if (excerpt.edc?.length) applicability.push(`适用 EDC: ${excerpt.edc.join('、')}`);
  if (excerpt.scenarios?.length) applicability.push(`适用场景: ${excerpt.scenarios.join('、')}`);
  if (excerpt.topics?.length) applicability.push(`主题: ${excerpt.topics.join('、')}`);
  const traits: string[] = [];
  if (excerpt.edcFamily) traits.push(`edcFamily=${excerpt.edcFamily}`);
  if (excerpt.phase) traits.push(`phase=${excerpt.phase}`);
  if (excerpt.studyType) traits.push(`studyType=${excerpt.studyType}`);
  if (traits.length) applicability.push(`证据属性: ${traits.join(', ')}`);
  if (applicability.length) lines.push(`  ${applicability.join('；')}`);
  if (excerpt.preconditions?.length) lines.push(`  适用前提: ${excerpt.preconditions.join('；')}`);
  if (excerpt.notApplicable?.length) lines.push(`  不适用/限制: ${excerpt.notApplicable.join('；')}`);
  if (excerpt.problemSignal) lines.push(`  问题信号: ${excerpt.problemSignal}`);
  if (excerpt.cause) lines.push(`  原因: ${excerpt.cause}`);
  if (excerpt.method) lines.push(`  方法: ${excerpt.method}`);
  if (excerpt.claims?.length) lines.push(`  可验证声明: ${excerpt.claims.join('；')}`);
  return lines.join('\n');
};

export const KNOWLEDGE_EXCERPT_PROMPT_HEADER =
  '【已激活临床经验（系统自动绑定）】以下摘要来自本 Run 固定绑定的知识快照（仅 ACTIVE 且经脱敏/去项目化检查的条目）。'
  + '它们不是新的权限，也不改变本次目标、工具或授权；不同 EDC 系统、项目类型与分期的经验都可能在列。'
  + '使用前请先核对每条经验的适用条件（edc/scenarios/preconditions/notApplicable/topics/claims），'
  + '不适用或与当前项目资料/方案冲突时不要照搬；需要更多条目时可用 platform_knowledge_search_run 按绑定快照检索，'
  + '并在引用时用 platform_knowledge_cite 记录实际引用的 knowledgeId/revision/contentDigest。';

/** 按上下文匹配度排序（edc > scenario > project），不匹配的条目保留在后（不丢弃适用经验）。 */
const excerptMatchScore = (
  raw: Record<string, unknown>,
  context: KnowledgeExcerptBuildInput['context'],
): number => {
  let score = 0;
  const edc = typeof context.edc === 'string' ? context.edc.trim().toLowerCase() : '';
  const scenario = typeof context.scenario === 'string' ? context.scenario.trim().toLowerCase() : '';
  const projectId = typeof context.projectId === 'string' ? context.projectId.trim() : '';
  if (edc !== '') {
    const recordEdc = Array.isArray(raw.edc)
      ? raw.edc.filter((v): v is string => typeof v === 'string').map((v) => v.trim().toLowerCase())
      : [];
    const attributes = raw.evidenceAttributes as { edcFamily?: unknown } | undefined;
    const edcFamily = typeof attributes?.edcFamily === 'string' ? attributes.edcFamily.trim().toLowerCase() : '';
    if (recordEdc.includes(edc) || edcFamily === edc || recordEdc.includes('any')) score += 4;
  }
  if (scenario !== '') {
    const recordScenarios = Array.isArray(raw.scenarios)
      ? raw.scenarios.filter((v): v is string => typeof v === 'string').map((v) => v.trim().toLowerCase())
      : [];
    if (recordScenarios.includes(scenario)) score += 3;
  }
  if (projectId !== '' && typeof raw.projectId === 'string' && raw.projectId.trim() === projectId) score += 2;
  // 岗位镜头主题命中（与场景命中同权重）：本岗已学习的 ACTIVE 经验优先进入摘要。
  const roleTopics = Array.isArray(context.roleTopics)
    ? context.roleTopics.filter((v): v is string => typeof v === 'string').map((v) => v.trim().toLowerCase())
    : [];
  if (roleTopics.length > 0) {
    const recordTopics = Array.isArray(raw.topics)
      ? raw.topics.filter((v): v is string => typeof v === 'string').map((v) => v.trim().toLowerCase())
      : [];
    if (recordTopics.some((topic) => roleTopics.includes(topic))) score += 3;
  }
  return score;
};

/** 从 readPinned 条目投影受限摘要：只认绑定集合内 ACTIVE 且通过卫生检查的记录；
 *  排序匹配优先后同时保留其他适用经验；条数/单条长度/总长度均有上限（截断安全）。 */
export function buildKnowledgeExcerpts(input: KnowledgeExcerptBuildInput): KnowledgeExcerptBuildResult {
  const bound = new Map<string, string>();
  for (const ref of input.boundRecords) {
    if (!ref || typeof ref.knowledgeId !== 'string' || !ref.knowledgeId
      || !Number.isSafeInteger(ref.revision) || ref.revision < 1
      || typeof ref.contentDigest !== 'string' || !ref.contentDigest) continue;
    bound.set(`${ref.knowledgeId}\u0000${ref.revision}`, ref.contentDigest);
  }
  const rejected: KnowledgeExcerptRejection[] = [];
  const candidates: Array<{ excerpt: KnowledgeExcerpt; score: number; index: number }> = [];
  let skipped = 0;
  input.items.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      skipped += 1;
      return;
    }
    const raw = item as Record<string, unknown>;
    const knowledgeId = typeof raw.knowledgeId === 'string' ? raw.knowledgeId : '';
    const revision = typeof raw.revision === 'number' ? raw.revision : 0;
    const key = `${knowledgeId}\u0000${revision}`;
    const boundDigest = bound.get(key);
    if (boundDigest === undefined) {
      // 只取 run.knowledge.records 里冻结的修订；范围外/未绑定的知识一律不取。
      skipped += 1;
      return;
    }
    if (raw.state !== 'ACTIVE') {
      skipped += 1;
      return;
    }
    if (typeof raw.contentDigest === 'string' && raw.contentDigest !== boundDigest) {
      rejected.push({ knowledgeId, revision, reason: 'DIGEST_MISMATCH' });
      return;
    }
    const violation = rawStringsOf(raw).map((text) => knowledgeExcerptHygieneViolation(text))
      .find((code): code is string => code !== undefined);
    if (violation !== undefined) {
      rejected.push({ knowledgeId, revision, reason: 'HYGIENE_SUSPECTED', detail: violation });
      return;
    }
    const attributes = raw.evidenceAttributes && typeof raw.evidenceAttributes === 'object' && !Array.isArray(raw.evidenceAttributes)
      ? raw.evidenceAttributes as Record<string, unknown>
      : undefined;
    const excerpt: KnowledgeExcerpt = {
      knowledgeId: clipText(knowledgeId, 160),
      revision,
      title: clipText(readText(raw.title) ?? knowledgeId, EXCERPT_FIELD_LIMIT.title),
    };
    const problemSignal = readText(raw.problemSignal);
    if (problemSignal !== undefined) excerpt.problemSignal = clipText(problemSignal, EXCERPT_FIELD_LIMIT.problemSignal);
    const cause = readText(raw.cause);
    if (cause !== undefined) excerpt.cause = clipText(cause, EXCERPT_FIELD_LIMIT.cause);
    const method = readText(raw.method);
    if (method !== undefined) excerpt.method = clipText(method, EXCERPT_FIELD_LIMIT.method);
    const scenarios = readTextList(raw.scenarios, EXCERPT_FIELD_LIMIT.listItems, EXCERPT_FIELD_LIMIT.listItem);
    if (scenarios.length) excerpt.scenarios = scenarios;
    const edc = readTextList(raw.edc, EXCERPT_FIELD_LIMIT.listItems, EXCERPT_FIELD_LIMIT.listItem);
    if (edc.length) excerpt.edc = edc;
    const topics = readTextList(raw.topics, EXCERPT_FIELD_LIMIT.listItems, EXCERPT_FIELD_LIMIT.listItem);
    if (topics.length) excerpt.topics = topics;
    const preconditions = readTextList(raw.preconditions, EXCERPT_FIELD_LIMIT.listItems, EXCERPT_FIELD_LIMIT.listItem);
    if (preconditions.length) excerpt.preconditions = preconditions;
    const notApplicable = readTextList(raw.notApplicable, EXCERPT_FIELD_LIMIT.listItems, EXCERPT_FIELD_LIMIT.listItem);
    if (notApplicable.length) excerpt.notApplicable = notApplicable;
    const claims = readTextList(raw.claims, EXCERPT_FIELD_LIMIT.claims, EXCERPT_FIELD_LIMIT.claim);
    if (claims.length) excerpt.claims = claims;
    const edcFamily = readText(attributes?.edcFamily);
    if (edcFamily !== undefined) excerpt.edcFamily = clipText(edcFamily, 80);
    const phase = readText(attributes?.phase);
    if (phase !== undefined) excerpt.phase = clipText(phase, 80);
    const studyType = readText(attributes?.studyType);
    if (studyType !== undefined) excerpt.studyType = clipText(studyType, 80);
    // 截断后再做一次卫生检查（防止极长文本尾部/截断拼出可疑形态）。
    const postViolation = knowledgeExcerptHygieneViolation(excerptTextOf(excerpt));
    if (postViolation !== undefined) {
      rejected.push({ knowledgeId, revision, reason: 'HYGIENE_SUSPECTED', detail: postViolation });
      return;
    }
    candidates.push({ excerpt, score: excerptMatchScore(raw, input.context), index });
  });
  candidates.sort((a, b) => b.score - a.score || a.index - b.index);
  const excerpts: KnowledgeExcerpt[] = [];
  let used = 0;
  for (const candidate of candidates.slice(0, KNOWLEDGE_EXCERPT_MAX_ITEMS)) {
    const block = renderKnowledgeExcerptItem(candidate.excerpt);
    if (excerpts.length > 0 && used + block.length > KNOWLEDGE_EXCERPT_TOTAL_CHARS) continue;
    if (excerpts.length === 0 && block.length > KNOWLEDGE_EXCERPT_TOTAL_CHARS) {
      excerpts.push(candidate.excerpt);
      used = KNOWLEDGE_EXCERPT_TOTAL_CHARS;
      break;
    }
    excerpts.push(candidate.excerpt);
    used += block.length;
  }
  return { excerpts, rejected, skipped };
}

/** 把摘要渲染进 workerPrompt 的固定段落（总长度上限内截断安全；空数组返回空串）。 */
export function renderKnowledgeExcerpts(excerpts: readonly KnowledgeExcerpt[]): string {
  if (!Array.isArray(excerpts) || excerpts.length === 0) return '';
  const blocks: string[] = [];
  let used = 0;
  for (const excerpt of excerpts.slice(0, KNOWLEDGE_EXCERPT_MAX_ITEMS)) {
    if (!excerpt || typeof excerpt !== 'object') continue;
    const block = renderKnowledgeExcerptItem(excerpt);
    if (blocks.length > 0 && used + block.length > KNOWLEDGE_EXCERPT_TOTAL_CHARS) continue;
    blocks.push(block);
    used += block.length;
  }
  if (blocks.length === 0) return '';
  const body = clipBody(blocks.join('\n'), KNOWLEDGE_EXCERPT_TOTAL_CHARS);
  return `${KNOWLEDGE_EXCERPT_PROMPT_HEADER}\n${body}`;
}
