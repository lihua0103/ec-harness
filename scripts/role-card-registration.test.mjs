// WP-04 角色卡注册校验的合成自测：只用构造数据做反例，不读真实插件清单、不依赖构建产物。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkRoleCardRegistrations, LEGACY_ROLE_IDS } from './lib/role-card-registration.mjs';

const DICTIONARY = {
  roles: [
    { id: 'clinical.dbd' }, { id: 'clinical.dm' }, { id: 'clinical.dm-lead' },
    { id: 'clinical.dm-programmer' }, { id: 'clinical.medical' }, { id: 'clinical.pm' },
    { id: 'clinical.qc' }, { id: 'clinical.stats' },
  ],
};
const CARDS = [
  { id: 'clinical.dbd', version: '2.0.0' }, { id: 'clinical.dm', version: '2.0.0' },
  { id: 'clinical.dm-lead', version: '2.0.0' }, { id: 'clinical.dm-programmer', version: '2.0.0' },
  { id: 'clinical.medical', version: '2.0.0' }, { id: 'clinical.pm', version: '2.0.0' },
  { id: 'clinical.qc', version: '2.0.0' }, { id: 'clinical.stats', version: '2.0.0' },
];

function plugin(overrides = {}) {
  return {
    pluginId: 'dm-dvp',
    applicationId: 'ec.dvp',
    knowledgePluginId: 'dm-dvp',
    requirements: [{ id: 'clinical.dbd', version: '1.0.0' }, { id: 'clinical.dm', version: '1.0.0' }],
    ...overrides,
  };
}

test('existing five legacy ids at 1.0.0 and covered 2.0.0 declarations pass', () => {
  const plugins = [
    plugin({ requirements: LEGACY_ROLE_IDS.map((id) => ({ id, version: '1.0.0' })) }),
    plugin({ pluginId: 'dm-viz', knowledgePluginId: 'dm-viz', requirements: [{ id: 'clinical.stats', version: '2.0.0' }] }),
  ];
  assert.deepEqual(checkRoleCardRegistrations({ dictionary: DICTIONARY, cards: CARDS, plugins }), []);
});

test('a role id outside the dictionary fails', () => {
  const plugins = [plugin({ requirements: [{ id: 'clinical.nobody', version: '1.0.0' }] })];
  const problems = checkRoleCardRegistrations({ dictionary: DICTIONARY, cards: CARDS, plugins });
  assert.deepEqual(problems, ['dm-dvp: 角色 clinical.nobody 不在岗位字典']);
});

test('a 1.0.0 declaration for a non-legacy id fails', () => {
  const plugins = [plugin({ requirements: [{ id: 'clinical.qc', version: '1.0.0' }] })];
  const problems = checkRoleCardRegistrations({ dictionary: DICTIONARY, cards: CARDS, plugins });
  assert.deepEqual(problems, ['dm-dvp: 1.0.0 声明只允许既有五 ID，发现 clinical.qc']);
});

test('a 2.0.0 declaration without a 2.0 card fails', () => {
  const plugins = [plugin({ requirements: [{ id: 'clinical.stats', version: '2.0.0' }] })];
  const cardsWithoutStats = CARDS.filter((card) => card.id !== 'clinical.stats');
  const problems = checkRoleCardRegistrations({ dictionary: DICTIONARY, cards: cardsWithoutStats, plugins });
  assert.deepEqual(problems, ['dm-dvp: 2.0.0 声明缺对应的 2.0 角色卡 clinical.stats']);
});

test('unknown declaration versions fail', () => {
  const plugins = [plugin({ requirements: [{ id: 'clinical.dm', version: '3.0.0' }] })];
  const problems = checkRoleCardRegistrations({ dictionary: DICTIONARY, cards: CARDS, plugins });
  assert.deepEqual(problems, ['dm-dvp: 未知的声明版本 clinical.dm@3.0.0（只认 1.0.0 与 2.0.0）']);
});

test('a knowledgePluginId mismatch with the manifest pluginId fails', () => {
  const plugins = [plugin({ knowledgePluginId: 'other-plugin' })];
  const problems = checkRoleCardRegistrations({ dictionary: DICTIONARY, cards: CARDS, plugins });
  assert.deepEqual(problems, ['dm-dvp: application.json 的 knowledgePluginId=other-plugin 与知识清单 pluginId 不一致']);
});
