// KNW-19：通用 taxonomy 的写入与解析面。term_id/名称/别名经 NFKC + 小写归一后，
// 同 (taxonomy_version, namespace) 内一个归一键只归一个 term_id；解析仍有歧义或未知时由调用方拒写。

export interface TaxonomyTermInput {
  taxonomyVersion: string;
  namespace: string;
  termId: string;
  dimension: string;
  parentTermId?: string;
  primaryLanguage: string;
  /** 语言 → 名称（中英等）；名称值与别名、term_id 一样参与归一冲突校验，并可被 resolveTerm 命中。 */
  names: Record<string, string>;
  aliases: readonly string[];
  owner: string;
}

export interface TaxonomyBinding {
  namespace: string;
  termId: string;
  taxonomyVersion: string;
  refKind: string;
  refId: string;
}

export interface ResolveTermQuery {
  taxonomyVersion: string;
  /** 命名空间；省略时跨命名空间解析，靠 dimension 消歧，仍有歧义返回 ambiguous。 */
  namespace?: string;
  alias: string;
  dimension?: string;
}

export type TermResolution =
  | { status: 'resolved'; termId: string }
  | { status: 'ambiguous'; candidates: string[] }
  | { status: 'unknown' };

export interface DeprecateTermInput {
  namespace: string;
  taxonomyVersion: string;
  termId: string;
  replacedBy: string;
}

export interface DeleteTermInput {
  namespace: string;
  taxonomyVersion: string;
  termId: string;
}

/** 读取面：一条已登记术语的完整投影（names/aliases 已解析为对象/数组）。 */
export interface TaxonomyTermView {
  taxonomyVersion: string;
  namespace: string;
  termId: string;
  dimension: string;
  parentTermId?: string;
  primaryLanguage: string;
  names: Record<string, string>;
  aliases: string[];
  status: 'active' | 'deprecated';
  replacedBy?: string;
  owner: string;
  issuedBy: string;
}

/** 读取查询：按版本读取，可限定命名空间（插件命名空间约定见 pluginNamespace）。 */
export interface ListTermsQuery {
  taxonomyVersion: string;
  namespace?: string;
}

/** 插件命名空间约定：同一插件自己的术语集中在 `plugin:<pluginId>`，与共享命名空间隔离。 */
export function pluginNamespace(pluginId: string): string {
  return `plugin:${pluginId}`;
}

export interface TaxonomyError extends Error {
  code: string;
}

/** 装载出的术语行：keys 为归一后可命中键（名称值 + 别名 + term_id）。 */
interface StoredTerm {
  namespace: string;
  termId: string;
  dimension: string;
  keys: string[];
}

const TERM_FIELDS = new Set(['taxonomyVersion', 'namespace', 'termId', 'dimension', 'parentTermId', 'primaryLanguage', 'names', 'aliases', 'owner']);
const BINDING_FIELDS = new Set(['namespace', 'termId', 'taxonomyVersion', 'refKind', 'refId']);
const DEPRECATE_FIELDS = new Set(['namespace', 'taxonomyVersion', 'termId', 'replacedBy']);
const DELETE_FIELDS = new Set(['namespace', 'taxonomyVersion', 'termId']);
const RESOLVE_FIELDS = new Set(['taxonomyVersion', 'namespace', 'alias', 'dimension']);
const LIST_FIELDS = new Set(['taxonomyVersion', 'namespace']);

function taxonomyError(code: string, message: string): TaxonomyError {
  return Object.assign(new Error(message), { code });
}

/** 归一键：NFKC + 去首尾空白 + 小写（与 EDC 族注册表同一比较基准）。 */
function termKey(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

/** 封闭键校验：输入对象只允许声明过的字段，多一个都拒。 */
function assertClosedKeys(input: object, allowed: ReadonlySet<string>, code: string): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw taxonomyError(code, `未知字段: ${key}`);
  }
}

/** 必填文本校验：按 [值, 字段名] 成对传入，缺字段、空串、非字符串一律拒。 */
function requireTexts(checks: ReadonlyArray<readonly [unknown, string]>, code: string): void {
  for (const [value, field] of checks) {
    if (typeof value !== 'string' || value.trim().length === 0) throw taxonomyError(code, `缺少必填字段: ${field}`);
  }
}

function termKeys(term: TaxonomyTermInput): string[] {
  return [...Object.values(term.names), ...term.aliases, term.termId].map(termKey);
}

function validateNames(names: Record<string, string>): void {
  if (names === null || typeof names !== 'object' || Array.isArray(names)) {
    throw taxonomyError('TAXONOMY_TERM_FIELD_MISSING', 'names 必须是语言→名称对象');
  }
  if (Object.keys(names).length === 0) throw taxonomyError('TAXONOMY_TERM_FIELD_MISSING', 'names 至少需要一个语言名称');
  for (const name of Object.values(names)) {
    if (typeof name !== 'string' || name.trim().length === 0) throw taxonomyError('TAXONOMY_TERM_FIELD_MISSING', 'names 的名称必须是非空字符串');
  }
}

function validateAliases(aliases: readonly string[]): void {
  if (!Array.isArray(aliases)) throw taxonomyError('TAXONOMY_TERM_FIELD_MISSING', 'aliases 必须是字符串数组');
  for (const alias of aliases) {
    if (typeof alias !== 'string' || alias.trim().length === 0) throw taxonomyError('TAXONOMY_TERM_FIELD_MISSING', '别名必须是非空字符串');
  }
}

function validateTermInput(term: TaxonomyTermInput, actor: string): void {
  assertClosedKeys(term, TERM_FIELDS, 'TAXONOMY_TERM_FIELD_UNKNOWN');
  requireTexts(
    [
      [term.taxonomyVersion, 'taxonomyVersion'],
      [term.namespace, 'namespace'],
      [term.termId, 'termId'],
      [term.dimension, 'dimension'],
      [term.primaryLanguage, 'primaryLanguage'],
      [term.owner, 'owner'],
      [actor, 'actor'],
    ],
    'TAXONOMY_TERM_FIELD_MISSING',
  );
  if (term.parentTermId !== undefined && (typeof term.parentTermId !== 'string' || term.parentTermId.trim().length === 0)) {
    throw taxonomyError('TAXONOMY_TERM_FIELD_MISSING', 'parentTermId 提供时必须是非空字符串');
  }
  validateNames(term.names);
  validateAliases(term.aliases);
}
