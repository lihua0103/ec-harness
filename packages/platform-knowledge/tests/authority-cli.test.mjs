// 常驻知识权威服务入口（authority-cli）：封闭配置校验、secretRef 解析、HTTP 面端到端。
// 只用合成主体与合成偏好值；不读取真实临床数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startKnowledgeAuthority, validateAuthorityConfig } from '../lib/authority-cli.js';
import { HttpKnowledgeAccess } from '../lib/access.js';
import { KnowledgeService } from '../lib/index.js';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

const syntheticConfig = (overrides = {}) => ({
  storePath: join(mkdtempSync(join(tmpdir(), 'knowledge-authority-')), 'knowledge.sqlite'),
  port: 0, // 0 = OS 临时端口（仅测试/开发态）
  host: '127.0.0.1',
  ...overrides,
});

test('authority config is closed, port-validated and refuses non-loopback without token', () => {
  const valid = validateAuthorityConfig(syntheticConfig());
  assert.equal(valid.host, '127.0.0.1');
  assert.throws(() => validateAuthorityConfig(syntheticConfig({ unknown: true })), /KNOWLEDGE_AUTHORITY_CONFIG_INVALID:unknown/);
  assert.throws(() => validateAuthorityConfig(syntheticConfig({ port: 70000 })), /KNOWLEDGE_AUTHORITY_CONFIG_INVALID:port/);
  assert.throws(() => validateAuthorityConfig(syntheticConfig({ port: -1 })), /KNOWLEDGE_AUTHORITY_CONFIG_INVALID:port/);
  assert.throws(() => validateAuthorityConfig(syntheticConfig({ storePath: '' })), /KNOWLEDGE_AUTHORITY_CONFIG_INVALID:storePath/);
  // 非回环监听必须带通道 token（与 resolveHttpConfig 同一规则）。
  assert.throws(() => validateAuthorityConfig(syntheticConfig({ host: '0.0.0.0' })), /KNOWLEDGE_AUTHORITY_CONFIG_INVALID:token/);
  assert.throws(
    () => validateAuthorityConfig(syntheticConfig({ host: '0.0.0.0', token: 'secret' })),
    /KNOWLEDGE_AUTHORITY_CONFIG_INVALID:enforceReleasePolicy/,
  );
  // 带 token 的部署必须显式声明策略强制位（REG-02）。
  assert.doesNotThrow(() => validateAuthorityConfig(syntheticConfig({ host: '0.0.0.0', token: 'secret', enforceReleasePolicy: false })));
});

test('env: secretRef resolves in place and refuses a missing variable', () => {
  const name = `DSH_KNOWLEDGE_TEST_TOKEN_${Math.trunc(Math.random() * 1e6)}`;
  process.env[name] = 'synthetic-token';
  try {
    assert.equal(validateAuthorityConfig(syntheticConfig({ token: `env:${name}`, enforceReleasePolicy: false })).token, 'synthetic-token');
  } finally {
    delete process.env[name];
  }
  assert.throws(
    () => validateAuthorityConfig(syntheticConfig({ token: 'env:NO_SUCH_VAR_FOR_AUTHORITY', enforceReleasePolicy: false })),
    /KNOWLEDGE_AUTHORITY_CONFIG_INVALID:token/,
  );
  assert.throws(
    () => validateAuthorityConfig(syntheticConfig({ token: 'env:1BAD_NAME', enforceReleasePolicy: false })),
    /KNOWLEDGE_AUTHORITY_CONFIG_INVALID:token/,
  );
});

test('the authority serves preferences and drafts over HTTP and stops cleanly', async () => {
  const handle = await startKnowledgeAuthority(syntheticConfig());
  try {
    const access = new HttpKnowledgeAccess(`http://127.0.0.1:${handle.port}`);
    const principal = { actorId: 'operator:synthetic' };
    const set = await access.preferencesSetMine(principal, {
      key: 'layout.density',
      value: 'compact',
      expectedRevision: 0,
    });
    assert.equal(set.value, 'compact');
    const list = await access.preferencesGetMine(principal);
    assert.ok(list.some((entry) => entry.key === 'layout.density'));
    // 旧经验写入端点（personalDraftCreate）设计上一律拒绝：权威面必须同样拒绝而非 503。
    await assert.rejects(
      () => access.personalDraftCreate(principal, { title: 'x', body: 'y' }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    const paused = await access.preferencesPauseMine(principal, 'layout.density');
    assert.equal(paused.state, 'PAUSED');
    // 主体隔离：另一个主体看不到 synthetic 操作者的偏好键值（按主体持久化）。
    const other = await access.preferencesGetMine({ actorId: 'operator:other' });
    assert.ok(!other.some((entry) => entry.key === 'layout.density'));
  } finally {
    await handle.close();
  }
});

test('a token-protected authority refuses unsigned requests and accepts the bearer channel', async () => {
  const handle = await startKnowledgeAuthority(syntheticConfig({ token: 'synthetic-channel-token', enforceReleasePolicy: false }));
  try {
    const unsigned = new HttpKnowledgeAccess(`http://127.0.0.1:${handle.port}`);
    await assert.rejects(() => unsigned.preferencesGetMine({ actorId: 'operator:synthetic' }), /KNOWLEDGE_AUTH_REQUIRED/);
    const authorized = new HttpKnowledgeAccess(`http://127.0.0.1:${handle.port}`, { token: 'synthetic-channel-token' });
    const list = await authorized.preferencesGetMine({ actorId: 'operator:synthetic' });
    assert.deepEqual(list, []);
  } finally {
    await handle.close();
  }
});

test('the store survives an authority restart (deployment-level persistence)', async () => {
  const config = syntheticConfig();
  const first = await startKnowledgeAuthority(config);
  const writeAccess = new HttpKnowledgeAccess(`http://127.0.0.1:${first.port}`);
  await writeAccess.preferencesSetMine({ actorId: 'operator:synthetic' }, {
    key: 'layout.density',
    value: 'compact',
    expectedRevision: 0,
  });
  await first.close();
  const second = await startKnowledgeAuthority(config);
  try {
    const readAccess = new HttpKnowledgeAccess(`http://127.0.0.1:${second.port}`);
    const list = await readAccess.preferencesGetMine({ actorId: 'operator:synthetic' });
    assert.ok(list.some((entry) => entry.key === 'layout.density' && entry.value === 'compact'));
  } finally {
    await second.close();
    rmSync(config.storePath, { force: true });
  }
});

// ================= 受管部署 signed releasePolicy 文件供给（2026-12-07 缺陷修复） =================
// 此前受管部署生成器写 enforceReleasePolicy:false 规避缺策略——策略门在任何受管部署里都静默关闭。
// 修复口径：受管部署生成签署策略文件，knowledge-service.json 以 releasePolicyFile + releasePolicyDigest
// 封印引用（摘要由权威启动时按文件字节复算，绝不取信调用方），enforceReleasePolicy:true。

const writePolicyFile = (dir, policy, name = 'release-policy.json') => {
  const file = join(dir, name);
  const bytes = Buffer.from(`${JSON.stringify(policy, null, 2)}\n`, 'utf8');
  writeFileSync(file, bytes);
  return { file, digest: createHash('sha256').update(bytes).digest('hex') };
};

const signedPolicy = {
  policyVersion: 'managed-test.1',
  approvedBy: 'org:release-board',
  allowAudienceRelease: true,
  allowDefaultPromote: false,
  maxShrinkRatio: 0.5,
  expiresAt: '2030-01-01T00:00:00.000Z',
};

test('受管供给：signed policy 文件 + 摘要封印被接受，解析出的策略进入权威配置', () => {
  const dir = mkdtempSync(join(tmpdir(), 'knowledge-authority-policy-'));
  try {
    const { file, digest } = writePolicyFile(dir, signedPolicy);
    const validated = validateAuthorityConfig(syntheticConfig({
      enforceReleasePolicy: true,
      releasePolicyFile: file,
      releasePolicyDigest: digest,
    }));
    assert.deepEqual(validated.releasePolicy, signedPolicy);
    assert.equal(validated.enforceReleasePolicy, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('受管供给：摘要篡改/策略形状非法/内联与文件互斥/enforce 无策略，一律启动失败', () => {
  const dir = mkdtempSync(join(tmpdir(), 'knowledge-authority-policy-bad-'));
  try {
    const { file } = writePolicyFile(dir, signedPolicy);
    // 文件被改而 knowledge-service.json 的封印摘要未更新 → 拒绝启动（失败关闭）。
    assert.throws(
      () => validateAuthorityConfig(syntheticConfig({
        enforceReleasePolicy: true, releasePolicyFile: file, releasePolicyDigest: '0'.repeat(64),
      })),
      /KNOWLEDGE_AUTHORITY_CONFIG_INVALID:releasePolicyDigest/,
    );
    // 策略形状非法 → 字段级错误（与 cordis 同一判定，部署写错就启动失败）。
    const bad = writePolicyFile(dir, { ...signedPolicy, policyVersion: '' }, 'release-policy.bad.json');
    assert.throws(
      () => validateAuthorityConfig(syntheticConfig({
        enforceReleasePolicy: true, releasePolicyFile: bad.file, releasePolicyDigest: bad.digest,
      })),
      /KNOWLEDGE_AUTHORITY_CONFIG_INVALID:releasePolicy\.policyVersion/,
    );
    // 内联对象与策略文件同时声明 → 歧义拒绝。
    assert.throws(
      () => validateAuthorityConfig(syntheticConfig({
        enforceReleasePolicy: true, releasePolicyFile: file,
        releasePolicyDigest: createHash('sha256').update(Buffer.from(`${JSON.stringify(signedPolicy, null, 2)}\n`)).digest('hex'),
        releasePolicy: signedPolicy,
      })),
      /KNOWLEDGE_AUTHORITY_CONFIG_INVALID:releasePolicy/,
    );
    // enforceReleasePolicy:true 却没有任何策略 → 拒绝启动（不再「启动成功、发布必败」带病运行）。
    assert.throws(
      () => validateAuthorityConfig(syntheticConfig({ enforceReleasePolicy: true })),
      /KNOWLEDGE_AUTHORITY_CONFIG_INVALID:releasePolicy/,
    );
    // 策略文件不存在/不可读 → 拒绝启动。
    assert.throws(
      () => validateAuthorityConfig(syntheticConfig({
        enforceReleasePolicy: true, releasePolicyFile: join(dir, 'no-such-policy.json'),
      })),
      /KNOWLEDGE_AUTHORITY_CONFIG_INVALID:releasePolicyFile/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('受管端到端：文件供给的策略进入服务——发布不再报 RELEASE_POLICY_MISSING', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'knowledge-authority-policy-e2e-'));
  const { file, digest } = writePolicyFile(dir, signedPolicy);
  const handle = await startKnowledgeAuthority(syntheticConfig({
    token: 'synthetic-channel-token',
    enforceReleasePolicy: true,
    releasePolicyFile: file,
    releasePolicyDigest: digest,
  }));
  try {
    const access = new HttpKnowledgeAccess(`http://127.0.0.1:${handle.port}`, { token: 'synthetic-channel-token' });
    let error;
    try {
      // entries 为空会在条目校验处失败；关键是先经过服务级策略门（策略已供给 → 不报 MISSING），
      // 然后卡在主体种类（HTTP 转发头不带 kind）→ RELEASE_AUTHORITY_REQUIRED:publish。
      await access.publishRelease({ actorId: 'operator:synthetic' }, {
        pluginId: 'demo', audience: 'default', entries: [], expectedVersion: 0,
      });
    } catch (caught) {
      error = caught.message;
    }
    assert.notEqual(error, 'RELEASE_POLICY_MISSING', '策略已由文件供给，不得再报缺策略');
    assert.match(error ?? '', /^RELEASE_AUTHORITY_REQUIRED/, '策略门已过，卡在主体种类（HTTP 转发头不带 kind）');
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('header 通道主体种类：x-dsh-kind 让 operator 门控路由经 HTTP 可达（封闭词汇表外忽略）', async () => {
  const handle = await startKnowledgeAuthority(syntheticConfig({ token: 'synthetic-channel-token', enforceReleasePolicy: false }));
  try {
    const access = new HttpKnowledgeAccess(`http://127.0.0.1:${handle.port}`, { token: 'synthetic-channel-token' });
    // kind=operator：治理路由（/validation/tasks/drain 要求 operator/service）可达——空泵如实返回零任务。
    const drained = await access.drainValidationTasks({ actorId: 'dev:admin', kind: 'operator' }, { limit: 1 });
    assert.deepEqual(drained, { claimed: 0, activated: 0, notActivated: 0, retried: 0, dead: 0 });
    // kind 头封闭词汇表外的值被服务端忽略 → 同一路由回到 KNOWLEDGE_VALIDATION_FORBIDDEN。
    const raw = await fetch(`http://127.0.0.1:${handle.port}/validation/tasks/drain`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer synthetic-channel-token',
        'x-dsh-subject': 'dev:admin',
        'x-dsh-kind': 'superuser',
      },
      body: '{}',
    });
    const payload = await raw.json();
    assert.equal(payload.error, 'KNOWLEDGE_VALIDATION_FORBIDDEN');
  } finally {
    await handle.close();
  }
});

test('文件供给的策略对象在服务层按 A4/A5 位生效（deny 拒绝、allow 放行）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'knowledge-authority-policy-bits-'));
  try {
    const { file, digest } = writePolicyFile(dir, signedPolicy);
    // 供给契约断言点：validateAuthorityConfig 返回的策略即 startKnowledgeAuthority 传入服务的对象。
    const { releasePolicy } = validateAuthorityConfig(syntheticConfig({
      enforceReleasePolicy: true, releasePolicyFile: file, releasePolicyDigest: digest,
    }));
    const root = mkdtempSync(join(tmpdir(), 'knowledge-authority-policy-svc-'));
    const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {
      safetyChecker: receiptChecker,
      enforceReleasePolicy: true,
      releasePolicy,
    });
    try {
      const ctx = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
      const cases = [
        { id: 'pos', group: 'positive', input: 1, expected: 1 },
        { id: 'neg', group: 'negative', input: 2, expected: 2 },
        { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
      ];
      const record = service.capture(ctx, receiptSeed('authority.policy.bits'));
      service.registerValidator('demo', {
        id: 'suite-authority-policy-bits', version: '1.0.0', knowledgeIds: ['authority.policy.bits'], cases,
        execute: async (_r, c) => c.input,
        coverage: [{ knowledgeId: 'authority.policy.bits', candidateDigest: record.contentDigest, claims: ['claim-a'] }],
      });
      const out = await service.validate(ctx, 'authority.policy.bits', record.revision, 'suite-authority-policy-bits', {
        actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu',
      });
      assert.equal(out.state, 'ACTIVE');
      const entry = [{ knowledgeId: 'authority.policy.bits', revision: record.revision }];
      const manager = { actorId: 'release:manager', kind: 'operator', orgId: 'acme', region: 'eu' };
      // A5 位为 false：默认受众晋级拒绝。
      assert.throws(
        () => service.publishRelease(manager, { pluginId: 'demo', audience: 'default', entries: entry, expectedVersion: 0 }),
        /RELEASE_POLICY_DENIED/,
      );
      // A4 位为 true：限定受众发布放行。
      const published = service.publishRelease(manager, { pluginId: 'demo', audience: 'pilot-a', entries: entry, expectedVersion: 0 });
      assert.equal(published.pointer.version, 1);
    } finally {
      service.close();
      rmSync(root, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
