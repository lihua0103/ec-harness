// Isolated PG + real HTTP. Credentials and signing key are created per test process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, generateKeyPairSync, sign, verify, createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireDrillPg } from '../../../scripts/lib/clinical-drill-pg.mjs';
import { createDrillDatabase, createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import { PgKnowledgeStore } from '../lib/pg/index.js';
import { KnowledgeService } from '../lib/service.js';
import { InProcessKnowledgeAccess, HttpKnowledgeAccess } from '../lib/access.js';
import {
  createKnowledgeServiceServer, credentialAuthenticator, createValidationReceiptV2, digest,
} from '../lib/index.js';
import { startKnowledgeAuthority } from '../lib/authority-cli.js';
import { apply } from '../lib/cordis.js';

const context = { orgId: 'test-org', region: 'test-region', pluginId: 'dm-dvp', projectId: 'project-a' };
const actor = { orgId: context.orgId, region: context.region, pluginIds: [context.pluginId] };
const reader = { ...actor, actorId: 'review-reader', kind: 'agent' };
const delivery = { ...actor, actorId: 'control-service', kind: 'service' };
const userToken = randomUUID(), serviceToken = randomUUID();
const purpose = 'knowledge.learning.correction';
const capture = '/learning/capture-safe';
const capturePurpose = 'knowledge.learning.capture';
const readPurpose = 'knowledge.binding.read';
const approvedTopics = new Set(['field-review']);
const evidence = new Map();
const open = '/learning/cases/open-clinical', list = '/learning/cases/list';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const signingBytes = r => Buffer.from(JSON.stringify([
  r.presentation, r.purpose, r.method, r.path, r.bodySha256, r.actorId, r.kind,
]));
const installed = {
  authenticator: credentialAuthenticator([{ token: userToken, principal: reader }]),
  serviceTrust: { audience: 'knowledge', trustedUpstreams: ['trusted-gateway'], acceptedPurposes: [purpose, capturePurpose, readPurpose] },
  verifyServiceSignature: input => verify(null, signingBytes(input), publicKey, Buffer.from(input.signature, 'base64')),
  authorizeLearningProject: req => req.projectId === context.projectId && req.pluginId === context.pluginId &&
    req.orgId === context.orgId && req.region === context.region &&
    ((req.actorId === reader.actorId && req.path === list) || (req.actorId === delivery.actorId && [open, capture].includes(req.path))),
  verifyDvpCaptureEvidence: req => {
    const record = evidence.get(req.bodySha256);
    return !!record && Object.entries(record).every(([key, value]) => req[key] === value);
  },
};
const approval = { enforceReleasePolicy: true, releasePolicy: {
  policyVersion: 'test', approvedBy: 'synthetic-only', allowAudienceRelease: false, allowDefaultPromote: false,
} };
const event = {
  eventId: 'revision:run1:correction:c1', runId: 'run1', contributor: 'platform-control', projectionVersion: 'l01-case/1',
  kind: 'revision.manual_edited', artifactDigest: 'a'.repeat(64), payloadVersion: 2, semantics: {
    note: 'METADATA', evidence: { runId: 'run1', correctionId: 'c1', artifactDigest: 'a'.repeat(64), artifactRef: 'b'.repeat(64) },
    clinical: { scenario: 'dvp.produce', roleId: 'clinical.dm', edc: 'rave', baseline: 'V1', visit: 'W6', form: 'LAB',
      field: 'SYNTHETIC_FIELD', condition: 'SCHEDULED', before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'METADATA' },
  },
};
function gatewayHeaders(text, path = open, purpose = 'knowledge.learning.correction',
  principal = delivery, delegate = {}) {
  const presentation = JSON.stringify({
    subjectService: 'trusted-gateway', keyId: 'ephemeral', audience: 'knowledge', purposes: [purpose],
    notBefore: new Date(Date.now() - 60000).toISOString(), notAfter: new Date(Date.now() + 60000).toISOString(),
    delegation: { kind: principal.kind, subject: principal.actorId, projectId: context.projectId, ...delegate },
  });
  const bodySha256 = createHash('sha256').update(text).digest('hex');
  const signature = sign(null, signingBytes({
    presentation, purpose, method: 'POST', path, bodySha256, actorId: principal.actorId, kind: principal.kind,
  }), privateKey).toString('base64');
  return { 'x-dsh-service-signature': signature, 'x-dsh-purpose': purpose, 'x-dsh-service-presentation': presentation };
}
function productionFixture(t) {
  // 仅隔离运行器或经进程身份核对的本地临时 PG。业务进程用随机普通登录，不能由超管 SET ROLE 代替。
  const isolated = requireDrillPg();
  const psql = isolated === 'LOCAL_SYNTHETIC_ONLY' ? join(process.env.PG_BIN, 'psql') : process.env.PG_PSQL_BIN;
  const original = { ...process.env };
  const admin = new URL(original.KNOWLEDGE_PG_URL);
  const suffix = randomUUID().replaceAll('-', '');
  // 库名走统一建库入口的隔离库族（ecpknw_ 前缀，W2 围栏放行）。
  const database = 'ecpknw_binding_' + suffix;
  const login = 'writer_' + suffix;
  const password = randomUUID().replaceAll('-', '');
  const exec = (db, input, ...args) => {
    const result = spawnSync(psql, ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', db, ...args],
      { env: original, input, encoding: 'utf8', timeout: 60000 });
    // SQL 与口令不进入测试日志。
    assert.equal(result.status, 0, 'isolated authority database provisioning failed');
  };
  // 建库走统一入口的隔离库族（ecpknw_ 前缀，W2 围栏放行）并延迟删库记账：隔离运行器经
  // pg-fixture 统一建库入口（隔离实例管理库）；本地合成演练没有隔离器本轮标记，统一入口会拒绝，
  // 改经 pg-fixture 的 createDrillDatabase 在演练管理库（KNOWLEDGE_PG_URL 的 pathname）建库并记账。
  if (isolated === 'LOCAL_SYNTHETIC_ONLY') {
    createDrillDatabase(exec, admin.pathname.slice(1), database);
  } else {
    createFixtureDatabase({ prefix: 'ecpknw_', name: database });
  }
  const install = file => exec(database, '', '-v', 'instance_org=' + context.orgId,
    '-f', fileURLToPath(new URL('../pg/' + file + '.sql', import.meta.url)));
  install('identity');
  install('schema-ladder');
  exec(database, "CREATE ROLE " + login + " LOGIN NOSUPERUSER NOBYPASSRLS IN ROLE ec_knowledge_writer PASSWORD '" + password + "';");
  admin.pathname = '/' + database;
  const writer = new URL(admin);
  writer.username = login;
  writer.password = password;
  t.after(() => {
    for (const key of ['NODE_ENV','KNOWLEDGE_PG_URL','EC_KNOWLEDGE_INSTANCE_ORG_ID']) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });
  process.env.NODE_ENV = 'production';
  process.env.KNOWLEDGE_PG_URL = writer.href;
  process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID = context.orgId;
  const rejected = connectionString => assert.throws(() => new PgKnowledgeStore({ connectionString }),
    /KNOWLEDGE_CONFIG_INVALID:instanceOrg/);
  rejected(writer.href);
  install('rls-policies');
  rejected(writer.href);
  install('bind-instance-org');
  rejected(admin.href);
  admin.searchParams.set('options', '-c role=ec_knowledge_writer');
  rejected(admin.href);
  delete process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID;
  rejected(writer.href);
  process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID = 'other';
  rejected(writer.href);
  process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID = context.orgId;
  exec(database, "UPDATE store_identity SET store_kind='wrong-store';");
  rejected(writer.href);
  exec(database, "UPDATE store_identity SET store_kind='platform-knowledge';");
  exec(database, "UPDATE knowledge_audit_meta SET value='2' WHERE key='authority_schema_version'");
  assert.throws(() => new PgKnowledgeStore({ connectionString: writer.href }),
    /AUTHORITY_STORE_HANDSHAKE_FAILED:SCHEMA_VERSION_MISMATCH/);
  exec(database, "UPDATE knowledge_audit_meta SET value='1' WHERE key='authority_schema_version'");
}
function runAuthority() {
  const service = new KnowledgeService(new PgKnowledgeStore({ connectionString: process.env.KNOWLEDGE_PG_URL }));
  try {
    const bind = service.bindKnowledge(delivery, {
      pluginId: context.pluginId, projectId: context.projectId, appId: context.pluginId,
      edc: 'rave', appVersion: '1.0.0', releaseDigest: 'd'.repeat(64),
    });
    return runId => runId === event.runId ? {
      bindId: bind.bindId, bindDigest: bind.bindDigest, bindingEpoch: bind.bindingEpoch,
      snapshotDigest: bind.snapshot.snapshotDigest, context: bind.snapshot.context,
    } : undefined;
  } finally { service.close(); }
}
async function exercise(port) {
  const post = async (path, body, token, headers = {}) => {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method: 'POST', body, headers: {
        'content-type': 'application/json', authorization: 'Bearer ' + token,
        'x-dsh-subject': 'fake-admin', 'x-dsh-kind': 'operator', 'x-dsh-org': 'another-org', ...headers,
      },
    });
    return { status: res.status, data: await res.json() };
  };
  const read = runId => {
    const body = JSON.stringify({ pluginId: context.pluginId, projectId: context.projectId, runId });
    return post('/binding/read', body, serviceToken, gatewayHeaders(body, '/binding/read', readPurpose));
  };
  const found = await read(event.runId);
  assert.equal(found.status, 200, found.data.error);
  assert.ok(found.data.result.bind.bindDigest && Number.isSafeInteger(found.data.result.bind.bindingEpoch));
  assert.notEqual((await read('unregistered-run')).status, 200);
  const text = JSON.stringify({ sourceEvent: event, hypothesisKey: 'PENDING_ANALYSIS', context });
  const signed = gatewayHeaders(text);
  assert.equal((await post(open, text, userToken, signed)).status, 401);
  assert.equal((await post(open, text, serviceToken)).status, 403);
  assert.equal((await post(open, text + ' ', serviceToken, signed)).status, 403);
  const opened = await post(open, text, serviceToken, signed);
  assert.equal(opened.status, 200, opened.data.error);
  assert.equal(opened.data.result.case.status, 'PENDING');
  const replay = await post(open, text, serviceToken, gatewayHeaders(text));
  assert.equal(replay.data.result.duplicate, true);
  const foreign = await post(list, JSON.stringify({ context: { ...context, projectId: 'project-b' } }), userToken);
  assert.equal(foreign.status, 403);
  const authorized = await post(list, JSON.stringify({ context }), userToken);
  assert.equal(authorized.status, 200, authorized.data.error);
  assert.equal(authorized.data.result.length, 1);
  assert.equal(authorized.data.result[0].caseId, opened.data.result.case.caseId);
  assert.doesNotMatch(JSON.stringify(authorized.data), /SYNTHETIC_FIELD|SCHEDULED/);

  const sourceCaseId = opened.data.result.case.caseId;
  const input = {
    sourceCaseId, title: 'Mark duplicate rows', topics: ['field-review'], schemaVersion: 1, idempotencyKey: randomUUID(),
    abstraction: {
      applicability: ['Synthetic values only'], method: 'Mark all duplicate rows by a shared key.',
      validationStrategy: 'Count the marked records.', limitations: ['For synthetic data only'],
      syntheticCases: [{ input: 'A,A,B', expected: 'true,true,false' }], version: '1.0.0',
    },
  };
  const submit = (sourceRunId, witness, changes = {}) => {
    const body = JSON.stringify({ context: { pluginId: context.pluginId, projectId: context.projectId },
      input: { ...input, ...changes }, sourceRunId });
    // 仅用合成台账模拟已登记的差异见证。串 Run 场景刻意让见证通过，验证服务侧第二次核对。
    if (witness) evidence.set(createHash('sha256').update(body).digest('hex'), {
      ...context, actorId: delivery.actorId, kind: delivery.kind, sourceCaseId, sourceRunId,
    });
    return post(capture, body, serviceToken, gatewayHeaders(body, capture, capturePurpose));
  };
  assert.equal((await submit(event.runId, false)).status, 403);
  assert.equal((await submit('wrong-run', true)).status, 404);
  assert.equal((await submit(event.runId, true, { topics: [] })).status, 403);
  assert.equal((await submit(event.runId, true, { topics: ['non-catalogue'] })).data.result.code, 'KNOWLEDGE_SAFETY_REJECTED');
  const written = await submit(event.runId, true);
  assert.equal(written.status, 200, written.data.error);
  assert.equal(written.data.result.status, 'DELIVERED', written.data.result.code);
  assert.equal(written.data.result.duplicate, false);
  assert.equal((await submit(event.runId, true)).data.result.duplicate, true);
  assert.equal((await submit('wrong-run', true)).status, 404);
  const proposed = await post(list, JSON.stringify({ context }), userToken);
  assert.equal(proposed.data.result[0].status, 'PROPOSED');
  assert.equal(proposed.data.result[0].proposal.knowledgeId, written.data.result.knowledgeId);
}

test('standalone authority accepts installed enterprise adapters, validates messages and rejects a second project', async t => {
  productionFixture(t);
  const host = await startKnowledgeAuthority({ port: 0, token: userToken, ...approval }, {
    ...installed, resolveRunBinding: runAuthority(), topicVocabulary: approvedTopics, serviceAuthenticator: credentialAuthenticator([{ token: serviceToken, principal: delivery }]),
  });
  try { await exercise(host.port); } finally { await host.close(); }
});

test('Cordis registered host callbacks and independent service credentials enforce project permissions', async t => {
  productionFixture(t);
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const provided = new Map([['clinicalKnowledgeRunResolver', runAuthority()], ['clinicalKnowledgeHttpSecurity', installed], ['clinicalKnowledgeTopicVocabulary', approvedTopics]]);
  const stop = [];
  const ctx = {
    get: name => provided.get(name), provide: (name, value) => provided.set(name, value),
    effect: fn => stop.push(fn()), tools: { register: () => undefined },
  };
  try {
    apply(ctx, { ...approval, http: { token: userToken, port, serviceCredentials: [{ token: serviceToken, ...delivery }] } });
    assert.equal(provided.get('clinicalKnowledge').store, undefined);
    assert.throws(() => provided.get('clinicalKnowledge').captureSafeAbstract({}, {}), /LEARNING_PROJECT_FORBIDDEN/);
    await exercise(port);
  } finally { for (const dispose of stop.reverse()) dispose?.(); }
});

test('production authority refuses a correctly signed read without a registered Run resolver', async t => {
  productionFixture(t);
  runAuthority(); // A stored binding exists. No trusted Run association is installed.
  const host = await startKnowledgeAuthority({ port: 0, token: userToken, ...approval }, {
    ...installed, serviceAuthenticator: credentialAuthenticator([{ token: serviceToken, principal: delivery }]),
  });
  try {
    const path = '/binding/read';
    const body = JSON.stringify({ pluginId: context.pluginId, projectId: context.projectId, runId: event.runId });
    const response = await fetch('http://127.0.0.1:' + host.port + path, {
      method: 'POST', body, headers: {
        'content-type': 'application/json', authorization: 'Bearer ' + serviceToken,
        ...gatewayHeaders(body, path, readPurpose),
      },
    });
    assert.notEqual(response.status, 200);
    const result = await response.json();
    assert.equal(result.error, 'KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED');
    assert.equal(result.result, undefined);
  } finally { await host.close(); }
});

test('signed clinical detail and acceptance require the independent delegated operator, current post and project after V2 validation', async t => {
  productionFixture(t);
  const store = new PgKnowledgeStore({ connectionString: process.env.KNOWLEDGE_PG_URL });
  const service = new KnowledgeService(store);
  t.after(() => service.close());
  const inTenant = fn => service.runInLearningTenant(context.orgId, fn);
  const author = { ...actor, kind: 'operator', actorId: 'test-proposer' };
  const reviewer = { ...actor, kind: 'operator', actorId: 'test-business-reviewer' };
  const validator = { ...actor, kind: 'validator', actorId: 'test-validator' };
  const { pluginId, projectId } = context;
  const { knowledgeId, revision, receiptDigest } = inTenant(() => {
    const sourceCaseId = service.learningCaseOpen(context, {
      sourceEvent: event, hypothesisKey: 'PENDING_ANALYSIS',
    }).case.caseId;
    const proposal = service.captureSafeAbstract(context, {
      sourceCaseId, schemaVersion: 1, idempotencyKey: randomUUID(), abstraction: {
        applicability: ['Synthetic labels'], method: 'Trim outside spaces.',
        validationStrategy: 'Trimming preserves interior spaces.', limitations: ['Only for synthetic tests'],
        syntheticCases: [{ input: ' a b ', expected: 'a b' }], version: '1.0.0',
      },
    }, author.actorId);
    assert.equal(proposal.status, 'DELIVERED', proposal.code);
    const { knowledgeId, revision } = proposal;
    const record = service.get(context, knowledgeId, revision);
    const cases = [
      { id: 'outer', group: 'positive', input: ' a ', expected: 'a' },
      { id: 'inner', group: 'negative', input: 'a b', expected: 'a b' },
      { id: 'empty', group: 'boundary', input: '', expected: '' },
    ];
    const validatorId = 'review-only';
    const execute = (_, c) => c.input.trim();
    service.registerValidator(pluginId, {
      id: validatorId, version: '1.0.0', knowledgeIds: [knowledgeId], cases, execute,
      coverage: [{ knowledgeId, candidateDigest: record.contentDigest, claims: record.claims }],
    });
    const request = service.issueValidationRequest(delivery, {
      pluginId, projectId, knowledgeId, revision, validatorId, executionEpoch: 1, executorId: validator.actorId,
    });
    const results = cases.map(c => ({
      id: c.id, group: c.group, passed: execute(record, c) === c.expected,
      actualDigest: digest(execute(record, c)), expectedDigest: digest(c.expected),
    }));
    const receipt = createValidationReceiptV2(request, validator.actorId, results,
      { exit: { outcome: 'COMPLETED', code: 0 } });
    const applyReceipt = () => service.applyValidationReceipt(validator, {
      requestId: request.requestId, executionEpoch: 1, permissionId: request.receiptPermission.permissionId, receipt,
    });
    const applied = applyReceipt();
    assert.equal(applied.state, 'CANDIDATE');
    assert.equal(applied.reason, 'CLINICAL_REVIEW_REQUIRED');
    assert.equal(applied.validationScope, 'CONTENT_CLAIMS');
    assert.equal(applyReceipt().duplicate, true);
    const query = service.queryValidationOutcome(delivery, { pluginId, knowledgeId, revision });
    assert.equal(query.lastActivation, undefined);
    assert.equal(query.outcomes.at(-1).kind, 'CANDIDATE');
    return { knowledgeId, revision, receiptDigest: applied.receiptDigest };
  });

  const read = '/review/candidates', accept = read + '/accept', detail = read + '/detail';
  const readPurpose = 'knowledge.review.read', writePurpose = 'knowledge.review.accept';
  const detailPurpose = 'knowledge.review.detail';
  const token = randomUUID(), authorToken = randomUUID(), viewerToken = randomUUID(), executorToken = randomUUID();
  const executor = { ...validator, kind: 'operator' };
  const checkedReviewers = [];
  let rosterActive = true, projectAllowed = true;
  const server = createKnowledgeServiceServer({
    ...installed, service,
    authenticator: credentialAuthenticator([{ token: viewerToken, principal: reviewer }]),
    serviceTrust: { ...installed.serviceTrust, acceptedPurposes: [readPurpose, writePurpose, detailPurpose] },
    serviceAuthenticator: credentialAuthenticator([
      { token, principal: reviewer }, { token: authorToken, principal: author }, { token: executorToken, principal: executor },
    ]),
    authorizeLearningProject: req => projectAllowed && req.projectId === projectId && req.pluginId === pluginId &&
      req.orgId === context.orgId && req.region === context.region && [read, accept, detail].includes(req.path),
    clinicalReviewAuthority: request => {
      checkedReviewers.push(request.actorId);
      if (!rosterActive) throw new Error('private-roster-detail');
      assert.deepEqual(request, {
        ...context, actorId: reviewer.actorId, runId: event.runId, correctionId: event.semantics.evidence.correctionId,
        roleId: event.semantics.clinical.roleId, scenario: event.semantics.clinical.scenario,
        ...(event.semantics.clinical.roleVersion !== undefined ? { roleVersion: event.semantics.clinical.roleVersion } : {}),
        artifactRef: event.semantics.evidence.artifactRef,
        artifactDigest: event.artifactDigest, clinical: event.semantics.clinical,
      });
      return { source: 'test-directory', capturedAt: '2020-01-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z' };
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const command = { context: { pluginId: 'review', projectId }, candidateId: knowledgeId, expectedRevision: revision };
  const query = { context: { pluginId: 'review' }, candidateId: knowledgeId, projectId };
  const call = async (path, body, opts = {}) => {
    const text = JSON.stringify(body);
    const purpose = opts.purpose ?? (path === accept ? writePurpose : path === detail ? detailPurpose : readPurpose);
    const headers = opts.unsigned ? {} : gatewayHeaders(text, path, purpose, opts.principal ?? reviewer, opts.delegate);
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
      method: 'POST', body: opts.altered ? text + ' ' : text, headers: {
        authorization: 'Bearer ' + (opts.token ?? token), 'x-dsh-subject': 'test-spoofed', ...headers,
      },
    });
    if (path === detail) assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, data: await response.json() };
  };
  const before = await call(read, query);
  assert.equal(before.status, 200, before.data.error);
  assert.equal(before.data.result.length, 1);
  assert.equal(before.data.result[0].lifecycle, 'VALIDATED');
  assert.equal(before.data.result[0].validation.receiptDigest, receiptDigest);
  assert.equal(before.data.result[0].projectId, projectId);
  assert.doesNotMatch(JSON.stringify(before.data), /SYNTHETIC_FIELD|SCHEDULED|Trim outside spaces/);
  const target = { knowledgeId, revision, projectId };
  const detailBody = { ...command, context: { ...command.context, orgId: context.orgId, region: context.region } };
  const deniedDetail = async (body = detailBody, options) => {
    const result = await call(detail, body, options);
    assert.equal(result.status, 403, result.data.error);
    assert.equal(result.data.result, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private-roster-detail|Trim outside spaces/);
  };
  const local = new InProcessKnowledgeAccess(service);
  const origin = 'http://127.0.0.1:' + server.address().port;
  const client = new HttpKnowledgeAccess(origin, { reviewDelegation: {
    origin, subjectService: 'trusted-gateway', audience: 'knowledge', keyId: 'ephemeral',
    sign(req, scope) {
      assert.equal(req.purpose, detailPurpose);
      assert.equal(req.path, detail);
      assert.equal(scope.knowledgeId, knowledgeId);
      assert.equal(scope.revision, revision);
      assert.equal(scope.projectId, projectId);
      return { token, signature: sign(null, signingBytes(req), privateKey).toString('base64') };
    },
  } });
  // 委托本身不给予单案正文权限。原镜头的验证者只能看到公开发现，即使请求伪造了项目与角色。
  await deniedDetail();
  service.setLensViewerResolver(() => ({ role: 'independent-validator', caseAuthorizations: [knowledgeId] }));
  await deniedDetail();
  const projection = await call('/lens/read', { ...target, reviewDetail: true, role: 'qc' }, {
    unsigned: true, token: viewerToken,
  });
  assert.equal(projection.status, 200, projection.data.error);
  assert.deepEqual(Object.keys(projection.data.result).sort(), ['evidence', 'finding']);
  assert.equal(projection.data.result.evidence.viewerRole, 'independent-validator');
  assert.doesNotMatch(JSON.stringify(projection.data), /Trim outside spaces|reviewDetail/);
  // 普通项目候选继续返回原投影，签名和单案权限均不能提升为正文权限。
  const ordinary = inTenant(() => store.insert({
    ...context, knowledgeId: 'synthetic-legacy', scope: 'project', kind: 'technical_method',
    title: 'Synthetic legacy title', problemSignal: 'Synthetic', cause: 'Synthetic', method: 'Private legacy method',
    scenarios: [], edc: [], topics: [], preconditions: [], notApplicable: [], counterexamples: [], sources: [],
  }, 0));
  service.setLensViewerResolver(() => ({ role: 'independent-validator', caseAuthorizations: [ordinary.knowledgeId] }));
  const legacy = await call(detail, {
    ...detailBody, candidateId: ordinary.knowledgeId, expectedRevision: ordinary.revision,
  });
  assert.equal(legacy.status, 200, legacy.data.error);
  const plain = await local.readCandidate(reviewer, {
    knowledgeId: ordinary.knowledgeId, revision: ordinary.revision, projectId,
  });
  for (const result of [legacy.data.result, plain]) {
    assert.equal(result.finding.description, ordinary.title);
    assert.deepEqual(Object.keys(result).sort(), ['evidence', 'finding']);
    assert.doesNotMatch(JSON.stringify(result), /Private legacy method/);
  }
  service.setLensViewerResolver(() => ({ role: 'qc', caseAuthorizations: ['other'] }));
  await deniedDetail();
  service.setLensViewerResolver(() => ({ role: 'qc', caseAuthorizations: [knowledgeId] }));
  const publicQc = await call('/lens/read', { ...target, reviewDetail: true }, { unsigned: true, token: viewerToken });
  assert.equal(publicQc.status, 200, publicQc.data.error);
  assert.doesNotMatch(JSON.stringify(publicQc.data), /Trim outside spaces|reviewDetail/);
  for (const opts of [{ unsigned: true }, { altered: true }, { purpose: readPurpose }, { purpose: writePurpose },
    { delegate: { subject: author.actorId } }, { delegate: { projectId: 'elsewhere' } },
    { principal: author, token: authorToken }, { principal: executor, token: executorToken }])
    await deniedDetail(detailBody, opts);
  for (const patch of [{ candidateId: 'other' }, { expectedRevision: revision + 1 }, { expectedRevision: undefined },
    { actorId: reviewer.actorId }, { context: { ...detailBody.context, orgId: 'other' } }])
    await deniedDetail({ ...detailBody, ...patch });
  await deniedDetail({ ...detailBody, context: { ...detailBody.context, projectId: 'elsewhere' } },
    { delegate: { projectId: 'elsewhere' } });
  const permitted = { method: 'Trim outside spaces.', contentDigest: before.data.result[0].contentDigest };
  for (const access of [client, local]) {
    const result = await access.readCandidate(reviewer, target);
    assert.deepEqual(result.reviewDetail, permitted);
    assert.equal(result.evidence.viewerRole, 'qc');
    assert.equal(result.finding.knowledgeId, knowledgeId);
    assert.equal(result.finding.revision, revision);
    assert.doesNotMatch(JSON.stringify(result.finding), /Trim outside spaces/);
    assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_FIELD|SCHEDULED/);
  }
  for (const opts of [{ unsigned: true }, { altered: true }, { purpose: readPurpose }, { delegate: { kind: 'service' } },
    { delegate: { subject: author.actorId } }, { delegate: { projectId: 'elsewhere' } },
    { principal: author, token: authorToken }]) assert.equal((await call(accept, command, opts)).status, 403);
  for (const patch of [{ actorId: reviewer.actorId }, { roleId: 'clinical.qc' }, { acceptedBy: 'someone' },
    { context: { ...command.context, reviewerId: reviewer.actorId } }])
    assert.equal((await call(accept, { ...command, ...patch })).status, 403);
  projectAllowed = false;
  await deniedDetail();
  assert.deepEqual((await call(read, query)).data.result, []);
  assert.equal((await call(accept, command)).status, 403);
  projectAllowed = true;
  rosterActive = false;
  await deniedDetail();
  await assert.rejects(async () => local.readCandidate(reviewer, target), /KNOWLEDGE_REVIEW_NOT_ALLOWED/);
  assert.deepEqual((await call(read, query)).data.result, []);
  const denied = await call(accept, command);
  assert.deepEqual(denied, { status: 403, data: { ok: false, error: 'KNOWLEDGE_REVIEW_NOT_ALLOWED' } });
  assert.equal(inTenant(() => service.get(context, knowledgeId).state), 'CANDIDATE');
  rosterActive = true;
  const accepted = await call(accept, command);
  assert.equal(accepted.status, 200, accepted.data.error);
  assert.equal(accepted.data.result.lifecycle, 'ACTIVE');
  await deniedDetail();
  assert.equal((await call(accept, command)).data.result.acceptedEvents.length, 1);
  const events = inTenant(() => store.recentEvents(knowledgeId, 0, 100, context));
  const [review] = events.filter(row => row.operation === 'KNOWLEDGE_REVIEW_ACCEPTED');
  assert.equal(review.details.acceptedBy, reviewer.actorId);
  assert.equal(review.details.clinicalReview.source, 'test-directory');
  assert.equal(review.details.clinicalReview.roleId, event.semantics.clinical.roleId);
  assert.equal(review.details.clinicalReview.sourceDigest, digest(event));
  assert.deepEqual(review.details.receiptDigests, [receiptDigest]);
  assert.ok(checkedReviewers.length > 0 && checkedReviewers.every(id => id === reviewer.actorId));
  const reads = events.filter(e => e.operation === 'VALIDATION_LENS_READ' && e.details.reviewDetail === true);
  assert.equal(reads.length, 2);
  for (const { details } of reads) {
    assert.equal(details.actorId, reviewer.actorId);
    assert.equal(details.projectId, projectId);
    assert.equal(details.contentDigest, permitted.contentDigest);
  }
  assert.doesNotMatch(JSON.stringify(events), /SYNTHETIC_FIELD|SCHEDULED|Trim outside spaces/);
  rosterActive = false;
  assert.equal((await call(accept, command)).status, 403);
});
