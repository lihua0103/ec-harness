/** 问题分类与归属纯逻辑：四类归属与工作台常量表逐项一致；未声明与非法映射都归澄清且标记
 *  declared=false；负责人只取真实存在的 createdBy 或该类默认责任人，拿不到为 null；
 *  只有业务复核且档位 A1 进入人的待办。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ISSUE_CATEGORIES,
  ISSUE_OWNERSHIP,
  classifyFindingKind,
  issueOwnerOf,
  requiresHumanDecision,
  issueTierOf,
  isTodoEligible,
} from '../src/api-data/issue-classification.js';
import type { IssueCategory, IssueTier } from '../src/api-data/issues.js';

test('four categories keep the fixed order and each has an owning side and default owner', () => {
  assert.deepEqual([...ISSUE_CATEGORIES], [
    'clarification',
    'native-authorization',
    'environment-failure',
    'business-review',
  ]);
  assert.deepEqual(ISSUE_OWNERSHIP['clarification'], { owningSide: 'asking-operator', defaultOwner: 'operator' });
  assert.deepEqual(ISSUE_OWNERSHIP['native-authorization'], {
    owningSide: 'platform-administrator',
    defaultOwner: 'platform-administrator',
  });
  assert.deepEqual(ISSUE_OWNERSHIP['environment-failure'], {
    owningSide: 'environment-operator',
    defaultOwner: 'environment-operator',
  });
  assert.deepEqual(ISSUE_OWNERSHIP['business-review'], {
    owningSide: 'business-reviewer',
    defaultOwner: 'business-reviewer',
  });
});

test('a declared mapping wins over the kind name', () => {
  const result = classifyFindingKind('doc-missing', { 'doc-missing': 'environment-failure' });
  assert.deepEqual(result, { category: 'environment-failure', declared: true });
});

test('a declared mapping with an illegal value counts as undeclared and falls back', () => {
  const result = classifyFindingKind('doc-missing', { 'doc-missing': 'not-a-category' });
  assert.deepEqual(result, { category: 'clarification', declared: false });
});

test('a kind equal to a category name is declared', () => {
  assert.deepEqual(classifyFindingKind('business-review'), { category: 'business-review', declared: true });
  assert.deepEqual(classifyFindingKind('  native-authorization  '), {
    category: 'native-authorization',
    declared: true,
  });
});

test('an unknown kind falls back to clarification and stays undeclared', () => {
  assert.deepEqual(classifyFindingKind('schema-drift'), { category: 'clarification', declared: false });
  assert.deepEqual(classifyFindingKind('Business-Review'), { category: 'clarification', declared: false });
});

test('business review and clarification take the work creator as owner', () => {
  assert.deepEqual(issueOwnerOf('business-review', { workCreatedBy: 'alice' }), {
    owningSide: 'business-reviewer',
    owner: 'alice',
  });
  assert.deepEqual(issueOwnerOf('clarification', { workCreatedBy: '  bob  ' }), {
    owningSide: 'asking-operator',
    owner: 'bob',
  });
});

test('native authorization and environment failure take the default owner', () => {
  assert.deepEqual(issueOwnerOf('native-authorization', { workCreatedBy: 'alice' }), {
    owningSide: 'platform-administrator',
    owner: 'platform-administrator',
  });
  assert.deepEqual(issueOwnerOf('environment-failure', {}), {
    owningSide: 'environment-operator',
    owner: 'environment-operator',
  });
});

test('a missing work creator yields a null owner instead of an invented one', () => {
  assert.deepEqual(issueOwnerOf('business-review', {}), { owningSide: 'business-reviewer', owner: null });
  assert.deepEqual(issueOwnerOf('clarification', { workCreatedBy: '   ' }), {
    owningSide: 'asking-operator',
    owner: null,
  });
  assert.deepEqual(issueOwnerOf('business-review', { workCreatedBy: null, formationRoleId: 'role-a' }), {
    owningSide: 'business-reviewer',
    owner: null,
    formationRoleId: 'role-a',
  });
});

test('only business review requires a human A1 decision', () => {
  assert.equal(requiresHumanDecision('business-review'), true);
  assert.equal(requiresHumanDecision('clarification'), false);
  assert.equal(requiresHumanDecision('native-authorization'), false);
  assert.equal(requiresHumanDecision('environment-failure'), false);
});

test('severity maps to a display tier explicitly', () => {
  assert.equal(issueTierOf('error'), 'A1');
  assert.equal(issueTierOf('warning'), 'A2');
  assert.equal(issueTierOf('info'), 'A3');
  assert.equal(issueTierOf(undefined), 'A3');
});

test('only business review at tier A1 is todo eligible', () => {
  const categories: IssueCategory[] = ['clarification', 'native-authorization', 'environment-failure', 'business-review'];
  const tiers: IssueTier[] = ['A1', 'A2', 'A3'];
  const eligible = categories.flatMap((category) =>
    tiers.filter((tier) => isTodoEligible(category, tier)).map((tier) => `${category}/${tier}`),
  );
  assert.deepEqual(eligible, ['business-review/A1']);
});
