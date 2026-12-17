// KNW-19/20 回归：v16 治理表（taxonomy_terms/taxonomy_bindings/knowledge_sources/knowledge_source_links）、
// taxonomy 登记/解析/废弃与来源登记/换版/回链。全部用临时目录里的合成库，不依赖业务插件。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KnowledgeStore } from '../lib/store.js';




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

