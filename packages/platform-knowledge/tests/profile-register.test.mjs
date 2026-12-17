// PRJ-02/04 回归：项目档案抽取登记——同输入重复登记幂等（修订号不变、旧行不动）、
// 方案或 ALS 换版重抽产生新修订且旧修订原样保留、固定修订读不漂移（在途 Run 引用不变：
// 重抽后 profileRevision 仍取原修订，绑定快照的检索仍用已确认修订并如实带 pendingRevision）。
// 全部用临时目录合成库（PG 门面命名空间），夹具均为编造值，不指向任何真实项目。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KnowledgeService, KnowledgeStore } from '../lib/index.js';
import { registerProfileExtraction, profileRevision } from '../lib/profile/index.js';
import { confirmProjectProfile } from '../src/pg/store/profile-confirm.ts';

const hex = (ch) => ch.repeat(64);
const field = (value, confidence) => ({ value, confidence, evidence: [] });
const profile = (over = {}) => ({
  edcFamily: field('Rave', 'high'),
  edcVersion: field('v2.1', 'high'),
  studyType: field('interventional', 'high'),
  phase: field('III', 'high'),
  design: field('parallel', 'low'),
  visitStructureSummary: field('baseline, week 4', 'low'),
  therapeuticArea: field('oncology', 'unknown'),
  deliveryLanguage: field('zh-CN', 'high'),
  protocolVersion: field('v3.0', 'high'),
  alsVersion: field('v1.2', 'high'),
  ...over,
});
const registration = (digestSeed, over = {}) => ({
  projectId: 'proj-reg',
  inputDigest: hex(digestSeed),
  protocolVersion: 'v3.0',
  alsVersion: 'v1.2',
  document: profile(),
  actor: 'extractor-1',
  ...over,
});
const draft = (id) => ({
  knowledgeId: id, scope: 'project', projectId: 'proj-reg', pluginId: 'pk-register', kind: 'technical_method',
  title: `${id} 方法`, problemSignal: '信号', cause: '原因', method: '方法文本',
  scenarios: [], edc: ['Rave'], topics: ['row-logic'],
  preconditions: [], notApplicable: [], counterexamples: [], sources: [],
});

/** 合成库：经 KnowledgeStore 门面派生 PG 命名空间（schema 全量），连接契约供档案读写。 */
function openProfileDb(root) {
  const path = join(root, 'knowledge.sqlite');
  const store = new KnowledgeStore(path);
  return { store, conn: store.getConnection() };
}

const throwsCode = (fn, code) => assert.throws(fn, (error) => error.code === code);

test('PRJ-02: 同一输入重复登记幂等——修订号不变，不产生新修订', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-reg-idem-'));
  const { store, conn } = openProfileDb(root);
  try {
    const first = registerProfileExtraction(conn, registration('1'));
    assert.deepEqual(first, { projectId: 'proj-reg', revision: 1, created: true });
    const replay = registerProfileExtraction(conn, registration('1'));
    assert.deepEqual(replay, { projectId: 'proj-reg', revision: 1, created: false }, '同 inputDigest 重放返回原修订');
    const rows = conn.query("SELECT COUNT(*) AS n FROM project_profiles WHERE project_id='proj-reg'")[0];
    assert.equal(Number(rows.n), 1, '重复登记不新增修订行');
    // 档案形状拒收与摘要/版本校验在登记前完成，拒绝路径零写入。
    throwsCode(() => registerProfileExtraction(conn, registration('2', { inputDigest: 'short' })), 'PROFILE_INPUT_DIGEST_INVALID');
    throwsCode(() => registerProfileExtraction(conn, registration('2', { protocolVersion: '  ' })), 'PROFILE_INVALID');
    throwsCode(() => registerProfileExtraction(conn, registration('2', { document: { ...profile(), extra: field('x', 'high') } })), 'PROFILE_INVALID');
    const after = conn.query("SELECT COUNT(*) AS n FROM project_profiles WHERE project_id='proj-reg'")[0];
    assert.equal(Number(after.n), 1, '被拒登记不落行');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-04: 方案或 ALS 换版重抽产生新修订，旧修订原样保留', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-reg-rev-'));
  const { store, conn } = openProfileDb(root);
  try {
    registerProfileExtraction(conn, registration('1'));
    // 方案换版：inputDigest 不同 → 新修订；旧修订行不删不改。
    const protocolBump = registerProfileExtraction(conn, registration('2', { protocolVersion: 'v4.0', document: profile({ protocolVersion: field('v4.0', 'high') }) }));
    assert.deepEqual(protocolBump, { projectId: 'proj-reg', revision: 2, created: true });
    // ALS 换版：方案版本不变、ALS 版本变化（联合摘要不同）同样触发重抽。
    const alsBump = registerProfileExtraction(conn, registration('3', { alsVersion: 'v1.3', document: profile({ alsVersion: field('v1.3', 'high') }) }));
    assert.deepEqual(alsBump, { projectId: 'proj-reg', revision: 3, created: true });
    const rows = conn.query("SELECT COUNT(*) AS n FROM project_profiles WHERE project_id='proj-reg'")[0];
    assert.equal(Number(rows.n), 3, '三个输入各一修订');
    const old = profileRevision(conn, 'proj-reg', 1);
    assert.equal(old.inputDigest, hex('1'));
    assert.equal(old.protocolVersion, 'v3.0');
    assert.equal(old.alsVersion, 'v1.2');
    assert.equal(old.status, 'draft');
    assert.equal(old.actor, 'extractor-1');
    assert.deepEqual(old.document, profile(), '旧修订文档原样保留（低置信/未知项不补造）');
    assert.equal(profileRevision(conn, 'proj-reg', 2).protocolVersion, 'v4.0');
    assert.equal(profileRevision(conn, 'proj-reg', 3).alsVersion, 'v1.3');
    assert.equal(profileRevision(conn, 'proj-reg', 9), undefined, '不存在的修订返回 undefined，绝不回落最新');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-04: 重抽后旧 Run 记录引用不变——固定修订读不漂移，绑定快照仍用已确认修订', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-reg-run-'));
  const { store, conn } = openProfileDb(root);
  const service = new KnowledgeService(store);
  try {
    const seeded = store.insert(draft('knw-register-run'), 0);
    store.setState(seeded.knowledgeId, seeded.revision, 'ACTIVE', '测试激活');
    registerProfileExtraction(conn, registration('1'));
    confirmProjectProfile(conn, { projectId: 'proj-reg', revision: 1, actor: 'cra-1', reason: '核对无误' });
    const context = { pluginId: 'pk-register', projectId: 'proj-reg' };
    // 在途 Run：Run 创建时绑定固定知识修订集合与当时的档案依据。
    const snapshot = service.snapshot(context, 'run-register-1');
    const pinnedBefore = service.searchPinned(context, snapshot);
    assert.deepEqual(pinnedBefore.profileBasis, { revision: 1, status: 'confirmed' });
    assert.deepEqual(pinnedBefore.items.map((item) => `${item.knowledgeId}@${item.revision}`), ['knw-register-run@1']);
    const beforeRef = store.get(seeded.knowledgeId, seeded.revision);
    // 重抽：方案换版产生新修订（draft）。
    const bump = registerProfileExtraction(conn, registration('2', { protocolVersion: 'v4.0', document: profile({ protocolVersion: field('v4.0', 'high') }) }));
    assert.deepEqual(bump, { projectId: 'proj-reg', revision: 2, created: true });
    // 旧 Run 记录引用不变：绑定快照仍逐条命中原修订，内容摘要一致。
    const pinnedAfter = service.searchPinned(context, snapshot);
    assert.deepEqual(pinnedAfter.profileBasis, { revision: 1, status: 'confirmed', pendingRevision: 2 }, '读取仍取已确认的原修订并如实披露新草稿');
    assert.deepEqual(pinnedAfter.items.map((item) => `${item.knowledgeId}@${item.revision}`), ['knw-register-run@1']);
    const afterRef = store.get(seeded.knowledgeId, seeded.revision);
    assert.equal(afterRef.contentDigest, beforeRef.contentDigest, '原知识修订未被重抽改动');
    // 固定修订读：重抽后按修订号读原修订仍得原文，绝不漂移到新修订。
    const fixed = profileRevision(conn, 'proj-reg', 1);
    assert.equal(fixed.inputDigest, hex('1'));
    assert.equal(fixed.protocolVersion, 'v3.0');
    assert.deepEqual(fixed.document, profile());
    assert.equal(fixed.status, 'confirmed');
  } finally {
    service.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('PRJ-02: 服务面登记——operator/service 允许，agent 拒绝；actor 取连接身份', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-profile-reg-svc-'));
  const { store, conn } = openProfileDb(root);
  const service = new KnowledgeService(store);
  const operator = { actorId: 'op-register', kind: 'operator' };
  const agent = { actorId: 'agent-register', kind: 'agent' };
  try {
    const result = service.registerProfileExtraction(operator, registration('1'));
    assert.deepEqual(result, { projectId: 'proj-reg', revision: 1, created: true });
    const row = conn.query("SELECT actor FROM project_profiles WHERE project_id='proj-reg' AND revision=1")[0];
    assert.equal(row.actor, 'op-register', 'actor 来自连接身份而非输入');
    assert.throws(
      () => service.registerProfileExtraction(agent, registration('2')),
      /KNOWLEDGE_PROFILE_REGISTER_NOT_ALLOWED/,
    );
  } finally {
    service.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
