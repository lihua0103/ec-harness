import test from 'node:test';
import assert from 'node:assert/strict';
import { bindIntentOf } from '../src/run-command/bind-intent.js';

test('knowledgeMode OFF 走 LOCAL，优先于其余规则', () => {
  assert.equal(bindIntentOf({ policy: 'service', knowledgeMode: 'OFF', pluginId: 'p-1' }), 'LOCAL');
  assert.equal(bindIntentOf({ policy: 'unconfigured', knowledgeMode: 'OFF' }), 'LOCAL');
  assert.equal(bindIntentOf({ policy: 'development-double', knowledgeMode: 'OFF', pluginId: 'p-1' }), 'LOCAL');
});

test('没有 pluginId 返回 NONE', () => {
  assert.equal(bindIntentOf({ policy: 'service' }), 'NONE');
  assert.equal(bindIntentOf({ policy: 'service', pluginId: '   ' }), 'NONE');
  assert.equal(bindIntentOf({ policy: 'unconfigured', knowledgeMode: 'ON' }), 'NONE');
});

test('development-double 保持本地直绑', () => {
  assert.equal(bindIntentOf({ policy: 'development-double', knowledgeMode: 'ON', pluginId: 'p-1' }), 'LOCAL');
});

test('service 与 unconfigured 入队异步绑定命令', () => {
  assert.equal(bindIntentOf({ policy: 'service', knowledgeMode: 'ON', pluginId: 'p-1' }), 'COMMAND');
  assert.equal(bindIntentOf({ policy: 'unconfigured', knowledgeMode: 'ON', pluginId: 'p-1' }), 'COMMAND');
});
