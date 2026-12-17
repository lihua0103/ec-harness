// KNW-20：来源登记与分片回链。登记受控正文类别/版本、原文定位、所有者与权利；
// 同一 (category, authority, locator_digest) 只算一个来源，重复导入不新建行；换版新增修订、旧行保留。
import { digest } from '../schema.js';

export interface SourceRights {
  purpose: string;
  audience: string;
  languages?: readonly string[];
  jurisdictions?: readonly string[];
  license: string;
  expiresAt?: string;
  approval?: string;
}

export interface SourceRegistration {
  /** 显式给出来源 ID 时用于登记新修订（换版）；省略时按来源同一性去重或自动派生 ID。 */
  sourceId?: string;
  revision?: number;
  category: string;
  authority: string;
  /** 原文定位（JSON 对象）；其规范摘要参与来源同一性判定。 */
  locator: Record<string, unknown>;
  owner: string;
  rights: SourceRights;
  bodyClass: 'generic' | 'project';
  /** 目标写入作用域：true = 共享面；body_class 为 project 且 shared 为 true 一律拒绝。 */
  shared: boolean;
  supersedes?: string;
  derivedFrom?: string;
}

export interface SourceRegistrationResult {
  sourceId: string;
  revision: number;
  created: boolean;
}

export interface SourceLinkInput {
  chunkId: number;
  sourceId: string;
  revision: number;
}

export interface SourceRegistryError extends Error {
  code: string;
}

const SOURCE_FIELDS = new Set(['sourceId', 'revision', 'category', 'authority', 'locator', 'owner', 'rights', 'bodyClass', 'shared', 'supersedes', 'derivedFrom']);
const LINK_FIELDS = new Set(['chunkId', 'sourceId', 'revision']);

export function sourceError(code: string, message: string): SourceRegistryError {
  return Object.assign(new Error(message), { code });
}

/** 封闭键校验：输入对象只允许声明过的字段，多一个都拒。 */
function assertClosedKeys(input: object, allowed: ReadonlySet<string>, code: string): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw sourceError(code, `未知字段: ${key}`);
  }
}

/** 必填文本校验：按 [值, 字段名] 成对传入，缺字段、空串、非字符串一律拒。 */
function requireTexts(checks: ReadonlyArray<readonly [unknown, string]>, code: string): void {
  for (const [value, field] of checks) {
    if (typeof value !== 'string' || value.trim().length === 0) throw sourceError(code, `缺少必填字段: ${field}`);
  }
}

function validateLocator(locator: Record<string, unknown>): void {
  if (locator === null || typeof locator !== 'object' || Array.isArray(locator)) throw sourceError('SOURCE_FIELD_MISSING', 'locator 必须是 JSON 对象');
  if (Object.keys(locator).length === 0) throw sourceError('SOURCE_FIELD_MISSING', 'locator 不能为空');
}

/** 来源权利：用途、受众、许可证任一缺失即拒（SOURCE_RIGHTS_MISSING）；语言/法域/到期/批准凭证可选。 */
function validateRights(rights: SourceRights): void {
  const missing =
    rights === null ||
    typeof rights !== 'object' ||
    Array.isArray(rights) ||
    typeof rights.purpose !== 'string' ||
    rights.purpose.trim().length === 0 ||
    typeof rights.audience !== 'string' ||
    rights.audience.trim().length === 0 ||
    typeof rights.license !== 'string' ||
    rights.license.trim().length === 0;
  if (missing) throw sourceError('SOURCE_RIGHTS_MISSING', '来源权利必须包含用途、受众与许可证');
}

export function validateRegistration(source: SourceRegistration, actor: string): void {
  assertClosedKeys(source, SOURCE_FIELDS, 'SOURCE_FIELD_UNKNOWN');
  requireTexts(
    [
      [source.category, 'category'],
      [source.authority, 'authority'],
      [source.owner, 'owner'],
      [actor, 'actor'],
    ],
    'SOURCE_FIELD_MISSING',
  );
  if (source.bodyClass !== 'generic' && source.bodyClass !== 'project') throw sourceError('SOURCE_FIELD_MISSING', 'bodyClass 必须是 generic 或 project');
  if (typeof source.shared !== 'boolean') throw sourceError('SOURCE_FIELD_MISSING', 'shared 必须是布尔值');
  if (source.sourceId !== undefined && (typeof source.sourceId !== 'string' || source.sourceId.trim().length === 0)) {
    throw sourceError('SOURCE_FIELD_MISSING', 'sourceId 提供时必须是非空字符串');
  }
  if (source.revision !== undefined && (!Number.isInteger(source.revision) || source.revision < 1)) {
    throw sourceError('SOURCE_REVISION_INVALID', 'revision 必须是正整数');
  }
  validateLocator(source.locator);
  validateRights(source.rights);
  if (source.bodyClass === 'project' && source.shared) throw sourceError('SOURCE_PROJECT_BODY_REJECTED', '携带项目正文的来源不得写入共享作用域');
}

export interface SourceChangeImpactSink {
  knowledgeLinkedToSource(sourceId: string): Array<{ knowledgeId: string; revision: number }>;
  recordChangeImpact(input: {
    knowledgeId: string;
    revision: number;
    changeKind: 'SOURCE_CHANGED';
    actor: string;
  }): boolean;
}

/** 换版后把影响逐条交给 sink：同一 knowledge@revision 的影响索引幂等键去重，重复换版不追加事实。 */
export function notifySourceChanged(impact: SourceChangeImpactSink | undefined, sourceId: string, actor: string): void {
  if (impact === undefined) return;
  for (const link of impact.knowledgeLinkedToSource(sourceId)) {
    impact.recordChangeImpact({
      knowledgeId: link.knowledgeId,
      revision: link.revision,
      changeKind: 'SOURCE_CHANGED',
      actor,
    });
  }
}

/** 显式给出来源 ID：省略修订且来源已存在视为重复导入（不新建行）；给修订则必须递增，旧行保留。 */