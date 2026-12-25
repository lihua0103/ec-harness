/** KNW-19：通用 taxonomy 写入面（登记/读取/解析）的 PG 版。
 *
 *  与 SQLite 侧 taxonomy/terms.ts 同语义，SQL 未改写（同为参数化查询，占位符随桥转 $n）：
 *  校验（封闭键、必填、归一键 NFKC+小写）逐条搬移；表 taxonomy_terms/taxonomy_bindings 由
 *  pg/knowledge-schema.sql 建出。
 */
import type {
  ListTermsQuery,
  ResolveTermQuery,
  TaxonomyTermInput,
  TaxonomyTermView,
  TermResolution,
} from '../../taxonomy/terms.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

const TERM_FIELDS = new Set(['taxonomyVersion', 'namespace', 'termId', 'dimension', 'parentTermId', 'primaryLanguage', 'names', 'aliases', 'owner']);
const RESOLVE_FIELDS = new Set(['taxonomyVersion', 'namespace', 'alias', 'dimension']);
const LIST_FIELDS = new Set(['taxonomyVersion', 'namespace']);

/** 装载出的术语行：keys 为归一后可命中键（名称值 + 别名 + term_id）。 */
interface StoredTerm {
  namespace: string;
  termId: string;
  dimension: string;
  keys: string[];
}

function taxonomyError(code: string, message: string): Error & { code: string } {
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

function parseNameValues(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const values: string[] = [];
  for (const value of Object.values(parsed)) {
    if (typeof value === 'string' && value.length > 0) values.push(value);
  }
  return values;
}

function parseAliasValues(raw: unknown): string[] {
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
function loadNamespaceTerms(conn: PgKnowledgeConn, taxonomyVersion: string, namespace?: string): StoredTerm[] {
  const rows = namespace === undefined
    ? conn.query('SELECT namespace, term_id, dimension, names, aliases FROM taxonomy_terms WHERE taxonomy_version=?', [taxonomyVersion])
    : conn.query('SELECT namespace, term_id, dimension, names, aliases FROM taxonomy_terms WHERE taxonomy_version=? AND namespace=?', [taxonomyVersion, namespace]);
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

function assertTermAbsent(conn: PgKnowledgeConn, term: TaxonomyTermInput): void {
  const row = conn.query('SELECT 1 FROM taxonomy_terms WHERE taxonomy_version=? AND namespace=? AND term_id=?', [term.taxonomyVersion, term.namespace, term.termId])[0];
  if (row !== undefined) throw taxonomyError('TAXONOMY_TERM_EXISTS', `术语已登记: ${term.namespace}/${term.termId}@${term.taxonomyVersion}`);
}

/** 同 (taxonomy_version, namespace) 内，新术语的任何归一键都不得已被其他 term_id 占用。 */
function assertAliasesFree(conn: PgKnowledgeConn, term: TaxonomyTermInput): void {
  const claimed = new Map<string, string>();
  for (const row of loadNamespaceTerms(conn, term.taxonomyVersion, term.namespace)) {
    for (const key of row.keys) claimed.set(key, row.termId);
  }
  for (const key of termKeys(term)) {
    const holder = claimed.get(key);
    if (holder !== undefined) throw taxonomyError('TAXONOMY_ALIAS_CONFLICT', `别名冲突: 「${key}」已归属 ${holder}`);
  }
}

/** 登记一条 active 术语：封闭键校验 + 同版本同命名空间别名归一冲突校验，冲突抛 TAXONOMY_ALIAS_CONFLICT。
 *  K-17：检查与写入放同一事务，并用事务级 advisory lock 串行化同 (taxonomy_version, namespace)
 *  的并发登记——原「先查后插」无事务无唯一约束，并发可重复占用同一归一键。 */
export function registerTaxonomyTerm(conn: PgKnowledgeConn, term: TaxonomyTermInput, actor: string): void {
  validateTermInput(term, actor);
  conn.transaction(() => {
    conn.query('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', [term.taxonomyVersion, term.namespace]);
    assertTermAbsent(conn, term);
    assertAliasesFree(conn, term);
    conn.execute(
      `INSERT INTO taxonomy_terms(
        taxonomy_version, namespace, term_id, dimension, parent_term_id, primary_language, names, aliases, status, replaced_by, owner, issued_by
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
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
      ],
    );
  });
}

/** 按版本（可限定命名空间）列出术语：读取面按 namespace 过滤，插件术语与共享术语互不串味。
 *  只读，不改变任何行；未知命名空间返回空数组（不猜）。 */
export function listTaxonomyTerms(conn: PgKnowledgeConn, query: ListTermsQuery): TaxonomyTermView[] {
  assertClosedKeys(query, LIST_FIELDS, 'TAXONOMY_LIST_FIELD_UNKNOWN');
  requireTexts([[query.taxonomyVersion, 'taxonomyVersion']], 'TAXONOMY_TERM_FIELD_MISSING');
  if (query.namespace !== undefined) requireTexts([[query.namespace, 'namespace']], 'TAXONOMY_TERM_FIELD_MISSING');
  const rows = query.namespace === undefined
    ? conn.query(
      'SELECT taxonomy_version,namespace,term_id,dimension,parent_term_id,primary_language,names,aliases,status,replaced_by,owner,issued_by FROM taxonomy_terms WHERE taxonomy_version=? ORDER BY namespace,term_id',
      [query.taxonomyVersion],
    )
    : conn.query(
      'SELECT taxonomy_version,namespace,term_id,dimension,parent_term_id,primary_language,names,aliases,status,replaced_by,owner,issued_by FROM taxonomy_terms WHERE taxonomy_version=? AND namespace=? ORDER BY term_id',
      [query.taxonomyVersion, query.namespace],
    );
  return rows.map((row: PgRow) => {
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
      status: row.status === 'deprecated' ? 'deprecated' as const : 'active' as const,
      ...(row.replaced_by === null ? {} : { replacedBy: String(row.replaced_by) }),
      owner: String(row.owner),
      issuedBy: String(row.issued_by),
    };
  });
}

/** 按别名解析规范 term_id：未知返回 unknown；多术语候选先按 dimension 消歧，仍有歧义返回 ambiguous（待确认）。 */
export function resolveTaxonomyTerm(conn: PgKnowledgeConn, query: ResolveTermQuery): TermResolution {
  assertClosedKeys(query, RESOLVE_FIELDS, 'TAXONOMY_RESOLVE_FIELD_UNKNOWN');
  requireTexts(
    [
      [query.taxonomyVersion, 'taxonomyVersion'],
      [query.alias, 'alias'],
    ],
    'TAXONOMY_TERM_FIELD_MISSING',
  );
  let matches = loadNamespaceTerms(conn, query.taxonomyVersion, query.namespace).filter((row) => row.keys.includes(termKey(query.alias)));
  if (query.dimension !== undefined) matches = matches.filter((row) => row.dimension === query.dimension);
  const candidates = [...new Set(matches.map((row) => row.termId))].sort();
  if (candidates.length === 1) return { status: 'resolved', termId: candidates[0] };
  if (candidates.length === 0) return { status: 'unknown' };
  return { status: 'ambiguous', candidates };
}
