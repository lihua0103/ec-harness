/** 企业身份装配（IDN-02）：缺配置拒绝启动；取不到密钥或吊销快照拒绝启动；轮换后
 *  （refreshKeys 后台刷新落定）新密钥通过、旧密钥被拒，且刷新失败不清空现有密钥；
 *  吊销命中被拒；不在白名单的签发方被拒。全部用注入的标准 Response 假 fetch，不连网。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import {
  IdentityError,
  signedAssertionPayload,
  type RevocationEntry,
  type SignedAssertion,
} from '@ec-clinical/platform-identity';
import { resolveEnterpriseIdentityConfig } from '../src/identity/enterprise-identity-config.js';
import type { IdpFetch } from '../src/identity/http-idp-port.js';
import type { TrustedIdpPort } from '../src/identity/tenant-channel.js';

const ISSUER = 'https://idp.corp.test.invalid';
const IDP_URL = 'https://gateway.corp.test.invalid';
const AUDIENCE = 'dsh-control';
const KEYS_URL = `${IDP_URL}/.well-known/dsh-idp-keys`;
const REVOCATION_URL = 'https://revoker.corp.test.invalid';

const key1 = generateKeyPairSync('ed25519');
const key2 = generateKeyPairSync('ed25519');

const spkiB64 = (key: KeyObject): string =>
  (key.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64');
const spkiPem = (key: KeyObject): string => key.export({ type: 'spki', format: 'pem' }).toString();

const codeOf = (thrown: unknown): string => (thrown instanceof IdentityError ? thrown.code : 'NOT_IDENTITY_ERROR');
const throwsCode = (code: string) => (error: unknown) => codeOf(error) === code;

/** 假 fetch：密钥端点与吊销端点都返回标准 Response，调用记录在 calls 里。 */
const harness = () => {
  const calls: string[] = [];
  const current = {
    keysStatus: 200,
    keysPayload: { issuer: ISSUER, keys: [{ keyId: 'key-1', publicKey: spkiB64(key1.publicKey) }] } as unknown,
    revocationStatus: 200,
    revoked: [] as RevocationEntry[],
  };
  const fetch: IdpFetch = async (url) => {
    calls.push(url);
    if (url === KEYS_URL) return new Response(JSON.stringify(current.keysPayload), { status: current.keysStatus });
    return new Response(JSON.stringify({ revoked: current.revoked }), { status: current.revocationStatus });
  };
  const build = (overrides: { issuerAllowlist?: readonly string[] } = {}) =>
    resolveEnterpriseIdentityConfig({
      audience: AUDIENCE,
      idpUrl: IDP_URL,
      revocationUrl: REVOCATION_URL,
      fetch,
      ...overrides,
    });
  return { calls, current, fetch, build };
};

/** 让 refreshKeys() 触发的后台刷新落定（假 fetch 同步应答，微任务级即完成）。 */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

let seq = 0;
/** 以指定私钥签出一条断言并序列化成 token；断言窗口以真实当前时间为基准。 */
const tokenOf = (key: KeyObject, keyId: string, overrides: Partial<SignedAssertion> = {}): string => {
  const issuedAt = Date.now() - 60_000;
  const assertion: SignedAssertion = {
    version: 1,
    issuer: ISSUER,
    audience: AUDIENCE,
    subject: 'employee-001',
    orgId: 'org-a',
    keyId,
    assertionId: `assertion-${++seq}`,
    issuedAt: new Date(issuedAt).toISOString(),
    expiresAt: new Date(issuedAt + 300_000).toISOString(),
    roles: ['clinician'],
    signature: '',
    ...overrides,
  };
  assertion.signature = sign(null, Buffer.from(signedAssertionPayload(assertion), 'utf8'), key).toString('base64url');
  return JSON.stringify(assertion);
};

test('企业装配：缺 audience / idpUrl / revocationUrl 任一项都拒绝启动', async () => {
  await assert.rejects(
    resolveEnterpriseIdentityConfig({ audience: '', idpUrl: IDP_URL, revocationUrl: REVOCATION_URL }),
    throwsCode('IDENTITY_ENTERPRISE_CONFIG_INVALID'),
  );
  await assert.rejects(
    resolveEnterpriseIdentityConfig({ audience: AUDIENCE, idpUrl: '', revocationUrl: REVOCATION_URL }),
    throwsCode('IDENTITY_ENTERPRISE_CONFIG_INVALID'),
  );
  await assert.rejects(
    resolveEnterpriseIdentityConfig({ audience: AUDIENCE, idpUrl: IDP_URL, revocationUrl: ' ' }),
    throwsCode('IDENTITY_ENTERPRISE_CONFIG_INVALID'),
  );
});

test('企业装配：启动取不到签发方密钥即失败', async () => {
  const h = harness();
  h.current.keysStatus = 503;
  await assert.rejects(() => h.build(), throwsCode('IDENTITY_IDP_KEYS_UNREACHABLE'));
});

test('企业装配：启动取不到吊销快照即失败', async () => {
  const h = harness();
  h.current.revocationStatus = 503;
  await assert.rejects(() => h.build(), throwsCode('IDENTITY_REVOCATION_UNREACHABLE'));
});

test('企业装配：轮换后新密钥签的断言通过，旧密钥签的被拒；刷新失败不清空现有密钥', async () => {
  const h = harness();
  const { idp, runtime, start, stop } = await h.build();
  assert.equal(runtime.mode, 'enterprise');
  const first = idp.verifyToken(tokenOf(key1.privateKey, 'key-1'));
  assert.equal(first.subject, 'employee-001');
  assert.equal(first.orgId, 'org-a');
  assert.equal(first.issuer, ISSUER);
  assert.equal(typeof first.issuedAt, 'number');

  // 轮换：发现端点改发 key-2（PEM 形态），refreshKeys() 触发后台刷新并落定。
  h.current.keysPayload = { issuer: ISSUER, keys: [{ keyId: 'key-2', publicKey: spkiPem(key2.publicKey) }] };
  idp.refreshKeys();
  await settle();
  assert.throws(() => idp.verifyToken(tokenOf(key1.privateKey, 'key-1')), throwsCode('IDENTITY_ISSUER_UNTRUSTED'));
  assert.equal(idp.verifyToken(tokenOf(key2.privateKey, 'key-2')).subject, 'employee-001');

  // 周期刷新失败（503）：现有密钥不动，key-2 依旧通过。
  h.current.keysStatus = 503;
  idp.refreshKeys();
  await settle();
  assert.equal(idp.verifyToken(tokenOf(key2.privateKey, 'key-2')).subject, 'employee-001');

  // start()/stop() 只是启停周期定时器，不影响已装配端口。
  start();
  stop();
  assert.equal(idp.verifyToken(tokenOf(key2.privateKey, 'key-2')).subject, 'employee-001');
});

test('企业装配：吊销清单命中（assertionId 或主体三元组）即拒', async () => {
  const pinned = tokenOf(key1.privateKey, 'key-1');
  const pinnedId = JSON.parse(pinned).assertionId as string;
  const h = harness();
  h.current.revoked = [{ issuer: ISSUER, assertionId: pinnedId, subject: 'employee-001', orgId: 'org-a' }];
  const { idp } = await h.build();
  assert.throws(() => idp.verifyToken(pinned), throwsCode('IDENTITY_REVOKED'));

  const bySubject = harness();
  bySubject.current.revoked = [{ issuer: ISSUER, subject: 'employee-001', orgId: 'org-a' }];
  const port: TrustedIdpPort = (await bySubject.build()).idp;
  assert.throws(() => port.verifyToken(tokenOf(key1.privateKey, 'key-1')), throwsCode('IDENTITY_REVOKED'));
});

test('企业装配：未给白名单时取签发方返回的 issuer；不在白名单的签发方被拒', async () => {
  const h = harness();
  const { idp } = await h.build();
  assert.deepEqual(idp.issuerAllowlist, [ISSUER]);
  assert.doesNotThrow(() => idp.verifyToken(tokenOf(key1.privateKey, 'key-1')));

  const excluded = harness();
  const port = (await excluded.build({ issuerAllowlist: ['https://other.test.invalid'] })).idp;
  assert.throws(() => port.verifyToken(tokenOf(key1.privateKey, 'key-1')), throwsCode('IDENTITY_ISSUER_UNTRUSTED'));
});
