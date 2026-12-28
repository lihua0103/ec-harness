// 岗位经验目录与角色卡验证回执：字段派生非空、标准映射、经验提示注入、回执内容摘要绑定与篡改拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROLE_CARDS_V2,
  ROLE_CARD_VALIDATION_RECEIPTS,
  roleCatalogueForPlanner,
  roleCatalogueHas,
  roleExperienceBundleOf,
  roleExperienceGuidance,
  roleKnowledgeTopics,
  isIndependentReviewRole,
  validateRoleCardExperience,
  createRoleCardValidationReceipt,
  verifyRoleCardValidationReceipt,
  roleCardContentDigest,
} from '../lib/role-cards/index.js';

test('every role card derives non-empty experience fields and clinical cards declare experience levels', () => {
  for (const card of ROLE_CARDS_V2) {
    assert.ok(card.definitionOfDone.length > 0, `${card.id} definitionOfDone`);
    assert.ok(card.checklists.length > 0, `${card.id} checklists`);
    const rights = card.decisionRights;
    assert.ok(rights.A3.length + rights.A2.length + rights.A1.length > 0, `${card.id} decisionRights`);
    assert.ok(card.dataVisibility.length > 0, `${card.id} dataVisibility`);
    assert.ok(Array.isArray(card.traits) && card.traits.length > 0, `${card.id} traits`);
    if (card.id.startsWith('clinical.')) {
      assert.ok(card.experienceLevels?.includes('senior'), `${card.id} experienceLevels`);
    }
  }
  assert.equal(isIndependentReviewRole('clinical.qc'), true);
  assert.equal(isIndependentReviewRole('clinical.dm'), false);
});

test('role catalogue exposes every card to the planner and experience bundle carries mission/standards/lens', () => {
  const catalogue = roleCatalogueForPlanner();
  assert.equal(catalogue.length, ROLE_CARDS_V2.length);
  for (const card of ROLE_CARDS_V2) {
    assert.ok(catalogue.some((entry) => entry.id === card.id), card.id);
    const bundle = roleExperienceBundleOf(card.id);
    assert.ok(bundle, card.id);
    assert.equal(bundle.mission, card.mission);
  }
  assert.equal(roleCatalogueHas('clinical.qc'), true);
  assert.equal(roleCatalogueHas('clinical.unknown'), false);
  const guidance = roleExperienceGuidance('clinical.dm-programmer');
  assert.match(guidance, /使命：/);
  assert.match(guidance, /职责：/);
  assert.match(guidance, /完成判据：/);
  assert.match(guidance, /【遵循标准】/);
  assert.ok(roleKnowledgeTopics('clinical.dm-programmer').length > 0);
  assert.equal(roleExperienceGuidance('clinical.unknown'), '');
});

test('validation receipts are bound to card content digest; tampering invalidates them', () => {
  assert.equal(ROLE_CARD_VALIDATION_RECEIPTS.length, ROLE_CARDS_V2.length);
  for (const card of ROLE_CARDS_V2) {
    const result = validateRoleCardExperience(card);
    assert.equal(result.ok, true, `${card.id}: ${result.problems.join(',')}`);
    const receipt = ROLE_CARD_VALIDATION_RECEIPTS.find((entry) => entry.roleId === card.id);
    assert.ok(receipt, card.id);
    assert.equal(receipt.contentDigest, roleCardContentDigest(card));
    assert.equal(verifyRoleCardValidationReceipt(card, receipt), true, card.id);
    const tampered = { ...card, mission: `${card.mission}（篡改）` };
    assert.equal(verifyRoleCardValidationReceipt(tampered, receipt), false, card.id);
    assert.equal(createRoleCardValidationReceipt(tampered, { validatedAt: '2026-12-26T00:00:00.000Z' })?.contentDigest !== receipt.contentDigest, true);
  }
});

