/** D09: enterprise authentication + resource-authorization wiring (synthetic fixtures, D03 §2).
 *
 *  Proves three seams without any real IdP:
 *   - the workbench `authenticate` runs `verifySignedAssertion` and the six operations resolve
 *     ownership from server-side records, not from body-supplied actor/projectId/runId;
 *   - a signed assertion that authenticates does NOT substitute for resource authorization — an
 *     authenticated employee is still denied another project's Work/Run;
 *   - gateway subject headers are stripped after authentication.
 *
 *  Fixtures are D03 §2 synthetic values (`*.test.invalid`, `org.demo.*`, `emp.*`). Real IdP, key
 *  rotation and revocation transport remain BLOCKED (D03 §4.1). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign, randomUUID, type KeyObject } from 'node:crypto';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, stripExternalPrincipalHeaders, type RunningWorkbenchApi } from '../src/http.js';
import { DirectoryAccessPolicy } from '../src/identity-access.js';
import { AuthorizationError, type Principal } from '../src/policy.js';
import { draft } from './helpers.js';
import {
  assertionAuthenticator,
  InMemoryAccessDirectory,
  InMemoryReplayGuard,
  signedAssertionPayload,
  type AssertionVerificationOptions,
  type SignedAssertion,
  type TrustedIssuerKey,
} from '@ec-clinical/platform-identity';

const ISSUER = 'https://idp.test.invalid/dsh';
const AUDIENCE = 'dsh-control.test';
const KEY_ID = 'd03-key-2026a';

const keyPair = generateKeyPairSync('ed25519');
const privateKey = keyPair.privateKey;
const publicKey: KeyObject = keyPair.publicKey;
const trustedKeys: TrustedIssuerKey[] = [{ issuer: ISSUER, keyId: KEY_ID, publicKey }];

const alpha: Principal = { actorId: 'user:emp.alpha.01', kind: 'operator', orgId: 'org.demo.alpha' };
const beta: Principal = { actorId: 'user:emp.beta.01', kind: 'operator', orgId: 'org.demo.alpha' };
const other: Principal = { actorId: 'user:emp.other.01', kind: 'operator', orgId: 'org.demo.other' };
const ALL_PROJECTS = ['prj.alpha.01', 'prj.beta.01', 'prj.other.01'];

/** Build the D03 §2 synthetic directory: two employees + one cross-org subject, each admitted to
 *  exactly one project; grants present so the real resolution rules (not a bypass) decide. */
function fixtureDirectory(): InMemoryAccessDirectory {
  const directory = new InMemoryAccessDirectory();
  directory.addMembership('prj.alpha.01', { subject: 'emp.alpha.01', orgId: 'org.demo.alpha' });
  directory.addMembership('prj.beta.01', { subject: 'emp.beta.01', orgId: 'org.demo.alpha' });
  directory.addMembership('prj.other.01', { subject: 'emp.other.01', orgId: 'org.demo.other' });
  for (const [orgId, projectId] of [
    ['org.demo.alpha', 'prj.alpha.01'],
    ['org.demo.alpha', 'prj.beta.01'],
    ['org.demo.other', 'prj.other.01'],
  ] as const) {
    directory.addGrant(orgId, {
      projectId,
      roots: [{ kind: 'filesystem', location: `/fixtures/d03/${projectId}/data` }],
      grantsDigest: 'a'.repeat(64),
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
  }
  return directory;
}

/** Directory adapter that reuses the real resolution rules; a resolve failure is a denial.
 *  Control-plane principals always carry an orgId here (it comes from the verified assertion), so
 *  the cast to the identity package's Principal shape is sound at runtime. */
type IdentityPrincipal = Parameters<InMemoryAccessDirectory['resolve']>[0];
function adapterFor(directory: InMemoryAccessDirectory) {
  const resolve = (principal: Principal, projectId: string) =>
    directory.resolve(principal as IdentityPrincipal, projectId);
  return {
    allows(principal: Principal, projectId: string): boolean | void {
      try {
        resolve(principal, projectId);
        return true;
      } catch {
        return false;
      }
    },
    visibleProjects(principal: Principal): string[] | null {
      return ALL_PROJECTS.filter((projectId) => {
        try {
          resolve(principal, projectId);
          return true;
        } catch {
          return false;
        }
      });
    },
  };
}

const signFor = (overrides: Partial<SignedAssertion> = {}): SignedAssertion => {
  const now = Date.now();
  const assertion: SignedAssertion = {
    version: 1,
    issuer: ISSUER,
    audience: AUDIENCE,
    subject: 'emp.alpha.01',
    orgId: 'org.demo.alpha',
    keyId: KEY_ID,
    assertionId: `d09-${randomUUID()}`,
    issuedAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 300_000).toISOString(),
    roles: ['clinical.dm'],
    signature: '',
    ...overrides,
  };
  const signature = sign(null, Buffer.from(signedAssertionPayload(assertion), 'utf8'), privateKey).toString('base64url');
  return { ...assertion, signature };
};
const token = (overrides: Partial<SignedAssertion> = {}): string => `DSH-Assertion ${JSON.stringify(signFor(overrides))}`;

const catalogDraft = {
  catalogId: 'd09.catalog',
  runtimeBundleDigest: 'b'.repeat(64),
  defaultSelectionId: 'model.flash',
  entries: [
    {
      selectionId: 'model.flash',
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      displayName: 'DeepSeek-Flash',
      adapter: 'dsh-llm-deepseek',
      enabled: true,
      verification: 'provider-declared' as const,
      parameters: { maxTokens: true },
    },
  ],
};

const verifier = (): AssertionVerificationOptions => ({
  audience: AUDIENCE,
  trustedKeys,
  replay: new InMemoryReplayGuard(),
  revocations: { isRevoked: () => false },
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'd09-authz-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, new DirectoryAccessPolicy(adapterFor(fixtureDirectory())));
  service.registerApp(draft(), alpha);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, alpha);
  service.registerModelCatalog(catalogDraft, alpha);
  const authenticate = assertionAuthenticator({ verifier: verifier(), now: () => Date.now() });
  const api = await startWorkbenchServer({ service, authenticate });
  return { root, service, api };
}

const call = async (api: RunningWorkbenchApi, method: string, path: string, options: { token?: string; body?: unknown } = {}) => {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.authorization = options.token;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${api.url}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

async function close(ctx: Awaited<ReturnType<typeof setup>>) {
  await ctx.api.close();
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
}

test('D09 N-04/N-05/N-07: the workbench authenticates through verifySignedAssertion and fails closed', async () => {
  const ctx = await setup();
  try {
    const ok = await call(ctx.api, 'GET', '/api/workbench', { token: token() });
    assert.equal(ok.status, 200);

    const missing = await call(ctx.api, 'GET', '/api/workbench');
    assert.equal(missing.status, 401);
    assert.equal(missing.body.code, 'IDENTITY_ASSERTION_MISSING');

    const expired = await call(ctx.api, 'GET', '/api/workbench', {
      token: token({ issuedAt: new Date(Date.now() - 600_000).toISOString(), expiresAt: new Date(Date.now() - 300_000).toISOString() }),
    });
    assert.equal(expired.status, 401);
    assert.equal(expired.body.code, 'IDENTITY_ASSERTION_EXPIRED');

    const wrongAudience = await call(ctx.api, 'GET', '/api/workbench', { token: token({ audience: 'dsh-knowledge.test' }) });
    assert.equal(wrongAudience.status, 401);
    assert.equal(wrongAudience.body.code, 'IDENTITY_AUDIENCE_MISMATCH');

    // Tampering with the subject after signing breaks the signature: the assertion never becomes a
    // principal, and it is never downgraded to the (valid) subject it names.
    const forgedAssertion = { ...signFor({ subject: 'emp.alpha.01' }), subject: 'emp.beta.01' };
    const forged = await call(ctx.api, 'GET', '/api/workbench', { token: `DSH-Assertion ${JSON.stringify(forgedAssertion)}` });
    assert.equal(forged.status, 401);
    assert.equal(forged.body.code, 'IDENTITY_SIGNATURE_INVALID');

    const replayToken = token();
    assert.equal((await call(ctx.api, 'GET', '/api/workbench', { token: replayToken })).status, 200);
    const replayed = await call(ctx.api, 'GET', '/api/workbench', { token: replayToken });
    assert.equal(replayed.status, 401);
    assert.equal(replayed.body.code, 'IDENTITY_REPLAYED');
  } finally {
    await close(ctx);
  }
});

test('D09 N-08/N-09: unavailable replay or revocation source refuses the request (no fallback)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'd09-authz-down-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  const revocationDown = assertionAuthenticator({
    verifier: { ...verifier(), revocations: { isRevoked: () => { throw new Error('directory offline'); } } },
    now: () => Date.now(),
  });
  const api = await startWorkbenchServer({ service, authenticate: revocationDown });
  try {
    const response = await call(api, 'GET', '/api/workbench', { token: token() });
    assert.equal(response.status, 401);
    assert.equal(response.body.code, 'IDENTITY_REVOCATION_UNAVAILABLE');
  } finally {
    await api.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  }

  const replayRoot = await mkdtemp(join(tmpdir(), 'd09-authz-replay-'));
  const replayService = new PlatformControlService(join(replayRoot, 'control.sqlite'));
  const replayDown = assertionAuthenticator({
    verifier: { ...verifier(), replay: { claim: () => { throw new Error('replay store offline'); } } },
    now: () => Date.now(),
  });
  const replayApi = await startWorkbenchServer({ service: replayService, authenticate: replayDown });
  try {
    const response = await call(replayApi, 'GET', '/api/workbench', { token: token() });
    assert.equal(response.status, 401);
    assert.equal(response.body.code, 'IDENTITY_REPLAY_UNAVAILABLE');
  } finally {
    await replayApi.close();
    replayService.close();
    await rm(replayRoot, { recursive: true, force: true });
  }
});

test('D09: gateway subject headers are stripped from the request before the handler', () => {
  const headers: Record<string, string | string[] | undefined> = {
    authorization: 'DSH-Assertion x',
    'x-dsh-subject': 'emp.beta.01',
    'x-dsh-org': 'org.demo.other',
    'x-dsh-region': 'eu',
    'x-dsh-roles': 'admin',
    'x-dsh-tenant': 'other',
    'x-other': 'keep',
  };
  stripExternalPrincipalHeaders({ headers });
  assert.equal(headers['x-dsh-subject'], undefined);
  assert.equal(headers['x-dsh-org'], undefined);
  assert.equal(headers['x-dsh-region'], undefined);
  assert.equal(headers['x-dsh-roles'], undefined);
  assert.equal(headers['x-dsh-tenant'], undefined);
  assert.equal(headers['x-other'], 'keep');
  assert.equal(headers.authorization, 'DSH-Assertion x');
});

test('D09 ID-01: an authenticated employee is denied another project (authentication ≠ authorization)', async () => {
  const ctx = await setup();
  try {
    // Each employee creates a Work in their own project.
    const alphaWork = await call(ctx.api, 'POST', '/api/works', {
      token: token({ subject: 'emp.alpha.01', orgId: 'org.demo.alpha' }),
      body: { projectId: 'prj.alpha.01', appId: 'listing', appVersion: '1.0.0', title: 'ALPHA 工作' },
    });
    assert.equal(alphaWork.status, 201);
    const betaWork = await call(ctx.api, 'POST', '/api/works', {
      token: token({ subject: 'emp.beta.01', orgId: 'org.demo.alpha' }),
      body: { projectId: 'prj.beta.01', appId: 'listing', appVersion: '1.0.0', title: 'BETA 工作' },
    });
    assert.equal(betaWork.status, 201);

    // Deep link: reading the other project's Work is refused.
    assert.equal((await call(ctx.api, 'GET', `/api/works/${alphaWork.body.workId}`, { token: token({ subject: 'emp.alpha.01' }) })).status, 200);
    const crossReadWork = await call(ctx.api, 'GET', `/api/works/${alphaWork.body.workId}`, { token: token({ subject: 'emp.beta.01' }) });
    assert.equal(crossReadWork.status, 403);
    assert.equal(crossReadWork.body.code, 'PLATFORM_PROJECT_ACCESS_DENIED');

    // Creating a Work in a project you are not a member of is refused even though the body names it.
    const forgeProject = await call(ctx.api, 'POST', '/api/works', {
      token: token({ subject: 'emp.alpha.01' }),
      body: { projectId: 'prj.beta.01', appId: 'listing', appVersion: '1.0.0', title: 'forged' },
    });
    assert.equal(forgeProject.status, 403);
    assert.equal(forgeProject.body.code, 'PLATFORM_PROJECT_ACCESS_DENIED');

    // Directory list: alpha sees only ALPHA works, beta only BETA works (existence not leaked).
    const alphaList = await call(ctx.api, 'GET', '/api/works', { token: token({ subject: 'emp.alpha.01' }) });
    assert.equal(alphaList.status, 200);
    assert.ok(alphaList.body.items.length >= 1);
    assert.ok(alphaList.body.items.every((item: { projectId: string }) => item.projectId === 'prj.alpha.01'));
    const betaList = await call(ctx.api, 'GET', '/api/works', { token: token({ subject: 'emp.beta.01' }) });
    assert.ok(betaList.body.items.every((item: { projectId: string }) => item.projectId === 'prj.beta.01'));

    // A run bound to ALPHA is inaccessible to BETA for read / input / artifact / dispatch.
    const run = await call(ctx.api, 'POST', `/api/works/${alphaWork.body.workId}/runs`, {
      token: token({ subject: 'emp.alpha.01' }),
      body: { input: { goal: 'synthetic' }, modelSelectionId: 'model.flash' },
    });
    assert.equal(run.status, 201);
    const runId = run.body.runId as string;
    // A fresh assertion per request (the replay guard accepts each id exactly once).
    const betaToken = () => token({ subject: 'emp.beta.01' });

    assert.equal((await call(ctx.api, 'GET', `/api/runs/${runId}`, { token: betaToken() })).status, 403);
    assert.equal((await call(ctx.api, 'POST', `/api/runs/${runId}/inputs`, { token: betaToken(), body: { input: { step: 2 } } })).status, 403);
    assert.equal((await call(ctx.api, 'GET', `/api/runs/${runId}/artifacts/x/download`, { token: betaToken() })).status, 403);
    // The owner reads their own run: ownership resolves from the run's stored project, not the token.
    assert.equal((await call(ctx.api, 'GET', `/api/runs/${runId}`, { token: token({ subject: 'emp.alpha.01' }) })).status, 200);
  } finally {
    await close(ctx);
  }
});

test('D09 N-10: cross-organization scope is refused by the policy before any directory lookup', () => {
  const policy = new DirectoryAccessPolicy(adapterFor(fixtureDirectory()));
  assert.throws(
    () => policy.authorize(alpha, 'run.create', { projectId: 'prj.other.01', orgId: 'org.demo.other' }),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_ORG_ACCESS_DENIED',
  );
});

test('D09 I05/ISO-01: dispatch is a service-only action and never inherits operator project access', () => {
  const policy = new DirectoryAccessPolicy(adapterFor(fixtureDirectory()));
  // An operator cannot dispatch directly — run.dispatch is a platform service action.
  assert.throws(
    () => policy.authorize(alpha, 'run.dispatch', { projectId: 'prj.alpha.01' }),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED',
  );
  // A service principal cannot inherit operator project access for a project-scoped dispatch.
  const service: Principal = { actorId: 'service:run:r1', kind: 'service', orgId: 'org.demo.alpha' };
  assert.throws(
    () => policy.authorize(service, 'run.dispatch', { projectId: 'prj.alpha.01' }),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
  );
});

test('D09 N-14: a directory that cannot enumerate denies listing (IDENTITY_DIRECTORY_UNAVAILABLE)', () => {
  const policy = new DirectoryAccessPolicy({
    allows: () => true,
    visibleProjects() {
      throw new Error('directory backend down');
    },
  });
  assert.throws(
    () => policy.visibleProjects(alpha),
    (error: unknown) => error instanceof AuthorizationError && error.code === 'IDENTITY_DIRECTORY_UNAVAILABLE',
  );
  // A directory without enumeration returns null so the service probes per project instead.
  const probeOnly = new DirectoryAccessPolicy({ allows: () => true });
  assert.equal(probeOnly.visibleProjects(alpha), null);
});
