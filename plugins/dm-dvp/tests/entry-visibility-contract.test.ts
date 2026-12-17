/** 入口显隐规则的合同（2026-12-13）：实现收敛进共享包 @ec-clinical/plugin-client-common，插件文件只
 *  保留原导入路径与注释。共享实现与插件再导出对同一输入矩阵必须给出相同结果——它们本就是同一个函数。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as Shared from '@ec-clinical/plugin-client-common';
import * as Plugin from '../src/client/entry-visibility.js';

const dvp = { appId: 'ec.dvp', appVersion: '0.3.9', displayName: 'DVP 数据核查计划' };
const matrix = [
  { application: null as null, visible: true, reason: 'a history or standalone conversation has no bound application' },
  { application: undefined as undefined, visible: true, reason: 'outside the workbench the platform fact does not exist' },
  { application: dvp, visible: true, reason: 'a DVP Work keeps the entry' },
  { application: { ...dvp, appVersion: '0.3.8' }, visible: true, reason: 'another release of the same application is still the same application' },
  { application: { appId: 'ec.listing', appVersion: '0.2.4', displayName: 'Listing' }, visible: false, reason: 'a Listing Work does not show the DVP entry' },
];

test('the plugin re-export is the shared implementation, not a copy', () => {
  assert.equal(Plugin.entryApplies, Shared.entryApplies);
});

test('the shared rule and the plugin re-export agree on the visibility matrix', () => {
  for (const entry of matrix) {
    assert.equal(Shared.entryApplies(entry.application, 'ec.dvp'), entry.visible, entry.reason);
    assert.equal(Plugin.entryApplies(entry.application, 'ec.dvp'), entry.visible, entry.reason);
  }
});
