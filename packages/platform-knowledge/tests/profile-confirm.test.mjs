// PRJ-07 回归：档案确认流（本人不确认自己/只确认最新修订/重复确认幂等/审计留痕）、检索用档案
// 选择（confirmed 优先、无 confirmed 用最新草稿、有新修订带 pendingRevision）、检索不传档案时
// 按库内档案收窄并带 profileBasis、collectNarrowedPage 的逐页收窄行为。全部用临时目录合成库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KnowledgeService } from '../lib/index.js';
import { KnowledgeStore } from '../lib/store.js';
import { registerProfileExtraction } from '../lib/profile/index.js';
import { collectNarrowedPage } from '../src/applicability/profile-narrowing.ts';
import { confirmProjectProfile } from '../src/pg/store/profile-confirm.ts';
import { applyProfileCorrection } from '../src/pg/store/profile-correction.ts';
import { profileForRetrieval } from '../src/pg/store/search.ts';

const PLUGIN = 'pk-profile';
const field = (value, confidence, evidence = []) => ({ value, confidence, evidence });
const hex = (ch) => ch.repeat(64);
const profile = () => ({
  edcFamily: field('Rave', 'high', [{ kind: 'protocol', locator: 'protocol.pdf#p.3', digest: hex('a') }]),
  edcVersion: field('v2.1', 'high', [{ kind: 'als', locator: 'als.xlsx#B2', digest: hex('b') }]),
  studyType: field('interventional', 'high', []),
  phase: field('III', 'high', []),
  design: field('parallel', 'high', []),
  visitStructureSummary: field('baseline, week 4, week 12', 'high', []),
  therapeuticArea: field('oncology', 'high', []),
  deliveryLanguage: field('zh-CN', 'high', []),
  protocolVersion: field('v3.0', 'high', [{ kind: 'protocol', locator: 'protocol.pdf#cover', digest: hex('c') }]),
  alsVersion: field('v1.2', 'high', [{ kind: 'als', locator: 'als.xlsx#A1', digest: hex('d') }]),
});
const register = (conn, actor = 'extractor-1', digestSeed = '1') =>
  registerProfileExtraction(conn, {
    projectId: 'proj-a', inputDigest: hex(digestSeed), protocolVersion: 'v3.0', alsVersion: 'v1.2', document: profile(), actor,
  });
const throwsCode = (fn, code) => assert.throws(fn, (error) => error.code === code);

/** 合成库：经 KnowledgeStore 门面派生 PG 命名空间并建全量表，连接契约供档案读写（SQLite 文件口已退役）。 */
function openProfileDb(root) {
  const path = join(root, 'knowledge.sqlite');
  const store = new KnowledgeStore(path);
  return { path, store, conn: store.getConnection() };
}

const draft = (id, edc) => ({
  knowledgeId: id, scope: 'plugin', pluginId: PLUGIN, kind: 'technical_method',
  title: `${id} 方法`, problemSignal: '信号', cause: '原因', method: '方法文本',
  scenarios: [], edc, topics: ['row-logic'],
  preconditions: [], notApplicable: [], counterexamples: [], sources: [],
});
const ids = (result) => result.items.map((item) => item.knowledgeId).sort();


test('PRJ-07: 确认成功——状态置 confirmed，审计多一行 action=confirm', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-confirm-'));
  const { store, conn } = openProfileDb(root);
  try {
    register(conn);
    const confirmed = confirmProjectProfile(conn, { projectId: 'proj-a', revision: 1, actor: 'cra-1', reason: '低置信项已核对' });
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.revision, 1);
    const row = conn.query("SELECT status FROM project_profiles WHERE project_id='proj-a' AND revision=1")[0];
    assert.equal(row.status, 'confirmed');
    const audit = conn.query("SELECT * FROM profile_audit WHERE project_id='proj-a' AND action='confirm'");
    assert.equal(audit.length, 1);
    assert.equal(audit[0].field, '');
    assert.equal(audit[0].actor, 'cra-1');
    assert.equal(audit[0].reason, '低置信项已核对');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-07: 本人确认自己产出的档案被拒（PROFILE_CONFIRM_SELF_APPROVAL）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-self-'));
  const { store, conn } = openProfileDb(root);
  try {
    register(conn, 'extractor-1');
    throwsCode(
      () => confirmProjectProfile(conn, { projectId: 'proj-a', revision: 1, actor: 'extractor-1', reason: '自审' }),
      'PROFILE_CONFIRM_SELF_APPROVAL',
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-07: 更正出第 2 版后确认第 1 版被拒（PROFILE_REVISION_NOT_LATEST）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-latest-'));
  const { store, conn } = openProfileDb(root);
  try {
    register(conn);
    applyProfileCorrection(conn, {
      projectId: 'proj-a', baseRevision: 1, field: 'phase', value: 'II',
      evidence: [{ kind: 'protocol', locator: 'protocol.pdf#p.2', digest: hex('e') }], actor: 'cra-1', reason: '分期更正',
    });
    throwsCode(
      () => confirmProjectProfile(conn, { projectId: 'proj-a', revision: 1, actor: 'reviewer-1', reason: '确认旧版' }),
      'PROFILE_REVISION_NOT_LATEST',
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-07: 重复确认幂等——返回同一记录，审计行数不变', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-idem-'));
  const { store, conn } = openProfileDb(root);
  try {
    register(conn);
    const first = confirmProjectProfile(conn, { projectId: 'proj-a', revision: 1, actor: 'cra-1', reason: '首次确认' });
    const replay = confirmProjectProfile(conn, { projectId: 'proj-a', revision: 1, actor: 'cra-1', reason: '再次确认' });
    assert.deepEqual(replay, first);
    const audits = conn.query("SELECT COUNT(*) AS n FROM profile_audit WHERE project_id='proj-a' AND action='confirm'")[0];
    assert.equal(Number(audits.n), 1, '幂等重放不新增审计行');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-07: 不存在的修订被拒（PROFILE_REVISION_NOT_FOUND）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-miss-'));
  const { store, conn } = openProfileDb(root);
  try {
    register(conn);
    throwsCode(
      () => confirmProjectProfile(conn, { projectId: 'proj-a', revision: 9, actor: 'cra-1', reason: '确认' }),
      'PROFILE_REVISION_NOT_FOUND',
    );
    throwsCode(
      () => confirmProjectProfile(conn, { projectId: 'proj-b', revision: 1, actor: 'cra-1', reason: '确认' }),
      'PROFILE_REVISION_NOT_FOUND',
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-07: 检索用档案——无 confirmed 用最新草稿；确认后用 confirmed；新草稿带 pendingRevision', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-resolve-'));
  const { store, conn } = openProfileDb(root);
  try {
    assert.equal(profileForRetrieval(conn, 'proj-a'), undefined, '无任何修订返回 undefined');
    register(conn);
    let resolved = profileForRetrieval(conn, 'proj-a');
    assert.deepEqual(
      { status: resolved.status, revision: resolved.revision, pending: resolved.pendingRevision },
      { status: 'draft', revision: 1, pending: undefined },
    );
    assert.equal(resolved.profile.edcFamily.value, 'Rave');
    confirmProjectProfile(conn, { projectId: 'proj-a', revision: 1, actor: 'cra-1', reason: '核对无误' });
    resolved = profileForRetrieval(conn, 'proj-a');
    assert.deepEqual({ status: resolved.status, revision: resolved.revision, pending: resolved.pendingRevision }, { status: 'confirmed', revision: 1, pending: undefined });
    applyProfileCorrection(conn, {
      projectId: 'proj-a', baseRevision: 1, field: 'phase', value: 'II',
      evidence: [{ kind: 'protocol', locator: 'protocol.pdf#p.2', digest: hex('e') }], actor: 'cra-2', reason: '分期更正',
    });
    resolved = profileForRetrieval(conn, 'proj-a');
    assert.deepEqual(
      { status: resolved.status, revision: resolved.revision, pending: resolved.pendingRevision },
      { status: 'confirmed', revision: 1, pending: 2 },
      '确认后再更正出新草稿：仍用已确认那一版并带 pendingRevision',
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-07: 检索不传档案时按库内档案收窄，profileBasis 先 draft 后 confirmed', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-basis-'));
  const store = new KnowledgeStore(join(root, 'knowledge.sqlite'));
  const service = new KnowledgeService(store);
  const conn = store.getConnection();
  try {
    store.insert(draft('r-rave', ['Rave']), 0);
    store.insert(draft('r-zelta', ['zelta']), 0);
    store.setState('r-rave', 1, 'ACTIVE', '测试激活');
    store.setState('r-zelta', 1, 'ACTIVE', '测试激活');
    register(conn);
    const context = { pluginId: PLUGIN, projectId: 'proj-a' };
    const before = service.search(context, { states: ['ACTIVE'] });
    assert.deepEqual(ids(before), ['r-rave'], '草稿档案同样用于收窄（edcFamily 高置信）');
    assert.deepEqual(before.profileBasis, { revision: 1, status: 'draft' });
    const pinned = service.searchPinned(context, service.snapshot(context, 'run-basis'));
    assert.deepEqual(pinned.profileBasis, { revision: 1, status: 'draft' });
    confirmProjectProfile(conn, { projectId: 'proj-a', revision: 1, actor: 'cra-1', reason: '核对无误' });
    const after = service.search(context, { states: ['ACTIVE'] });
    assert.deepEqual(ids(after), ['r-rave']);
    assert.deepEqual(after.profileBasis, { revision: 1, status: 'confirmed' });
  } finally {
    service.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-07: collectNarrowedPage——第一页就凑满即停，不取后续页', () => {
  const flat = [candidateOf('rave-1', ['Rave']), candidateOf('rave-2', ['Rave']), candidateOf('rave-3', ['Rave'])];
  const { fetch, calls } = fakeFetch(flat);
  const page = collectNarrowedPage(fetch, { edcFamily: 'Rave' }, 0, 2);
  assert.equal(page.items.length, 2);
  assert.deepEqual(page.exclusions, []);
  assert.equal(calls(), 1);
  assert.equal(page.scanned, 2);
  assert.equal(page.truncated, false);
  assert.equal(page.nextOffset, 2);
});

test('PRJ-07: collectNarrowedPage——首页有排除项时继续取下一页凑满，exclusions 正确', () => {
  const flat = [candidateOf('zelta-1', ['zelta']), candidateOf('rave-1', ['Rave']), candidateOf('rave-2', ['Rave'])];
  const { fetch, calls } = fakeFetch(flat);
  const page = collectNarrowedPage(fetch, { edcFamily: 'Rave' }, 0, 2);
  assert.deepEqual(page.items.map((item) => item.knowledgeId), ['rave-1', 'rave-2']);
  assert.deepEqual(page.exclusions, [{ knowledgeId: 'zelta-1', revision: 1, reason: 'EDC_NOT_APPLICABLE' }]);
  assert.equal(calls(), 2);
  assert.equal(page.scanned, 3);
  assert.equal(page.truncated, false);
});

test('PRJ-07: collectNarrowedPage——取满 maxPages 仍未凑满且候选未尽时 truncated=true', () => {
  const flat = [
    candidateOf('zelta-1', ['zelta']), candidateOf('zelta-2', ['zelta']),
    candidateOf('zelta-3', ['zelta']), candidateOf('zelta-4', ['zelta']),
    candidateOf('rave-1', ['Rave']),
  ];
  const { fetch, calls } = fakeFetch(flat);
  const page = collectNarrowedPage(fetch, { edcFamily: 'Rave' }, 0, 2, 2);
  assert.deepEqual(page.items, []);
  assert.equal(page.exclusions.length, 4);
  assert.equal(page.truncated, true, '第 5 条（rave-1）在候选流中但未被扫描到');
  assert.equal(calls(), 2);
  assert.equal(page.nextOffset, 4);
});

test('PRJ-07: collectNarrowedPage——narrowing=null 只取第一页且不排除（保持原行为）', () => {
  const flat = [candidateOf('rave-1', ['Rave']), candidateOf('zelta-1', ['zelta']), candidateOf('rave-2', ['Rave'])];
  const { fetch, calls } = fakeFetch(flat);
  const page = collectNarrowedPage(fetch, null, 0, 2);
  assert.deepEqual(page.items.map((item) => item.knowledgeId), ['rave-1', 'zelta-1']);
  assert.deepEqual(page.exclusions, []);
  assert.equal(page.truncated, false);
  assert.equal(page.refs.length, 3, '无收窄时 refs 为首页全量 refs（与 ftsPage 原行为一致）');
  assert.equal(calls(), 1);
});

/** collectNarrowedPage 的最小候选切片：与 ProfileNarrowingCandidate 同构。 */
function candidateOf(id, edc) {
  return { knowledgeId: id, revision: 1, edc };
}

/** 内存假取页函数：refs 覆盖全量候选（与 store.ftsPage 的 refs 语义一致），calls 记录取页次数。 */
function fakeFetch(flat) {
  let count = 0;
  const refs = flat.map((item) => ({ id: item.knowledgeId, revision: 1, digest: `d-${item.knowledgeId}`, state: 'ACTIVE' }));
  return {
    fetch: (offset, limit) => {
      count += 1;
      return { items: flat.slice(offset, offset + limit), total: flat.length, refs };
    },
    calls: () => count,
  };
}
