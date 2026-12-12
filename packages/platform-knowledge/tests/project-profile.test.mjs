// PRJ-01..05 回归：项目档案对象（固定十字段/封闭键/置信度）、修订登记幂等与换版、
// 低置信处置（confirmedFacts/pending/gate）、人工更正留痕与学习信号。全部用临时目录合成库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../lib/store.js';
import {
  parseProjectProfile,
  confirmedFacts,
  pendingConfirmations,
  toEdcProjectContext,
  gateOnProfile,
  registerProfileExtraction,
  profileRevision,
  applyCorrection,
  profileAudit,
} from '../lib/profile/index.js';

const field = (value, confidence, evidence = []) => ({ value, confidence, evidence });
const hex = (ch) => ch.repeat(64);
const profile = (over = {}) => ({
  edcFamily: field('Rave', 'high', [{ kind: 'protocol', locator: 'protocol.pdf#p.3', digest: hex('a') }]),
  edcVersion: field('v2.1', 'high', [{ kind: 'als', locator: 'als.xlsx#B2', digest: hex('b') }]),
  studyType: field('interventional', 'high', []),
  phase: field('III', 'high', []),
  design: field('parallel', 'low', []),
  visitStructureSummary: field('baseline, week 4, week 12', 'low', []),
  therapeuticArea: field('oncology', 'unknown', []),
  deliveryLanguage: field('zh-CN', 'high', []),
  protocolVersion: field('v3.0', 'high', [{ kind: 'protocol', locator: 'protocol.pdf#cover', digest: hex('c') }]),
  alsVersion: field('v1.2', 'high', [{ kind: 'als', locator: 'als.xlsx#A1', digest: hex('d') }]),
  ...over,
});

/** 合成库：先经 KnowledgeStore 建 v17 全量表（含 learning_cases），关闭后用裸连接做档案读写。 */
function openProfileDb(root) {
  const path = join(root, 'knowledge.sqlite');
  const store = new KnowledgeStore(path);
  store.close();
  return { path, db: new DatabaseSync(path) };
}

const throwsCode = (fn, code) => {
  assert.throws(fn, (error) => error.code === code);
};

test('PRJ-01: 档案解析固定十字段、封闭键与置信度/证据校验', () => {
  const document = profile();
  assert.deepEqual(parseProjectProfile(document), document);
  throwsCode(() => parseProjectProfile({ ...document, extraField: field('x', 'high') }), 'PROFILE_INVALID');
  const missing = { ...document };
  delete missing.phase;
  throwsCode(() => parseProjectProfile(missing), 'PROFILE_INVALID');
  throwsCode(() => parseProjectProfile(profile({ phase: field('III', 'medium') })), 'PROFILE_INVALID');
  throwsCode(() => parseProjectProfile(profile({ phase: field(42, 'high') })), 'PROFILE_INVALID');
  throwsCode(() => parseProjectProfile(profile({ design: field('p', 'low', [{ kind: 'pdf', locator: 'x', digest: 'y' }]) })), 'PROFILE_INVALID');
  throwsCode(() => parseProjectProfile(profile({ design: field('p', 'low', [{ kind: 'als', locator: '', digest: 'y' }]) })), 'PROFILE_INVALID');
});

test('PRJ-02: 登记幂等——同 input_digest 不建新修订，返回原修订', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-register-'));
  const { db } = openProfileDb(root);
  try {
    const input = {
      projectId: 'proj-a',
      inputDigest: hex('1'),
      protocolVersion: 'v3.0',
      alsVersion: 'v1.2',
      document: profile(),
      actor: 'extractor-1',
    };
    const first = registerProfileExtraction(db, input);
    assert.deepEqual(first, { projectId: 'proj-a', revision: 1, created: true });
    const again = registerProfileExtraction(db, input);
    assert.deepEqual(again, { projectId: 'proj-a', revision: 1, created: false });
    const rows = db.prepare('SELECT COUNT(*) n FROM project_profiles').get();
    assert.equal(rows.n, 1, '重复登记不得新增行');
    throwsCode(() => registerProfileExtraction(db, { ...input, inputDigest: 'not-a-digest' }), 'PROFILE_INPUT_DIGEST_INVALID');
    throwsCode(() => registerProfileExtraction(db, { ...input, document: { ...profile(), extra: 1 } }), 'PROFILE_INVALID');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-03: 低置信项不进已确认事实；EDC 口径与判定门控按置信度', () => {
  const document = profile();
  assert.deepEqual(confirmedFacts(document), {
    edcFamily: 'Rave',
    edcVersion: 'v2.1',
    studyType: 'interventional',
    phase: 'III',
    deliveryLanguage: 'zh-CN',
    protocolVersion: 'v3.0',
    alsVersion: 'v1.2',
  });
  assert.deepEqual(pendingConfirmations(document).sort(), ['design', 'visitStructureSummary']);
  assert.deepEqual(toEdcProjectContext(document), { edcFamily: 'Rave' });
  assert.deepEqual(toEdcProjectContext(profile({ edcFamily: field('Rave', 'low') })), { edcFamily: null }, '低置信按未知口径');
  assert.deepEqual(gateOnProfile(document, 'applicability'), { allowed: true, pending: [] });
  assert.deepEqual(gateOnProfile(profile({ alsVersion: field('v1.2', 'low') }), 'release'), { allowed: false, pending: ['alsVersion'] });
  assert.deepEqual(gateOnProfile(document, 'execution'), { allowed: false, pending: ['design', 'visitStructureSummary'] });
});

test('PRJ-04: 换版产生新修订，旧修订逐字段保留、按固定修订可读', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-revision-'));
  const { db } = openProfileDb(root);
  try {
    const v1 = profile();
    registerProfileExtraction(db, { projectId: 'proj-a', inputDigest: hex('1'), protocolVersion: 'v3.0', alsVersion: 'v1.2', document: v1, actor: 'extractor-1' });
    const v2 = profile({ protocolVersion: field('v4.0', 'high', [{ kind: 'protocol', locator: 'protocol-v4.pdf#cover', digest: hex('e') }]) });
    const second = registerProfileExtraction(db, { projectId: 'proj-a', inputDigest: hex('2'), protocolVersion: 'v4.0', alsVersion: 'v1.2', document: v2, actor: 'extractor-1' });
    assert.deepEqual(second, { projectId: 'proj-a', revision: 2, created: true });
    const reread1 = profileRevision(db, 'proj-a', 1);
    assert.equal(reread1.revision, 1);
    assert.deepEqual(reread1.document, v1, '旧修订原样保留，重抽不漂移');
    assert.equal(reread1.inputDigest, hex('1'));
    assert.equal(reread1.status, 'draft');
    const reread2 = profileRevision(db, 'proj-a', 2);
    assert.deepEqual(reread2.document, v2);
    assert.equal(reread2.protocolVersion, 'v4.0');
    assert.equal(profileRevision(db, 'proj-a', 3), undefined);
    assert.equal(profileRevision(db, 'proj-b', 1), undefined);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-05: 一次更正产生新修订 + 审计一条 + 学习信号一条', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-correction-'));
  const { db } = openProfileDb(root);
  try {
    registerProfileExtraction(db, { projectId: 'proj-a', inputDigest: hex('1'), protocolVersion: 'v3.0', alsVersion: 'v1.2', document: profile(), actor: 'extractor-1' });
    const correction = applyCorrection(db, {
      projectId: 'proj-a',
      baseRevision: 1,
      field: 'visitStructureSummary',
      value: 'baseline, week 2, week 8',
      evidence: [{ kind: 'als', locator: 'als.xlsx#D4', digest: hex('f') }],
      actor: 'cra-1',
      reason: 'ALS 单元格与原抽取不符',
    });
    assert.equal(correction.revision, 2);
    assert.ok(Number.isInteger(correction.auditSequence) && correction.auditSequence > 0);
    assert.ok(correction.learningCaseId);
    const revised = profileRevision(db, 'proj-a', 2);
    assert.deepEqual(revised.document.visitStructureSummary, {
      value: 'baseline, week 2, week 8',
      confidence: 'high',
      evidence: [{ kind: 'als', locator: 'als.xlsx#D4', digest: hex('f') }],
    });
    assert.equal(revised.document.edcFamily.value, 'Rave', '未更正字段自基线继承');
    const audit = profileAudit(db, 'proj-a');
    assert.equal(audit.length, 1);
    assert.equal(audit[0].action, 'correct');
    assert.equal(audit[0].field, 'visitStructureSummary');
    assert.equal(audit[0].actor, 'cra-1');
    assert.equal(audit[0].reason, 'ALS 单元格与原抽取不符');
    const signal = db.prepare('SELECT * FROM learning_cases WHERE case_id=?').get(correction.learningCaseId);
    assert.equal(signal.status, 'PENDING');
    assert.equal(signal.plugin_id, 'project-profile');
    assert.equal(signal.project_id, 'proj-a');
    const source = JSON.parse(signal.source_event);
    assert.equal(source.kind, 'business.clarified');
    assert.equal(source.contributor, 'cra-1');
    const counts = db.prepare('SELECT (SELECT COUNT(*) FROM project_profiles) profiles, (SELECT COUNT(*) FROM profile_audit) audits').get();
    assert.deepEqual({ profiles: counts.profiles, audits: counts.audits }, { profiles: 2, audits: 1 });
    throwsCode(() => applyCorrection(db, { projectId: 'proj-a', baseRevision: 1, field: 'noSuchField', value: 'x', evidence: [{ kind: 'als', locator: 'l', digest: 'd' }], actor: 'cra-1', reason: 'r' }), 'PROFILE_FIELD_INVALID');
    throwsCode(() => applyCorrection(db, { projectId: 'proj-a', baseRevision: 9, field: 'phase', value: 'II', evidence: [{ kind: 'als', locator: 'l', digest: 'd' }], actor: 'cra-1', reason: 'r' }), 'PROFILE_REVISION_NOT_FOUND');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-05: 更正遇到损坏的基线文档按领域错误拒收（PROFILE_DOCUMENT_CORRUPT）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-corrupt-'));
  const { db } = openProfileDb(root);
  try {
    registerProfileExtraction(db, { projectId: 'proj-a', inputDigest: hex('1'), protocolVersion: 'v3.0', alsVersion: 'v1.2', document: profile(), actor: 'extractor-1' });
    db.prepare("UPDATE project_profiles SET document='{not-json' WHERE project_id='proj-a' AND revision=1").run();
    throwsCode(
      () => applyCorrection(db, { projectId: 'proj-a', baseRevision: 1, field: 'phase', value: 'II', evidence: [{ kind: 'als', locator: 'l', digest: 'd' }], actor: 'cra-1', reason: 'r' }),
      'PROFILE_DOCUMENT_CORRUPT',
    );
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-05: 同一更正请求重放幂等——返回同一修订与原留痕，不新增任何行', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-replay-'));
  const { db } = openProfileDb(root);
  try {
    registerProfileExtraction(db, { projectId: 'proj-a', inputDigest: hex('1'), protocolVersion: 'v3.0', alsVersion: 'v1.2', document: profile(), actor: 'extractor-1' });
    const correction = {
      projectId: 'proj-a',
      baseRevision: 1,
      field: 'phase',
      value: 'II',
      evidence: [{ kind: 'protocol', locator: 'protocol.pdf#p.2', digest: hex('e') }],
      actor: 'cra-1',
      reason: '分期抽取有误',
    };
    const first = applyCorrection(db, correction);
    const replay = applyCorrection(db, correction);
    assert.deepEqual(replay, first, '重放返回首提的同一修订与留痕');
    const counts = db
      .prepare('SELECT (SELECT COUNT(*) FROM project_profiles) profiles, (SELECT COUNT(*) FROM profile_audit) audits, (SELECT COUNT(*) FROM learning_cases) signals')
      .get();
    assert.deepEqual({ profiles: counts.profiles, audits: counts.audits, signals: counts.signals }, { profiles: 2, audits: 1, signals: 1 });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('v17: v16 旧库（治理四表已在、无档案表）重开自动升到 20 并可登记档案', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-upgrade-'));
  const dbPath = join(root, 'knowledge.sqlite');
  // 先建 v17 全量表，再退回 v16 形态：DROP 档案两表、user_version=16，治理四表原样保留。
  const seeded = new KnowledgeStore(dbPath);
  seeded.close();
  const degraded = new DatabaseSync(dbPath);
  try {
    degraded.exec('BEGIN');
    degraded.exec('DROP TABLE project_profiles');
    degraded.exec('DROP TABLE profile_audit');
    degraded.exec('COMMIT');
    degraded.exec('PRAGMA user_version=16');
    const governance = degraded
      .prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE type='table' AND name IN ('taxonomy_terms','taxonomy_bindings','knowledge_sources','knowledge_source_links')")
      .get();
    assert.equal(governance.n, 4, 'v16 形态：治理四表已存在');
  } finally {
    degraded.close();
  }
  const reopened = new KnowledgeStore(dbPath);
  reopened.close();
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(Number(reader.prepare('PRAGMA user_version').get().user_version), 20);
    const names = reader
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('project_profiles','profile_audit') ORDER BY name")
      .all()
      .map((row) => row.name);
    assert.deepEqual(names, ['profile_audit', 'project_profiles']);
  } finally {
    reader.close();
  }
  const db = new DatabaseSync(dbPath);
  try {
    const registered = registerProfileExtraction(db, { projectId: 'proj-a', inputDigest: hex('1'), protocolVersion: 'v3.0', alsVersion: 'v1.2', document: profile(), actor: 'extractor-1' });
    assert.deepEqual(registered, { projectId: 'proj-a', revision: 1, created: true }, '升级后的库可直接登记档案');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
