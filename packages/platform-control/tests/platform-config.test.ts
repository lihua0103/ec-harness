/** 知识服务凭据 envRef（方案 A）：deployment.json 只声明 `env:VAR` 名，值在配置校验期就地解析，
 *  凭据永不落盘。缺变量/坏名字在 PLATFORM_CONFIG_INVALID 拒绝，不等到派发期才发现。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig } from '../src/config.js';
import { PlatformError } from '../src/registry.js';

const base = {};

const invalid = (config: unknown, field: string) => {
  assert.throws(
    () => validateConfig(config),
    (error: unknown) => error instanceof PlatformError
      && error.code === 'PLATFORM_CONFIG_INVALID'
      && error.message.includes(field),
    `expected PLATFORM_CONFIG_INVALID mentioning ${field}`,
  );
};

test('knowledge service tokens resolve env: refs in place and keep channel separation', () => {
  process.env.SYNTH_KNOWLEDGE_TOKEN = 'employee-token';
  process.env.SYNTH_KNOWLEDGE_ROUTE = 'route-token';
  try {
    const config = validateConfig({
      ...base,
      knowledgeServiceUrl: 'http://127.0.0.1:4310',
      knowledgeServiceToken: 'env:SYNTH_KNOWLEDGE_TOKEN',
      knowledgeServiceRouteToken: 'env:SYNTH_KNOWLEDGE_ROUTE',
    });
    // 输出的是解析后的实际值（进程内使用），不是 env:VAR 字符串。
    assert.equal(config.knowledgeServiceToken, 'employee-token');
    assert.equal(config.knowledgeServiceRouteToken, 'route-token');
  } finally {
    delete process.env.SYNTH_KNOWLEDGE_TOKEN;
    delete process.env.SYNTH_KNOWLEDGE_ROUTE;
  }
});

test('a missing env variable or a malformed env name is rejected at configuration validation', () => {
  delete process.env.SYNTH_KNOWLEDGE_MISSING;
  invalid({
    ...base,
    knowledgeServiceUrl: 'http://127.0.0.1:4310',
    knowledgeServiceToken: 'env:SYNTH_KNOWLEDGE_MISSING',
  }, 'knowledgeServiceToken');
  invalid({
    ...base,
    knowledgeServiceUrl: 'http://127.0.0.1:4310',
    knowledgeServiceToken: 'env:1BAD_NAME',
  }, 'knowledgeServiceToken');
});

test('channel isolation still applies after env resolution', () => {
  process.env.SYNTH_KNOWLEDGE_SAME = 'same-value';
  try {
    invalid({
      ...base,
      knowledgeServiceUrl: 'http://127.0.0.1:4310',
      knowledgeServiceToken: 'env:SYNTH_KNOWLEDGE_SAME',
      knowledgeServiceRouteToken: 'env:SYNTH_KNOWLEDGE_SAME',
    }, 'knowledgeServiceRouteToken');
  } finally {
    delete process.env.SYNTH_KNOWLEDGE_SAME;
  }
});
