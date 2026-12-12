// KNW-20：来源登记与分片回链。登记受控正文类别/版本、原文定位、所有者与权利；
// 同一 (category, authority, locator_digest) 只算一个来源，重复导入不新建行；换版新增修订、旧行保留。
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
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

function maxRevision(db: DatabaseSync, sourceId: string): number {
  const row = db.prepare('SELECT MAX(revision) AS highest FROM knowledge_sources WHERE source_id=?').get(sourceId);
  const highest = row === undefined ? undefined : row.highest;
  return typeof highest === 'number' ? highest : 0;
}

function insertSourceRow(db: DatabaseSync, source: SourceRegistration, actor: string, sourceId: string, revision: number, locatorDigest: string): SourceRegistrationResult {
  db.prepare(
    `INSERT INTO knowledge_sources(
      source_id, revision, category, authority, locator, locator_digest, owner, rights, body_class, supersedes, derived_from, registered_by, registered_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    sourceId,
    revision,
    source.category,
    source.authority,
    JSON.stringify(source.locator),
    locatorDigest,
    source.owner,
    JSON.stringify(source.rights),
    source.bodyClass,
    source.supersedes === undefined ? null : source.supersedes,
    source.derivedFrom === undefined ? null : source.derivedFrom,
    actor,
    new Date().toISOString(),
  );
  return { sourceId, revision, created: true };
}

/** 未显式给出来源 ID：按 (category, authority, locator_digest) 去重，命中返回已有 source_id 且不新建行；未命中自动派生 ID。 */
function registerAutoSource(db: DatabaseSync, source: SourceRegistration, actor: string, locatorDigest: string): SourceRegistrationResult {
  const hit = db.prepare('SELECT source_id FROM knowledge_sources WHERE category=? AND authority=? AND locator_digest=? ORDER BY source_id LIMIT 1').get(source.category, source.authority, locatorDigest);
  if (hit !== undefined) {
    const sourceId = String(hit.source_id);
    return { sourceId, revision: maxRevision(db, sourceId), created: false };
  }
  const sourceId = 'src-' + digest([source.category, source.authority, source.locator]).slice(0, 24);
  return insertSourceRow(db, source, actor, sourceId, 1, locatorDigest);
}

/** KNW-26：来源换版的影响上报口——由 KnowledgeStore 实现（linkKnowledgeSource/knowledgeLinkedToSource）。
 *  登记路径只依赖该结构，不 import store，避免与 registry 形成循环引用；未装配时只登记、不记影响。 */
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
function registerPinnedSource(
  db: DatabaseSync,
  source: SourceRegistration,
  actor: string,
  locatorDigest: string,
  sourceId: string,
  revision: number | undefined,
  impact: SourceChangeImpactSink | undefined,
): SourceRegistrationResult {
  const highest = maxRevision(db, sourceId);
  if (revision === undefined) {
    if (highest > 0) return { sourceId, revision: highest, created: false };
    return insertSourceRow(db, source, actor, sourceId, 1, locatorDigest);
  }
  const existing = db.prepare('SELECT 1 FROM knowledge_sources WHERE source_id=? AND revision=?').get(sourceId, revision);
  if (existing !== undefined) throw sourceError('SOURCE_REVISION_EXISTS', `修订已登记: ${sourceId}@${revision}`);
  if (highest > 0 && revision <= highest) throw sourceError('SOURCE_REVISION_BACKWARD', `修订号必须递增: ${revision} <= ${highest}`);
  const result = insertSourceRow(db, source, actor, sourceId, revision, locatorDigest);
  // 首次登记不是变更事件；已有历史修订后的新修订才触发影响索引与重评。
  if (highest > 0) notifySourceChanged(impact, sourceId, actor);
  return result;
}

/** 登记来源（KNW-20）：权利校验、项目正文共享写入拒绝、按同一性去重；返回 source_id 与是否新建。
 *  KNW-26：显式给修订且来源已有历史修订 = 换版，登记后对引用该来源的知识记 SOURCE_CHANGED 影响。 */
export function registerSource(
  db: DatabaseSync,
  source: SourceRegistration,
  actor: string,
  impact?: SourceChangeImpactSink,
): SourceRegistrationResult {
  validateRegistration(source, actor);
  const locatorDigest = digest(source.locator);
  if (source.sourceId === undefined) return registerAutoSource(db, source, actor, locatorDigest);
  return registerPinnedSource(db, source, actor, locatorDigest, source.sourceId, source.revision, impact);
}

/** 分片连回来源与具体修订（幂等）；目标修订必须已登记，否则 SOURCE_REVISION_UNKNOWN。 */
export function linkChunkToSource(db: DatabaseSync, link: SourceLinkInput): void {
  assertClosedKeys(link, LINK_FIELDS, 'SOURCE_FIELD_UNKNOWN');
  if (!Number.isInteger(link.chunkId) || link.chunkId < 0) throw sourceError('SOURCE_FIELD_MISSING', 'chunkId 必须是非负整数');
  requireTexts([[link.sourceId, 'sourceId']], 'SOURCE_FIELD_MISSING');
  if (!Number.isInteger(link.revision) || link.revision < 1) throw sourceError('SOURCE_FIELD_MISSING', 'revision 必须是正整数');
  const registered = db.prepare('SELECT 1 FROM knowledge_sources WHERE source_id=? AND revision=?').get(link.sourceId, link.revision);
  if (registered === undefined) throw sourceError('SOURCE_REVISION_UNKNOWN', `来源修订未登记: ${link.sourceId}@${link.revision}`);
  db.prepare('INSERT OR IGNORE INTO knowledge_source_links(chunk_id, source_id, revision) VALUES(?,?,?)').run(link.chunkId, link.sourceId, link.revision);
}

/** 读取一个分片的全部回链（KNW-20 查询面）：返回 source_id 与 revision 对。 */
export function sourceLinksForChunk(db: DatabaseSync, chunkId: number): Array<{ sourceId: string; revision: number }> {
  const rows = db.prepare('SELECT source_id, revision FROM knowledge_source_links WHERE chunk_id=? ORDER BY source_id, revision').all(chunkId);
  const links: Array<{ sourceId: string; revision: number }> = [];
  for (const row of rows) {
    const sourceId = String(row.source_id);
    const revision = row.revision;
    if (typeof revision === 'number') links.push({ sourceId, revision });
  }
  return links;
}

/** 读取来源的全部修订行（换版后旧行仍在的核对面），按修订号升序。 */
export function sourceRevisions(db: DatabaseSync, sourceId: string): Array<{ revision: number; locatorDigest: SQLInputValue }> {
  const rows = db.prepare('SELECT revision, locator_digest FROM knowledge_sources WHERE source_id=? ORDER BY revision').all(sourceId);
  const result: Array<{ revision: number; locatorDigest: SQLInputValue }> = [];
  for (const row of rows) {
    const revision = row.revision;
    if (typeof revision === 'number') result.push({ revision, locatorDigest: row.locator_digest });
  }
  return result;
}
