// 二期角色卡（ROL-09）的正反例：统计编程员与 EDC 构建师经现有注册边界入册、镜头结构校验、
// 在含这两个岗位的合成场景里各被选中一次。全部使用内置数据与构造数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROLE_CARD_EDC_BUILDER_V2,
  ROLE_CARD_STAT_PROGRAMMER_V2,
  loadRoleDictionary,
  parseRoleCardV2,
  createClinicalRoleSnapshotV2,
  parseClinicalRoleSnapshotV2,
  assertRoleCardsUsable,
} from '../lib/role-cards/index.js';

const dictionary = loadRoleDictionary();
const PHASE2_CARDS = [ROLE_CARD_STAT_PROGRAMMER_V2, ROLE_CARD_EDC_BUILDER_V2];
const PHASE2_IDS = ['clinical.stat-programmer', 'clinical.edc-builder'];

test('both phase-2 roles stay registered in the dictionary as R2 entries', () => {
  for (const id of PHASE2_IDS) {
    const entry = dictionary.roles.find((role) => role.id === id);
    assert.ok(entry, `${id} missing from dictionary`);
    assert.equal(entry.phase, 'R2');
    assert.equal(entry.digitization, 'digital');
  }
});

test('phase-2 cards register through the card boundary and fetch by id', () => {
  const registered = new Map();
  for (const card of PHASE2_CARDS) {
    const parsed = parseRoleCardV2(card, dictionary);
    registered.set(parsed.id, parsed);
  }
  assert.deepEqual([...registered.keys()].sort(), [...PHASE2_IDS].sort());
  for (const id of PHASE2_IDS) {
    const card = registered.get(id);
    assert.equal(card.version, '2.0.0');
    assert.equal(card.verification.status, 'pending');
    assert.equal(Object.isFrozen(card), true);
    const entry = dictionary.roles.find((role) => role.id === id);
    assert.deepEqual(card.names, { zh: entry.names.zh, en: entry.names.en });
  }
  assert.equal(registered.get('clinical.stat-programmer').names.en, 'Statistical Programmer');
  assert.equal(registered.get('clinical.edc-builder').names.en, 'EDC Build Programmer');
});

test('phase-2 knowledge lenses keep the closed four-part structure', () => {
  const topicsById = new Map(PHASE2_CARDS.map((card) => [card.id, parseRoleCardV2(card, dictionary).knowledgeLens]));
  for (const id of PHASE2_IDS) {
    const lens = topicsById.get(id);
    assert.deepEqual(Object.keys(lens), ['topics', 'scenarioFamilies', 'pageSets', 'edcFamilies']);
    assert.ok(lens.topics.length > 0, `${id} has no lens topics`);
    assert.deepEqual(lens.scenarioFamilies, []);
    assert.deepEqual(lens.pageSets, []);
  }
  assert.deepEqual(topicsById.get('clinical.stat-programmer').topics, ['analysis', 'programming']);
  assert.deepEqual(topicsById.get('clinical.edc-builder').topics, ['database-design', 'edc-build']);
  assert.deepEqual(topicsById.get('clinical.stat-programmer').edcFamilies, []);
  assert.deepEqual(topicsById.get('clinical.edc-builder').edcFamilies, ['rave', 'zelta']);
});

test('a synthetic scenario requiring both roles selects each phase-2 card exactly once', () => {
  const requirements = [
    { pluginId: 'edc-build', id: 'clinical.edc-builder', version: '2.0.0' },
    { pluginId: 'dm-tlf', id: 'clinical.stat-programmer', version: '2.0.0' },
  ];
  const snapshot = createClinicalRoleSnapshotV2(PHASE2_CARDS, requirements);
  const parsed = parseClinicalRoleSnapshotV2(snapshot);
  const counts = new Map();
  for (const role of parsed.roles) counts.set(role.id, (counts.get(role.id) ?? 0) + 1);
  for (const id of PHASE2_IDS) assert.equal(counts.get(id), 1, `${id} selected ${counts.get(id) ?? 0} times`);
  for (const requirement of parsed.requirements) {
    const selected = parsed.roles.find((role) => role.id === requirement.id);
    assert.ok(selected, `${requirement.id} not selected`);
    assert.equal(selected.version, requirement.version);
  }
});

test('phase-2 cards pass the enablement gate for evaluation but not for production', () => {
  assert.doesNotThrow(() => assertRoleCardsUsable(PHASE2_CARDS, 'evaluation'));
  assert.throws(() => assertRoleCardsUsable(PHASE2_CARDS, 'production'), /ROLE_CARD_UNVERIFIED:clinical\.stat-programmer/);
});
