// KNW-18：知识形态升级测试——模型请求一律拒绝、发布与变更引用两道必填、
// 升级方向与同级互转的拒绝码、入参校验，以及 isFormUpgrade 的升降组合。
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideFormPromotion, isFormUpgrade } from '../lib/consumption/form-promotion.js';

const baseRequest = () => ({
  knowledgeId: 'kb-card-001',
  revision: 3,
  from: 'card',
  to: 'decision-card',
  requester: 'operator',
  releaseId: 'rel-2026-06-01',
  changeRef: 'chg-2026-06-01',
});

const withRequest = (patch) => ({ ...baseRequest(), ...patch });

const denyCode = (result) => (result.ok === false ? result.code : undefined);

test('a model-requested promotion is rejected even with release and change references', () => {
  assert.equal(denyCode(decideFormPromotion(withRequest({ requester: 'model' }))), 'KNOWLEDGE_FORM_PROMOTION_MODEL_DRIVEN');
});

test('an operator promotion without a release reference is rejected', () => {
  assert.equal(denyCode(decideFormPromotion(withRequest({ releaseId: undefined }))), 'KNOWLEDGE_FORM_PROMOTION_RELEASE_REQUIRED');
});

test('an operator promotion with a release but no change reference is rejected', () => {
  assert.equal(denyCode(decideFormPromotion(withRequest({ changeRef: undefined }))), 'KNOWLEDGE_FORM_PROMOTION_CHANGE_REQUIRED');
});

test('a complete operator promotion passes via the software-release path with verbatim references', () => {
  const result = decideFormPromotion(withRequest({}));
  assert.equal(result.ok, true);
  assert.equal(result.via, 'software-release');
  assert.equal(result.knowledgeId, 'kb-card-001');
  assert.equal(result.revision, 3);
  assert.equal(result.from, 'card');
  assert.equal(result.to, 'decision-card');
  assert.equal(result.releaseId, 'rel-2026-06-01');
  assert.equal(result.changeRef, 'chg-2026-06-01');
});

test('same form, downgrades and same-rank moves are not upgrades', () => {
  assert.equal(denyCode(decideFormPromotion(withRequest({ from: 'card', to: 'card' }))), 'KNOWLEDGE_FORM_PROMOTION_NOT_AN_UPGRADE');
  assert.equal(denyCode(decideFormPromotion(withRequest({ from: 'skill', to: 'card' }))), 'KNOWLEDGE_FORM_PROMOTION_NOT_AN_UPGRADE');
  assert.equal(denyCode(decideFormPromotion(withRequest({ from: 'decision-card', to: 'checklist' }))), 'KNOWLEDGE_FORM_PROMOTION_NOT_AN_UPGRADE');
});

test('invalid knowledge id, revision or form is rejected as invalid input', () => {
  assert.equal(denyCode(decideFormPromotion(withRequest({ knowledgeId: '   ' }))), 'KNOWLEDGE_FORM_PROMOTION_INPUT_INVALID');
  assert.equal(denyCode(decideFormPromotion(withRequest({ revision: 0 }))), 'KNOWLEDGE_FORM_PROMOTION_INPUT_INVALID');
  assert.equal(denyCode(decideFormPromotion(withRequest({ to: 'workflow' }))), 'KNOWLEDGE_FORM_PROMOTION_INPUT_INVALID');
});

test('isFormUpgrade accepts every upgrade pair and rejects the reverse', () => {
  assert.equal(isFormUpgrade('card', 'decision-card'), true);
  assert.equal(isFormUpgrade('card', 'checklist'), true);
  assert.equal(isFormUpgrade('decision-card', 'skill'), true);
  assert.equal(isFormUpgrade('checklist', 'skill'), true);
  assert.equal(isFormUpgrade('decision-card', 'card'), false);
  assert.equal(isFormUpgrade('checklist', 'card'), false);
  assert.equal(isFormUpgrade('skill', 'decision-card'), false);
  assert.equal(isFormUpgrade('skill', 'checklist'), false);
});
