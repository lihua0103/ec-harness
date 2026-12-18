/** 合成密钥、企业发现/吊销响应、隔离子进程。不访问外部身份服务，不连接实际数据库。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { signedAssertionPayload, type SignedAssertion } from '@ec-clinical/platform-identity';
import { validateConfig } from '../src/config.js';
import { enterpriseHttpPrincipal } from '../src/identity/enterprise-http-principal.js';
import { resolveEnterpriseIdentityConfig } from '../src/identity/enterprise-identity-config.js';
import { LocalOperatorPolicy } from '../src/policy.js';

const identity = {
  mode: 'enterprise', audience: 'control', issuerAllowlist: ['trusted'],
  idpUrl: 'https://idp.test.invalid', revocationUrl: 'https://revocation.test.invalid',
} as const;
const pair = generateKeyPairSync('ed25519');
const keys = { issuer: 'trusted', keys: [{
  keyId: 'k1', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
}] };

test('部署身份只接受完整企业配置，拒绝开发替身、未指定签发方和不安全端点', () => {
  assert.deepEqual(validateConfig({ identity }).identity, identity);
  for (const invalid of [
    { mode: 'local-operator' }, { testAdapter: true }, { developmentDouble: true },
    { audience: '' }, { issuerAllowlist: [] }, { issuerAllowlist: undefined },
    { issuerAllowlist: ['trusted', 'trusted'] }, { issuerAllowlist: [' '] },
    { idpUrl: 'http://idp.test.invalid' }, { revocationUrl: 'https://user@example.invalid' },
  ]) assert.throws(() => validateConfig({ identity: { ...identity, ...invalid } }), { code: 'PLATFORM_CONFIG_INVALID' });
});

test('只接受验签的单一平台角色；空、未知、多重、轮换后非受信签发方都不能获得管理员权限', async () => {
  const enterprise = await resolveEnterpriseIdentityConfig({
    ...identity, fetch: async url => Response.json(url === identity.revocationUrl ? { revoked: [] } : keys),
  });
  const authenticate = enterpriseHttpPrincipal(enterprise);
  let id = 0;
  const request = (roles?: string[]) => {
    const now = Date.now();
    const assertion: SignedAssertion = {
      version: 1, issuer: 'trusted', audience: identity.audience, orgId: 'study', subject: 'subject',
      keyId: 'k1', assertionId: 'id-' + (++id), ...(roles === undefined ? {} : { roles }),
      issuedAt: new Date(now - 1_000).toISOString(), expiresAt: new Date(now + 60_000).toISOString(),
      signature: '',
    };
    assertion.signature = sign(null, Buffer.from(signedAssertionPayload(assertion)), pair.privateKey).toString('base64url');
    return { headers: { authorization: 'DSH-Assertion ' + JSON.stringify(assertion), 'x-role': 'admin' } };
  };
  for (const roles of [undefined, ['unknown'], ['admin', 'employee']]) {
    assert.throws(() => authenticate(request(roles)), /PLATFORM_AUTHORIZATION_DENIED/);
  }
  const once = request(['employee']);
  const employee = authenticate(once);
  assert.deepEqual(employee, { actorId: 'user:subject', kind: 'operator', orgId: 'study', role: 'employee' });
  assert.throws(() => authenticate(once), /IDENTITY_REPLAYED/);
  const policy = new LocalOperatorPolicy();
  assert.throws(() => policy.authorize(employee, 'app.approve'), /app.approve/);
  policy.authorize(authenticate(request(['admin'])), 'app.approve');
  const scoped = enterpriseHttpPrincipal(enterprise, { mode: 'enterprise', orgId: 'study', region: 'CN' });
  const signed = request(['employee']);
  assert.equal(scoped({ headers: { ...signed.headers, 'x-region': 'other' } }).region, 'CN');
  const foreign = enterpriseHttpPrincipal(enterprise, { mode: 'enterprise', orgId: 'different', region: 'EU' });
  assert.throws(() => foreign(request(['admin'])), /PLATFORM_AUTHORIZATION_DENIED/);
  const unbound = enterpriseHttpPrincipal(enterprise, { mode: 'enterprise', region: 'EU' });
  assert.equal(unbound(request(['admin'])).region, undefined);
  const verifier = enterprise.runtime.verifier!;
  verifier.trustedKeys = verifier.trustedKeys.map(key => ({ ...key, issuer: 'other' }));
  assert.throws(() => authenticate(request(['admin'])), /PLATFORM_AUTHORIZATION_DENIED/);
  assert.throws(() => enterpriseHttpPrincipal(enterprise), /PLATFORM_AUTHORIZATION_DENIED/);
});

test('生产 CLI 默认拒绝开发身份、演示和未审批配置，完整企业配置通过鉴权后进入存储校验', t => {
  const root = mkdtempSync(join(tmpdir(), 'prod-entry-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const env = { ...process.env, DSH_HOME: root, NODE_ENV: 'production' } as NodeJS.ProcessEnv;
  delete env.EC_CLINICAL_PG_URL;
  delete env.PLATFORM_WORKBENCH_DEPLOYMENT;
  const deployment = join(root, 'deployment.json');
  const store = join(root, 'absent-store');
  const mock = 'globalThis.fetch=async url=>Response.json(url===' + JSON.stringify(identity.revocationUrl) +
    '?{revoked:[]}:' + JSON.stringify(keys) + ');';
  const check = (args: string[], expected: RegExp) => {
    const result = spawnSync(process.execPath, [
      '--import', 'tsx/esm', '--import', 'data:text/javascript;base64,' + Buffer.from(mock).toString('base64'),
      join(cwd, 'src', 'api-cli.ts'), '--store', store, '--port', '3999', ...args,
    ], { cwd, env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expected);
    assert.equal(existsSync(store), false);
  };
  check([], /enterprise 验证器/);
  check(['--entry', 'local'], /enterprise 验证器/);
  check(['--seed'], /禁止 --seed/);
  const runtimeBundleDigest = 'a'.repeat(64);
  writeFileSync(join(root, 'app.json'), JSON.stringify({ runtimeBundleDigest }));
  for (const requireReleaseApproval of [undefined, false, true]) {
    writeFileSync(deployment, JSON.stringify({
      config: {
        identity, requireReleaseApproval,
        worker: {
          profile: 'test', dshHome: root, workspace: root, runtimeBundleDigest, mode: 'child-process',
          isolateRunHome: true, envAllowlist: [], osDomainPolicy: 'required', executionDomain: { kind: 'windows-job' },
        },
      },
      applications: ['app.json'],
      catalog: {
        catalogId: 'test.catalog', runtimeBundleDigest, defaultSelectionId: 'test.model',
        entries: [{
          selectionId: 'test.model', provider: 'test', model: 'test', displayName: 'Test',
          adapter: 'test', adapterVersion: '1', enabled: true, verification: 'provider-declared',
          capabilities: { contextWindow: 1000, modalities: ['text'] }, parameters: { maxTokens: true },
        }],
      },
    }));
    check(['--deployment', deployment], requireReleaseApproval ? /必须配置控制存储 PG 连接/ : /requireReleaseApproval/);
  }
});

test('生产 DSH 工具不能用会话标识领取开发管理员身份，拒绝发生在数据库和工具注册之前', async t => {
  const old = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; });
  const { apply } = await import('../src/cordis.js');
  assert.throws(() => apply({} as Parameters<typeof apply>[0]), { code: 'PLATFORM_AUTHORIZATION_DENIED' });
});
