import { createHash } from 'node:crypto';
import { parseCardMeta, type CardMeta } from './safety.js';
import { parseKnowledgeAuthority, type KnowledgeAuthority } from './authority/authority-meta.js';
import { parseEvidenceAttributes, type EvidenceAttributes } from './applicability/evidence-tags.js';
import { parseCandidatePattern } from './experience/candidate-pattern.js';
import type { ExperiencePatternV1 } from './experience/pattern-v1.js';
export type Scope = 'shared' | 'plugin' | 'project';
export type State = 'CANDIDATE' | 'ACTIVE' | 'CONFLICT' | 'SUPERSEDED' | 'REVOKED';
export type KnowledgeKind = 'technical_method' | 'edc_method' | 'scenario_method' | 'project_decision';
export interface KnowledgeContext {
  pluginId: string;
  projectId?: string;
  scenario?: string;
  /** 学习链岗位维度：capture/propose 携带处理岗位与方案版本；缺省不参与指纹与行为。 */
  roleId?: string;
  roleVersion?: string;
  edc?: string;
  /** 租户与区域（KA07/08）：服务端从 Principal 派生；工具参数只能收窄，永不扩大。 */
  orgId?: string;
  region?: string;
  /** 查询语言面（KA09）：'zh-CN' / 'en-US' 等；缺失时不按语言过滤。 */
  locale?: string;
}
/** 语言面（KA09）：语言与作用域正交；别名只参与检索召回，不替代正文。 */
export interface KnowledgeI18n {
  primaryLocale: string;
  locales: string[];
  aliases: Record<string, string[]>;
  /** KNW-24：可读版本（译文/可读摘要）自带来源与摘要版本——fromRevision+sourceDigest 缺一即无法核对。 */
  translation?: {
    fromLocale: string;
    fromRevision: number;
    state: 'authored' | 'translated' | 'stale';
    sourceDigest?: string;
  };
}
/** 运行事件绑定（KA12）：候选必须带真实 runId 与输入/产物摘要，模型不能自报事件。 */
export interface KnowledgeEventRef {
  kind: 'run.failed' | 'run.unknown' | 'program.revised' | 'qc.completed' | 'business.clarified'
    | 'run.succeeded' | 'decision.approved' | 'revision.manual_edited' | 'review.commented';
  runId: string;
  inputDigest?: string;
  artifactDigest?: string;
  at?: string;
}
export interface KnowledgeDraft {
  knowledgeId: string;
  scope: Scope;
  pluginId?: string;
  projectId?: string;
  orgId?: string;
  region?: string;
  i18n?: KnowledgeI18n;
  eventRef?: KnowledgeEventRef;
  kind: KnowledgeKind;
  title: string;
  problemSignal: string;
  cause: string;
  method: string;
  scenarios: string[];
  edc: string[];
  topics: string[];
  /** 岗位维度（Phase 0 role 贯通）：capture 上下文 roleId 写入；缺省/空 = 未声明岗位维度，
   *  检索 role 过滤视为全岗位适用（存量兼容，不因过滤消失）。写入时排序去重，保证摘要稳定。 */
  roles?: string[];
  preconditions: string[];
  notApplicable: string[];
  counterexamples: string[];
  sources: string[];
  derivedFrom?: string;
  /** Machine-reproducible assertions this knowledge makes. Activation is limited to these claims;
   *  a method without claims may still be captured and reviewed but cannot become ACTIVE. */
  claims?: string[];
  /** KT-1 场景判定卡元数据（封闭键，由 safety.parseCardMeta 单点校验）：只做检索/分流元数据，
   *  不携带权限或激活语义；缺省 = 非卡（不落盘 null，检索体按 isCard:false 标注）。 */
  cardMeta?: CardMeta;
  /** 权威元数据（KNW-21，封闭键，由 authority/authority-meta.parseKnowledgeAuthority 单点校验）：
   *  只做检索适用性元数据，不参与排序或加权；显式 null 与缺省同义，不写入记录体。 */
  authority?: KnowledgeAuthority;
  /** KNW-15：修订侧去项目化属性组合（EDC 族、分期、研究类型）；不记项目名与编号。 */
  evidenceAttributes?: EvidenceAttributes;
  /** 由 evidenceAttributes 派生的 edc-family/phase/study-type 标签；写入时重算，调用方提供值被忽略。 */
  evidenceTags?: readonly string[];
  /** EL-10：显式完整 ExperiencePattern v1（封闭 schema 单点校验；随候选同事务落库；
   *  缺省兼容历史无模式候选，不补默认字段）。 */
  pattern?: ExperiencePatternV1;
}
export interface KnowledgeRecord extends KnowledgeDraft {
  revision: number;
  contentDigest: string;
  state: State;
  createdAt: string;
}
export interface PluginContribution {
  pluginId: string;
  scenarioAliases: Record<string, string[]>;
}
export type CaseGroup = 'positive' | 'negative' | 'boundary';
export interface MethodCase {
  id: string;
  group: CaseGroup;
  input: unknown;
  expected: unknown;
}
export interface ClaimEvidence {
  /** 该 claim 必须由哪条已安装套件的哪些用例证明。模型不能自行提供 expected 或 execute。 */
  suiteId: string;
  suiteVersion: string;
  caseIds: readonly string[];
}
/** H03-02：claim 的可执行断言映射——每条 claim 一个稳定 claimId，绑定已注册 check 类型/参数。
 *  由已安装目录（插件代码/批准目录）提供，绝不来自候选正文或模型输入；正文改了而 checks 没改
 *  就不能晋级（candidateDigest 绑定），漏/重复/未知断言一律拒绝。 */
export interface ClaimCheck {
  /** 稳定 claim 标识（同一 claim 文本跨修订保持不变）。 */
  claimId: string;
  /** claim 原文（必须与候选 claims 之一逐字一致）。 */
  claim: string;
  /** 已注册断言类型（如 'json-pointer-eq' / 'case-eq'）。执行器按类型解析，不接受任意代码。 */
  checkType: string;
  /** 断言参数（只能是标量/字面量；执行器不 eval）。 */
  checkArgs?: Readonly<Record<string, unknown>>;
  /** 证明此断言的用例 id（须属于本套件且全部通过）。 */
  caseIds: readonly string[];
}
export interface ClaimCoverage {
  knowledgeId: string;
  candidateDigest: string;
  claims: readonly string[];
  evidence?: readonly ClaimEvidence[];
  /** H03-02：claim→结构化断言映射。缺省时沿用旧 claims/evidence 语义；声明后必须全覆盖。 */
  claimChecks?: readonly ClaimCheck[];
}
export interface ValidationSuite {
  id: string;
  version: string;
  knowledgeIds: readonly string[];
  cases: readonly MethodCase[];
  /** Claims reproduced for one exact normalized candidate draft. A missing or mismatched binding
   *  makes this suite tool-regression-only; bindings are installed metadata, never model input. */
  coverage?: readonly ClaimCoverage[];
  /** Installed code supplies actual execution; not callable or replaceable from model JSON. */
  execute: (record: Readonly<KnowledgeRecord>, testCase: Readonly<MethodCase>) => Promise<unknown>;
}
export const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
export function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canonical((value as Record<string, unknown>)[k]))
        .join(',') +
      '}'
    );
  }
  throw new Error('KNOWLEDGE_NON_JSON_VALUE');
}
export function identifier(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > 160 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value))
    throw new Error('KNOWLEDGE_ID_INVALID');
}
export function validateContext(context: KnowledgeContext): void {
  identifier(context.pluginId);
  if (context.projectId !== undefined) identifier(context.projectId);
  if (context.scenario !== undefined) identifier(context.scenario);
  if (context.roleId !== undefined) identifier(context.roleId);
  if (context.roleVersion !== undefined) identifier(context.roleVersion);
  if (context.edc !== undefined) identifier(context.edc);
  if (context.orgId !== undefined) identifier(context.orgId);
  if (context.region !== undefined) identifier(context.region);
  if (context.locale !== undefined && (typeof context.locale !== 'string' || !/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(context.locale)))
    throw new Error('KNOWLEDGE_LOCALE_INVALID');
}
/** 租户/区域：可选但一旦提供必须稳定；shared 记录归属平台租户。 */
function tenantFields(value: KnowledgeDraft, result: Record<string, unknown>): void {
  if (value.orgId !== undefined) {
    identifier(value.orgId);
    result.orgId = value.orgId;
  }
  if (value.region !== undefined) {
    identifier(value.region);
    result.region = value.region;
  }
  if (value.i18n !== undefined) {
    const i18n = value.i18n;
    if (!i18n || typeof i18n !== 'object' || Array.isArray(i18n)) throw new Error('KNOWLEDGE_I18N_INVALID');
    if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(i18n.primaryLocale ?? '')) throw new Error('KNOWLEDGE_I18N_INVALID');
    if (!Array.isArray(i18n.locales) || i18n.locales.length > 32 || i18n.locales.some((l) => typeof l !== 'string' || !/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(l)))
      throw new Error('KNOWLEDGE_I18N_INVALID');
    if (!i18n.aliases || typeof i18n.aliases !== 'object' || Array.isArray(i18n.aliases)) throw new Error('KNOWLEDGE_I18N_INVALID');
    const aliases: Record<string, string[]> = {};
    for (const [locale, values] of Object.entries(i18n.aliases)) {
      if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(locale) || !Array.isArray(values) || values.length > 128 || values.some((v) => typeof v !== 'string' || !v.trim() || v.length > 256))
        throw new Error('KNOWLEDGE_I18N_INVALID');
      aliases[locale] = [...new Set(values)];
    }
    result.i18n = { primaryLocale: i18n.primaryLocale, locales: [...new Set(i18n.locales)], aliases };
    if (i18n.translation !== undefined) {
      const translation = i18n.translation;
      if (!translation || typeof translation !== 'object' || !/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(translation.fromLocale ?? '') ||
        !Number.isSafeInteger(translation.fromRevision) || translation.fromRevision < 1 ||
        !['authored', 'translated', 'stale'].includes(translation.state) ||
        (translation.sourceDigest !== undefined && !/^[a-f0-9]{64}$/.test(translation.sourceDigest)))
        throw new Error('KNOWLEDGE_I18N_INVALID');
      (result.i18n as KnowledgeI18n).translation = {
        fromLocale: translation.fromLocale,
        fromRevision: translation.fromRevision,
        state: translation.state,
        ...(translation.sourceDigest !== undefined ? { sourceDigest: translation.sourceDigest } : {}),
      };
    }
  }
  if (value.eventRef !== undefined) {
    const ref = value.eventRef;
    if (!ref || typeof ref !== 'object' ||
      !['run.failed', 'run.unknown', 'program.revised', 'qc.completed', 'business.clarified', 'run.succeeded',
        'decision.approved', 'revision.manual_edited', 'review.commented'].includes(ref.kind) ||
      typeof ref.runId !== 'string' || !ref.runId || ref.runId.length > 160 ||
      (ref.inputDigest !== undefined && !/^[a-f0-9]{64}$/.test(ref.inputDigest)) ||
      (ref.artifactDigest !== undefined && !/^[a-f0-9]{64}$/.test(ref.artifactDigest)) ||
      (ref.at !== undefined && !Number.isFinite(Date.parse(ref.at))))
      throw new Error('KNOWLEDGE_EVENT_REF_INVALID');
    result.eventRef = { kind: ref.kind, runId: ref.runId,
      ...(ref.inputDigest !== undefined ? { inputDigest: ref.inputDigest } : {}),
      ...(ref.artifactDigest !== undefined ? { artifactDigest: ref.artifactDigest } : {}),
      ...(ref.at !== undefined ? { at: ref.at } : {}) };
  }
}
export function normalizeDraft(value: KnowledgeDraft): KnowledgeDraft {
  if (!value || typeof value !== 'object') throw new Error('KNOWLEDGE_DRAFT_INVALID');
  identifier(value.knowledgeId);
  if (
    !['shared', 'plugin', 'project'].includes(value.scope) ||
    !['technical_method', 'edc_method', 'scenario_method', 'project_decision'].includes(value.kind)
  )
    throw new Error('KNOWLEDGE_SCOPE_INVALID');
  if (value.scope === 'shared') {
    if (value.pluginId !== undefined || value.projectId !== undefined) throw new Error('KNOWLEDGE_SCOPE_INVALID');
  } else {
    identifier(value.pluginId);
    if (value.scope === 'project') identifier(value.projectId);
    else if (value.projectId !== undefined) throw new Error('KNOWLEDGE_SCOPE_INVALID');
  }
  if (value.kind === 'project_decision' && value.scope !== 'project')
    throw new Error('KNOWLEDGE_DECISION_SCOPE_INVALID');
  const result: Record<string, unknown> = { knowledgeId: value.knowledgeId, scope: value.scope, kind: value.kind };
  if (value.pluginId !== undefined) result.pluginId = value.pluginId;
  if (value.projectId !== undefined) result.projectId = value.projectId;
  tenantFields(value, result);
  for (const key of ['title', 'problemSignal', 'cause', 'method'] as const) {
    const text = value[key];
    if (typeof text !== 'string' || !text.trim() || text.length > 50000) throw new Error('KNOWLEDGE_TEXT_INVALID');
    result[key] = text;
  }
  for (const key of [
    'scenarios',
    'edc',
    'topics',
    'preconditions',
    'notApplicable',
    'counterexamples',
    'sources',
  ] as const) {
    const list = value[key];
    if (
      !Array.isArray(list) ||
      list.length > 128 ||
      list.some((v) => typeof v !== 'string' || !v.trim() || v.length > 4096)
    )
      throw new Error('KNOWLEDGE_LIST_INVALID');
    result[key] = [...new Set(list)];
  }
  // 岗位维度（Phase 0 role 贯通）：封闭校验 + 排序去重（摘要稳定）；空数组与缺省同义，不落键。
  if (value.roles !== undefined) {
    const roles = value.roles;
    if (
      !Array.isArray(roles) ||
      roles.length > 32 ||
      roles.some((r) => typeof r !== 'string' || !r || r.length > 160 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(r))
    )
      throw new Error('KNOWLEDGE_ROLES_INVALID');
    const unique = [...new Set(roles)].sort();
    if (unique.length) result.roles = unique;
  }
  if (value.claims !== undefined) {
    const claims = value.claims;
    if (
      !Array.isArray(claims) ||
      claims.length > 64 ||
      claims.some((c) => typeof c !== 'string' || !c.trim() || c.length > 512)
    )
      throw new Error('KNOWLEDGE_CLAIMS_INVALID');
    const unique = [...new Set(claims.map((c) => c.trim()))];
    if (unique.length) result.claims = unique;
  }
  if (value.derivedFrom !== undefined) {
    identifier(value.derivedFrom);
    result.derivedFrom = value.derivedFrom;
  }
  // 卡元数据：封闭键校验只有 safety.parseCardMeta 一处（四插件共用，不自带第二套解析）。
  // 显式 null 与缺省同义（非卡），不写入记录体——避免给全部存量种子制造无意义的修订哈希漂移。
  if (value.cardMeta !== undefined && value.cardMeta !== null) {
    const cardMeta = parseCardMeta(value.cardMeta);
    if (cardMeta) result.cardMeta = cardMeta;
  }
  // 权威元数据（KNW-21）：封闭键校验只有 authority.parseKnowledgeAuthority 一处；缺省不落键，
  // 避免给全部存量种子制造无意义的修订哈希漂移（与 cardMeta 同一口径）。
  if (value.authority !== undefined && value.authority !== null) {
    result.authority = parseKnowledgeAuthority(value.authority);
  }
  // 去项目化属性（KNW-15）：封闭键校验只有 applicability.parseEvidenceAttributes 一处；空属性不落键，
  // 标签由属性派生后一并写入记录体（读取路径据此还原，不依赖调用方传入的 evidenceTags）。
  if (value.evidenceAttributes !== undefined && value.evidenceAttributes !== null) {
    const parsed = parseEvidenceAttributes(value.evidenceAttributes);
    if (Object.keys(parsed.attributes).length) {
      result.evidenceAttributes = parsed.attributes;
      result.evidenceTags = parsed.tags;
    }
  }
  // EL-10：候选模式随记录体同修订落库；缺省不写键（旧候选摘要不变），显式值过封闭 schema，不补默认字段。
  if (value.pattern !== undefined) {
    result.pattern = parseCandidatePattern(value.pattern);
  }
  if (canonical(result).length > 200000) throw new Error('KNOWLEDGE_DRAFT_TOO_LARGE');
  return result as unknown as KnowledgeDraft;
}
export function draftFromRecord(record: KnowledgeRecord): KnowledgeDraft {
  return normalizeDraft(record);
}
