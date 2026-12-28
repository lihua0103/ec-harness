// 临床标准目录：数据完整性、角色映射、角色卡 standards 字段、manifest 注入与反误收检查。
// 只用内置数据与构造数据，不联网、不读真实业务数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CLINICAL_STANDARDS, standardsForRole, standardsGuidanceForRole } from '../src/clinical-standards.ts';
import { parseKnowledgeManifest } from '../lib/index.js';
import {
  ROLE_CARDS_V2,
  loadRoleDictionary,
  parseRoleCardV2,
} from '../lib/role-cards/index.js';

const SCENARIO_ROLES = [
  'clinical.dbd', 'clinical.edc-builder', 'clinical.dm-programmer', 'clinical.dm-lead',
  'clinical.dm', 'clinical.medical', 'clinical.stats', 'clinical.qc', 'clinical.pm', 'clinical.stat-programmer',
];
const ROLE_CARD_IDS_WITH_STANDARDS = new Set(SCENARIO_ROLES);
const dictionary = loadRoleDictionary();
const standardIds = new Set(CLINICAL_STANDARDS.map((standard) => standard.id));
const manifestPath = new URL('../knowledge/manifest.json', import.meta.url);
const manifestText = readFileSync(manifestPath, 'utf8');

test('every clinical standard declares identity, body, source, appliesTo and at least one valid rule', () => {
  assert.ok(CLINICAL_STANDARDS.length >= 11);
  assert.equal(Object.isFrozen(CLINICAL_STANDARDS), true);
  const seen = new Set();
  for (const standard of CLINICAL_STANDARDS) {
    assert.equal(typeof standard.id, 'string');
    assert.ok(standard.id.includes('.'), standard.id);
    assert.equal(seen.has(standard.id), false, `duplicate standard ${standard.id}`);
    seen.add(standard.id);
    assert.equal(standard.body === 'CDISC' || standard.body === 'company', true, standard.id);
    assert.ok(standard.name.zh && standard.name.en, standard.id);
    assert.ok(standard.version && standard.source, standard.id);
    assert.ok(Array.isArray(standard.appliesTo) && standard.appliesTo.length > 0, standard.id);
    assert.ok(Array.isArray(standard.rules) && standard.rules.length > 0, standard.id);
    assert.equal(Object.isFrozen(standard.rules), true);
    for (const rule of standard.rules) {
      assert.equal(typeof rule.id, 'string');
      assert.ok(rule.id.length > 0);
      assert.equal(rule.status === 'verified' || rule.status === 'draft', true, rule.id);
      assert.ok(typeof rule.text === 'string' && rule.text.trim().length > 0, rule.id);
      if (rule.status === 'draft') assert.ok(rule.source, rule.id);
    }
    assert.deepEqual(
      [...standard.appliesTo].sort(),
      [...SCENARIO_ROLES].filter((roleId) => standardsForRole(roleId).some((item) => item.id === standard.id)).sort(),
      standard.id,
    );
  }
});

test('standardsForRole returns only applicable standards and covers every scenario role', () => {
  for (const roleId of SCENARIO_ROLES) {
    const standards = standardsForRole(roleId);
    assert.ok(standards.length > 0, `${roleId} has no standard`);
    assert.equal(Object.isFrozen(standards), true);
    assert.equal(new Set(standards.map((standard) => standard.id)).size, standards.length, roleId);
    for (const standard of standards) {
      assert.ok(standardIds.has(standard.id), standard.id);
      assert.ok(standard.appliesTo.includes(roleId), `${standard.id} not applicable to ${roleId}`);
    }
  }
  assert.deepEqual(standardsForRole('clinical.unknown'), []);
  const dbdIds = standardsForRole('clinical.dbd').map((standard) => standard.id);
  assert.ok(dbdIds.includes('company.als-rave-conventions'), 'dbd keeps company ALS conventions');
  const programmerIds = standardsForRole('clinical.dm-programmer').map((standard) => standard.id);
  assert.ok(programmerIds.includes('company.dvp-template-schema'), 'dm-programmer keeps DVP schema');
  assert.equal(programmerIds.includes('company.als-rave-conventions'), false);
  const qcIds = standardsForRole('clinical.qc').map((standard) => standard.id);
  assert.ok(qcIds.includes('practice.consistency-check'));
  const pmIds = standardsForRole('clinical.pm').map((standard) => standard.id);
  assert.ok(pmIds.includes('practice.delivery-acceptance'));
});

test('role cards reference existing standards and the card contract rejects unknown standards', () => {
  for (const card of ROLE_CARDS_V2) {
    if (card.standards === undefined) {
      assert.equal(ROLE_CARD_IDS_WITH_STANDARDS.has(card.id), false, `${card.id} should declare standards`);
      continue;
    }
    assert.ok(ROLE_CARD_IDS_WITH_STANDARDS.has(card.id), `${card.id} unexpectedly declares standards`);
    assert.ok(Array.isArray(card.standards) && card.standards.length > 0, card.id);
    for (const standardId of card.standards) assert.ok(standardIds.has(standardId), `${card.id}:${standardId}`);
    assert.deepEqual(
      card.standards,
      standardsForRole(card.id).map((standard) => standard.id),
      card.id,
    );
    const parsed = parseRoleCardV2(card, dictionary);
    assert.deepEqual(parsed.standards, card.standards);
  }
  const base = structuredClone(ROLE_CARDS_V2.find((card) => card.id === 'clinical.dbd'));
  assert.throws(() => parseRoleCardV2({ ...base, standards: ['unknown.standard'] }, dictionary),
    /ROLE_CARD_INVALID:standards/);
  assert.throws(() => parseRoleCardV2({ ...base, standards: [42] }, dictionary),
    /ROLE_CARD_INVALID:standards/);
  assert.throws(() => parseRoleCardV2({ ...base, standards: 'cdisc.cdash' }, dictionary),
    /ROLE_CARD_INVALID:standards/);
  assert.doesNotThrow(() => parseRoleCardV2({ ...base, standards: [] }, dictionary));
  const withoutStandards = { ...base };
  delete withoutStandards.standards;
  assert.equal(parseRoleCardV2(withoutStandards, dictionary).standards, undefined);
});

test('standardsGuidanceForRole stays within 700 chars, groups by standard and marks draft rules', () => {
  for (const roleId of SCENARIO_ROLES) {
    const guidance = standardsGuidanceForRole(roleId);
    assert.ok(guidance.length > 0, roleId);
    assert.ok(guidance.length <= 700, `${roleId} guidance ${guidance.length} > 700`);
    assert.ok(guidance.startsWith('【遵循标准】'), roleId);
    const lines = guidance.split('\n');
    assert.ok(lines.length >= 2, roleId);
    const rules = standardsForRole(roleId).flatMap((standard) => standard.rules);
    assert.equal(lines.length, rules.length + 1, `${roleId} should have one line per rule`);
    rules.forEach((rule, index) => {
      const line = lines[index + 1];
      if (rule.status === 'draft') {
        assert.ok(line.includes('（待临床专家确认）'), `${roleId}:${rule.id} draft marker missing`);
      } else {
        assert.equal(line.includes('（待临床专家确认）'), false, `${roleId}:${rule.id} unexpected draft marker`);
      }
      assert.ok(line.includes(rule.text.replace(/。$/, '')), `${roleId}:${rule.id} text missing`);
    });
  }
  assert.equal(standardsGuidanceForRole('clinical.unknown'), '');
});

test('shipped manifest parses and all nine scenario roles carry standards guidance', () => {
  const manifest = parseKnowledgeManifest(JSON.parse(manifestText));
  const roles = manifest.clinicalRoles ?? [];
  assert.equal(roles.length, 19);
  for (const roleId of SCENARIO_ROLES) {
    const role = roles.find((entry) => entry.id === roleId);
    assert.ok(role, `${roleId} missing from manifest`);
    assert.ok(role.guidance.includes('【遵循标准】'), `${roleId} guidance lacks standards section`);
    assert.ok(role.guidance.endsWith(standardsGuidanceForRole(roleId)), `${roleId} guidance tail mismatch`);
    assert.ok(role.guidance.length <= 4096);
  }
});

test('manifest and standards never include unverified NYU or TRTP codes', () => {
  assert.equal(/NYU/.test(manifestText), false);
  assert.equal(/TRTP/.test(manifestText), false);
  const standardsText = JSON.stringify(CLINICAL_STANDARDS);
  assert.equal(/NYU/.test(standardsText), false);
  assert.equal(/TRTP/.test(standardsText), false);
});

test('verified rules only state verified facts and CDASH mapping stays draft', () => {
  const verifiedText = CLINICAL_STANDARDS
    .flatMap((standard) => standard.rules.filter((rule) => rule.status === 'verified').map((rule) => rule.text))
    .join('\n');
  for (const unverified of ['--TEST长名', '缺失分量连字符', '无O', 'VISITDY', '拆分≤4']) {
    assert.equal(verifiedText.includes(unverified), false, unverified);
  }
  const cdash = CLINICAL_STANDARDS.find((standard) => standard.id === 'cdisc.cdash').rules.find((rule) => rule.id === 'cdash-mapping');
  assert.equal(cdash.status, 'draft');
  assert.ok(cdash.text.startsWith('待确认：'));
  assert.ok(standardsGuidanceForRole('clinical.dm').includes('CDASH：（待临床专家确认）待确认：'));
});

test('draft practice notes are isolated under practice standards', () => {
  const consistency = CLINICAL_STANDARDS.find((standard) => standard.id === 'practice.consistency-check');
  const delivery = CLINICAL_STANDARDS.find((standard) => standard.id === 'practice.delivery-acceptance');
  assert.ok(consistency && delivery);
  assert.ok(consistency.rules.every((rule) => rule.status === 'draft'));
  assert.ok(delivery.rules.every((rule) => rule.status === 'draft'));
  const visitStandard = CLINICAL_STANDARDS.find((standard) => standard.id === 'cdisc.sdtmig-v3-3-visits');
  assert.ok(visitStandard.rules.some((rule) => rule.status === 'draft' && rule.text.includes('访视短码')));
  const codingStandard = CLINICAL_STANDARDS.find((standard) => standard.id === 'cdisc.sdtmig-v3-3-coding');
  assert.ok(codingStandard.rules.some((rule) => rule.status === 'draft' && rule.text.includes('ATC')));
});
