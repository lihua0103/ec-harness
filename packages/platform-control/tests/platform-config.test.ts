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

test('production deployment rejects plaintext secret values and only accepts env: refs', () => {
  const previous = process.env.NODE_ENV;
  process.env.SYNTH_KNOWLEDGE_TOKEN = 'employee-token';
  process.env.NODE_ENV = 'production';
  try {
    // 三个已知 secret 字段一律拒绝明文。
    for (const field of ['knowledgeServiceToken', 'knowledgeServiceRouteToken', 'knowledgeServiceValidatorToken'] as const) {
      invalid({
        ...base,
        knowledgeServiceUrl: 'http://127.0.0.1:4310',
        [field]: 'plaintext-token',
      }, field);
    }
    // env: 引用形态在生产模式仍然放行并在校验期就地解析。
    const config = validateConfig({
      ...base,
      knowledgeServiceUrl: 'http://127.0.0.1:4310',
      knowledgeServiceToken: 'env:SYNTH_KNOWLEDGE_TOKEN',
    });
    assert.equal(config.knowledgeServiceToken, 'employee-token');
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
    delete process.env.SYNTH_KNOWLEDGE_TOKEN;
  }
});

test('non-production keeps plaintext secret compatibility for local assembly', () => {
  const previous = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  try {
    const config = validateConfig({
      ...base,
      knowledgeServiceUrl: 'http://127.0.0.1:4310',
      knowledgeServiceToken: 'local-plaintext-token',
    });
    assert.equal(config.knowledgeServiceToken, 'local-plaintext-token');
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});

test('serviceIdentity: a valid configuration passes through with fields intact', () => {
  const config = validateConfig({
    ...base,
    serviceIdentity: {
      subjectService: 'control-plane',
      audience: 'knowledge-service',
      keyId: 'key-1',
      purposes: ['knowledge.bind'],
      notBefore: '2026-01-01T00:00:00.000Z',
      notAfter: '2026-12-31T23:59:59.999Z',
      trustedUpstreams: ['control-plane'],
      acceptedPurposes: ['knowledge.bind'],
      delegation: { subject: 'operator-1', kind: 'operator', projectId: 'SYN-001' },
    },
  });
  assert.deepEqual(config.serviceIdentity, {
    subjectService: 'control-plane',
    audience: 'knowledge-service',
    keyId: 'key-1',
    purposes: ['knowledge.bind'],
    notBefore: '2026-01-01T00:00:00.000Z',
    notAfter: '2026-12-31T23:59:59.999Z',
    trustedUpstreams: ['control-plane'],
    acceptedPurposes: ['knowledge.bind'],
    delegation: { subject: 'operator-1', kind: 'operator', projectId: 'SYN-001' },
  });
});

test('serviceIdentity: an unknown key is rejected with the key path', () => {
  invalid(
    {
      ...base,
      serviceIdentity: { subjectService: 'a', audience: 'b', keyId: 'c', secret: 'x' },
    },
    'serviceIdentity.secret',
  );
});

test('serviceIdentity: notBefore not earlier than notAfter is rejected', () => {
  invalid(
    {
      ...base,
      serviceIdentity: {
        subjectService: 'a',
        audience: 'b',
        keyId: 'c',
        notBefore: '2026-06-01T00:00:00.000Z',
        notAfter: '2026-01-01T00:00:00.000Z',
      },
    },
    'serviceIdentity.notBefore',
  );
});

test('serviceIdentity: an empty subjectService is rejected', () => {
  invalid(
    {
      ...base,
      serviceIdentity: { subjectService: '  ', audience: 'b', keyId: 'c' },
    },
    'serviceIdentity.subjectService',
  );
});
