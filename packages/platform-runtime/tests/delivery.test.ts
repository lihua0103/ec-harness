import test from 'node:test';
import assert from 'node:assert/strict';
import type { DeliveryPackage, ManifestEntry, ReleaseTierInput } from '../src/delivery/index.js';
import {
  buildReleaseReceipt, canDownload, decideReleaseTier, DELIVERY_FACT_AXES, DELIVERY_TERMINAL_STATES,
  DeliveryError, factsComplete, independenceAccepted, markDelivered, markReceived,
  pickDeliveryFacts, sealNextVersion, sealPackage, supersedePackage, withdrawDeliveryPackage,
} from '../src/delivery/index.js';

const expectThrowsCode = (action: () => unknown, code: string): void => {
  assert.throws(action, (error: unknown) => error instanceof DeliveryError && error.code === code, `期望 ${code}`);
};

/** 两项工件的标准清单：相对路径、十六进制摘要（长度 10）、正整数大小。 */
const manifest = (): ManifestEntry[] => [
  { path: 'reports/summary.md', digest: 'a1b2c3d4e5', size: 120 },
  { path: 'reports/data.json', digest: 'f0e1d2c3b4a5', size: 300 },
];

/** 封存一版基准交付包：pkg-1 / 项目X交付包 / SEALED / revision 1。 */
const sealed = (): DeliveryPackage => sealPackage({
  packageId: 'pkg-1', name: '项目X交付包', manifest: manifest(), now: '2026-12-09T10:00:00Z', actor: 'qa-lead',
});

/** 生产真实项目为底版的放行档位输入，用 overrides 覆盖单个维度。 */
const tierInput = (overrides: Partial<ReleaseTierInput> = {}): ReleaseTierInput => ({
  environment: 'production',
  dataClass: 'real',
  regulated: false,
  trackRecordMet: false,
  independence: 'deterministic',
  signingRulesKnown: true,
  ...overrides,
});

test('DLV-01 独立性分类：确定性验证与独立人工复核算独立 QC，仅模型审阅与无审阅不算', () => {
  assert.equal(independenceAccepted('deterministic'), true);
  assert.equal(independenceAccepted('human-review'), true);
  assert.equal(independenceAccepted('model-review-only'), false);
  assert.equal(independenceAccepted('none'), false);
});

test('DLV-01 仅模型审阅：不构成独立 QC，恒 A1 且不得自动放行', () => {
  const verdict = decideReleaseTier(tierInput({ independence: 'model-review-only', trackRecordMet: true, tenantCap: 'A2' }));
  assert.deepEqual(verdict, { tier: 'A1', autoReleasable: false, basis: ['INDEPENDENT_QC_MISSING'] });
  assert.deepEqual(decideReleaseTier(tierInput({ independence: 'none' })).basis, ['INDEPENDENT_QC_MISSING']);
});

test('DLV-01 受监管交付恒 A1：签署规则未知再加 HOLD 注记，不随战绩与租户上限放宽', () => {
  const known = decideReleaseTier(tierInput({ regulated: true, trackRecordMet: true, tenantCap: 'A3' }));
  assert.deepEqual(known, { tier: 'A1', autoReleasable: false, basis: ['REGULATED_ALWAYS_A1'] });
  const unknown = decideReleaseTier(tierInput({ regulated: true, signingRulesKnown: false }));
  assert.deepEqual(unknown, {
    tier: 'A1', autoReleasable: false, basis: ['REGULATED_ALWAYS_A1', 'SIGNING_RULES_UNKNOWN_HOLD_A1'],
  });
});

test('DLV-01 开发环境合成数据：数字 QC 通过即 A2 自动放行', () => {
  assert.deepEqual(decideReleaseTier(tierInput({ environment: 'development', dataClass: 'synthetic' })), {
    tier: 'A2', autoReleasable: true, basis: ['DEVELOPMENT_SYNTHETIC_A2'],
  });
});

test('DLV-01 真实项目默认 A1：达战绩且租户上限允许到 A2 才升档，缺任一条件不升', () => {
  assert.deepEqual(decideReleaseTier(tierInput()).basis, ['REAL_PROJECT_DEFAULT_A1']);
  assert.deepEqual(decideReleaseTier(tierInput({ trackRecordMet: true })).basis, ['REAL_PROJECT_DEFAULT_A1']);
  assert.deepEqual(decideReleaseTier(tierInput({ tenantCap: 'A2' })).basis, ['REAL_PROJECT_DEFAULT_A1']);
  assert.deepEqual(decideReleaseTier(tierInput({ trackRecordMet: true, tenantCap: 'A1' })).basis, ['REAL_PROJECT_DEFAULT_A1']);
  const promoted = decideReleaseTier(tierInput({ trackRecordMet: true, tenantCap: 'A2' }));
  assert.deepEqual(promoted, { tier: 'A2', autoReleasable: true, basis: ['TRACK_RECORD_MET_TENANT_CAP_ALLOWS'] });
  assert.equal(decideReleaseTier(tierInput({ trackRecordMet: true, tenantCap: 'A3' })).tier, 'A2');
});

test('DLV-01 环境与数据类别不匹配：开发真实、生产合成均按 A1 持有', () => {
  assert.deepEqual(decideReleaseTier(tierInput({ environment: 'development', dataClass: 'real' })).basis, ['ENVIRONMENT_DATA_MISMATCH_A1']);
  assert.deepEqual(decideReleaseTier(tierInput({ environment: 'production', dataClass: 'synthetic' })).basis, ['ENVIRONMENT_DATA_MISMATCH_A1']);
});

test('DLV-01 放行回执：保留判定结论与当时的输入快照及判定人、时间', () => {
  const input = tierInput({ trackRecordMet: true, tenantCap: 'A2' });
  const receipt = buildReleaseReceipt(decideReleaseTier(input), input, { decidedAt: '2026-12-09T10:00:00Z', actor: 'release-bot' });
  assert.equal(receipt.tier, 'A2');
  assert.equal(receipt.autoReleasable, true);
  assert.deepEqual(receipt.basis, ['TRACK_RECORD_MET_TENANT_CAP_ALLOWS']);
  assert.equal(receipt.environment, 'production');
  assert.equal(receipt.dataClass, 'real');
  assert.equal(receipt.regulated, false);
  assert.equal(receipt.trackRecordMet, true);
  assert.equal(receipt.tenantCap, 'A2');
  assert.equal(receipt.independence, 'deterministic');
  assert.equal(receipt.decidedAt, '2026-12-09T10:00:00Z');
  assert.equal(receipt.actor, 'release-bot');
  const capped = buildReleaseReceipt(decideReleaseTier(tierInput()), tierInput(), { decidedAt: 't', actor: 'a' });
  assert.equal(capped.tenantCap, undefined);
});

test('DLV-02 封存成功：version/revision 为 1、状态 SEALED、留 seal 历史', () => {
  const pkg = sealed();
  assert.equal(pkg.version, 1);
  assert.equal(pkg.revision, 1);
  assert.equal(pkg.state, 'SEALED');
  assert.equal(pkg.sealedAt, '2026-12-09T10:00:00Z');
  assert.equal(pkg.createdBy, 'qa-lead');
  assert.equal(pkg.history.length, 1);
  assert.equal(pkg.history[0]?.action, 'seal');
});

test('DLV-02 清单校验：空清单、绝对路径、上跳路径、重复路径、坏摘要、坏大小各自报错', () => {
  const entry = (path: string, digest = 'a1b2c3d4e5', size = 1): ManifestEntry => ({ path, digest, size });
  const seal = (manifestItems: ManifestEntry[]): void => {
    sealPackage({ packageId: 'p', name: 'n', manifest: manifestItems, now: 't', actor: 'a' });
  };
  expectThrowsCode(() => seal([]), 'DELIVERY_MANIFEST_EMPTY');
  expectThrowsCode(() => seal([entry('/abs/summary.md')]), 'DELIVERY_MANIFEST_PATH_INVALID');
  expectThrowsCode(() => seal([entry('C:\\tmp\\summary.md')]), 'DELIVERY_MANIFEST_PATH_INVALID');
  expectThrowsCode(() => seal([entry('reports/../summary.md')]), 'DELIVERY_MANIFEST_PATH_INVALID');
  expectThrowsCode(() => seal([entry('a.md'), entry('a.md', 'b2c3d4e5f0', 2)]), 'DELIVERY_MANIFEST_PATH_INVALID');
  expectThrowsCode(() => seal([entry('a.md', 'xyz-not-hex!')]), 'DELIVERY_MANIFEST_DIGEST_INVALID');
  expectThrowsCode(() => seal([entry('a.md', 'abc123')]), 'DELIVERY_MANIFEST_DIGEST_INVALID');
  expectThrowsCode(() => seal([entry('a.md', 'a1b2c3d4e5', -1)]), 'DELIVERY_MANIFEST_SIZE_INVALID');
  expectThrowsCode(() => seal([entry('a.md', 'a1b2c3d4e5', 1.5)]), 'DELIVERY_MANIFEST_SIZE_INVALID');
});

test('DLV-02 同名交付新版本：version 递增为新封存包，旧包替代为 SUPERSEDED 并留痕', () => {
  const first = sealed();
  const result = sealNextVersion(first, {
    packageId: 'pkg-2', manifest: [{ path: 'reports/summary-v2.md', digest: 'aa11bb22cc', size: 200 }],
    now: '2026-12-09T11:00:00Z', actor: 'qa-lead',
  });
  assert.equal(result.next.name, '项目X交付包');
  assert.equal(result.next.version, 2);
  assert.equal(result.next.revision, 1);
  assert.equal(result.next.state, 'SEALED');
  assert.equal(result.superseded.state, 'SUPERSEDED');
  assert.equal(result.superseded.supersededBy, 'pkg-2');
  assert.equal(result.superseded.revision, 2);
  assert.equal(result.superseded.history[1]?.action, 'supersede');
  assert.deepEqual(first.state, 'SEALED');
});

test('DLV-02 修订冲突：expectedRevision 与当前不等抛 DELIVERY_PACKAGE_REVISION_STALE', () => {
  const pkg = sealed();
  expectThrowsCode(() => markDelivered(pkg, { expectedRevision: 2, at: 't2', actor: 'ops' }), 'DELIVERY_PACKAGE_REVISION_STALE');
  const delivered = markDelivered(pkg, { expectedRevision: 1, at: '2026-12-09T12:00:00Z', actor: 'ops' });
  expectThrowsCode(() => markDelivered(delivered, { expectedRevision: 1, at: 't3', actor: 'ops' }), 'DELIVERY_PACKAGE_REVISION_STALE');
  assert.equal(delivered.revision, 2);
});

test('DLV-02 SEALED→DELIVERED→RECEIVED 全流程留痕；缺接收方证据抛 RECEIVER_EVIDENCE_REQUIRED', () => {
  const delivered = markDelivered(sealed(), { expectedRevision: 1, at: '2026-12-09T12:00:00Z', actor: 'ops' });
  assert.equal(delivered.state, 'DELIVERED');
  assert.equal(delivered.revision, 2);
  assert.equal(delivered.history[1]?.action, 'deliver');
  expectThrowsCode(
    () => markReceived(delivered, { expectedRevision: 2, at: 't3', actor: 'hospital-a', receiverEvidence: '   ' }),
    'RECEIVER_EVIDENCE_REQUIRED',
  );
  const received = markReceived(delivered, { expectedRevision: 2, at: '2026-12-09T13:00:00Z', actor: 'hospital-a', receiverEvidence: '签收回执 scan-1' });
  assert.equal(received.state, 'RECEIVED');
  assert.equal(received.revision, 3);
  assert.equal(received.history[2]?.action, 'receive');
});

test('DLV-02 状态迁移不成立抛 DELIVERY_STATE_INVALID：未交付不得接收，收妥后不得再交付', () => {
  expectThrowsCode(
    () => markReceived(sealed(), { expectedRevision: 1, at: 't2', actor: 'a', receiverEvidence: 'ev' }),
    'DELIVERY_STATE_INVALID',
  );
  const received = markReceived(
    markDelivered(sealed(), { expectedRevision: 1, at: 't2', actor: 'a' }),
    { expectedRevision: 2, at: 't3', actor: 'a', receiverEvidence: 'ev' },
  );
  expectThrowsCode(() => markDelivered(received, { expectedRevision: 3, at: 't4', actor: 'a' }), 'DELIVERY_STATE_INVALID');
});

test('DLV-02 撤回与替代为终态：终态后再动作抛 DELIVERY_PACKAGE_CLOSED，历史保留', () => {
  assert.deepEqual(DELIVERY_TERMINAL_STATES, ['WITHDRAWN', 'SUPERSEDED']);
  const withdrawn = withdrawDeliveryPackage(sealed(), { expectedRevision: 1, at: 't2', actor: 'qa-lead', reason: '清单有误' });
  assert.equal(withdrawn.state, 'WITHDRAWN');
  assert.equal(withdrawn.history[1]?.action, 'withdraw');
  expectThrowsCode(() => markDelivered(withdrawn, { expectedRevision: 2, at: 't3', actor: 'ops' }), 'DELIVERY_PACKAGE_CLOSED');
  expectThrowsCode(
    () => withdrawDeliveryPackage(withdrawn, { expectedRevision: 2, at: 't3', actor: 'qa-lead', reason: '再次撤回' }),
    'DELIVERY_PACKAGE_CLOSED',
  );
  const superseded = supersedePackage(sealed(), { expectedRevision: 1, at: 't2', actor: 'qa-lead', supersededBy: 'pkg-9' });
  assert.equal(superseded.state, 'SUPERSEDED');
  assert.equal(superseded.supersededBy, 'pkg-9');
  expectThrowsCode(
    () => supersedePackage(superseded, { expectedRevision: 2, at: 't3', actor: 'qa-lead', supersededBy: 'pkg-10' }),
    'DELIVERY_PACKAGE_CLOSED',
  );
  const delivered = markDelivered(sealed(), { expectedRevision: 1, at: 't2', actor: 'ops' });
  assert.equal(withdrawDeliveryPackage(delivered, { expectedRevision: 2, at: 't3', actor: 'ops', reason: '撤回已交付' }).state, 'WITHDRAWN');
});

test('DLV-02 下载判定：未授权拒绝、已撤回拒绝、被替代历史版本放行且标注 historical', () => {
  const pkg = sealed();
  assert.deepEqual(canDownload(pkg, { authorized: false }), { ok: false, code: 'DOWNLOAD_NOT_AUTHORIZED' });
  assert.deepEqual(canDownload(pkg, { authorized: true }), { ok: true, historical: false });
  const withdrawn = withdrawDeliveryPackage(pkg, { expectedRevision: 1, at: 't2', actor: 'qa', reason: '误发' });
  assert.deepEqual(canDownload(withdrawn, { authorized: true }), { ok: false, code: 'DELIVERY_WITHDRAWN' });
  const superseded = sealNextVersion(sealed(), { packageId: 'pkg-2', manifest: manifest(), now: 't2', actor: 'qa' }).superseded;
  assert.deepEqual(canDownload(superseded, { authorized: true }), { ok: true, historical: true });
});

test('DLV-03 四轴投影：只带出四个合法轴，overall/conclusion 等其他键一律不带出', () => {
  const facts = pickDeliveryFacts({
    knowledgeState: 'ACTIVE',
    audienceRelease: { released: true, revision: 3 },
    qcUat: 'PASSED',
    clinicalApproval: 'APPROVED',
    overall: 'GREEN',
    conclusion: '可放行',
    green: true,
  });
  assert.deepEqual(facts, {
    knowledgeState: 'ACTIVE',
    audienceRelease: { released: true, revision: 3 },
    qcUat: 'PASSED',
    clinicalApproval: 'APPROVED',
  });
  assert.deepEqual(factsComplete(facts), { knowledgeState: true, audienceRelease: true, qcUat: true, clinicalApproval: true });
  assert.deepEqual(DELIVERY_FACT_AXES, ['knowledgeState', 'audienceRelease', 'qcUat', 'clinicalApproval']);
});

test('DLV-03 缺轴如实缺：非法取值丢弃、非对象入参返回空、逐轴报 false', () => {
  assert.deepEqual(pickDeliveryFacts('not-an-object'), {});
  const partial = pickDeliveryFacts({ knowledgeState: 'BROKEN', qcUat: 'PASSED', overall: 'GREEN' });
  assert.deepEqual(partial, { qcUat: 'PASSED' });
  assert.deepEqual(factsComplete(partial), {
    knowledgeState: false, audienceRelease: false, qcUat: true, clinicalApproval: false,
  });
});

test('DLV-03 批准受众轴校验：released 非布尔丢整轴，revision 非数字只丢 revision', () => {
  assert.deepEqual(pickDeliveryFacts({ audienceRelease: { released: 'yes' } }), {});
  assert.deepEqual(pickDeliveryFacts({ audienceRelease: { released: true, revision: '3' } }), {
    audienceRelease: { released: true },
  });
});
