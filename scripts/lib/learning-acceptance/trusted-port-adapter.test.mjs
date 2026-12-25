/** DEC2B3A/DEC2B3AR：trusted-port-adapter.mjs 无库契约测试（node:test，全内存假源，不触 PG、不建进程外资源）。
 *
 *  覆盖：构造期缺失/不符拒；冻结五法恰好五个；PK+PC 共有原件逐字段同值与单侧存在/异值/错域拒；
 *  双撤回严格布尔与并集；knowledgeReader/回执链接透传（throw/thenable 不空化不吞）；
 *  次轮回执：真无投影 []、十四键对域/决策/六键、异 run/异源/异 R1 号、REVOKED→[]、
 *  三态 outcome 原样透传、两边一致非法 outcome/仅 tenant 错域/usageEvents 异值、
 *  形状坏与 thenable 拒。关键错误码用整串相等断言，同时证明错误信息不泄露记录值。
 *  注：adapter 的 DECISION_SHAPE_INVALID 守卫经 decisionEvidenceGet 嵌套同值校验后不可达，
 *  嵌套形状坏的真实守卫是 SOURCE_FIELD_MISMATCH:<key>，本套件按真守卫断言（不放宽）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTrustedEvidencePort } from './trusted-port-adapter.mjs';

const SCOPE = Object.freeze({ tenantId: 'tenant-1', projectId: 'proj-1', orgId: 'org-1', regionId: 'region-1' });
const PK_REGION = 'region-1';

function makeTarget(over = {}) {
  return { objectType: 'artifact', businessObjectId: 'art-1', version: '1.0.0', revision: 2, sha256: 'a'.repeat(64), ...over };
}

function makeKnowledgeRef(over = {}) {
  return { entryId: 'k-1', revision: 3, contentDigest: 'b'.repeat(64), scope: 'project', ...over };
}

function makeNextRoundCheck(over = {}) {
  return { plannedRoundId: 'round-2', criterionId: 'crit-1', status: 'PENDING', ...over };
}

function makePkEvidence(over = {}) {
  return {
    schemaVersion: 'decision-evidence/v1',
    evidenceId: 'ev-1',
    idempotencyKey: 'idem-1',
    runId: 'run-R1',
    projectId: 'proj-1',
    scenarioId: 'scene-1',
    roleId: 'role-1',
    target: makeTarget(),
    knowledgeRef: makeKnowledgeRef(),
    decision: 'ADOPTED',
    reasonCode: 'APPLICABLE',
    rationale: 'ok',
    nextRoundCheck: makeNextRoundCheck(),
    usageEvents: [{ kind: 'RETRIEVED', eventId: 'u-1', runId: 'run-R1' }],
    observedAt: '2026-01-01T00:00:00Z',
    sourceEventId: 'src-r1',
    state: 'ACTIVE',
    ...over,
  };
}

function makePcRecord(over = {}) {
  const { tenantId, orgId, regionId, ...rest } = over;
  return {
    ...makePkEvidence(),
    tenantId: tenantId ?? SCOPE.tenantId,
    orgId: orgId ?? SCOPE.orgId,
    regionId: regionId ?? SCOPE.regionId,
    actorId: 'actor-1',
    ...rest,
  };
}

function makeAuthorityRecord(over = {}) {
  return {
    receiptId: 'rcpt-r2',
    evidenceId: 'ev-1',
    projectId: SCOPE.projectId,
    orgId: SCOPE.orgId,
    regionId: SCOPE.regionId,
    target: makeTarget(),
    knowledgeRef: makeKnowledgeRef(),
    runId: 'run-R2',
    plannedRoundId: 'round-2',
    criterionId: 'crit-1',
    outcome: 'IMPROVED',
    observedAt: '2026-01-02T00:00:00Z',
    source: 'exec-r2',
    status: 'VALID',
    ...over,
  };
}

function makeProjection(over = {}) {
  return {
    receiptId: 'rcpt-r2',
    evidenceId: 'ev-1',
    plannedRoundId: 'round-2',
    criterionId: 'crit-1',
    outcome: 'IMPROVED',
    observedAt: '2026-01-02T00:00:00Z',
    ...over,
  };
}

/** 内存假源：记录 PK/PC 每次调用入参，供断言受信上下文与固定域不被请求改写。 */
function makeFakes(over = {}) {
  const state = {
    pkRecords: over.pkRecords ?? new Map([['ev-1', makePkEvidence()]]),
    pcRecords: over.pcRecords ?? new Map([['ev-1', makePcRecord()]]),
    pkRetracted: over.pkRetracted ?? new Set(),
    pcRetracted: over.pcRetracted ?? new Set(),
    knowledge: over.knowledge ?? new Map([['k-1', { revision: 3, contentDigest: 'b'.repeat(64), scope: 'project' }]]),
    links: over.links ?? new Map([['ev-1', { evidenceId: 'ev-1', receiptId: 'rcpt-r1' }]]),
    projections: over.projections ?? new Map(),
    authority: over.authority ?? new Map(),
  };
  const calls = { pkGet: [], pkRetracted: [], reader: [], pcGet: [], pcIsRetracted: [], link: [], projection: [], lookup: [] };
  const pk = {
    decisionEvidenceGet: (evidenceId, trusted) => { calls.pkGet.push([evidenceId, trusted]); return state.pkRecords.get(evidenceId); },
    decisionEvidenceRetracted: (evidenceId, trusted) => { calls.pkRetracted.push([evidenceId, trusted]); return state.pkRetracted.has(evidenceId); },
    knowledgeReader: (entryId) => { calls.reader.push(entryId); return state.knowledge.get(entryId); },
  };
  const pc = {
    getDecision: (scope, evidenceId) => { calls.pcGet.push([scope, evidenceId]); return state.pcRecords.get(evidenceId); },
    isRetracted: (scope, evidenceId) => { calls.pcIsRetracted.push([scope, evidenceId]); return state.pcRetracted.has(evidenceId); },
    getReceiptLinkByEvidence: (scope, evidenceId) => { calls.link.push([scope, evidenceId]); return state.links.get(evidenceId); },
    nextRoundAuthority: {
      getProjectionByEvidence: (evidenceId) => { calls.projection.push(evidenceId); return state.projections.get(evidenceId); },
      lookupReceipt: (receiptId) => { calls.lookup.push(receiptId); return state.authority.get(receiptId); },
    },
  };
  return { pk, pc, calls };
}

function makePort(over = {}) {
  const { pk, pc, calls } = makeFakes(over);
  const config = {
    pk,
    pc,
    pcScope: over.pcScope ?? { ...SCOPE },
    pkTrustedRegion: over.pkTrustedRegion ?? PK_REGION,
    ...over.config,
  };
  return { port: createTrustedEvidencePort(config), calls };
}

/** 断言抛错且错误信息恰为固定码（既锁错误码，也证明无记录值泄露）。 */
function assertExactCode(fn, code) {
  assert.throws(fn, (error) => error instanceof Error && error.message === `TRUSTED_PORT_ADAPTER_${code}`);
}

test('构造期缺失/不符一律拒', () => {
  const { pk, pc } = makeFakes();
  const base = { pk, pc, pcScope: { ...SCOPE }, pkTrustedRegion: PK_REGION };
  assertExactCode(() => createTrustedEvidencePort({ ...base, pk: { ...pk, decisionEvidenceGet: undefined } }), 'SOURCE_NOT_FUNCTION:pk.decisionEvidenceGet');
  assertExactCode(() => createTrustedEvidencePort({ ...base, pc: { ...pc, nextRoundAuthority: undefined } }), 'CONFIG_AUTHORITY');
  assertExactCode(() => createTrustedEvidencePort({ ...base, pkTrustedRegion: 0 }), 'SCOPE_INVALID:pkTrustedRegion');
  assertExactCode(() => createTrustedEvidencePort({ ...base, pcScope: { ...SCOPE, regionId: '' } }), 'SCOPE_INVALID:regionId');
  assertExactCode(() => createTrustedEvidencePort({ ...base, pcScope: { ...SCOPE, tenantId: ' t ' } }), 'SCOPE_INVALID:tenantId');
  assertExactCode(() => createTrustedEvidencePort({ ...base, pk: { ...pk, knowledgeReader: 'nope' } }), 'SOURCE_NOT_FUNCTION:pk.knowledgeReader');
});

test('端口冻结且恰好五个方法、单参签名', () => {
  const { port } = makePort();
  assert.equal(Object.isFrozen(port), true);
  assert.deepEqual(Object.keys(port).sort(), [
    'decisionEvidenceGet', 'decisionEvidenceRetracted', 'evidenceReceiptLinkGet',
    'knowledgeRevisionGet', 'nextRoundReceiptsFor',
  ]);
  for (const method of Object.keys(port)) {
    assert.equal(typeof port[method], 'function');
    assert.equal(port[method].length, 1);
  }
});

test('decisionEvidenceGet 双源一致返回 PK 记录并固定受信上下文与域', () => {
  const { port, calls } = makePort();
  const record = port.decisionEvidenceGet('ev-1');
  assert.equal(record.evidenceId, 'ev-1');
  assert.deepEqual(calls.pkGet[0], ['ev-1', { trustedRegion: PK_REGION }]);
  assert.deepEqual(calls.pcGet[0], [SCOPE, 'ev-1']);
});

test('pkTrustedRegion 为空串时上下文缺省不填默认', () => {
  const { port, calls } = makePort({ pkTrustedRegion: '' });
  assert.equal(port.decisionEvidenceGet('ev-1').evidenceId, 'ev-1');
  assert.equal(calls.pkGet[0][1], undefined);
});

test('双源皆缺返回 undefined', () => {
  const { port } = makePort({ pkRecords: new Map(), pcRecords: new Map() });
  assert.equal(port.decisionEvidenceGet('ev-1'), undefined);
});

test('共有字段异值拒（整码断言，无值泄露）', () => {
  const { port } = makePort({ pcRecords: new Map([['ev-1', makePcRecord({ decision: 'REJECTED' })]]) });
  assertExactCode(() => port.decisionEvidenceGet('ev-1'), 'SOURCE_FIELD_MISMATCH:decision');
});

test('嵌套 target 可选键异值拒（整码断言）', () => {
  const pkRecord = makePkEvidence();
  pkRecord.target = makeTarget({ formId: 'form-9' });
  const { port } = makePort({ pkRecords: new Map([['ev-1', pkRecord]]) });
  assertExactCode(() => port.decisionEvidenceGet('ev-1'), 'SOURCE_FIELD_MISMATCH:target');
});

test('嵌套必填键缺失由 SOURCE_FIELD_MISMATCH 真守卫承接', () => {
  const pkRecord = makePkEvidence();
  pkRecord.target = { objectType: 'artifact', businessObjectId: 'art-1', version: '1.0.0', revision: 2 };
  const { port } = makePort({ pkRecords: new Map([['ev-1', pkRecord]]) });
  assertExactCode(() => port.decisionEvidenceGet('ev-1'), 'SOURCE_FIELD_MISMATCH:target');
});

test('usageEvents 元素异值/异长/异形拒（整码断言，无值泄露）', () => {
  const kindDiff = makePcRecord();
  kindDiff.usageEvents = [{ kind: 'USED', eventId: 'u-1', runId: 'run-R1' }];
  const { port } = makePort({ pcRecords: new Map([['ev-1', kindDiff]]) });
  assertExactCode(() => port.decisionEvidenceGet('ev-1'), 'SOURCE_FIELD_MISMATCH:usageEvents');
  const shorter = makePcRecord();
  shorter.usageEvents = [];
  const lenPort = makePort({ pcRecords: new Map([['ev-1', shorter]]) });
  assertExactCode(() => lenPort.port.decisionEvidenceGet('ev-1'), 'SOURCE_FIELD_MISMATCH:usageEvents');
  const extraKey = makePcRecord();
  extraKey.usageEvents = [{ kind: 'RETRIEVED', eventId: 'u-1', runId: 'run-R1', extra: 1 }];
  const shapePort = makePort({ pcRecords: new Map([['ev-1', extraKey]]) });
  assertExactCode(() => shapePort.port.decisionEvidenceGet('ev-1'), 'SOURCE_FIELD_MISMATCH:usageEvents');
});

test('单侧存在拒（不择一采信）', () => {
  const { port } = makePort({ pcRecords: new Map() });
  assertExactCode(() => port.decisionEvidenceGet('ev-1'), 'SOURCE_PRESENCE_MISMATCH');
});

test('PC 原件四域与构造域不符拒（整码断言，无值泄露）', () => {
  const { port } = makePort({ pcRecords: new Map([['ev-1', makePcRecord({ orgId: 'org-2' })]]) });
  assertExactCode(() => port.decisionEvidenceGet('ev-1'), 'PC_DOMAIN_MISMATCH');
});

test('PC 原件仅 tenantId 错域拒（其余共有字段一致，无值泄露）', () => {
  const { port } = makePort({ pcRecords: new Map([['ev-1', makePcRecord({ tenantId: 'tenant-2' })]]) });
  assertExactCode(() => port.decisionEvidenceGet('ev-1'), 'PC_DOMAIN_MISMATCH');
});

test('源方法异常原样上抛不空化', () => {
  const boom = new Error('boom-storage');
  const { pk, pc } = makeFakes();
  pk.decisionEvidenceGet = () => { throw boom; };
  const port = createTrustedEvidencePort({ pk, pc, pcScope: { ...SCOPE }, pkTrustedRegion: PK_REGION });
  assert.throws(() => port.decisionEvidenceGet('ev-1'), (error) => error === boom);
});

test('双撤回：严格布尔 + 并集防漏撤回', () => {
  const { port, calls } = makePort();
  assert.equal(port.decisionEvidenceRetracted('ev-1'), false);
  assert.deepEqual(calls.pkRetracted[0], ['ev-1', { trustedRegion: PK_REGION }]);
  const bothTrue = makePort({ pkRetracted: new Set(['ev-1']), pcRetracted: new Set(['ev-1']) });
  assert.equal(bothTrue.port.decisionEvidenceRetracted('ev-1'), true);
  const pkOnly = makePort({ pkRetracted: new Set(['ev-1']) });
  assert.equal(pkOnly.port.decisionEvidenceRetracted('ev-1'), true);
  const pcOnly = makePort({ pcRetracted: new Set(['ev-1']) });
  assert.equal(pcOnly.port.decisionEvidenceRetracted('ev-1'), true);
});

test('双撤回任一源非严格布尔拒（整码断言）', () => {
  const { pk, pc } = makeFakes();
  pk.decisionEvidenceRetracted = () => undefined;
  const portPk = createTrustedEvidencePort({ pk, pc, pcScope: { ...SCOPE }, pkTrustedRegion: PK_REGION });
  assertExactCode(() => portPk.decisionEvidenceRetracted('ev-1'), 'RETRACT_NOT_BOOLEAN');
  const { pk: pk2, pc: pc2 } = makeFakes();
  pc2.isRetracted = () => 0;
  const portPc = createTrustedEvidencePort({ pk: pk2, pc: pc2, pcScope: { ...SCOPE }, pkTrustedRegion: PK_REGION });
  assertExactCode(() => portPc.decisionEvidenceRetracted('ev-1'), 'RETRACT_NOT_BOOLEAN');
});

test('knowledgeRevisionGet 透传：值、异常、thenable 均不空化不吞', () => {
  const { port, calls } = makePort();
  const current = port.knowledgeRevisionGet('k-1');
  assert.deepEqual(current, { revision: 3, contentDigest: 'b'.repeat(64), scope: 'project' });
  assert.deepEqual(calls.reader, ['k-1']);
  const boom = new Error('reader-boom');
  const { pk, pc } = makeFakes();
  pk.knowledgeReader = () => { throw boom; };
  const throwingPort = createTrustedEvidencePort({ pk, pc, pcScope: { ...SCOPE }, pkTrustedRegion: PK_REGION });
  assert.throws(() => throwingPort.knowledgeRevisionGet('k-1'), (error) => error === boom);
  const pending = Promise.resolve({ revision: 9 });
  const { pk: pk3, pc: pc3 } = makeFakes();
  pk3.knowledgeReader = () => pending;
  const thenablePort = createTrustedEvidencePort({ pk: pk3, pc: pc3, pcScope: { ...SCOPE }, pkTrustedRegion: PK_REGION });
  assert.equal(thenablePort.knowledgeRevisionGet('k-1'), pending);
});

test('evidenceReceiptLinkGet 透传：链接、受控失效 undefined、异常上抛', () => {
  const { port, calls } = makePort();
  const link = port.evidenceReceiptLinkGet('ev-1');
  assert.deepEqual(link, { evidenceId: 'ev-1', receiptId: 'rcpt-r1' });
  assert.deepEqual(calls.link[0], [SCOPE, 'ev-1']);
  const absent = makePort({ links: new Map() });
  assert.equal(absent.port.evidenceReceiptLinkGet('ev-1'), undefined);
  const boom = new Error('link-boom');
  const { pk, pc } = makeFakes();
  pc.getReceiptLinkByEvidence = () => { throw boom; };
  const throwingPort = createTrustedEvidencePort({ pk, pc, pcScope: { ...SCOPE }, pkTrustedRegion: PK_REGION });
  assert.throws(() => throwingPort.evidenceReceiptLinkGet('ev-1'), (error) => error === boom);
});

test('次轮回执：真无投影返回空数组', () => {
  const { port } = makePort();
  assert.deepEqual(port.nextRoundReceiptsFor('ev-1'), []);
});

test('次轮回执：合法 R2 返回唯一六键投影（仅 IMPROVED 由 binder 放行，三态原样透传）', () => {
  const projection = makeProjection();
  const record = makeAuthorityRecord();
  const { port } = makePort({ projections: new Map([['ev-1', projection]]), authority: new Map([['rcpt-r2', record]]) });
  const receipts = port.nextRoundReceiptsFor('ev-1');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0], projection);
  assert.deepEqual(Object.keys(receipts[0]).sort(), [
    'criterionId', 'evidenceId', 'observedAt', 'outcome', 'plannedRoundId', 'receiptId',
  ]);
  for (const outcome of ['NOT_IMPROVED', 'INCONCLUSIVE']) {
    const mixed = makePort({
      projections: new Map([['ev-1', makeProjection({ outcome })]]),
      authority: new Map([['rcpt-r2', makeAuthorityRecord({ outcome })]]),
    });
    const rows = mixed.port.nextRoundReceiptsFor('ev-1');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].outcome, outcome);
  }
});

test('次轮回执：权威记录动态核失效（无记录/REVOKED）返回空数组不复活', () => {
  const { port } = makePort({ projections: new Map([['ev-1', makeProjection()]]) });
  assert.deepEqual(port.nextRoundReceiptsFor('ev-1'), []);
  const revoked = makePort({
    projections: new Map([['ev-1', makeProjection()]]),
    authority: new Map([['rcpt-r2', makeAuthorityRecord({ status: 'REVOKED' })]]),
  });
  assert.deepEqual(revoked.port.nextRoundReceiptsFor('ev-1'), []);
});

test('次轮回执：十四键对域不符拒（整码断言，无值泄露）', () => {
  const record = makeAuthorityRecord({ orgId: 'org-2' });
  const { port } = makePort({
    projections: new Map([['ev-1', makeProjection()]]),
    authority: new Map([['rcpt-r2', record]]),
  });
  assertExactCode(() => port.nextRoundReceiptsFor('ev-1'), 'DOMAIN_MISMATCH');
});

test('次轮回执：十四键对决策不符拒（target/projectId/轮次/判据，整码断言）', () => {
  const record = makeAuthorityRecord({ target: makeTarget({ revision: 7 }) });
  const { port } = makePort({
    projections: new Map([['ev-1', makeProjection()]]),
    authority: new Map([['rcpt-r2', record]]),
  });
  assertExactCode(() => port.nextRoundReceiptsFor('ev-1'), 'AUTHORITY_DECISION_MISMATCH');
});

test('次轮回执：投影与十四键记录六键不一致拒（整码断言）', () => {
  const { port } = makePort({
    projections: new Map([['ev-1', makeProjection({ observedAt: '2026-01-03T00:00:00Z' })]]),
    authority: new Map([['rcpt-r2', makeAuthorityRecord()]]),
  });
  assertExactCode(() => port.nextRoundReceiptsFor('ev-1'), 'PROJECTION_MISMATCH');
});

test('次轮回执：同 run / 同源 / 复用 R1 号一律拒（整码断言，无值泄露）', () => {
  const sameRun = makePort({
    projections: new Map([['ev-1', makeProjection()]]),
    authority: new Map([['rcpt-r2', makeAuthorityRecord({ runId: 'run-R1' })]]),
  });
  assertExactCode(() => sameRun.port.nextRoundReceiptsFor('ev-1'), 'SAME_RUN');
  const sameSource = makePort({
    projections: new Map([['ev-1', makeProjection()]]),
    authority: new Map([['rcpt-r2', makeAuthorityRecord({ source: 'src-r1' })]]),
  });
  assertExactCode(() => sameSource.port.nextRoundReceiptsFor('ev-1'), 'SAME_SOURCE');
  const collision = makePort({
    projections: new Map([['ev-1', makeProjection({ receiptId: 'rcpt-r1' })]]),
    authority: new Map([['rcpt-r1', makeAuthorityRecord({ receiptId: 'rcpt-r1' })]]),
  });
  assertExactCode(() => collision.port.nextRoundReceiptsFor('ev-1'), 'R1_RECEIPT_COLLISION');
});

test('次轮回执：R2 观测早于 R1 决策拒（整码断言）', () => {
  const { port } = makePort({
    projections: new Map([['ev-1', makeProjection({ observedAt: '2025-12-31T00:00:00Z' })]]),
    authority: new Map([['rcpt-r2', makeAuthorityRecord({ observedAt: '2025-12-31T00:00:00Z' })]]),
  });
  assertExactCode(() => port.nextRoundReceiptsFor('ev-1'), 'OBSERVED_ORDER_INVALID');
});

test('次轮回执：两边一致非法 outcome 拒（OUTCOME_SHAPE，整码断言无值泄露）', () => {
  const consistentBad = makePort({
    projections: new Map([['ev-1', makeProjection({ outcome: 'MAYBE' })]]),
    authority: new Map([['rcpt-r2', makeAuthorityRecord({ outcome: 'MAYBE' })]]),
  });
  assertExactCode(() => consistentBad.port.nextRoundReceiptsFor('ev-1'), 'OUTCOME_SHAPE_INVALID');
  const mixedBad = makePort({
    projections: new Map([['ev-1', makeProjection({ outcome: 'MAYBE' })]]),
    authority: new Map([['rcpt-r2', makeAuthorityRecord({ outcome: 'IMPROVED' })]]),
  });
  assertExactCode(() => mixedBad.port.nextRoundReceiptsFor('ev-1'), 'PROJECTION_MISMATCH');
});

test('次轮回执：投影/权威记录形状坏拒（多键、缺键、异状态值，整码断言）', () => {
  const extraKey = { ...makeProjection(), extra: 1 };
  const { port: portExtra } = makePort({ projections: new Map([['ev-1', extraKey]]) });
  assertExactCode(() => portExtra.nextRoundReceiptsFor('ev-1'), 'PROJECTION_SHAPE_INVALID');
  const missingSource = makeAuthorityRecord();
  delete missingSource.source;
  const { port: portShape } = makePort({
    projections: new Map([['ev-1', makeProjection()]]),
    authority: new Map([['rcpt-r2', missingSource]]),
  });
  assertExactCode(() => portShape.nextRoundReceiptsFor('ev-1'), 'AUTHORITY_SHAPE_INVALID');
  const badStatus = makePort({
    projections: new Map([['ev-1', makeProjection()]]),
    authority: new Map([['rcpt-r2', makeAuthorityRecord({ status: 'GONE' })]]),
  });
  assertExactCode(() => badStatus.port.nextRoundReceiptsFor('ev-1'), 'AUTHORITY_STATUS_INVALID');
});

test('次轮回执：决策缺失拒、投影 thenable 拒（不空化不吞，整码断言）', () => {
  const { port } = makePort({
    pkRecords: new Map(), pcRecords: new Map(),
    projections: new Map([['ev-1', makeProjection()]]),
    authority: new Map([['rcpt-r2', makeAuthorityRecord()]]),
  });
  assertExactCode(() => port.nextRoundReceiptsFor('ev-1'), 'DECISION_MISSING');
  const pending = Promise.resolve(makeProjection());
  const thenable = makePort({ projections: new Map([['ev-1', pending]]) });
  assertExactCode(() => thenable.port.nextRoundReceiptsFor('ev-1'), 'PROJECTION_SHAPE_INVALID');
});
