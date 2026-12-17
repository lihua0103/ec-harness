/** 入口显隐规则的实现矩阵：没有平台事实（null/undefined）入口照常显示；会话属于同一项应用
 *  （含同一应用的另一版本）入口保留；属于另一项应用时入口隐藏。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { entryApplies, type ConversationApplicationFact } from '../src/entry-visibility.js';

const work: ConversationApplicationFact = { appId: 'ec.work', appVersion: '1.0.0', displayName: 'Work' };
const other = { appId: 'ec.other', appVersion: '2.0.0', displayName: 'Other' };

test('without a bound application the entry shows', () => {
  assert.equal(entryApplies(null, 'ec.work'), true, 'a history or standalone conversation has no bound application');
  assert.equal(entryApplies(undefined, 'ec.work'), true, 'outside the workbench the platform fact does not exist');
});

test('a conversation bound to this application (any release) keeps the entry', () => {
  assert.equal(entryApplies(work, 'ec.work'), true, 'a Work of this application keeps the entry');
  assert.equal(entryApplies({ ...work, appVersion: '0.9.0' }, 'ec.work'), true, 'another release of the same application is still the same application');
});

test('a conversation bound to another application hides the entry', () => {
  assert.equal(entryApplies(other, 'ec.work'), false, 'a different Work does not show the entry');
});
