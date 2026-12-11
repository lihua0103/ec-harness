// KNW-19/20 回归：v16 治理表（taxonomy_terms/taxonomy_bindings/knowledge_sources/knowledge_source_links）、
// taxonomy 登记/解析/废弃与来源登记/换版/回链。全部用临时目录里的合成库，不依赖业务插件。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../lib/store.js';
import { applyGovernanceSchema } from '../lib/schema-governance.js';
import {
  registerTaxonomyTerm,
  resolveTerm,
  recordTaxonomyBinding,
  deprecateTerm,
  deleteTaxonomyTerm,
} from '../lib/taxonomy/index.js';
import { registerSource, linkChunkToSource, sourceRevisions, sourceLinksForChunk } from '../lib/sources/index.js';

const throwsCode = (fn, code) => {
  assert.throws(fn, (error) => error.code === code);
};

/** 函数级用例共用一个已建好 v16 治理表的内存外合成库（每个用例独立临时目录）。 */
function openGovernanceDb(root) {
  const db = new DatabaseSync(join(root, 'governance.sqlite'));
  applyGovernanceSchema(db);
  return db;
}

function term(extra = {}) {
  return {
    taxonomyVersion: 'v1',
    namespace: 'visit',
    termId: 'follow-up-visit',
    dimension: 'schedule',
    primaryLanguage: 'zh',
    names: { zh: '随访', en: 'Follow-up' },
    aliases: ['FU'],
    owner: 'governance-team',
    ...extra,
  };
}

function source(extra = {}) {
  return {
    category: 'regulatory-guidance',
    authority: 'NMPA',
    locator: { path: 'guidelines/gcp-2020.pdf', section: 'p.12' },
    owner: 'qa-team',
    rights: { purpose: 'compliance-review', audience: 'internal', license: 'CC-BY-4.0' },
    bodyClass: 'generic',
    shared: false,
    ...extra,
  };
}

test('v16: 新库 schema 版本为 17 且四张治理表存在', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-governance-schema-'));
  const store = new KnowledgeStore(join(root, 'knowledge.sqlite'));
  try {
    const db = new DatabaseSync(join(root, 'knowledge.sqlite'), { readOnly: true });
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 18);
      const tables = db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('taxonomy_terms','taxonomy_bindings','knowledge_sources','knowledge_source_links') ORDER BY name")
        .all()
        .map((row) => row.name);
      assert.deepEqual(tables, ['knowledge_source_links', 'knowledge_sources', 'taxonomy_bindings', 'taxonomy_terms']);
    } finally {
      db.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-19: 中英文别名（含大小写与全半角）命中同一规范 ID', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-governance-cnen-'));
  const db = openGovernanceDb(root);
  try {
    registerTaxonomyTerm(db, term(), 'steward-1');
    for (const alias of ['随访', 'FOLLOW-UP', 'follow-up', 'ＦＵ', ' FU ']) {
      const hit = resolveTerm(db, { taxonomyVersion: 'v1', namespace: 'visit', alias });
      assert.deepEqual(hit, { status: 'resolved', termId: 'follow-up-visit' }, `别名 ${alias} 应命中同一规范 ID`);
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-19: 同版本同命名空间别名冲突拒登记（别名与名称都算占用）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-governance-conflict-'));
  const db = openGovernanceDb(root);
  try {
    registerTaxonomyTerm(db, term(), 'steward-1');
    throwsCode(() => registerTaxonomyTerm(db, term({ termId: 'other-term', aliases: ['FU'] }), 'steward-1'), 'TAXONOMY_ALIAS_CONFLICT');
    throwsCode(
      () => registerTaxonomyTerm(db, term({ termId: 'other-term', names: { zh: '随访', en: 'Other' } }), 'steward-1'),
      'TAXONOMY_ALIAS_CONFLICT',
    );
    // 不同命名空间不受同命名空间冲突约束
    registerTaxonomyTerm(db, term({ namespace: 'adverse-event', termId: 'follow-up-contact' }), 'steward-1');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-19: 封闭键校验——登记与解析的未知字段被拒', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-governance-closed-'));
  const db = openGovernanceDb(root);
  try {
    throwsCode(() => registerTaxonomyTerm(db, term({ nick: 'x' }), 'steward-1'), 'TAXONOMY_TERM_FIELD_UNKNOWN');
    throwsCode(() => registerTaxonomyTerm(db, term({ owner: '' }), 'steward-1'), 'TAXONOMY_TERM_FIELD_MISSING');
    throwsCode(() => resolveTerm(db, { taxonomyVersion: 'v1', namespace: 'visit', alias: '随访', extra: 1 }), 'TAXONOMY_RESOLVE_FIELD_UNKNOWN');
    throwsCode(() => registerSource(db, source({ memo: 'x' }), 'registrar-1'), 'SOURCE_FIELD_UNKNOWN');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-19: 跨命名空间同名术语按命名空间或维度消歧，仍有歧义返回 ambiguous', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-governance-ambig-'));
  const db = openGovernanceDb(root);
  try {
    registerTaxonomyTerm(db, term({ termId: 'follow-up-visit', dimension: 'schedule' }), 'steward-1');
    registerTaxonomyTerm(db, term({ namespace: 'safety', termId: 'follow-up-call', dimension: 'contact' }), 'steward-1');
    const ambiguous = resolveTerm(db, { taxonomyVersion: 'v1', alias: 'follow-up' });
    assert.deepEqual(ambiguous, { status: 'ambiguous', candidates: ['follow-up-call', 'follow-up-visit'] });
    const byNamespace = resolveTerm(db, { taxonomyVersion: 'v1', namespace: 'visit', alias: 'follow-up' });
    assert.deepEqual(byNamespace, { status: 'resolved', termId: 'follow-up-visit' });
    const byDimension = resolveTerm(db, { taxonomyVersion: 'v1', alias: 'follow-up', dimension: 'contact' });
    assert.deepEqual(byDimension, { status: 'resolved', termId: 'follow-up-call' });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-19: 未知明确值返回 unknown（调用方须拒绝写入）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-governance-unknown-'));
  const db = openGovernanceDb(root);
  try {
    registerTaxonomyTerm(db, term(), 'steward-1');
    assert.deepEqual(resolveTerm(db, { taxonomyVersion: 'v1', namespace: 'visit', alias: 'adverse-event' }), { status: 'unknown' });
    assert.deepEqual(resolveTerm(db, { taxonomyVersion: 'v9', namespace: 'visit', alias: '随访' }), { status: 'unknown' });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-19: 已引用术语删除被拒；标废弃成功并记替代 ID；未引用可删除', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-governance-deprecate-'));
  const db = openGovernanceDb(root);
  try {
    registerTaxonomyTerm(db, term({ termId: 'visit-1', names: { zh: '访视' }, aliases: ['v1'] }), 'steward-1');
    recordTaxonomyBinding(db, { namespace: 'visit', termId: 'visit-1', taxonomyVersion: 'v1', refKind: 'dvp-page', refId: 'page-9' });
    throwsCode(() => deleteTaxonomyTerm(db, { namespace: 'visit', taxonomyVersion: 'v1', termId: 'visit-1' }), 'TAXONOMY_TERM_REFERENCED');
    deprecateTerm(db, { namespace: 'visit', taxonomyVersion: 'v1', termId: 'visit-1', replacedBy: 'visit-2' });
    const row = db.prepare("SELECT status, replaced_by FROM taxonomy_terms WHERE namespace='visit' AND term_id='visit-1' AND taxonomy_version='v1'").get();
    assert.deepEqual({ status: row.status, replacedBy: row.replaced_by }, { status: 'deprecated', replacedBy: 'visit-2' });
    // 未引用术语可以直接删除
    registerTaxonomyTerm(db, term({ termId: 'visit-temp', names: { zh: '临时访视' }, aliases: ['vt'] }), 'steward-1');
    deleteTaxonomyTerm(db, { namespace: 'visit', taxonomyVersion: 'v1', termId: 'visit-temp' });
    assert.equal(db.prepare("SELECT COUNT(*) n FROM taxonomy_terms WHERE term_id='visit-temp'").get().n, 0);
    throwsCode(
      () => deprecateTerm(db, { namespace: 'visit', taxonomyVersion: 'v1', termId: 'missing', replacedBy: 'visit-2' }),
      'TAXONOMY_TERM_UNKNOWN',
    );
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-19: 术语改名生成新 taxonomy_version，旧绑定按旧版可复算', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-governance-rename-'));
  const db = openGovernanceDb(root);
  try {
    registerTaxonomyTerm(db, term({ termId: 'adverse-event', names: { zh: '不良事件', en: 'Adverse Event' }, aliases: ['AE'] }), 'steward-1');
    recordTaxonomyBinding(db, { namespace: 'visit', termId: 'adverse-event', taxonomyVersion: 'v1', refKind: 'manifest', refId: 'plugin-x' });
    registerTaxonomyTerm(
      db,
      term({ taxonomyVersion: 'v2', termId: 'treatment-emergent', names: { zh: '不良事件', en: 'Adverse Event' }, aliases: ['AE'] }),
      'steward-2',
    );
    assert.deepEqual(resolveTerm(db, { taxonomyVersion: 'v1', namespace: 'visit', alias: 'AE' }), { status: 'resolved', termId: 'adverse-event' });
    assert.deepEqual(resolveTerm(db, { taxonomyVersion: 'v2', namespace: 'visit', alias: 'adverse event' }), {
      status: 'resolved',
      termId: 'treatment-emergent',
    });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-20: 缺来源权利（用途/受众/许可证任一）被拒', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-governance-rights-'));
  const db = openGovernanceDb(root);
  try {
    throwsCode(() => registerSource(db, source({ rights: { purpose: 'x', audience: 'internal' } }), 'registrar-1'), 'SOURCE_RIGHTS_MISSING');
    throwsCode(() => registerSource(db, source({ rights: { audience: 'internal', license: 'CC-BY-4.0' } }), 'registrar-1'), 'SOURCE_RIGHTS_MISSING');
    throwsCode(() => registerSource(db, source({ rights: {} }), 'registrar-1'), 'SOURCE_RIGHTS_MISSING');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-20: 携项目正文的共享写入被拒，非共享登记放行', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-governance-project-'));
  const db = openGovernanceDb(root);
  try {
    throwsCode(
      () => registerSource(db, source({ bodyClass: 'project', shared: true }), 'registrar-1'),
      'SOURCE_PROJECT_BODY_REJECTED',
    );
    const ok = registerSource(db, source({ bodyClass: 'project', shared: false }), 'registrar-1');
    assert.equal(ok.created, true);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-20: 同一来源重复导入不新增行且返回同一 source_id', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-governance-dedupe-'));
  const db = openGovernanceDb(root);
  try {
    const first = registerSource(db, source(), 'registrar-1');
    assert.equal(first.created, true);
    assert.ok(first.sourceId.startsWith('src-'));
    const second = registerSource(db, source({ owner: 'qa-team-b' }), 'registrar-2');
    assert.deepEqual(second, { sourceId: first.sourceId, revision: 1, created: false });
    assert.equal(db.prepare('SELECT COUNT(*) n FROM knowledge_sources').get().n, 1);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-20: 换版新增修订，旧修订行与旧定位保留', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-governance-revise-'));
  const db = openGovernanceDb(root);
  try {
    const first = registerSource(db, source(), 'registrar-1');
    const second = registerSource(
      db,
      source({ sourceId: first.sourceId, revision: 2, locator: { path: 'guidelines/gcp-2023.pdf', section: 'p.3' } }),
      'registrar-2',
    );
    assert.deepEqual({ sourceId: second.sourceId, revision: second.revision, created: second.created }, {
      sourceId: first.sourceId,
      revision: 2,
      created: true,
    });
    const revisions = sourceRevisions(db, first.sourceId);
    assert.deepEqual(revisions.map((row) => row.revision), [1, 2]);
    const oldRow = db.prepare('SELECT locator FROM knowledge_sources WHERE source_id=? AND revision=1').get(first.sourceId);
    assert.match(String(oldRow.locator), /gcp-2020\.pdf/, '旧修订的定位必须原样保留');
    throwsCode(
      () => registerSource(db, source({ sourceId: first.sourceId, revision: 1 }), 'registrar-3'),
      'SOURCE_REVISION_EXISTS',
    );
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-20: 分片链接已登记修订成功，未登记修订被拒', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-governance-link-'));
  const db = openGovernanceDb(root);
  try {
    const registered = registerSource(db, source(), 'registrar-1');
    linkChunkToSource(db, { chunkId: 101, sourceId: registered.sourceId, revision: 1 });
    assert.deepEqual(sourceLinksForChunk(db, 101), [{ sourceId: registered.sourceId, revision: 1 }]);
    throwsCode(
      () => linkChunkToSource(db, { chunkId: 102, sourceId: registered.sourceId, revision: 99 }),
      'SOURCE_REVISION_UNKNOWN',
    );
    throwsCode(() => linkChunkToSource(db, { chunkId: 103, sourceId: 'src-missing', revision: 1 }), 'SOURCE_REVISION_UNKNOWN');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// v15 → v16 升级回归：v16 只新增治理表，v15 旧库经正常入口重开须补表并升版本，既有业务数据不动。
const LEGACY_DRAFT = {
  knowledgeId: 'v15-legacy-method',
  scope: 'plugin',
  pluginId: 'upgrade-check-plugin',
  kind: 'technical_method',
  title: '升级前写入的方法',
  problemSignal: '旧库停在 v15 且无治理表',
  cause: 'schema 版本落后',
  method: '经正常入口重开触发补建',
  scenarios: ['review'],
  edc: [],
  topics: ['upgrade'],
  preconditions: ['v15 库里已有既有记录'],
  notApplicable: [],
  counterexamples: [],
  sources: [],
};

/** 建库并写入一条既有记录，再模拟 v15：DROP 四张治理表、user_version 退回 15。返回写入的记录。 */
function makeV15Library(root) {
  const dbPath = join(root, 'knowledge.sqlite');
  const store = new KnowledgeStore(dbPath);
  let record;
  try {
    record = store.insert(LEGACY_DRAFT, 0);
  } finally {
    store.close();
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('BEGIN');
    for (const name of ['knowledge_source_links', 'knowledge_sources', 'taxonomy_bindings', 'taxonomy_terms']) {
      db.exec(`DROP TABLE IF EXISTS ${name}`);
    }
    db.exec('COMMIT');
    db.exec('PRAGMA user_version=15');
  } finally {
    db.close();
  }
  return record;
}

// 两例顺序复用同一个 v15 库：先升级，再对该库重开验证幂等（node:test 同文件顺序执行）。
let upgradedRoot;
let upgradedRecord;

test('v16: v15 旧库重开升级到 17——补建四张治理表，既有记录逐字段不变', () => {
  upgradedRoot = mkdtempSync(join(tmpdir(), 'pk-governance-upgrade-'));
  const dbPath = join(upgradedRoot, 'knowledge.sqlite');
  upgradedRecord = makeV15Library(upgradedRoot);
  const reopened = new KnowledgeStore(dbPath);
  try {
    assert.deepEqual(reopened.get(upgradedRecord.knowledgeId), upgradedRecord, '升级后既有记录必须逐字段不变');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 18);
      const tables = db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('taxonomy_terms','taxonomy_bindings','knowledge_sources','knowledge_source_links') ORDER BY name")
        .all()
        .map((row) => row.name);
      assert.deepEqual(tables, ['knowledge_source_links', 'knowledge_sources', 'taxonomy_bindings', 'taxonomy_terms']);
    } finally {
      db.close();
    }
  } finally {
    reopened.close();
  }
});

test('v16: 升级后的库再次重开幂等——不报错，版本与既有记录不变', () => {
  const dbPath = join(upgradedRoot, 'knowledge.sqlite');
  const again = new KnowledgeStore(dbPath);
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 18);
    } finally {
      db.close();
    }
    assert.deepEqual(again.get(upgradedRecord.knowledgeId), upgradedRecord, '重开后既有记录必须不变');
  } finally {
    again.close();
    rmSync(upgradedRoot, { recursive: true, force: true });
  }
});
