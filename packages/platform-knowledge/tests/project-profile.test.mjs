// PRJ-01..05 回归：项目档案对象（固定十字段/封闭键/置信度）、修订登记幂等与换版、
// 低置信处置（confirmedFacts/pending/gate）、人工更正留痕与学习信号。全部用临时目录合成库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KnowledgeStore } from '../lib/store.js';
import { parseProjectProfile, confirmedFacts, pendingConfirmations, toEdcProjectContext, gateOnProfile } from '../lib/profile/index.js';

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

