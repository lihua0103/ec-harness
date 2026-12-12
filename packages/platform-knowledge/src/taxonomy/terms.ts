// KNW-19：通用 taxonomy 的写入与解析面。term_id/名称/别名经 NFKC + 小写归一后，
// 同 (taxonomy_version, namespace) 内一个归一键只归一个 term_id；解析仍有歧义或未知时由调用方拒写。
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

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

function parseNameValues(raw: SQLInputValue): string[] {
  if (typeof raw !== 'string') return [];
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const values: string[] = [];
  for (const value of Object.values(parsed)) {
    if (typeof value === 'string' && value.length > 0) values.push(value);
  }
  return values;
}

function parseAliasValues(raw: SQLInputValue): string[] {
  if (typeof raw !== 'string') return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  const values: string[] = [];
  for (const value of parsed) {
    if (typeof value === 'string' && value.length > 0) values.push(value);
  }
  return values;
}

/** 装载一个 taxonomy 版本（可限定命名空间）内的全部术语及其归一键。 */
function loadNamespaceTerms(db: DatabaseSync, taxonomyVersion: string, namespace?: string): StoredTerm[] {
  const rows =
    namespace === undefined
      ? db.prepare('SELECT namespace, term_id, dimension, names, aliases FROM taxonomy_terms WHERE taxonomy_version=?').all(taxonomyVersion)
      : db.prepare('SELECT namespace, term_id, dimension, names, aliases FROM taxonomy_terms WHERE taxonomy_version=? AND namespace=?').all(taxonomyVersion, namespace);
  const result: StoredTerm[] = [];
  for (const row of rows) {
    const termId = String(row.term_id);
    const keys = [...parseNameValues(row.names), ...parseAliasValues(row.aliases), termId].map(termKey);
    result.push({ namespace: String(row.namespace), termId, dimension: String(row.dimension), keys });
  }
  return result;
}

/** 术语自身声明的全部归一键：term_id、名称值与别名。 */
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

function assertTermAbsent(db: DatabaseSync, term: TaxonomyTermInput): void {
  const row = db.prepare('SELECT 1 FROM taxonomy_terms WHERE taxonomy_version=? AND namespace=? AND term_id=?').get(term.taxonomyVersion, term.namespace, term.termId);
  if (row !== undefined) throw taxonomyError('TAXONOMY_TERM_EXISTS', `术语已登记: ${term.namespace}/${term.termId}@${term.taxonomyVersion}`);
}

/** 同 (taxonomy_version, namespace) 内，新术语的任何归一键都不得已被其他 term_id 占用。 */
function assertAliasesFree(db: DatabaseSync, term: TaxonomyTermInput): void {
  const claimed = new Map<string, string>();
  for (const row of loadNamespaceTerms(db, term.taxonomyVersion, term.namespace)) {
    for (const key of row.keys) claimed.set(key, row.termId);
  }
  for (const key of termKeys(term)) {
    const holder = claimed.get(key);
    if (holder !== undefined) throw taxonomyError('TAXONOMY_ALIAS_CONFLICT', `别名冲突: 「${key}」已归属 ${holder}`);
  }
}

function insertTerm(db: DatabaseSync, term: TaxonomyTermInput, actor: string): void {
  db.prepare(
    `INSERT INTO taxonomy_terms(
      taxonomy_version, namespace, term_id, dimension, parent_term_id, primary_language, names, aliases, status, replaced_by, owner, issued_by
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    term.taxonomyVersion,
    term.namespace,
    term.termId,
    term.dimension,
    term.parentTermId === undefined ? null : term.parentTermId,
    term.primaryLanguage,
    JSON.stringify(term.names),
    JSON.stringify([...term.aliases]),
    'active',
    null,
    term.owner,
    actor,
  );
}

/** 登记一条 active 术语：封闭键校验 + 同版本同命名空间别名归一冲突校验，冲突抛 TAXONOMY_ALIAS_CONFLICT。 */
export function registerTaxonomyTerm(db: DatabaseSync, term: TaxonomyTermInput, actor: string): void {
  validateTermInput(term, actor);
  assertTermAbsent(db, term);
  assertAliasesFree(db, term);
  insertTerm(db, term, actor);
}

/** 按版本（可限定命名空间）列出术语：读取面按 namespace 过滤，插件术语与共享术语互不串味。
 *  只读，不改变任何行；未知命名空间返回空数组（不猜）。 */
export function listTaxonomyTerms(db: DatabaseSync, query: ListTermsQuery): TaxonomyTermView[] {
  assertClosedKeys(query, LIST_FIELDS, 'TAXONOMY_LIST_FIELD_UNKNOWN');
  requireTexts([[query.taxonomyVersion, 'taxonomyVersion']], 'TAXONOMY_TERM_FIELD_MISSING');
  if (query.namespace !== undefined) requireTexts([[query.namespace, 'namespace']], 'TAXONOMY_TERM_FIELD_MISSING');
  const rows =
    query.namespace === undefined
      ? db
          .prepare(
            'SELECT taxonomy_version,namespace,term_id,dimension,parent_term_id,primary_language,names,aliases,status,replaced_by,owner,issued_by FROM taxonomy_terms WHERE taxonomy_version=? ORDER BY namespace,term_id',
          )
          .all(query.taxonomyVersion)
      : db
          .prepare(
            'SELECT taxonomy_version,namespace,term_id,dimension,parent_term_id,primary_language,names,aliases,status,replaced_by,owner,issued_by FROM taxonomy_terms WHERE taxonomy_version=? AND namespace=? ORDER BY term_id',
          )
          .all(query.taxonomyVersion, query.namespace);
  return rows.map((row) => {
    const names = JSON.parse(String(row.names)) as Record<string, string>;
    return {
      taxonomyVersion: String(row.taxonomy_version),
      namespace: String(row.namespace),
      termId: String(row.term_id),
      dimension: String(row.dimension),
      ...(row.parent_term_id === null ? {} : { parentTermId: String(row.parent_term_id) }),
      primaryLanguage: String(row.primary_language),
      names,
      aliases: parseAliasValues(row.aliases),
      status: row.status === 'deprecated' ? 'deprecated' : 'active',
      ...(row.replaced_by === null ? {} : { replacedBy: String(row.replaced_by) }),
      owner: String(row.owner),
      issuedBy: String(row.issued_by),
    };
  });
}

/** 按别名解析规范 term_id：未知返回 unknown；多术语候选先按 dimension 消歧，仍有歧义返回 ambiguous（待确认）。 */
export function resolveTerm(db: DatabaseSync, query: ResolveTermQuery): TermResolution {
  assertClosedKeys(query, RESOLVE_FIELDS, 'TAXONOMY_RESOLVE_FIELD_UNKNOWN');
  requireTexts(
    [
      [query.taxonomyVersion, 'taxonomyVersion'],
      [query.alias, 'alias'],
    ],
    'TAXONOMY_TERM_FIELD_MISSING',
  );
  let matches = loadNamespaceTerms(db, query.taxonomyVersion, query.namespace).filter((row) => row.keys.includes(termKey(query.alias)));
  if (query.dimension !== undefined) matches = matches.filter((row) => row.dimension === query.dimension);
  const candidates = [...new Set(matches.map((row) => row.termId))].sort();
  if (candidates.length === 1) return { status: 'resolved', termId: candidates[0] };
  if (candidates.length === 0) return { status: 'unknown' };
  return { status: 'ambiguous', candidates };
}

function assertTermPresent(db: DatabaseSync, namespace: string, taxonomyVersion: string, termId: string): void {
  const row = db.prepare('SELECT 1 FROM taxonomy_terms WHERE taxonomy_version=? AND namespace=? AND term_id=?').get(taxonomyVersion, namespace, termId);
  if (row === undefined) throw taxonomyError('TAXONOMY_TERM_UNKNOWN', `术语未登记: ${namespace}/${termId}@${taxonomyVersion}`);
}

/** 记录一条引用（幂等）：术语必须已登记，用于「已引用项只能标废弃」的判定。 */
export function recordTaxonomyBinding(db: DatabaseSync, binding: TaxonomyBinding): void {
  assertClosedKeys(binding, BINDING_FIELDS, 'TAXONOMY_BINDING_FIELD_UNKNOWN');
  requireTexts(
    [
      [binding.namespace, 'namespace'],
      [binding.termId, 'termId'],
      [binding.taxonomyVersion, 'taxonomyVersion'],
      [binding.refKind, 'refKind'],
      [binding.refId, 'refId'],
    ],
    'TAXONOMY_BINDING_FIELD_MISSING',
  );
  assertTermPresent(db, binding.namespace, binding.taxonomyVersion, binding.termId);
  db.prepare('INSERT OR IGNORE INTO taxonomy_bindings(namespace, term_id, taxonomy_version, ref_kind, ref_id) VALUES(?,?,?,?,?)').run(
    binding.namespace,
    binding.termId,
    binding.taxonomyVersion,
    binding.refKind,
    binding.refId,
  );
}

/** 标废弃并记替代 ID（不删除行）：被引用的术语以此方式退出，旧绑定仍可按旧版复算。 */
export function deprecateTerm(db: DatabaseSync, input: DeprecateTermInput): void {
  assertClosedKeys(input, DEPRECATE_FIELDS, 'TAXONOMY_TERM_FIELD_UNKNOWN');
  requireTexts(
    [
      [input.namespace, 'namespace'],
      [input.taxonomyVersion, 'taxonomyVersion'],
      [input.termId, 'termId'],
      [input.replacedBy, 'replacedBy'],
    ],
    'TAXONOMY_TERM_FIELD_MISSING',
  );
  assertTermPresent(db, input.namespace, input.taxonomyVersion, input.termId);
  db.prepare('UPDATE taxonomy_terms SET status=?, replaced_by=? WHERE taxonomy_version=? AND namespace=? AND term_id=?').run(
    'deprecated',
    input.replacedBy,
    input.taxonomyVersion,
    input.namespace,
    input.termId,
  );
}

/** 删除未引用的术语；已被引用（存在绑定）则拒绝，只能走 deprecateTerm 标废弃。 */
export function deleteTaxonomyTerm(db: DatabaseSync, input: DeleteTermInput): void {
  assertClosedKeys(input, DELETE_FIELDS, 'TAXONOMY_TERM_FIELD_UNKNOWN');
  requireTexts(
    [
      [input.namespace, 'namespace'],
      [input.taxonomyVersion, 'taxonomyVersion'],
      [input.termId, 'termId'],
    ],
    'TAXONOMY_TERM_FIELD_MISSING',
  );
  assertTermPresent(db, input.namespace, input.taxonomyVersion, input.termId);
  const bound = db.prepare('SELECT 1 FROM taxonomy_bindings WHERE namespace=? AND term_id=? AND taxonomy_version=? LIMIT 1').get(input.namespace, input.termId, input.taxonomyVersion);
  if (bound !== undefined) throw taxonomyError('TAXONOMY_TERM_REFERENCED', `术语已被引用，只能标废弃不能删除: ${input.namespace}/${input.termId}`);
  db.prepare('DELETE FROM taxonomy_terms WHERE taxonomy_version=? AND namespace=? AND term_id=?').run(input.taxonomyVersion, input.namespace, input.termId);
}
