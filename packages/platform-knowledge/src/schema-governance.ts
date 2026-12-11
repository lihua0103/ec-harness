// KNW-19/20（v16）：治理数据面表结构——通用 taxonomy（taxonomy_terms/taxonomy_bindings）
// 与来源登记（knowledge_sources/knowledge_source_links）。只新增表，不改动任何既有表的结构与数据。
import type { DatabaseSync } from 'node:sqlite';

/** KNW-19：taxonomy 术语表——版本化字典的条目；names/aliases 以 JSON 存储，归一冲突校验在写入侧（terms.ts）。 */
function createTaxonomyTerms(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS taxonomy_terms(
    taxonomy_version TEXT NOT NULL,
    namespace TEXT NOT NULL,
    term_id TEXT NOT NULL,
    dimension TEXT NOT NULL,
    parent_term_id TEXT,
    primary_language TEXT NOT NULL,
    names TEXT NOT NULL,
    aliases TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('active','deprecated')),
    replaced_by TEXT,
    owner TEXT NOT NULL,
    issued_by TEXT NOT NULL,
    PRIMARY KEY(taxonomy_version, namespace, term_id)
  ) STRICT;`);
}

/** KNW-19：taxonomy 引用表——记录「谁（ref_kind/ref_id）引用了哪个术语」，已引用项只能标废弃不能删除。 */
function createTaxonomyBindings(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS taxonomy_bindings(
    namespace TEXT NOT NULL,
    term_id TEXT NOT NULL,
    taxonomy_version TEXT NOT NULL,
    ref_kind TEXT NOT NULL,
    ref_id TEXT NOT NULL,
    PRIMARY KEY(namespace, term_id, taxonomy_version, ref_kind, ref_id)
  ) STRICT;`);
}

/** KNW-20：来源登记表——受控正文类别/版本、原文定位、所有者与权利；主键 (source_id, revision)，换版旧行保留。 */
function createKnowledgeSources(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_sources(
    source_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    category TEXT NOT NULL,
    authority TEXT NOT NULL,
    locator TEXT NOT NULL,
    locator_digest TEXT NOT NULL,
    owner TEXT NOT NULL,
    rights TEXT NOT NULL,
    body_class TEXT NOT NULL CHECK(body_class IN ('generic','project')),
    supersedes TEXT,
    derived_from TEXT,
    registered_by TEXT NOT NULL,
    registered_at TEXT NOT NULL,
    PRIMARY KEY(source_id, revision)
  ) STRICT;`);
}

/** KNW-20：分片回链表——把语料分片连回原文来源及具体修订。 */
function createKnowledgeSourceLinks(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_source_links(
    chunk_id INTEGER NOT NULL,
    source_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY(chunk_id, source_id, revision)
  ) STRICT;`);
}

/** v16 治理表建表入口：幂等（CREATE TABLE IF NOT EXISTS），在 KnowledgeStore 建表事务内调用。 */
export function applyGovernanceSchema(db: DatabaseSync): void {
  createTaxonomyTerms(db);
  createTaxonomyBindings(db);
  createKnowledgeSources(db);
  createKnowledgeSourceLinks(db);
}
