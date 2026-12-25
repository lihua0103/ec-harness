import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { digest } from '../src/schema.js';
import type { LearningCaseRecord } from '../src/learning.js';
import type { ActivationEvidenceStore } from '../src/learning/activation-evidence.js';
import type { ActivationRunBinding } from '../src/learning/activation-evidence-service.js';
import {
  ACTIVATION_EVIDENCE_ROUTE,
  createKnowledgeServiceServer,
  verifyKnowledgeServicePresentation,
  type KnowledgeServiceServerOptions,
} from '../src/http.js';
import {
  activationEvidenceSigningMessage,
  createActivationEvidenceClient,
  type ActivationEvidenceClient,
  type ActivationEvidenceIssueRequest,
} from '../src/learning/activation-evidence-client.js';

// 合成夹具：无患者信息、无真实业务数据。
const INPUT_DIGEST = 'a'.repeat(64);
const ARTIFACT_DIGEST = 'b'.repeat(64);
const ARTIFACT_REF = 'c'.repeat(64);
const RECORD_DIGEST = 'd'.repeat(64);
const RECEIPT_DIGEST = 'e'.repeat(64);
const ACTIVATED_AT = '2026-01-02T00:00:00.000Z';
const PURPOSE = 'knowledge.learning.activation';

const principal = { actorId: 'service:platform-control', kind: 'service', orgId: 'org-1', region: 'region-1' };
const identity = { actorId: 'service:platform-control', orgId: 'org-1', region: 'region-1' };
const scope = { orgId: 'org-1', region: 'region-1', pluginId: 'plugin-x' };
const binding: ActivationRunBinding = {
  runId: 'run-1', orgId: 'org-1', region: 'region-1', pluginId: 'plugin-x', projectId: 'proj-1',
};
const requestInput = {
  projectId: 'proj-1', runId: 'run-1', correctionId: 'c-1',
  artifactRef: ARTIFACT_REF, artifactDigest: ARTIFACT_DIGEST,
  knowledge: { entryId: 'kn-1', revision: 3, contentDigest: RECORD_DIGEST },
};

// 合成测试密钥与 Node 标准库签发/验签，仅用于无网测试；不冒充部署签发器或生产凭据。
const { publicKey, privateKey } = generateKeyPairSync('ed25519');

function proofBinding(sourceCase: LearningCaseRecord, record: Record<string, unknown>): string {
  const proposal = sourceCase.proposal!;
  return digest([sourceCase.orgId, sourceCase.region, sourceCase.projectId, sourceCase.pluginId,
    sourceCase.caseId, sourceCase.sourceEvent, proposal.proposedBy,
    record.knowledgeId, record.revision, record.contentDigest]);
}

function makeCase(): LearningCaseRecord {
  const base: Record<string, unknown> = {
    caseId: 'case-1', orgId: 'org-1', region: 'region-1', pluginId: 'plugin-x', projectId: 'proj-1',
    sourceEvent: {
      eventId: 'revision:run-1:correction:c-1', contributor: 'platform-control', projectionVersion: 'l01-case/1',
      kind: 'revision.manual_edited', runId: 'run-1', inputDigest: INPUT_DIGEST,
      artifactDigest: ARTIFACT_DIGEST, payloadVersion: 2,
      semantics: {
        note: 'NEED_CORRECTION',
        evidence: {
          runId: 'run-1', correctionId: 'c-1',
          artifactRef: ARTIFACT_REF, artifactDigest: ARTIFACT_DIGEST, inputDigest: INPUT_DIGEST,
        },
        clinical: { roleId: 'crc-monitor', scenario: 'ae-followup', roleVersion: 'v1', reasonCode: 'NEED_CORRECTION' },
      },
    },
    hypothesisKey: 'hyp-1', status: 'PROPOSED',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    proposal: {
      knowledgeId: 'kn-1', revision: 3,
      proposedAt: '2026-01-01T00:00:00.000Z', proposedBy: 'operator:alice', sourceCaseId: 'case-1',
    },
  };
  return base as unknown as LearningCaseRecord;
}

function makeRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    knowledgeId: 'kn-1', revision: 3, orgId: 'org-1', region: 'region-1',
    pluginId: 'plugin-x', scope: 'plugin', state: 'ACTIVE', contentDigest: RECORD_DIGEST,
    content: '临床正文不得外泄', ...overrides,
  };
}

function makeAcceptedEvent(sourceCase: LearningCaseRecord, record: Record<string, unknown>): Record<string, unknown> {
  return {
    sequence: 1, id: record.knowledgeId, revision: record.revision,
    operation: 'KNOWLEDGE_REVIEW_ACCEPTED', createdAt: ACTIVATED_AT,
    details: {
      acceptedBy: 'operator:bob', acceptedByKind: 'operator',
      clinicalReview: {
        roleId: 'crc-monitor', scenario: 'ae-followup', roleVersion: 'v1',
        sourceBinding: proofBinding(sourceCase, record),
        sourceDigest: digest(sourceCase.sourceEvent),
        contentDigest: record.contentDigest,
        source: 'roster-x',
        capturedAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      },
      receiptDigests: [RECEIPT_DIGEST],
    },
  };
}

function fakeStore(): ActivationEvidenceStore {
  const caseRecord = makeCase();
  const record = makeRecord();
  const events = [makeAcceptedEvent(caseRecord, record)];
  return {
    learningCaseByCorrectionEvent: () => caseRecord,
    get: (id: string, revision?: number, ns?: { orgId: string; region: string }) => {
      if (record.knowledgeId !== id) return undefined;
      if (revision !== undefined && record.revision !== revision) return undefined;
      if (ns && (record.orgId !== ns.orgId || record.region !== ns.region)) return undefined;
      return record;
    },
    recentEvents: () => events,
  } as unknown as ActivationEvidenceStore;
}

/** presentation 时间窗相对可信测试时钟（当前时刻）生成，不写死到期日。 */
function presentationJson(notBeforeMs: number, notAfterMs: number): string {
  return JSON.stringify({
    subjectService: 'service:platform-control', audience: 'pk', keyId: 'k1', purposes: [PURPOSE],
    notBefore: new Date(notBeforeMs).toISOString(), notAfter: new Date(notAfterMs).toISOString(),
    delegation: { subject: 'service:platform-control', kind: 'service' },
  });
}
function validPresentation(now: number = Date.now()): string {
  return presentationJson(now - 60_000, now + 60_000);
}

function makeIssuer(calls: ActivationEvidenceIssueRequest[] = []) {
  return (request: ActivationEvidenceIssueRequest) => {
    calls.push(request);
    const presentation = validPresentation();
    const message = activationEvidenceSigningMessage({
      presentation, purpose: PURPOSE, method: request.method, path: request.path,
      bodySha256: request.bodySha256, actorId: request.actorId, kind: request.kind,
    });
    return {
      presentation,
      purpose: PURPOSE,
      signature: sign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64'),
      authorization: 'Bearer synthetic-service-token',
    };
  };
}

function verifySignature(input: {
  presentation: string; signature: string; purpose: string; path: string; method: 'POST';
  bodySha256: string; actorId: string; kind: string;
}): boolean {
  if (input.kind !== 'service') return false;
  try {
    const message = activationEvidenceSigningMessage({ ...input, kind: 'service' });
    return verify(null, Buffer.from(message, 'utf8'), publicKey, Buffer.from(input.signature, 'base64'));
  } catch {
    return false;
  }
}

function serverOptions(overrides: Partial<KnowledgeServiceServerOptions> = {}): KnowledgeServiceServerOptions {
  return {
    service: {} as KnowledgeServiceServerOptions['service'],
    authenticator: () => principal,
    serviceTrust: { trustedUpstreams: ['service:platform-control'], audience: 'pk', acceptedPurposes: [PURPOSE] },
    verifyServiceSignature: verifySignature,
    servicePresentationVerifier: verifyKnowledgeServicePresentation,
    serviceDecisionSink: () => undefined,
    activationEvidenceStore: fakeStore(),
    activationRunBindingReader: () => binding,
    ...overrides,
  } as KnowledgeServiceServerOptions;
}

interface HarnessOptions {
  server?: Partial<KnowledgeServiceServerOptions>;
  tamperBody?: boolean;
  delayMs?: number;
  respond?: (req: IncomingMessage, res: ServerResponse, bodyBytes: Buffer) => void | Promise<void>;
}

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return (server.address() as AddressInfo).port;
}
async function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}
async function startHarness(options: HarnessOptions = {}) {
  const state = { requests: 0, bodies: [] as string[], headers: [] as IncomingMessage['headers'][] };
  const servers: ReturnType<typeof createServer>[] = [];
  let mainPort = 0;
  if (!options.respond) {
    // 真实主分派（createKnowledgeServiceServer 的完整 HTTP 入口，不直调子处理器）。
    const main = createKnowledgeServiceServer(serverOptions(options.server));
    mainPort = await listen(main);
    servers.push(main);
  }
  // 前置代理只做观测/改体/延迟，业务分派仍在主服务内完成。
  const front = createServer(async (req, res) => {
    state.requests += 1;
    state.headers.push(req.headers);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const received = Buffer.concat(chunks);
    state.bodies.push(received.toString('utf8'));
    if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    if (options.respond) {
      await options.respond(req, res, received);
      return;
    }
    const forward = options.tamperBody
      ? Buffer.from(received.toString('utf8').replace('"kn-1"', '"kn-2"'), 'utf8')
      : received;
    const headers: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined || key === 'host' || key === 'content-length' || key === 'connection') continue;
      headers[key] = value;
    }
    headers['host'] = `127.0.0.1:${mainPort}`;
    headers['content-length'] = String(forward.byteLength);
    const upstream = httpRequest({
      host: '127.0.0.1', port: mainPort, method: req.method, path: req.url ?? '/', headers,
    }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'ACTIVATION_EVIDENCE_TRANSPORT' }));
    });
    upstream.end(forward);
  });
  const port = await listen(front);
  servers.push(front);
  const close = async () => { for (const server of servers) await closeServer(server); };
  return { baseUrl: `http://127.0.0.1:${port}`, state, close };
}

function makeClient(
  baseUrl: string,
  overrides: Partial<Parameters<typeof createActivationEvidenceClient>[0]> = {},
): ActivationEvidenceClient {
  return createActivationEvidenceClient({
    baseUrl, identity, issue: makeIssuer(), timeoutMs: 5000, ...overrides,
  });
}

const rejectsWith = (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code);
    return true;
  });

test('真 HTTP 分派：合成签名通过，请求体 7 键、响应仅 activationAt、单次决策审计', async () => {
  let verifierCalls = 0;
  let sinkCalls = 0;
  const harness = await startHarness({
    server: {
      verifyServiceSignature: (input) => { verifierCalls += 1; return verifySignature(input); },
      serviceDecisionSink: () => { sinkCalls += 1; },
    },
  });
  try {
    const issued: ActivationEvidenceIssueRequest[] = [];
    const client = makeClient(harness.baseUrl, { issue: makeIssuer(issued) });
    const verdict = await client.read(scope, requestInput);
    assert.deepEqual(verdict, { kind: 'VALID', evidence: { activationAt: ACTIVATED_AT } });
    assert.equal(harness.state.requests, 1);
    assert.ok(verifierCalls >= 1);
    assert.equal(sinkCalls, 1);
    const body = JSON.parse(harness.state.bodies[0]!) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), [
      'artifactDigest', 'artifactRef', 'correctionId', 'knowledge', 'pluginId', 'projectId', 'runId',
    ]);
    assert.equal(body['orgId'], undefined);
    assert.equal(body['region'], undefined);
    assert.equal(body['pluginId'], 'plugin-x');
    const headers = harness.state.headers[0]!;
    const sentPresentation = JSON.parse(String(headers['x-dsh-service-presentation'])) as Record<string, unknown>;
    assert.equal(sentPresentation['subjectService'], 'service:platform-control');
    assert.equal(headers['x-dsh-purpose'], PURPOSE);
    assert.equal(headers['authorization'], 'Bearer synthetic-service-token');
    assert.equal(typeof headers['x-dsh-service-signature'], 'string');
    assert.equal(issued.length, 1);
    assert.equal(issued[0]!.method, 'POST');
    assert.equal(issued[0]!.path, ACTIVATION_EVIDENCE_ROUTE);
    assert.equal(issued[0]!.body, harness.state.bodies[0]);
    assert.equal(issued[0]!.bodySha256,
      createHash('sha256').update(harness.state.bodies[0]!, 'utf8').digest('hex'));
    const text = JSON.stringify(verdict);
    assert.ok(!text.includes('临床正文'));
    assert.ok(!text.includes(RECORD_DIGEST));
  } finally {
    await harness.close();
  }
});

test('改体：服务端收到字节被改 → 验签失败 403，客户端抛 KNOWLEDGE_SERVICE_PRESENTATION_DENIED', async () => {
  const harness = await startHarness({ tamperBody: true });
  try {
    await rejectsWith(makeClient(harness.baseUrl).read(scope, requestInput), 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED');
    assert.equal(harness.state.requests, 1);
  } finally {
    await harness.close();
  }
});

test('拒签与缺证：签发端口抛错或凭据不完整一律零请求', async () => {
  const harness = await startHarness();
  try {
    const refusal = Object.assign(new Error('refused'), { code: 'SIGNER_REFUSED' });
    await rejectsWith(makeClient(harness.baseUrl, { issue: () => { throw refusal; } }).read(scope, requestInput), 'SIGNER_REFUSED');
    await rejectsWith(makeClient(harness.baseUrl, { issue: () => { throw new Error('down'); } }).read(scope, requestInput),
      'ACTIVATION_EVIDENCE_SIGNER_FAILED');
    const base = makeIssuer()({
      method: 'POST', path: ACTIVATION_EVIDENCE_ROUTE, body: '{}', bodySha256: '0'.repeat(64),
      actorId: identity.actorId, kind: 'service', orgId: identity.orgId, region: identity.region,
    });
    const badCredentials: unknown[] = [
      undefined,
      { ...base, signature: '' },
      { ...base, presentation: '' },
      { ...base, purpose: '' },
      { ...base, authorization: 'synthetic-service-token' },
      { ...base, presentation: JSON.stringify({ ...JSON.parse(base.presentation), subjectService: 'service:other' }) },
      { ...base, presentation: JSON.stringify({ ...JSON.parse(base.presentation), delegation: { subject: 'operator:alice', kind: 'operator' } }) },
      { ...base, presentation: JSON.stringify({ ...JSON.parse(base.presentation), delegation: { subject: 'service:other', kind: 'service' } }) },
      { ...base, presentation: JSON.stringify({ ...JSON.parse(base.presentation), purposes: ['other'] }) },
      { ...base, extra: true },
    ];
    for (const credential of badCredentials) {
      const client = makeClient(harness.baseUrl, { issue: () => credential as never });
      await rejectsWith(client.read(scope, requestInput), 'ACTIVATION_EVIDENCE_CREDENTIAL_INVALID');
    }
    assert.equal(harness.state.requests, 0);
  } finally {
    await harness.close();
  }
});

test('错域：自报 scope 域不符零请求；服务端 Run 绑定域不符 → INVALID authz.domain', async () => {
  const harness = await startHarness({
    server: { activationRunBindingReader: () => ({ ...binding, projectId: 'proj-other' }) },
  });
  try {
    await rejectsWith(
      makeClient(harness.baseUrl).read({ ...scope, orgId: 'org-other' }, requestInput),
      'ACTIVATION_EVIDENCE_SCOPE_INVALID',
    );
    await rejectsWith(
      makeClient(harness.baseUrl).read({ ...scope, region: 'region-other' }, requestInput),
      'ACTIVATION_EVIDENCE_SCOPE_INVALID',
    );
    assert.equal(harness.state.requests, 0);
    const verdict = await makeClient(harness.baseUrl).read(scope, requestInput);
    assert.deepEqual(verdict, { kind: 'INVALID', reason: 'authz.domain' });
    assert.equal(harness.state.requests, 1);
  } finally {
    await harness.close();
  }
});

test('presentation 拒绝：服务端验签器拒绝 → 403 且客户端抛码', async () => {
  const harness = await startHarness({
    server: { servicePresentationVerifier: () => ({ accepted: false, code: 'SERVICE_SUBJECT_UNTRUSTED' }) },
  });
  try {
    await rejectsWith(makeClient(harness.baseUrl).read(scope, requestInput), 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED');
    assert.equal(harness.state.requests, 1);
  } finally {
    await harness.close();
  }
});

test('异常响应：严格封闭校验、非 2xx 码透出、不回显额外字段', async () => {
  let next: { status: number; body: string } = { status: 200, body: '{}' };
  const harness = await startHarness({
    respond: (_req, res) => {
      res.writeHead(next.status, { 'content-type': 'application/json' });
      res.end(next.body);
    },
  });
  try {
    const client = makeClient(harness.baseUrl);
    const invalidBodies = [
      { status: 200, body: JSON.stringify({ ok: true, result: { kind: 'VALID', evidence: { activationAt: ACTIVATED_AT, extra: '临床正文' } } }) },
      { status: 200, body: JSON.stringify({ ok: true, result: { kind: 'VALID', evidence: {} } }) },
      { status: 200, body: JSON.stringify({ ok: true, result: { kind: 'VALID', evidence: { activationAt: 'not-iso' } } }) },
      { status: 200, body: JSON.stringify({ ok: true, result: { kind: 'MAYBE', reason: 'x' } }) },
      { status: 200, body: JSON.stringify({ ok: true, result: { kind: 'INVALID', reason: 'x', echo: '临床正文' } }) },
      { status: 200, body: JSON.stringify({ ok: false, error: 'SOMETHING' }) },
      { status: 200, body: 'not-json' },
      { status: 200, body: '' },
    ];
    for (const item of invalidBodies) {
      next = item;
      await rejectsWith(client.read(scope, requestInput), 'ACTIVATION_EVIDENCE_RESPONSE_INVALID');
    }
    next = { status: 503, body: JSON.stringify({ ok: false, error: 'ACTIVATION_SERVICE_UNAVAILABLE' }) };
    await rejectsWith(client.read(scope, requestInput), 'ACTIVATION_SERVICE_UNAVAILABLE');
    next = { status: 500, body: 'gateway' };
    await rejectsWith(client.read(scope, requestInput), 'ACTIVATION_EVIDENCE_HTTP_500');
    next = { status: 200, body: JSON.stringify({ ok: true, result: { kind: 'NOT_FOUND', reason: 'case.missing' } }) };
    assert.deepEqual(await client.read(scope, requestInput), { kind: 'NOT_FOUND', reason: 'case.missing' });
  } finally {
    await harness.close();
  }
});

test('禁跳转与超时：302 不跟随、慢响应显式 TIMEOUT', async () => {
  const redirect = await startHarness({
    respond: (_req, res) => {
      res.writeHead(302, { location: '/elsewhere' });
      res.end();
    },
  });
  try {
    await rejectsWith(makeClient(redirect.baseUrl).read(scope, requestInput), 'ACTIVATION_EVIDENCE_TRANSPORT');
    assert.equal(redirect.state.requests, 1);
  } finally {
    await redirect.close();
  }
  const slow = await startHarness({ delayMs: 250 });
  try {
    await rejectsWith(
      makeClient(slow.baseUrl, { timeoutMs: 30 }).read(scope, requestInput),
      'ACTIVATION_EVIDENCE_TIMEOUT',
    );
  } finally {
    await slow.close();
  }
});

test('输入封闭：未知键/非法摘要/非法配置 → 零请求', async () => {
  const harness = await startHarness();
  try {
    const client = makeClient(harness.baseUrl);
    await rejectsWith(client.read(scope, { ...requestInput, orgId: 'org-1' }), 'ACTIVATION_EVIDENCE_INPUT_INVALID');
    await rejectsWith(client.read(scope, { ...requestInput, artifactDigest: 'x' }), 'ACTIVATION_EVIDENCE_INPUT_INVALID');
    await rejectsWith(client.read(scope, { ...requestInput, knowledge: { ...requestInput.knowledge, revision: 0 } }),
      'ACTIVATION_EVIDENCE_INPUT_INVALID');
    await rejectsWith(client.read({ ...scope, extra: 'x' }, requestInput), 'ACTIVATION_EVIDENCE_SCOPE_INVALID');
    assert.equal(harness.state.requests, 0);
    assert.throws(() => createActivationEvidenceClient({
      baseUrl: 'http://127.0.0.1:1/prefix', identity, issue: makeIssuer(),
    }), (error: unknown) => (error as { code?: string }).code === 'ACTIVATION_EVIDENCE_CLIENT_CONFIG_INVALID');
    assert.throws(() => createActivationEvidenceClient({
      baseUrl: 'http://127.0.0.1:1', identity, issue: makeIssuer(), timeoutMs: 0,
    }), (error: unknown) => (error as { code?: string }).code === 'ACTIVATION_EVIDENCE_CLIENT_CONFIG_INVALID');
  } finally {
    await harness.close();
  }
});

function issueWith(presentation: string) {
  return (request: ActivationEvidenceIssueRequest) => ({
    presentation, purpose: PURPOSE,
    signature: sign(null, Buffer.from(activationEvidenceSigningMessage({
      presentation, purpose: PURPOSE, method: request.method, path: request.path,
      bodySha256: request.bodySha256, actorId: request.actorId, kind: request.kind,
    }), 'utf8'), privateKey).toString('base64'),
    authorization: 'Bearer synthetic-service-token',
  });
}

test('过期/未生效：presentation 时间窗相对可信测试时钟，服务端拒绝', async () => {
  const harness = await startHarness();
  try {
    const now = Date.now();
    const expired = presentationJson(now - 120_000, now - 60_000);
    const future = presentationJson(now + 60_000, now + 120_000);
    for (const presentation of [expired, future]) {
      await rejectsWith(makeClient(harness.baseUrl, { issue: issueWith(presentation) }).read(scope, requestInput),
        'KNOWLEDGE_SERVICE_PRESENTATION_DENIED');
    }
    assert.equal(harness.state.requests, 2);
    assert.deepEqual(await makeClient(harness.baseUrl).read(scope, requestInput),
      { kind: 'VALID', evidence: { activationAt: ACTIVATED_AT } });
    assert.equal(harness.state.requests, 3);
  } finally {
    await harness.close();
  }
});

test('签发超时：签发/请求/读体共用截止，超时后不晚发请求', async () => {
  const harness = await startHarness();
  try {
    const hanging = makeClient(harness.baseUrl, { timeoutMs: 30, issue: () => new Promise(() => undefined) });
    await rejectsWith(hanging.read(scope, requestInput), 'ACTIVATION_EVIDENCE_TIMEOUT');
    const slow = makeClient(harness.baseUrl, {
      timeoutMs: 30,
      issue: async (request) => { await new Promise((resolve) => setTimeout(resolve, 80)); return makeIssuer()(request); },
    });
    await rejectsWith(slow.read(scope, requestInput), 'ACTIVATION_EVIDENCE_TIMEOUT');
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(harness.state.requests, 0);
  } finally {
    await harness.close();
  }
});

test('传输边界：非回环只准 https，回环明文可用', () => {
  const make = (baseUrl: string) => createActivationEvidenceClient({ baseUrl, identity, issue: makeIssuer() });
  for (const baseUrl of ['http://example.com', 'http://10.0.0.5:8080', 'http://[2001:db8::1]:80']) {
    assert.throws(() => make(baseUrl), (error: unknown) =>
      (error as { code?: string }).code === 'ACTIVATION_EVIDENCE_CLIENT_CONFIG_INVALID');
  }
  assert.equal(typeof make('https://knowledge.example.com').read, 'function');
  assert.equal(typeof make('http://127.0.0.1:1').read, 'function');
  assert.equal(typeof make('http://localhost:1').read, 'function');
});

test('读体边界：字节流式限长超限取消；僵持读体受共同截止中止', async () => {
  const oversized = await startHarness({
    respond: (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('x'.repeat(1_000_001));
    },
  });
  try {
    await rejectsWith(makeClient(oversized.baseUrl).read(scope, requestInput), 'ACTIVATION_EVIDENCE_RESPONSE_TOO_LARGE');
  } finally {
    await oversized.close();
  }
  const stalled = await startHarness({
    respond: (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"ok":');
    },
  });
  try {
    await rejectsWith(makeClient(stalled.baseUrl, { timeoutMs: 40 }).read(scope, requestInput),
      'ACTIVATION_EVIDENCE_TIMEOUT');
  } finally {
    await stalled.close();
  }
});

test('忽略 signal 的注入 fetch/流：绝对截止仍按时拒绝，不晚返误绿', async () => {
  const harness = await startHarness();
  try {
    const neverFetch = makeClient(harness.baseUrl, {
      timeoutMs: 30,
      fetch: (() => new Promise(() => undefined)) as unknown as typeof fetch,
    });
    await rejectsWith(neverFetch.read(scope, requestInput), 'ACTIVATION_EVIDENCE_TIMEOUT');
    const lateFetch = makeClient(harness.baseUrl, {
      timeoutMs: 30,
      fetch: (() => new Promise((resolve) => setTimeout(() => resolve(new Response(JSON.stringify({
        ok: true, result: { kind: 'VALID', evidence: { activationAt: ACTIVATED_AT } },
      }), { status: 200, headers: { 'content-type': 'application/json' } })), 80))) as unknown as typeof fetch,
    });
    await rejectsWith(lateFetch.read(scope, requestInput), 'ACTIVATION_EVIDENCE_TIMEOUT');
    await new Promise((resolve) => setTimeout(resolve, 120));
    const fakeResponse = (read: () => Promise<unknown>, cancel: () => Promise<unknown>) => ({
      status: 200,
      body: { getReader: () => ({ read, cancel }) },
    }) as unknown as Response;
    const hangingStream = makeClient(harness.baseUrl, {
      timeoutMs: 30,
      fetch: (async () => fakeResponse(
        () => new Promise(() => undefined),
        () => new Promise(() => undefined),
      )) as unknown as typeof fetch,
    });
    await rejectsWith(hangingStream.read(scope, requestInput), 'ACTIVATION_EVIDENCE_TIMEOUT');
    const stuckCancel = makeClient(harness.baseUrl, {
      timeoutMs: 1000,
      fetch: (async () => fakeResponse(
        async () => ({ done: false, value: new Uint8Array(1_000_001) }),
        () => new Promise(() => undefined),
      )) as unknown as typeof fetch,
    });
    await rejectsWith(stuckCancel.read(scope, requestInput), 'ACTIVATION_EVIDENCE_RESPONSE_TOO_LARGE');
    assert.equal(harness.state.requests, 0);
  } finally {
    await harness.close();
  }
});
