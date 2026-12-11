// KNW-21 回归：权威元数据解析校验、适用性求值纯函数、三条检索路径统一判定（活库 + 固定快照）、
// 排序独立、跨权威升级事项。全部用临时目录合成库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { KnowledgeStore } from '../lib/store.js';
import { parseKnowledgeAuthority } from '../lib/authority/authority-meta.js';
import { evaluateAuthority } from '../lib/authority/evaluate.js';
import { deriveAuthorityEscalations } from '../lib/authority/escalation.js';
import { collectNarrowedPage } from '../lib/applicability/profile-narrowing.js';
import { parseProjectProfile } from '../lib/profile/index.js';

const PLUGIN = 'pk-authority';
const ctx = { pluginId: PLUGIN, projectId: 'proj-a' };

const AUTH = {
  expiredSop: { category: 'sop', authority: 'SOP-CTR-001', expiresAt: '2020-01-01' },
  euReg: { category: 'regulation', authority: 'EMA', jurisdiction: ['EU'] },
  projectOnly: { category: 'project-decision', authority: 'PROJ-DEC-1', conditions: [{ field: 'projectId', op: 'eq', value: 'proj-x' }] },
  generic: { category: 'method', authority: 'METHODS-WG', currency: 'verified' },
  unknownCurrencyReg: { category: 'regulation', authority: 'NMPA', currency: 'unknown' },
  wgA: { category: 'method', authority: 'WG-A' },
  wgB: { category: 'method', authority: 'WG-B' },
};
const field = (value, confidence) => ({ value, confidence, evidence: [] });
const profileOf = (edcFamily) =>
  parseProjectProfile({
    edcFamily, edcVersion: field(null, 'unknown'), studyType: field(null, 'unknown'), phase: field(null, 'unknown'),
    design: field(null, 'unknown'), visitStructureSummary: field(null, 'unknown'), therapeuticArea: field(null, 'unknown'),
    deliveryLanguage: field(null, 'unknown'), protocolVersion: field(null, 'unknown'), alsVersion: field(null, 'unknown'),
  });
const edcCondition = (value) => ({ category: 'method', authority: 'M-1', conditions: [{ field: 'edcFamily', op: 'eq', value }] });

function draft(id, authority, cardMeta) {
  return {
    knowledgeId: id, scope: 'plugin', pluginId: PLUGIN, kind: 'technical_method',
    title: `${id} report method`, problemSignal: '信号', cause: '原因', method: '方法文本',
    scenarios: [], edc: [], topics: ['row-logic'],
    preconditions: [], notApplicable: [], counterexamples: [], sources: [],
    ...(authority !== undefined ? { authority } : {}),
    ...(cardMeta !== undefined ? { cardMeta } : {}),
  };
}

/** 卡片元数据（KT-1 封闭形状）：conflictId 非空时声明一条 conflicts 冲突。 */
const card = (conflictId) => ({
  scenarioFamily: 'rule-design',
  appliesTo: { pageSet: ['EC'], edcFamilies: ['any'] },
  evidenceSlots: [{ slot: 'rule-source', sourcePriority: ['protocol'], requiredWhen: 'always' }],
  triage: [{ page: 'EC', rule: 'rule-1' }],
  conflictsWith: conflictId ? [{ knowledgeId: conflictId, relation: 'conflicts' }] : [],
});

async function setup(path, entries) {
  const service = new KnowledgeService(path);
  const writer = new KnowledgeStore(service.storePath);
  try {
    for (const [id, authority, cardMeta] of entries) {
      writer.insert(draft(id, authority, cardMeta), 0);
      writer.setState(id, 1, 'ACTIVE', '测试激活');
    }
  } finally {
    writer.close();
  }
  return service;
}

const ids = (result) => result.items.map((item) => item.knowledgeId).sort();
const pairs = (result) => result.excludedReasons.map((e) => `${e.knowledgeId}:${e.reason}`).sort();

test('KNW-21: parseKnowledgeAuthority 合法元数据通过并保留全部字段', () => {
  assert.deepEqual(parseKnowledgeAuthority(AUTH.expiredSop), AUTH.expiredSop);
  const full = parseKnowledgeAuthority({
    ...AUTH.euReg,
    effectiveFrom: '2020-01-01',
    expiresAt: '2030-12-31',
    currency: 'verified',
    conditions: [{ field: 'edcFamily', op: 'in', value: ['Rave', 'Zelta'] }],
    supportedActions: ['cite'],
    evidence: ['reg-2017/746#p.3'],
    templateSlots: ['header'],
  });
  assert.equal(full.category, 'regulation');
  assert.deepEqual(full.conditions, [{ field: 'edcFamily', op: 'in', value: ['Rave', 'Zelta'] }]);
  assert.deepEqual(full.templateSlots, ['header']);
});

test('KNW-21: 非法形状按错误码拒绝（类别/日期倒置/条件字段/模板缺槽位等）', () => {
  assert.throws(() => parseKnowledgeAuthority({ category: 'nope', authority: 'A' }), /KNOWLEDGE_AUTHORITY_INVALID/);
  assert.throws(() => parseKnowledgeAuthority({ category: 'sop', authority: '' }), /KNOWLEDGE_AUTHORITY_INVALID/);
  assert.throws(() => parseKnowledgeAuthority({ category: 'sop', authority: 'A', jurisdiction: ['EU', ''] }), /KNOWLEDGE_AUTHORITY_INVALID/);
  assert.throws(() => parseKnowledgeAuthority({ category: 'sop', authority: 'A', currency: 'fresh' }), /KNOWLEDGE_AUTHORITY_INVALID/);
  assert.throws(() => parseKnowledgeAuthority({ category: 'sop', authority: 'A', extra: 1 }), /KNOWLEDGE_AUTHORITY_INVALID/);
  assert.throws(
    () => parseKnowledgeAuthority({ category: 'sop', authority: 'A', effectiveFrom: '2026-01-01', expiresAt: '2020-01-01' }),
    /KNOWLEDGE_AUTHORITY_DATES_INVALID/,
  );
  assert.throws(() => parseKnowledgeAuthority({ category: 'sop', authority: 'A', expiresAt: '2020-13-01' }), /KNOWLEDGE_AUTHORITY_DATES_INVALID/);
  assert.throws(
    () => parseKnowledgeAuthority({ category: 'method', authority: 'M', conditions: [{ field: 'weather', op: 'eq', value: 'x' }] }),
    /KNOWLEDGE_AUTHORITY_CONDITION_INVALID/,
  );
  assert.throws(
    () => parseKnowledgeAuthority({ category: 'method', authority: 'M', conditions: [{ field: 'projectId', op: 'gt', value: 'x' }] }),
    /KNOWLEDGE_AUTHORITY_CONDITION_INVALID/,
  );
  assert.throws(
    () => parseKnowledgeAuthority({ category: 'method', authority: 'M', conditions: [{ field: 'projectId', op: 'in', value: [] }] }),
    /KNOWLEDGE_AUTHORITY_CONDITION_INVALID/,
  );
  assert.throws(() => parseKnowledgeAuthority({ category: 'template', authority: 'T-1' }), /KNOWLEDGE_AUTHORITY_INVALID:templateSlots/);
});

test('KNW-21: 不带 authority 的条目 body 里没有 authority 键；显式 null 同缺省；带 authority 的保留', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-authority-parse-'));
  const service = await setup(join(root, 'knowledge.sqlite'), [['auth-meta', AUTH.generic]]);
  const writer = new KnowledgeStore(service.storePath);
  try {
    writer.insert(draft('auth-plain'), 0);
    writer.insert({ ...draft('auth-null'), authority: null }, 0);
    assert.equal('authority' in writer.get('auth-plain'), false);
    assert.equal('authority' in writer.get('auth-null'), false);
    assert.deepEqual(writer.get('auth-meta').authority, AUTH.generic);
  } finally {
    writer.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-21: 求值纯函数——过期/未生效/异法域/法域未知/项目例外/通用/档案缺失/现行性未知', () => {
  const base = { now: '2026-06-01', profile: null };
  assert.deepEqual(evaluateAuthority(undefined, base), { applicable: true }, '无权威元数据不受影响');
  assert.deepEqual(evaluateAuthority(AUTH.expiredSop, base), { applicable: false, reason: 'AUTHORITY_EXPIRED' });
  assert.deepEqual(evaluateAuthority({ category: 'sop', authority: 'SOP-X', effectiveFrom: '2999-01-01' }, base), {
    applicable: false, reason: 'AUTHORITY_NOT_YET_EFFECTIVE',
  });
  assert.deepEqual(evaluateAuthority(AUTH.euReg, { ...base, jurisdiction: 'CN' }), { applicable: false, reason: 'JURISDICTION_MISMATCH' });
  assert.deepEqual(evaluateAuthority(AUTH.euReg, base), { pending: true, missingFields: ['jurisdiction'] }, '法域未知进待补证');
  assert.deepEqual(evaluateAuthority(AUTH.projectOnly, { ...base, projectId: 'proj-x' }), { applicable: true }, '项目例外命中适用');
  assert.deepEqual(evaluateAuthority(AUTH.projectOnly, { ...base, projectId: 'proj-a' }), { applicable: false, reason: 'CONDITION_MISMATCH' });
  assert.deepEqual(evaluateAuthority(AUTH.generic, base), { applicable: true }, '通用方法（无法域无条件）适用');
  const nullField = { now: '2026-06-01', profile: profileOf(field(null, 'high')) };
  assert.deepEqual(evaluateAuthority(edcCondition('Rave'), nullField), { pending: true, missingFields: ['edcFamily'] }, '档案字段 null 待补证');
  const unknownField = { now: '2026-06-01', profile: profileOf(field('Rave', 'unknown')) };
  assert.deepEqual(evaluateAuthority(edcCondition('Rave'), unknownField), { pending: true, missingFields: ['edcFamily'] }, '低置信待补证');
  assert.deepEqual(evaluateAuthority(edcCondition('Rave'), { now: '2026-06-01', profile: profileOf(field('Rave', 'high')) }), { applicable: true });
  assert.deepEqual(evaluateAuthority(AUTH.unknownCurrencyReg, base), { applicable: true, currencyUnknown: true }, '法规现行性未知如实标注');
  assert.deepEqual(
    evaluateAuthority({ category: 'method', authority: 'M', currency: 'unknown' }, base),
    { applicable: true },
    '非法规类别无现行性标注',
  );
});

test('KNW-21: 升级事项纯函数——主体不同产出一条，相同/缺元数据/不适用/重复均不产出', () => {
  const conflict = { knowledgeId: 'a', revision: 1, scenarioFamily: 'rule-design', with: 'b', relation: 'conflicts', status: 'PRESENT_IN_SNAPSHOT' };
  const lookupOf = (map) => (id) => map[id];
  const esc = deriveAuthorityEscalations([conflict], lookupOf({ a: draft('a', AUTH.wgA), b: draft('b', AUTH.wgB) }));
  assert.equal(esc.length, 1);
  assert.deepEqual(esc[0].knowledgeIds, ['a', 'b']);
  assert.deepEqual(esc[0].authorities, ['WG-A', 'WG-B']);
  assert.deepEqual(esc[0].categories, ['method', 'method']);
  assert.equal(esc[0].reason, 'AUTHORITY_CONFLICT');
  assert.deepEqual(deriveAuthorityEscalations([conflict], lookupOf({ a: draft('a', AUTH.wgA), b: draft('b', AUTH.wgA) })), [], '主体相同');
  assert.deepEqual(deriveAuthorityEscalations([conflict], lookupOf({ a: draft('a', AUTH.wgA), b: draft('b') })), [], '一方无元数据');
  assert.deepEqual(deriveAuthorityEscalations([conflict], lookupOf({ a: draft('a', AUTH.wgA) })), [], '一方不适用');
  const reversed = { ...conflict, knowledgeId: 'b', with: 'a' };
  assert.equal(deriveAuthorityEscalations([conflict, reversed], lookupOf({ a: draft('a', AUTH.wgA), b: draft('b', AUTH.wgB) })).length, 1, '按对去重');
});

test('KNW-21: 活库检索统一判定——items 只剩通用方法，排除原因逐条正确；agent 不带摘要，operator 带', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-authority-search-'));
  const service = await setup(join(root, 'knowledge.sqlite'), [
    ['auth-expired-sop', AUTH.expiredSop],
    ['auth-eu-regulation', AUTH.euReg],
    ['auth-project-method', AUTH.projectOnly],
    ['auth-generic-method', AUTH.generic],
  ]);
  try {
    const result = service.search(ctx, { query: 'report', states: ['ACTIVE'], jurisdiction: 'CN' });
    assert.ok(['FTS5_TRIGRAM', 'SCOPED_UNICODE_SUBSTRING'].includes(result.searchMode));
    assert.deepEqual(ids(result), ['auth-generic-method']);
    assert.deepEqual(pairs(result), [
      'auth-eu-regulation:JURISDICTION_MISMATCH',
      'auth-expired-sop:AUTHORITY_EXPIRED',
      'auth-project-method:CONDITION_MISMATCH',
    ]);
    assert.ok(result.excludedReasons.every((e) => e.authoritySummary === undefined), 'agent 视角不带权威摘要');
    const operator = service.search(ctx, { query: 'report', states: ['ACTIVE'], jurisdiction: 'CN', viewerKind: 'operator' });
    const expired = operator.excludedReasons.find((e) => e.knowledgeId === 'auth-expired-sop');
    assert.deepEqual(expired.authoritySummary, { category: 'sop', authority: 'SOP-CTR-001', expiresAt: '2020-01-01' });
    const eu = operator.excludedReasons.find((e) => e.knowledgeId === 'auth-eu-regulation');
    assert.deepEqual(eu.authoritySummary, { category: 'regulation', authority: 'EMA' });
    const withoutJurisdiction = service.search(ctx, { query: 'report', states: ['ACTIVE'], viewerKind: 'operator' });
    assert.deepEqual(ids(withoutJurisdiction), ['auth-eu-regulation', 'auth-generic-method'], '法域未知不排除只待补证');
    const pending = withoutJurisdiction.pendingEvidence.find((p) => p.knowledgeId === 'auth-eu-regulation');
    assert.deepEqual(pending.fields, ['jurisdiction']);
    assert.ok(!('pendingEvidence' in service.search(ctx, { query: 'report', states: ['ACTIVE'] })), 'agent 视角省略 pendingEvidence');
    const agentView = service.search(ctx, { query: 'report', states: ['ACTIVE'], jurisdiction: 'CN', viewerKind: 'agent' });
    assert.deepEqual(ids(agentView), ['auth-generic-method']);
    assert.ok(agentView.excludedReasons.every((e) => e.authoritySummary === undefined), 'agent 视角只给原因码');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-21: 固定快照检索同口径——items/excludedReasons 一致，无升级事项', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-authority-pinned-'));
  const service = await setup(join(root, 'knowledge.sqlite'), [
    ['auth-expired-sop', AUTH.expiredSop],
    ['auth-eu-regulation', AUTH.euReg],
    ['auth-project-method', AUTH.projectOnly],
    ['auth-generic-method', AUTH.generic],
  ]);
  try {
    const snapshot = service.snapshot(ctx, 'run-auth');
    const result = service.searchPinned(ctx, snapshot, { query: 'report', states: ['ACTIVE'], jurisdiction: 'CN' });
    assert.deepEqual(ids(result), ['auth-generic-method']);
    assert.deepEqual(pairs(result), [
      'auth-eu-regulation:JURISDICTION_MISMATCH',
      'auth-expired-sop:AUTHORITY_EXPIRED',
      'auth-project-method:CONDITION_MISMATCH',
    ]);
    assert.equal(result.escalations, undefined);
    const operator = service.searchPinned(ctx, snapshot, { query: 'report', states: ['ACTIVE'], jurisdiction: 'CN', viewerKind: 'validator' });
    assert.ok(operator.excludedReasons.every((e) => e.authoritySummary !== undefined));
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-21: 排序独立——条目加权威元数据前后剩余条目先后顺序不变', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-authority-order-'));
  const service = await setup(join(root, 'knowledge.sqlite'), [['auth-a'], ['auth-b'], ['auth-c']]);
  try {
    assert.deepEqual(service.search(ctx, { states: ['ACTIVE'] }).items.map((i) => i.knowledgeId), ['auth-a', 'auth-b', 'auth-c']);
    const writer = new KnowledgeStore(service.storePath);
    try {
      writer.setState('auth-b', 1, 'SUPERSEDED', { reason: 'replace' });
      writer.insert(draft('auth-b', AUTH.generic), 1);
      writer.setState('auth-b', 2, 'ACTIVE', '测试激活');
    } finally {
      writer.close();
    }
    const after = service.search(ctx, { states: ['ACTIVE'] }).items.map((i) => i.knowledgeId);
    assert.deepEqual(after, ['auth-a', 'auth-b', 'auth-c'], '权威元数据不改变顺序');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-21: 固定快照跨权威冲突——主体不同产一条升级，主体相同不产', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-authority-esc-'));
  const service = await setup(join(root, 'knowledge.sqlite'), [
    ['esc-card-a', AUTH.wgA, card('esc-card-b')],
    ['esc-card-b', AUTH.wgB, card('esc-card-a')],
  ]);
  try {
    const snapshot = service.snapshot({ pluginId: PLUGIN }, 'run-esc');
    const result = service.searchPinned({ pluginId: PLUGIN }, snapshot, { viewerKind: 'operator' });
    assert.equal(result.escalations.length, 1);
    assert.deepEqual(result.escalations[0], {
      knowledgeIds: ['esc-card-a', 'esc-card-b'],
      reason: 'AUTHORITY_CONFLICT',
      categories: ['method', 'method'],
      authorities: ['WG-A', 'WG-B'],
    });
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
  const sameRoot = mkdtempSync(join(tmpdir(), 'pk-authority-esc-same-'));
  const sameService = await setup(join(sameRoot, 'knowledge.sqlite'), [
    ['esc-card-a', AUTH.wgA, card('esc-card-b')],
    ['esc-card-b', AUTH.wgA, card('esc-card-a')],
  ]);
  try {
    const snapshot = sameService.snapshot({ pluginId: PLUGIN }, 'run-esc');
    const same = sameService.searchPinned({ pluginId: PLUGIN }, snapshot, { viewerKind: 'operator' });
    assert.equal(same.escalations, undefined, '主体相同无升级');
    assert.ok(!('escalations' in sameService.searchPinned({ pluginId: PLUGIN }, snapshot, {})), 'agent 视角省略 escalations');
  } finally {
    sameService.close();
    rmSync(sameRoot, { recursive: true, force: true });
  }
});

test('KNW-21: collectNarrowedPage 不传权威上下文时行为与之前逐字段一致', () => {
  const flat = [
    { knowledgeId: 'rave-1', revision: 1, edc: ['Rave'] },
    { knowledgeId: 'zelta-1', revision: 1, edc: ['zelta'] },
    { knowledgeId: 'rave-2', revision: 1, edc: ['Rave'] },
  ];
  let calls = 0;
  const fetch = (offset, limit) => {
    calls += 1;
    return { items: flat.slice(offset, offset + limit), total: flat.length };
  };
  const page = collectNarrowedPage(fetch, null, 0, 2);
  assert.deepEqual(Object.keys(page), ['items', 'exclusions', 'refs', 'nextOffset', 'total', 'scanned', 'truncated'], '无 pending 键');
  assert.deepEqual(page.items.map((i) => i.knowledgeId), ['rave-1', 'zelta-1']);
  assert.deepEqual(page.exclusions, []);
  const narrowed = collectNarrowedPage(fetch, { edcFamily: 'Rave' }, 0, 2);
  assert.deepEqual(Object.keys(narrowed), ['items', 'exclusions', 'refs', 'nextOffset', 'total', 'scanned', 'truncated'], '无 pending 键');
  assert.deepEqual(narrowed.items.map((i) => i.knowledgeId), ['rave-1', 'rave-2']);
  assert.deepEqual(narrowed.exclusions, [{ knowledgeId: 'zelta-1', revision: 1, reason: 'EDC_NOT_APPLICABLE' }]);
  assert.equal(calls, 3, '无收窄 1 次；收窄时首页排除后补取 1 页');
});
