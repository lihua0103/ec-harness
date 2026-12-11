// KNW-21 回归：regulation 类别现行性未知在检索结果条目上如实标注（currencyUnknown=true），
// 活库两条路径与固定快照路径一致透传、不改排序不排除；pendingEvidence/escalations 仅
// operator/validator/service 可见，agent 视角省略这两个字段（现行性标记不是权威摘要，仍保留）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { KnowledgeStore } from '../lib/store.js';

const PLUGIN = 'pk-disclosure';
const ctx = { pluginId: PLUGIN, projectId: 'proj-a' };

const AUTH = {
  unknownCurrencyReg: { category: 'regulation', authority: 'NMPA', currency: 'unknown' },
  verifiedMethod: { category: 'method', authority: 'METHODS-WG', currency: 'verified' },
  euReg: { category: 'regulation', authority: 'EMA', jurisdiction: ['EU'] },
  wgA: { category: 'method', authority: 'WG-A' },
  wgB: { category: 'method', authority: 'WG-B' },
};
/** 卡片元数据（KT-1 封闭形状）：conflictId 非空时声明一条 conflicts 冲突。 */
const card = (conflictId) => ({
  scenarioFamily: 'rule-design',
  appliesTo: { pageSet: ['EC'], edcFamilies: ['any'] },
  evidenceSlots: [{ slot: 'rule-source', sourcePriority: ['protocol'], requiredWhen: 'always' }],
  triage: [{ page: 'EC', rule: 'rule-1' }],
  conflictsWith: conflictId ? [{ knowledgeId: conflictId, relation: 'conflicts' }] : [],
});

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
const itemById = (result, id) => result.items.find((item) => item.knowledgeId === id);

test('KNW-21: regulation 现行性未知仍可检索，条目带 currencyUnknown=true（降级扫描与 FTS 路径一致）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-disclose-currency-'));
  const service = await setup(join(root, 'knowledge.sqlite'), [
    ['reg-unknown', AUTH.unknownCurrencyReg],
    ['method-plain', AUTH.verifiedMethod],
  ]);
  try {
    const scoped = service.search(ctx, { states: ['ACTIVE'] });
    assert.equal(scoped.searchMode, 'SCOPED_UNICODE_SUBSTRING');
    assert.deepEqual(ids(scoped), ['method-plain', 'reg-unknown'], '现行性未知不排除、不改序');
    assert.equal(itemById(scoped, 'reg-unknown').currencyUnknown, true);
    const queried = service.search(ctx, { query: 'report', states: ['ACTIVE'] });
    assert.ok(['FTS5_TRIGRAM', 'SCOPED_UNICODE_SUBSTRING'].includes(queried.searchMode));
    assert.equal(itemById(queried, 'reg-unknown').currencyUnknown, true, 'FTS 路径同样透传');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-21: 非 regulation 类别不带 currencyUnknown 标记', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-disclose-nonreg-'));
  const service = await setup(join(root, 'knowledge.sqlite'), [['method-plain', AUTH.verifiedMethod]]);
  try {
    const scoped = service.search(ctx, { states: ['ACTIVE'] });
    assert.equal('currencyUnknown' in itemById(scoped, 'method-plain'), false);
    const queried = service.search(ctx, { query: 'report', states: ['ACTIVE'] });
    assert.equal('currencyUnknown' in itemById(queried, 'method-plain'), false);
    const snapshot = service.snapshot(ctx, 'run-nonreg');
    const pinned = service.searchPinned(ctx, snapshot, { states: ['ACTIVE'] });
    assert.equal('currencyUnknown' in itemById(pinned, 'method-plain'), false);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-21: agent 视角无 pendingEvidence/escalations 字段，现行性标记仍保留', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-disclose-agent-'));
  const service = await setup(join(root, 'knowledge.sqlite'), [
    ['reg-unknown', AUTH.unknownCurrencyReg],
    ['reg-eu', AUTH.euReg],
    ['method-plain', AUTH.verifiedMethod],
    ['esc-card-a', AUTH.wgA, card('esc-card-b')],
    ['esc-card-b', AUTH.wgB, card('esc-card-a')],
  ]);
  try {
    const live = service.search(ctx, { states: ['ACTIVE'] });
    assert.equal(itemById(live, 'reg-unknown').currencyUnknown, true);
    assert.ok(!('pendingEvidence' in live), '活库 agent 视角省略 pendingEvidence');
    const snapshot = service.snapshot(ctx, 'run-agent');
    const pinned = service.searchPinned(ctx, snapshot, { states: ['ACTIVE'] });
    assert.equal(itemById(pinned, 'reg-unknown').currencyUnknown, true, 'agent 视角保留现行性标记');
    assert.ok(!('pendingEvidence' in pinned), 'agent 视角省略 pendingEvidence');
    assert.ok(!('escalations' in pinned), 'agent 视角省略 escalations');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('KNW-21: operator 视角仍带 pendingEvidence 与 escalations', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-disclose-operator-'));
  const service = await setup(join(root, 'knowledge.sqlite'), [
    ['reg-unknown', AUTH.unknownCurrencyReg],
    ['reg-eu', AUTH.euReg],
    ['method-plain', AUTH.verifiedMethod],
    ['esc-card-a', AUTH.wgA, card('esc-card-b')],
    ['esc-card-b', AUTH.wgB, card('esc-card-a')],
  ]);
  try {
    const live = service.search(ctx, { states: ['ACTIVE'], viewerKind: 'operator' });
    assert.deepEqual(live.pendingEvidence.find((p) => p.knowledgeId === 'reg-eu')?.fields, ['jurisdiction']);
    const snapshot = service.snapshot(ctx, 'run-operator');
    const pinned = service.searchPinned(ctx, snapshot, { states: ['ACTIVE'], viewerKind: 'operator' });
    assert.deepEqual(pinned.pendingEvidence.find((p) => p.knowledgeId === 'reg-eu')?.fields, ['jurisdiction']);
    assert.equal(pinned.escalations.length, 1);
    assert.deepEqual(pinned.escalations[0].knowledgeIds, ['esc-card-a', 'esc-card-b']);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
