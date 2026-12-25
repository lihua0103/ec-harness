// WP-04 角色卡 2.0 的正反例：字典、卡、快照 v2、旧快照兼容、启用闸、十一张卡盘点。
// 全部使用构造数据与内置数据，不读真实插件清单（逐包检查在 scripts/role-card-registration.test.mjs）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROLE_DICTIONARY_V1,
  ROLE_CARDS_V2,
  loadRoleDictionary,
  parseRoleDictionary,
  parseRoleCardV2,
  createClinicalRoleSnapshotV2,
  parseClinicalRoleSnapshotV2,
  assertRoleCardsUsable,
  assertVerified,
} from '../lib/role-cards/index.js';
import { parseKnowledgeManifest, createClinicalRoleSnapshot, parseClinicalRoleSnapshot } from '../lib/index.js';

const dictionary = loadRoleDictionary();
const clone = (value) => structuredClone(value);

function manifestBase(overrides = {}) {
  return {
    schemaVersion: 2,
    pluginId: 'p',
    owner: 'P 维护者',
    source: 'src/knowledge-seeds.ts',
    taxonomy: { topics: ['t1', 't2'] },
    seeds: [{ knowledgeId: 'p.one', topics: ['t1'], claims: 1, validator: 'p-suite' }],
    validators: [{ id: 'p-suite', version: '1.0.0', covers: ['p.one'] }],
    capabilities: [{ tool: 'p_status', topics: ['t2'] }],
    noMethodKnowledge: [{ tool: 'p_ping', reason: '健康检查无方法语义' }],
    agent: {
      id: 'p.agent',
      version: '1.0.0',
      owner: 'P 维护者',
      topics: ['t1', 't2'],
      tools: [{ tool: 'p_status', topics: ['t2'] }],
      noMethodTools: [{ tool: 'p_ping', reason: '健康检查无方法语义' }],
    },
    feedback: { events: ['run.failed'], projectionVersion: '1' },
    goldenSet: { id: 'p.golden', version: '1', cases: [{ query: 't1 方法', expect: ['p.one'] }] },
    scope: { orgId: 'org-a', projects: ['proj-a'] },
    ...overrides,
  };
}

test('role dictionary parses the built-in data and keeps approval pending', () => {
  const parsed = parseRoleDictionary(ROLE_DICTIONARY_V1);
  assert.equal(parsed.schema, 'dsh.role-dictionary/1');
  assert.equal(parsed.approval.status, 'pending');
  assert.equal(loadRoleDictionary().schema, 'dsh.role-dictionary/1');
  assert.equal(Object.isFrozen(parsed.roles), true);
});

test('role dictionary rejects a missing approval element, unknown required ids and unknown keys', () => {
  const missingQa = clone(ROLE_DICTIONARY_V1);
  delete missingQa.approval.qa;
  assert.throws(() => parseRoleDictionary(missingQa), /ROLE_DICTIONARY_INVALID/);
  const missingStatus = clone(ROLE_DICTIONARY_V1);
  delete missingStatus.approval.status;
  assert.throws(() => parseRoleDictionary(missingStatus), /ROLE_DICTIONARY_INVALID/);
  const unknownRequired = clone(ROLE_DICTIONARY_V1);
  unknownRequired.requiredRoleIds = [...unknownRequired.requiredRoleIds, 'clinical.nobody'];
  assert.throws(() => parseRoleDictionary(unknownRequired), /ROLE_DICTIONARY_INVALID:required-role-id:clinical\.nobody/);
  assert.throws(() => parseRoleDictionary({ ...clone(ROLE_DICTIONARY_V1), extra: true }), /ROLE_DICTIONARY_INVALID:unknown-field/);
});

test('role cards v2 parse against the dictionary', () => {
  for (const card of ROLE_CARDS_V2) {
    const parsed = parseRoleCardV2(card, dictionary);
    assert.equal(parsed.version, '2.0.0');
    assert.equal(parsed.verification.status, 'pending');
    assert.equal(Object.isFrozen(parsed), true);
  }
});

test('role cards v2 reject missing fields, unknown keys, oversized guidance, A4 and unknown ids', () => {
  const noMission = clone(ROLE_CARDS_V2[0]);
  delete noMission.mission;
  assert.throws(() => parseRoleCardV2(noMission, dictionary), /ROLE_CARD_INVALID:unknown-field:mission|ROLE_CARD_INVALID:mission/);
  assert.throws(() => parseRoleCardV2({ ...clone(ROLE_CARDS_V2[0]), extra: 1 }, dictionary), /ROLE_CARD_INVALID:unknown-field:extra/);
  const longGuidance = clone(ROLE_CARDS_V2[0]);
  longGuidance.guidance = 'x'.repeat(4097);
  assert.throws(() => parseRoleCardV2(longGuidance, dictionary), /ROLE_CARD_INVALID:guidance/);
  const withA4 = clone(ROLE_CARDS_V2[0]);
  withA4.decisionRights = { ...withA4.decisionRights, A4: [] };
  assert.throws(() => parseRoleCardV2(withA4, dictionary), /ROLE_CARD_INVALID:decision-rights:A4/);
  assert.throws(() => parseRoleCardV2({ ...clone(ROLE_CARDS_V2[0]), id: 'clinical.nobody' }, dictionary), /ROLE_CARD_INVALID:unknown-id:clinical\.nobody/);
});

test('snapshot v2 round-trips and recomputes the digest', () => {
  const requirements = [
    { pluginId: 'dm-dvp', id: 'clinical.dbd', version: '2.0.0' },
    { pluginId: 'dm-viz', id: 'clinical.stats', version: '2.0.0' },
  ];
  const snapshot = createClinicalRoleSnapshotV2(ROLE_CARDS_V2, requirements);
  const parsed = parseClinicalRoleSnapshotV2(snapshot);
  assert.equal(parsed.version, '2');
  assert.equal(parsed.digest, snapshot.digest);
  assert.deepEqual(parsed.roles.map((role) => role.id), [...snapshot.roles].map((role) => role.id));

  const mutated = clone(snapshot);
  mutated.roles[0].mission = '手改后的使命';
  assert.throws(() => parseClinicalRoleSnapshotV2(mutated), /CLINICAL_ROLE_SNAPSHOT_DIGEST_MISMATCH/);
  assert.throws(() => parseClinicalRoleSnapshotV2({ ...clone(snapshot), extra: 1 }), /CLINICAL_ROLE_SNAPSHOT_UNKNOWN_FIELD:extra/);
  assert.throws(() => parseClinicalRoleSnapshotV2({ ...clone(snapshot), version: '3' }), /CLINICAL_ROLE_SNAPSHOT_VERSION_INVALID/);
});

test('v1 snapshots stay readable through the dispatching parse boundary', () => {
  const role = {
    id: 'clinical.dm',
    version: '1.0.0',
    topics: ['review'],
    capabilities: ['clinical.review'],
    priority: 10,
    guidance: 'Review synthetic clinical specifications.',
  };
  const manifest = parseKnowledgeManifest(manifestBase({
    clinicalRoles: [role],
    clinicalRoleRequirements: [{ id: 'clinical.stats', version: '2.0.0' }],
  }));
  const v1 = createClinicalRoleSnapshot([{ manifest, pluginVersion: '1.0.0' }]);
  const parsed = parseClinicalRoleSnapshot(v1);
  assert.equal(parsed.version, '1');
  assert.equal(parsed.digest, v1.digest);
  assert.deepEqual(parsed, v1);

  const requirements = [{ pluginId: 'dm-dvp', id: 'clinical.dbd', version: '2.0.0' }];
  const v2 = createClinicalRoleSnapshotV2(ROLE_CARDS_V2, requirements);
  const parsedV2 = parseClinicalRoleSnapshot(v2);
  assert.equal(parsedV2.version, '2');
  assert.deepEqual(parsedV2, parseClinicalRoleSnapshotV2(v2));
});

test('enablement gate blocks unverified cards for production but allows evaluation', () => {
  assert.throws(() => assertRoleCardsUsable(ROLE_CARDS_V2, 'production'), /ROLE_CARD_UNVERIFIED:clinical\.pm/);
  assert.doesNotThrow(() => assertRoleCardsUsable(ROLE_CARDS_V2, 'evaluation'));
  assert.throws(() => assertVerified(ROLE_CARDS_V2[0].verification), /ROLE_CARD_UNVERIFIED:pending/);

  const verified = { status: 'verified', businessRole: 'clinical.pm', qaRole: 'clinical.qa', verifiedAt: '2026-12-09' };
  assert.doesNotThrow(() => assertVerified(verified));
  assert.doesNotThrow(() => assertRoleCardsUsable([{ ...clone(ROLE_CARDS_V2[0]), verification: verified }], 'production'));
  const noQa = { status: 'verified', businessRole: 'clinical.pm', verifiedAt: '2026-12-09' };
  assert.throws(() => assertVerified(noQa), /ROLE_CARD_UNVERIFIED:qa-role-missing/);
  const noDate = { status: 'verified', businessRole: 'clinical.pm', qaRole: 'clinical.qa' };
  assert.throws(() => assertVerified(noDate), /ROLE_CARD_UNVERIFIED:verified-at-missing/);
});

test('eleven cards: five legacy ids unchanged, five later ids and the knowledge engineer present, all in the dictionary', () => {
  const ids = ROLE_CARDS_V2.map((card) => card.id).sort();
  assert.deepEqual(ids, [
    'clinical.dbd', 'clinical.dm', 'clinical.dm-lead', 'clinical.dm-programmer',
    'clinical.edc-builder', 'clinical.medical', 'clinical.pm', 'clinical.qc',
    'clinical.stat-programmer', 'clinical.stats', 'platform.knowledge-engineer',
  ]);
  assert.ok(ids.includes('clinical.stat-programmer'), '二期统计编程员卡在列');
  assert.ok(ids.includes('clinical.edc-builder'), '二期 EDC 构建师卡在列');
  assert.ok(ids.includes('platform.knowledge-engineer'), '知识库工程师卡在列');
  const dictionaryIds = new Set(dictionary.roles.map((entry) => entry.id));
  for (const card of ROLE_CARDS_V2) {
    assert.equal(dictionaryIds.has(card.id), true, `${card.id} missing from dictionary`);
    assert.equal(card.version, '2.0.0');
    assert.deepEqual(card.verification, { status: 'pending' });
  }
});
