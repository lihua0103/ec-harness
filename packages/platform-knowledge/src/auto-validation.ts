/** 受信自动验收套件工厂：让 captureSafeAbstract 产生的合规技术候选经现有 validation-task 泵
 *  （V-01 签发 → 套件执行 → V-02 一次性回执 CAS → ACTIVE）自动激活；不合规候选在确定性策略
 *  用例上失败，保持 CANDIDATE 并留下验证失败记录（回执 + VALIDATION_FAILED / SCOPE_INSUFFICIENT 事件）。
 *
 *  设计边界：
 *  1. 套件与用例由已安装代码（本文件）构造；expected / execute 绝不来自候选正文或模型输入。
 *  2. 用例不是恒真：positive / negative / boundary 三组各自检查候选自身字段，任何一条策略不满足
 *     都会使对应用例的实际输出与 expected(true) 不一致，套件整体判失败。
 *  3. 卫生检查复用平台导出的 hygiene 检查器（默认 createSensitiveContentHygieneChecker）与
 *     hygiene.ts 的真实项目信息/数据单一事实源（hasRealDataMarkers），只扫描候选内容字段，
 *     不回显命中原文；检查器抛错 / 返回 Promise / 非 ALLOW 一律失败关闭。
 *  4. 覆盖 plugin scope 与 project scope 的技术候选（project_decision 必须先被技术候选闸拒绝）；
 *     不因适用面窄、带 EDC/项目/分期限制元数据或非普适而拒绝（召回优先）。 */
import { createSensitiveContentHygieneChecker, hasRealDataMarkers, type HygieneChecker } from './hygiene.js';
import type { KnowledgeRecord, MethodCase, ValidationSuite } from './schema.js';

export const AUTO_VALIDATION_SUITE_ID = 'platform.auto-validation';
export const AUTO_VALIDATION_SUITE_VERSION = '1.0.0';

const CLAIM_MAX = 512;
const CLAIMS_MAX = 64;
const TOPIC_MAX = 160;
const LIST_MAX = 128;
const ITEM_MAX = 4096;
const TEXT_MAX = 50000;
const TOPIC_TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/;

type AutoValidationCheck = 'claims-and-fields' | 'hygiene' | 'counterexamples-and-scope';

/** 三组用例的固定策略清单：id / group / input 不随候选变化（validatorDigest 可跨 V-01/V-02 复算）。 */
const CASE_DEFINITIONS: readonly { id: string; group: MethodCase['group']; check: AutoValidationCheck }[] = [
  { id: 'auto-claims-and-fields', group: 'positive', check: 'claims-and-fields' },
  { id: 'auto-hygiene', group: 'negative', check: 'hygiene' },
  { id: 'auto-counterexamples-and-scope', group: 'boundary', check: 'counterexamples-and-scope' },
];

function casesOf(): MethodCase[] {
  return CASE_DEFINITIONS.map(({ id, group, check }) => ({ id, group, input: { check }, expected: true }));
}

const nonEmptyText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;

const nonEmptyStringList = (value: unknown, max: number): value is readonly string[] =>
  Array.isArray(value) && value.length > 0 && value.length <= LIST_MAX
  && value.every((item) => typeof item === 'string' && item.trim().length > 0 && item.length <= ITEM_MAX);

/** 候选的核心抽象字段与 claims 完整性（positive 用例）。 */
function claimsAndFieldsOk(record: KnowledgeRecord): boolean {
  if (record.state !== 'CANDIDATE' || record.kind === 'project_decision') return false;
  if (!['technical_method', 'edc_method', 'scenario_method'].includes(record.kind)) return false;
  const claims = record.claims;
  if (!Array.isArray(claims) || claims.length === 0 || claims.length > CLAIMS_MAX) return false;
  const trimmed = claims.map((claim) => (typeof claim === 'string' ? claim.trim() : ''));
  if (trimmed.some((claim) => claim.length === 0 || claim.length > CLAIM_MAX)) return false;
  if (new Set(trimmed).size !== trimmed.length) return false;
  if (!nonEmptyText(record.title, TEXT_MAX) || !nonEmptyText(record.problemSignal, TEXT_MAX)
    || !nonEmptyText(record.cause, TEXT_MAX) || !nonEmptyText(record.method, TEXT_MAX)) return false;
  if (!Array.isArray(record.topics) || record.topics.length === 0 || record.topics.length > LIST_MAX) return false;
  if (!record.topics.every((topic) => typeof topic === 'string' && topic.length <= TOPIC_MAX && TOPIC_TOKEN.test(topic)))
    return false;
  if (!nonEmptyStringList(record.preconditions, LIST_MAX)) return false;
  if (!nonEmptyStringList(record.counterexamples, LIST_MAX)) return false;
  if (!nonEmptyStringList(record.sources, LIST_MAX)) return false;
  return true;
}

/** 候选内容字段拼成卫生扫描文本（只用于检查，不落库、不回显）。 */
function recordTextOf(record: KnowledgeRecord): string {
  const parts: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === 'string') parts.push(value);
  };
  for (const key of ['title', 'problemSignal', 'cause', 'method', 'derivedFrom'] as const) push(record[key]);
  for (const key of ['scenarios', 'edc', 'topics', 'preconditions', 'notApplicable', 'counterexamples', 'sources', 'claims', 'evidenceTags'] as const) {
    const value = record[key];
    if (Array.isArray(value)) for (const item of value) push(item);
  }
  if (record.cardMeta !== undefined && record.cardMeta !== null) push(JSON.stringify(record.cardMeta));
  return parts.join('\n');
}

/** 平台 hygiene 检查器裁决：只认同步 ALLOW；抛错 / Promise / 非 ALLOW 一律失败关闭。 */
function hygieneAllows(checker: HygieneChecker, input: { knowledgeId: string; text: string; scope: 'plugin' | 'project' }): boolean {
  try {
    const verdict: unknown = checker(input);
    if (verdict instanceof Promise) {
      void verdict.catch(() => undefined);
      return false;
    }
    return Boolean(verdict && typeof verdict === 'object' && (verdict as { decision?: unknown }).decision === 'ALLOW');
  } catch {
    return false;
  }
}

/** 敏感内容与真实标识泄漏扫描（negative 用例）：平台 hygiene 检查器 + hygiene.ts 共用的真实数据单一事实源双重拦截。 */
function hygieneOk(record: KnowledgeRecord, checker: HygieneChecker): boolean {
  let text: string;
  try {
    text = recordTextOf(record);
  } catch {
    return false;
  }
  if (hasRealDataMarkers(text)) return false;
  return hygieneAllows(checker, { knowledgeId: record.knowledgeId, text, scope: 'plugin' });
}

/** scope / 插件身份合法性与 counterexamples 可解析为 {input, expected}（boundary 用例）。
 *  只校验 schema 范围一致性（plugin 不得带 projectId；project 必须带 projectId；不接受 shared）；
 *  不要求跨项目通用、不强制 edc/cardMeta/scenarios 取值——适用面窄或带 EDC/项目/分期限制元数据的
 *  合规候选同样可以通过（召回优先：多 EDC 系统 / 项目 / 分期经验一并保留）。
 *  反例文本同样过 hygiene 与真实数据扫描（泄漏不能藏在 synthetic cases 里）。 */
function counterexamplesAndScopeOk(record: KnowledgeRecord, checker: HygieneChecker): boolean {
  if (record.kind === 'project_decision') return false;
  const isId = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= 160 && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value);
  if (!isId(record.knowledgeId) || !isId(record.pluginId)) return false;
  if (record.scope === 'plugin') {
    if (record.projectId !== undefined) return false;
  } else if (record.scope === 'project') {
    if (!isId(record.projectId)) return false;
  } else {
    return false;
  }
  if (!Array.isArray(record.counterexamples) || record.counterexamples.length === 0 || record.counterexamples.length > LIST_MAX)
    return false;
  for (const entry of record.counterexamples) {
    if (typeof entry !== 'string' || entry.length > ITEM_MAX) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(entry);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const keys = Object.keys(parsed as Record<string, unknown>).sort();
    if (keys.length !== 2 || keys[0] !== 'expected' || keys[1] !== 'input') return false;
    const { input, expected } = parsed as { input?: unknown; expected?: unknown };
    if (typeof input !== 'string' || input.trim().length === 0 || input.length > ITEM_MAX) return false;
    if (typeof expected !== 'string' || expected.trim().length === 0 || expected.length > ITEM_MAX) return false;
    const text = `${input}\n${expected}`;
    if (hasRealDataMarkers(text)) return false;
    if (!hygieneAllows(checker, { knowledgeId: record.knowledgeId, text, scope: 'plugin' })) return false;
  }
  return true;
}

export interface AutoKnowledgeValidatorOptions {
  /** 卫生检查器：缺省用平台默认实现（与 captureSafeAbstract 同一检查器）。 */
  hygieneChecker?: HygieneChecker;
}

/** 创建一个受信自动验收工厂：输入候选记录，返回绑定该候选内容摘要与全部 claims 的确定套件。 */
export function createAutoKnowledgeValidatorFactory(
  options: AutoKnowledgeValidatorOptions = {},
): (record: KnowledgeRecord) => ValidationSuite | undefined {
  const checker = options.hygieneChecker ?? createSensitiveContentHygieneChecker();
  return (record: KnowledgeRecord): ValidationSuite => {
    const cases = casesOf();
    const caseIds = cases.map((testCase) => testCase.id);
    const claims = Array.isArray(record.claims)
      ? record.claims.filter((claim): claim is string => typeof claim === 'string')
      : [];
    return {
      id: AUTO_VALIDATION_SUITE_ID,
      version: AUTO_VALIDATION_SUITE_VERSION,
      knowledgeIds: [record.knowledgeId],
      cases,
      coverage: [{
        knowledgeId: record.knowledgeId,
        candidateDigest: record.contentDigest,
        claims,
        evidence: [{ suiteId: AUTO_VALIDATION_SUITE_ID, suiteVersion: AUTO_VALIDATION_SUITE_VERSION, caseIds }],
        claimChecks: claims.map((claim, index) => ({
          claimId: `auto-claim-${index}`,
          claim,
          checkType: 'auto-policy',
          caseIds,
        })),
      }],
      execute: async (candidate, testCase) => {
        const check = (testCase.input as { check?: unknown } | undefined)?.check;
        if (check === 'claims-and-fields') return claimsAndFieldsOk(candidate);
        if (check === 'hygiene') return hygieneOk(candidate, checker);
        if (check === 'counterexamples-and-scope') return counterexamplesAndScopeOk(candidate, checker);
        return false;
      },
    };
  };
}
